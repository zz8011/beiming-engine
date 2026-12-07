#!/usr/bin/env node
// 北冥 · 函数级比对外壳：同一批随机输入，一边交给 Cycles 内核函数编成的本机程序（标准答案），一边交给我方 WGSL
// 函数在真显卡上算（被测），逐个比，报出不合格的函数、输入和差值。报告写到 out/report.json。
// 登记 host 的几项（宿主一侧照 Cycles 移植的 Rust：像素滤波建表、法线的存储精度、快门里变焦）被测的是 core-render fncheck-host，要 cargo 现编。
//   node beiming/sources/core/fncheck/run.mjs [函数名…] [--n 1000000] [--seed 1]
// 退出码：0 全部合格（登记为在这块显卡上预期不过、又确实不过且没有非有限值的项不算）；4 有函数不合格；3 缺工具链（git、C++ 编译器、网络、硬件 WebGPU）。合格照 functionOk。
// 这里只做逐组比与分段平均偏差；采样一类的统计检验（χ²、反照率、互易、辐照度，checks.mjs）只在 fncheck.test.mjs 里跑，命令行不带。
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, isMain, runCli, usageError } from '../../../kernel/cli.mjs';
import { buildRenderer } from '../chassis/build.mjs';
import { COMMIT, OUT, TAG, buildRef, runRef, runStdin } from './cycles/build.mjs';
import { compare, ulpBias } from './compare.mjs';
import { kernel, runGpu } from './gpu.mjs';
import { FILTER_TABLES, FILTER_TABLE_SIZE, FUNCTIONS, SHADERS, outWidth, size, width } from './registry.mjs';

export const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 把 SHADERS 里的 WGSL 文件拼成一个模块；overrides 按文件名代替原文（测试用来故意改错一项）。imaging.wgsl 要读的滤波表
 *  不在这里：经 runGpu 的 filterTables 放进存储缓冲 */
export const shaderSource = (overrides = {}) => SHADERS.map(file => overrides[file] ?? fs.readFileSync(path.join(CORE, file), 'utf8')).join('\n');

/** 按 FILTER_TABLES 建出的几张表，接在一起：bin 是标准答案程序（Cycles 建的表）或 core-render（宿主一侧 Rust 建的表） */
export function filterTables(bin, run = runRef) {
  return run(bin, 'filter_table', Float32Array.from(FILTER_TABLES.flat()), FILTER_TABLES.length * FILTER_TABLE_SIZE);
}

/** 宿主一侧的被测程序跑一个函数（core-render fncheck-host，协议同标准答案程序） */
export function runHost(bin, id, input, count) {
  const r = runStdin(bin, ['fncheck-host', id], input);
  if (r.status !== 0) throw new Error(`core-render fncheck-host ${id} 退出码 ${r.status}：${r.stderr}`);
  if (r.stdout.length !== count * 4) throw new Error(`core-render fncheck-host ${id} 输出 ${r.stdout.length} 字节，应为 ${count * 4}`);
  return new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
}

/** 32 位 FNV-1a：把函数名混进种子，单跑一个函数和跑全部时它拿到的输入相同 */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (const c of Buffer.from(s)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  return h;
}

/** 确定性输入：mulberry32 取 24 位均匀数，按登记的类型与范围逐组生成后存成 float32。标量与向量每个分量用一个均匀数；
 *  dir 用两个：z 在范围里均匀、方位角在 [0, 2π) 里均匀，即在那一圈球带上按面积均匀。对数范围与 dir 用到 Math.pow、cos、sin，
 *  跨机器是否逐字节相同以报告里的 inputSha256 为准。登记了 gen(next) 的项由它给出一组 { 输入名: 值 }，按 inputs 的次序写入 */
export function makeInputs(f, n, seed) {
  let s = (fnv1a(f.name) ^ seed) >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 8) / 16777216;
  };
  const out = new Float32Array(n * width(f));
  let i = 0;
  for (let g = 0; g < n; g++) {
    if (f.gen) {
      const v = f.gen(next);
      for (const [name] of f.inputs) for (const x of [v[name]].flat()) out[i++] = x;
      continue;
    }
    for (const [, type, r] of f.inputs) {
      if (type === 'dir') {
        const z = r[0] + (r[1] - r[0]) * next(), phi = 2 * Math.PI * next(), rho = Math.sqrt(1 - z * z);
        out[i++] = rho * Math.cos(phi); out[i++] = rho * Math.sin(phi); out[i++] = z;
        continue;
      }
      for (let k = 0; k < size(type); k++) {
        const [lo, hi, log] = Array.isArray(r[0]) ? r[k] : r;
        const u = next();
        out[i++] = log ? lo * (hi / lo) ** u : lo + (hi - lo) * u;
      }
    }
  }
  return out;
}

/** 按登记的 branch(一组输入) 数各分支的组数 */
function branchCounts(f, input, n) {
  const w = width(f), counts = {};
  for (let g = 0; g < n; g++) { const b = f.branch(input.subarray(g * w, (g + 1) * w)); counts[b] = (counts[b] ?? 0) + 1; }
  return counts;
}

/** 跑一遍比对，返回报告。wgsl 是 { 文件名: 原文 }，代替那几个 WGSL 文件（测试用来故意改错一项）；inject 是宿主一侧的故意改错
 *  （../chassis/build.mjs 的 buildRenderer 的 inject，在源码的拷贝上改了再编），只影响 host 的几项 */
export async function check({ names = FUNCTIONS.map(f => f.name), n = 1_000_000, seed = 1, wgsl, inject = [], allowFetch = true } = {}) {
  const fns = names.map(name => FUNCTIONS.find(f => f.name === name) ?? (() => { throw usageError('unknown-function', `登记表里没有函数 ${name}`, `可用：${FUNCTIONS.map(f => f.name).join(' ')}`); })());
  const bin = buildRef({ allowFetch });
  const source = shaderSource(wgsl);
  const tables = fns.some(f => f.filterTables) ? filterTables(bin) : undefined;
  const jobs = fns.map(f => ({ f, n: f.n ?? n, input: makeInputs(f, f.n ?? n, seed) }));
  const onGpu = jobs.filter(j => !j.f.host), onHost = jobs.filter(j => j.f.host);
  const gpu = onGpu.length ? await runGpu(onGpu.map(j => ({ name: j.f.name, code: kernel(source, j.f), input: j.input, n: j.n, nOut: outWidth(j.f) })), { filterTables: tables }) : { adapter: null, outputs: [] };
  const host = onHost.length ? buildRenderer({ inject }).bin : null;
  const tested = new Map([...onGpu.map((j, k) => [j, gpu.outputs[k]]), ...onHost.map(j => [j, runHost(host, j.f.ref, j.input, j.n * outWidth(j.f))])]);
  const results = jobs.map(j => judge(j.f, j.input, runRef(bin, j.f.ref, j.input, j.n * outWidth(j.f)), tested.get(j), j.n));
  for (const r of results) { const f = FUNCTIONS.find(x => x.name === r.name); if (expectedFail(f, gpu.adapter)) r.expectedFail = f.knownFail.reason; }
  return { ok: results.every(passes), n, seed, cycles: { tag: TAG, commit: COMMIT }, platform: `${process.platform}-${process.arch}`, adapter: gpu.adapter, results };
}

/** 一个函数这一遍的结果：标准 ref 对被测 test 逐组比（登记的 abs），带分段平均偏差的另算一项。
 *  登记了 diagAbs 的项另拿它再比一次，结果放在 diagnostic 里、只作读数，过没过（functionOk）不看它 */
export function judge(f, input, ref, test, n) {
  const cmp = abs => compare({ input, nIn: width(f), ref, test, nOut: outWidth(f), rel: f.rel, abs, skip: f.skip, exempt: f.exempt });
  return {
    name: f.name,
    rel: f.rel,
    abs: f.abs,
    ...(f.skipMax !== undefined && { skipMax: f.skipMax }),
    inputSha256: createHash('sha256').update(input).digest('hex'),
    // 被测一侧（显卡或宿主）原始输出的摘要：同一种子两遍要逐位相同，只比结论会把容差之内的抖动放过去
    outputSha256: createHash('sha256').update(new Uint8Array(test.buffer, test.byteOffset, test.byteLength)).digest('hex'),
    ...(f.host && { tested: 'host' }),
    ...(f.branch && { branches: branchCounts(f, input, n) }),
    ...cmp(f.abs),
    ...(f.ulpBias && { bias: ulpBias({ input, ref, test, segments: f.ulpBias, nIn: width(f), nOut: outWidth(f), of: f.biasOf }) }),
    ...(f.diagAbs && { diagnostic: { abs: f.diagAbs, ...cmp(f.diagAbs) } }),
  };
}

/** 不比（skip）与部分不比（exempt）的组占全部组的比例 */
export const excludedShare = r => ((r.skipped ?? 0) + (r.exempted ?? 0)) / r.groups;

/** 第 1 级一个函数这一遍过没过（登记表文件头的判据，命令行与测试都照它）：逐组全合格、实测差值在登记的 abs 的一半以内、
 *  abs 不兜底的地方相对误差不超过 1e-4、分段平均偏差不超门槛、登记了排除上限（skipMax）的项不比的组不超过上限 */
export const functionOk = r => r.fails === 0 && r.absOk && r.maxRelNonTiny <= 1e-4 && !r.bias?.fails && !(r.skipMax !== undefined && excludedShare(r) > r.skipMax);

/** 这一项在这块显卡上是不是登记为预期不过（登记表的 knownFail，按显卡厂商认） */
export const expectedFail = (f, adapter) => Boolean(f.knownFail && !f.host && adapter?.vendor === f.knownFail.vendor);

/** 这一遍算不算数：合格；或登记为预期不过、确实不过、且没有非有限值（预期不过的项合格了也算不对，要去掉登记） */
export const passes = r => (r.expectedFail ? !functionOk(r) && r.nonFinite === 0 : functionOk(r));

export const command = defineCommand({
  name: 'fncheck',
  summary: '函数级比对：Cycles 内核函数（标准答案）对我方 WGSL 函数（真显卡），同一批随机输入逐个比',
  usage: ['node beiming/sources/core/fncheck/run.mjs [函数名…] [--n 1000000] [--seed 1]'],
  positionals: [{ name: 'fn', label: '[函数名…]', variadic: true, required: false, describe: '登记表 registry.mjs 里的函数名；不写就是全部' }],
  options: {
    n: { type: 'integer', default: 1_000_000, arg: '<组数>', describe: '每个函数的随机输入组数' },
    seed: { type: 'integer', default: 1, arg: '<种子>', describe: '同一种子产生同一串输入字节' },
  },
  exitCodes: { 0: '全部合格', 2: '用法错误', 3: '缺工具链', 4: '有函数不合格' },
  async run(ctx) {
    let report;
    try {
      report = await check({ names: ctx.args.fn.length ? ctx.args.fn : undefined, n: ctx.opts.n, seed: ctx.opts.seed });
    } catch (e) {
      if (e.missing) throw new CliError('env.fncheck-toolchain', `缺工具链：${e.missing}`, '要 git、C++20 编译器（clang++ 或 g++）、第一次取源码时的网络，以及能拿到硬件 WebGPU 的无头 Chrome');
      throw e;
    }
    const file = path.join(OUT, 'report.json');
    fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    for (const r of report.results) {
      ctx.out(`${functionOk(r) ? '✓' : '✗'} ${r.name.padEnd(38)} 组数 ${r.groups}  最大相对误差 ${r.maxRel.toExponential(2)}（abs 不兜底处 ${r.maxRelNonTiny.toExponential(2)}）  不合格 ${r.fails}  非有限 ${r.nonFinite}  标准全零 ${r.zeroRef}  不比 ${r.skipped}${r.exempted ? `  部分不比 ${r.exempted}` : ''}${r.skipMax !== undefined ? `（排除 ${(excludedShare(r) * 100).toFixed(4)}%，上限 ${(r.skipMax * 100).toFixed(4)}%${excludedShare(r) > r.skipMax ? '，超过上限' : ''}）` : ''}  所需 abs ${r.needAbs.toExponential(2)}${r.absOk ? '' : '（超过登记的 abs 的一半）'}`);
      if (r.expectedFail) ctx.out(`    （登记为在这块显卡上预期不过：${r.expectedFail}）${passes(r) ? '' : functionOk(r) ? '——这一遍合格了，去掉登记' : '——出了非有限值'}`);
      if (r.branches) ctx.out(`    分支：${Object.entries(r.branches).map(([b, c]) => `${b} ${(c / r.groups * 100).toFixed(2)}%`).join('，')}`);
      if (r.bias) ctx.out(`    分段平均偏差（末位）：${r.bias.segments.map(s => `[${s.lo}, ${s.hi}) 最大 ${s.worst.toFixed(3)}（门槛 ${s.max}，在 [${s.worstBin.map(x => x.toPrecision(3)).join(', ')})）${Math.abs(s.worst) <= s.max ? '' : '✗'}`).join('；')}`);
      if (r.diagnostic) { const d = r.diagnostic; ctx.out(`    按分量的 abs（只作读数，不判）：不合格 ${d.fails}  abs 不兜底处最大相对误差 ${d.maxRelNonTiny.toExponential(2)}  所需 abs ${d.needAbsBy.map(x => x.toExponential(2)).join('/')}`); }
      if (r.fails) ctx.out(`    最差一组：下标 ${r.worst[0].index}  输入 [${r.worst[0].input}]  标准 [${r.worst[0].ref}]  被测 [${r.worst[0].test}]  相对误差 ${r.worst[0].relErr}`);
    }
    ctx.out(`报告：${file}`);
    const bad = report.results.filter(r => !passes(r)).map(r => r.name);
    return { data: report, outputs: [{ path: file, kind: 'report' }], ...(bad.length && { error: { code: 'contract.fncheck', message: `不合格：${bad.join('、')}`, hint: `逐组明细见 ${file}` } }) };
  },
});

if (isMain(import.meta.url)) await runCli(command);
