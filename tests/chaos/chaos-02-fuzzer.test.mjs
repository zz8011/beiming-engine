// AI 生成内容标识：无。
// CHAOS-02 · Deterministic Extreme Input Fuzzer：极端帧数、奇数与非法分辨率、中文 / 空格 / 特殊字符路径、
// 截断与损坏的 WAV、极端音频母带输入、事件引用环。全部必须返回规范错误或安全结果：
// 0 未捕获 TypeError / RangeError、0 栈溢出、0 死循环。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CoreError } from '../../core/kernel/errors.mjs';
import { compileFilmIR, resolveEvents } from '../../core/kernel/film-ir.mjs';
import { alphaOver, alphaOverToSrgb8 } from '../../core/comp/alpha-over.mjs';
import { rawVideoInputArgs } from '../../core/comp/stream-mux.mjs';
import { atomicWriteJson, isAtomicTempName } from '../../core/foundation/atomic-fs.mjs';
import { openSqliteWalSync } from '../../core/foundation/sqlite-runtime.mjs';
import { shellQuote, writeReproBundle } from '../../core/foundation/repro.mjs';
import { createSqliteJobStore } from '../../core/jobs/sqlite-store.mjs';
import { parseWavHeader } from '../../beiming/comp/audio.mjs';
import { MAX_GAIN_DB, master } from '../../packages/audio/master.mjs';

const SHOT = (out) => ({ id: 'intro', in: 0, out, backend: 'page', module: 'intro.mjs', colorRef: 'srgb' });
const spec = (over = {}) => ({ irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [SHOT(24)], ...over });

async function tmp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-chaos02-')));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, onCleanup: (fn) => cleanups.push(fn) };
}

// 规范错误断言：CoreError 且带精确 path；绝不能是 TypeError / RangeError / RangeError: Maximum call stack。
function assertCanonical(err, wantPath) {
  assert.ok(err instanceof CoreError, `期望 CoreError，实际 ${err?.name}: ${err?.message}`);
  assert.ok(!['TypeError', 'RangeError'].includes(err.name));
  assert.equal(err.path, wantPath);
  return true;
}

test('CHAOS-02 · 极端帧数：1 与 1000000 确定性展开不爆内存，0 / -1 / 1.5 / NaN / Infinity 必抛带精确 path 的 CoreError', () => {
  for (const frames of [1, 1_000_000]) {
    const plan = compileFilmIR(spec({ output: { size: [1920, 1080], fps: '24/1', frames }, shots: [SHOT(frames)] }));
    assert.equal(plan.output.frames, frames);
    assert.equal(plan.shots.length, 1, '展开必须是 O(shots)，不能按帧数展开');
    assert.match(plan.lockHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(compileFilmIR(spec({ output: { size: [1920, 1080], fps: '24/1', frames }, shots: [SHOT(frames)] })).lockHash, plan.lockHash, '同输入必须同哈希');
  }
  for (const frames of [0, -1, 1.5, NaN, Infinity, -Infinity]) {
    assert.throws(() => compileFilmIR(spec({ output: { size: [1920, 1080], fps: '24/1', frames }, shots: [SHOT(24)] })),
      (err) => assertCanonical(err, '/output/frames'), `frames=${frames} 必须被拒收`);
  }
});

// 确定性非均匀梯度 RGBA 预乘像素：避免常量缓冲掩盖 SIMD128 通道错位或奇数尾像素截断。
function makeGradientBuffers(width, height) {
  const pixels = width * height;
  const base = new Float32Array(pixels * 4);
  const layer = new Float32Array(pixels * 4);
  const invW = width > 1 ? 1 / (width - 1) : 1;
  const invH = height > 1 ? 1 / (height - 1) : 1;
  for (let y = 0; y < height; y += 1) {
    const ty = y * invH;
    for (let x = 0; x < width; x += 1) {
      const tx = x * invW;
      const idx = (y * width + x) * 4;
      const ba = 0.1 + 0.9 * (tx * 0.6 + ty * 0.4);
      const la = ((x * 37 + y * 17 + 13) % 101) / 100;
      base[idx] = ba * tx;
      base[idx + 1] = ba * ty;
      base[idx + 2] = ba * (1 - tx * 0.5);
      base[idx + 3] = ba;
      layer[idx] = la * (1 - ty);
      layer[idx + 1] = la * ((tx + ty) * 0.5);
      layer[idx + 2] = la * tx;
      layer[idx + 3] = la;
    }
  }
  return { base, layer };
}

test('CHAOS-02 · 奇数与非法分辨率：奇数尺寸非均匀梯度走 SIMD128（alphaOver + alphaOverToSrgb8）并与标量逐元素一致，非正尺寸必拒收', () => {
  const odd = [[1, 1], [3, 5], [1921, 1081]];
  for (const [width, height] of odd) {
    // 编译器按契约只收正偶数像素：奇数尺寸在这里就要被规范拒绝。
    assert.throws(() => compileFilmIR(spec({ output: { size: [width, height], fps: '24/1', frames: 24 } })),
      (err) => assertCanonical(err, `/output/size/${width % 2 ? 0 : 1}`), `${width}x${height} 必须被编译器拒收`);
    // 合成层：奇数尺寸使用非均匀梯度像素，分别对拍 alphaOver 与 alphaOverToSrgb8 的 SIMD128 热路径和标量参考实现。
    const pixels = width * height;
    const { base, layer } = makeGradientBuffers(width, height);
    const simdOut = alphaOver(base, layer, new Float32Array(pixels * 4));
    const scalarOut = alphaOver(base, layer, new Float32Array(pixels * 4), { simd: false });
    assert.equal(simdOut.length, pixels * 4);
    assert.equal(scalarOut.length, pixels * 4);
    let maxDiff = 0;
    let worstIdx = -1;
    for (let i = 0; i < simdOut.length; i += 1) {
      const sv = simdOut[i];
      const rv = scalarOut[i];
      if (!Number.isFinite(sv) || !Number.isFinite(rv)) {
        assert.fail(`${width}x${height} 第 ${i} 通道出现非有限值：SIMD=${sv}, 标量=${rv}`);
      }
      const diff = Math.abs(sv - rv);
      if (diff > maxDiff) { maxDiff = diff; worstIdx = i; }
    }
    assert.ok(maxDiff <= 1e-6, `${width}x${height} 第 ${worstIdx} 通道 alphaOver SIMD 与标量偏差 ${maxDiff} 超过 1e-6`);

    const simdSrgb = alphaOverToSrgb8(base, layer, new Uint8Array(pixels * 4));
    const scalarSrgb = alphaOverToSrgb8(base, layer, new Uint8Array(pixels * 4), { simd: false });
    assert.equal(simdSrgb.length, pixels * 4);
    assert.equal(scalarSrgb.length, pixels * 4);
    for (let i = 0; i < simdSrgb.length; i += 1) {
      if (simdSrgb[i] !== scalarSrgb[i]) {
        assert.fail(`${width}x${height} alphaOverToSrgb8 第 ${i} 字节 SIMD=${simdSrgb[i]} 与标量=${scalarSrgb[i]} 不一致`);
      }
    }
    if (pixels > 1) {
      const last = (pixels - 1) * 4;
      const linearDiffers = [0, 1, 2, 3].some((c) => simdOut[c] !== simdOut[last + c]);
      const srgbDiffers = [0, 1, 2, 3].some((c) => simdSrgb[c] !== simdSrgb[last + c]);
      assert.ok(linearDiffers && srgbDiffers, `${width}x${height} 梯度输出必须是非均匀的`);
    }
    // 流式封装参数：奇数尺寸对 rgb24 合法，对 yuv420p 必须拒收。
    assert.equal(rawVideoInputArgs({ width, height, fps: '24/1', pixFmt: 'rgb24' }).length > 0, true);
    assert.throws(() => rawVideoInputArgs({ width, height, fps: '24/1', pixFmt: 'yuv420p' }), /整数倍/);
  }
  for (const [width, height] of [[0, 1080], [-1920, 1080], [1920, 0], [1920, -2]]) {
    assert.throws(() => compileFilmIR(spec({ output: { size: [width, height], fps: '24/1', frames: 24 } })),
      (err) => assertCanonical(err, `/output/size/${width <= 0 ? 0 : 1}`), `${width}x${height} 必须被编译器拒收`);
    assert.throws(() => rawVideoInputArgs({ width, height, fps: '24/1', pixFmt: 'rgba' }), /正整数/, `${width}x${height} 必须被拒收`);
  }
});

test('CHAOS-02 · 中文 / 空格 / 特殊字符路径：原子写、SQLite WAL、作业存储与复现包全部跑通，repro.sh 正确 shell-quote', async (t) => {
  const { dir, onCleanup } = await tmp(t);
  const runDir = path.join(dir, '中文 路径', "分镜 01 (测试) '$;", 'run_数据');
  await fs.mkdir(runDir, { recursive: true });

  const jsonTarget = path.join(runDir, '计划 (v1).json');
  await atomicWriteJson(jsonTarget, { 标题: '北冥', 镜头: ['分镜 01 (测试)'] });
  assert.deepEqual(JSON.parse(await fs.readFile(jsonTarget, 'utf8')), { 标题: '北冥', 镜头: ['分镜 01 (测试)'] });

  const dbFile = path.join(runDir, '作业 库.sqlite');
  const probe = openSqliteWalSync(dbFile);
  onCleanup(() => probe.close());
  assert.equal(probe.db.prepare('PRAGMA journal_mode').get().journal_mode.toLowerCase(), 'wal');

  const store = await createSqliteJobStore(dbFile);
  onCleanup(() => store.close());
  const { jobId, shardIds } = await store.enqueue({ id: '作业_01', backend: 'page', deviceClass: 'cpu', shots: [{ id: '分镜 01', in: 0, out: 4 }] });
  assert.deepEqual([...shardIds], ['作业_01#0']);
  const claim = await store.claim('worker 中文', { deviceClass: 'cpu', backends: ['page'], jobId }, 5_000);
  assert.equal(claim.shardId, '作业_01#0');
  await store.finish(claim.shardId, claim.epoch, { status: 'succeeded', frames: [0, 1, 2, 3] });
  assert.equal((await store.getJob(jobId)).status, 'succeeded');

  const cwd = "中文 路径/分镜 01 (测试) '$;/run_数据";
  const bundle = await writeReproBundle(runDir, {
    runId: 'run_数据', ir: { id: 'chaos' }, lock: { lockHash: null }, env: { BEIMING_TEST: '1' },
    argv: ['node', 'core/jobs/local-executor.mjs', '--run-id', 'run_数据'], cwd,
  });
  assert.equal(bundle.dir, path.join(runDir, 'repro'));
  const reproScriptPath = path.join(bundle.dir, 'repro.sh');
  const script = await fs.readFile(reproScriptPath, 'utf8');
  // 脚本从 repro/ 出发回到仓库根（rootUp 默认 '../..'，加上 repro/ 自身一层 = '../../..'），再进入记录的工作目录。
  assert.ok(script.includes(shellQuote(path.posix.join('../../..', cwd))), '工作目录必须完整出现在单引号字面量里，不能被截断');
  assert.ok(script.includes("exec 'node' 'core/jobs/local-executor.mjs' '--run-id' 'run_数据'"), 'argv 必须逐项 shell-quote');
  // 含 shell 元字符的路径必须被单引号完整包住，不能泄漏到 shell 解析层。
  assert.ok(script.includes("'$;"), '单引号、美元符、分号必须完整出现在 shell-quote 内');
  assert.ok(!script.includes('\u0000'));
  assert.deepEqual((await fs.readdir(runDir)).filter(isAtomicTempName), []);

  await t.test('POSIX 下生成的 repro.sh 通过 sh -n 语法校验', {
    skip: process.platform === 'win32' ? 'Windows 无 POSIX sh -n 环境' : false,
  }, () => {
    const syntax = spawnSync('sh', ['-n', reproScriptPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(syntax.error, undefined, `无法调用 sh -n：${syntax.error?.message}`);
    assert.equal(syntax.status, 0, `repro.sh 未通过 sh -n 语法校验：${syntax.stderr}`);
  });
});

test('CHAOS-02 · 截断 / 损坏 / 非 48 kHz WAV 与极端母带输入：安全检测拒绝，母带 Fail-Fast 且不爆增益', () => {
  const good = Buffer.alloc(44 + 8);
  good.write('RIFF', 0, 'latin1'); good.writeUInt32LE(36 + 8, 4); good.write('WAVE', 8, 'latin1');
  good.write('fmt ', 12, 'latin1'); good.writeUInt32LE(16, 16); good.writeUInt16LE(3, 20); good.writeUInt16LE(2, 22);
  good.writeUInt32LE(48000, 24); good.writeUInt32LE(48000 * 2 * 4, 28); good.writeUInt16LE(8, 32); good.writeUInt16LE(32, 34);
  good.write('data', 36, 'latin1'); good.writeUInt32LE(8, 40);
  assert.equal(parseWavHeader(good).sampleRate, 48000, '基准 WAV 必须能解析');

  // < 44 字节的截断头、非法魔数、截断数据区
  assert.throws(() => parseWavHeader(good.subarray(0, 43)), /不是有效的 RIFF WAVE/);
  assert.throws(() => parseWavHeader(good.subarray(0, 20)), /不是有效的 RIFF WAVE/);
  const badMagic = Buffer.from(good); badMagic.write('RIFX', 0, 'latin1');
  assert.throws(() => parseWavHeader(badMagic), /不是有效的 RIFF WAVE/);
  assert.throws(() => parseWavHeader(good.subarray(0, good.length - 4)), /截断/);

  // 非 48 kHz
  for (const rate of [44100, 22050, 96000]) {
    const other = Buffer.from(good);
    other.writeUInt32LE(rate, 24); other.writeUInt32LE(rate * 2 * 4, 28);
    assert.throws(() => parseWavHeader(other), /48 kHz/, `${rate} Hz 必须被拒收`);
  }

  // 母带：0.2 秒短瞬态、直流偏置、纯静音、全零长度
  const target = -1;
  const transient = (() => {
    const n = Math.round(0.2 * 48000);
    const left = new Float32Array(n), right = new Float32Array(n);
    for (let i = 0; i < n; i++) { left[i] = i < 480 ? 0.9 : 0; right[i] = i < 480 ? -0.9 : 0; }
    return { left, right };
  })();
  const dc = { left: new Float32Array(48000).fill(0.5), right: new Float32Array(48000).fill(0.5) };
  const silence = { left: new Float32Array(48000), right: new Float32Array(48000) };
  const empty = { left: new Float32Array(0), right: new Float32Array(0) };

  const transientOut = master(transient, { loudness: -14, truePeak: target });
  assert.ok(transientOut.diagnostics.some((d) => d.code === 'AUDIO_LOUDNESS_UNMEASURABLE'), '0.2 秒输入量不出响度时增益必须取 0 并留诊断');
  assert.ok(transientOut.gainDb <= MAX_GAIN_DB, '不允许爆增益');
  assert.ok(transientOut.truePeak <= target, `真峰值 ${transientOut.truePeak} 必须 ≤ ${target}`);

  const dcOut = master(dc, { loudness: -14, truePeak: target });
  assert.ok(dcOut.gainDb <= MAX_GAIN_DB);
  assert.ok(dcOut.truePeak <= target, `直流偏置的真峰值 ${dcOut.truePeak} 必须 ≤ ${target}`);
  assert.ok(dcOut.left.every(Number.isFinite) && dcOut.right.every(Number.isFinite));

  for (const [name, input] of [['纯静音', silence], ['全零长度', empty]]) {
    const out = master(input, { loudness: -14, truePeak: target });
    assert.equal(out.silent, true, `${name} 必须原样返回`);
    assert.equal(out.gainDb, 0, `${name} 不允许加增益`);
  }

  // 非有限样本：Fail-Fast，绝不静默归零。
  const dirty = { left: Float32Array.from([0.1, NaN, 0.2]), right: Float32Array.from([0.1, 0.2, Infinity]) };
  assert.throws(() => master(dirty, { loudness: -14, truePeak: target }), (err) => {
    assert.ok(!['TypeError'].includes(err.name), `非有限样本必须抛业务错误，实际 ${err.name}`);
    assert.match(err.message, /有限/);
    return true;
  });
});

test('CHAOS-02 · 事件引用环：自环 / 双节点环 / 三节点环 / 32+ 层深链必抛精确 INVALID_EVENT_CYCLE 规范错误，零栈溢出', () => {
  const shots = [{ id: 'intro', in: 0, out: 24 }];
  const cyc = (events) => {
    assert.throws(() => resolveEvents(events, shots, '24/1'), (err) => {
      assert.ok(err instanceof CoreError, `期望 CoreError，实际 ${err?.name}`);
      assert.equal(err.code, 'INVALID_EVENT_CYCLE', `意外的错误码 ${err.code}`);
      assert.match(err.path, /^\/events\/\d+\/at$/);
      return true;
    });
    assert.throws(() => compileFilmIR(spec({ events })), (err) => {
      assert.ok(err instanceof CoreError);
      assert.equal(err.code, 'INVALID_EVENT_CYCLE', `意外的错误码 ${err.code}`);
      return true;
    });
  };

  cyc([{ id: 'a', at: 'event(a)' }]);
  cyc([{ id: 'a', at: 'event(b)' }, { id: 'b', at: 'event(a)' }]);
  cyc([{ id: 'a', at: 'event(b)' }, { id: 'b', at: 'event(c)' }, { id: 'c', at: 'event(a)' }]);

  // 40 层深链，末端自环：必须报环错误而不是把调用栈跑爆。
  const deep = Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, at: i === 39 ? 'event(e39)' : `event(e${i + 1})` }));
  cyc(deep);

  // 对照组：200 层无环深链必须正常解析（显式栈 DFS，不吃 JS 调用栈）。
  const chain = [{ id: 'c0', at: 0 }, ...Array.from({ length: 199 }, (_, i) => ({ id: `c${i + 1}`, at: `event(c${i})` }))];
  const resolved = resolveEvents(chain, shots, '24/1');
  assert.equal(resolved.length, 200);
  assert.deepEqual(resolved.map((e) => e.frame), Array(200).fill(0));
});
