// 北冥引擎 · 虚构插件全链路一致性测试（T4.1）：
// 仅通过公开 SPI 注册完全虚构的 ext.synthetic-plug 与 card.synthetic-tint，
// 完整跑通 compile -> render -> observe(IoU) -> comp -> 变更 executorDigest 100% 缓存失效重渲，证明核内零特判 if。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCapsDescriptor } from '../../backends/caps.mjs';
import { createFramePacket } from '../../backends/frame-packet.mjs';
import { validatePluginManifest } from '../../backends/plugin-manifest.mjs';
import {
  createPackProviderRegistry,
  createRenderBackendRegistry,
  validatePackProvider,
  validateRenderBackend,
} from '../../kernel/spi.mjs';
import { createExecutorDigestCache, runConformanceProbe } from '../index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DIGEST_V1 = `sha256:${'1'.repeat(64)}`;
const DIGEST_V2 = `sha256:${'2'.repeat(64)}`;

function buildExpectedMask(width, height, rect, targetId = 7) {
  const mask = new Uint32Array(width * height);
  const [x0, y0, x1, y1] = rect;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) mask[y * width + x] = targetId;
  }
  return mask;
}

function createSyntheticTintPackProvider() {
  const manifest = validatePluginManifest({
    format: 'plugin-manifest/1.0',
    id: 'ext.synthetic-pack',
    version: '1.0.0',
    kind: 'card-pack',
    license: 'MIT',
    entry: 'packs/synthetic-tint.mjs',
    executorDigest: DIGEST_V1,
    cards: ['card.synthetic-tint@1'],
    namespaces: ['card'],
  });
  const card = Object.freeze({
    ref: 'card.synthetic-tint@1',
    id: 'card.synthetic-tint',
    title: 'Synthetic Tint Card',
    summary: 'Fictional conformance tint card registered strictly via PackProvider SPI.',
    backends: ['ext.synthetic-plug'],
    costBand: 'low',
    notWhen: [],
    defaults: Object.freeze({ r: 200, g: 90, b: 40 }),
    digest: DIGEST_V1,
    manifest,
  });
  return validatePackProvider({
    id: 'ext.synthetic-pack',
    version: '1.0.0',
    license: 'MIT',
    search({ query } = {}) {
      if (!query || String(query).toLowerCase().includes('tint')) return [card];
      return [];
    },
    resolve(ref) {
      if (ref === 'card.synthetic-tint@1') return card;
      return null;
    },
    lockDigest(ref) {
      if (ref === 'card.synthetic-tint@1') return DIGEST_V1;
      return null;
    },
    exportIndexEntries() {
      return [{ id: card.id, ns: 'card', title: card.title, summary: card.summary, backends: card.backends, grade: 'L1', costBand: card.costBand, notWhen: [] }];
    },
  });
}

function createSyntheticBackend({ getExecutorDigest, onRender, targetRect, targetId = 7 }) {
  const caps = createCapsDescriptor({
    backendId: 'ext.synthetic-plug',
    renderMode: 'external',
    deviceClass: 'gpu',
    transport: 'ipc-jsonl',
    formats: ['rgba8'],
    aov: ['objectId', 'depth'],
    sceneQuery: ['bbox3d'],
    executorDigest: getExecutorDigest(),
  });
  const manifest = validatePluginManifest({
    format: 'plugin-manifest/1.0',
    id: 'ext.synthetic-plug',
    version: '1.0.0',
    kind: 'render-backend',
    backendId: 'ext.synthetic-plug',
    license: 'MIT',
    isolation: 'subprocess',
    entry: 'plugins/synthetic-plug.mjs',
    executorDigest: getExecutorDigest(),
    caps,
  });

  return validateRenderBackend({
    id: manifest.backendId,
    canonicalId: manifest.backendId,
    deviceClass: caps.deviceClass,
    capabilities: Object.freeze({ aov: caps.aov, sceneQuery: caps.sceneQuery }),
    async open(shot) {
      const digest = getExecutorDigest();
      const tintPack = shot.resolvedPacks?.find((p) => p.ref === 'card.synthetic-tint@1');
      const tint = {
        r: tintPack?.params?.r ?? tintPack?.resolved?.defaults?.r ?? 128,
        g: tintPack?.params?.g ?? tintPack?.resolved?.defaults?.g ?? 128,
        b: tintPack?.params?.b ?? tintPack?.resolved?.defaults?.b ?? 128,
      };
      const digestSalt = digest === DIGEST_V2 ? 17 : 0;
      return {
        executorDigest: digest,
        async renderFrame(frame) {
          onRender({ frame, digest });
          const [w, h] = shot.output.size;
          const pixels = new Uint8Array(w * h * 4);
          for (let i = 0; i < pixels.length; i += 4) {
            pixels[i] = (tint.r + frame * 3 + digestSalt) & 0xff;
            pixels[i + 1] = (tint.g + digestSalt) & 0xff;
            pixels[i + 2] = tint.b & 0xff;
            pixels[i + 3] = 255;
          }
          const objectId = buildExpectedMask(w, h, targetRect, targetId);
          const depth = new Float32Array(w * h).fill(2.5);
          return createFramePacket({
            frame,
            width: w,
            height: h,
            colorSpace: 'srgb',
            format: 'rgba8',
            pixels,
            aux: new Map([['objectId', objectId], ['depth', depth]]),
          });
        },
        async close() {},
      };
    },
  });
}

test('synthetic plugin (ext.synthetic-plug + card.synthetic-tint) runs full compile -> render -> observe(IoU) -> comp and invalidates 100% cache on executorDigest change', async () => {
  let activeDigest = DIGEST_V1;
  const renders = [];
  const width = 16;
  const height = 16;
  const targetRect = [4, 4, 12, 12];
  const targetId = 7;

  const backendRegistry = createRenderBackendRegistry({
    builtins: true,
    backends: [createSyntheticBackend({
      getExecutorDigest: () => activeDigest,
      onRender: (rec) => renders.push(rec),
      targetRect,
      targetId,
    })],
  });
  const packRegistry = createPackProviderRegistry({
    builtins: true,
    providers: [createSyntheticTintPackProvider()],
  });
  const cache = createExecutorDigestCache();
  const expectedMask = buildExpectedMask(width, height, targetRect, targetId);

  const spec = {
    irVersion: '1.0',
    id: 'synthetic-conformance',
    seed: 42,
    output: { size: [width, height], fps: '24/1', frames: 4 },
    shots: [{
      id: 'synth-s1',
      in: 0,
      out: 4,
      backend: 'ext.synthetic-plug',
      module: 'synthetic.mjs',
      colorRef: 'srgb',
      packs: [{ ref: 'card.synthetic-tint@1', as: 'tint', digest: DIGEST_V1, params: { r: 180, g: 70, b: 30 } }],
    }],
  };

  // Run 1 (cold): 全部 4 帧真实渲染，IoU === 1.0，comp 输出有效非黑像素
  const run1 = await runConformanceProbe({ spec, backendRegistry, packRegistry, cache, expectedObjectMask: expectedMask, targetObjectId: targetId });
  assert.equal(run1.shots[0].canonicalBackend, 'ext.synthetic-plug');
  assert.equal(run1.shots[0].deviceClass, 'gpu');
  assert.equal(run1.cacheHits, 0);
  assert.equal(run1.cacheMisses, 4);
  assert.equal(renders.length, 4);
  for (const fr of run1.frames) {
    assert.equal(fr.iou, 1.0);
    assert.ok(fr.compFirstPixel[0] > 0 && fr.compFirstPixel[3] === 255);
  }

  // Run 2 (warm, 同 executorDigest): 100% 缓存命中，零新增渲染调用
  const run2 = await runConformanceProbe({ spec, backendRegistry, packRegistry, cache, expectedObjectMask: expectedMask, targetObjectId: targetId });
  assert.equal(run2.cacheHits, 4);
  assert.equal(run2.cacheMisses, 0);
  assert.equal(renders.length, 4);
  assert.deepEqual(run2.frames.map((f) => f.frameDigest), run1.frames.map((f) => f.frameDigest));

  // Run 3 (mutated executorDigest -> DIGEST_V2): 100% 缓存失效并全部重渲，像素摘要改变
  activeDigest = DIGEST_V2;
  const run3 = await runConformanceProbe({ spec, backendRegistry, packRegistry, cache, expectedObjectMask: expectedMask, targetObjectId: targetId });
  assert.equal(run3.cacheHits, 0);
  assert.equal(run3.cacheMisses, 4);
  assert.equal(renders.length, 8);
  for (let i = 0; i < 4; i++) {
    assert.equal(run3.frames[i].executorDigest, DIGEST_V2);
    assert.notEqual(run3.frames[i].frameDigest, run1.frames[i].frameDigest);
    assert.equal(run3.frames[i].iou, 1.0);
  }
});

test('core runtime has ZERO hardcoded special-case branches for fictional plugin identifiers', () => {
  const dirsToCheck = ['core/kernel', 'core/backends', 'core/comp', 'core/verify/index.mjs'];
  const forbidden = ['ext.synthetic-plug', 'card.synthetic-tint'];

  const walkFiles = (absPath) => {
    const stat = fs.statSync(absPath);
    if (stat.isFile()) return [absPath];
    const out = [];
    for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
      const child = path.join(absPath, entry.name);
      if (entry.isDirectory()) out.push(...walkFiles(child));
      else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) out.push(child);
    }
    return out;
  };

  for (const rel of dirsToCheck) {
    for (const file of walkFiles(path.join(REPO_ROOT, rel))) {
      const src = fs.readFileSync(file, 'utf8');
      for (const token of forbidden) {
        assert.equal(src.includes(token), false, `core file ${path.relative(REPO_ROOT, file)} must not hardcode ${token}`);
      }
    }
  }
});
