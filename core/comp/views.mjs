import { types } from 'node:util';
import { badArgument } from './errors.mjs';

function sharesDataBlock(first, second) {
  if (first === second) return true;
  if (!types.isSharedArrayBuffer(first) || !types.isSharedArrayBuffer(second)) return false;
  const probe = structuredClone(first);
  Object.defineProperty(probe, 'constructor', { value: { [Symbol.species]: function () { return second; } } });
  try {
    SharedArrayBuffer.prototype.slice.call(probe, 0, 0);
    return false;
  } catch (error) {
    if (error instanceof TypeError) return true;
    throw error;
  }
}

export function assertCompatibleViews(src, dst, allowExact = true) {
  if (!src.byteLength || !dst.byteLength) return;
  if (allowExact && src.byteOffset === dst.byteOffset && src.byteLength === dst.byteLength) return;
  if (src.byteOffset < dst.byteOffset + dst.byteLength && dst.byteOffset < src.byteOffset + src.byteLength && sharesDataBlock(src.buffer, dst.buffer)) {
    throw badArgument('像素视图的字节范围重叠');
  }
}
