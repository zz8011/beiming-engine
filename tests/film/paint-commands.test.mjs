// 绘制贴图花费审批的四个子命令（进程内跑 tools/film/cli.mjs 的 main，读 --json 信封），含后台任务端到端。
// 只用程序化后端（单价 0），不起浏览器：端到端前先在计划的会话目录里把绘制做完，后台任务里的绘制命令直接交回已有产物。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { main } from '../../tools/film/cli.mjs';
import { listJobs, waitJob } from '../../tools/film/lib/jobs.mjs';
import { checkPaintOutputs, paintTask } from '../../tools/film/lib/paint-task.mjs';
import { createPlan, readMemory, reserveLedger } from '../../tools/film/lib/spend.mjs';
import { sha256 } from '../../core/foundation/cli.mjs';
import { runPaint } from '../../tools/paint/cli.mjs';
import { createProvider } from '../../tools/paint/lib/provider.mjs';
import { openSession } from '../../tools/paint/lib/session.mjs';
import { cubeGlb, cubeMesh } from '../paint/fixtures/cube.mjs';
import { cpuScreens } from '../paint/fixtures/screens.mjs';
import { cleanupTestRoot, makeWork, ROOT } from './helpers.mjs';

export const BEIMING_TEST_SERIAL = '起后台任务和子进程，要等它结束';

const glb = cubeGlb();
const PAINT = ['--backend', 'procedural', '--views', '8', '--view-size', '64', '--atlas-size', '64', '--seed', '1'];
const WORKFLOW = { 1: { class_type: 'LoadImage', inputs: { image: '{{image}}' } }, 2: { class_type: 'Text', inputs: { text: '{{prompt}}' } } };
const works = [];
after(() => { for (const w of works) w.cleanup(); cleanupTestRoot(); });

function sink() {
  let text = '';
  return { stream: new Writable({ write(chunk, enc, done) { text += chunk; done(); } }), get text() { return text; } };
}

function env() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('BEIMING_PAINT_') && k !== 'COMFY_URL') out[k] = v;
  return out;
}

async function film(argv) {
  const out = sink(), err = sink();
  const code = await main([...argv, '--json'], { stdout: out.stream, stderr: err.stream, env: env(), setExitCode: false });
  return { code, env: JSON.parse(out.text), stderr: err.text };
}

function newWork() {
  const w = makeWork('c');
  works.push(w);
  fs.mkdirSync(path.join(w.dir, 'models'));
  const model = path.join(w.dir, 'models', 'cube.glb');
  fs.writeFileSync(model, glb);
  return { ...w, model };
}

const repoCheck = () => spawnSync(process.execPath, [path.join(ROOT, 'tools/repo-check.mjs'), '--only', 'film.review-records,film.spend-approvals', '--json'],
  { cwd: ROOT, encoding: 'utf8', timeout: 120000 });

const w = newWork();
let planId, jobId;

test('01 paint-plan：程序化后端估算 0、不用审批，计划落在 out/paint-plans/，不建 approvals/ 和 review/', async () => {
  const r = await film(['paint-plan', w.dir, w.model, ...PAINT]);
  assert.equal(r.code, 0, r.stderr);
  const { plan, file } = r.env.data;
  assert.equal(plan.estimateUsd, 0);
  assert.equal(plan.approvalRequired, false);
  assert.equal(plan.unitUsd, 0);
  assert.equal(plan.model.sha256, sha256(glb));
  assert.equal(file, `out/paint-plans/${plan.id}.json`);
  assert.ok(fs.existsSync(path.join(w.dir, file)));
  assert.equal(fs.existsSync(path.join(w.dir, 'approvals')), false);
  assert.equal(fs.existsSync(path.join(w.dir, 'review')), false);
  planId = plan.id;
});

test('02 paint-plan：模型在仓库外、绘制命令的用法错都退出 2', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-cmd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, 'cube.glb');
  fs.writeFileSync(outside, glb);
  const r = await film(['paint-plan', w.dir, outside, ...PAINT]);
  assert.equal(r.code, 2);
  assert.equal(r.env.error.code, 'usage.paint-model-outside');
  assert.equal((await film(['paint-plan', w.dir, w.model, '--backend', 'procedural', '--seed', '-1'])).code, 2);
});

test('03 paint-plan：用 AI 出图而作品没声明 AI 生成内容 → 退出 4', async () => {
  const v = newWork();
  const flow = path.join(v.dir, 'flow.json');
  fs.writeFileSync(flow, JSON.stringify(WORKFLOW));
  const raw = JSON.parse(fs.readFileSync(path.join(v.dir, 'film.json'), 'utf8'));
  fs.writeFileSync(path.join(v.dir, 'film.json'), JSON.stringify({ ...raw, aigc: { ...raw.aigc, contains: false } }, null, 2));
  const r = await film(['paint-plan', v.dir, v.model, '--backend', 'comfyui', '--workflow', flow]);
  assert.equal(r.code, 4, r.stderr);
  assert.equal(r.env.error.code, 'contract.paint-aigc');
});

test('03b 建模技能里写的 paint-plan 命令，照抄（占位换成实物）能出计划', async () => {
  // 技能文档漏写必填项被审查退回过两次（审批单、工作流文件）：这里把文档里那一行原样拿来跑
  const doc = fs.readFileSync(path.join(ROOT, 'skills', 'beiming-model', 'references', 'to-film.md'), 'utf8');
  const line = doc.split('\n').find(l => l.startsWith('beiming film paint-plan '));
  assert.ok(line, '技能文档里找不到 beiming film paint-plan 的示例');
  const v = newWork();
  const flow = path.join(v.dir, 'flow.json');
  fs.writeFileSync(flow, JSON.stringify(WORKFLOW));
  const raw = JSON.parse(fs.readFileSync(path.join(v.dir, 'film.json'), 'utf8'));
  fs.writeFileSync(path.join(v.dir, 'film.json'), JSON.stringify({ ...raw, aigc: { contains: true, kinds: ['visual'], tools: ['ComfyUI'] } }, null, 2));
  const fill = t => (t === 'films/<名字>' ? v.dir : t === 'films/<名字>/prop.glb' ? v.model : t === '<工作流.json>' ? flow : t === '<美元>' ? '1' : t);
  const argv = line.split('#')[0].trim().split(/\s+/).slice(2).map(fill);
  assert.ok(!argv.some(t => /[<>]/.test(t)), `还有没换掉的占位：${argv.join(' ')}`);
  const r = await film(argv);
  assert.equal(r.code, 0, `${argv.join(' ')}\n${JSON.stringify(r.env.error)}`);
  assert.equal(typeof r.env.data.plan.estimateUsd, 'number');
});

test('04 paint-approve：缺原话 2、agent 自批 4、合格写审批单，规范检查跟着判', async () => {
  const base = ['paint-approve', w.dir, planId, '--max-spend-usd', '0'];
  assert.equal((await film([...base, '--source', '会话第 3 条'])).code, 2);
  const bad = await film([...base, '--quote', '可以画', '--source', '会话第 3 条', '--approver', 'Claude']);
  assert.equal(bad.code, 4);
  assert.equal(bad.env.error.code, 'contract.paint-approval-invalid');
  const ok = await film([...base, '--quote', '可以画', '--source', '会话第 3 条']);
  assert.equal(ok.code, 0, ok.stderr);
  const file = path.join(w.dir, ok.env.data.file);
  assert.match(ok.env.data.file, /^approvals\/spend-\d{4}-\d{2}-\d{2}\.json$/);
  assert.ok(fs.existsSync(file));
  assert.equal(fs.existsSync(path.join(w.dir, 'review')), false);
  const pass = repoCheck();
  assert.equal(pass.status, 0, pass.stdout.slice(0, 2000));
  const text = fs.readFileSync(file, 'utf8');
  try {
    const rec = JSON.parse(text);
    fs.writeFileSync(file, JSON.stringify({ ...rec, approver: { ...rec.approver, name: 'agent' } }));
    const fail = repoCheck();
    assert.equal(fail.status, 4);
    assert.ok(JSON.parse(fail.stdout).data.findings.some(f => f.rule === 'film.spend-approvals' && f.level === 'error'));
  } finally {
    fs.writeFileSync(file, text);
  }
});

test('05 端到端：会话已做完时 paint-act 在后台跑完、记下成败记忆、不建 review/', async () => {
  const plan = JSON.parse(fs.readFileSync(path.join(w.dir, 'out', 'paint-plans', `${planId}.json`), 'utf8'));
  const inputs = { mesh: sha256(glb), backend: 'procedural', workflow: null, prompt: '', negative: '', seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const session = openSession(path.join(w.dir, ...plan.out.split('/')), { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  try {
    const mesh = cubeMesh();
    await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: createProvider({ backend: 'procedural' }), session });
  } finally {
    session.release();
  }
  assert.equal(session.data.id, plan.session, '测试拼的会话输入要和命令行算的一致');
  const r = await film(['paint-act', w.dir, planId]);
  assert.equal(r.code, 0, r.stderr);
  jobId = r.env.data.jobId;
  assert.ok(jobId);
  assert.equal(r.env.data.calls, 0);
  // 出图上限和台账名由 paint-act 明确交给后台任务
  const started = JSON.parse(fs.readFileSync(path.join(w.dir, 'out', 'jobs', jobId, 'job.json'), 'utf8'));
  assert.deepEqual(started.args, { plan: planId, approval: null, calls: 0, ledger: null });
  const job = await waitJob(w.dir, jobId, { timeoutMs: 120000 });
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  assert.equal(job.result.painted, 0);
  assert.equal(job.result.outputs.length, 3);
  assert.equal(job.result.aigc, false);
  const mem = JSON.parse(fs.readFileSync(path.join(w.dir, 'out', 'paint-memory.json'), 'utf8'));
  assert.equal(mem.schema, 'beiming-paint-memory/v1');
  assert.equal(fs.existsSync(path.join(w.dir, 'review')), false);
});

test('06 paint-status：列出计划、任务和会话', async () => {
  const r = await film(['paint-status', w.dir]);
  assert.equal(r.code, 0, r.stderr);
  const { plans, jobs, sessions, memory } = r.env.data;
  assert.ok(plans.some(p => p.id === planId && p.approvals.length === 1));
  assert.deepEqual(jobs.map(j => [j.jobId, j.status]), [[jobId, 'done']]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].partial, false);
  assert.equal(memory.meshes, 1);
});

test('06b 画完之后视角图被删：新计划算出要补画的张数；拿「已做完」时出的旧计划去执行 → 退出 4，不起新任务', async () => {
  const done = (await film(['paint-plan', w.dir, w.model, ...PAINT])).env.data.plan;
  assert.deepEqual([done.calls, done.recorded > 0], [0, true]);
  fs.rmSync(path.join(w.dir, ...done.out.split('/'), 'views', '0.png'));
  const again = (await film(['paint-plan', w.dir, w.model, ...PAINT])).env.data.plan;
  assert.equal(again.recorded, done.recorded - 1);
  assert.equal(again.calls, again.views - again.recorded);
  const r = await film(['paint-act', w.dir, done.id]);
  assert.equal(r.code, 4, r.stderr);
  assert.equal(r.env.error.code, 'contract.paint-plan-stale');
  assert.equal(listJobs(w.dir).length, 1);
});

// 同一个立方体、JSON 块里多一项 asset.extras：仍是合法的 glTF 二进制，只是字节变了（末尾追加字节会让文件长度和头里写的对不上，成了坏模型）
function touchedGlb() {
  const jsonLen = glb.readUInt32LE(12);
  const doc = JSON.parse(glb.subarray(20, 20 + jsonLen).toString('utf8'));
  doc.asset.extras = { edited: 1 };
  let json = Buffer.from(JSON.stringify(doc));
  json = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)]);
  const bin = glb.subarray(20 + jsonLen);
  const head = Buffer.alloc(20);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + json.length + bin.length, 8);
  head.writeUInt32LE(json.length, 12);
  head.write('JSON', 16, 'latin1');
  return Buffer.concat([head, json, bin]);
}

test('07 出计划之后改了模型：paint-act 退出 4，不起新任务', async () => {
  fs.writeFileSync(w.model, touchedGlb());
  const r = await film(['paint-act', w.dir, planId]);
  assert.equal(r.code, 4, r.stderr);
  assert.equal(r.env.error.code, 'contract.paint-plan-stale');
  assert.equal(listJobs(w.dir).length, 1);
});

// 绘制命令的替身：把会话记录里的出图次数加上 add，按 code 退出；收到的参数另存一份供核对
let fakes = 0;
function fakeCli(dir, { add, code, corrupt = false }) {
  const file = path.join(dir, `fake-paint-${++fakes}.mjs`);
  fs.writeFileSync(file, `import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(file + '.argv')}, JSON.stringify(argv));
const record = argv[argv.indexOf('--out') + 1] + '/paint-run.json';
const run = JSON.parse(fs.readFileSync(record, 'utf8'));
run.calls = (run.calls ?? 0) + ${add};
fs.writeFileSync(record, ${corrupt} ? '{' : JSON.stringify(run));
process.stdout.write(JSON.stringify({ ok: false, exitCode: ${code}, error: { code: 'failure.fake', message: '替身失败', hint: null } }));
process.exit(${code});
`);
  return file;
}

test('09 后台任务的结算：按实际发出的出图请求数记；被取消不记成视角失败；要花钱必须认领到没用过的花费预留', async () => {
  const v = newWork();
  const real = (await film(['paint-plan', v.dir, v.model, ...PAINT])).env.data.plan;
  // 画到第 3 张时出图报错：留下一个带视角计划、只画了一部分的会话
  const inputs = { mesh: sha256(glb), backend: 'procedural', workflow: null, prompt: '', negative: '', seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const out = path.join(v.dir, ...real.out.split('/'));
  const session = openSession(out, { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  const base = createProvider({ backend: 'procedural' });
  let calls = 0;
  const flaky = { ...base, paint(input, signal) { if (++calls > 2) throw new Error('出图坏了'); return base.paint(input, signal); } };
  try {
    const mesh = cubeMesh();
    await assert.rejects(runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: flaky, session }));
  } finally {
    session.release();
  }
  const record = path.join(out, 'paint-run.json');
  const run = JSON.parse(fs.readFileSync(record, 'utf8'));
  const recorded = Object.keys(run.views).length;
  assert.ok(run.plan && recorded < run.plan.views.length, '要留下没画完的视角');
  assert.deepEqual([recorded, run.calls], [2, 3], '失败的那次出图也记进累计次数');
  // 仓库里的后端单价都是 0：带价的计划用干跑替身造（会话、参数都照真计划）
  const raw = JSON.parse(fs.readFileSync(path.join(v.dir, 'film.json'), 'utf8'));
  const dryRun = async () => ({ session: real.session, backend: 'procedural', aigc: false, unitUsd: 0.04, views: real.views, timeoutMs: real.timeoutMs, recorded, done: false });
  const { plan } = await createPlan({ filmDir: v.dir, film: { id: raw.id, raw }, model: real.model, argv: real.argv, budgetUsd: 1, now: new Date(), dryRun });
  assert.equal(plan.out, real.out);
  assert.equal(plan.calls, 6);
  const ledgerOf = name => JSON.parse(fs.readFileSync(path.join(v.dir, 'approvals', 'used', name), 'utf8'));
  const ctx = (n, args, signal = new AbortController().signal) => ({
    filmDir: v.dir, jobDir: path.join(v.dir, 'out', 'jobs', `job-t${n}`), signal, emit() {},
    args: { plan: plan.id, approval: args.ledger, calls: 4, ...args },
  });
  const reserve = name => { reserveLedger(v.dir, { approval: name, plan: plan.id, reservedUsd: 0.16 }); return name; };

  // 一、启动前就被取消：一次请求都没发，记 0；成败记忆里不把视角记成失败
  const a = reserve('spend-2026-12-07.json');
  await assert.rejects(paintTask(ctx(1, { ledger: a }, AbortSignal.abort())));
  assert.deepEqual(ledgerOf(a), { approval: a, plan: plan.id, jobId: 'job-t1', reservedUsd: 0.16, spentUsd: 0, status: 'cancelled' });
  const views = Object.values(readMemory(v.dir).meshes[sha256(glb)]?.views ?? {});
  assert.ok(views.every(x => x.failed === 0 && x.lastError === null), JSON.stringify(views));

  // 二、同一笔预留已经被领过：第二个任务拒绝，台账不动
  await assert.rejects(paintTask(ctx(2, { ledger: a })), e => e.code === 'contract.paint-approval-used');
  assert.equal(ledgerOf(a).jobId, 'job-t1');

  // 三、绘制命令发了 3 次请求后失败：记 3 次的钱；出图上限照核对时的张数传给绘制命令
  const b = reserve('spend-2026-12-07-2.json');
  const cli = fakeCli(v.dir, { add: 3, code: 1 });
  await assert.rejects(paintTask(ctx(3, { ledger: b }), { cli }), e => e.code === 'failure.fake');
  assert.deepEqual(ledgerOf(b), { approval: b, plan: plan.id, jobId: 'job-t3', reservedUsd: 0.16, spentUsd: 0.12, status: 'failed' });
  const argv = JSON.parse(fs.readFileSync(cli + '.argv', 'utf8'));
  assert.deepEqual(argv.slice(argv.indexOf('--max-calls'), argv.indexOf('--max-calls') + 2), ['--max-calls', '4']);
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).calls, 6);

  // 四、要花钱却没有花费预留、出图张数超过计划：都不开工
  await assert.rejects(paintTask(ctx(4, { ledger: null }), { cli }), e => e.code === 'contract.paint-approval-required');
  await assert.rejects(paintTask(ctx(5, { ledger: reserve('spend-2026-12-07-3.json'), calls: 7 }), { cli }), e => e.code === 'usage.paint-task-args');
  assert.equal(ledgerOf('spend-2026-12-07-3.json').status, 'reserved');
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).calls, 6);

  // 五、结算不封顶：发出的请求比上限多（绘制命令没守住上限）也照实记
  const d = reserve('spend-2026-12-07-5.json');
  await assert.rejects(paintTask(ctx(7, { ledger: d }), { cli: fakeCli(v.dir, { add: 6, code: 1 }) }), e => e.code === 'failure.fake');
  assert.deepEqual([ledgerOf(d).spentUsd, ledgerOf(d).status], [0.24, 'failed']);

  // 六、不花钱的执行（一张都不用出）不带台账名：同名审批单以前结算过的台账一字不动
  const settled = fs.readFileSync(path.join(v.dir, 'approvals', 'used', b), 'utf8');
  await assert.rejects(paintTask(ctx(8, { approval: b, ledger: null, calls: 0 }), { cli: fakeCli(v.dir, { add: 0, code: 1 }) }), e => e.code === 'failure.fake');
  assert.equal(fs.readFileSync(path.join(v.dir, 'approvals', 'used', b), 'utf8'), settled);

  // 七、任务结束后会话记录读不出来：不知道发了几次请求，按上限记
  const c = reserve('spend-2026-12-07-4.json');
  await assert.rejects(paintTask(ctx(9, { ledger: c }), { cli: fakeCli(v.dir, { add: 1, code: 1, corrupt: true }) }));
  assert.deepEqual([ledgerOf(c).spentUsd, ledgerOf(c).status], [0.16, 'failed']);
});

test('09b 成功后的强检：溯源记录缺失、和绘制命令报的不一致、内容不合格、含 AI 生成内容而作品没声明，都不放行', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-outputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inputs = { mesh: sha256(glb), backend: 'comfyui', workflow: sha256(JSON.stringify(WORKFLOW)), prompt: '', negative: '', seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const out = path.join(dir, 'ai');
  const session = openSession(out, { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  try {
    const mesh = cubeMesh();
    // 出图用程序化的替身，只把后端名换成本机出图服务：要的是一份写着含 AI 生成内容的真溯源记录
    const provider = { ...createProvider({ backend: 'procedural' }), backend: 'comfyui', aigc: true };
    await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider, session, workflow: WORKFLOW });
  } finally {
    session.release();
  }
  const file = path.join(out, 'provenance.json'), good = fs.readFileSync(file);
  const envelope = { outputs: [{ kind: 'texture', sha256: 'x' }, { kind: 'provenance', sha256: sha256(good) }] };
  const declared = () => ({ aigc: { contains: true, kinds: ['visual'], tools: ['ComfyUI'] } });
  const check = (extra = {}) => checkPaintOutputs({ out, envelope, loadRaw: declared, ...extra });
  check();
  assert.throws(() => check({ loadRaw: () => ({}) }), e => e.code === 'contract.paint-aigc' && e.exitCode === 4);
  const provenance = text => e => e.code === 'contract.paint-provenance' && e.message.includes(text);
  assert.throws(() => check({ envelope: { outputs: [] } }), provenance('不一致'));
  fs.writeFileSync(file, Buffer.concat([good, Buffer.from(' ')]));
  assert.throws(() => check(), provenance('不一致'));
  const bad = Buffer.from(JSON.stringify({ ...JSON.parse(good), schema: 'x' }));
  fs.writeFileSync(file, bad);
  assert.throws(() => check({ envelope: { outputs: [{ kind: 'provenance', sha256: sha256(bad) }] } }), provenance('不合格'));
  fs.writeFileSync(file, '{');
  assert.throws(() => check({ envelope: { outputs: [{ kind: 'provenance', sha256: sha256('{') }] } }), provenance('不是 JSON'));
  fs.rmSync(file);
  assert.throws(() => check(), provenance('没有溯源记录'));
});

test('10 paint-plan：上次失败的视角在给人看的结果里也有提醒', async () => {
  const v = newWork();
  const key = '1.000,0.000,0.000|-1.000,0.000,0.000';
  fs.mkdirSync(path.join(v.dir, 'out'), { recursive: true });
  fs.writeFileSync(path.join(v.dir, 'out', 'paint-memory.json'), JSON.stringify({ schema: 'beiming-paint-memory/v1',
    meshes: { [sha256(glb)]: { views: { [key]: { ok: 0, failed: 1, lastError: 'failure.paint-http', lastSession: 's' } } } } }));
  const out = sink(), err = sink();
  const code = await main(['paint-plan', v.dir, v.model, ...PAINT], { stdout: out.stream, stderr: err.stream, env: env(), setExitCode: false });
  assert.equal(code, 0, err.text);
  assert.match(out.text, new RegExp(`提醒：视角 ${key.replace(/[.|]/g, '\\$&')} 上次出图失败（failure\\.paint-http）`));
  const r = await film(['paint-plan', v.dir, v.model, ...PAINT]);
  assert.deepEqual(r.env.warnings.map(w => w.code), ['paint.view-failed-before']);
});
