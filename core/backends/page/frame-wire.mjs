const MAGIC = 0x424d4601;
const BEGIN = 0x424d4602;
export const CHUNK_BYTES = 256 * 1024;
const PREFIX = 16;
const aligned = (length) => (length + 63) & ~63;
export const MAX_PREFIX = aligned(PREFIX + 36 + 128);
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UUID = /^[a-f0-9-]{36}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export const validName = (name) => typeof name === 'string' && NAME.test(name) && !name.includes('..');

export function frameHeader(seq, id, name, length, chunked = false) {
  if (!UUID.test(id) || !validName(name) || !Number.isInteger(length) || length < 0 || length > 0xffffffff) throw new TypeError('非法二进制帧头');
  const bytes = new Uint8Array(aligned(PREFIX + id.length + name.length));
  const header = new DataView(bytes.buffer);
  header.setUint32(0, chunked ? BEGIN : MAGIC);
  header.setUint32(4, seq);
  header.setUint16(8, id.length);
  header.setUint16(10, name.length);
  header.setUint32(12, length);
  encoder.encodeInto(id + name, bytes.subarray(PREFIX));
  return bytes;
}

export function readFrame(bytes) {
  if (bytes.byteLength < PREFIX) return null;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idEnd = PREFIX + header.getUint16(8);
  const end = idEnd + header.getUint16(10);
  const magic = header.getUint32(0);
  if ((magic !== MAGIC && magic !== BEGIN) || idEnd !== PREFIX + 36 || aligned(end) > bytes.length || end - idEnd > 128) return null;
  return {
    chunked: magic === BEGIN,
    seq: header.getUint32(4),
    id: decoder.decode(bytes.subarray(PREFIX, idEnd)),
    name: decoder.decode(bytes.subarray(idEnd, end)),
    length: header.getUint32(12),
    payload: bytes.subarray(aligned(end)),
  };
}

export function* pixelChunks(pixels, stride = CHUNK_BYTES) {
  if (!Number.isSafeInteger(stride) || stride <= 0) throw new RangeError('非法分块大小');
  for (let offset = 0; offset < pixels.length;) {
    let size = Math.min(stride, pixels.length - offset);
    if (size <= MAX_PREFIX && size % 64 === 0) size--;
    yield pixels.subarray(offset, offset + size);
    offset += size;
  }
}
