// forma 的 CLI 通道：把 `beiming-forma` 当子进程用，适合重活与工程格式导出。
//
// 与 cards/asset/forma/index.mjs 的 WASM 通道分工：
//   WASM   进程内、毫秒级、不需要 Rust 工具链 —— 默认走这条
//   CLI    子进程、能用 native 二进制、适合大批量与长时间跑 —— 需要先 npm run forma:build
//
// 两条通道都给同一份 Forma-Pipe 源码，输出应当等价；本模块不假设哪条更快，只负责把
// 子进程的坑（编码、退出码、超时、临时文件）收口。
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL, fileURLToPath } from 'node:url';

const PKG_ROOT = fileURLToPath(new URL('../../../../packages/forma/', import.meta.url));

/** CLI 包装脚本（跨平台 pure-WASM 版，不需要 Rust 工具链）。 */
export const CLI_JS = join(PKG_ROOT, 'bin', 'beiming-forma.mjs');

/** native 二进制的常见落点（由 `npm run forma:build` 产出）。 */
const NATIVE_CANDIDATES = [
  join(PKG_ROOT, 'target', 'release', 'beiming-forma'),
  join(PKG_ROOT, 'target', 'release', 'beiming-forma.exe'),
  join(PKG_ROOT, 'target', 'static-release', 'beiming-forma'),
  join(PKG_ROOT, 'target', 'static-release', 'beiming-forma.exe'),
];

/** 找得到 native 二进制就用它，否则退回 node 跑 CLI 脚本（走 WASM）。 */
export function resolveCli() {
  for (const p of NATIVE_CANDIDATES) {
    if (existsSync(p)) return { kind: 'native', cmd: p, args: [] };
  }
  if (existsSync(CLI_JS)) return { kind: 'node', cmd: process.execPath, args: [CLI_JS] };
  throw new Error('找不到 forma 的 CLI：native 二进制与 bin/beiming-forma.mjs 都不在。先跑 npm run forma:build，或确认 packages/forma 完整');
}

/** 格式化导出扩展名对应的 CLI 参数（CLI 靠 --out 的扩展名决定格式）。 */
const EXT = Object.freeze({ glb: 'glb', step: 'step', '3mf': '3mf', stl: 'stl', obj: 'obj' });

/**
 * 跑一次 forma CLI，交出 stdout/stderr/退出码。
 * @param {string[]} args
 * @param {{input?: string, timeoutMs?: number}} [opts]
 * @returns {Promise<{code: number, stdout: string, stderr: string, cli: object}>}
 */
export function run(args, { input, timeoutMs = 120_000 } = {}) {
  const cli = resolveCli();
  return new Promise((resolve, reject) => {
    const child = spawn(cli.cmd, [...cli.args, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Windows 控制台默认不是 UTF-8：显式指定，避免中文诊断信息变问号
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`forma CLI 超过 ${timeoutMs}ms 没有结束（${args.join(' ')}）`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`起不来 forma CLI（${cli.cmd}）：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, cli });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** 把源码写进临时文件：CLI 的 `-` 走 stdin，但长源码用文件更稳（出错时也方便查看）。 */
function withSourceFile(code, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'forma-cli-'));
  const src = join(dir, 'part.forma');
  writeFileSync(src, code, 'utf8');
  return Promise.resolve(fn(src, dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

/**
 * 求值：交出水密与流形的诊断文本（对应 WASM 通道的 evaluate）。
 * @param {string} code Forma-Pipe 源码
 * @param {{json?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, text: string, json?: object}>}
 */
export async function evaluate(code, opts = {}) {
  if (typeof code !== 'string' || !code.trim()) throw new Error('code 必须是非空字符串（Forma-Pipe 源码）');
  const args = ['eval', ...(opts.json ? ['--json'] : []), '-'];
  const r = await run(args, { input: code, timeoutMs: opts.timeoutMs });
  if (r.code !== 0) throw new Error(`forma eval 失败（退出码 ${r.code}）：${(r.stderr || r.stdout).slice(0, 600)}`);
  const out = { ok: true, text: r.stdout.trim() };
  if (opts.json) {
    try { out.json = JSON.parse(r.stdout); } catch { /* 没给合法 JSON 就不带 */ }
  }
  return out;
}

/**
 * 导出：把源码导出成指定格式的字节（对应 WASM 通道的 exportBytes）。
 * @param {string} code Forma-Pipe 源码
 * @param {string} format glb / step / 3mf / stl / obj
 * @param {{scene?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<Uint8Array>}
 */
export async function exportBytes(code, format = 'glb', opts = {}) {
  const ext = EXT[format];
  if (!ext) throw new Error(`不支持的导出格式 ${JSON.stringify(format)}；可用的是 ${Object.keys(EXT).join(' / ')}`);
  if (typeof code !== 'string' || !code.trim()) throw new Error('code 必须是非空字符串（Forma-Pipe 源码）');
  return withSourceFile(code, async (src, dir) => {
    const out = join(dir, `out.${ext}`);
    const lines = ['eval', src, '--out', out];
    if (opts.scene) lines.push('--scene');
    const r = await run(lines, { timeoutMs: opts.timeoutMs });
    if (r.code !== 0) throw new Error(`forma 导出 ${format} 失败（退出码 ${r.code}）：${(r.stderr || r.stdout).slice(0, 600)}`);
    if (!existsSync(out)) throw new Error(`forma 导出 ${format} 报告成功但没有产物：${out}`);
    return new Uint8Array(readFileSync(out));
  });
}

/**
 * 出 PNG 预览与 SVG 蓝图。
 * @param {string} code
 * @param {{size?: number, view?: string, scene?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<{png: Uint8Array, svg: string}>}
 */
export async function renderBoth(code, opts = {}) {
  const size = opts.size ?? 512;
  if (!Number.isInteger(size) || size < 64 || size > 4096) throw new Error(`size 必须是 [64, 4096] 内的整数，给的是 ${size}`);
  return withSourceFile(code, async (src, dir) => {
    const png = join(dir, 'preview.png');
    const svg = join(dir, 'blueprint.svg');
    const renderArgs = ['render', src, '--out', png, '--size', String(size)];
    const drawArgs = ['draw', src, '--out', svg];
    if (opts.view) renderArgs.push('--view', opts.view);
    if (opts.scene) { renderArgs.push('--scene'); drawArgs.push('--scene'); }

    for (const [args, label] of [[renderArgs, 'render'], [drawArgs, 'draw']]) {
      const r = await run(args, { timeoutMs: opts.timeoutMs });
      if (r.code !== 0) throw new Error(`forma ${label} 失败（退出码 ${r.code}）：${(r.stderr || r.stdout).slice(0, 600)}`);
    }
    return { png: new Uint8Array(readFileSync(png)), svg: readFileSync(svg, 'utf8') };
  });
}

/**
 * 取语法规格（对应 WASM 通道的 describe）。
 * @param {{topic?: string, gbnf?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<string>}
 */
export async function describe(opts = {}) {
  const args = ['spec'];
  if (opts.topic) args.push('--topic', opts.topic);
  if (opts.gbnf) args.push('--gbnf');
  const r = await run(args, { timeoutMs: opts.timeoutMs });
  if (r.code !== 0) throw new Error(`forma spec 失败（退出码 ${r.code}）：${(r.stderr || r.stdout).slice(0, 400)}`);
  return r.stdout;
}
