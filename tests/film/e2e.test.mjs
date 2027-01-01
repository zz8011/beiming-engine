// 出片端到端测试：三条路线的模版各建一部临时作品，按 G1 自检的命令跑通 build，再验复用、帧段缓存、中断清理。
// 会真的启动浏览器、渲染、编码（A / C 各约 10–20 秒，B 另需原生运行时），所以默认跳过：
//   FILM_E2E=1 node --test tests/film/e2e.test.mjs
// 需要：ffmpeg / ffprobe、装了 requirements.txt 的 Python（PYTHON=…）、Playwright 的 headless shell；B 另需 R3D_BIN；
// A 模版要先生成本片字体子集（helpers.mjs 的 makeWork 代跑 tools/fonts/subset.mjs），另需 Python fontTools 与字体缓存（node tools/fonts/fetch.mjs，或 BEIMING_FONT_CACHE）。
// 机器 QA 门：默认用测试替身 tests/film/fixtures/qa-stub.mjs（只验编排器的接线：模版画面能不能过真 QA 是各路线模版的事），
// 由预加载钩子 fixtures/qa-stub-hook.mjs 接上（编排器里没有换 QA 实现的开关）；
// FILM_E2E_REAL_QA=1 时用仓库里的 tools/qa/cli.mjs（模版过不了硬门时 build 退出码 4，测试会如实失败），并加跑「竖屏档位交给真 QA 的口径」：
//   它只要求交付规格四项与文字视口按档位判，不要求模版过全部硬门；单跑它：FILM_E2E=1 FILM_E2E_REAL_QA=1 node --test --test-name-pattern 口径 tests/film/e2e.test.mjs
// 临时作品放在 FILM_TEST_ROOT（默认系统临时目录），films/ 里只留链接（B 例外，见 helpers.mjs），测完删除；FILM_TEST_KEEP=1 保留产物。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, CLI, QA_NODE_ARGS, TEST_ROOT, runCli, makeWork, gitStatus, cleanupTestRoot } from './helpers.mjs';
import { validateRenderResult } from '../../engine/production/project.js';

const ON = process.env.FILM_E2E === '1';
const skip = ON ? false : '设 FILM_E2E=1 才跑（要渲染）';
const works = [];
const statusBefore = ON ? new Set(gitStatus() || []) : null;
after(() => { for (const w of works) w.cleanup(); cleanupTestRoot(); });

// 每个命令用一个专门的空 TMPDIR：跑完应仍是空的（编排器把子进程的临时文件都放进运行目录并删掉）
function sysTmp() {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_ROOT, 'tmp-'));
}
// 默认用 QA 替身（预加载钩子，编排器里没有换 QA 的开关）；FILM_E2E_REAL_QA=1 时用真 QA
const STUB_QA = !process.env.FILM_E2E_REAL_QA;
const env = tmp => ({ TMPDIR: tmp, TMP: tmp, TEMP: tmp });
const opts = tmp => ({ env: env(tmp), stubQa: STUB_QA });
const findSegs = dir => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter(n => String(n).split(/[\\/]/).some(p => p.startsWith('.segs-'))) : []);
const readRun = runJson => JSON.parse(fs.readFileSync(path.join(ROOT, runJson), 'utf8'));

function buildAndCheck(route) {
  const w = makeWork(route);
  works.push(w);
  const tmp = sysTmp();
  const r = runCli(['build', w.rel, '--profile', 'web-1080p24', '--waive', 'look,animatic', '--reason', 'G1 自检，非用户审批', '--json'], opts(tmp));
  assert.equal(r.code, 0, `build 退出码 ${r.code}：${r.stderr.slice(-2000)}`);
  assert.ok(r.json, 'stdout 只有一个 JSON 对象（附录 C2 信封）');
  assert.equal(r.json.schemaVersion, 1);
  assert.equal(r.json.data.status, 'passed');
  const runDir = path.join(ROOT, r.json.data.runDir);
  for (const f of ['master.mp4', 'web.mp4', 'player.html', 'contact.jpg', 'poster.jpg', 'run.json', 'qa/report.json', 'checks/output.json']) {
    assert.ok(fs.existsSync(path.join(runDir, f)), `缺 ${f}`);
  }
  // 信封的 outputs：仓库相对路径、带 sha256，含成片、run.json 与 QA 报告（远程出片据此取回并核对）
  const kinds = new Set(r.json.outputs.map(o => o.kind));
  for (const k of ['master', 'web', 'player', 'contact', 'qa-report', 'run-json']) assert.ok(kinds.has(k), `信封 outputs 缺 ${k}`);
  for (const o of r.json.outputs) {
    assert.ok(!path.isAbsolute(o.path) && !o.path.includes('\\'), `路径要仓库相对、正斜杠：${o.path}`);
    assert.match(o.sha256 || '', /^[0-9a-f]{64}$/, `${o.path} 缺 sha256`);
  }
  assert.equal(r.json.runJson, `${w.rel}/out/${r.json.data.runId}/run.json`);
  const run = readRun(r.json.runJson);
  assert.equal(!!JSON.parse(fs.readFileSync(path.join(runDir, 'qa/report.json'), 'utf8')).stubArgs, STUB_QA, STUB_QA ? '替身钩子没接上：跑的是真 QA' : '要用真 QA');
  assert.equal(run.kind, 'preview', '工作版出片记为 preview（作品描述包的运行类别）');
  assert.ok(!fs.existsSync(path.join(w.dir, 'review', 'runs')), '工作版不留终渲摘要');
  assert.ok(!kinds.has('final-summary'));
  // 显卡秒：页面型路线（A、C）的信封 data.cost 带这一轮逐帧渲染实际花的显卡秒；原生路线还没量，不带
  const frameCount = JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8')).output.frameCount;
  if (route === 'b') assert.equal(r.json.data.cost, undefined);
  else {
    assert.equal(r.json.data.cost.renderedFrames, frameCount);
    assert.ok(r.json.data.cost.gpuSeconds > 0, JSON.stringify(r.json.data.cost));
  }
  assert.equal(run.job, 'build');
  assert.equal(run.technicalAcceptance.status, 'passed');
  assert.deepEqual(run.technicalAcceptance.evidence, ['qa/report.json'], '技术验收证据相对运行目录');
  assert.ok(run.preflight?.ok, '渲染前跑过环境预检');
  // 片长取作品自己的 film.json（模版片长归各路线包，会变：A、B 3 秒，C 8 秒）
  const spec = JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8')).output;
  assert.equal(run.output.frames, run.expected.frames, '帧数等于 film.json');
  assert.equal(run.output.frames, spec.frameCount, 'web-1080p24 与模版同帧率：帧数就是 film.json 的 frameCount');
  assert.deepEqual([run.output.width, run.output.height, run.output.fps], [1920, 1080, 24]);
  assert.deepEqual(run.output.color, { range: 'tv', space: 'bt709', transfer: 'bt709', primaries: 'bt709' });
  assert.equal(run.frameHashes.length, spec.frameCount);
  assert.equal(run.softwareFallback, false);
  assert.ok(run.rerun.startsWith('node tools/film/cli.mjs build '));
  const v = validateRenderResult(run, { strict: true, runDir, expectedFrameCount: run.expected.frames });
  assert.ok(v.ok, `run.json 过不了 validateRenderResult：${JSON.stringify(v.diagnostics)}`);
  assert.equal(fs.readFileSync(path.join(w.dir, 'out', 'latest'), 'utf8').trim(), r.json.data.runId);
  // film.json 声明含 AI 生成内容时，成片与网页版的 comment 写了隐式标识（D11），run.json 记下写入的字符串
  const raw = JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8'));
  if (raw.aigc?.contains) {
    assert.match(run.aigc?.comment || '', /^AIGC\{.*"ProduceID":"[^"]+@[^"]+".*\} 含 AI 生成画面/);
    for (const f of ['master.mp4', 'web.mp4']) {
      const c = spawnSync(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'default=nw=1:nk=1', path.join(runDir, f)], { encoding: 'utf8' }).stdout.trim();
      assert.equal(c, run.aigc.comment, `${f} 的 comment`);
    }
  } else assert.ok(!run.aigc?.comment, '没有声明含 AI 生成内容时不写标识');
  assert.deepEqual(findSegs(path.join(w.dir, 'out')), []);
  assert.deepEqual(fs.readdirSync(tmp), [], 'TMPDIR 不该留下文件');
  assert.deepEqual(run.repoTouched, []);
  for (const left of ['events.json', 'timeline.json', 'out/mix.wav', 'out/stems', 'out/native.mp4', 'out/render.json']) {
    assert.ok(!fs.existsSync(path.join(w.dir, left)), `作品目录残留旧位置的 ${left}`);
  }
  return { w, r, run, tmp };
}

test('A 路线：模版作品按 G1 命令出片，--from mux 只重跑封装及之后，帧段第二次 0 帧重渲', { skip, timeout: 900000 }, () => {
  const { w } = buildAndCheck('a');
  const tmp = sysTmp();
  const again = runCli(['build', w.rel, '--profile', 'web-1080p24', '--from', 'mux', '--json'], opts(tmp));
  assert.equal(again.code, 0, again.stderr.slice(-1500));
  const st = Object.fromEntries(again.json.data.steps.map(s => [s.id, s.status]));
  assert.equal(st.video, 'cached');
  assert.deepEqual(again.json.data.cost, { gpuSeconds: 0, renderedFrames: 0 }, '逐帧渲染整步复用：这一轮没花显卡秒');
  assert.equal(st.mix, 'cached');
  assert.equal(st.mux, 'done');
  const one = runCli(['render', w.rel, '--profile', 'web-1080p24', '--frames', '0:4', '--json'], opts(tmp));
  assert.equal(one.code, 0, one.stderr.slice(-1500));
  assert.equal(one.json.data.rendered, 4);
  const two = runCli(['render', w.rel, '--profile', 'web-1080p24', '--frames', '0:4', '--json'], opts(tmp));
  assert.equal(two.code, 0);
  assert.equal(two.json.data.rendered, 0, '第二次应全部复用');
  assert.equal(two.json.data.reused, 4);
  const fr = readRun(two.json.runJson);
  assert.equal(fr.kind, 'still');
  assert.ok(['rendered', 'passed'].includes(fr.status), `帧段运行的状态 ${fr.status}`);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('C 路线：模版作品出片（含声画拍点核对），竖屏 30 fps 档位的工作版能出；用户豁免后终渲，用户认可后 accepted', { skip, timeout: 900000 }, () => {
  const { w, run } = buildAndCheck('c');
  assert.ok(run.steps.some(s => s.id === 'cuecheck' && s.status === 'done'), 'C 模版写了 cuecheck，应当跑');
  const tmp = sysTmp();
  const v = runCli(['build', w.rel, '--profile', 'vertical-1080x1920-30', '--waive', 'look,animatic', '--reason', 'G1 自检', '--json'], opts(tmp));
  assert.equal(v.code, 0, v.stderr.slice(-1500));
  const vr = readRun(v.json.runJson);
  const vFrames = Math.round(run.expected.frames * 30 / 24);
  assert.deepEqual([vr.output.width, vr.output.height, vr.output.fps, vr.output.frames], [1080, 1920, 30, vFrames]);
  // 档位与 film.json 不同：QA 拿到的是运行目录里换算好的生效描述（帧数、帧率、画幅与档位一致），视口是竖屏；film.json 没改
  const vDir = path.join(ROOT, vr.runDir);
  assert.equal(vr.filmEffective?.path, `${vr.runDir}/film.effective.json`);
  assert.equal(v.json.data.filmEffective, vr.filmEffective.path);
  const eff = JSON.parse(fs.readFileSync(path.join(vDir, 'film.effective.json'), 'utf8'));
  assert.deepEqual(eff.output, { profile: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30, frameCount: vFrames });
  assert.equal(eff.id, w.name);
  assert.equal(eff.shots.at(-1).out, vFrames);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8')).output.width, 1920, 'film.json 不改');
  const vq = JSON.parse(fs.readFileSync(path.join(vDir, 'qa', 'report.json'), 'utf8'));
  if (STUB_QA) {
    assert.equal(vq.stubArgs.film, path.join(vDir, 'film.effective.json'));
    assert.equal(vq.stubArgs.size, '1080x1920');
    assert.equal(vq.stubArgs.profile, 'vertical-1080x1920-30');
    assert.equal(vq.stubArgs.events, path.join(vDir, 'events.json'), 'film.json 没写 events：页面导出的事件表交给声画同步');
  }
  assert.equal(vr.technicalAcceptance.film, `${vr.runDir}/film.effective.json`);
  // 内部豁免不放行终渲；带用户原话的豁免放行；终渲的 run.json 记 kind = final 与放行依据
  assert.equal(runCli(['build', w.rel, '--final', '--delivery-mode', 'review', '--json'], opts(tmp)).code, 4);
  const uw = runCli(['review', 'waive', 'look,animatic', w.rel, '--reason', '用户说直接出', '--quote', '不用给我看预演了，直接出成片', '--source', '端到端测试会话 第 1 条', '--json'], opts(tmp));
  assert.equal(uw.code, 0, uw.stderr);
  const fin = runCli(['build', w.rel, '--final', '--delivery-mode', 'review', '--json'], opts(tmp));
  assert.equal(fin.code, 0, fin.stderr.slice(-1500));
  const fr = readRun(fin.json.runJson);
  assert.equal(fr.kind, 'final');
  assert.equal(fr.final, true);
  assert.deepEqual(fr.gates.basis.map(g => g.state), ['waived', 'waived']);
  assert.equal(fr.gates.previousFinal, undefined, '第一次终渲：没有上一版');
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'review', 'runs')), [`${fr.runId}.json`], '终渲摘要随作品提交；之前两次工作版不留');
  const st = Object.fromEntries(fin.json.data.steps.map(s => [s.id, s.status]));
  assert.equal(st.video, 'cached', '画面输入没变：终渲复用工作版的逐帧视频');
  // 用户认可成片 → accepted（「已交付」的唯一来源）
  const styleRef = path.join(w.dir, 'film.json');
  const ok = runCli(['review', 'approve', 'final', w.rel, '--quote', '可以，就这版', '--source', '端到端测试会话 第 2 条', '--reviewer', '测试用户', '--events', '片名出现', '--style-ref', styleRef, '--json'], opts(tmp));
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.data.accepted, true, JSON.stringify(ok.json.warnings));
  const acc = readRun(fin.json.runJson);
  assert.equal(acc.status, 'accepted');
  assert.equal(acc.creativeAcceptance.reviews.at(-1).reviewerKind, 'human');
  const status = runCli(['status', w.rel, '--json'], opts(tmp));
  assert.equal(status.json.data.lastFinal.delivered, true);
  // --size 改画幅：工作版、不是交付件——不跑交付 QA，规格核对通过即退出码 0。放在最后：步骤缓存每步只留 2 份，
  // 夹在工作版与终渲之间会把工作版的逐帧视频挤出缓存，终渲就复用不到了
  const sz = runCli(['build', w.rel, '--size', '960x540', '--json'], opts(tmp));
  assert.equal(sz.code, 0, sz.stderr.slice(-1500));
  assert.equal(sz.json.data.deliverable, false);
  assert.ok(sz.json.warnings.some(x => x.code === 'size-not-deliverable'));
  const sr = readRun(sz.json.runJson);
  assert.ok(['rendered', 'blocked'].includes(sr.status), `--size 工作版的状态 ${sr.status}`);
  assert.equal(sr.technicalAcceptance.status, 'not-run');
  assert.equal(sr.specCheck?.status, 'passed');
  assert.deepEqual([sr.output.width, sr.output.height], [960, 540]);
  assert.equal(sr.steps.find(s => s.id === 'qa')?.status, 'skipped');
  assert.ok(!fs.existsSync(path.join(ROOT, sr.runDir, 'qa', 'report.json')));
  assert.equal(runCli(['qa', w.rel, '--run', sr.runId, '--json'], opts(tmp)).code, 2, 'film qa 不审 --size 的工作版');
});

test('竖屏档位交给真 QA 的口径（FILM_E2E_REAL_QA=1）：C 模版按竖屏 30 fps 出片，交付规格四项与文字视口都按档位判', { skip: skip || (!process.env.FILM_E2E_REAL_QA && '设 FILM_E2E_REAL_QA=1 才跑（真 QA，约 1–2 分钟）'), timeout: 900000 }, () => {
  // 模版画面能不能过全部硬门是路线模版的事（P12 / P15）；这里只要求编排器交给 QA 的口径对：
  // 作品描述是换算好的生效描述 → delivery.frame-count / frame-rate / duration / size 通过，文字组的视口是 1080×1920
  const w = makeWork('c');
  works.push(w);
  const tmp = sysTmp();
  const r = runCli(['build', w.rel, '--profile', 'vertical-1080x1920-30', '--waive', 'look,animatic', '--reason', 'G1 自检', '--json'], opts(tmp));
  assert.ok([0, 4].includes(r.code), `退出码 ${r.code}：${r.stderr.slice(-1500)}`);
  assert.ok(r.json?.runJson, '信封要给出 run.json');
  const run = readRun(r.json.runJson);
  const rep = JSON.parse(fs.readFileSync(path.join(ROOT, run.runDir, 'qa', 'report.json'), 'utf8'));
  assert.ok(!rep.stubArgs, '这条用例要用真 QA（tools/qa/cli.mjs）');
  const st = Object.fromEntries(rep.checks.map(c => [c.id, c]));
  const SPEC = ['delivery.frame-count', 'delivery.frame-rate', 'delivery.duration', 'delivery.size'];
  for (const id of SPEC) assert.equal(st[id]?.status, 'pass', `${id}：${JSON.stringify(st[id]?.findings || st[id])}`);
  if (st['texts.contract']) assert.deepEqual(st['texts.contract'].evidence?.viewport, [1080, 1920], '文字组要在竖屏视口上量');
  if (r.code === 4) assert.ok(!rep.summary.hardFailures.some(id => SPEC.includes(id)), `交付规格不该再失败：${rep.summary.hardFailures.join('、')}`);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('B 路线：模版作品经原生运行时出片', { skip: skip || (!process.env.R3D_BIN && '没设 R3D_BIN（原生运行时不随仓库分发）'), timeout: 900000 }, () => {
  const { run } = buildAndCheck('b');
  assert.equal(run.route, 'b');
  assert.match(run.tools.r3d || '', /^0\.1\.0/);
  assert.ok(run.actualEncoder);
});

test('中断：渲染中收到 SIGINT 退出码 130，run.json 记 interrupted，不留进程、段目录与作品锁', { skip: skip || (process.platform === 'win32' && 'Windows 没有 SIGINT 的等价发送方式'), timeout: 300000 }, async () => {
  const w = makeWork('a');
  works.push(w);
  const tmp = sysTmp();
  const child = spawn(process.execPath, [...(STUB_QA ? QA_NODE_ARGS : []), CLI, 'build', w.rel, '--profile', 'web-1080p24', '--no-cache', '--json'], { cwd: ROOT, env: { ...process.env, ...env(tmp) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', b => { out += b; });
  // 先挂上退出监听：命令要是在渲染前就失败退出（例如预检不过），不能等到测试超时
  const closed = new Promise(r => child.on('close', c => r(c)));
  const started = new Promise(resolve => child.stderr.on('data', b => { err += b; if (/▶ 逐帧渲染/.test(err)) resolve('started'); }));
  // 最多等 2 分钟渲染开始；race 之后清掉定时器（不清的话 node --test 跑完还要空等到它到点）
  let guard;
  const first = await Promise.race([started, closed.then(() => 'exited'), new Promise(r => { guard = setTimeout(() => r('timeout'), 120000); })]);
  clearTimeout(guard);
  assert.notEqual(first, 'exited', `渲染开始前命令就退出了：${err.slice(-1500)}`);
  await new Promise(r => setTimeout(r, 1500));
  child.kill('SIGINT');
  const code = await closed;
  assert.equal(code, 130, err.slice(-1500));
  const env1 = JSON.parse(out);
  assert.equal(env1.exitCode, 130);
  assert.equal(env1.error.code, 'signal.sigint');
  const run = readRun(env1.runJson);
  assert.equal(run.outcome, 'interrupted');
  assert.ok(!fs.existsSync(path.join(w.dir, 'out', '.lock')), '作品锁没放');
  assert.deepEqual(findSegs(path.join(w.dir, 'out')), []);
  const runDir = path.join(ROOT, run.runDir);
  const ps = spawnSync('ps', ['-A', '-o', 'command'], { encoding: 'utf8' }).stdout || '';
  assert.deepEqual(ps.split('\n').filter(l => l.includes(fs.realpathSync(runDir)) || l.includes(runDir)), [], '还有进程在用这次的运行目录');
  assert.deepEqual(fs.readdirSync(tmp), []);
});

// 受控慢帧：测试作品的 render(t) 每帧先在页面里忙等 --query slow=<毫秒>（只改临时作品，不碰模版）
function slowWork() {
  const w = makeWork('c');
  works.push(w);
  const main = path.join(w.dir, 'main.js');
  const src = fs.readFileSync(main, 'utf8');
  assert.ok(src.includes('window.render = render;'));
  fs.writeFileSync(main, src.replace('window.render = render;', "const SLOW = Number(new URLSearchParams(location.search).get('slow') || 0);\nwindow.render = t => { const end = performance.now() + SLOW; while (performance.now() < end); return render(t); };"));
  return w;
}
const SLOW_MS = 1000;
const slowArgs = w => ['build', w.rel, '--no-qa', '--no-cache', '--workers', '1', '--query', `slow=${SLOW_MS}`, '--json'];
// 一路、每帧至少 SLOW_MS：已完成的帧每帧至少 1 秒；一路的显卡秒不可能超过它跑的墙钟（截图开销随机器不同，不另设比例）。
// 正在渲的帧计到停止那一刻由 tests/render/usage.test.mjs 用确定的时序单独核对
function assertSlowCost(cost, how, wallSeconds) {
  assert.ok(cost, `${how}：信封没带显卡秒`);
  assert.ok(cost.renderedFrames >= 1, `${how}：${JSON.stringify(cost)}`);
  assert.ok(cost.gpuSeconds >= cost.renderedFrames * SLOW_MS / 1000, `${how}：已完成的帧每帧至少 ${SLOW_MS} 毫秒：${JSON.stringify(cost)}`);
  assert.ok(cost.gpuSeconds <= wallSeconds, `${how}：一路不该超过墙钟 ${wallSeconds.toFixed(1)} 秒：${JSON.stringify(cost)}`);
}
async function startSlow(w, tmp, { ipc = false } = {}) {
  const child = spawn(process.execPath, [CLI, ...slowArgs(w)], { cwd: ROOT, env: { ...process.env, ...env(tmp) }, stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])] });
  let out = '', err = '';
  child.stdout.on('data', b => { out += b; });
  const closed = new Promise(r => child.on('close', c => r(c)));
  const started = new Promise(resolve => child.stderr.on('data', b => { err += b; if (/▶ 逐帧渲染/.test(err)) resolve('started'); }));
  let guard;
  const first = await Promise.race([started, closed.then(() => 'exited'), new Promise(r => { guard = setTimeout(() => r('timeout'), 120000); })]);
  clearTimeout(guard);
  assert.equal(first, 'started', `渲染开始前命令就退出了：${err.slice(-1500)}`);
  const t0 = performance.now();
  await new Promise(r => setTimeout(r, 6500));   // 页面就绪之后至少渲完几帧
  return { child, closed, io: () => ({ out, err }), wall: () => (performance.now() - t0) / 1000 };
}

test('中断（SIGINT）与受控慢帧：信封带到停止那一刻的显卡秒，已完成帧每帧至少 1 秒、正在渲的帧计入', { skip: skip || (process.platform === 'win32' && 'Windows 没有 SIGINT 的等价发送方式，见下一条 IPC 停止通知'), timeout: 300000 }, async () => {
  const w = slowWork();
  const s = await startSlow(w, sysTmp());
  s.child.kill('SIGINT');
  assert.equal(await s.closed, 130, s.io().err.slice(-1500));
  assertSlowCost(JSON.parse(s.io().out).data?.cost, 'SIGINT', s.wall());
});

test('停止通知（IPC，Windows 上的取消办法）与受控慢帧：以 143 退出，信封带到停止那一刻的显卡秒', { skip, timeout: 300000 }, async () => {
  const w = slowWork();
  const s = await startSlow(w, sysTmp(), { ipc: true });
  s.child.send({ type: 'stop' });
  assert.equal(await s.closed, 143, s.io().err.slice(-1500));
  const e = JSON.parse(s.io().out);
  assert.equal(e.error.code, 'signal.sigterm');
  assertSlowCost(e.data?.cost, 'IPC 停止', s.wall());
});

test('单步超时（--timeout）与受控慢帧：以 124 退出，信封带到超时停下那一刻的显卡秒', { skip, timeout: 300000 }, () => {
  const w = slowWork();
  const t0 = performance.now();
  const r = runCli([...slowArgs(w).filter(a => a !== '--json'), '--timeout', '25', '--json'], { env: env(sysTmp()), stubQa: false });
  assert.equal(r.code, 124, r.stderr.slice(-1500));
  assertSlowCost(r.json?.data?.cost, '超时', (performance.now() - t0) / 1000);
});

test('仓库卫生：端到端跑完，除了测试作品自己，工作区没有多出任何改动', { skip }, () => {
  const st = gitStatus(works.map(w => w.rel));
  if (st === null) return;
  assert.deepEqual(st.filter(l => !statusBefore.has(l)), []);
});

test('automatic delivery: final succeeds without review records and still runs machine QA；终渲留摘要，重出前上一版要先有结论', { skip, timeout: 900000 }, () => {
  const w = makeWork('c'); works.push(w);
  const r = runCli(['build', w.rel, '--final', '--json'], opts(sysTmp()));
  assert.equal(r.code, 0, r.stderr.slice(-2000));
  const run = readRun(r.json.runJson);
  assert.equal(run.kind, 'final');
  assert.equal(run.gates.mode, 'automatic');
  assert.equal(run.gates.checked, false);
  assert.equal(run.technicalAcceptance.status, 'passed');
  assert.equal(run.creativeAcceptance.status, 'not-reviewed');
  assert.notEqual(run.status, 'accepted');
  // 自动交付不写任何审片记录：review/ 里只多出这次终渲的摘要（成片指纹与机器 QA 结论，随作品提交；成片不提交）
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'review')), ['runs']);
  const summaryRel = `${w.rel}/review/runs/${run.runId}.json`;
  const summaryText = fs.readFileSync(path.join(ROOT, summaryRel), 'utf8');
  const summary = JSON.parse(summaryText);
  assert.deepEqual([summary.film, summary.runId, summary.route, summary.profile], [w.name, run.runId, 'c', run.profile.id]);
  assert.deepEqual(summary.qa, { status: 'passed', failed: [] });
  assert.equal(summary.output.sha256, run.output.sha256);
  assert.deepEqual(summary.files.map(f => f.kind).sort(), ['contact', 'master', 'web']);
  assert.equal(summary.device, run.actualDevice);
  assert.ok(summary.seconds >= 0);
  for (const leak of [ROOT, TEST_ROOT, w.dir]) assert.ok(!summaryText.includes(leak), `摘要不带本机路径：${leak}`);
  assert.ok(r.json.outputs.some(o => o.kind === 'final-summary' && o.path === summaryRel), '信封 outputs 带终渲摘要（远程出片据此取回）');
  // 重出终渲：上一版机器 QA 通过却没有结论 → 退出码 4，不建运行目录；工作版照出
  const outBefore = fs.readdirSync(path.join(w.dir, 'out')).sort();
  const again = runCli(['build', w.rel, '--final', '--json'], opts(sysTmp()));
  assert.equal(again.code, 4, again.stderr.slice(-1500));
  assert.equal(again.json.error.code, 'contract.previous-final-unreviewed');
  assert.ok(again.json.error.message.includes(run.runId));
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'out')).sort(), outBefore, '被拒时不建运行目录');
  // 工作版照出；它的「下一步」不叫人直接终渲（照做会被拒），而是先记上一版的结论
  const draft = runCli(['build', w.rel], opts(sysTmp()));
  assert.equal(draft.code, 0, draft.stderr.slice(-1500));
  assert.ok(draft.stdout.includes(`上一版终渲 ${run.runId} 还没有结论`) && !draft.stdout.includes('这是工作版。终渲：'), draft.stdout.slice(-800));
  // agent 看过后记下审片意见（不需要用户原话，automatic 模式不因此变成人工闸）→ 放行；新的一版也留摘要，run.json 记下依据
  const note = runCli(['review', 'note', 'final', w.rel, '--run', run.runId, '--note', '代理检查通过：切点与读字时长达标；重出只为复核封装', '--json'], opts(sysTmp()));
  assert.equal(note.code, 0, note.stderr);
  assert.deepEqual(note.json.warnings, []);
  const third = runCli(['build', w.rel, '--final', '--json'], opts(sysTmp()));
  assert.equal(third.code, 0, third.stderr.slice(-2000));
  const run3 = readRun(third.json.runJson);
  assert.deepEqual(run3.gates.previousFinal, { runId: run.runId, qa: 'passed', reviews: [note.json.data.record.replace(`${w.rel}/`, '')] });
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'review', 'runs')).sort(), [`${run.runId}.json`, `${run3.runId}.json`].sort());
  const v = validateRenderResult(run3, { strict: true, runDir: path.join(ROOT, run3.runDir), expectedFrameCount: run3.expected.frames });
  assert.ok(v.ok, `带 previousFinal 的 run.json 过不了 validateRenderResult：${JSON.stringify(v.diagnostics)}`);
  // film qa 补跑：摘要按新结论重写、进信封
  const qa = runCli(['qa', w.rel, '--run', run3.runId, '--json'], opts(sysTmp()));
  assert.equal(qa.code, 0, qa.stderr.slice(-1500));
  assert.ok(qa.json.outputs.some(o => o.kind === 'final-summary' && o.path === `${w.rel}/review/runs/${run3.runId}.json`));
  // 片型表：只读入库的摘要与审片记录
  const stats = runCli(['stats', path.dirname(w.dir), '--json'], opts(sysTmp()));
  assert.equal(stats.code, 0, stats.stderr);
  const mine = stats.json.data.films.find(f => f.id === w.name);
  assert.deepEqual([mine.route, mine.finals, mine.finalsQaPassed, mine.reviews, mine.rejects], ['c', 2, 2, 1, 0]);
  // 机器 QA 没过的终渲也留摘要，报错提示里说清写到了哪
  if (STUB_QA) {
    assert.equal(runCli(['review', 'note', 'final', w.rel, '--run', run3.runId, '--note', '代理检查通过', '--json'], opts(sysTmp())).code, 0);
    const o = opts(sysTmp());
    const failed = runCli(['build', w.rel, '--final', '--json'], { ...o, env: { ...o.env, QA_STUB_FAIL: '1' } });
    assert.equal(failed.json.error.code, 'contract.qa-failed', failed.stderr.slice(-1500));
    assert.match(failed.json.error.message, /QA_STUB_FAIL=1：故意不通过（delivery\.frame-count）/);
    assert.match(failed.json.error.hint, /^替身给的改法。/, '先说怎么改，再说报告在哪');
    const added = fs.readdirSync(path.join(w.dir, 'review', 'runs')).find(n => ![`${run.runId}.json`, `${run3.runId}.json`].includes(n));
    assert.ok(added && failed.json.error.hint.includes(`${w.rel}/review/runs/${added}`), failed.json.error.hint);
    assert.ok(failed.json.error.hint.includes(`beiming film build ${w.rel} --final`), '改完重跑的命令仍是终渲');
    // 补跑通过：流程早已跑完，只差机器 QA → 这一版记为通过，摘要同步
    const id = added.replace(/\.json$/, '');
    const redo = runCli(['qa', w.rel, '--run', id, '--json'], opts(sysTmp()));
    assert.equal(redo.code, 0, redo.stderr.slice(-1500));
    const run4 = readRun(redo.json.runJson);
    assert.deepEqual([run4.status, run4.outcome, run4.error], ['passed', 'complete', null]);
    const v4 = validateRenderResult(run4, { strict: true, runDir: path.join(ROOT, run4.runDir), expectedFrameCount: run4.expected.frames });
    assert.ok(v4.ok, JSON.stringify(v4.diagnostics));
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.dir, 'review', 'runs', added), 'utf8')).qa.status, 'passed');
    // 画面没变、成片与上一版逐字节相同：沿用上一版的结论放行，但判定要认它是通过的（不是「没过，不用结论」）
    const fifth = runCli(['build', w.rel, '--final', '--json'], opts(sysTmp()));
    assert.equal(fifth.code, 0, fifth.stderr.slice(-1500));
    const prev5 = readRun(fifth.json.runJson).gates.previousFinal;
    assert.deepEqual([prev5.runId, prev5.qa, prev5.reviews.length], [id, 'passed', 2]);
  }
});
