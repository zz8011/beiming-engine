import { badArgument } from './errors.mjs';

export function assertCompatibleViews(src, dst, allowExact = true) {
  if (src.buffer !== dst.buffer || !src.byteLength || !dst.byteLength) return;
  if (allowExact && src.byteOffset === dst.byteOffset && src.byteLength === dst.byteLength) return;
  if (src.byteOffset < dst.byteOffset + dst.byteLength && dst.byteOffset < src.byteOffset + src.byteLength) {
    throw badArgument('像素视图的字节范围重叠');
  }
}
