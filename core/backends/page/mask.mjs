const localGet = (index) => [0x20, index];
const localSet = (index) => [0x21, index];
const section = (id, bytes) => [id, bytes.length, ...bytes];
const simd = (operation) => [0xfd, operation];
const [pointer, end, key, vector] = [0, 1, 2, 3];
const splat32 = simd(17), xor128 = simd(81);
const maskedVector = (offset) => [
  ...localGet(pointer), ...localGet(pointer), ...simd(0), 0, offset,
  ...localGet(vector), ...xor128, ...simd(11), 0, offset,
];
const loop = [
  1, 1, 0x7b,
  ...localGet(key), ...splat32, ...localSet(vector),
  0x03, 0x40,
  ...[0, 16, 32, 48].flatMap(maskedVector),
  ...localGet(pointer), 0x41, 0xc0, 0, 0x6a, ...localSet(pointer),
  ...localGet(pointer), ...localGet(end), 0x49, 0x0d, 0,
  0x0b, 0x0b,
];
const maskModule = new WebAssembly.Module(Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  ...section(1, [1, 0x60, 3, 0x7f, 0x7f, 0x7f, 0]),
  ...section(2, [1, 1, 109, 1, 109, 2, 0, 1]),
  ...section(3, [1, 0]),
  ...section(7, [1, 3, 120, 111, 114, 0, 0]),
  ...section(10, [1, loop.length, ...loop]),
]));
const maskers = new WeakMap();

export function maskedBuffer(size) {
  const memory = new WebAssembly.Memory({ initial: Math.max(1, Math.ceil(size / 65536)) });
  maskers.set(memory.buffer, new WebAssembly.Instance(maskModule, { m: { m: memory } }).exports.xor);
  return Buffer.from(memory.buffer, 0, size);
}

export function maskBytes(bytes, start, length, key) {
  const xor = maskers.get(bytes.buffer);
  const aligned = xor ? length & ~63 : 0;
  if (aligned) xor(bytes.byteOffset + start, bytes.byteOffset + start + aligned, key);
  for (let index = aligned; index < length; index++) bytes[start + index] ^= key >>> ((index & 3) * 8);
}

export function copyMasked(target, offset, source, key) {
  target.set(source, offset);
  maskBytes(target, offset, source.length, key);
}
