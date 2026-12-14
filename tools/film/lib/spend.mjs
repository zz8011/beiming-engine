// 北冥仓库 · 绘制贴图的花费审批：计划、审批单、花费台账、成败记忆、AI 生成声明检查。
// 纯函数为主；不读时钟（now 由调用方传入），绘制干跑由调用方注入（缺省用 paintDryRun 在进程内调绘制命令）。
// 钱一律换成整数微美元再比较（toMicro），存盘和对外显示用美元小数。
//   toMicro(usd) / fromMicro(micro)               美元 ↔ 整数微美元；usd 不是有限非负数 → RangeError
//   cleanPaintEnv(env)                             去掉 BEIMING_PAINT_* 和 COMFY_URL：计划只认命令行选项
//   paintDryRun(argv, { env })                     进程内跑绘制命令的 --dry-run，返回信封的 data；失败按信封的退出码与错误码抛 FilmError
//   paintArgv(model, opts) / absArgv(argv)         组绘制参数（模型相对仓库根在首位）/ 把其中的路径换成绝对路径
//   modelRef(file)                                 模型必须在仓库里 → { path（相对仓库根）, sha256 }
//   createPlan({ filmDir, film, model, argv, budgetUsd, now, dryRun }) → { plan, file, created, spentUsd, remainingUsd, overBudget }
//   readPlan(filmDir, id)                          读 out/paint-plans/<id>.json；不在 → usage.paint-plan-missing；内容和计划号对不上（被改过）→ contract.paint-plan-invalid
//   listPlans(filmDir)                             全部计划；读不出来的那份交回 { id, invalid: true }，不让一份坏文件挡住查看
//   buildApproval / validateApproval / writeApproval / readApproval   审批单 approvals/spend-<日期>[-n].json（只增不改）
//   spentMicro(filmDir) / reserveLedger / claimLedger / settleLedger / removeLedger / readLedgers   花费台账 approvals/used/<审批单文件名>（随作品提交）
//   callsMade(before, after)                       这次任务向出图后端发了几次请求：绘制会话记录里累计次数的前后差
//   preflightAct({ filmDir, film, plan, approvalName, dryRun }) → { calls, estimateUsd, reservedUsd, approval, ledger }
//     calls 是执行时最多出几张图（不超过计划里的张数，多了 → contract.paint-plan-stale），后台任务拿它当绘制命令的硬上限
//   viewKey / readMemory / writeMemory / updateMemory / memoryWarnings   成败记忆 out/paint-memory.json
//   aigcProblems(filmRaw, aiBackend)               用 AI 出图时作品描述要声明 AI 生成内容
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createExclusive, formatJson, writeJsonAtomic } from '../../../engine/production/io.js';
import { isoLocal } from '../../../engine/production/review.js';
import { isAgentName, isPlaceholderQuote, REVIEWER_KINDS, SOURCE_KINDS } from '../../../engine/production/vocab.js';
import { runCli, sha256 } from '../../../core/foundation/cli.mjs';
import { stableJson } from '../../paint/lib/session.mjs';
import { EXIT, FilmError } from './exit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const PLAN_SCHEMA = 'beiming-paint-plan/v1';
export const MEMORY_SCHEMA = 'beiming-paint-memory/v1';
export const APPROVAL_NAME = /^spend-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/;
const PLAN_ID = /^[0-9a-f]{16}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const posix = p => p.split(path.sep).join('/');

// ───────── 钱

export function toMicro(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) throw new RangeError(`金额要是有限非负数（收到 ${usd}）`);
  return Math.round(usd * 1e6);
}
export const fromMicro = micro => micro / 1e6;

// ───────── 调绘制命令

export function cleanPaintEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith('BEIMING_PAINT_') && k !== 'COMFY_URL') out[k] = v;
  return out;
}

// 传给绘制命令的选项，按固定顺序（只放用户给了的）
export const PAINT_FLAGS = Object.freeze([
  ['--backend', 'backend'], ['--workflow', 'workflow'], ['--local-url', 'localUrl'], ['--timeout-ms', 'timeoutMs'], ['--prompt', 'prompt'],
  ['--negative', 'negative'], ['--seed', 'seed'], ['--views', 'views'], ['--view-size', 'viewSize'], ['--atlas-size', 'atlasSize'], ['--gpu', 'gpu'],
]);

/** 模型路径（相对仓库根）在首位；工作流路径换成相对仓库根，计划不随当前目录变。 */
export function paintArgv(model, opts) {
  const argv = [model];
  for (const [flag, key] of PAINT_FLAGS) {
    const v = opts[key];
    if (v === undefined || v === null) continue;
    argv.push(flag, key === 'workflow' ? posix(path.relative(ROOT, path.resolve(v))) : String(v));
  }
  return argv;
}

/** 计划里存的是相对仓库根的路径：调用前换成绝对路径（干跑在进程内，当前目录不一定是仓库根）。 */
export function absArgv(argv) {
  return argv.map((a, i) => (i === 0 || argv[i - 1] === '--workflow' ? path.resolve(ROOT, a) : a));
}

function sink() {
  const chunks = [];
  return { stream: new Writable({ write(c, e, done) { chunks.push(Buffer.from(c)); done(); } }), text: () => Buffer.concat(chunks).toString('utf8') };
}

export async function paintDryRun(argv, { env = process.env } = {}) {
  const { command } = await import('../../paint/cli.mjs');
  const out = sink(), err = sink();
  await runCli(command, [...argv, '--dry-run', '--json'], { stdout: out.stream, stderr: err.stream, env: cleanPaintEnv(env), signals: false, setExitCode: false });
  let e;
  try { e = JSON.parse(out.text()); } catch {
    throw new FilmError(EXIT.RUN, 'paint-envelope', '绘制命令的输出读不出来', err.text().trim().split('\n').at(-1) || null);
  }
  if (e.ok) return e.data;
  throw new FilmError(e.exitCode, e.error?.code, e.error?.message ?? '绘制命令失败', e.error?.hint ?? null);
}

export function modelRef(file) {
  const abs = path.resolve(file);
  const r = path.relative(ROOT, abs);
  if (!r || r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
    throw new FilmError(EXIT.USAGE, 'paint-model-outside', '模型文件要放在仓库里（建议放进作品目录）', '把 .glb 复制到 films/<名>/ 下再出计划');
  }
  let bytes;
  try { bytes = fs.readFileSync(abs); } catch {
    throw new FilmError(EXIT.USAGE, 'paint-mesh', `模型文件不存在或读不了：${file}`, '给一个 glTF 二进制（.glb）文件');
  }
  return { path: posix(r), sha256: sha256(bytes) };
}

// ───────── AI 生成声明

export function aigcProblems(filmRaw, aiBackend) {
  if (!aiBackend) return [];
  const problems = [];
  if (filmRaw?.aigc?.contains !== true) problems.push('作品描述没声明含 AI 生成内容（film.json 的 aigc.contains 不是 true），不能用 AI 出图');
  else if (Array.isArray(filmRaw.aigc.tools) && !filmRaw.aigc.tools.includes('ComfyUI')) problems.push('film.json 的 aigc.tools 没列出 ComfyUI，成片的 AI 生成标识会漏写生成工具');
  return problems;
}

function assertAigc(filmRaw, aiBackend) {
  const [p] = aigcProblems(filmRaw, aiBackend);
  if (p) throw new FilmError(EXIT.CONTRACT, 'paint-aigc', p, '在 film.json 写 "aigc": { "contains": true, "kinds": ["visual"], "tools": ["ComfyUI"], "note": "<哪些画面是 AI 生成的>" }');
}

// ───────── 计划

const plansDir = filmDir => path.join(filmDir, 'out', 'paint-plans');

export async function createPlan({ filmDir, film, model, argv, budgetUsd = 0, now, dryRun = paintDryRun }) {
  const budgetMicro = toMicro(budgetUsd);
  const first = await dryRun(absArgv(argv));
  const out = `out/paint/${first.session}`;
  const second = await dryRun([...absArgv(argv), '--out', path.join(filmDir, ...out.split('/'))]);
  if (second.session !== first.session) throw new FilmError(EXIT.RUN, 'paint-plan', '两次干跑的绘制会话号不同', null);
  assertAigc(film.raw, second.aigc);
  const warnings = memoryWarnings(readMemory(filmDir), model.sha256);
  const calls = second.done ? 0 : Math.max(0, second.views - second.recorded);
  const estimateMicro = calls * toMicro(second.unitUsd);
  const body = {
    schema: PLAN_SCHEMA, film: film.id, model, argv, session: second.session, out, backend: second.backend, aigc: second.aigc,
    unitUsd: second.unitUsd, views: second.views, timeoutMs: second.timeoutMs, recorded: second.recorded, calls,
    estimateUsd: fromMicro(estimateMicro), budgetUsd: fromMicro(budgetMicro), approvalRequired: estimateMicro > 0, warnings,
  };
  const id = sha256(stableJson(body)).slice(0, 16);
  const dir = plansDir(filmDir), file = path.join(dir, `${id}.json`);
  let plan, created = false;
  if (fs.existsSync(file)) plan = readPlan(filmDir, id);
  else {
    plan = { schema: PLAN_SCHEMA, id, ...body, createdAt: isoLocal(now) };
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(file, plan);
    created = true;
  }
  const spent = spentMicro(filmDir), remaining = budgetMicro - spent;
  return { plan, file: `out/paint-plans/${id}.json`, created, spentUsd: fromMicro(spent), remainingUsd: fromMicro(remaining), overBudget: estimateMicro > remaining };
}

export function readPlan(filmDir, id) {
  const missing = () => new FilmError(EXIT.USAGE, 'paint-plan-missing', `没有这份计划：${id}`, '先 film paint-plan <作品目录> <模型.glb> 出计划，用它报的计划号');
  if (typeof id !== 'string' || !PLAN_ID.test(id)) throw missing();
  let text;
  try { text = fs.readFileSync(path.join(plansDir(filmDir), `${id}.json`), 'utf8'); } catch { throw missing(); }
  let plan;
  try { plan = JSON.parse(text); } catch { plan = null; }
  const invalid = () => new FilmError(EXIT.CONTRACT, 'paint-plan-invalid', `计划 ${id} 读不出来，或者出计划之后被改过`, '删掉这份计划，重新 film paint-plan');
  if (plan?.schema !== PLAN_SCHEMA || plan.id !== id) throw invalid();
  // 计划号是内容的摘要：审批单批的是这份内容，改过就不认
  const body = { ...plan };
  delete body.id;
  delete body.createdAt;
  let digest = null;
  try { digest = sha256(stableJson(body)).slice(0, 16); } catch { /* 下面报 */ }
  if (digest !== id) throw invalid();
  return plan;
}

export function listPlans(filmDir) {
  const dir = plansDir(filmDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^[0-9a-f]{16}\.json$/.test(n)).sort().map(n => {
    const id = n.slice(0, 16);
    try { return readPlan(filmDir, id); } catch (e) {
      if (!(e instanceof FilmError)) throw e;
      return { id, invalid: true };
    }
  });
}

// ───────── 审批单

export function buildApproval({ film, plan, maxSpendUsd, quote, source, approver, recordedBy = { kind: 'ai', name: 'agent' }, now }) {
  return {
    schemaVersion: 1, kind: 'paint-spend', film,
    plan: { id: plan.id, estimateUsd: plan.estimateUsd, session: plan.session, backend: plan.backend }, maxSpendUsd,
    approver: { kind: 'human', name: approver }, quote, source, recordedBy, at: isoLocal(now),
  };
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonNeg = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isoOk = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v));
const filled = v => typeof v === 'string' && v.trim() !== '';

export function validateApproval(rec, { filmId }) {
  if (!isObj(rec)) return ['审批单不是 JSON 对象'];
  const p = [];
  if (rec.schemaVersion !== 1) p.push('schemaVersion 不是 1');
  if (rec.kind !== 'paint-spend') p.push('kind 不是 paint-spend');
  if (rec.film !== filmId) p.push(`film 不是本作品（${filmId}）`);
  if (!isObj(rec.plan) || typeof rec.plan.id !== 'string' || !PLAN_ID.test(rec.plan.id)) p.push('plan.id 不是 16 位小写十六进制');
  const estOk = nonNeg(rec.plan?.estimateUsd), maxOk = nonNeg(rec.maxSpendUsd);
  if (!estOk) p.push('plan.estimateUsd 不是有限非负数');
  if (!maxOk) p.push('maxSpendUsd 不是有限非负数');
  if (estOk && maxOk && toMicro(rec.maxSpendUsd) < toMicro(rec.plan.estimateUsd)) p.push('批准额度低于计划估算');
  if (rec.approver?.kind !== 'human' || !filled(rec.approver?.name) || isAgentName(rec.approver.name)) p.push('花钱只能由人批准，agent 不能自己批');
  if (!filled(rec.quote) || isPlaceholderQuote(rec.quote)) p.push('没有人的原话（或是占位符）');
  if (!isObj(rec.source)) p.push('source 不是对象');
  else {
    if (!SOURCE_KINDS.includes(rec.source.kind)) p.push(`source.kind 只能是 ${SOURCE_KINDS.join(' / ')}`);
    if (!filled(rec.source.ref) || isPlaceholderQuote(rec.source.ref)) p.push('source.ref 为空或是占位符');
    if (!isoOk(rec.source.at)) p.push('source.at 不是带时区的 ISO 8601 时间');
  }
  if (!isoOk(rec.at)) p.push('at 不是带时区的 ISO 8601 时间');
  else if (isObj(rec.source) && isoOk(rec.source.at) && Date.parse(rec.at) + 2000 < Date.parse(rec.source.at)) p.push('记录时间早于说这句话的时间');
  if (!REVIEWER_KINDS.includes(rec.recordedBy?.kind) || !filled(rec.recordedBy?.name)) p.push('recordedBy 的 kind 或 name 不对');
  return p;
}

export function writeApproval(filmDir, rec) {
  const dir = path.join(filmDir, 'approvals');
  fs.mkdirSync(dir, { recursive: true });
  const day = rec.at.slice(0, 10);
  const names = [`spend-${day}.json`];
  for (let n = 2; n <= 99; n++) names.push(`spend-${day}-${n}.json`);
  const text = formatJson(rec);
  const target = createExclusive(dir, names, text);
  return { file: `approvals/${path.basename(target)}`, sha256: sha256(text) };
}

export function readApproval(filmDir, name) {
  const missing = () => new FilmError(EXIT.USAGE, 'paint-approval-missing', `没有这张审批单：${name}`, '给 approvals/ 下由 film paint-approve 生成的文件名，如 spend-2026-12-07.json');
  if (typeof name !== 'string' || !APPROVAL_NAME.test(name)) throw missing();
  let text;
  try { text = fs.readFileSync(path.join(filmDir, 'approvals', name), 'utf8'); } catch { throw missing(); }
  try { return JSON.parse(text); } catch {
    throw new FilmError(EXIT.CONTRACT, 'paint-approval-invalid', `审批单 ${name} 不是 JSON`, '用 film paint-approve 重新生成');
  }
}

// ───────── 花费台账

// 台账和审批单放在一起、随作品提交：out/ 是产物目录，清一次就等于已花清零、审批单能再用
const ledgerDir = filmDir => path.join(filmDir, 'approvals', 'used');

const callCount = run => (Number.isSafeInteger(run?.calls) && run.calls >= 0 ? run.calls : 0);
/** 这次任务向出图后端发了几次请求：会话记录里累计次数的前后差（失败、被取消、图没存下来的也算）。记录被重建过（次数变小）就按新记录的全算。 */
// shortcut: 按请求次数乘单价结算，接入按实际用量计费的后端时改成按后端报的花费
export function callsMade(before, after) {
  const b = callCount(before), a = callCount(after);
  return a >= b ? a - b : a;
}

export function readLedgers(filmDir) {
  const dir = ledgerDir(filmDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => APPROVAL_NAME.test(n)).sort().map(n => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch {
      throw new FilmError(EXIT.CONTRACT, 'paint-ledger', `花费台账 approvals/used/${n} 读不出来`, '核对这笔花费后照原样重写这个文件');
    }
  });
}

export const spentMicro = filmDir => readLedgers(filmDir).reduce((sum, l) => sum + toMicro(l.spentUsd ?? l.reservedUsd), 0);

export function reserveLedger(filmDir, { approval, plan, reservedUsd }) {
  const dir = ledgerDir(filmDir);
  fs.mkdirSync(dir, { recursive: true });
  const rec = { approval, plan, jobId: null, reservedUsd, spentUsd: null, status: 'reserved' };
  try { createExclusive(dir, [approval], formatJson(rec)); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw new FilmError(EXIT.CONTRACT, 'paint-approval-used', `审批单 ${approval} 已经用过了`, '每张审批单只用一次；要再花钱，先请人再批一张');
  }
  return rec;
}

/** 后台任务开工时认领台账：只认还没人领过的预留。别的状态（用过、领过、文件不在）一律拒绝，同一笔批准不会被第二个任务再花一遍。 */
export function claimLedger(filmDir, approval, jobId) {
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(path.join(ledgerDir(filmDir), approval), 'utf8')); } catch { /* 下面报 */ }
  if (rec?.status !== 'reserved' || rec.jobId !== null) {
    throw new FilmError(EXIT.CONTRACT, 'paint-approval-used', `审批单 ${approval} 的花费预留不在，或者已经被别的任务用过`, '每张审批单只用一次；要再花钱，先请人再批一张');
  }
  return settleLedger(filmDir, approval, { jobId });
}

export function settleLedger(filmDir, approval, changes) {
  const file = path.join(ledgerDir(filmDir), approval);
  const rec = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...changes };
  writeJsonAtomic(file, rec);
  return rec;
}

export const removeLedger = (filmDir, approval) => fs.rmSync(path.join(ledgerDir(filmDir), approval), { force: true });

// ───────── 执行前核对（paint-act 第 2、3 步）

export async function preflightAct({ filmDir, film, plan, approvalName = null, dryRun = paintDryRun }) {
  const now = await dryRun([...absArgv(plan.argv), '--out', path.join(filmDir, ...plan.out.split('/'))]);
  if (now.session !== plan.session || now.unitUsd !== plan.unitUsd || now.views !== plan.views) {
    throw new FilmError(EXIT.CONTRACT, 'paint-plan-stale', '模型或参数在出计划之后变了', '重新 film paint-plan');
  }
  const calls = now.done ? 0 : Math.max(0, now.views - now.recorded);
  // 要出的图比计划多（已画的视角图被删了、会话目录被清了）：人批的是那份计划的张数，多出来的要重新算账
  if (calls > plan.calls) {
    throw new FilmError(EXIT.CONTRACT, 'paint-plan-stale', `现在要出 ${calls} 张图，比计划的 ${plan.calls} 张多（已画的视角图不在了）`, '重新 film paint-plan');
  }
  const estimate = calls * toMicro(now.unitUsd);
  assertAigc(film.raw, now.aigc);
  const out = { calls, estimateUsd: fromMicro(estimate), reservedUsd: 0, approval: approvalName, ledger: null };
  if (estimate > 0 && approvalName === null) {
    throw new FilmError(EXIT.CONTRACT, 'paint-approval-required', `这份计划估算 ${fromMicro(estimate)} 美元，要先由人批准`,
      `film paint-approve <作品目录> ${plan.id} --max-spend-usd <美元> --quote "<人的原话>" --source "<出处>" [--source-kind <种类>] [--said-at <ISO 时间>] [--approver <名字>]`);
  }
  if (approvalName === null) return out;
  const rec = readApproval(filmDir, approvalName);
  const [problem] = validateApproval(rec, { filmId: film.id });
  if (problem) throw new FilmError(EXIT.CONTRACT, 'paint-approval-invalid', problem, '审批单只记人的原话和出处，用 film paint-approve 生成');
  if (rec.plan.id !== plan.id) throw new FilmError(EXIT.CONTRACT, 'paint-approval-mismatch', `审批单批的是计划 ${rec.plan.id}，不是 ${plan.id}`, '给批这份计划的审批单');
  if (estimate > toMicro(rec.maxSpendUsd)) throw new FilmError(EXIT.CONTRACT, 'paint-over-approval', `估算 ${fromMicro(estimate)} 美元超过批准额度 ${rec.maxSpendUsd}`, '请人按新估算再批一张');
  const remaining = toMicro(plan.budgetUsd) - spentMicro(filmDir);
  if (estimate > remaining) throw new FilmError(EXIT.CONTRACT, 'paint-over-budget', `估算 ${fromMicro(estimate)} 美元超过剩余预算 ${fromMicro(remaining)}`, '加大 --budget-usd 重新出计划，或减少视角');
  if (estimate > 0) {
    reserveLedger(filmDir, { approval: approvalName, plan: plan.id, reservedUsd: fromMicro(estimate) });
    Object.assign(out, { reservedUsd: fromMicro(estimate), ledger: approvalName });
  }
  return out;
}

// ───────── 成败记忆

const memoryFile = filmDir => path.join(filmDir, 'out', 'paint-memory.json');
const k3 = v => Array.from(v, x => ((Math.round(x * 1000) + 0) / 1000).toFixed(3)).join(',');
export const viewKey = view => `${k3(view.position)}|${k3(view.dir)}`;

export function readMemory(filmDir) {
  let text;
  try { text = fs.readFileSync(memoryFile(filmDir), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { schema: MEMORY_SCHEMA, meshes: {} };
    text = null;
  }
  let mem = null;
  try { mem = JSON.parse(text); } catch { /* 下面报 */ }
  if (mem?.schema !== MEMORY_SCHEMA || !isObj(mem.meshes)) {
    throw new FilmError(EXIT.CONTRACT, 'paint-memory', '成败记忆读不出来', '删掉 out/paint-memory.json 重来');
  }
  return mem;
}

export function writeMemory(filmDir, mem) {
  fs.mkdirSync(path.dirname(memoryFile(filmDir)), { recursive: true });
  writeJsonAtomic(memoryFile(filmDir), mem);
}

export function updateMemory(mem, { meshSha, session, planViews, before, after, failedView = null, error = null }) {
  const old = mem.meshes[meshSha]?.views ?? {};
  const views = { ...old };
  const touch = (id, change) => {
    const key = viewKey(planViews[id]);
    const v = { ok: 0, failed: 0, lastError: null, lastSession: null, ...views[key] };
    change(v);
    v.lastSession = session;
    views[key] = v;
  };
  const had = new Set(Array.from(before, String));
  for (const id of Array.from(after, String).sort((a, b) => Number(a) - Number(b))) {
    if (!had.has(id)) touch(id, v => { v.ok++; v.lastError = null; });
  }
  if (failedView !== null) touch(failedView, v => { v.failed++; v.lastError = error; });
  return { ...mem, meshes: { ...mem.meshes, [meshSha]: { ...mem.meshes[meshSha], views } } };
}

export function memoryWarnings(mem, meshSha) {
  const views = mem.meshes[meshSha]?.views ?? {};
  return Object.keys(views).sort().filter(k => views[k].lastError !== null).map(k => ({
    code: 'paint.view-failed-before',
    message: `视角 ${k} 上次出图失败（${views[k].lastError}），累计失败 ${views[k].failed} 次、成功 ${views[k].ok} 次`,
    hint: '出图服务慢就加大 --timeout-ms；反复失败先单独看这个视角',
  }));
}
