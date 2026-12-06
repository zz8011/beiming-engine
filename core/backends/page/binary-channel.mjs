import { randomUUID } from 'node:crypto';
import { MAX_PREFIX, readFrame, validName } from './frame-wire.mjs';
import { copyMasked, receiveBuffer } from './mask.mjs';

export const MAX_MESSAGE = 128 * 1024 * 1024;

export function createBinaryFrameChannel({ maxBytes = MAX_MESSAGE, onFrame, onFrameError, poolSizes = [], maskedPool = false } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes 必须是正整数');
  if (onFrame !== undefined && typeof onFrame !== 'function') throw new TypeError('onFrame 必须是函数');
  if (onFrameError !== undefined && typeof onFrameError !== 'function') throw new TypeError('onFrameError 必须是函数');
  const transfers = new Map(), pool = new Map(), borrowed = new WeakMap();
  let pooled = 0;

  function recycle(bytes) {
    const list = pool.get(bytes.length) ?? [];
    if (!bytes.length || list.length >= 2 || pooled >= 4) return;
    list.push(bytes);
    pool.set(bytes.length, list);
    pooled++;
  }
  function allocate(length, masked) {
    return masked && length >= 65536 ? receiveBuffer(length) : Buffer.allocUnsafeSlow(length);
  }
  function acquire(length, masked) {
    const list = pool.get(length);
    if (!list) return allocate(length, masked);
    const bytes = list.pop();
    if (!list.length) pool.delete(length);
    pooled--;
    return bytes;
  }
  for (const size of poolSizes) {
    if (!Number.isInteger(size) || size <= 0 || size > maxBytes) throw new TypeError('非法 poolSizes');
    recycle(allocate(size, maskedPool).fill(0));
  }

  function reserve(id, name, length, masked = false) {
    if (!validName(name) || !Number.isSafeInteger(length) || length < 0) return { status: 400 };
    if (length > maxBytes) return { status: 413 };
    const transfer = transfers.get(id);
    if (!transfer) return { status: 404 };
    if (transfer.frames.has(name) || transfer.receiving.has(name)) return { status: 409 };
    if (transfer.taken.has(name)) return { status: 403 };
    const raw = acquire(length, masked);
    transfer.receiving.add(name);
    let open = true;
    return {
      raw,
      cancel() {
        if (!open) return;
        open = false;
        transfer.receiving.delete(name);
        recycle(raw);
      },
      finish() {
        if (!open) return 409;
        open = false;
        transfer.receiving.delete(name);
        if (!transfers.has(id)) { recycle(raw); return 404; }
        transfer.frames.set(name, raw);
        try { onFrame?.({ id, name, data: raw, length: raw.length }); }
        catch (error) {
          if (onFrameError) onFrameError(error);
          else process.nextTick(() => { throw error; });
        }
        return 204;
      },
    };
  }

  function store(id, name, payload) {
    const delivery = reserve(id, name, payload.length);
    if (delivery.status) return delivery.status;
    const chunk = 256 * 1024;
    for (let start = 0; start < payload.length; start += chunk) {
      delivery.raw.set(payload.subarray(start, start + chunk), start);
    }
    return delivery.finish();
  }

  function connection() {
    let active;
    function cancel() {
      active?.delivery.cancel();
      active = undefined;
    }
    function stream() {
      if (!active) return headerStream((state) => { active = state; });
      const { delivery, seq, offset: start } = active;
      let size = 0;
      return {
        destination(count) {
          const offset = start + size;
          return offset + count <= delivery.raw.length ? delivery.raw.subarray(offset, offset + count) : undefined;
        },
        write(part, mask) {
          if (start + size + part.length <= delivery.raw.length) {
            if (mask === undefined) delivery.raw.set(part, start + size);
            else copyMasked(delivery.raw, start + size, part, mask);
          }
          size += part.length;
        },
        finish() {
          const end = start + size;
          if (!size || end > delivery.raw.length || (size <= MAX_PREFIX && size % 64 === 0
              && readFrame(delivery.raw.subarray(start, end))?.chunked)) {
            cancel();
            return acknowledgement(seq, 400);
          }
          active.offset = end;
          if (end < delivery.raw.length) return null;
          active = undefined;
          return acknowledgement(seq, delivery.finish());
        },
        cancel,
      };
    }
    return {
      stream, cancel,
      receive(bytes) {
        const message = stream();
        message.write(bytes);
        return message.finish();
      },
    };
  }

  function headerStream(begin) {
    const prefix = Buffer.allocUnsafe(MAX_PREFIX);
    let used = 0, delivery, offset = 0, seq = 0, chunked = false;
    return {
      write(part, mask) {
        if (!delivery) {
          const count = Math.min(prefix.length - used, part.length);
          if (mask === undefined) prefix.set(part.subarray(0, count), used);
          else copyMasked(prefix, used, part.subarray(0, count), mask);
          used += count;
          const info = readFrame(prefix.subarray(0, used));
          if (!info) {
            if (used === prefix.length) delivery = { status: 400 };
            return;
          }
          seq = info.seq;
          chunked = info.chunked;
          delivery = reserve(info.id, info.name, info.length, mask !== undefined);
          if (!delivery.raw) return;
          if (info.payload.length <= delivery.raw.length) delivery.raw.set(info.payload);
          offset = info.payload.length;
          part = part.subarray(count);
          const shift = (count & 3) * 8;
          if (mask !== undefined) mask = (mask >>> shift) | (mask << (32 - shift));
        }
        if (!delivery.raw) return;
        if (offset + part.length <= delivery.raw.length) {
          if (mask === undefined) delivery.raw.set(part, offset);
          else copyMasked(delivery.raw, offset, part, mask);
        }
        offset += part.length;
      },
      finish() {
        let status = delivery?.status ?? 400;
        if (delivery?.raw) {
          if (chunked && !offset && delivery.raw.length && begin) {
            begin({ delivery, seq, offset });
            return null;
          }
          if (offset === delivery.raw.length && (!chunked || !offset)) status = delivery.finish();
          else delivery.cancel();
        }
        return acknowledgement(seq, status);
      },
      cancel() { delivery?.cancel?.(); },
    };
  }

  return {
    connection,
    stream: () => headerStream(),
    receive(bytes) {
      const frame = readFrame(bytes);
      return acknowledgement(frame?.seq ?? 0, frame && !frame.chunked && frame.length === frame.payload.length ? store(frame.id, frame.name, frame.payload) : 400);
    },
    deliver(id, name, data) {
      if (!validName(name)) throw new TypeError(`非法帧名 ${name}`);
      if (!(data instanceof Uint8Array)) throw new TypeError('不是 Uint8Array');
      const status = store(id, name, data);
      if (status !== 204) throw new Error(`二进制帧 ${id}/${name} 被通道拒收（${status}）`);
    },
    newId() {
      const id = randomUUID();
      transfers.set(id, { frames: new Map(), receiving: new Set(), taken: new Set() });
      return id;
    },
    take(id, name) {
      const transfer = transfers.get(id), raw = transfer?.frames.get(name);
      if (!raw) throw new Error(`二进制帧 ${id}/${name} 没有到达`);
      transfer.frames.delete(name);
      transfer.taken.add(name);
      const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      borrowed.set(view, raw);
      return view;
    },
    release(view) {
      const raw = borrowed.get(view);
      if (!raw) return false;
      borrowed.delete(view);
      recycle(raw);
      return true;
    },
    drop(id) {
      const transfer = transfers.get(id);
      if (!transfer) return false;
      transfers.delete(id);
      for (const bytes of transfer.frames.values()) recycle(bytes);
      return true;
    },
    pending: () => [...transfers.values()].reduce((total, transfer) => total + transfer.frames.size, 0),
    clear() { transfers.clear(); pool.clear(); pooled = 0; },
  };
}

function acknowledgement(seq, status) {
  const ack = Buffer.allocUnsafe(8);
  ack.writeUInt32BE(seq);
  ack.writeUInt32BE(status, 4);
  return ack;
}
