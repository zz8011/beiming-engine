#!/usr/bin/env node
// LookDev 频谱闭环 CLI：--audit 审计许可记录（四栏 Fail-Closed），--evaluate 评估合焦 Crop 频谱并输出 mustPass / referenceOnly 分栏报告。
//   node tools/lookdev-spectral/cli.mjs --audit records.json [--root <目录>] [--json]
//   node tools/lookdev-spectral/cli.mjs --evaluate input.json [--root <目录>] [--out report.json] [--json]
// 所有输入输出路径必须解析到 --root（默认当前目录）之内：拒绝 .. 段、符号链接逃逸；退出码 4 = 闸门不通过（附录 C1）。
// evaluate 输入：{ renderImage | render, referenceImage | reference, focusCrop, camera, endToEndSec, licenseRecords, referenceOnly? }，
//   *Image 是相对 input.json 所在目录的 PNG 路径，render / reference 是内联 { width, height, luma }。
import fs from 'node:fs';
import path from 'node:path';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { decodePng } from '../../core/foundation/png.mjs';
import { auditRecords } from './license-audit.mjs';
import { evaluateLookdev } from './spectral.mjs';
import { fail } from './contract.mjs';

const MAX_BYTES = 256 * 1024 * 1024;
const inside = (root, p) => { const rel = path.relative(root, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

/** 把用户给的路径（相对 base，默认 root）解析到 root 之内；existing=false 时校验父目录（用于写输出）。 */
export function confine(root, p, { existing = true, base } = {}) {
  if (typeof p !== 'string' || !p || p.includes('\0')) throw fail('path-escape', '路径必须是非空字符串');
  if (p.split(/[\\/]+/).includes('..')) throw fail('path-escape', `路径含 ".." 段：${p}`);
  const realRoot = fs.realpathSync(root);
  const abs = path.resolve(base ?? realRoot, p);
  let real;
  try { real = existing ? fs.realpathSync(abs) : path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch (e) { throw fail('path-missing', `路径不存在：${path.basename(p)}`); }
  if (!inside(realRoot, real)) throw fail('path-escape', `路径解析后越出 --root：${path.basename(p)}`);
  if (!existing) {
    let st = null;
    try { st = fs.lstatSync(real); } catch { /* 目标尚不存在：正常新建 */ }
    // 悬空符号链接 existsSync 为 false，必须用 lstat 才看得见，否则写入会穿过链接落到 root 之外
    if (st?.isSymbolicLink()) throw fail('path-escape', '输出目标是符号链接，拒绝写入');
  }
  return real;
}

function readJson(root, p) {
  const file = confine(root, p);
  if (fs.statSync(file).size > MAX_BYTES) throw fail('input-too-large', '输入文件过大');
  try { return { file, json: JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { throw fail('bad-json', `JSON 解析失败：${path.basename(p)}`); }
}

function loadImage(root, baseDir, inline, rel, label) {
  if (inline) return inline;
  const file = confine(root, rel, { base: baseDir });
  if (fs.statSync(file).size > MAX_BYTES) throw fail('input-too-large', `${label} 文件过大`);
  let png;
  try { png = decodePng(fs.readFileSync(file)); } catch { throw fail('bad-image', `${label} 不是可解码的 PNG`); }
  const luma = new Float64Array(png.width * png.height);
  for (let i = 0; i < luma.length; i++) luma[i] = (0.2126 * png.data[i * 4] + 0.7152 * png.data[i * 4 + 1] + 0.0722 * png.data[i * 4 + 2]) / 255;
  return { width: png.width, height: png.height, luma };
}

export const cmd = defineCommand({
  name: 'lookdev-spectral',
  summary: '四栏许可 Fail-Closed 审计 + 合焦前景 Crop 高频频谱 LookDev 评估',
  usage: ['node tools/lookdev-spectral/cli.mjs (--audit <records.json> | --evaluate <input.json>) [--root <目录>] [--out <report.json>] [--json]'],
  options: {
    audit: { type: 'string', arg: '<records.json>', describe: '许可记录 JSON（数组或 { records }）' },
    evaluate: { type: 'string', arg: '<input.json>', describe: '评估输入 JSON（字段见文件头注释）' },
    root: { type: 'string', arg: '<目录>', describe: '所有路径的根（默认当前目录）' },
    out: { type: 'string', arg: '<report.json>', describe: '把评估报告写到这里（必须在 --root 内）' },
  },
  exitCodes: { 0: '通过', 2: '用法错误', 4: '闸门不通过（许可、必过栏、非法 Crop、路径逃逸）' },
  run(ctx) {
    const { audit, evaluate, out } = ctx.opts;
    if (!!audit === !!evaluate) throw new CliError('usage.mode', '--audit 与 --evaluate 必须二选一', { hint: '见 --help' });
    let root;
    try { root = fs.realpathSync(path.resolve(ctx.opts.root ?? '.')); } catch { throw fail('path-missing', '--root 不存在或无法访问'); }
    if (!fs.statSync(root).isDirectory()) throw fail('path-missing', '--root 必须是目录');
    if (audit) {
      const { json } = readJson(root, audit);
      const res = auditRecords(Array.isArray(json) ? json : json?.records);
      ctx.out(`许可审计：${res.passed ? '通过' : '失败'}，样本 ${res.audited} 条，拒收 ${res.failures.length} 条`);
      if (!res.passed) throw fail('license-audit', '四栏许可审计未通过', res);
      return { data: res };
    }
    const { file, json } = readJson(root, evaluate);
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw fail('bad-json', '评估输入必须是 JSON 对象');
    const base = path.dirname(file);
    const input = { ...json, render: loadImage(root, base, json.render, json.renderImage, 'renderImage'), reference: loadImage(root, base, json.reference, json.referenceImage, 'referenceImage') };
    const report = evaluateLookdev(input);
    if (out) {
      const target = confine(root, out, { existing: false });
      try { fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`); } catch { throw fail('path-missing', `无法写出报告：${path.basename(out)}`); }
    }
    ctx.out(`LookDev 评估：allPassed=${report.mustPass.allPassed}，samples=${report.diagnostics.samples}，hfEnergyDevPct=${report.mustPass.hfEnergyDevPct}`);
    if (!report.mustPass.allPassed) throw fail('must-pass', '必过栏未全部通过', report);
    return { data: report };
  },
});

if (isMain(import.meta.url)) process.exitCode = await runCli(cmd).catch(e => { process.stderr.write(`${e.message}\n`); return e.exitCode ?? 1; });
