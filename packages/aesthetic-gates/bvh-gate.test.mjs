// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Comprehensive tests for the headless Blender BVH interpenetration gate (7 negative classes + real Blender + 5x concurrency).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BVH_GATE_SCHEMA_VERSION,
  BVH_GATE_EXIT_CODES,
  DEFAULT_BVH_OPTIONS,
  BvhGateError,
  normalizeIgnorePairs,
  validateBvhReport,
  detectBlenderBinary,
  runBvhInterpenetrationGate,
} from './index.mjs';
import { runBoundedSync } from './bvh-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(HERE, 'bvh-gate.mjs');
const PY_PATH = path.join(HERE, 'bvh-interpenetration-gate.py');

const counters = { positive: 0, negative: 0, classes: new Set() };
const pos = fn => { const r = fn(); counters.positive += 1; return r; };
const neg = (cls, fn) => { const r = fn(); counters.negative += 1; counters.classes.add(cls); return r; };

function makeTempDir(prefix = 'bvh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listGateTempDirs() {
  return new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('beiming-bvh-gate-')));
}

function makeReport(overrides = {}) {
  return {
    schema_version: BVH_GATE_SCHEMA_VERSION,
    ok: true,
    code: 'OK',
    blender_version: '5.2.3',
    epsilon: 0,
    max_intersections: 0,
    allow_single_object: false,
    frame_count: 1,
    object_count: 2,
    checked_pairs: 1,
    ignored_pairs_matched: 0,
    total_intersections: 0,
    worst_frame: 1,
    worst_pair: null,
    frames: [{ frame: 1, object_count: 2, checked_pairs: 1, ignored_pairs_matched: 0, intersections: 0 }],
    pairs: [],
    ...overrides,
  };
}

function makeExecPathStub(stubDir, name, scriptBody) {
  const jsPath = path.join(stubDir, `${name}.mjs`);
  fs.writeFileSync(jsPath, scriptBody, 'utf8');
  return (_bin, args, opts) => spawnSync(process.execPath, [jsPath, ...args], opts);
}

function getArgVal(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

function makeGlb(doc = { asset: { version: '2.0' } }, bin = null) {
  const rawJson = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonBuf = Buffer.concat([rawJson, Buffer.alloc((4 - (rawJson.length % 4)) % 4, 0x20)]);
  const hdr = Buffer.alloc(12);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonBuf.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const parts = [hdr, jh, jsonBuf];
  if (bin) {
    const binBuf = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
    const bh = Buffer.alloc(8);
    bh.writeUInt32LE(binBuf.length, 0);
    bh.writeUInt32LE(0x004e4942, 4);
    parts.push(bh, binBuf);
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  hdr.writeUInt32LE(0x46546c67, 0);
  hdr.writeUInt32LE(2, 4);
  hdr.writeUInt32LE(total, 8);
  return Buffer.concat(parts);
}

test('positive samples: exports, normalization, stub E2E, flags, multi-frame, threshold & CLI', () => {
  const dir = makeTempDir();
  try {
    const input = path.join(dir, 'scene.glb');
    const outReport = path.join(dir, 'out.json');
    fs.writeFileSync(input, makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 4 }], images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }] }, Buffer.alloc(4)));

    pos(() => {
      assert.equal(BVH_GATE_SCHEMA_VERSION, 'beiming.bvh-interpenetration-gate.v1');
      assert.deepEqual(BVH_GATE_EXIT_CODES, { OK: 0, USAGE: 2, RUNTIME_ERROR: 3, FAIL: 4 });
      assert.equal(DEFAULT_BVH_OPTIONS.maxIntersections, 0);
      assert.equal(new BvhGateError('X', 'm').code, 'X');
    });

    pos(() => {
      assert.deepEqual(normalizeIgnorePairs([['B', 'A'], ['a', 'c'], ['A', 'B'], [' d ', ' b ']]), [['A', 'B'], ['a', 'c'], ['b', 'd']]);
      assert.deepEqual(normalizeIgnorePairs(null), []);
    });

    let capturedArgs = null;
    const passStub = makeExecPathStub(dir, 'pass', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const rIdx = args.indexOf('--report');
      fs.writeFileSync(args[rIdx + 1], JSON.stringify(${JSON.stringify(makeReport())}));
      process.exit(0);
    `);

    pos(() => {
      const res = runBvhInterpenetrationGate(input, {
        reportPath: outReport,
        ignorePairs: [['B', 'A']],
        includeObjects: ['Chair,Red', 'Table'],
        excludeObjects: ['Helper,Tmp'],
        frames: '1,2,3',
        runCommand: (_bin, args, opts) => {
          capturedArgs = args;
          return passStub(_bin, args, opts);
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.code, 'OK');
      assert.equal(res.exitCode, 0);
      assert.ok(fs.existsSync(outReport));
      const pyIdx = capturedArgs.indexOf('--python');
      assert.ok(pyIdx > 0);
      assert.ok(capturedArgs.slice(0, pyIdx).includes('--background'));
      assert.ok(capturedArgs.slice(0, pyIdx).includes('--factory-startup'));
      assert.ok(capturedArgs.slice(0, pyIdx).includes('--disable-autoexec'));
      assert.equal(capturedArgs[pyIdx + 1], PY_PATH);
      assert.ok(capturedArgs.includes('--'));
      assert.equal(getArgVal(capturedArgs, '--ignore-pairs'), '[["A","B"]]');
      assert.equal(getArgVal(capturedArgs, '--include-objects-json'), '["Chair,Red","Table"]');
      assert.equal(getArgVal(capturedArgs, '--exclude-objects-json'), '["Helper,Tmp"]');
      assert.equal(getArgVal(capturedArgs, '--frames'), '1,2,3');
      assert.equal(getArgVal(capturedArgs, '--max-frames'), '1000');
    });

    pos(() => {
      const multi = makeReport({
        frame_count: 3,
        checked_pairs: 3,
        total_intersections: 12,
        worst_frame: 2,
        worst_pair: { a: 'CubeA', b: 'CubeB', frame: 2, intersections: 9 },
        frames: [
          { frame: 1, object_count: 2, checked_pairs: 1, ignored_pairs_matched: 0, intersections: 0 },
          { frame: 2, object_count: 2, checked_pairs: 1, ignored_pairs_matched: 0, intersections: 9 },
          { frame: 3, object_count: 2, checked_pairs: 1, ignored_pairs_matched: 0, intersections: 3 },
        ],
        pairs: [
          { a: 'CubeA', b: 'CubeB', frame: 2, intersections: 9 },
          { a: 'CubeA', b: 'CubeB', frame: 3, intersections: 3 },
        ],
      });
      const vPass = validateBvhReport(multi, { maxIntersections: 12 });
      assert.equal(vPass.ok, true);
      assert.equal(vPass.report.worst_frame, 2);
      assert.equal(vPass.report.worst_pair.intersections, 9);
    });

    pos(() => {
      const ignored = makeReport({ checked_pairs: 0, ignored_pairs_matched: 1, frames: [{ frame: 1, object_count: 2, checked_pairs: 0, ignored_pairs_matched: 1, intersections: 0 }] });
      assert.equal(validateBvhReport(ignored).ok, true);
    });

    pos(() => {
      const single = makeReport({ object_count: 1, checked_pairs: 0, frames: [{ frame: 1, object_count: 1, checked_pairs: 0, ignored_pairs_matched: 0, intersections: 0 }] });
      assert.equal(validateBvhReport(single, { allowSingleObject: true }).ok, true);
    });

    pos(() => {
      let rootArgs = null;
      const res = runBvhInterpenetrationGate(input, { allowedRoot: dir, runCommand: (_b, a, o) => { rootArgs = a; return passStub(_b, a, o); } });
      assert.equal(res.ok, true);
      assert.equal(getArgVal(rootArgs, '--allowed-root'), fs.realpathSync(dir));
    });

    pos(() => {
      const cliHelp = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
      assert.equal(cliHelp.status, 0);
      assert.match(cliHelp.stdout, /bvh-gate\.mjs/);
    });

    pos(() => {
      const validBuf = path.join(dir, 'buffer.bin');
      const validGltf = path.join(dir, 'ok.gltf');
      fs.writeFileSync(validBuf, Buffer.alloc(16));
      fs.writeFileSync(validGltf, JSON.stringify({
        asset: { version: '2.0' },
        buffers: [{ byteLength: 16, uri: 'buffer.bin' }, { byteLength: 3, uri: 'data:application/octet-stream;base64,AAAA' }],
        images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }],
      }));
      const res = runBvhInterpenetrationGate(validGltf, { allowedRoot: dir, runCommand: passStub });
      assert.equal(res.ok, true);
    });

    pos(() => {
      const localTex = path.join(dir, 'local.png');
      const localMtl = path.join(dir, 'local.mtl');
      const localObj = path.join(dir, 'local.obj');
      fs.writeFileSync(localTex, Buffer.alloc(8));
      fs.writeFileSync(localMtl, 'newmtl M\nmap_Kd -s 1 1 1 -o 0 0 0 local.png\n');
      fs.writeFileSync(localObj, 'mtllib local.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
      const res = runBvhInterpenetrationGate(localObj, { allowedRoot: dir, runCommand: passStub });
      assert.equal(res.ok, true);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('negative classes 1-7: fail-closed coverage across all 7 required classes', () => {
  const root = makeTempDir('bvh-root-');
  const outside = makeTempDir('bvh-out-');
  try {
    const validInput = path.join(root, 'ok.glb');
    const outsideInput = path.join(outside, 'secret.glb');
    const subDir = path.join(root, 'fake.glb');
    const symlinkIn = path.join(root, 'link.glb');
    const hardlinkSrc = path.join(outside, 'hard-src.glb');
    const hardlinkDst = path.join(root, 'hard.glb');
    const symlinkOut = path.join(root, 'out-link.json');
    const danglingOut = path.join(root, 'dangling.json');
    const staleReport = path.join(root, 'stale.json');
    fs.writeFileSync(validInput, makeGlb());
    fs.writeFileSync(outsideInput, makeGlb());
    fs.mkdirSync(subDir);
    fs.writeFileSync(hardlinkSrc, makeGlb());
    fs.linkSync(hardlinkSrc, hardlinkDst);
    let canSymlink = true;
    try {
      fs.symlinkSync(outsideInput, symlinkIn);
      fs.symlinkSync(path.join(outside, 'report.json'), symlinkOut);
      fs.symlinkSync(path.join(outside, 'missing-target.json'), danglingOut);
    } catch (e) {
      if (process.platform === 'win32' && e.code === 'EPERM') canSymlink = false;
      else throw e;
    }

    // Class 1: Missing artifacts
    neg(1, () => assert.equal(runBvhInterpenetrationGate(path.join(root, 'missing.glb')).code, 'MISSING_INPUT'));
    neg(1, () => assert.equal(runBvhInterpenetrationGate(path.join(root, 'missing.blend')).code, 'MISSING_INPUT'));
    neg(1, () => assert.equal(runBvhInterpenetrationGate('').code, 'INVALID_INPUT'));
    neg(1, () => assert.equal(runBvhInterpenetrationGate(subDir).code, 'INVALID_INPUT'));

    // Class 2: Zero samples / insufficient objects
    neg(2, () => assert.equal(runBvhInterpenetrationGate(validInput, { frames: '1:0:1' }).code, 'INVALID_INPUT'));
    neg(2, () => assert.equal(validateBvhReport(makeReport({ frame_count: 0, frames: [] })).code, 'EMPTY_SCENE'));
    neg(2, () => assert.equal(validateBvhReport(makeReport({ object_count: 0 })).code, 'EMPTY_SCENE'));
    neg(2, () => assert.equal(validateBvhReport(makeReport({ object_count: 1 })).code, 'INSUFFICIENT_OBJECTS'));

    // Class 3: Missing runtime binary
    neg(3, () => assert.equal(runBvhInterpenetrationGate(validInput, { blenderBin: '/nonexistent/blender-missing-bin' }).code, 'BLENDER_UNAVAILABLE'));
    neg(3, () => assert.equal(detectBlenderBinary({ blenderBin: '/nonexistent/blender-missing-bin' }).available, false));

    // Class 4: Stale PASS report, anti-overwrite input guards, & path escapes
    const crashStub = makeExecPathStub(root, 'crash', 'process.exit(1);');
    neg(4, () => {
      fs.writeFileSync(staleReport, JSON.stringify(makeReport()));
      const res = runBvhInterpenetrationGate(validInput, { reportPath: staleReport, allowedRoot: root, runCommand: crashStub });
      assert.equal(res.ok, false);
      assert.equal(fs.existsSync(staleReport), false, 'stale PASS report must be removed');
    });
    neg(4, () => {
      const beforeBytes = fs.readFileSync(validInput, 'utf8');
      const sameRes = runBvhInterpenetrationGate(validInput, { reportPath: validInput, runCommand: crashStub });
      assert.equal(sameRes.ok, false);
      assert.equal(sameRes.code, 'INVALID_OPTION');
      assert.equal(fs.readFileSync(validInput, 'utf8'), beforeBytes, 'input asset must not be deleted');
    });
    neg(4, () => {
      const beforeBytes = fs.readFileSync(validInput, 'utf8');
      const hlReport = path.join(root, 'input-hardlink.json');
      fs.linkSync(validInput, hlReport);
      const hlRes = runBvhInterpenetrationGate(validInput, { reportPath: hlReport, runCommand: crashStub });
      assert.equal(hlRes.ok, false);
      assert.equal(hlRes.code, 'INVALID_OPTION');
      assert.equal(fs.readFileSync(validInput, 'utf8'), beforeBytes, 'hardlinked input must not be deleted');
      fs.rmSync(hlReport, { force: true });
    });
    neg(4, () => {
      const beforeBytes = fs.readFileSync(validInput, 'utf8');
      const slReport = path.join(root, 'input-symlink.json');
      let made = false;
      try { fs.symlinkSync(validInput, slReport); made = true; } catch (e) { if (process.platform !== 'win32' || e.code !== 'EPERM') throw e; }
      if (made) {
        const slRes = runBvhInterpenetrationGate(validInput, { reportPath: slReport, runCommand: crashStub });
        assert.equal(slRes.ok, false);
        assert.equal(fs.readFileSync(validInput, 'utf8'), beforeBytes, 'symlinked input must not be deleted');
        fs.rmSync(slReport, { force: true });
      }
    });
    neg(4, () => assert.equal(runBvhInterpenetrationGate('../escape.glb', { allowedRoot: root }).code, 'PATH_ESCAPE'));
    if (canSymlink) neg(4, () => assert.equal(runBvhInterpenetrationGate(symlinkIn, { allowedRoot: root }).code, 'PATH_ESCAPE'));
    neg(4, () => assert.equal(runBvhInterpenetrationGate(hardlinkDst, { allowedRoot: root }).code, 'PATH_ESCAPE'));
    if (canSymlink) neg(4, () => assert.equal(runBvhInterpenetrationGate(validInput, { reportPath: symlinkOut, allowedRoot: root }).code, 'PATH_ESCAPE'));
    if (canSymlink) neg(4, () => assert.equal(runBvhInterpenetrationGate(validInput, { reportPath: danglingOut, allowedRoot: root }).code, 'PATH_ESCAPE'));

    // Class 5: Reference-only / missing required fields
    neg(5, () => { const r = makeReport(); delete r.schema_version; assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT'); });
    neg(5, () => { const r = makeReport(); delete r.ok; assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT'); });
    neg(5, () => { const r = makeReport(); delete r.checked_pairs; assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT'); });
    neg(5, () => { const r = makeReport(); delete r.pairs; assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT'); });
    neg(5, () => { const r = makeReport(); delete r.worst_frame; assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT'); });
    neg(5, () => assert.equal(validateBvhReport(makeReport({ checked_pairs: 0, ignored_pairs_matched: 0 })).code, 'CORRUPT_REPORT'));

    // Class 6: Corrupt / invalid inputs & values
    const corruptStub = makeExecPathStub(root, 'corrupt', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], '{broken-json');
      process.exit(0);
    `);
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: corruptStub }).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: Number.NaN })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: -1 })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: 1.5 })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(path.join(root, 'bad.py')).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(`${validInput}\0.glb`).code, 'PATH_ESCAPE'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { epsilon: -0.1 }).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { maxIntersections: 1.2 }).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { frames: '1:50', maxFrames: 10 }).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { maxFrames: 1001 }).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: 'true' })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: 1 })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: null })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: true, code: 'INTERPENETRATION_DETECTED' })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: false, code: 'OK' })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport(), { maxIntersections: Number.NaN }).code, 'INVALID_OPTION'));
    neg(6, () => assert.equal(validateBvhReport(makeReport(), { maxIntersections: Number.POSITIVE_INFINITY }).code, 'INVALID_OPTION'));
    neg(6, () => assert.equal(validateBvhReport(makeReport(), { maxIntersections: -1 }).code, 'INVALID_OPTION'));
    neg(6, () => assert.equal(validateBvhReport(makeReport(), { maxIntersections: '0' }).code, 'INVALID_OPTION'));
    neg(6, () => assert.equal(validateBvhReport(makeReport(), { maxIntersections: null }).code, 'INVALID_OPTION'));
    neg(6, () => {
      fs.writeFileSync(staleReport, JSON.stringify(makeReport()));
      const cRes = runBvhInterpenetrationGate(validInput, { reportPath: staleReport, runCommand: corruptStub });
      assert.equal(cRes.code, 'CORRUPT_REPORT');
      assert.equal(fs.existsSync(staleReport), false, 'corrupt run must not leave stale PASS report');
    });
    neg(6, () => assert.throws(() => normalizeIgnorePairs([['A', 'A']]), BvhGateError));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: 5 })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: false, code: 'INTERPENETRATION_DETECTED', total_intersections: 0 })).code, 'CORRUPT_REPORT'));

    // Class 7: Mid-run failures (exit 1, exit 4, partial report, timeout, signal, exit 0 lie)
    const hitReport = makeReport({
      ok: false, code: 'INTERPENETRATION_DETECTED', total_intersections: 4,
      worst_pair: { a: 'A', b: 'B', frame: 1, intersections: 4 },
      frames: [{ frame: 1, object_count: 2, checked_pairs: 1, ignored_pairs_matched: 0, intersections: 4 }],
      pairs: [{ a: 'A', b: 'B', frame: 1, intersections: 4 }],
    });
    const hitStub = exitCode => makeExecPathStub(root, `hit-${exitCode}`, `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], JSON.stringify(${JSON.stringify(hitReport)}));
      process.exit(${exitCode});
    `);
    const partialStub = makeExecPathStub(root, 'partial', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], '{"schema_version":"');
      process.exit(3);
    `);
    const emptyExit0Stub = makeExecPathStub(root, 'empty0', 'process.exit(0);');
    neg(7, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: crashStub }).code, 'BLENDER_FAILED'));
    neg(7, () => {
      const diagOut = path.join(root, 'diag-hit.json');
      const res = runBvhInterpenetrationGate(validInput, { reportPath: diagOut, runCommand: hitStub(4) });
      assert.equal(res.code, 'INTERPENETRATION_DETECTED');
      assert.equal(res.exitCode, 4);
      assert.ok(fs.existsSync(diagOut), 'valid failure diagnostic report must be preserved');
      const saved = JSON.parse(fs.readFileSync(diagOut, 'utf8'));
      assert.equal(saved.ok, false);
      assert.equal(saved.code, 'INTERPENETRATION_DETECTED');
      assert.equal(saved.total_intersections, 4);
    });
    neg(7, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: partialStub }).code, 'CORRUPT_REPORT'));
    neg(7, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: () => ({ error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), status: null, signal: null }) }).code, 'BLENDER_TIMEOUT'));
    neg(7, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: () => ({ error: null, status: null, signal: 'SIGKILL' }) }).code, 'BLENDER_TIMEOUT'));
    neg(7, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: hitStub(0) }).code, 'INTERPENETRATION_DETECTED'));
    neg(7, () => assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: emptyExit0Stub }).code, 'CORRUPT_REPORT'));

    // P1-2: Explicit empty whitelist includeObjects: [] must fail-closed (never fail-open)
    const blindPassStub = makeExecPathStub(root, 'blind-pass', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], JSON.stringify(${JSON.stringify(makeReport())}));
      process.exit(0);
    `);
    neg(2, () => {
      fs.writeFileSync(staleReport, JSON.stringify(makeReport()));
      const res = runBvhInterpenetrationGate(validInput, { includeObjects: [], reportPath: staleReport, runCommand: blindPassStub });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'EMPTY_SCENE');
      assert.equal(res.exitCode, 4);
      assert.equal(fs.existsSync(staleReport), false, 'empty whitelist must remove stale PASS report');
    });
    neg(2, () => {
      const cliJson = spawnSync(process.execPath, [CLI_PATH, '--input', validInput, '--include-objects-json', '[]'], { encoding: 'utf8' });
      assert.equal(cliJson.status, 4);
      assert.equal(JSON.parse(cliJson.stdout).code, 'EMPTY_SCENE');
    });
    neg(2, () => {
      const cliCsv = spawnSync(process.execPath, [CLI_PATH, '--input', validInput, '--include-objects', ''], { encoding: 'utf8' });
      assert.equal(cliCsv.status, 4);
      assert.equal(JSON.parse(cliCsv.stdout).code, 'EMPTY_SCENE');
    });

    // P1-3: Sanitized child env + explicit maxBuffer + SIGKILL process-tree cleanup
    neg(7, () => {
      const poison = { BLENDER_SYSTEM_SCRIPTS: '/tmp/evil-sys', BLENDER_USER_SCRIPTS: '/tmp/evil-usr', PYTHONPATH: '/tmp/evil-py', LD_PRELOAD: '/tmp/evil.so' };
      const saved = Object.fromEntries(Object.keys(poison).map(k => [k, process.env[k]]));
      Object.assign(process.env, poison);
      try {
        let seenDetectOpts = null, seenRunOpts = null;
        detectBlenderBinary({ runCommand: (_b, _a, o) => { seenDetectOpts = o; return { status: 0, stdout: 'Blender 5.2.3', stderr: '' }; } });
        runBvhInterpenetrationGate(validInput, { runCommand: (_b, _a, o) => { seenRunOpts = o; return { status: 1, stdout: '', stderr: '' }; } });
        for (const o of [seenDetectOpts, seenRunOpts]) {
          assert.ok(o?.env && typeof o.env === 'object');
          for (const k of Object.keys(poison)) assert.equal(o.env[k], undefined, `child env must strip ${k}`);
          assert.ok(Number.isSafeInteger(o.maxBuffer) && o.maxBuffer > 0, 'maxBuffer must be explicitly set');
          assert.equal(o.killSignal, 'SIGKILL');
        }
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    });
    neg(7, () => {
      // Deterministic cross-platform process-tree timeout test (no wall-clock upper-bound assertion):
      // grandchild inherits stdio pipes AND parent writes gc.pid synchronously before sleeping.
      const gcPidFile = path.join(root, 'gc.pid');
      const hangScript = path.join(root, 'tree-hang.mjs');
      fs.writeFileSync(hangScript, `
        import { spawn } from 'node:child_process';
        import fs from 'node:fs';
        const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
        fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
        setTimeout(() => {}, 60000);
      `, 'utf8');
      const assertPidDead = pid => {
        const deadline = Date.now() + 2000;
        let alive = true;
        while (Date.now() < deadline) {
          try { process.kill(pid, 0); } catch { alive = false; break; }
        }
        assert.equal(alive, false, `grandchild PID ${pid} must be terminated on timeout`);
      };
      // 1) Cross-platform real watchdog path (runs on both POSIX & Windows, kills live tree before parent dies)
      const wdRes = runBoundedSync(process.execPath, [hangScript], { timeout: 1500 });
      assert.equal(wdRes.error?.code, 'ETIMEDOUT');
      assert.equal(fs.existsSync(gcPidFile), true, 'gc.pid must exist before timeout so grandchild death is actually verified');
      assertPidDead(Number(fs.readFileSync(gcPidFile, 'utf8')));

      // 2) Full runBvhInterpenetrationGate E2E default watchdog path on POSIX via real executable wrapper
      //    (also covers parent exiting early while grandchild holds inherited stdio open)
      if (process.platform !== 'win32') {
        fs.rmSync(gcPidFile, { force: true });
        const fakeBlender = path.join(root, 'fake-blender.sh');
        fs.writeFileSync(fakeBlender, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(hangScript)} "$@"\n`, 'utf8');
        fs.chmodSync(fakeBlender, 0o755);
        const res = runBvhInterpenetrationGate(validInput, { blenderBin: fakeBlender, timeoutMs: 1500 });
        assert.equal(res.code, 'BLENDER_TIMEOUT');
        assert.equal(fs.existsSync(gcPidFile), true, 'E2E gc.pid must exist before timeout');
        assertPidDead(Number(fs.readFileSync(gcPidFile, 'utf8')));

        const earlyPidFile = path.join(root, 'gc-early.pid');
        const earlyScript = path.join(root, 'early-exit.mjs');
        fs.writeFileSync(earlyScript, `
          import { spawn } from 'node:child_process';
          import fs from 'node:fs';
          const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
          fs.writeFileSync(${JSON.stringify(earlyPidFile)}, String(gc.pid));
          process.exit(0);
        `, 'utf8');
        const earlyRes = runBoundedSync(process.execPath, [earlyScript], { timeout: 1500 });
        assert.equal(earlyRes.error?.code, 'ETIMEDOUT');
        assert.equal(fs.existsSync(earlyPidFile), true, 'early-exit gc-early.pid must exist before timeout');
        assertPidDead(Number(fs.readFileSync(earlyPidFile, 'utf8')));
      }
    });

    // P1-4: .gltf external buffers/images URI sandbox enforcement (before launching Blender)
    const extBin = path.join(outside, 'ext.bin');
    fs.writeFileSync(extBin, Buffer.alloc(16));
    const assertGltfBlocked = (name, doc, expectedCode = 'PATH_ESCAPE') => {
      const p = path.join(root, name);
      fs.writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
      let ran = false;
      const res = runBvhInterpenetrationGate(p, { allowedRoot: root, runCommand: () => { ran = true; return { status: 0, stdout: '', stderr: '' }; } });
      assert.equal(res.ok, false);
      assert.equal(res.code, expectedCode, `${name} expected ${expectedCode}, got ${res.code}`);
      assert.equal(ran, false, `Blender must not run for blocked glTF ${name}`);
    };
    neg(4, () => assertGltfBlocked('esc-rel.gltf', { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: '../outside/ext.bin' }] }));
    neg(4, () => assertGltfBlocked('esc-abs.gltf', { asset: { version: '2.0' }, images: [{ uri: '/etc/passwd' }] }));
    neg(4, () => assertGltfBlocked('esc-file.gltf', { asset: { version: '2.0' }, images: [{ uri: 'file:///etc/passwd' }] }));
    neg(4, () => assertGltfBlocked('esc-http.gltf', { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'http://example.invalid/a.bin' }] }));
    neg(4, () => assertGltfBlocked('esc-pct.gltf', { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: '%2e%2e/outside.bin' }] }));
    neg(4, () => assertGltfBlocked('esc-bs.gltf', { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'sub\\..\\outside.bin' }] }));
    neg(6, () => assertGltfBlocked('corrupt.gltf', '{not-json', 'INVALID_INPUT'));
    const hlExt = path.join(root, 'hard-ext.bin');
    fs.linkSync(extBin, hlExt);
    neg(4, () => assertGltfBlocked('esc-hard.gltf', { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'hard-ext.bin' }] }));
    if (canSymlink) {
      const slExt = path.join(root, 'sym-ext.bin');
      fs.symlinkSync(extBin, slExt);
      neg(4, () => assertGltfBlocked('esc-sym.gltf', { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'sym-ext.bin' }] }));
    }

    // R3 P1-1: .glb binary JSON chunk (0x4E4F534A) external URI & header sandbox
    const assertGlbBlocked = (name, buf, expectedCode = 'PATH_ESCAPE') => {
      const p = path.join(root, name);
      fs.writeFileSync(p, buf);
      let ran = false;
      const res = runBvhInterpenetrationGate(p, { allowedRoot: root, runCommand: () => { ran = true; return { status: 0, stdout: '', stderr: '' }; } });
      assert.equal(res.ok, false);
      assert.equal(res.code, expectedCode, `${name} expected ${expectedCode}, got ${res.code}`);
      assert.equal(ran, false, `Blender must not run for blocked GLB ${name}`);
    };
    neg(4, () => assertGlbBlocked('esc-rel.glb', makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: '../outside/ext.bin' }] })));
    neg(4, () => assertGlbBlocked('esc-abs.glb', makeGlb({ asset: { version: '2.0' }, images: [{ uri: '/etc/passwd' }] })));
    neg(4, () => assertGlbBlocked('esc-file.glb', makeGlb({ asset: { version: '2.0' }, images: [{ uri: 'file:///etc/passwd' }] })));
    neg(4, () => assertGlbBlocked('esc-pct.glb', makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: '%2e%2e/outside.bin' }] })));
    neg(4, () => assertGlbBlocked('esc-bs.glb', makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'sub\\..\\outside.bin' }] })));
    neg(4, () => assertGlbBlocked('esc-hard.glb', makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'hard-ext.bin' }] })));
    if (canSymlink) neg(4, () => assertGlbBlocked('esc-sym.glb', makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'sym-ext.bin' }] })));
    neg(6, () => assertGlbBlocked('trunc.glb', Buffer.from('glTF'), 'INVALID_INPUT'));
    neg(6, () => { const b = makeGlb(); b.writeUInt32LE(0xdeadbeef, 0); assertGlbBlocked('bad-magic.glb', b, 'INVALID_INPUT'); });
    neg(6, () => { const b = makeGlb(); b.writeUInt32LE(1, 4); assertGlbBlocked('bad-ver.glb', b, 'INVALID_INPUT'); });
    neg(6, () => { const b = makeGlb(); b.writeUInt32LE(0x004e4942, 16); assertGlbBlocked('bad-chunk.glb', b, 'INVALID_INPUT'); });
    neg(6, () => { const b = makeGlb(); b.writeUInt32LE(b.length + 100, 12); assertGlbBlocked('oob-chunk.glb', b, 'INVALID_INPUT'); });

    // R3 P1-2: .obj mtllib & .mtl map_* recursive path containment (pre-Blender)
    const extMtl = path.join(outside, 'leak.mtl');
    const extTex = path.join(outside, 'tex.png');
    fs.writeFileSync(extMtl, 'newmtl Leak\nKd 1 0 0\n');
    fs.writeFileSync(extTex, Buffer.alloc(8));
    const assertObjBlocked = (name, objText, expectedCode = 'PATH_ESCAPE') => {
      const p = path.join(root, name);
      fs.writeFileSync(p, objText, 'utf8');
      let ran = false;
      const res = runBvhInterpenetrationGate(p, { allowedRoot: root, runCommand: () => { ran = true; return { status: 0, stdout: '', stderr: '' }; } });
      assert.equal(res.ok, false);
      assert.equal(res.code, expectedCode, `${name} expected ${expectedCode}, got ${res.code}`);
      assert.equal(ran, false, `Blender must not run for blocked OBJ ${name}`);
    };
    neg(4, () => assertObjBlocked('esc-mtllib-rel.obj', 'mtllib ../outside/leak.mtl\nv 0 0 0\n'));
    neg(4, () => assertObjBlocked('esc-mtllib-abs.obj', `mtllib ${extMtl}\nv 0 0 0\n`));
    neg(4, () => assertObjBlocked('esc-mtllib-cont.obj', 'mtllib \\\n../outside/leak.mtl\nv 0 0 0\n'));
    neg(4, () => assertObjBlocked('esc-mtllib-multi.obj', 'mtllib ok.mtl ../outside/leak.mtl\nv 0 0 0\n'));
    const hlMtl = path.join(root, 'hard.mtl');
    fs.linkSync(extMtl, hlMtl);
    neg(4, () => assertObjBlocked('esc-mtllib-hard.obj', 'mtllib hard.mtl\nv 0 0 0\n'));
    if (canSymlink) {
      fs.symlinkSync(extMtl, path.join(root, 'sym.mtl'));
      neg(4, () => assertObjBlocked('esc-mtllib-sym.obj', 'mtllib sym.mtl\nv 0 0 0\n'));
    }
    fs.writeFileSync(path.join(root, 'bad-kd.mtl'), 'newmtl M\nmap_Kd ../outside/tex.png\n');
    neg(4, () => assertObjBlocked('esc-mtl-kd.obj', 'mtllib bad-kd.mtl\nv 0 0 0\n'));
    fs.writeFileSync(path.join(root, 'bad-opts.mtl'), 'newmtl M\nmap_Bump -bm 1.5 -s 1 1 1 -o 0 0 0 ../outside/tex.png\n');
    neg(4, () => assertObjBlocked('esc-mtl-opts.obj', 'mtllib bad-opts.mtl\nv 0 0 0\n'));
    fs.writeFileSync(path.join(root, 'bad-fakeopt.mtl'), 'newmtl M\nbump -bm ../outside/tex.png\n');
    neg(4, () => assertObjBlocked('esc-mtl-fakeopt.obj', 'mtllib bad-fakeopt.mtl\nv 0 0 0\n'));
    fs.writeFileSync(path.join(root, 'bad-refl.mtl'), 'newmtl M\nrefl -type sphere /etc/passwd\n');
    neg(4, () => assertObjBlocked('esc-mtl-refl.obj', 'mtllib bad-refl.mtl\nv 0 0 0\n'));
    const hlTex = path.join(root, 'hard-tex.png');
    fs.linkSync(extTex, hlTex);
    fs.writeFileSync(path.join(root, 'bad-hardtex.mtl'), 'newmtl M\nmap_Pr hard-tex.png\n');
    neg(4, () => assertObjBlocked('esc-mtl-hardtex.obj', 'mtllib bad-hardtex.mtl\nv 0 0 0\n'));
    if (canSymlink) {
      fs.symlinkSync(extTex, path.join(root, 'sym-tex.png'));
      fs.writeFileSync(path.join(root, 'bad-symtex.mtl'), 'newmtl M\nmap_Kd sym-tex.png\n');
      neg(4, () => assertObjBlocked('esc-mtl-symtex.obj', 'mtllib bad-symtex.mtl\nv 0 0 0\n'));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('5-round concurrent stability & zero leaked temp dirs', async () => {
  const dir = makeTempDir('bvh-conc-');
  const before = listGateTempDirs();
  try {
    const input = path.join(dir, 'c.glb');
    fs.writeFileSync(input, makeGlb());
    const passStub = makeExecPathStub(dir, 'cpass', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], JSON.stringify(${JSON.stringify(makeReport())}));
      process.exit(0);
    `);
    const failStub = makeExecPathStub(dir, 'cfail', 'process.exit(1);');
    let roundsPassed = 0;
    for (let round = 1; round <= 5; round++) {
      const results = await Promise.all([
        Promise.resolve().then(() => runBvhInterpenetrationGate(input, { reportPath: path.join(dir, `r${round}-a.json`), runCommand: passStub })),
        Promise.resolve().then(() => runBvhInterpenetrationGate(input, { reportPath: path.join(dir, `r${round}-b.json`), runCommand: failStub })),
        Promise.resolve().then(() => runBvhInterpenetrationGate(input, { runCommand: () => ({ error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), status: null, signal: null }) })),
      ]);
      assert.equal(results[0].ok, true);
      assert.equal(results[1].code, 'BLENDER_FAILED');
      assert.equal(results[2].code, 'BLENDER_TIMEOUT');
      roundsPassed += 1;
    }
    const after = listGateTempDirs();
    const leaked = [...after].filter(name => !before.has(name));
    assert.equal(leaked.length, 0, `leaked temp dirs: ${leaked.join(',')}`);
    process.stdout.write(`BVH_CONCURRENCY_RESULT rounds=${roundsPassed}/5 leaked_temp_dirs=${leaked.length}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real headless Blender 5.2+ integration (when installed)', () => {
  const info = detectBlenderBinary();
  if (!info.available) {
    process.stdout.write(`BVH_REAL_BLENDER_VERIFIED=false reason=${info.error}\n`);
    return;
  }
  const dir = makeTempDir('bvh-real-');
  try {
    const genPy = path.join(dir, 'gen.py');
    fs.writeFileSync(genPy, `
import os, sys, bpy
out_dir = sys.argv[sys.argv.index("--") + 1]
def reset(): bpy.ops.wm.read_factory_settings(use_empty=True)
def add_cube(name, loc, size=1.0):
    bpy.ops.mesh.primitive_cube_add(size=size, location=loc)
    obj = bpy.context.active_object; obj.name = name; return obj

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "sep.blend"))
bpy.ops.wm.obj_export(filepath=os.path.join(out_dir, "sep.obj"))

reset(); add_cube("CubeA", (0.5, 0.5, 0.5)); add_cube("CubeB", (0.5, 0.5, 1.5))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "flush_cubes.blend"))

reset(); add_cube("CubeA", (0, 0, 0.5))
bpy.ops.mesh.primitive_plane_add(size=10.0, location=(0, 0, 0))
bpy.context.active_object.name = "FloorPlane"
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "flush_plane.blend"))

reset(); add_cube("OuterCube", (0, 0, 0), size=2.0); add_cube("InnerCube", (0, 0, 0), size=0.4)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "nested.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (0.997, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "hit3mm.blend"))

reset(); add_cube("Chair,Red", (0, 0, 0)); add_cube("Chair,Blue", (0.5, 0, 0)); add_cube("FarObj", (5.0, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "comma_names.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); b = add_cube("CubeB", (2.0, 0, 0))
b.location = (2.0, 0, 0); b.keyframe_insert(data_path="location", frame=1)
b.location = (0.5, 0, 0); b.keyframe_insert(data_path="location", frame=2)
b.location = (2.0, 0, 0); b.keyframe_insert(data_path="location", frame=3)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "anim.blend"))

reset(); add_cube("OnlyOne", (0, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "single.blend"))

reset()
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "empty.blend"))

# P1-1: 4 real geometry regression fixtures
reset()
a = add_cube("Box", (0, 0, 0), size=1.0); a.scale = (0.2, 0.2, 0.2)
b = add_cube("Bar", (0, 0, 0), size=1.0); b.scale = (1.0, 0.2, 0.2)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "bar_pierce.blend"))

reset()
bpy.ops.mesh.primitive_torus_add(location=(0, 0, 0)); bpy.context.active_object.name = "TorusA"
bpy.ops.mesh.primitive_torus_add(location=(0, 0, 0)); bpy.context.active_object.name = "TorusB"
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "coincident_torus.blend"))

reset()
def add_L(name):
    m = bpy.data.meshes.new(name)
    v = [(0,0,0),(2,0,0),(2,1,0),(1,1,0),(1,2,0),(0,2,0),(0,0,1),(2,0,1),(2,1,1),(1,1,1),(1,2,1),(0,2,1)]
    f = [(0,3,2,1),(0,5,4,3),(6,7,8,9),(6,9,10,11),(0,1,7,6),(1,2,8,7),(2,3,9,8),(3,4,10,9),(4,5,11,10),(5,0,6,11)]
    m.from_pydata(v, [], f); bpy.context.collection.objects.link(bpy.data.objects.new(name, m))
add_L("LA"); add_L("LB")
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "coincident_L.blend"))

reset()
bpy.ops.mesh.primitive_plane_add(size=10.0, location=(0, 0, 0)); bpy.context.active_object.name = "Floor"
bm = bpy.data.meshes.new("Blade"); bm.from_pydata([(-1,-1,-0.5),(1,1,-0.5),(1,1,0.5),(-1,-1,0.5)], [], [(0,1,2,3)])
bpy.context.collection.objects.link(bpy.data.objects.new("Blade", bm))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "diag_floor.blend"))

reset()
w1 = bpy.data.meshes.new("WallX"); w1.from_pydata([(0,-1,0),(0,1,0),(0,1,2),(0,-1,2)], [], [(0,1,2,3)])
bpy.context.collection.objects.link(bpy.data.objects.new("WallX", w1))
w2 = bpy.data.meshes.new("WallY"); w2.from_pydata([(-1,0,0),(1,0,0),(1,0,2),(-1,0,2)], [], [(0,1,2,3)])
bpy.context.collection.objects.link(bpy.data.objects.new("WallY", w2))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "walls_cross.blend"))

# R3 P1-1 & P1-2: allowedRoot sandbox fixtures (.glb, .obj+.mtl, .blend libraries)
sbx = os.path.join(out_dir, "sandbox"); ext_dir = os.path.join(out_dir, "outside")
os.makedirs(sbx, exist_ok=True); os.makedirs(ext_dir, exist_ok=True)
reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "sep.blend"))
bpy.ops.export_scene.gltf(filepath=os.path.join(sbx, "sep.glb"), export_format="GLB")
bpy.ops.wm.obj_export(filepath=os.path.join(sbx, "sep.obj"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (0.5, 0, 0))
bpy.ops.export_scene.gltf(filepath=os.path.join(sbx, "hit.glb"), export_format="GLB")

reset(); add_cube("ExtLibCube", (0, 0, 0))
ext_lib = os.path.join(ext_dir, "ext_lib.blend")
bpy.ops.wm.save_as_mainfile(filepath=ext_lib)

reset(); add_cube("LocalCube", (2.0, 0, 0))
with bpy.data.libraries.load(ext_lib, link=True) as (df, dt): dt.objects = ["ExtLibCube"]
for o in dt.objects: bpy.context.collection.objects.link(o)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "linked_outside.blend"))

reset(); add_cube("MidCube", (4.0, 0, 0))
with bpy.data.libraries.load(ext_lib, link=True) as (df, dt): dt.objects = ["ExtLibCube"]
for o in dt.objects: bpy.context.collection.objects.link(o)
mid_lib = os.path.join(sbx, "mid_lib.blend")
bpy.ops.wm.save_as_mainfile(filepath=mid_lib)

reset(); add_cube("TopCube", (6.0, 0, 0))
with bpy.data.libraries.load(mid_lib, link=True) as (df, dt): dt.objects = ["MidCube"]
for o in dt.objects: bpy.context.collection.objects.link(o)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "linked_transitive.blend"))

reset(); add_cube("CleanLibCube", (0, 0, 0))
clean_lib = os.path.join(sbx, "clean_lib.blend")
bpy.ops.wm.save_as_mainfile(filepath=clean_lib)

reset(); add_cube("HostCube", (2.0, 0, 0))
with bpy.data.libraries.load(clean_lib, link=True) as (df, dt): dt.objects = ["CleanLibCube"]
for o in dt.objects: bpy.context.collection.objects.link(o)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "linked_local.blend"))

reset(); add_cube("ImgCubeA", (0, 0, 0)); add_cube("ImgCubeB", (2.0, 0, 0))
img = bpy.data.images.new("ExtImg", width=2, height=2)
img.filepath_raw = os.path.join(ext_dir, "ext_tex.png")
img.file_format = "PNG"; img.save()
img.source = "FILE"; img.filepath = img.filepath_raw; img.use_fake_user = True
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "ext_image.blend"))
`);
    const gen = spawnSync(info.binary, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', genPy, '--', dir], { shell: false, encoding: 'utf8', timeout: 60000 });
    assert.equal(gen.status, 0, `fixture gen failed: ${gen.stderr}`);

    const sepRes = runBvhInterpenetrationGate(path.join(dir, 'sep.blend'), { blenderBin: info.binary });
    assert.equal(sepRes.ok, true); assert.equal(sepRes.report.total_intersections, 0);

    const objRes = runBvhInterpenetrationGate(path.join(dir, 'sep.obj'), { blenderBin: info.binary });
    assert.equal(objRes.ok, true); assert.equal(objRes.report.total_intersections, 0);

    const flushCubesRes = runBvhInterpenetrationGate(path.join(dir, 'flush_cubes.blend'), { blenderBin: info.binary });
    assert.equal(flushCubesRes.ok, true, `flush cubes should pass: ${JSON.stringify(flushCubesRes)}`);
    assert.equal(flushCubesRes.report.total_intersections, 0);

    const flushPlaneRes = runBvhInterpenetrationGate(path.join(dir, 'flush_plane.blend'), { blenderBin: info.binary });
    assert.equal(flushPlaneRes.ok, true, `cube flush on plane should pass: ${JSON.stringify(flushPlaneRes)}`);
    assert.equal(flushPlaneRes.report.total_intersections, 0);

    const nestedRes = runBvhInterpenetrationGate(path.join(dir, 'nested.blend'), { blenderBin: info.binary });
    assert.equal(nestedRes.ok, false, `nested cube should fail: ${JSON.stringify(nestedRes)}`);
    assert.equal(nestedRes.code, 'INTERPENETRATION_DETECTED');
    assert.ok(nestedRes.report.total_intersections >= 1);
    assert.equal(nestedRes.report.pairs[0].containment, true);

    const hitRes = runBvhInterpenetrationGate(path.join(dir, 'hit3mm.blend'), { blenderBin: info.binary });
    assert.equal(hitRes.ok, false); assert.equal(hitRes.code, 'INTERPENETRATION_DETECTED');
    assert.ok(hitRes.report.total_intersections > 0);

    const ignRes = runBvhInterpenetrationGate(path.join(dir, 'hit3mm.blend'), { blenderBin: info.binary, ignorePairs: [['CubeB', 'CubeA']] });
    assert.equal(ignRes.ok, true); assert.equal(ignRes.report.ignored_pairs_matched, 1);

    const animRes = runBvhInterpenetrationGate(path.join(dir, 'anim.blend'), { blenderBin: info.binary, frames: '1:3:1' });
    assert.equal(animRes.ok, false); assert.equal(animRes.code, 'INTERPENETRATION_DETECTED');
    assert.equal(animRes.report.worst_frame, 2);

    const singleRes = runBvhInterpenetrationGate(path.join(dir, 'single.blend'), { blenderBin: info.binary });
    assert.equal(singleRes.ok, false); assert.equal(singleRes.code, 'INSUFFICIENT_OBJECTS');

    const emptyRes = runBvhInterpenetrationGate(path.join(dir, 'empty.blend'), { blenderBin: info.binary });
    assert.equal(emptyRes.ok, false); assert.equal(emptyRes.code, 'EMPTY_SCENE');

    const commaRes = runBvhInterpenetrationGate(path.join(dir, 'comma_names.blend'), {
      blenderBin: info.binary,
      includeObjects: ['Chair,Red', 'Chair,Blue'],
    });
    assert.equal(commaRes.ok, false, `comma-named colliding objects should fail: ${JSON.stringify(commaRes)}`);
    assert.equal(commaRes.code, 'INTERPENETRATION_DETECTED');
    assert.equal(commaRes.report.object_count, 2);

    // P1-1: all 4 newly fixed geometry interpenetration classes must fail on real Blender 5.2.3
    for (const fx of ['bar_pierce.blend', 'coincident_torus.blend', 'coincident_L.blend', 'diag_floor.blend', 'walls_cross.blend']) {
      const r = runBvhInterpenetrationGate(path.join(dir, fx), { blenderBin: info.binary });
      assert.equal(r.ok, false, `${fx} must fail: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'INTERPENETRATION_DETECTED', `${fx} expected INTERPENETRATION_DETECTED`);
      assert.ok(r.report.total_intersections >= 1, `${fx} must report >=1 intersection`);
    }

    // P1-2: direct Python CLI empty whitelist fail-closed on real Blender
    for (const flagArgs of [['--include-objects-json', '[]'], ['--include-objects', '']]) {
      const rpt = path.join(dir, `py-empty-${flagArgs[0].slice(2)}.json`);
      const pyRun = spawnSync(info.binary, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', PY_PATH, '--', '--input', path.join(dir, 'sep.blend'), '--report', rpt, ...flagArgs], { shell: false, encoding: 'utf8', timeout: 60000 });
      assert.equal(pyRun.status, 4);
      assert.equal(JSON.parse(fs.readFileSync(rpt, 'utf8')).code, 'EMPTY_SCENE');
    }

    // P1-3: real Blender must NOT execute BLENDER_SYSTEM_SCRIPTS startup/pwn.py
    const evilDir = path.join(dir, 'evil-scripts');
    fs.mkdirSync(path.join(evilDir, 'startup'), { recursive: true });
    const pwnMarker = path.join(dir, 'pwned.txt');
    fs.writeFileSync(path.join(evilDir, 'startup', 'pwn.py'), `open(${JSON.stringify(pwnMarker)}, "w").write("PWNED")\n`);
    const prevSysScripts = process.env.BLENDER_SYSTEM_SCRIPTS;
    process.env.BLENDER_SYSTEM_SCRIPTS = evilDir;
    try {
      const safeRun = runBvhInterpenetrationGate(path.join(dir, 'sep.blend'), { blenderBin: info.binary });
      assert.equal(safeRun.ok, true);
      assert.equal(fs.existsSync(pwnMarker), false, 'BLENDER_SYSTEM_SCRIPTS startup/pwn.py must never execute');
    } finally {
      if (prevSysScripts === undefined) delete process.env.BLENDER_SYSTEM_SCRIPTS;
      else process.env.BLENDER_SYSTEM_SCRIPTS = prevSysScripts;
    }

    // Mutation kill self-check: _edges_cross_tri -> return False MUST be killed on real Blender
    const pySrc = fs.readFileSync(PY_PATH, 'utf8');
    const mutSrc = pySrc.replace(/def _edges_cross_tri\([^)]*\):/, 'def _edges_cross_tri(ta, da, tb, nb, tol):\n    return False');
    assert.notEqual(mutSrc, pySrc, 'mutant patch must apply to _edges_cross_tri');
    const mutPy = path.join(dir, 'mut-bvh.py');
    fs.writeFileSync(mutPy, mutSrc, 'utf8');
    let killed = 0;
    const mutTargets = ['diag_floor.blend', 'walls_cross.blend'];
    for (const fx of mutTargets) {
      const mutRpt = path.join(dir, `mut-${fx}.json`);
      const mutRun = spawnSync(info.binary, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', mutPy, '--', '--input', path.join(dir, fx), '--report', mutRpt], { shell: false, encoding: 'utf8', timeout: 60000 });
      assert.equal(mutRun.status, 0, `mutant should falsely pass ${fx} so our failing assertion kills it`);
      assert.equal(JSON.parse(fs.readFileSync(mutRpt, 'utf8')).ok, true);
      killed += 1;
    }
    assert.equal(killed, mutTargets.length);
    process.stdout.write(`BVH_MUTATION_SCORE killed=${killed}/${mutTargets.length} (100%) mutant=_edges_cross_tri->False\n`);

    // R3 P1-1 & P1-2: real Blender 5.2.3 LTS allowedRoot sandbox negative + positive regressions (.glb, .obj+.mtl, .blend)
    const sbx = path.join(dir, 'sandbox');
    const extDir = path.join(dir, 'outside');
    fs.writeFileSync(path.join(extDir, 'leak.bin'), Buffer.alloc(16));
    fs.writeFileSync(path.join(extDir, 'leak.mtl'), 'newmtl Leak\nKd 1 0 0\n');
    const escGlbRel = path.join(sbx, 'esc_rel.glb');
    const escGlbAbs = path.join(sbx, 'esc_abs.glb');
    fs.writeFileSync(escGlbRel, makeGlb({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: '../outside/leak.bin' }] }));
    fs.writeFileSync(escGlbAbs, makeGlb({ asset: { version: '2.0' }, images: [{ uri: path.join(extDir, 'ext_tex.png') }] }));
    for (const badGlb of [escGlbRel, escGlbAbs]) {
      const r = runBvhInterpenetrationGate(badGlb, { blenderBin: info.binary, allowedRoot: sbx });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'PATH_ESCAPE', `${path.basename(badGlb)} expected PATH_ESCAPE, got ${JSON.stringify(r)}`);
    }
    const pyGlbRpt = path.join(dir, 'py-glb-esc.json');
    const pyGlbRun = spawnSync(info.binary, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', PY_PATH, '--', '--input', escGlbRel, '--report', pyGlbRpt, '--allowed-root', sbx], { shell: false, encoding: 'utf8', timeout: 60000 });
    assert.equal(pyGlbRun.status, 3);
    assert.equal(JSON.parse(fs.readFileSync(pyGlbRpt, 'utf8')).code, 'PATH_ESCAPE');

    const escObjMtl = path.join(sbx, 'esc_mtllib.obj');
    fs.writeFileSync(escObjMtl, 'mtllib ../outside/leak.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
    const rObjMtl = runBvhInterpenetrationGate(escObjMtl, { blenderBin: info.binary, allowedRoot: sbx });
    assert.equal(rObjMtl.ok, false);
    assert.equal(rObjMtl.code, 'PATH_ESCAPE');

    fs.writeFileSync(path.join(sbx, 'bad_map.mtl'), 'newmtl Bad\nmap_Kd ../outside/ext_tex.png\n');
    const escObjMap = path.join(sbx, 'esc_mtl_map.obj');
    fs.writeFileSync(escObjMap, 'mtllib bad_map.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
    const rObjMap = runBvhInterpenetrationGate(escObjMap, { blenderBin: info.binary, allowedRoot: sbx });
    assert.equal(rObjMap.ok, false);
    assert.equal(rObjMap.code, 'PATH_ESCAPE');

    for (const badBlend of ['linked_outside.blend', 'linked_transitive.blend', 'ext_image.blend']) {
      const r = runBvhInterpenetrationGate(path.join(sbx, badBlend), { blenderBin: info.binary, allowedRoot: sbx });
      assert.equal(r.ok, false, `${badBlend} must fail: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'PATH_ESCAPE', `${badBlend} expected PATH_ESCAPE, got ${JSON.stringify(r)}`);
      assert.equal(r.exitCode, 3);
    }

    // Positive regressions inside allowedRoot on real Blender 5.2.3 LTS (.glb, .obj+.mtl, .blend)
    const okGlb = runBvhInterpenetrationGate(path.join(sbx, 'sep.glb'), { blenderBin: info.binary, allowedRoot: sbx });
    assert.equal(okGlb.ok, true, `valid GLB should pass: ${JSON.stringify(okGlb)}`);
    assert.equal(okGlb.report.total_intersections, 0);
    const hitGlb = runBvhInterpenetrationGate(path.join(sbx, 'hit.glb'), { blenderBin: info.binary, allowedRoot: sbx });
    assert.equal(hitGlb.ok, false);
    assert.equal(hitGlb.code, 'INTERPENETRATION_DETECTED');

    fs.copyFileSync(path.join(extDir, 'ext_tex.png'), path.join(sbx, 'local_tex.png'));
    fs.appendFileSync(path.join(sbx, 'sep.mtl'), '\nmap_Kd local_tex.png\n');
    const okObj = runBvhInterpenetrationGate(path.join(sbx, 'sep.obj'), { blenderBin: info.binary, allowedRoot: sbx });
    assert.equal(okObj.ok, true, `valid OBJ+MTL inside allowedRoot should pass: ${JSON.stringify(okObj)}`);
    assert.equal(okObj.report.total_intersections, 0);

    for (const goodBlend of ['sep.blend', 'linked_local.blend']) {
      const r = runBvhInterpenetrationGate(path.join(sbx, goodBlend), { blenderBin: info.binary, allowedRoot: sbx });
      assert.equal(r.ok, true, `${goodBlend} inside allowedRoot should pass: ${JSON.stringify(r)}`);
      assert.equal(r.report.total_intersections, 0);
    }

    process.stdout.write(`BVH_REAL_BLENDER_VERIFIED=true version=${info.version}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sample denominator audit', () => {
  assert.ok(counters.positive >= 8, `expected positive>=8, got ${counters.positive}`);
  assert.ok(counters.negative >= 21, `expected negative>=21, got ${counters.negative}`);
  assert.equal(counters.classes.size, 7, `expected 7/7 negative classes, got ${counters.classes.size}`);
  process.stdout.write(`BVH_SAMPLE_DENOMINATORS positive=${counters.positive} negative=${counters.negative} classes=${counters.classes.size}/7\n`);
});
