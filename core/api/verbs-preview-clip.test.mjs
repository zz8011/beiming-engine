// core/api/verbs preview(mode:'clip' | 'blind-audio') 集成单测：
// 验证 preview() 新模式透传、默认 stills 模式不受影响、render() 双守卫零退化。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { createRenderBackendRegistry } from '../kernel/spi.mjs';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import { preview, render } from './verbs.mjs';

const VALID_PROVENANCE = Object.freeze({
  sourceKind: 'field_recording',
  assetId: 'wind_bamboo_01',
  uri: 'sfx://library/field/wind_bamboo_01.wav',
  sha256: 'b'.repeat(64),
});

function makeModulatedAudio(durationSec = 3, sampleRate = 48000) {
  const n = Math.round(durationSec * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let rng = 0x55aa55aa;
  for (let i = 0; i < n; i++) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const noise = (rng / 0xffffffff) * 2 - 1;
    const t = i / sampleRate;
    const env = Math.exp(-(t % 0.4) * 10);
    const s = env * (0.4 * Math.sin(2 * Math.PI * 220 * t) + 0.35 * Math.sin(2 * Math.PI * 523 * t) + 0.25 * noise) * 0.7;
    left[i] = s;
    right[i] = s;
  }
  return { left, right, sampleRate, channels: 2 };
}

function makeRegistry() {
  const reg = createRenderBackendRegistry();
  reg.register({
    id: 'clip_stub',
    deviceClass: 'cpu',
    async open(shot) {
      const [w, h] = shot.output.size;
      return {
        async renderFrame(frame) {
          const pixels = new Uint8Array(w * h * 4);
          pixels.fill(128);
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() {},
      };
    },
  });
  return reg;
}

const SPEC = {
  irVersion: '1.0',
  id: 'verbs_preview_clip_test',
  seed: 11,
  output: { size: [160, 90], fps: '24/1', frames: 72, colorSpace: 'bt709' },
  shots: [{ id: 's1', in: 0, out: 72, backend: 'clip_stub', module: 'shots/s1.js', colorRef: 'srgb' }],
};

const noHwProbe = () => ({ status: 0, signal: null, stdout: 'Encoders:\n V....D libx264 soft\n' });

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-verbs-clip-'));
  try { return await fn(dir); } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
}

const tally = { pos: 0, neg: 0 };
const CASES = { pos: [], neg: [] };
const add = (kind, name, fn) => CASES[kind].push({ name, fn });

add('pos', 'verbs.preview 默认 stills 模式行为不变', async () => {
  const reg = makeRegistry();
  const res = await preview(SPEC, { backendRegistry: reg, frames: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.frames.length, 2);
  assert.ok(typeof res.previewLockHash === 'string');
});

add('pos', 'verbs.preview(mode:"clip") 产出 2s 带声 MP4 并返回结构化 proof', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const out = path.join(dir, 'verbs_clip.mp4');
  const res = await preview(SPEC, {
    mode: 'clip',
    out,
    backendRegistry: reg,
    audio: makeModulatedAudio(3),
    sfxProvenance: VALID_PROVENANCE,
    probeExec: noHwProbe,
    scale: 1,
    runId: 'run_verbs_clip',
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'clip');
  assert.equal(res.out, out);
  assert.equal(res.sfxGate.status, 'PASS');
  assert.ok(Math.abs(res.window.actualDurationSec - 2) <= 0.08);
}));

add('pos', 'verbs.preview(mode:"clip", blindAudio:true) 与 mode:"blind-audio" 均产出 320x180 灰屏盲听', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const out1 = path.join(dir, 'blind1.mp4');
  const r1 = await preview(SPEC, {
    mode: 'clip',
    blindAudio: true,
    stemName: 'vo',
    out: out1,
    backendRegistry: reg,
    audio: makeModulatedAudio(3),
    sfxProvenance: VALID_PROVENANCE,
    probeExec: noHwProbe,
    runId: 'run_verbs_blind1',
  });
  assert.equal(r1.mode, 'blind-audio');
  assert.equal(r1.slate.width, 320);
  assert.equal(r1.slate.height, 180);
  assert.equal(r1.slate.stemName, 'vo');

  const out2 = path.join(dir, 'blind2.mp4');
  const r2 = await preview(SPEC, {
    mode: 'blind-audio',
    out: out2,
    backendRegistry: reg,
    audio: makeModulatedAudio(3),
    sfxProvenance: VALID_PROVENANCE,
    probeExec: noHwProbe,
    runId: 'run_verbs_blind2',
  });
  assert.equal(r2.mode, 'blind-audio');
  assert.equal(r2.slate.width, 320);
  assert.equal(r2.slate.height, 180);
}));

add('neg', 'verbs.preview 非法 mode 必红', async () => {
  const reg = makeRegistry();
  await assert.rejects(
    preview(SPEC, { mode: 'invalid-mode', backendRegistry: reg }),
    (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT' && err.path === '/mode',
  );
});

add('neg', 'verbs.preview(mode:"clip") 塞入假音效必红拒产', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const out = path.join(dir, 'bad_sfx.mp4');
  await assert.rejects(
    preview(SPEC, {
      mode: 'clip',
      out,
      backendRegistry: reg,
      audio: makeModulatedAudio(3),
      sfxProvenance: { ...VALID_PROVENANCE, sourceKind: 'numpy_sine' },
      probeExec: noHwProbe,
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_SYNTHETIC_SOURCE_REJECTED',
  );
  assert.equal(await fs.stat(out).catch(() => null), null);
}));

add('neg', 'verbs.render() 终渲双守卫不受 preview(mode:"clip") 影响，codecMode:"fast" 仍必红', async () => {
  await assert.rejects(
    render(SPEC, { codecMode: 'fast' }),
    (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT' && err.path === '/codecMode',
  );
});

for (const kind of ['pos', 'neg']) {
  for (const { name, fn } of CASES[kind]) test(`[${kind}] ${name}`, () => { tally[kind] += 1; return fn(); });
}

test('样本分母：verbs preview clip 正负样本全执行', (t) => {
  const line = `PR-E4 verbs-preview-clip 样本分母 pos=${tally.pos}/${CASES.pos.length} neg=${tally.neg}/${CASES.neg.length}`;
  t.diagnostic(line);
  assert.deepEqual(tally, { pos: CASES.pos.length, neg: CASES.neg.length }, line);
});
