import assert from 'node:assert/strict';
import { test } from 'node:test';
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
  const aux = new Map([['depth', new Float32Array(2)], ['normal', new Float32Array(6)], ['objectId', new Uint32Array(2)]]);
  assert.equal(framePacketByteLength(packet({ aux })), 8 + 8 + 24 + 8);
  assert.equal(assertFramePacket(packet({ telemetry: { entities: [] } })).telemetry.entities.length, 0);
});

test('FramePacket 对错误形状报 contract.bad-frame-packet，不把坏帧当好帧', () => {
  const bad = (value) => assert.throws(() => assertFramePacket(value), (error) => error.code === 'contract.bad-frame-packet');
  bad(null);
  bad(raw({ width: 0 }));
  bad(raw({ colorSpace: 'bt709' }));
  bad(raw({ format: 'rgba16f' }));
  bad(raw({ pixels: new Uint8Array(7) }));
  bad(raw({ aux: new Map([['normal', new Float32Array(2)]]) }));
  bad(raw({ telemetry: [] }));
});

test('线性 Float32 RGBA 原地数值转成 rgba16f 位型', () => {
  assert.equal(float32ToFloat16(1), 0x3c00);
  assert.equal(float32ToFloat16(-2), 0xc000);
  assert.equal(float32ToFloat16(65504), 0x7bff);
  assert.equal(float32ToFloat16(Infinity), 0x7c00);
  assert.equal(float32ToFloat16(NaN), 0x7e00);
  const pixels = rgba16fFromFloat32(new Float32Array([0, 0.5, 1, 2]));
  assert.deepEqual([...pixels], [0x0000, 0x3800, 0x3c00, 0x4000]);
  assert.equal(createFramePacket({ frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels }).format, 'rgba16f');
});
