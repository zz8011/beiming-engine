// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ALLOWED_GPU_BACKENDS,
  DEFAULT_ALLOWED_MUST_PASS_METRICS,
  NEGATIVE_GATE_CLASSES,
  checkCorruptOrIllegalExr,
  checkMidRunExit,
  checkMissingArtifactOrFrame,
  checkMissingRuntimeOrGpu,
  checkMustPassPresent,
  checkStaleResidue,
  checkZeroOrSkippedSamples,
  evaluateNegativeGates,
  inspectExrBuffer,
  resolveWithinRoot,
} from '../negative-gates.mjs';

const LINES_BY_CODE = { 0: 1, 1: 1, 2: 1, 3: 16, 4: 32, 5: 16, 6: 32, 7: 32, 8: 32, 9: 256, 10: 256, 11: 32 };
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-neg-gates-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function attrBuf(name, type, payload) {
  const size = Buffer.alloc(4);
  size.writeInt32LE(payload.length, 0);
  return Buffer.concat([
    Buffer.from(`${name}\0`, 'latin1'),
    Buffer.from(`${type}\0`, 'latin1'),
    size,
    payload,
  ]);
}

function chlistBuf(names) {
  const parts = [];
  for (const n of names) {
    parts.push(Buffer.from(`${n}\0`, 'utf8'), Buffer.alloc(16, 0));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function box2iBuf(x0, y0, x1, y1) {
  const b = Buffer.alloc(16);
  b.writeInt32LE(x0, 0);
  b.writeInt32LE(y0, 4);
  b.writeInt32LE(x1, 8);
  b.writeInt32LE(y1, 12);
  return b;
}

function buildExr({
  width = 64,
  height = 64,
  codec = 11,
  flags = 0,
  channels = ['R', 'G', 'B'],
  extraAttrs = [],
  chunkOverride = null,
  bodyOverride = null,
  yOverride = null,
  offsetOverride = null,
} = {}) {
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(2 | flags, 0);
  const headerParts = [
    Buffer.from([0x76, 0x2f, 0x31, 0x01]),
    ver,
    attrBuf('dataWindow', 'box2i', box2iBuf(0, 0, width - 1, height - 1)),
    attrBuf('compression', 'compression', Buffer.from([codec])),
    attrBuf('channels', 'chlist', chlistBuf(channels)),
    ...extraAttrs,
    Buffer.from([0]),
  ];
  const header = Buffer.concat(headerParts);
  if (bodyOverride !== null) return Buffer.concat([header, bodyOverride]);
  const lpc = LINES_BY_CODE[codec] ?? 1;
  const fullChunks = Math.ceil(height / lpc);
  const writtenChunks = chunkOverride ?? fullChunks;
  const table = Buffer.alloc(fullChunks * 8);
  const chunks = [];
  let cursor = header.length + table.length;
  for (let i = 0; i < writtenChunks; i++) {
    const payload = Buffer.from([0xaa, 0xbb, 0xcc, i & 0xff]);
    const ch = Buffer.alloc(8 + payload.length);
    ch.writeInt32LE(yOverride ? yOverride(i, lpc) : i * lpc, 0);
    ch.writeInt32LE(payload.length, 4);
    payload.copy(ch, 8);
    table.writeBigUInt64LE(BigInt(offsetOverride ? offsetOverride(i, cursor) : cursor), i * 8);
    chunks.push(ch);
    cursor += ch.length;
  }
  return Buffer.concat([header, table, ...chunks]);
}

function makePassingInput(root) {
  const mp4Path = path.join(root, 'run_1_fp_new_final.mp4');
  fs.writeFileSync(mp4Path, Buffer.from('mp4-data'));
  const exrPath = path.join(root, 'run_1_fp_new_f0000.exr');
  fs.writeFileSync(exrPath, buildExr({ width: 1920, height: 1080, codec: 11 }));
  fs.writeFileSync(
    path.join(root, 'run_1_fp_new_state.json'),
    JSON.stringify({ runId: 'run_1', fingerprint: 'fp_new' }),
  );
  return {
    artifact: { rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [0, 1], mp4Path },
    samples: { totalSamples: 10, passed: 10, skipped: 0, failed: 0 },
    runtime: { requiredTools: ['node'], gpuBackends: ['OPTIX'], probeTool: () => '/usr/bin/node' },
    residue: { dir: root, rootDir: root, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' },
    rubric: {
      mustPass: [
        { metric: 'psnr_db', op: '>=', actual: 42.5, threshold: 40, lane: 'must_pass' },
        { metric: 'license_audit_passed', passed: true },
      ],
    },
    exr: { filePath: exrPath, rootDir: root },
    process: { exitCode: 0, signal: null, timedOut: false, completed: true, stage: 'encode' },
  };
}

test('gate 0: symlink containment, symlink rootDir alias, and O_NOFOLLOW protection', () => {
  withTmp(outer => {
    const realRoot = path.join(outer, 'real');
    const aliasRoot = path.join(outer, 'alias');
    fs.mkdirSync(realRoot);
    fs.symlinkSync(realRoot, aliasRoot);
    const validFile = path.join(realRoot, 'ok.exr');
    fs.writeFileSync(validFile, 'ok');
    const outsideFile = path.join(outer, 'secret.exr');
    fs.writeFileSync(outsideFile, 'secret');
    const outLink = path.join(realRoot, 'out_link.exr');
    fs.symlinkSync(outsideFile, outLink);
    const inLink = path.join(realRoot, 'in_link.exr');
    fs.symlinkSync(validFile, inLink);
    const danglingDir = path.join(realRoot, 'dangling_dir');
    fs.symlinkSync(path.join(outer, 'nope'), danglingDir);

    assert.equal(resolveWithinRoot(aliasRoot, path.join(aliasRoot, 'ok.exr')).ok, true);
    assert.equal(resolveWithinRoot(aliasRoot, validFile).ok, true);
    assert.equal(resolveWithinRoot(aliasRoot, path.join(aliasRoot, 'in_link.exr')).ok, false);
    assert.equal(resolveWithinRoot(aliasRoot, outLink).ok, false);
    assert.equal(resolveWithinRoot(realRoot, path.join(danglingDir, 'x.exr')).ok, false);
    assert.equal(resolveWithinRoot(path.join(outer, 'missing'), 'ok.exr').ok, false);
    assert.equal(resolveWithinRoot(null, inLink).ok, false);
    assert.equal(resolveWithinRoot(null, path.join(aliasRoot, 'ok.exr')).ok, false);
    assert.equal(resolveWithinRoot(null, validFile).ok, true);
  });
});

test('gate 1: missing/duplicate/invalid frames, symlink MP4, and chmod 000 MP4 fail closed', () => {
  withTmp(root => {
    const mp4 = path.join(root, 'out.mp4');
    fs.writeFileSync(mp4, 'data');
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [0, 1], mp4Path: mp4 }).ok, true);
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [0, 0, 1], mp4Path: mp4 }).ok, false);
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [0], mp4Path: mp4 }).ok, false);
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [0, 1.5], mp4Path: mp4 }).ok, false);
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [0, 2], mp4Path: mp4 }).ok, false);
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 2, frames: [], mp4Path: mp4 }).ok, false);

    const linkMp4 = path.join(root, 'link.mp4');
    fs.symlinkSync(mp4, linkMp4);
    assert.equal(checkMissingArtifactOrFrame({ expectedFrom: 0, expectedTo: 1, frames: [0], mp4Path: linkMp4 }).ok, false);

    const emptyMp4 = path.join(root, 'empty.mp4');
    fs.writeFileSync(emptyMp4, '');
    assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 1, frames: [0], mp4Path: emptyMp4 }).ok, false);

    const eacces = msg => Object.assign(new Error(msg), { code: 'EACCES' });
    const denyOpenFs = { ...fs, openSync: () => { throw eacces('denied'); } };
    assert.equal(checkMissingArtifactOrFrame({
      rootDir: root, expectedFrom: 0, expectedTo: 1, frames: [0], mp4Path: mp4, fsImpl: denyOpenFs,
    }).ok, false);

    // P2 regression: huge frame range must fail closed in O(frames.length) without looping.
    assert.equal(checkMissingArtifactOrFrame({
      rootDir: root, expectedFrom: 0, expectedTo: Number.MAX_SAFE_INTEGER, frames: [0], mp4Path: mp4,
    }).ok, false);
    assert.equal(checkMissingArtifactOrFrame({
      rootDir: root, expectedFrom: -Number.MAX_SAFE_INTEGER, expectedTo: Number.MAX_SAFE_INTEGER, frames: [0], mp4Path: mp4,
    }).ok, false);

    if (process.platform !== 'win32' && !isRoot) {
      const lockedMp4 = path.join(root, 'locked.mp4');
      fs.writeFileSync(lockedMp4, 'secret');
      fs.chmodSync(lockedMp4, 0);
      try {
        assert.equal(checkMissingArtifactOrFrame({ rootDir: root, expectedFrom: 0, expectedTo: 1, frames: [0], mp4Path: lockedMp4 }).ok, false);
      } finally {
        fs.chmodSync(lockedMp4, 0o644);
      }
    }
  });
});

test('gate 2: zero, skipped, negative, and non-conserved sample counters fail closed', () => {
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 5, passed: 5, skipped: 0, failed: 0 }).ok, true);
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 5, passed: 4, skipped: 1, failed: 0 }).ok, true);
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 0, passed: 0, skipped: 0, failed: 0 }).ok, false);
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 5, passed: 0, skipped: 5, failed: 0 }).ok, false);
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 100, passed: 1, skipped: 0, failed: 0 }).ok, false);
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 5, passed: 4, skipped: 0, failed: 1 }).ok, false);
  assert.equal(checkZeroOrSkippedSamples({ totalSamples: 5, passed: 5, skipped: -1, failed: 1 }).ok, false);
});

test('gate 3: missing tools, throwing probe, and non-GPU or invalid GPU backends fail closed', () => {
  const probe = () => '/bin/node';
  assert.deepEqual([...DEFAULT_ALLOWED_GPU_BACKENDS], ['OPTIX', 'CUDA', 'HIP', 'METAL', 'ONEAPI']);

  for (const good of [['optix'], [' optix '], ['cuda'], ['HIP'], ['METAL'], ['ONEAPI'], [' optix ', 'cuda']]) {
    const r = checkMissingRuntimeOrGpu({ requiredTools: ['node'], gpuBackends: good, probeTool: probe });
    assert.equal(r.ok, true, `backend ${JSON.stringify(good)} must pass`);
    assert.deepEqual(r.details.gpuBackends, good.map(b => b.trim().toUpperCase()));
  }

  assert.equal(checkMissingRuntimeOrGpu({
    requiredTools: ['node'],
    gpuBackends: ['OPTIX'],
    allowedGpuBackends: DEFAULT_ALLOWED_GPU_BACKENDS,
    probeTool: probe,
  }).ok, true);

  const customOk = checkMissingRuntimeOrGpu({
    requiredTools: ['node'],
    gpuBackends: [' vulkan '],
    allowedGpuBackends: ['vulkan'],
    probeTool: probe,
  });
  assert.equal(customOk.ok, true);
  assert.deepEqual(customOk.details.gpuBackends, ['VULKAN']);
  assert.equal(checkMissingRuntimeOrGpu({
    requiredTools: ['node'],
    gpuBackends: ['VULKAN'],
    allowedGpuBackends: new Set(['vulkan']),
    probeTool: probe,
  }).ok, true);
  assert.equal(checkMissingRuntimeOrGpu({
    requiredTools: ['node'],
    gpuBackends: ['OPTIX'],
    allowedGpuBackends: ['VULKAN'],
    probeTool: probe,
  }).ok, false);

  const badBackends = [
    ['CPU'], ['software'], ['LLVMPIPE'], ['  cpu  '], ['CPU', 'LLVMPIPE'], ['OPTIX', 'CPU'],
    ['UNKNOWN_BACKEND'], ['unknown'], ['UNKNOWN'], [' none '], ['NULL'], ['N/A'], ['UNDEFINED'], ['DISABLED'],
    [], [''], ['   '], [null], [123], ['OPTIX', ''], ['OPTIX', null], ['OPTIX', 123], new Array(1),
    null, 'OPTIX', 123,
  ];
  for (const bad of badBackends) {
    const r = checkMissingRuntimeOrGpu({ requiredTools: ['node'], gpuBackends: bad, probeTool: probe });
    assert.equal(r.ok, false, `backend ${JSON.stringify(bad)} must fail`);
  }

  const badAllowlists = [
    ['CPU'], ['software'], ['LLVMPIPE'], ['  cpu  '], ['OPTIX', 'CPU'], new Set(['CPU']), ['NONE'], ['UNKNOWN'],
    null, 'OPTIX', 123, {}, { has: () => true }, [], new Set(), [''], ['   '], [null], [123], new Array(1),
  ];
  for (const allow of badAllowlists) {
    const gpu = Array.isArray(allow) && typeof allow[0] === 'string' && allow[0].trim() ? [allow[0]] : ['OPTIX'];
    const r = checkMissingRuntimeOrGpu({
      requiredTools: ['node'],
      gpuBackends: gpu,
      allowedGpuBackends: allow,
      probeTool: probe,
    });
    assert.equal(r.ok, false, `allowlist ${JSON.stringify(allow)} must fail`);
  }

  assert.equal(checkMissingRuntimeOrGpu({
    requiredTools: ['node'],
    gpuBackends: ['OPTIX'],
    probeTool: () => { throw new Error('boom'); },
  }).ok, false);
});

test('gate 4: stale residue exact boundary, fingerprint matching, and unreadable dirs fail closed', () => {
  withTmp(root => {
    fs.writeFileSync(path.join(root, 'run_1_fp_new_f0000.exr'), 'x');
    fs.writeFileSync(path.join(root, 'run_1_fp_new_state.json'), JSON.stringify({ runId: 'run_1', fingerprint: 'fp_new' }));
    assert.equal(checkStaleResidue({ dir: root, rootDir: root, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' }).ok, true);

    const badNames = [
      'run_1.dryrun.exr',
      'run_1_f0000.dryrun.exr',
      'run_10_f0000.exr',
      'run_1_dryrun.exr',
      'run_1_fp_new2_f0000.exr',
    ];
    for (const name of badNames) {
      withTmp(sub => {
        fs.writeFileSync(path.join(sub, name), 'stale');
        const fp = name.includes('fp_new2') ? 'fp_new' : null;
        assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1', expectedFingerprint: fp }).ok, false, name);
      });
    }

    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), JSON.stringify({ runId: 'run_1', fingerprint: 'fp_new2' }));
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' }).ok, false);
    });

    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), JSON.stringify({ runId: 'run_2', fingerprint: 'fp_new' }));
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' }).ok, false);
    });

    // P1-1 regression: validate metadata runId even without expectedFingerprint.
    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), JSON.stringify({ runId: 'run_2' }));
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1' }).ok, false);
    });
    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), JSON.stringify({ runId: 'run_1' }));
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1' }).ok, true);
    });
    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), '{not-json');
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1' }).ok, false);
    });
    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), JSON.stringify({}));
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1' }).ok, false);
    });
    withTmp(sub => {
      fs.writeFileSync(path.join(sub, 'run_1_state.json'), JSON.stringify({ fingerprint: 'fp_new' }));
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' }).ok, false);
    });

    // Cross-platform unreadable directory check (Windows lacks POSIX chmod 000 read denial).
    withTmp(sub => {
      const denyDir = Object.assign(new Error('denied'), { code: 'EACCES' });
      const denyReadFs = { ...fs, readdirSync: () => { throw denyDir; } };
      assert.equal(checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1', fsImpl: denyReadFs }).ok, false);
    });

    if (process.platform !== 'win32' && !isRoot) {
      withTmp(sub => {
        const locked = path.join(sub, 'locked');
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0);
        try {
          const res = checkStaleResidue({ dir: sub, rootDir: sub, expectedRunId: 'run_1' });
          assert.equal(res.ok, false);
        } finally {
          fs.chmodSync(locked, 0o755);
        }
      });
    }
  });
});

test('gate 5: deterministic whitelist rejects learned judges, blended scores, and threshold failures', () => {
  const learned = ['HPSv3', 'VideoScore2', 'UnifiedReward', 'PickScore', 'ImageReward', 'llm_judge', 'vlm', 'aesthetic'];
  for (const metric of learned) {
    assert.equal(checkMustPassPresent({ mustPass: [{ metric, actual: 1, threshold: 0 }] }).ok, false, metric);
    assert.equal(checkMustPassPresent({ mustPass: { [metric]: true } }).ok, false, metric);
  }
  const blended = ['totalScore', 'total_score', 'combinedScore', 'combined_score', 'blendedScore', 'blended_score', 'overallScore', 'overall_score'];
  for (const key of blended) {
    assert.equal(checkMustPassPresent({ [key]: 0.99, mustPass: { ssim: true } }).ok, false, key);
  }
  assert.equal(checkMustPassPresent({ mustPass: [{ metric: 'ssim', actual: 0.91, threshold: 0.95 }] }).ok, false);
  assert.equal(checkMustPassPresent({ mustPass: [{ metric: 'tail_latency_sec', op: '<=', actual: 2.1, threshold: 1.5 }] }).ok, false);
  assert.equal(checkMustPassPresent({ mustPass: [{ metric: 'ssim', passed: 1 }] }).ok, false);
  assert.equal(checkMustPassPresent({ mustPass: [{ metric: 'ssim', actual: 0.99, threshold: 0.95, lane: 'reference' }] }).ok, false);
  assert.equal(checkMustPassPresent({ mustPass: { psnr_db: { actual: 41, threshold: 40, op: '>=' }, dof_preserved: true } }).ok, true);
  assert.equal(checkMustPassPresent({ mustPass: { dof_preserved: true, ssim: { actual: 0.5, threshold: 0.9 } } }).ok, false);
  for (const badOp of ['toString', 'valueOf', 'constructor', '__proto__']) {
    assert.equal(checkMustPassPresent({ mustPass: [{ metric: 'ssim', op: badOp, actual: 0.1, threshold: 0.9 }] }).ok, false, badOp);
  }
  assert.equal(DEFAULT_ALLOWED_MUST_PASS_METRICS.has('psnr_db'), true);
});

test('gate 6: OpenEXR 3.4 HTJ2K32 34-chunk, lossy codecs, flags, duplicates, and >1 MiB headers', () => {
  const ok1080 = buildExr({ width: 1920, height: 1080, codec: 11 });
  const rOk = inspectExrBuffer(ok1080);
  assert.equal(rOk.ok, true);
  assert.equal(rOk.chunkCount, 34);
  for (const badReq of [null, [], 'RGB', ['R', 123], ['']]) {
    assert.equal(inspectExrBuffer(ok1080, { requiredChannels: badReq }).ok, false);
  }

  const trunc25 = buildExr({ width: 1920, height: 1080, codec: 11, chunkOverride: 25 });
  assert.equal(inspectExrBuffer(trunc25).ok, false);

  const ok256 = buildExr({ width: 1920, height: 1080, codec: 10 });
  assert.equal(inspectExrBuffer(ok256).chunkCount, 5);
  assert.equal(inspectExrBuffer(buildExr({ width: 1920, height: 1080, codec: 10, chunkOverride: 4 })).ok, false);

  for (const lossy of [5, 6, 7, 8, 9]) {
    const b = buildExr({ codec: lossy });
    assert.equal(inspectExrBuffer(b).ok, false, `lossy ${lossy} must fail`);
    assert.equal(inspectExrBuffer(b, { forbidLossy: false }).ok, true, `lossy ${lossy} allowed when forbidLossy=false`);
  }

  assert.equal(inspectExrBuffer(buildExr({ flags: 0x200 })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ flags: 0x800 })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ flags: 0x1000 })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ extraAttrs: [attrBuf('compression', 'compression', Buffer.from([11]))] })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ channels: ['R', 'R', 'G', 'B'] })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ bodyOverride: Buffer.from([0x01]) })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ offsetOverride: () => 999999 })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ yOverride: () => 99 })).ok, false);
  assert.equal(inspectExrBuffer(buildExr({ channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G', 'ViewLayer.Combined.B'] })).ok, true);
  assert.equal(inspectExrBuffer(buildExr({ channels: ['LayerA.R', 'LayerB.G', 'LayerB.B'] })).ok, false);

  const bigAttr = attrBuf('customBig', 'string', Buffer.alloc(1024 * 1024 + 64, 0x41));
  assert.equal(inspectExrBuffer(buildExr({ extraAttrs: [bigAttr] })).ok, true);

  withTmp(root => {
    const exr = path.join(root, 'bad.exr');
    fs.writeFileSync(exr, trunc25);
    assert.equal(checkCorruptOrIllegalExr({ filePath: exr, rootDir: root }).ok, false);
    const link = path.join(root, 'link.exr');
    fs.symlinkSync(exr, link);
    assert.equal(checkCorruptOrIllegalExr({ filePath: link, rootDir: root }).ok, false);
  });
});

test('gate 7 & aggregate evaluateNegativeGates + open-core/LOC/readability hygiene', () => {
  assert.equal(checkMidRunExit({ exitCode: 0 }).ok, true);
  assert.equal(checkMidRunExit({ exitCode: 2 }).ok, false);
  assert.equal(checkMidRunExit({ exitCode: 0, signal: 'SIGKILL' }).ok, false);
  assert.equal(checkMidRunExit({ exitCode: 0, timedOut: true }).ok, false);
  assert.equal(checkMidRunExit({ exitCode: 0, completed: false }).ok, false);
  assert.equal(checkMidRunExit({ exitCode: 0, completed: 1 }).ok, false);

  // P1-2 regression: null/non-object payloads must fail closed without throwing TypeError.
  for (const badPayload of [null, undefined, 0, 'bad', []]) {
    const res = evaluateNegativeGates(badPayload);
    assert.equal(res.ok, false);
    assert.notEqual(res.exitCode, 0);
  }
  const allNull = evaluateNegativeGates({
    artifact: null, samples: null, runtime: null, residue: null, rubric: null, rubricOptions: null, exr: null, process: null,
  });
  assert.equal(allNull.ok, false);
  assert.notEqual(allNull.exitCode, 0);
  assert.equal(allNull.details.failed, NEGATIVE_GATE_CLASSES.length);
  for (const fn of [
    checkMissingArtifactOrFrame, checkZeroOrSkippedSamples, checkMissingRuntimeOrGpu,
    checkStaleResidue, checkMustPassPresent, checkCorruptOrIllegalExr, checkMidRunExit,
  ]) {
    assert.equal(fn(null).ok, false);
  }

  withTmp(root => {
    const okRes = evaluateNegativeGates(makePassingInput(root));
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.details.denominator, NEGATIVE_GATE_CLASSES.length);
    const badInput = makePassingInput(root);
    badInput.process.exitCode = 1;
    const badRes = evaluateNegativeGates(badInput);
    assert.equal(badRes.ok, false);
    assert.notEqual(badRes.exitCode, 0);
  });

  const testPath = fileURLToPath(import.meta.url);
  const srcPath = path.resolve(path.dirname(testPath), '../negative-gates.mjs');
  const src = fs.readFileSync(srcPath, 'utf8');
  const testSrc = fs.readFileSync(testPath, 'utf8');
  const forbidden = ['dream', 'critic'].join('_');
  assert.equal(src.toLowerCase().includes(forbidden), false);
  assert.equal(testSrc.toLowerCase().includes(forbidden), false);

  const allLines = src.split('\n');
  const prodLines = allLines.filter(l => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*');
  });
  assert.ok(prodLines.length <= 365, `expected <= 365 prod LOC, got ${prodLines.length}`);
  assert.deepEqual(
    allLines.map((l, i) => (l.length > 120 ? i + 1 : 0)).filter(Boolean),
    [],
    'every line must be <= 120 chars',
  );
  const packedLines = allLines
    .map((l, i) => ({ line: i + 1, text: l }))
    .filter(({ text }) => {
      const t = text.trim();
      return !t.startsWith('//') && !t.startsWith('for (') && t.includes(';') && t.indexOf(';') < t.lastIndexOf(';');
    });
  assert.deepEqual(packedLines, [], 'no multi-statement semicolon packing');
});
