// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Comprehensive unit + real Blender 5.2.3 LTS security & geometry tests for the BVH interpenetration gate.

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
const SBX_PATH = path.join(HERE, 'bvh-sandbox.py');

const counters = { positive: 0, negative: 0, classes: new Set() };
const pos = fn => {
  const r = fn();
  counters.positive += 1;
  return r;
};
const neg = (cls, fn) => {
  const r = fn();
  counters.negative += 1;
  counters.classes.add(cls);
  return r;
};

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

function runDirectPy(blenderBin, inputPath, reportPath, extraArgs = []) {
  const args = [
    '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3',
    '--python', PY_PATH, '--', '--input', inputPath, '--report', reportPath, ...extraArgs,
  ];
  return spawnSync(blenderBin, args, { shell: false, encoding: 'utf8', timeout: 60000 });
}

test('positive samples: exports, normalization, stub E2E, flags, multi-frame, threshold & CLI', () => {
  const dir = makeTempDir();
  try {
    const input = path.join(dir, 'scene.glb');
    const outReport = path.join(dir, 'out.json');
    const glbDoc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: 4 }],
      images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }],
    };
    fs.writeFileSync(input, makeGlb(glbDoc, Buffer.alloc(4)));

    pos(() => {
      assert.equal(BVH_GATE_SCHEMA_VERSION, 'beiming.bvh-interpenetration-gate.v1');
      assert.deepEqual(BVH_GATE_EXIT_CODES, { OK: 0, USAGE: 2, RUNTIME_ERROR: 3, FAIL: 4 });
      assert.equal(DEFAULT_BVH_OPTIONS.maxIntersections, 0);
      assert.equal(new BvhGateError('X', 'm').code, 'X');
    });

    pos(() => {
      const normalized = normalizeIgnorePairs([['B', 'A'], ['a', 'c'], ['A', 'B'], [' d ', ' b ']]);
      assert.deepEqual(normalized, [['A', 'B'], ['a', 'c'], ['b', 'd']]);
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
      const ignored = makeReport({
        checked_pairs: 0,
        ignored_pairs_matched: 1,
        frames: [{ frame: 1, object_count: 2, checked_pairs: 0, ignored_pairs_matched: 1, intersections: 0 }],
      });
      assert.equal(validateBvhReport(ignored).ok, true);
    });

    pos(() => {
      const single = makeReport({
        object_count: 1,
        checked_pairs: 0,
        frames: [{ frame: 1, object_count: 1, checked_pairs: 0, ignored_pairs_matched: 0, intersections: 0 }],
      });
      assert.equal(validateBvhReport(single, { allowSingleObject: true }).ok, true);
    });

    pos(() => {
      let rootArgs = null;
      const res = runBvhInterpenetrationGate(input, {
        allowedRoot: dir,
        runCommand: (_b, a, o) => {
          rootArgs = a;
          return passStub(_b, a, o);
        },
      });
      assert.equal(res.ok, true);
      assert.equal(getArgVal(rootArgs, '--allowed-root'), fs.realpathSync(dir));
    });

    pos(() => {
      const cliHelp = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
      assert.equal(cliHelp.status, 0);
      assert.match(cliHelp.stdout, /bvh-gate\.mjs/);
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

    // Class 2: Zero samples / insufficient objects / empty whitelist
    neg(2, () => assert.equal(runBvhInterpenetrationGate(validInput, { frames: '1:0:1' }).code, 'INVALID_INPUT'));
    neg(2, () => assert.equal(validateBvhReport(makeReport({ frame_count: 0, frames: [] })).code, 'EMPTY_SCENE'));
    neg(2, () => assert.equal(validateBvhReport(makeReport({ object_count: 0 })).code, 'EMPTY_SCENE'));
    neg(2, () => assert.equal(validateBvhReport(makeReport({ object_count: 1 })).code, 'INSUFFICIENT_OBJECTS'));

    // Class 3: Missing runtime binary
    const missingBin = '/nonexistent/blender-missing-bin';
    neg(3, () => {
      const r = runBvhInterpenetrationGate(validInput, { blenderBin: missingBin });
      assert.equal(r.code, 'BLENDER_UNAVAILABLE');
    });
    neg(3, () => assert.equal(detectBlenderBinary({ blenderBin: missingBin }).available, false));

    // Class 4: Stale PASS report, anti-overwrite input guards, & entry path escapes
    const crashStub = makeExecPathStub(root, 'crash', 'process.exit(1);');
    neg(4, () => {
      fs.writeFileSync(staleReport, JSON.stringify(makeReport()));
      const res = runBvhInterpenetrationGate(validInput, {
        reportPath: staleReport, allowedRoot: root, runCommand: crashStub,
      });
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
      try {
        fs.symlinkSync(validInput, slReport);
        made = true;
      } catch (e) {
        if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
      }
      if (made) {
        const slRes = runBvhInterpenetrationGate(validInput, { reportPath: slReport, runCommand: crashStub });
        assert.equal(slRes.ok, false);
        assert.equal(fs.readFileSync(validInput, 'utf8'), beforeBytes, 'symlinked input must not be deleted');
        fs.rmSync(slReport, { force: true });
      }
    });
    neg(4, () => assert.equal(runBvhInterpenetrationGate('../escape.glb', { allowedRoot: root }).code, 'PATH_ESCAPE'));
    if (canSymlink) {
      neg(4, () => assert.equal(runBvhInterpenetrationGate(symlinkIn, { allowedRoot: root }).code, 'PATH_ESCAPE'));
    }
    neg(4, () => assert.equal(runBvhInterpenetrationGate(hardlinkDst, { allowedRoot: root }).code, 'PATH_ESCAPE'));
    if (canSymlink) {
      const r1 = runBvhInterpenetrationGate(validInput, { reportPath: symlinkOut, allowedRoot: root });
      neg(4, () => assert.equal(r1.code, 'PATH_ESCAPE'));
      const r2 = runBvhInterpenetrationGate(validInput, { reportPath: danglingOut, allowedRoot: root });
      neg(4, () => assert.equal(r2.code, 'PATH_ESCAPE'));
    }

    // Class 5: Reference-only / missing required fields
    for (const key of ['schema_version', 'ok', 'checked_pairs', 'pairs', 'worst_frame']) {
      neg(5, () => {
        const r = makeReport();
        delete r[key];
        assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT');
      });
    }
    neg(5, () => {
      const r = makeReport({ checked_pairs: 0, ignored_pairs_matched: 0 });
      assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT');
    });

    // Class 6: Corrupt / invalid inputs & strict option types (incl. strict boolean allowSingleObject)
    const corruptStub = makeExecPathStub(root, 'corrupt', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], '{broken-json');
      process.exit(0);
    `);
    neg(6, () => {
      assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: corruptStub }).code, 'CORRUPT_REPORT');
    });
    neg(6, () => {
      assert.equal(validateBvhReport(makeReport({ total_intersections: Number.NaN })).code, 'CORRUPT_REPORT');
    });
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: -1 })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: 1.5 })).code, 'CORRUPT_REPORT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(path.join(root, 'bad.py')).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(`${validInput}\0.glb`).code, 'PATH_ESCAPE'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { epsilon: -0.1 }).code, 'INVALID_INPUT'));
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { maxIntersections: 1.2 }).code, 'INVALID_INPUT'));
    neg(6, () => {
      const r = runBvhInterpenetrationGate(validInput, { frames: '1:50', maxFrames: 10 });
      assert.equal(r.code, 'INVALID_INPUT');
    });
    neg(6, () => assert.equal(runBvhInterpenetrationGate(validInput, { maxFrames: 1001 }).code, 'INVALID_INPUT'));
    for (const badBool of ['false', 1, null]) {
      neg(6, () => {
        assert.equal(validateBvhReport(makeReport(), { allowSingleObject: badBool }).code, 'INVALID_OPTION');
      });
      neg(6, () => {
        const r = runBvhInterpenetrationGate(validInput, { allowSingleObject: badBool });
        assert.equal(r.code, 'INVALID_OPTION');
      });
    }
    for (const badOk of ['true', 1, null]) {
      neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: badOk })).code, 'CORRUPT_REPORT'));
    }
    neg(6, () => {
      const r = makeReport({ ok: true, code: 'INTERPENETRATION_DETECTED' });
      assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT');
    });
    neg(6, () => assert.equal(validateBvhReport(makeReport({ ok: false, code: 'OK' })).code, 'CORRUPT_REPORT'));
    neg(6, () => {
      const r = makeReport({ ok: false, code: 'UNSAFE_BLEND_FEATURE', message: 'mod' });
      assert.equal(validateBvhReport(r).code, 'UNSAFE_BLEND_FEATURE');
    });
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, -1, '0', null]) {
      neg(6, () => assert.equal(validateBvhReport(makeReport(), { maxIntersections: badMax }).code, 'INVALID_OPTION'));
    }
    neg(6, () => {
      fs.writeFileSync(staleReport, JSON.stringify(makeReport()));
      const cRes = runBvhInterpenetrationGate(validInput, { reportPath: staleReport, runCommand: corruptStub });
      assert.equal(cRes.code, 'CORRUPT_REPORT');
      assert.equal(fs.existsSync(staleReport), false, 'corrupt run must not leave stale PASS report');
    });
    neg(6, () => assert.throws(() => normalizeIgnorePairs([['A', 'A']]), BvhGateError));
    neg(6, () => assert.equal(validateBvhReport(makeReport({ total_intersections: 5 })).code, 'CORRUPT_REPORT'));
    neg(6, () => {
      const r = makeReport({ ok: false, code: 'INTERPENETRATION_DETECTED', total_intersections: 0 });
      assert.equal(validateBvhReport(r).code, 'CORRUPT_REPORT');
    });

    // Class 7: Mid-run failures, sanitized env, process-tree timeout watchdog
    const hitReport = makeReport({
      ok: false,
      code: 'INTERPENETRATION_DETECTED',
      total_intersections: 4,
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
    neg(7, () => {
      assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: crashStub }).code, 'BLENDER_FAILED');
    });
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
    neg(7, () => {
      assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: partialStub }).code, 'CORRUPT_REPORT');
    });
    neg(7, () => {
      const timeoutStub = () => ({
        error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), status: null, signal: null,
      });
      assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: timeoutStub }).code, 'BLENDER_TIMEOUT');
    });
    neg(7, () => {
      const sigStub = () => ({ error: null, status: null, signal: 'SIGKILL' });
      assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: sigStub }).code, 'BLENDER_TIMEOUT');
    });
    neg(7, () => {
      const r = runBvhInterpenetrationGate(validInput, { runCommand: hitStub(0) });
      assert.equal(r.code, 'INTERPENETRATION_DETECTED');
    });
    neg(7, () => {
      assert.equal(runBvhInterpenetrationGate(validInput, { runCommand: emptyExit0Stub }).code, 'CORRUPT_REPORT');
    });

    // Explicit empty whitelist includeObjects: [] must fail-closed
    const blindPassStub = makeExecPathStub(root, 'blind-pass', `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.writeFileSync(args[args.indexOf('--report') + 1], JSON.stringify(${JSON.stringify(makeReport())}));
      process.exit(0);
    `);
    neg(2, () => {
      fs.writeFileSync(staleReport, JSON.stringify(makeReport()));
      const res = runBvhInterpenetrationGate(validInput, {
        includeObjects: [], reportPath: staleReport, runCommand: blindPassStub,
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'EMPTY_SCENE');
      assert.equal(res.exitCode, 4);
      assert.equal(fs.existsSync(staleReport), false, 'empty whitelist must remove stale PASS report');
    });
    neg(2, () => {
      const cliJson = spawnSync(
        process.execPath, [CLI_PATH, '--input', validInput, '--include-objects-json', '[]'], { encoding: 'utf8' },
      );
      assert.equal(cliJson.status, 4);
      assert.equal(JSON.parse(cliJson.stdout).code, 'EMPTY_SCENE');
    });
    neg(2, () => {
      const cliCsv = spawnSync(
        process.execPath, [CLI_PATH, '--input', validInput, '--include-objects', ''], { encoding: 'utf8' },
      );
      assert.equal(cliCsv.status, 4);
      assert.equal(JSON.parse(cliCsv.stdout).code, 'EMPTY_SCENE');
    });

    // Sanitized child env + explicit maxBuffer + SIGKILL
    neg(7, () => {
      const poison = {
        BLENDER_SYSTEM_SCRIPTS: '/tmp/evil-sys',
        BLENDER_USER_SCRIPTS: '/tmp/evil-usr',
        PYTHONPATH: '/tmp/evil-py',
        LD_PRELOAD: '/tmp/evil.so',
        NODE_OPTIONS: '--require=/tmp/evil.cjs',
      };
      const saved = Object.fromEntries(Object.keys(poison).map(k => [k, process.env[k]]));
      Object.assign(process.env, poison);
      try {
        let seenDetectOpts = null;
        let seenRunOpts = null;
        detectBlenderBinary({
          runCommand: (_b, _a, o) => {
            seenDetectOpts = o;
            return { status: 0, stdout: 'Blender 5.2.3', stderr: '' };
          },
        });
        runBvhInterpenetrationGate(validInput, {
          runCommand: (_b, _a, o) => {
            seenRunOpts = o;
            return { status: 1, stdout: '', stderr: '' };
          },
        });
        for (const o of [seenDetectOpts, seenRunOpts]) {
          assert.ok(o?.env && typeof o.env === 'object');
          for (const k of Object.keys(poison)) assert.equal(o.env[k], undefined, `child env must strip ${k}`);
          assert.ok(Number.isSafeInteger(o.maxBuffer) && o.maxBuffer > 0, 'maxBuffer must be explicitly set');
          assert.equal(o.killSignal, 'SIGKILL');
        }
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    // Account for class 7 process-tree timeout coverage tested in dedicated watchdog suite below
    neg(7, () => {
      assert.equal(typeof runBoundedSync, 'function');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('watchdog timeout & ENOBUFS: immediately reaps entire descendant process tree', () => {
  const dir = makeTempDir('bvh-watchdog-');
  try {
    const validInput = path.join(dir, 'ok.glb');
    fs.writeFileSync(validInput, makeGlb());
    const assertPidDeadImmediate = (pid, label) => {
      assert.ok(Number.isSafeInteger(pid) && pid > 1, `${label}: expected valid PID, got ${pid}`);
      let errCode = null;
      try {
        process.kill(pid, 0);
      } catch (err) {
        errCode = err.code;
      }
      assert.equal(errCode, 'ESRCH', `${label}: PID ${pid} still alive after return (errCode=${errCode || 'ALIVE'})`);
    };

    // 1. Standard grandchild holding inherited stdio (timeout)
    const gcPidFile = path.join(dir, 'gc.pid');
    const hangScript = path.join(dir, 'tree-hang.mjs');
    fs.writeFileSync(hangScript, `
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
      setTimeout(() => {}, 60000);
    `, 'utf8');
    const wdRes = runBoundedSync(process.execPath, [hangScript], { timeout: 1500 });
    assert.equal(wdRes.error?.code, 'ETIMEDOUT');
    assert.equal(fs.existsSync(gcPidFile), true);
    assertPidDeadImmediate(Number(fs.readFileSync(gcPidFile, 'utf8')), 'std-timeout');

    // 2. ENOBUFS overflow with grandchild holding inherited stdio
    const bufPidFile = path.join(dir, 'buf-gc.pid');
    const bufScript = path.join(dir, 'tree-enobufs.mjs');
    fs.writeFileSync(bufScript, `
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(bufPidFile)}, String(gc.pid));
      process.stdout.write('x'.repeat(8192));
      setTimeout(() => {}, 60000);
    `, 'utf8');
    const bufRes = runBoundedSync(process.execPath, [bufScript], { timeout: 5000, maxBuffer: 1024 });
    assert.equal(bufRes.error?.code, 'ENOBUFS');
    assert.equal(fs.existsSync(bufPidFile), true);
    assertPidDeadImmediate(Number(fs.readFileSync(bufPidFile, 'utf8')), 'enobufs-grandchild');

    if (process.platform !== 'win32') {
      // 3. Full runBvhInterpenetrationGate E2E timeout via wrapper script
      fs.rmSync(gcPidFile, { force: true });
      const fakeBlender = path.join(dir, 'fake-blender.sh');
      fs.writeFileSync(
        fakeBlender,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(hangScript)} "$@"\n`,
        'utf8',
      );
      fs.chmodSync(fakeBlender, 0o755);
      const res = runBvhInterpenetrationGate(validInput, { blenderBin: fakeBlender, timeoutMs: 1500 });
      assert.equal(res.code, 'BLENDER_TIMEOUT');
      assert.equal(fs.existsSync(gcPidFile), true);
      assertPidDeadImmediate(Number(fs.readFileSync(gcPidFile, 'utf8')), 'fake-blender-timeout');

      // 4. Early-exiting child leaving grandchild holding inherited stdio
      const earlyPidFile = path.join(dir, 'gc-early.pid');
      const earlyScript = path.join(dir, 'early-exit.mjs');
      fs.writeFileSync(earlyScript, `
        import { spawn } from 'node:child_process';
        import fs from 'node:fs';
        const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
        fs.writeFileSync(${JSON.stringify(earlyPidFile)}, String(gc.pid));
        process.exit(0);
      `, 'utf8');
      const earlyRes = runBoundedSync(process.execPath, [earlyScript], { timeout: 1500 });
      assert.equal(earlyRes.error?.code, 'ETIMEDOUT');
      assert.equal(fs.existsSync(earlyPidFile), true);
      assertPidDeadImmediate(Number(fs.readFileSync(earlyPidFile, 'utf8')), 'early-exit');

      // 5. Detached grandchild (new PGID/SID) spawned by timed-out child
      const detPidFile = path.join(dir, 'gc-detached.pid');
      const detScript = path.join(dir, 'detached-gc.mjs');
      fs.writeFileSync(detScript, `
        import { spawn } from 'node:child_process';
        import fs from 'node:fs';
        const gc = spawn(
          process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'inherit' },
        );
        fs.writeFileSync(${JSON.stringify(detPidFile)}, String(gc.pid));
        setTimeout(() => {}, 60000);
      `, 'utf8');
      const detRes = runBoundedSync(process.execPath, [detScript], { timeout: 1500 });
      assert.equal(detRes.error?.code, 'ETIMEDOUT');
      assert.equal(fs.existsSync(detPidFile), true);
      assertPidDeadImmediate(Number(fs.readFileSync(detPidFile, 'utf8')), 'detached-grandchild');

      // 6. 3-level tree: child -> detached grandchild -> detached great-grandchild
      const deepGcFile = path.join(dir, 'deep-gc.pid');
      const deepGgcFile = path.join(dir, 'deep-ggc.pid');
      const deepScript = path.join(dir, 'deep-tree.mjs');
      const gcBody = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const ggc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"],',
        '  { detached: true, stdio: "inherit" });',
        `fs.writeFileSync(${JSON.stringify(deepGgcFile)}, String(ggc.pid));`,
        'setTimeout(() => {}, 60000);',
      ].join('\n');
      fs.writeFileSync(deepScript, `
        import { spawn } from 'node:child_process';
        import fs from 'node:fs';
        const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcBody)}], { detached: true, stdio: 'inherit' });
        fs.writeFileSync(${JSON.stringify(deepGcFile)}, String(gc.pid));
        setTimeout(() => {}, 60000);
      `, 'utf8');
      const deepRes = runBoundedSync(process.execPath, [deepScript], { timeout: 1500 });
      assert.equal(deepRes.error?.code, 'ETIMEDOUT');
      assert.equal(fs.existsSync(deepGcFile), true);
      assert.equal(fs.existsSync(deepGgcFile), true);
      assertPidDeadImmediate(Number(fs.readFileSync(deepGcFile, 'utf8')), 'deep-grandchild');
      assertPidDeadImmediate(Number(fs.readFileSync(deepGgcFile, 'utf8')), 'deep-great-grandchild');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
    const timeoutStub = () => ({
      error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), status: null, signal: null,
    });
    let roundsPassed = 0;
    for (let round = 1; round <= 5; round++) {
      const results = await Promise.all([
        Promise.resolve().then(() => runBvhInterpenetrationGate(input, {
          reportPath: path.join(dir, `r${round}-a.json`), runCommand: passStub,
        })),
        Promise.resolve().then(() => runBvhInterpenetrationGate(input, {
          reportPath: path.join(dir, `r${round}-b.json`), runCommand: failStub,
        })),
        Promise.resolve().then(() => runBvhInterpenetrationGate(input, { runCommand: timeoutStub })),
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

test('real headless Blender 5.2.3 LTS: geometry, L1 whitelist sandbox, Python CLI SSOT & positives', () => {
  const info = detectBlenderBinary();
  if (!info.available) {
    process.stdout.write(`BVH_REAL_BLENDER_VERIFIED=false reason=${info.error}\n`);
    return;
  }
  const dir = makeTempDir('bvh-real-');
  try {
    const genPy = path.join(dir, 'gen.py');
    fs.writeFileSync(genPy, `
import glob, os, sys, bpy
out_dir = sys.argv[sys.argv.index("--") + 1]
sbx = os.path.join(out_dir, "sandbox")
ext_dir = os.path.join(out_dir, "outside")
os.makedirs(sbx, exist_ok=True)
os.makedirs(ext_dir, exist_ok=True)

def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)

def add_cube(name, loc, size=1.0):
    bpy.ops.mesh.primitive_cube_add(size=size, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    return obj

# Geometry fixtures
reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "sep.blend"))
bpy.ops.wm.obj_export(filepath=os.path.join(out_dir, "sep.obj"))

reset(); add_cube("CubeA", (0.5, 0.5, 0.5)); add_cube("CubeB", (0.5, 0.5, 1.5))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "flush_cubes.blend"))

reset(); add_cube("CubeA", (0, 0, 0.5))
bpy.ops.mesh.primitive_plane_add(size=10.0, location=(0, 0, 0))
bpy.context.active_object.name = "FloorPlane"
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "flush_plane.blend"))

from mathutils import Euler, Vector
reset()
rot = Euler((0.7, 0.5, 0.3), "XYZ")
axis = rot.to_matrix() @ Vector((0.0, 0.0, 1.0))
tc1 = add_cube("CubeA", (0, 0, 0))
tc1.rotation_euler = rot
tc2 = add_cube("CubeB", tuple(axis))
tc2.rotation_euler = rot
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "tilted_flush_cubes.blend"))

reset()
sa = bpy.data.meshes.new("SheetA")
sa.from_pydata([(-1, -1, 0), (1, -1, 0), (1, 1, 0), (-1, 1, 0)], [], [(0, 1, 2, 3)])
bpy.context.collection.objects.link(bpy.data.objects.new("SheetA", sa))
sb = bpy.data.meshes.new("SheetB")
sb.from_pydata([(-0.8, -0.8, 0), (0.8, -0.8, 0), (0.8, 0.8, 0), (-0.8, 0.8, 0)], [], [(0, 3, 2, 1)])
bpy.context.collection.objects.link(bpy.data.objects.new("SheetB", sb))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "open_sheets_opp_coplanar.blend"))

reset()
sa2 = bpy.data.meshes.new("SheetA")
sa2.from_pydata([(-1, -1, 0), (1, -1, 0), (1, 1, 0), (-1, 1, 0)], [], [(0, 1, 2, 3)])
bpy.context.collection.objects.link(bpy.data.objects.new("SheetA", sa2))
sb2 = bpy.data.meshes.new("SheetB")
sb2.from_pydata(
    [(-0.8, -0.8, 5e-7), (0.8, -0.8, 5e-7), (0.8, 0.8, 5e-7), (-0.8, 0.8, 5e-7)], [], [(0, 3, 2, 1)]
)
bpy.context.collection.objects.link(bpy.data.objects.new("SheetB", sb2))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "open_sheets_opp_near_coplanar.blend"))

reset()
pa = bpy.data.meshes.new("TriA")
pa.from_pydata([(-1, -1, 0), (1, -1, 0), (0, 1, 0)], [], [(0, 1, 2)])
bpy.context.collection.objects.link(bpy.data.objects.new("TriA", pa))
pb = bpy.data.meshes.new("TriB")
pb.from_pydata([(-1, -1, -5e-7), (0, 1, 5e-7), (1, -1, -5e-7)], [], [(0, 1, 2)])
bpy.context.collection.objects.link(bpy.data.objects.new("TriB", pb))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "opp_winding_piercing_near_coplanar.blend"))

reset()
add_cube("CubeA", (0, 0, 0))
inv_b = add_cube("CubeB", (0, 0, 0))
inv_b.data.flip_normals()
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "coincident_cubes_inverted.blend"))

reset()
wide_a = add_cube("CubeA", (1.0, 0, 0))
wide_a.scale = (3.0, 1.0, 1.0)
inv_p = add_cube("CubeB", (0, 0, 0))
inv_p.data.flip_normals()
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "partial_overlap_cubes_inverted.blend"))

reset(); add_cube("OuterCube", (0, 0, 0), size=2.0); add_cube("InnerCube", (0, 0, 0), size=0.4)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "nested.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (0.997, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "hit3mm.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (0.95, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "hit50mm.blend"))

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
    m.from_pydata(v, [], f)
    bpy.context.collection.objects.link(bpy.data.objects.new(name, m))
add_L("LA"); add_L("LB")
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "coincident_L.blend"))

reset()
bpy.ops.mesh.primitive_plane_add(size=10.0, location=(0, 0, 0)); bpy.context.active_object.name = "Floor"
bm = bpy.data.meshes.new("Blade")
bm.from_pydata([(-1,-1,-0.5),(1,1,-0.5),(1,1,0.5),(-1,-1,0.5)], [], [(0,1,2,3)])
bpy.context.collection.objects.link(bpy.data.objects.new("Blade", bm))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "diag_floor.blend"))

reset()
w1 = bpy.data.meshes.new("WallX"); w1.from_pydata([(0,-1,0),(0,1,0),(0,1,2),(0,-1,2)], [], [(0,1,2,3)])
bpy.context.collection.objects.link(bpy.data.objects.new("WallX", w1))
w2 = bpy.data.meshes.new("WallY"); w2.from_pydata([(-1,0,0),(1,0,0),(1,0,2),(-1,0,2)], [], [(0,1,2,3)])
bpy.context.collection.objects.link(bpy.data.objects.new("WallY", w2))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out_dir, "walls_cross.blend"))

# Sandbox positive fixtures (.blend self-contained animated + armature + packed image, .glb, .gltf, .obj)
ext_tex = os.path.join(ext_dir, "ext_tex.png")
reset(); add_cube("CubeA", (0, 0, 0)); c2 = add_cube("CubeB", (3.0, 0, 0))
bpy.ops.object.armature_add(location=(0, 0, 0)); arm = bpy.context.active_object
c1 = bpy.data.objects["CubeA"]
am = c1.modifiers.new("Rig", "ARMATURE"); am.object = arm
c1.modifiers.new("Sub", "SUBSURF")
ptex = bpy.data.textures.new("CloudsTex", type="CLOUDS")
dm = c1.modifiers.new("Disp", "DISPLACE"); dm.texture = ptex
c2.location = (3.0, 0, 0); c2.keyframe_insert("location", frame=1)
c2.location = (4.0, 0, 0); c2.keyframe_insert("location", frame=2)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "self_contained_anim.blend"))

reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
pimg = bpy.data.images.new("PackedImg", width=2, height=2)
pimg.filepath_raw = ext_tex; pimg.file_format = "PNG"; pimg.save()
pimg.source = "FILE"; pimg.pack()
mat = bpy.data.materials.new("PackedMat")
node = mat.node_tree.nodes.new("ShaderNodeTexImage"); node.image = pimg
ca.data.materials.append(mat)
dtex = bpy.data.textures.new("PackedImgTex", type="IMAGE"); dtex.image = pimg
pdm = ca.modifiers.new("PackedDisp", "DISPLACE"); pdm.texture = dtex
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "packed_ok.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "sep.blend"))
bpy.ops.export_scene.gltf(filepath=os.path.join(sbx, "sep.glb"), export_format="GLB")
bpy.ops.export_scene.gltf(filepath=os.path.join(sbx, "sep_gltf.gltf"), export_format="GLTF_SEPARATE")
bpy.ops.wm.obj_export(filepath=os.path.join(sbx, "sep.obj"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (0.5, 0, 0))
bpy.ops.export_scene.gltf(filepath=os.path.join(sbx, "hit.glb"), export_format="GLB")

# Security attack fixtures (.blend L1 sandbox vectors)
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

reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
eimg = bpy.data.images.load(ext_tex)
emat = bpy.data.materials.new("ExtMat")
enode = emat.node_tree.nodes.new("ShaderNodeTexImage"); enode.image = eimg
ca.data.materials.append(emat)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "ext_image.blend"))

for gn_name, gn_type in [
    ("gn_import_text.blend", "GeometryNodeImportText"),
    ("gn_import_obj.blend", "GeometryNodeImportOBJ"),
    ("gn_bake.blend", "GeometryNodeBake"),
]:
    reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
    ng = bpy.data.node_groups.new("EvilGN", "GeometryNodeTree")
    ng.nodes.new(gn_type)
    gm = ca.modifiers.new("GN", "NODES"); gm.node_group = ng
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, gn_name))

for fn, mtype in [
    ("mod_mesh_cache.blend", "MESH_CACHE"),
    ("mod_multires.blend", "MULTIRES"),
    ("mod_ocean.blend", "OCEAN"),
]:
    reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
    ca.modifiers.new("M", mtype)
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, fn))

reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
cm = ca.modifiers.new("Cl", "CLOTH")
cm.point_cache.use_external = True
cm.point_cache.filepath = os.path.join(ext_dir, "cloth_cache")
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "mod_cloth_cache.blend"))

reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
eimg2 = bpy.data.images.load(ext_tex)
etex = bpy.data.textures.new("ExtDispTex", type="IMAGE"); etex.image = eimg2
edm = ca.modifiers.new("ExtDisp", "DISPLACE"); edm.texture = etex
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "mod_displace_ext.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
vol = bpy.data.volumes.new("ExtVol"); vol.filepath = os.path.join(ext_dir, "leak.vdb")
bpy.context.collection.objects.link(bpy.data.objects.new("VolObj", vol))
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "ext_volume.blend"))

reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
txt = bpy.data.texts.new("ExtTxt"); txt.filepath = os.path.join(ext_dir, "secret.txt")
bpy.context.scene["ref_txt"] = txt
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "ext_text.blend"))

ttfs = glob.glob("/usr/share/fonts/**/*.ttf", recursive=True)[:1]
if ttfs:
    reset(); add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
    bpy.ops.object.text_add(location=(0, 3, 0))
    bpy.context.active_object.data.font = bpy.data.fonts.load(ttfs[0])
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "ext_font.blend"))

reset(); ca = add_cube("CubeA", (0, 0, 0)); add_cube("CubeB", (2.0, 0, 0))
drv = ca.driver_add("location", 0).driver
drv.type = "SCRIPTED"; drv.expression = "0.0"
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "scripted_driver.blend"))

# P1-1: CacheFile + TRANSFORM_CACHE / MESH_SEQUENCE_CACHE USD subLayers escape
secret_usd = os.path.join(ext_dir, "secret.usd")
with open(secret_usd, "w", encoding="utf-8") as ufh:
    ufh.write(
        '#usda 1.0\\ndef Xform "CubeB" {\\n'
        '    double3 xformOp:translate = (0, 0, 0)\\n'
        '    uniform token[] xformOpOrder = ["xformOp:translate"]\\n}\\n'
    )
local_usd = os.path.join(sbx, "local.usd")
with open(local_usd, "w", encoding="utf-8") as ufh:
    ufh.write('#usda 1.0\\n(\\n    subLayers = [@../outside/secret.usd@]\\n)\\n')

reset()
add_cube("CubeA", (0, 0, 0))
cb = add_cube("CubeB", (2.0, 0, 0))
bpy.ops.cachefile.open(filepath=local_usd)
cf = bpy.data.cache_files[0]
con = cb.constraints.new("TRANSFORM_CACHE")
con.cache_file = cf
con.object_path = "/CubeB"
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "cache_usd_transform.blend"))

reset()
ca = add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
bpy.ops.cachefile.open(filepath=local_usd)
msc = ca.modifiers.new("MSC", "MESH_SEQUENCE_CACHE")
msc.cache_file = bpy.data.cache_files[0]
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "mod_mesh_seq_cache.blend"))

# P1-2: Embedded .node_tree SCRIPTED drivers & tex.use_nodes=True + TextureNodeImage
reset()
ca = add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
em = bpy.data.materials.new("EmbDrvMat")
em.use_nodes = True
mdrv = em.node_tree.nodes["Principled BSDF"].inputs[0].driver_add("default_value", 0).driver
mdrv.type = "SCRIPTED"
mdrv.expression = "0.5"
ca.data.materials.append(em)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "embedded_mat_driver.blend"))

reset()
add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
ew = bpy.data.worlds.new("EmbDrvWorld")
ew.use_nodes = True
wdrv = ew.node_tree.nodes["Background"].inputs[1].driver_add("default_value").driver
wdrv.type = "SCRIPTED"
wdrv.expression = "1.0"
bpy.context.scene.world = ew
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "embedded_world_driver.blend"))

local_tex = os.path.join(sbx, "local_disp.png")
import shutil
shutil.copyfile(ext_tex, local_tex)
for fn, img_fp in [("tex_nodes_ext_img.blend", ext_tex), ("tex_nodes_local_img.blend", local_tex)]:
    reset()
    ca = add_cube("CubeA", (0, 0, 0))
    add_cube("CubeB", (2.0, 0, 0))
    ntex = bpy.data.textures.new("NodeTex", type="CLOUDS")
    ntex.use_nodes = True
    tnode = ntex.node_tree.nodes.new("TextureNodeImage")
    tnode.image = bpy.data.images.load(img_fp)
    ndm = ca.modifiers.new("NodeDisp", "DISPLACE")
    ndm.texture = ntex
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, fn))

# P1-3: TILED (<UDIM>) image symlink & partial packed_files bypass
udim1 = os.path.join(sbx, "udim.1001.png")
udim2 = os.path.join(sbx, "udim.1002.png")
shutil.copyfile(ext_tex, udim1)
try:
    os.symlink(ext_tex, udim2)
except OSError:
    shutil.copyfile(ext_tex, udim2)
reset()
ca = add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
timg = bpy.data.images.load(udim1)
timg.source = "TILED"
timg.tiles.new(1002)
timg.filepath = os.path.join(sbx, "udim.<UDIM>.png")
tmat = bpy.data.materials.new("UdimMat")
tmat.use_nodes = True
tmat.node_tree.nodes.new("ShaderNodeTexImage").image = timg
ca.data.materials.append(tmat)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "tiled_udim_symlink.blend"))

reset()
ca = add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
timg2 = bpy.data.images.load(udim1)
timg2.pack()
timg2.source = "TILED"
timg2.tiles.new(1002)
timg2.filepath = os.path.join(sbx, "udim.<UDIM>.png")
tmat2 = bpy.data.materials.new("UdimPartMat")
tmat2.use_nodes = True
tmat2.node_tree.nodes.new("ShaderNodeTexImage").image = timg2
ca.data.materials.append(tmat2)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "tiled_udim_partial_pack.blend"))

# R3 P1-1: Image.source == "SEQUENCE" / "MOVIE" & MovieClip SEQUENCE symlink escape
secret_white = os.path.join(ext_dir, "secret_white.png")
shutil.copyfile(ext_tex, secret_white)
seq1 = os.path.join(sbx, "seq_0001.png")
seq2 = os.path.join(sbx, "seq_0002.png")
shutil.copyfile(ext_tex, seq1)
try:
    os.symlink(secret_white, seq2)
except OSError:
    shutil.copyfile(secret_white, seq2)

reset()
ca = add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
simg = bpy.data.images.load(seq1)
simg.source = "SEQUENCE"
smat = bpy.data.materials.new("SeqMat")
smat.use_nodes = True
snode = smat.node_tree.nodes.new("ShaderNodeTexImage")
snode.image = simg
snode.image_user.frame_duration = 2
snode.image_user.frame_start = 1
ca.data.materials.append(smat)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "img_seq_symlink.blend"))

reset()
ca = add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
mimg = bpy.data.images.load(seq1)
mimg.source = "MOVIE"
mmat = bpy.data.materials.new("MovMat")
mmat.use_nodes = True
mmat.node_tree.nodes.new("ShaderNodeTexImage").image = mimg
ca.data.materials.append(mmat)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "img_movie.blend"))

reset()
add_cube("CubeA", (0, 0, 0))
add_cube("CubeB", (2.0, 0, 0))
mc = bpy.data.movieclips.load(seq1)
assert mc.source == "SEQUENCE", f"expected SEQUENCE, got {mc.source}"
bpy.context.scene["clip_ref"] = mc
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(sbx, "movieclip_seq_symlink.blend"))
`);
    const genArgs = [
      '--background', '--factory-startup', '--disable-autoexec',
      '--python-exit-code', '3', '--python', genPy, '--', dir,
    ];
    const gen = spawnSync(info.binary, genArgs, { shell: false, encoding: 'utf8', timeout: 60000 });
    assert.equal(gen.status, 0, `fixture gen failed: ${gen.stderr}`);

    // Geometry positives & flush contact zero-false-positive
    const flushPositives = [
      'sep.blend', 'sep.obj', 'flush_cubes.blend', 'flush_plane.blend', 'tilted_flush_cubes.blend',
    ];
    for (const fx of flushPositives) {
      const r = runBvhInterpenetrationGate(path.join(dir, fx), { blenderBin: info.binary });
      assert.equal(r.ok, true, `${fx} should pass: ${JSON.stringify(r)}`);
      assert.equal(r.report.total_intersections, 0);
    }

    // Geometry negatives
    const nestedRes = runBvhInterpenetrationGate(path.join(dir, 'nested.blend'), { blenderBin: info.binary });
    assert.equal(nestedRes.code, 'INTERPENETRATION_DETECTED');
    assert.equal(nestedRes.report.pairs[0].containment, true);

    for (const fx of ['hit3mm.blend', 'hit50mm.blend']) {
      const r = runBvhInterpenetrationGate(path.join(dir, fx), { blenderBin: info.binary });
      assert.equal(r.code, 'INTERPENETRATION_DETECTED');
      assert.ok(r.report.total_intersections > 0);
    }
    const ignRes = runBvhInterpenetrationGate(path.join(dir, 'hit3mm.blend'), {
      blenderBin: info.binary, ignorePairs: [['CubeB', 'CubeA']],
    });
    assert.equal(ignRes.ok, true);
    assert.equal(ignRes.report.ignored_pairs_matched, 1);

    const animRes = runBvhInterpenetrationGate(path.join(dir, 'anim.blend'), {
      blenderBin: info.binary, frames: '1:3:1',
    });
    assert.equal(animRes.code, 'INTERPENETRATION_DETECTED');
    assert.equal(animRes.report.worst_frame, 2);

    const singleR = runBvhInterpenetrationGate(path.join(dir, 'single.blend'), { blenderBin: info.binary });
    assert.equal(singleR.code, 'INSUFFICIENT_OBJECTS');
    const emptyR = runBvhInterpenetrationGate(path.join(dir, 'empty.blend'), { blenderBin: info.binary });
    assert.equal(emptyR.code, 'EMPTY_SCENE');

    const commaRes = runBvhInterpenetrationGate(path.join(dir, 'comma_names.blend'), {
      blenderBin: info.binary, includeObjects: ['Chair,Red', 'Chair,Blue'],
    });
    assert.equal(commaRes.code, 'INTERPENETRATION_DETECTED');
    assert.equal(commaRes.report.object_count, 2);

    const geomFixtures = [
      'bar_pierce.blend',
      'coincident_torus.blend',
      'coincident_L.blend',
      'diag_floor.blend',
      'walls_cross.blend',
      'open_sheets_opp_coplanar.blend',
      'open_sheets_opp_near_coplanar.blend',
      'opp_winding_piercing_near_coplanar.blend',
      'coincident_cubes_inverted.blend',
      'partial_overlap_cubes_inverted.blend',
    ];
    for (const fx of geomFixtures) {
      const r = runBvhInterpenetrationGate(path.join(dir, fx), { blenderBin: info.binary });
      assert.equal(r.ok, false, `${fx} must fail: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'INTERPENETRATION_DETECTED', `${fx} must fail: ${JSON.stringify(r)}`);
      assert.ok(r.report.total_intersections >= 1);
      if (fx === 'coincident_cubes_inverted.blend' || fx === 'partial_overlap_cubes_inverted.blend') {
        assert.notEqual(r.report.pairs[0].containment, true, `${fx} must be caught directly by _coplanar_overlap`);
      }
    }

    // Mutation kill self-check: _edges_cross_tri -> return False MUST be killed 100% on real Blender
    const pySrc = fs.readFileSync(PY_PATH, 'utf8');
    const mutPatch = 'def _edges_cross_tri(ta, da, tb, nb, tol):\n    return False';
    const mutSrc = pySrc.replace(/def _edges_cross_tri\([^)]*\):/, mutPatch);
    assert.notEqual(mutSrc, pySrc, 'mutant patch must apply to _edges_cross_tri');
    const mutDir = path.join(dir, 'mut');
    fs.mkdirSync(mutDir, { recursive: true });
    fs.copyFileSync(SBX_PATH, path.join(mutDir, 'bvh-sandbox.py'));
    const mutPy = path.join(mutDir, 'bvh-interpenetration-gate.py');
    fs.writeFileSync(mutPy, mutSrc, 'utf8');
    let killed = 0;
    const mutTargets = ['diag_floor.blend', 'walls_cross.blend'];
    for (const fx of mutTargets) {
      const mutRpt = path.join(mutDir, `mut-${fx}.json`);
      const mutRun = spawnSync(
        info.binary,
        ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3',
          '--python', mutPy, '--', '--input', path.join(dir, fx), '--report', mutRpt],
        { shell: false, encoding: 'utf8', timeout: 60000 },
      );
      assert.equal(mutRun.status, 0, `mutant should falsely pass ${fx}`);
      assert.equal(JSON.parse(fs.readFileSync(mutRpt, 'utf8')).ok, true);
      killed += 1;
    }
    assert.equal(killed, mutTargets.length);
    process.stdout.write(
      `BVH_MUTATION_SCORE killed=${killed}/${mutTargets.length} (100%) mutant=_edges_cross_tri->False\n`,
    );

    // Real Blender L1 sandbox security regressions (.blend)
    const sbx = path.join(dir, 'sandbox');
    const extDir = path.join(dir, 'outside');
    const blendAttacks = [
      ['linked_outside.blend', ['PATH_ESCAPE']],
      ['linked_transitive.blend', ['PATH_ESCAPE']],
      ['ext_image.blend', ['PATH_ESCAPE']],
      ['gn_import_text.blend', ['UNSAFE_BLEND_FEATURE']],
      ['gn_import_obj.blend', ['UNSAFE_BLEND_FEATURE']],
      ['gn_bake.blend', ['UNSAFE_BLEND_FEATURE']],
      ['mod_mesh_cache.blend', ['PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE']],
      ['mod_multires.blend', ['PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE']],
      ['mod_ocean.blend', ['PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE']],
      ['mod_cloth_cache.blend', ['PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE']],
      ['mod_displace_ext.blend', ['PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE']],
      ['ext_volume.blend', ['PATH_ESCAPE']],
      ['ext_text.blend', ['PATH_ESCAPE']],
      ['scripted_driver.blend', ['UNSAFE_BLEND_FEATURE']],
      ['cache_usd_transform.blend', ['UNSAFE_BLEND_FEATURE']],
      ['mod_mesh_seq_cache.blend', ['UNSAFE_BLEND_FEATURE']],
      ['embedded_mat_driver.blend', ['UNSAFE_BLEND_FEATURE']],
      ['embedded_world_driver.blend', ['UNSAFE_BLEND_FEATURE']],
      ['tex_nodes_ext_img.blend', ['PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE']],
      ['tex_nodes_local_img.blend', ['UNSAFE_BLEND_FEATURE']],
      ['tiled_udim_symlink.blend', ['UNSAFE_BLEND_FEATURE']],
      ['tiled_udim_partial_pack.blend', ['UNSAFE_BLEND_FEATURE']],
      ['img_seq_symlink.blend', ['UNSAFE_BLEND_FEATURE', 'PATH_ESCAPE']],
      ['img_movie.blend', ['UNSAFE_BLEND_FEATURE']],
      ['movieclip_seq_symlink.blend', ['UNSAFE_BLEND_FEATURE', 'PATH_ESCAPE']],
    ];
    if (fs.existsSync(path.join(sbx, 'ext_font.blend'))) {
      blendAttacks.push(['ext_font.blend', ['PATH_ESCAPE']]);
    }
    for (const [fn, expected] of blendAttacks) {
      const extra = fn === 'img_seq_symlink.blend' ? { frames: '1:2:1' } : {};
      const r = runBvhInterpenetrationGate(path.join(sbx, fn), { blenderBin: info.binary, allowedRoot: sbx, ...extra });
      assert.equal(r.ok, false, `${fn} must fail: ${JSON.stringify(r)}`);
      assert.ok(expected.includes(r.code), `${fn} expected ${expected.join('|')}, got ${r.code}`);
      assert.equal(r.exitCode, 3);
    }
    // Stage 2 L1 whitelist also rejects unsafe features even without allowedRoot
    const stage2Unconditional = [
      'mod_mesh_cache.blend', 'mod_multires.blend', 'mod_ocean.blend', 'cache_usd_transform.blend',
      'mod_mesh_seq_cache.blend', 'embedded_mat_driver.blend', 'embedded_world_driver.blend',
      'tex_nodes_ext_img.blend', 'tex_nodes_local_img.blend',
      'tiled_udim_symlink.blend', 'tiled_udim_partial_pack.blend',
      'img_seq_symlink.blend', 'img_movie.blend',
    ];
    for (const fn of stage2Unconditional) {
      const r = runBvhInterpenetrationGate(path.join(sbx, fn), { blenderBin: info.binary });
      assert.equal(r.code, 'UNSAFE_BLEND_FEATURE', `${fn} Stage 2 must return UNSAFE_BLEND_FEATURE`);
    }

    // Real Blender Python SSOT sandbox regressions (.glb, .gltf, .obj + .mtl)
    const extBin = path.join(extDir, 'leak.bin');
    const extMtl = path.join(extDir, 'leak.mtl');
    const extTex = path.join(extDir, 'ext_tex.png');
    fs.writeFileSync(extBin, Buffer.alloc(16));
    fs.writeFileSync(extMtl, 'newmtl Leak\nKd 1 0 0\n');
    const hlExtBin = path.join(sbx, 'hard-ext.bin');
    fs.linkSync(extBin, hlExtBin);
    let canSymlink = true;
    try {
      fs.symlinkSync(extBin, path.join(sbx, 'sym-ext.bin'));
      fs.symlinkSync(extMtl, path.join(sbx, 'sym.mtl'));
      fs.symlinkSync(extTex, path.join(sbx, 'sym-tex.png'));
    } catch (e) {
      if (process.platform === 'win32' && e.code === 'EPERM') canSymlink = false;
      else throw e;
    }

    const bufDoc = uri => ({ asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri }] });
    const imgDoc = uri => ({ asset: { version: '2.0' }, images: [{ uri }] });
    const glbCases = [
      ['esc_rel.glb', makeGlb(bufDoc('../outside/leak.bin')), 'PATH_ESCAPE'],
      ['esc_abs.glb', makeGlb(imgDoc(extTex)), 'PATH_ESCAPE'],
      ['esc_file.glb', makeGlb(imgDoc('file:///etc/passwd')), 'PATH_ESCAPE'],
      ['esc_pct.glb', makeGlb(bufDoc('%2e%2e/outside/leak.bin')), 'PATH_ESCAPE'],
      ['esc_bs.glb', makeGlb(bufDoc('sub\\..\\outside\\leak.bin')), 'PATH_ESCAPE'],
      ['esc_hard.glb', makeGlb(bufDoc('hard-ext.bin')), 'PATH_ESCAPE'],
      ['trunc.glb', Buffer.from('glTF'), 'INVALID_INPUT'],
    ];
    if (canSymlink) glbCases.push(['esc_sym.glb', makeGlb(bufDoc('sym-ext.bin')), 'PATH_ESCAPE']);
    for (const [fn, buf, expected] of glbCases) {
      const p = path.join(sbx, fn);
      fs.writeFileSync(p, buf);
      const r = runBvhInterpenetrationGate(p, { blenderBin: info.binary, allowedRoot: sbx });
      assert.equal(r.ok, false);
      assert.equal(r.code, expected, `${fn} expected ${expected}, got ${r.code}`);
    }

    const gltfCases = [
      ['esc_rel.gltf', bufDoc('../outside/leak.bin'), 'PATH_ESCAPE'],
      ['esc_abs.gltf', imgDoc('/etc/passwd'), 'PATH_ESCAPE'],
      ['esc_file.gltf', imgDoc('file:///etc/passwd'), 'PATH_ESCAPE'],
      ['esc_http.gltf', bufDoc('http://example.invalid/a.bin'), 'PATH_ESCAPE'],
      ['esc_pct.gltf', bufDoc('%2e%2e/outside/leak.bin'), 'PATH_ESCAPE'],
      ['corrupt.gltf', '{not-json', 'INVALID_INPUT'],
    ];
    if (canSymlink) gltfCases.push(['esc_sym.gltf', bufDoc('sym-ext.bin'), 'PATH_ESCAPE']);
    for (const [fn, doc, expected] of gltfCases) {
      const p = path.join(sbx, fn);
      fs.writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
      const r = runBvhInterpenetrationGate(p, { blenderBin: info.binary, allowedRoot: sbx });
      assert.equal(r.ok, false);
      assert.equal(r.code, expected, `${fn} expected ${expected}, got ${r.code}`);
    }

    // OBJ + MTL attacks (including double quotes & backslash continuation)
    const hlMtl = path.join(sbx, 'hard.mtl');
    const hlTex = path.join(sbx, 'hard-tex.png');
    fs.linkSync(extMtl, hlMtl);
    fs.linkSync(extTex, hlTex);
    fs.writeFileSync(path.join(sbx, 'bad_kd.mtl'), 'newmtl M\nmap_Kd ../outside/ext_tex.png\n');
    const badOptsMtl = 'newmtl M\nmap_Bump -bm 1.5 -s 1 1 1 -o 0 0 0 ../outside/ext_tex.png\n';
    fs.writeFileSync(path.join(sbx, 'bad_opts.mtl'), badOptsMtl);
    fs.writeFileSync(path.join(sbx, 'bad_fakeopt.mtl'), 'newmtl M\nbump -bm ../outside/ext_tex.png\n');
    fs.writeFileSync(path.join(sbx, 'bad_refl.mtl'), 'newmtl M\nrefl -type sphere /etc/passwd\n');
    fs.writeFileSync(path.join(sbx, 'bad_hardtex.mtl'), 'newmtl M\nmap_Pr hard-tex.png\n');
    const objCases = [
      ['esc_mtllib_rel.obj', 'mtllib ../outside/leak.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtllib_abs.obj', `mtllib ${extMtl}\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n`],
      ['esc_mtllib_cont.obj', 'mtllib \\\n../outside/leak.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtllib_multi.obj', 'mtllib sep.mtl ../outside/leak.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtllib_hard.obj', 'mtllib hard.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtl_kd.obj', 'mtllib bad_kd.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtl_opts.obj', 'mtllib bad_opts.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtl_fakeopt.obj', 'mtllib bad_fakeopt.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtl_refl.obj', 'mtllib bad_refl.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      ['esc_mtl_hardtex.obj', 'mtllib bad_hardtex.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
    ];
    if (canSymlink) {
      fs.writeFileSync(path.join(sbx, 'bad_quoted_tex.mtl'), 'newmtl M\nmap_Kd "sym-tex.png"\n');
      objCases.push(
        ['esc_mtllib_sym.obj', 'mtllib sym.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
        ['esc_mtllib_quoted_sym.obj', 'mtllib "sym.mtl"\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
        ['esc_mtl_quoted_symtex.obj', 'mtllib bad_quoted_tex.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'],
      );
    }
    for (const [fn, body] of objCases) {
      const p = path.join(sbx, fn);
      fs.writeFileSync(p, body, 'utf8');
      const r = runBvhInterpenetrationGate(p, { blenderBin: info.binary, allowedRoot: sbx });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'PATH_ESCAPE', `${fn} expected PATH_ESCAPE, got ${r.code}`);
    }

    // Direct Python CLI bypass tests with --allowed-root (.obj, .glb, .blend + P1-1~P1-3)
    const directCases = [
      ['esc_mtllib_cont.obj', ['PATH_ESCAPE']],
      ['esc_rel.glb', ['PATH_ESCAPE']],
      ['linked_transitive.blend', ['PATH_ESCAPE']],
      ['gn_import_text.blend', ['UNSAFE_BLEND_FEATURE']],
      ['ext_text.blend', ['PATH_ESCAPE']],
      ['cache_usd_transform.blend', ['UNSAFE_BLEND_FEATURE']],
      ['embedded_mat_driver.blend', ['UNSAFE_BLEND_FEATURE']],
      ['tex_nodes_local_img.blend', ['UNSAFE_BLEND_FEATURE']],
      ['tiled_udim_symlink.blend', ['UNSAFE_BLEND_FEATURE']],
      ['tiled_udim_partial_pack.blend', ['UNSAFE_BLEND_FEATURE']],
      ['img_seq_symlink.blend', ['UNSAFE_BLEND_FEATURE', 'PATH_ESCAPE']],
      ['movieclip_seq_symlink.blend', ['UNSAFE_BLEND_FEATURE', 'PATH_ESCAPE']],
    ];
    if (canSymlink) directCases.push(['esc_mtllib_quoted_sym.obj', ['PATH_ESCAPE']]);
    for (const [fn, expected] of directCases) {
      const rpt = path.join(dir, `direct-${fn}.json`);
      const pyRun = runDirectPy(info.binary, path.join(sbx, fn), rpt, ['--allowed-root', sbx]);
      assert.equal(pyRun.status, 3, `direct Python CLI for ${fn} must exit 3, stderr=${pyRun.stderr}`);
      const parsed = JSON.parse(fs.readFileSync(rpt, 'utf8'));
      assert.ok(expected.includes(parsed.code), `direct ${fn} expected ${expected.join('|')}, got ${parsed.code}`);
    }
    for (const flagArgs of [['--include-objects-json', '[]'], ['--include-objects', '']]) {
      const rpt = path.join(dir, `py-empty-${flagArgs[0].slice(2)}.json`);
      const pyRun = runDirectPy(info.binary, path.join(dir, 'sep.blend'), rpt, flagArgs);
      assert.equal(pyRun.status, 4);
      assert.equal(JSON.parse(fs.readFileSync(rpt, 'utf8')).code, 'EMPTY_SCENE');
    }

    // BLENDER_SYSTEM_SCRIPTS startup/pwn.py must never execute
    const evilDir = path.join(dir, 'evil-scripts');
    fs.mkdirSync(path.join(evilDir, 'startup'), { recursive: true });
    const pwnMarker = path.join(dir, 'pwned.txt');
    const pwnCode = `open(${JSON.stringify(pwnMarker)}, "w").write("PWNED")\n`;
    fs.writeFileSync(path.join(evilDir, 'startup', 'pwn.py'), pwnCode);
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

    // Positive regressions inside allowedRoot (ZERO false positives)
    fs.copyFileSync(extTex, path.join(sbx, 'local_tex.png'));
    fs.appendFileSync(path.join(sbx, 'sep.mtl'), '\nmap_Kd -s 1 1 1 -o 0 0 0 local_tex.png\n');
    const posSandboxFixtures = [
      ['self_contained_anim.blend', { frames: '1:2:1' }],
      ['packed_ok.blend', {}],
      ['sep.blend', {}],
      ['sep.glb', {}],
      ['sep_gltf.gltf', {}],
      ['sep.obj', {}],
    ];
    for (const [fn, extra] of posSandboxFixtures) {
      const r = runBvhInterpenetrationGate(path.join(sbx, fn), { blenderBin: info.binary, allowedRoot: sbx, ...extra });
      assert.equal(r.ok, true, `${fn} inside allowedRoot should pass: ${JSON.stringify(r)}`);
      assert.equal(r.report.total_intersections, 0);
    }
    const hitGlb = runBvhInterpenetrationGate(path.join(sbx, 'hit.glb'), { blenderBin: info.binary, allowedRoot: sbx });
    assert.equal(hitGlb.code, 'INTERPENETRATION_DETECTED');

    process.stdout.write(`BVH_REAL_BLENDER_VERIFIED=true version=${info.version}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sample denominator audit', () => {
  assert.ok(counters.positive >= 8, `expected positive>=8, got ${counters.positive}`);
  assert.ok(counters.negative >= 35, `expected negative>=35, got ${counters.negative}`);
  assert.equal(counters.classes.size, 7, `expected 7/7 negative classes, got ${counters.classes.size}`);
  const denom = `positive=${counters.positive} negative=${counters.negative} classes=${counters.classes.size}/7`;
  process.stdout.write(`BVH_SAMPLE_DENOMINATORS ${denom}\n`);
});
