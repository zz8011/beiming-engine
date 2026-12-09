import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { validateFramePacket } from '../kernel/spi.mjs';
import { assertFramePacket, createFramePacket, float32ToFloat16, framePacketByteLength, rgba16fFromFloat32 } from './frame-packet.mjs';

const raw = (overrides = {}) => ({
  frame: 3,
  width: 2,
  height: 1,
  colorSpace: 'linear-rec709',
  format: 'rgba8',
  pixels: new Uint8Array(8),
  ...overrides,
});
const packet = (overrides = {}) => createFramePacket(raw(overrides));

test('FramePacket 校验尺寸、格式、像素类型与按需辅助层', () => {
  assert.equal(packet().frame, 3);
  assert.equal(framePacketByteLength(packet()), 8);
  const aux = new Map([['depth', new Float32Array(2)], ['normal', new Float32Array(6)], ['objectId', new Uint32Array(2)], ['motion', new Float32Array(4)]]);
  assert.equal(framePacketByteLength(packet({ aux })), 8 + 8 + 24 + 8 + 16);
  assert.equal(assertFramePacket(packet({ telemetry: { entities: [] } })).telemetry.entities.length, 0);
});

test('FramePacket 对错误形状报 contract.bad-frame-packet，不把坏帧当好帧', () => {
  const bad = (value) => assert.throws(() => assertFramePacket(value), (error) => error.code === 'contract.bad-frame-packet');
  bad(null);
  bad(raw({ width: 0 }));
  bad(raw({ colorSpace: 'bt709' }));
  bad(raw({ format: 'rgba16f' }));
  bad(raw({ pixels: { constructor: Uint8Array, length: 8 } }));
  bad(raw({ aux: new Map([['depth', { constructor: Float32Array, length: 2 }]]) }));
  bad(raw({ pixels: new Uint8Array(7) }));
  bad(raw({ aux: new Map([['normal', new Float32Array(2)]]) }));
  bad(raw({ aux: new Map([['depth', new Uint32Array(2)]]) }));
  bad(raw({ aux: new Map([['normal', new Uint32Array(6)]]) }));
  bad(raw({ aux: new Map([['objectId', new Float32Array(2)]]) }));
  bad(raw({ aux: new Map([['motion', new Float32Array(2)]]) }));
  bad(raw({ aux: new Map([['motion', new Uint32Array(4)]]) }));
  bad(raw({ telemetry: [] }));
});

test('线性 Float32 RGBA 原地数值转成 rgba16f 位型', () => {
  assert.equal(float32ToFloat16(1), 0x3c00);
  assert.equal(float32ToFloat16(-2), 0xc000);
  assert.equal(float32ToFloat16(65504), 0x7bff);
  assert.equal(float32ToFloat16(1.00048828125), 0x3c00, '正中间的值必须舍到偶数低位');
  assert.equal(float32ToFloat16(1.00146484375), 0x3c02);
  assert.equal(float32ToFloat16(2 ** -25), 0x0, '最小次正规数的一半舍到偶数零');
  assert.equal(float32ToFloat16(2 ** -24), 0x1);
  assert.equal(float32ToFloat16(65520), 0x7c00);
  assert.equal(float32ToFloat16(Infinity), 0x7c00);
  assert.equal(float32ToFloat16(NaN), 0x7e00);
  const pixels = rgba16fFromFloat32(new Float32Array([0, 0.5, 1, 2]));
  assert.deepEqual([...pixels], [0x0000, 0x3800, 0x3c00, 0x4000]);
  assert.equal(createFramePacket({ frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels }).format, 'rgba16f');
});

test('EXP-PR24-P2-2：2x2 自定义多分量 AOV 与 spi.validateFramePacket 交叉一致通过/拒绝', () => {
  const frame2x2 = (aux) => ({
    frame: 0, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(16), aux,
  });
  for (const plane of [new Float32Array(4), new Float32Array(8), new Float32Array(12), new Uint32Array(8)]) {
    const pkt = frame2x2(new Map([['uv', plane]]));
    assert.equal(assertFramePacket(pkt), pkt);
    assert.equal(validateFramePacket(pkt), pkt);
  }
  assert.equal(framePacketByteLength(frame2x2(new Map([['uv', new Float32Array(8)]]))), 16 + 32);

  for (const badPlane of [new Float32Array(0), new Float32Array(7), new Uint32Array(7)]) {
    const pkt = frame2x2(new Map([['uv', badPlane]]));
    assert.throws(() => assertFramePacket(pkt), (error) => error.code === 'contract.bad-frame-packet');
    assert.throws(() => validateFramePacket(pkt), CoreError);
  }
  // 四类标准 AOV 仍严格固定分量数（如 depth 在 2x2 下不得接受 8 个元素）
  const badDepth = frame2x2(new Map([['depth', new Float32Array(8)]]));
  assert.throws(() => assertFramePacket(badDepth), (error) => error.code === 'contract.bad-frame-packet');
  assert.throws(() => validateFramePacket(badDepth), CoreError);
});
