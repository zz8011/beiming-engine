// 页面与 Node 之间的本机二进制帧通道：浏览器把 TypedArray 原样 POST，Node 按 Content-Length 取一块池里的缓冲接收。
// 帧只认通道签发过的 id：没签发、已吊销（drop）或已经取走的帧一律拒收，不进 Map。
import { randomUUID } from 'node:crypto';

const ROUTE = '/__beiming/frame/';
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
// 热路径不做 URL 解析：帧路径只认 <id>/<name> 两段纯字符，查询串、锚点、百分号编码与回退段一律 400
const ILLEGAL = /[?#%\\]|\.\./;
// Content-Length 只认纯数字串：缺头、空串、带空白或符号的都拒
const DIGITS = /^\d+$/;
// 接收缓冲池：同一种长度的缓冲最多留 POOL_PER_SIZE 块，全池最多 POOL_MAX 块，没取走就还回来的不收
const POOL_PER_SIZE = 2;
const POOL_MAX = 4;

function reject(res, status, message) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(message) }).end(message);
}

/**
 * 建一个只接收本机页面二进制帧的通道。newId() 签发一次传输的 id，take(id, name) 在对应帧完整到达后交回 Buffer，
 * 用完 release(bytes) 还进池里；drop(id) 吊销这次传输并丢掉没取走的帧。
 * 通道不把帧写进 JSON，也不做 Base64；Content-Length 必须有且与实收字节数一致。
 * poolSizes 预先取好并逐字节写过这些长度的接收缓冲，第一帧来时不必现分配、现缺页。
 */
export function createBinaryFrameChannel({ maxBytes = DEFAULT_MAX_BYTES, onFrame, onFrameError, poolSizes = [] } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes 必须是正整数');
  if (onFrame !== undefined && typeof onFrame !== 'function') throw new TypeError('onFrame 必须是函数');
  if (onFrameError !== undefined && typeof onFrameError !== 'function') throw new TypeError('onFrameError 必须是函数');
  // id → { frames: 到了还没取走的帧, taken: 这次传输里已经取走的层名 }
  const transfers = new Map();
  const pool = new Map();
  const borrowed = new WeakSet();
  let pooled = 0;

  function recycle(bytes) {
    if (bytes.length === 0) return false;
    const list = pool.get(bytes.length) ?? [];
    if (list.length >= POOL_PER_SIZE || pooled >= POOL_MAX) return false;
    list.push(bytes);
    pool.set(bytes.length, list);
    pooled++;
    return true;
  }

  function acquire(length) {
    const list = pool.get(length);
    if (!list) return Buffer.allocUnsafeSlow(length);
    const bytes = list.pop();
    pooled--;
    if (!list.length) pool.delete(length);
    return bytes;
  }

  for (const size of poolSizes) {
    if (!Number.isInteger(size) || size <= 0 || size > maxBytes) throw new TypeError('poolSizes 必须是不超过 maxBytes 的正整数');
    recycle(Buffer.allocUnsafeSlow(size).fill(0));
  }

  /** 帧进这次传输；id 没签发、已吊销、层名重复或已取走的都拒，返回状态码 */
  function admit(id, name) {
    const transfer = transfers.get(id);
    if (!transfer) return 404;
    if (transfer.frames.has(name) || transfer.inFlight.has(name)) return 409;
    if (transfer.taken.has(name)) return 403;
    transfer.inFlight.add(name);
    return 0;
  }

  function announce(id, name, data) {
    try {
      onFrame?.({ id, name, length: data.length, data });
    } catch (error) {
      // 回调的错不吞：有人接就交给 onFrameError，没人接就原样抛到事件循环里
      if (onFrameError) onFrameError(error);
      else process.nextTick(() => { throw error; });
    }
  }

  async function handle(req, res) {
    const raw = req.url;
    if (typeof raw !== 'string' || !raw.startsWith(ROUTE)) return false;
    if (req.method !== 'POST') { reject(res, 405, 'frame channel only accepts POST'); return true; }
    const rest = raw.slice(ROUTE.length);
    const slash = rest.indexOf('/');
    const id = slash > 0 ? rest.slice(0, slash) : '';
    const name = slash > 0 ? rest.slice(slash + 1) : '';
    if (!id || !name || name.includes('/') || ILLEGAL.test(rest) || !NAME.test(name)) { reject(res, 400, 'bad frame channel path'); return true; }
    const lengthHeader = req.headers['content-length'];
    if (typeof lengthHeader !== 'string' || !DIGITS.test(lengthHeader)) { reject(res, 400, 'missing or malformed content-length'); return true; }
    const length = Number(lengthHeader);
    if (length > maxBytes) { reject(res, 413, 'excessive content-length'); return true; }
    const status = admit(id, name);
    if (status) { reject(res, status, status === 404 ? 'unknown or revoked frame transfer' : status === 409 ? 'frame already received' : 'frame already taken'); return true; }

    const transfer = transfers.get(id);
    const bytes = acquire(length);
    let offset = 0;
    let receiving = true;
    try {
      await new Promise((resolve, rejectUpload) => {
        req.on('data', (chunk) => {
          if (!receiving) return;
          if (offset + chunk.length > length) { rejectUpload(new Error('frame exceeded content-length')); return; }
          bytes.set(chunk, offset);
          offset += chunk.length;
        });
        req.on('end', resolve);
        req.on('error', rejectUpload);
        req.on('aborted', () => rejectUpload(new Error('frame upload was aborted')));
      });
      if (offset !== length) throw new Error(`frame is short: expected ${length}, received ${offset}`);
    } catch (error) {
      recycle(bytes);
      reject(res, 400, error.message);
      return true;
    } finally {
      receiving = false;
      transfer.inFlight.delete(name);
    }
    if (transfers.get(id) !== transfer) {
      recycle(bytes);
      reject(res, 404, 'revoked frame transfer');
      return true;
    }
    transfer.frames.set(name, bytes);
    res.writeHead(204, { 'content-length': '0' }).end();
    // 204 已经发出：这之后回调里的错不再变成 500，照 announce 的规矩往外交
    announce(id, name, bytes);
    return true;
  }

  return {
    handle,
    /** 不经 HTTP 直接交一帧，校验与 HTTP 路径相同，接收方独占数据副本 */
    deliver(id, name, data) {
      if (typeof name !== 'string' || !NAME.test(name) || ILLEGAL.test(name)) throw new TypeError(`非法帧名 ${name}`);
      if (!(data instanceof Uint8Array) || data.byteLength > maxBytes) throw new Error(`二进制帧 ${id}/${name} 不是 Uint8Array 或超过 ${maxBytes} 字节`);
      const status = admit(id, name);
      if (status) throw new Error(`二进制帧 ${id}/${name} 被通道拒收（HTTP ${status}）`);
      const transfer = transfers.get(id);
      const bytes = acquire(data.byteLength);
      bytes.set(data);
      transfer.frames.set(name, bytes);
      transfer.inFlight.delete(name);
      announce(id, name, bytes);
    },
    newId() {
      const id = randomUUID();
      transfers.set(id, { frames: new Map(), taken: new Set(), inFlight: new Set() });
      return id;
    },
    url: (origin, id, name) => {
      if (typeof name !== 'string' || !NAME.test(name) || ILLEGAL.test(name)) throw new TypeError(`非法帧名 ${name}`);
      return `${origin}${ROUTE}${id}/${name}`;
    },
    take(id, name) {
      const transfer = transfers.get(id), bytes = transfer?.frames.get(name);
      if (!bytes) throw new Error(`二进制帧 ${id}/${name} 没有到达`);
      transfer.frames.delete(name);
      transfer.taken.add(name);
      borrowed.add(bytes);
      return bytes;
    },
    /** 吊销一次传输：之后再到这个 id 的帧一律拒收；没取走的帧还进池里 */
    drop(id) {
      const transfer = transfers.get(id);
      if (!transfer) return false;
      transfers.delete(id);
      for (const bytes of transfer.frames.values()) recycle(bytes);
      return true;
    },
    release(bytes) { return borrowed.delete(bytes) && recycle(bytes); },
    pending: () => [...transfers.values()].reduce((n, t) => n + t.frames.size, 0),
    clear() {
      transfers.clear();
      pool.clear();
      pooled = 0;
    },
  };
}

export { postBinaryFrame } from './post-frame.mjs';
