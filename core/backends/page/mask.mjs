import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let nativeMask;
try { nativeMask = require('bufferutil').mask; }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const encodedKey = Buffer.alloc(4);
const localGet = (index) => [0x20, index];
const localSet = (index) => [0x21, index];
const section = (id, bytes) => [id, bytes.length, ...bytes];
const simd = (operation) => [0xfd, operation];
const [pointer, end, key, destination, vector] = [0, 1, 2, 3, 4];
const splat32 = simd(17), xor128 = simd(81);
const maskedVector = (offset) => [
  ...localGet(destination), ...localGet(pointer), ...simd(0), 0, offset,
  ...localGet(vector), ...xor128, ...simd(11), 0, offset,
];
const loop = [
  1, 1, 0x7b,
  ...localGet(key), ...splat32, ...localSet(vector),
  0x03, 0x40,
  ...[0, 16, 32, 48].flatMap(maskedVector),
  ...localGet(destination), 0x41, 0xc0, 0, 0x6a, ...localSet(destination),
  ...localGet(pointer), 0x41, 0xc0, 0, 0x6a, ...localSet(pointer),
  ...localGet(pointer), ...localGet(end), 0x49, 0x0d, 0,
  0x0b, 0x0b,
];
const maskModule = new WebAssembly.Module(Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  ...section(1, [1, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 0]),
  ...section(2, [1, 1, 109, 1, 109, 2, 0, 1]),
  ...section(3, [1, 0]),
  ...section(7, [1, 3, 120, 111, 114, 0, 0]),
  ...section(10, [1, loop.length, ...loop]),
]));
const maskers = new WeakMap();
const SCRATCH_BYTES = 256 * 1024;
// 目标不在 wasm 内存里时借用的中转内存：整块拷进来、向量异或、整块拷回去。
const TRANSFER_BYTES = 4 * 1024 * 1024;
let transferMasker;

function arena(size, scratchBytes) {
  const memory = new WebAssembly.Memory({ initial: Math.max(1, Math.ceil((size + scratchBytes) / 65536)) });
  maskers.set(memory.buffer, {
    xor: new WebAssembly.Instance(maskModule, { m: { m: memory } }).exports.xor,
    scratch: new Uint8Array(memory.buffer, size, scratchBytes),
  });
  return Buffer.from(memory.buffer, 0, size);
}

// 普通 Buffer / SharedArrayBuffer 目标没有自己的 wasm 内存，逐字节 JS 循环只有约 1 GB/s；
// 走这块模块级中转内存后是两次 memcpy 加一趟 SIMD 异或，掩码线程与接收端都受益。
function transfer() {
  transferMasker ??= (() => {
    const memory = new WebAssembly.Memory({ initial: TRANSFER_BYTES / 65536 });
    return {
      xor: new WebAssembly.Instance(maskModule, { m: { m: memory } }).exports.xor,
      scratch: new Uint8Array(memory.buffer, 0, TRANSFER_BYTES),
    };
  })();
  return transferMasker;
}

export const maskedBuffer = (size) => arena(size, 0);
export const receiveBuffer = (size) => nativeMask ? Buffer.allocUnsafeSlow(size) : arena(size, SCRATCH_BYTES);

export function copyMasked(target, offset, source, key) {
  if (!Number.isSafeInteger(offset) || offset < 0 || source.length > target.length - offset) throw new RangeError('掩码写入越界');
  const masker = maskers.get(target.buffer);
  const shared = target.buffer === source.buffer;
  const length = source.length;
  const targetStart = target.byteOffset + offset;
  const sourceStart = source.byteOffset;
  if (shared && targetStart !== sourceStart && targetStart < sourceStart + length && sourceStart < targetStart + length) {
    throw new RangeError('掩码源与目标在同一底层缓冲上重叠');
  }
  if ((!shared || !masker) && nativeMask && length >= 64) {
    encodedKey.writeUInt32LE(key >>> 0);
    nativeMask(source, encodedKey, target, offset, length);
    return;
  }
  const aligned = length & ~63;
  if (aligned && masker && shared) masker.xor(source.byteOffset, source.byteOffset + aligned, key, target.byteOffset + offset);
  else if (aligned) {
    const local = masker ?? transfer();
    for (let index = 0; index < aligned;) {
      const count = Math.min(aligned - index, local.scratch.length || SCRATCH_BYTES);
      const part = source.subarray(index, index + count);
      const destination = target.byteOffset + offset + index;
      if (!masker) {
        local.scratch.set(part);
        local.xor(0, count, key, 0);
        target.set(local.scratch.subarray(0, count), offset + index);
      } else if (local.scratch.length) {
        local.scratch.set(part);
        local.xor(local.scratch.byteOffset, local.scratch.byteOffset + count, key, destination);
      } else {
        target.set(part, offset + index);
        local.xor(destination, destination + count, key, destination);
      }
      index += count;
    }
  }
  for (let index = aligned; index < length; index++) target[offset + index] = source[index] ^ (key >>> ((index & 3) * 8));
}
