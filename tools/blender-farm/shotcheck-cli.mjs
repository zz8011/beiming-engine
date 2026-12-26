#!/usr/bin/env node
// 北冥 QA · shotcheck 命令行（纯 Node，无 FFmpeg / GPU 依赖）：must-see --id-pass <png> --target <id>[,<id>] [--min-coverage N] [--dark-whitelist] [--dark-frames 0,1] [--frame N]
//   block-diff --ref <png> --cand <png> [--prev/--mid/--next <png>] [--largest-block N …] · flicker --prev --mid --next <png>
// 退出码：0 通过 · 2 用法 / 输入错 · 4 门禁不通过（must_see_ok < 0.1%、块差五维超阈、闪烁超阈、PNG 含被拒收的 APNG/EXIF 块）。SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { readFileSync } from 'node:fs';
import { isMain } from '../../core/foundation/cli.mjs';
import { blockDiff16, flicker16, mustSeeOk, MUST_SEE_MIN_COVERAGE, THRESHOLD_KEYS } from './shotcheck.mjs';
export const EXIT = Object.freeze({ OK: 0, BAD_INPUT: 2, GATE: 4 });
const NUM_OPTS = new Set([...THRESHOLD_KEYS, 'min-coverage', 'block-size', 'far-delta', 'frame']);
const VALUE_OPTS = new Set([...NUM_OPTS, 'id-pass', 'target', 'ref', 'cand', 'prev', 'mid', 'next', 'dark-frames']);
const usage = message => Object.assign(new Error(message), { exitCode: EXIT.BAD_INPUT });
export function parseArgv(argv) {
  const [command, ...rest] = argv, opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('='), key = eq > 0 ? a.slice(2, eq) : a.slice(2), inline = eq > 0 ? a.slice(eq + 1) : null;
    if (key === 'json') { opts.json = inline === null ? true : inline !== 'false'; continue; }
    if (!VALUE_OPTS.has(key) && key !== 'dark-whitelist') throw usage(`未知选项 --${key}`);
    let val = inline;
    if (val === null && key !== 'dark-whitelist') { if (i + 1 >= rest.length) throw usage(`--${key} 缺值`); val = rest[++i]; }
    if (key === 'dark-whitelist') opts[key] = inline === null ? true : inline !== 'false';
    else if (NUM_OPTS.has(key)) { const n = Number(val); if (!Number.isFinite(n)) throw usage(`--${key} 要是有限数，收到 ${val}`); opts[key] = n; }
    else opts[key] = val;
  }
  return { command, opts };
}
const readPng = (file, label) => {
  if (!file) throw usage(`缺少 --${label} <png>`);
  try { return readFileSync(file); } catch (e) { throw usage(`读不了 ${file}：${e.code ?? e.message}`); }
};
export function runShotcheck(argv) {
  const { command, opts } = parseArgv(argv);
  if (!command || command === '--help' || command === 'help') return { ok: true, exitCode: EXIT.OK, usage: 'shotcheck must-see|block-diff|flicker …（见 tools/blender-farm/shotcheck-cli.mjs 头注释）' };
  const thresholds = Object.fromEntries(THRESHOLD_KEYS.filter(k => opts[k] !== undefined).map(k => [k, opts[k]]));
  try {
    let r;
    if (command === 'must-see') {
      const targets = String(opts.target ?? '').split(',').map(s => s.trim()).filter(Boolean).map(Number);
      const darkFrames = opts['dark-frames'] !== undefined ? String(opts['dark-frames']).split(',').map(Number) : null;
      const darkWhitelist = opts['dark-whitelist'] ? { frames: darkFrames, reason: '暗场白名单（--dark-whitelist）' } : null;
      r = mustSeeOk({ idPass: readPng(opts['id-pass'], 'id-pass'), targets, minCoverage: opts['min-coverage'] ?? MUST_SEE_MIN_COVERAGE, darkWhitelist, frame: opts.frame ?? null });
    } else if (command === 'flicker') {
      r = flicker16(readPng(opts.prev, 'prev'), readPng(opts.mid, 'mid'), readPng(opts.next, 'next'), { thresholds });
    } else if (command === 'block-diff') {
      // --flicker 在两个子命令里都是阈值；实测闪烁值来自 --prev/--mid/--next 三帧
      const flicker = opts.prev && opts.mid && opts.next ? flicker16(readPng(opts.prev, 'prev'), readPng(opts.mid, 'mid'), readPng(opts.next, 'next'), { thresholds }).flicker : undefined;
      r = blockDiff16(readPng(opts.ref, 'ref'), readPng(opts.cand, 'cand'), { thresholds, ...(flicker === undefined ? {} : { flicker }), ...(opts['block-size'] !== undefined ? { blockSize: opts['block-size'] } : {}), ...(opts['far-delta'] !== undefined ? { farDelta: opts['far-delta'] } : {}) });
    } else throw usage(`不认识的子命令 ${command}（可用：must-see / block-diff / flicker）`);
    return { ...r, exitCode: r.ok ? EXIT.OK : EXIT.GATE };
  } catch (err) {
    if (err && typeof err.exitCode === 'number') throw err;
    // APNG/EXIF 拒收（png.forbidden-chunk）与画幅不符 / 空样都是门禁拒绝（退出 4）；其余输入错退出 2
    const gate = err?.code === 'png.forbidden-chunk' || ['shotcheck.size-mismatch', 'shotcheck.must-see-empty'].includes(err?.code);
    return { ok: false, code: err?.code ?? 'shotcheck.error', error: err?.message ?? String(err), exitCode: gate ? EXIT.GATE : EXIT.BAD_INPUT };
  }
}
export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let result;
  try { result = runShotcheck(argv); } catch (err) { result = { ok: false, exitCode: typeof err?.exitCode === 'number' ? err.exitCode : EXIT.BAD_INPUT, code: 'shotcheck.usage', error: err?.message ?? String(err) }; }
  if (argv.includes('--json')) io.stdout.write(`${JSON.stringify(result)}\n`);
  else if (result.ok) io.stdout.write(`shotcheck ${result.code ?? 'ok'}：${result.reason ?? result.usage ?? ''}\n`);
  else io.stderr.write(`shotcheck FAIL（${result.code ?? 'error'}）：${result.error ?? result.reason ?? ''}\n`);
  return result.exitCode;
}
if (isMain(import.meta.url)) process.exitCode = main();
