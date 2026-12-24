// 统一内存帧流：后端只交内存里的像素和按需辅助层，不做 Base64，也不强制落盘。
import { assertFinitePixels } from '../kernel/spi.mjs';

const FORMATS = new Set(['rgba16f', 'rgba8', 'gbrpf32le']);
const COLOR_SPACES = new Set(['linear-rec709', 'srgb']);
const PIXEL_TYPES = { rgba8: Uint8Array, rgba16f: Uint16Array, gbrpf32le: Float32Array };
const STANDARD_AUX_COMPONENTS = { depth: 1, normal: 3, motion: 2, objectId: 1 };

function fail(message) {
  throw Object.assign(new Error(message), { code: 'contract.bad-frame-packet' });
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) fail(`${name} 必须是正整数，给的是 ${String(value)}`);
}

/** 校验 FramePacket；通过时原样交回，失败时抛 contract.bad-frame-packet。 */
export function assertFramePacket(packet) {
  if (packet === null || typeof packet !== 'object' || Array.isArray(packet)) fail('FramePacket 必须是普通对象');
  if (!Number.isInteger(packet.frame) || packet.frame < 0) fail(`frame 必须是非负整数，给的是 ${String(packet.frame)}`);
  positiveInteger(packet.width, 'width');
  positiveInteger(packet.height, 'height');
  if (!COLOR_SPACES.has(packet.colorSpace)) fail(`colorSpace 必须是 ${[...COLOR_SPACES].join(' 或 ')}，给的是 ${String(packet.colorSpace)}`);
  if (packet.colorRef !== undefined && packet.colorRef !== 'scene' && packet.colorRef !== 'display') {
    fail(`colorRef 必须是 scene 或 display，给的是 ${String(packet.colorRef)}`);
  }
  if (!FORMATS.has(packet.format)) fail(`format 必须是 ${[...FORMATS].join('、')}，给的是 ${String(packet.format)}`);
  const PixelType = PIXEL_TYPES[packet.format];
  if (!ArrayBuffer.isView(packet.pixels) || !(packet.pixels instanceof PixelType)) fail(`${packet.format} 的 pixels 必须是 ${PixelType.name}`);

  const channels = packet.format === 'gbrpf32le' ? 3 : 4;
  const expected = packet.width * packet.height * channels;
  if (packet.pixels.length !== expected) fail(`pixels 长度必须是 ${expected}，给的是 ${packet.pixels.length}`);
  assertFinitePixels(packet.format, packet.pixels, '/pixels');

  if (packet.aux !== undefined) {
    if (!(packet.aux instanceof Map)) fail('aux 必须是 Map');
    const pixels = packet.width * packet.height;
    for (const [name, data] of packet.aux) {
      if (typeof name !== 'string' || !name) fail('aux 的层名必须是非空字符串');
      if (!ArrayBuffer.isView(data) || !(data instanceof Float32Array || data instanceof Uint32Array)) fail(`aux ${name} 必须是 Float32Array 或 Uint32Array`);
      if (Object.hasOwn(STANDARD_AUX_COMPONENTS, name)) {
        const Type = name === 'objectId' ? Uint32Array : Float32Array;
        if (!(data instanceof Type)) fail(`aux ${name} 必须是 ${Type.name}`);
        const expectedLen = pixels * STANDARD_AUX_COMPONENTS[name];
        if (data.length !== expectedLen) fail(`aux ${name} 长度必须是 ${expectedLen}，给的是 ${data.length}`);
      } else if (data.length <= 0 || data.length % pixels !== 0) {
        fail(`aux ${name} 长度必须是像素数 ${pixels} 的正整数倍，给的是 ${data.length}`);
      }
    }
  }
  if (packet.telemetry !== undefined && (packet.telemetry === null || typeof packet.telemetry !== 'object' || Array.isArray(packet.telemetry))) {
    fail('telemetry 必须是普通对象');
  }
  return packet;
}

/** 建一个已经过完整校验的 FramePacket。 */
export function createFramePacket(packet) {
  return assertFramePacket(packet);
}

const FLOAT32 = new Float32Array(1);
const UINT32 = new Uint32Array(FLOAT32.buffer);

/** IEEE 754 binary32 舍入成 binary16 位型；NaN 统一成 quiet NaN。 */
export function float32ToFloat16(value) {
  FLOAT32[0] = value;
  const bits = UINT32[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  const mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa ? 0x0200 : 0);
  const halfExponent = exponent - 127 + 15;
  if (halfExponent >= 0x1f) return sign | 0x7c00;
  if (halfExponent <= 0) {
    if (halfExponent < -10) return sign;
    const full = mantissa | 0x800000;
    const shift = 14 - halfExponent;
    let rounded = full >>> shift;
    const remainder = full & ((1 << shift) - 1), halfway = 1 << (shift - 1);
    if (remainder > halfway || (remainder === halfway && (rounded & 1))) rounded++;
    return sign | rounded;
  }
  let rounded = mantissa >>> 13;
  const remainder = mantissa & 0x1fff;
  if (remainder > 0x1000 || (remainder === 0x1000 && (rounded & 1))) rounded++;
  return sign | ((halfExponent << 10) + rounded);
}

/** 线性 RGBA Float32 像素转成 rgba16f 位型，不落盘、不经过字符串。 */
export function rgba16fFromFloat32(pixels) {
  if (!(pixels instanceof Float32Array) || pixels.length % 4) throw new TypeError('rgba16fFromFloat32 要的是长度是 4 的倍数的 Float32Array');
  assertFinitePixels('rgba32f', pixels, '/pixels');
  const out = new Uint16Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) out[i] = float32ToFloat16(pixels[i]);
  return assertFinitePixels('rgba16f', out, '/pixels');
}

/** FramePacket 的像素与辅助层合计字节数。 */
export function framePacketByteLength(packet) {
  assertFramePacket(packet);
  let bytes = packet.pixels.byteLength;
  for (const data of packet.aux?.values() ?? []) bytes += data.byteLength;
  return bytes;
}
