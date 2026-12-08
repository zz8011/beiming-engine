#!/usr/bin/env node
// CI 的 blender 任务装好了锁定的 Blender，beiming/sources/blender/ 的测试就不该再因为找不到 Blender 跳过。
//   node tests/ci/blender-skips.mjs <TAP 报告>
// 读回 node --test 的 TAP 报告逐条看跳过：没写原因的跳过（{ skip: !BLENDER } 这类）一律不过；写了原因的只放行 ALLOWED 里列的，
// 其余原因（「本机没有 Blender」、版本不对、没有 Python 等）一律不过。报告读不到、没有用例也不过。退出码：0 通过，1 不过。
// 用 Node 读回而不用 grep：报告读不了时 grep 退出 2，放进 if 会当成没有跳过而放行。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 在托管 Linux 上、装好 Blender 之后仍会跳过、且与 Blender 无关的原因（按这组测试里写的原因文字逐条登记）
export const ALLOWED = [
  { re: /^没有编好的核心渲染程序：/, why: '要先用 cargo 编出核心渲染程序（core-parity、export-graph）' },
  { re: /^core-render 无法初始化 GPU：/, why: '核心渲染程序在没有显卡的运行器上起不来（world-env）' },
  { re: /^找不到 cargo（/, why: '编核心渲染程序要 Rust（world-env 经 buildRenderer）' },
  { re: /^没有上游的缓存（/, why: '编核心渲染程序要先取上游源码缓存（world-env 经 buildRenderer）' },
  { re: /^BEIMING_L17_TRUTH_DIR is not configured$/, why: '第 17 级标准答案目录只在标准答案机上有（e5）' },
  { re: /^仅在 Windows 验证原生空目录覆盖行为$/, why: '只在 Windows 上测（export-probes-kit）' },
  { re: /^缺少本机场景脚本$/, why: 'S19 真实场景的脚本不在仓库里（s19）' },
];

// node --test 的 TAP：用例名里的 # 会转义成 \#，第一个没转义的「# SKIP」才是跳过指令，后面是原因（可以没有）
const SKIP = /^\s*ok \d+ - .*?(?<!\\)# SKIP(?:[ \t]+(.*?))?\s*$/;

export function checkBlenderTap(text) {
  const total = Number(/^# tests (\d+)$/m.exec(text)?.[1] ?? 0);
  const skips = [], bad = [];
  for (const line of text.split(/\r?\n/)) {
    const m = SKIP.exec(line);
    if (!m) continue;
    const reason = m[1] ?? '';
    skips.push({ line: line.trim(), reason });
    if (!reason || /没有 Blender/.test(reason) || !ALLOWED.some(a => a.re.test(reason))) bad.push({ line: line.trim(), reason });
  }
  const problems = [];
  if (total === 0) problems.push('报告里没有用例（# tests 0 或没有汇总行）');
  for (const b of bad) problems.push(b.reason ? `跳过原因不在名单里：${b.line}` : `跳过没写原因：${b.line}`);
  return { ok: problems.length === 0, total, skips, bad, problems };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2];
  let text;
  try {
    if (!file) throw new Error('缺 TAP 报告路径');
    text = readFileSync(file, 'utf8');
  } catch (e) {
    process.stdout.write(`::error::读不到 TAP 报告：${e.message}\n`);
    process.exit(1);
  }
  const r = checkBlenderTap(text);
  process.stdout.write(`共 ${r.total} 个用例，跳过 ${r.skips.length} 个，其中不放行 ${r.bad.length} 个\n`);
  for (const p of r.problems) process.stdout.write(`::error::${p}\n`);
  process.exit(r.ok ? 0 : 1);
}
