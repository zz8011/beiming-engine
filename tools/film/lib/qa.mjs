// 北冥仓库 · 出片编排 · 机器 QA 门对接（tools/qa/cli.mjs，报告格式见附录 C8）。
//   runQa({ master, film, filmFile, profile, runDir, exec, pageDir, size, events, timeoutSec })
//     → { status: passed|failed|not-run, report, reportPath, technical, exitCode, failed[], warned[], look[], message }
//       look 是机器拿不准、要人看的画面文字（哪条字、哪一帧）：调用方要打印出来，只写进报告的话，不打开报告的人会带着错字交片
// 调用：node tools/qa/cli.mjs report <运行目录>/master.mp4 --film <作品描述> --out <运行目录>/qa
//         [--page <页面目录> --size <宽x高>] [--events <运行目录>/events.json] [--profile <档位>] --json
//   作品描述与 QA 的口径（docs/quality/QA-GATE.md §4.1）：QA 要求作品描述的画幅、帧率与档位一致，解码帧数等于作品描述的 frameCount，
//   文字组按作品描述的画幅开页面。所以本次规格与 film.json 不同时（--profile 换了画幅或帧率），--film 给运行目录里换算好的
//   film.effective.json（tools/film/lib/effective.mjs），一致时给作品目录的 film.json；页面型作品另把视口 --size 明确交给 QA。
//   --events：film.json 没写 events、页面导出了 window.EV 时（C 路线），把运行目录里的 events.json 交给声画同步组——
//   QA 原本到作品目录找它，但编排器把这份导出写进了运行目录（附录 C4：产物只写进运行目录）。
//   report 跑全部检查组（交付规格、画面异常、文字、底板、声画同步，运行目录里有几何记录时再加道具几何两组，最后是已知问题台账），写 qa/report.json、report.md、contact.jpg；
//   B 路线没有页面，文字与底板组由 QA 自己跳过并写明原因。
//   stdout 是 C2 信封：result 是 C8 报告本身，result.technicalAcceptance 是 QA 给的技术验收结论。
//   退出码：0 → passed；4 → failed（硬门不过，整个出片失败）；2 → 参数不匹配（编排器与 QA 版本不一致，按 not-run 并告警），
//          但错误码是 usage.bad-geometry 时是运行目录里的几何记录本身有错，按 failed（旧的技术验收要随之失效）；
//          3 → 缺环境（退出码 3）；124 → 超时；其余 → 运行失败。
// run.json 的 technicalAcceptance.evidence 写相对运行目录的 qa/report.json（作品描述包的运行记录校验器按运行目录解析）；
// 仓库相对路径另记在 technicalAcceptance.report。
// 没有换 QA 实现的开关（环境变量、选项都没有）：那就是绕过硬门的后门。端到端测试的替身由测试进程从外面接上
// （node --import tests/film/fixtures/qa-stub-hook.mjs，见该文件）。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, FilmError } from './exit.mjs';
import { ROOT, rel } from './repo.mjs';

export function qaCli() {
  const f = path.join(ROOT, 'tools/qa/cli.mjs');
  return fs.existsSync(f) ? f : null;
}

export function parseOut(stdout) {
  const s = String(stdout || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* 可能前面混了日志 */ }
  const i = s.lastIndexOf('\n{');
  if (i >= 0) { try { return JSON.parse(s.slice(i + 1)); } catch { /* 放弃 */ } }
  return null;
}

const isReport = j => j && Array.isArray(j.checks) && typeof j.ok === 'boolean';
const lastLine = s => String(s || '').trim().split('\n').filter(Boolean).slice(-1)[0] || '';

export function qaArgs({ master, film, filmFile = null, profile, runDir, pageDir = null, size = null, events = null, offscreen = false, texts = null }) {
  const args = ['report', master, '--film', filmFile || path.join(film.dir, 'film.json'), '--out', path.join(runDir, 'qa')];
  if (pageDir) {
    args.push('--page', pageDir);
    if (size) args.push('--size', `${size[0]}x${size[1]}`);
  } else if (texts) {
    args.push('--texts', texts);
    if (size) args.push('--size', `${size[0]}x${size[1]}`);
  }
  if (offscreen) args.push('--offscreen');
  if (events) args.push('--events', events);
  if (profile && !profile.custom) args.push('--profile', profile.id);
  args.push('--json');
  return args;
}

export async function runQa({ master, film, filmFile = null, profile, runDir, exec, timeoutSec = 900, pageDir = null, size = null, events = null, offscreen = false, texts = null }) {
  timeoutSec = Math.max(timeoutSec, 120);
  const cli = qaCli();
  if (!cli) return { status: 'not-run', reason: 'qa-missing', message: '机器 QA 门 tools/qa/cli.mjs 不存在，本次没有做技术验收' };
  const args = [cli, ...qaArgs({ master, film, filmFile, profile, runDir, pageDir, size, events, offscreen, texts })];
  let res;
  try {
    // 文字与底板检查要逐帧跑页面，长片可能几分钟不出声：看门狗放宽到 15 分钟，总超时由调用方按帧数给
    res = await exec(process.execPath, args, { cwd: ROOT, label: 'QA（tools/qa/cli.mjs report）', timeoutSec, stallSec: 900, logFile: path.join(runDir, 'logs', 'qa.log'), quiet: true, okCodes: [0, 2, 3, 4] });
  } catch (e) {
    if (e instanceof FilmError && e.exitCode === EXIT.TIMEOUT) throw e;
    throw new FilmError(EXIT.RUN, 'qa-crashed', `机器 QA 门运行失败：${e.message}`, `完整输出见 ${rel(path.join(runDir, 'logs', 'qa.log'))}；修好后 beiming film qa ${film.relDir} 补跑`);
  }
  const out = parseOut(res.stdout);
  const err = out?.error ? `${out.error.message}${out.error.hint ? `（${out.error.hint}）` : ''}` : lastLine(res.stderr);
  if (res.code === 2 && out?.error?.code === 'usage.bad-geometry') return { status: 'failed', reason: 'qa-geometry-invalid', message: `QA 不通过：${err}`, failed: [], exitCode: 2 };
  if (res.code === 2) return { status: 'not-run', reason: 'qa-usage-mismatch', message: `QA 不接受编排器给的参数（退出码 2）：${err}`, exitCode: 2 };
  if (res.code === 3) {
    throw new FilmError(EXIT.ENV, 'qa-env', `机器 QA 门缺环境（退出码 3）：${err}`, `按提示补齐后补跑：beiming film qa ${film.relDir}；体检：beiming doctor`);
  }
  const report = isReport(out?.result) ? out.result : isReport(out) ? out : null;
  const qaDir = path.join(runDir, 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  const reportPath = path.join(qaDir, 'report.json');
  if (!report) {
    fs.writeFileSync(path.join(qaDir, 'qa-stdout.txt'), res.stdout);
    return { status: res.code === 0 ? 'not-run' : 'failed', reason: 'qa-report-missing', message: `QA 退出码 ${res.code}，但没有给出 C8 格式的报告（原始输出存在 ${rel(path.join(qaDir, 'qa-stdout.txt'))}）`, exitCode: res.code };
  }
  // QA 自己写了 qa/report.json（--out）；测试替身只在 stdout 给报告时由这里补写
  if (!fs.existsSync(reportPath)) fs.writeFileSync(reportPath, JSON.stringify(report, null, 1) + '\n');
  const failed = report.checks.filter(c => c.status === 'fail');
  const bad = c => (c.findings ?? []).filter(f => f.status === 'fail');
  // 检查自己的 message 把提醒和不通过混在一起、只取前三条，真正拦下片子的可能挤在后面：这里只说不通过的
  const why = c => { const all = bad(c).map(f => f.message).filter(Boolean); return all.slice(0, 2).join('；') + (all.length > 2 ? `；另有 ${all.length - 2} 条` : '') || c.message; };
  const fixes = failed.map(c => ({ id: c.id, hint: bad(c).find(f => f.hint)?.hint ?? c.hint })).filter(x => x.hint);
  const ok = res.code === 0 && report.ok && !failed.length;
  const ta = report.technicalAcceptance && typeof report.technicalAcceptance === 'object' ? report.technicalAcceptance : null;
  const technical = {
    status: ok ? 'passed' : 'failed',
    evidence: ['qa/report.json'],
    report: rel(reportPath),
    by: 'node tools/qa/cli.mjs report（机器 QA 门）',
    film: rel(filmFile || path.join(film.dir, 'film.json')),
    qa: ta ? { status: ta.status ?? null, evidence: ta.evidence ?? [] } : null,
    summary: report.summary ? { pass: report.summary.pass ?? null, warn: report.summary.warn ?? null, fail: report.summary.fail ?? null, waived: report.summary.waived ?? null, hardFailures: report.summary.hardFailures ?? failed.map(c => c.id) } : null,
    skipped: Array.isArray(report.skipped) ? report.skipped : [],
    failed: failed.map(c => ({ id: c.id, value: c.value ?? null, expected: c.expected ?? null })),
  };
  return {
    status: ok ? 'passed' : 'failed', report, reportPath, exitCode: res.code, technical,
    outputs: Array.isArray(out?.outputs) ? out.outputs : [],
    failed: technical.failed,
    fix: fixes.length ? `${fixes[0].hint}${failed.length > 1 ? `（${fixes[0].id}）` : ''}` : null,
    warned: report.checks.filter(c => c.status === 'warn').map(c => c.id),
    look: (report.checks.find(c => c.id === 'texts.glyphs')?.findings ?? []).filter(f => f.status === 'warn').map(f => f.message),
    message: ok ? `QA 通过：${report.checks.length} 项（注意 ${report.checks.filter(c => c.status === 'warn').length} 项）` : `QA 硬门不通过：${failed.map(c => why(c) ? `${why(c)}（${c.id}）` : c.id).join('；') || `退出码 ${res.code}`}`,
  };
}
