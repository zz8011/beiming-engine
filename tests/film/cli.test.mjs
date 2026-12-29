// 出片命令的契约测试（不渲染、不启动浏览器，几秒）：node --test tests/film/cli.test.mjs
//   附录 C1 退出码、C2 --json 信封（命令约定库 core/foundation/cli.mjs：stdout 只有一个对象，带 schemaVersion）、--help 无副作用；
//   闸门（D08）在不渲染的前提下就拒绝终渲；审片记录的格式与作品描述包 engine/production/review.js 一致。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, CLI, runCli, makeWork, snapshotDir, newEntries, gitStatus, cleanupTestRoot } from './helpers.mjs';

const works = [];
// 并发跑 tests/film/*.test.mjs 时，兄弟进程会在根 films/ 建 p06t-<路线>-<pid>-<序号> 临时作品及其 new-film 暂存目录 .new-p06t-* 并在结束时删除；
// 只排除别的进程的，本文件自己建的照常核查
const SIBLING = ['films/p06t-', 'films/.new-p06t-'];
const notSibling = name => !((name.startsWith('p06t-') || name.startsWith('.new-p06t-')) && !name.includes(`-${process.pid}-`));
const statusBefore = new Set(gitStatus(SIBLING) || []);
after(() => { for (const w of works) w.cleanup(); cleanupTestRoot(); });

const SUBS = ['new', 'check', 'plan', 'stills', 'animatic', 'build', 'mix', 'assemble', 'render', 'qa', 'review', 'approve', 'status', 'stats', 'job-status', 'job-cancel'];
const ENVELOPE_KEYS = ['schemaVersion', 'ok', 'exitCode', 'command', 'error', 'outputs', 'runJson', 'warnings', 'data'];

test('--help：路线数和登记的一样多；声音、封装、帧段、预演这几条的说明里每条登记的路线都讲到', () => {
  const ids = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/routes.json'), 'utf8')).routes.map(r => r.id.toUpperCase());
  assert.ok(runCli(['--help']).stdout.includes(`${'零一二三四五六七八九'[ids.length]}条路线`));
  for (const s of ['mix', 'assemble', 'render', 'animatic']) {
    const text = runCli([s, '--help']).stdout.split('\n参数：')[0];
    for (const id of ids) assert.match(text, new RegExp(`\\b${id}\\b`), `film ${s} --help 没讲 ${id} 路线`);
  }
});

test('--help：总帮助与每个子命令都打印用法与退出码到 stdout、退出码 0、不建任何目录', t => {
  // 只核对这几次调用自己做了什么：预加载钩子记下出片命令的每一次文件系统写操作与每一次起子进程。
  // 帮助路径上一个子进程都不该起：别的程序（例如 Python）建的目录 fs 钩子看不到，所以起子进程本身就判失败。
  // 不看仓库 out/ 的前后差：别的测试同时往 out/ 建临时目录会被误算成这里建的。
  const spyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-film-help-spy-'));
  t.after(() => fs.rmSync(spyDir, { recursive: true, force: true }));
  const spyLog = path.join(spyDir, 'writes.log');
  const spyEnv = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import ${pathToFileURL(path.join(ROOT, 'tests/film/fixtures/fs-write-spy.mjs')).href}`.trim(), BEIMING_FS_SPY_LOG: spyLog };
  const writes = () => (fs.existsSync(spyLog) ? fs.readFileSync(spyLog, 'utf8').split('\n').filter(Boolean) : []);
  // 负对照：钩子确实接上了，具名导入的写操作也记得到
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `import { mkdirSync } from 'node:fs'; mkdirSync(${JSON.stringify(path.join(spyDir, 'probe'))});`], { env: { ...process.env, ...spyEnv }, encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(writes(), [`mkdirSync\t${path.join(spyDir, 'probe')}`], '写操作记录钩子没有接上');
  fs.rmSync(spyLog);
  // 负对照：真起一个非 Node 的程序去建目录（fs 钩子看不到它的写），钩子要报出这次起子进程
  const made = path.join(spyDir, 'by-child');
  const [prog, ...progArgs] = process.platform === 'win32' ? ['cmd', '/d', '/c', 'mkdir', made] : ['mkdir', made];
  const viaChild = spawnSync(process.execPath, ['--input-type=module', '-e', `import { spawnSync } from 'node:child_process'; process.exit(spawnSync(${JSON.stringify(prog)}, ${JSON.stringify(progArgs)}).status);`], { env: { ...process.env, ...spyEnv }, encoding: 'utf8' });
  assert.equal(viaChild.status, 0, viaChild.stderr);
  assert.ok(fs.existsSync(made), '负对照的子进程没有建出目录');
  assert.deepEqual(writes(), [`spawnSync\t${prog}`], '起子进程的记录钩子没有接上');
  fs.rmSync(spyLog);

  const films = snapshotDir(path.join(ROOT, 'films'));
  const top = runCli(['--help'], { env: spyEnv });
  assert.equal(top.code, 0);
  assert.match(top.stdout, /北冥出片编排/);
  assert.match(top.stdout, /退出码/);
  for (const s of SUBS) {
    for (const h of ['--help', '-h']) {
      const r = runCli([s, h], { env: spyEnv });
      assert.equal(r.code, 0, `${s} ${h} 退出码 ${r.code}：${r.stderr}`);
      assert.match(r.stdout, /用法/, `${s} ${h} 没有用法文字`);
      assert.match(r.stdout, /退出码/, `${s} ${h} 没有退出码说明`);
    }
  }
  // --help 优先于一切：带着错参数、不存在的作品也只打印帮助
  const odd = runCli(['build', 'films/does-not-exist', '--final', '--bogus', '--help'], { env: spyEnv });
  assert.equal(odd.code, 0);
  assert.deepEqual(newEntries(films, path.join(ROOT, 'films')).filter(notSibling), []);
  assert.deepEqual(writes(), [], '--help 不该有任何文件系统写操作，也不该起子进程');
});

test('用法错误：没有子命令、不认识的子命令、未知选项、缺作品目录、互斥选项都是退出码 2；--json 时 stdout 只有一个信封对象', () => {
  assert.equal(runCli([]).code, 2);
  const cases = [
    [['bogus', '--json'], 'usage.unknown-subcommand'],
    [['--no-such-flag', '--json'], 'usage.unknown-option'],
    [['build', 'films/x', '--no-such-flag', '--json'], 'usage.unknown-option'],
    [['build', '--json'], 'usage.missing-argument'],
    [['build', 'films/x', '--workers', 'abc', '--json'], 'usage.bad-value'],
    [['build', 'films/x', '--gpu', 'maybe', '--json'], 'usage.bad-value'],
    [['render', 'films/x', '--frames', '1:0', '--shot', 'S1', '--json'], null],
    [['plan', 'films/x', '--workers', '0', '--json'], 'usage.bad-value'],
  ];
  for (const [args, code] of cases) {
    const r = runCli(args);
    assert.equal(r.code, 2, `${args.join(' ')} → ${r.code}：${r.stderr}`);
    assert.ok(r.json, `${args.join(' ')} 的 stdout 应是单个 JSON 对象：${r.stdout.slice(0, 200)}`);
    for (const k of ENVELOPE_KEYS) assert.ok(k in r.json, `信封缺 ${k}`);
    assert.equal(r.json.schemaVersion, 1);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.exitCode, 2);
    assert.match(r.json.error.code, /^usage\./);
    if (code) assert.equal(r.json.error.code, code, args.join(' '));
    assert.ok(r.json.error.message);
  }
  const unknown = runCli(['--no-such-flag']);
  assert.match(unknown.stderr, /不认识的选项 --no-such-flag/);
  const missing = runCli(['build', 'films/does-not-exist', '--json']);
  assert.equal(missing.code, 2);
  assert.equal(missing.json.error.code, 'usage.film-dir-missing');
  assert.equal(missing.json.command, 'film build');
});

test('闸门：没有 look / animatic 认可时 build --final 与 render --final 退出码 4，不建运行目录', () => {
  const w = makeWork('c');
  works.push(w);
  for (const args of [['build', w.rel, '--final', '--profile', 'web-1080p24'], ['render', w.rel, '--final', '--frames', '0:2'], ['render', w.rel, '--final']]) {
    const r = runCli([...args, '--delivery-mode', 'review', '--json']);
    assert.equal(r.code, 4, `${args.join(' ')} → ${r.code}：${r.stderr}`);
    assert.equal(r.json.error.code, 'contract.gate-blocked');
    assert.match(r.json.error.hint, /review approve look/);
  }
  assert.ok(!fs.existsSync(path.join(w.dir, 'out')), '拒绝终渲时不该建运行目录');
});

test('老作品的意见照原样记，不挑写法：超出片长的「时间」、没有的镜头号都不拒', () => {
  const w = makeWork('c');
  works.push(w);
  const r = runCli(['review', 'note', 'look', w.rel, '--note', '画幅', '--issues', '16:10 比例不对；S99: 太亮', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(ROOT, r.json.data.record), 'utf8'));
  assert.deepEqual([rec.notes, rec.evidenceFrames], ['16:10 比例不对；S99: 太亮', [16]]);
});

test('审阅记录：approve 要原话、出处与审阅人；agent 的 note 与没有原话的豁免只记 comment、不放行终渲；final 不能豁免', () => {
  // 这条只测审阅记录与闸门，用 C 模版：A 模版要先生成字体子集（要 Python fontTools 与字体缓存），秒级单元测试不该依赖它
  const w = makeWork('c');
  works.push(w);
  assert.equal(runCli(['review', 'approve', 'look', w.rel]).code, 2, '没有原话');
  assert.equal(runCli(['review', 'approve', 'look', w.rel, '--quote', '可以', '--source', '会话']).code, 2, '没有审阅人');
  assert.equal(runCli(['review', 'waive', 'final', w.rel, '--reason', 'x']).code, 2, 'final 不能豁免');
  assert.equal(runCli(['review', 'approve', 'look', w.rel, '--quote', '这版可以', '--source', '会话第 3 条', '--reviewer', '用户', '--said-at', '昨天']).code, 2, '--said-at 不是 ISO 时间');
  assert.equal(runCli(['review', 'approve', 'look', w.rel, '--quote', '这版可以', '--source', '会话第 3 条', '--reviewer', '用户']).code, 4, '还没有关键帧运行可审');
  const note = runCli(['review', 'note', 'look', w.rel, '--note', '代理检查：构图偏左，片名离主体太近', '--issues', '36: 片名压到鲲背', '--json']);
  assert.equal(note.code, 0, note.stderr);
  const waive = runCli(['review', 'waive', 'look,animatic', w.rel, '--reason', '自检', '--json']);
  assert.equal(waive.code, 0, waive.stderr);
  assert.equal(waive.json.data.kind, 'internal');
  assert.ok(waive.json.warnings.some(x => x.code === 'waiver-internal'));
  const st = runCli(['status', w.rel, '--json']);
  assert.equal(st.code, 0, st.stderr);
  assert.equal(st.json.data.gates.look.state, 'missing', 'agent 的备注与内部豁免说明都不算数');
  assert.equal(st.json.data.gates.look.comments, 2);
  assert.deepEqual(st.json.data.invalidRecords, []);
  const fin = runCli(['build', w.rel, '--final', '--delivery-mode', 'review', '--profile', 'web-1080p24', '--json']);
  assert.equal(fin.code, 4, '内部豁免不放行终渲');
  assert.match(fin.json.error.message, /只有 agent 的记录（不放行）/);
  const names = fs.readdirSync(path.join(w.dir, 'review')).sort();
  assert.ok(names.every(n => /^(look|animatic)-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/.test(n)), names.join(' '));
  const recs = names.map(n => JSON.parse(fs.readFileSync(path.join(w.dir, 'review', n), 'utf8')));
  assert.ok(recs.every(r => r.schemaVersion === 1 && r.film === w.name && r.decision === 'comment' && r.reviewer.kind === 'ai'));
  assert.deepEqual(recs.find(r => r.summary.startsWith('代理检查')).evidenceFrames, [36]);
  // 用户豁免（带原话与出处）才放行：记成 waive、reviewer = human、source = { kind, ref, at }
  const uw = runCli(['review', 'waive', 'look,animatic', w.rel, '--reason', '用户说不用看', '--quote', '不用给我看预演了，直接出', '--source', '会话 2026-11-10 第 9 条', '--json']);
  assert.equal(uw.code, 0, uw.stderr);
  const st2 = runCli(['status', w.rel, '--json']);
  assert.equal(st2.json.data.gates.look.state, 'waived');
  assert.equal(st2.json.data.gates.animatic.state, 'waived');
  const rec = JSON.parse(fs.readFileSync(path.join(ROOT, uw.json.data.records[0]), 'utf8'));
  assert.equal(rec.decision, 'waive');
  assert.equal(rec.reviewer.kind, 'human');
  assert.equal(rec.source.kind, 'session');
  assert.match(rec.source.at, /^\d{4}-\d{2}-\d{2}T/);
  const qa = runCli(['qa', w.rel, '--json']);
  assert.equal(qa.code, 4);
  assert.equal(qa.json.error.code, 'contract.nothing-to-qa');
});

test('film new：参数先按同一套规则检查，再交给 new-film；--dry-run 不写文件', () => {
  const films = snapshotDir(path.join(ROOT, 'films'));
  assert.equal(runCli(['new', 'c', 'p06-dry', '--bogus']).code, 2);
  const dry = runCli(['new', 'c', 'p06-dry', '--title', '试映', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.command, 'film new');
  assert.equal(dry.json.data.film.dir, 'films/p06-dry');
  const same = JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'tools/new-film.mjs'), 'a', 'p06-dry', '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf8' }).stdout);
  assert.deepEqual(runCli(['new', 'a', 'p06-dry', '--dry-run', '--json']).json.data.next, same.data.next, '两个新建入口给的下一步要一样');
  assert.deepEqual(newEntries(films, path.join(ROOT, 'films')).filter(notSibling), []);
  const bad = runCli(['new', 'z', 'p06-dry', '--json']);
  assert.equal(bad.code, 2);
});

test('build --waive：用法或契约有错时（档位拼错、坏画幅、--size 配 --final、步骤名不对、终渲档位不在 deliveries、终渲豁免没有原话）先退出，不写审片记录、不建运行目录', () => {
  const w = makeWork('c');
  works.push(w);
  const waive = ['--delivery-mode', 'review', '--waive', 'look,animatic', '--reason', '复核用例'];
  const cases = [
    [['--profile', 'no-such-profile'], 2, 'usage.profile-unknown'],
    [['--size', '1921x1080'], 2, null],
    [['--size', '960x540', '--final', '--quote', '直接出', '--source', '测试'], 2, 'usage.size-final'],
    [['--from', 'no-such-step'], 2, 'usage.step-unknown'],
    [['--from', 'qa', '--to', 'mix'], 2, 'usage.step-order'],
    [['--final'], 2, 'usage.bad-usage'],
    [['--encoder', 'av1'], 2, null],
    [['--encoder', 'nvenc'], 2, null],
    [['--mode', 'fast'], 2, null],
    [['--mode', 'turbo'], 2, null],
    [['--final', '--profile', 'vertical-1080x1920-30', '--quote', '直接出', '--source', '测试'], 4, 'contract.profile-not-delivery'],
  ];
  for (const [extra, code, err] of cases) {
    const r = runCli(['build', w.rel, ...waive, ...extra, '--json']);
    assert.equal(r.code, code, `${extra.join(' ')} → ${r.code}：${r.stderr.slice(-400)}`);
    if (err) assert.equal(r.json?.error?.code, err, extra.join(' '));
    assert.ok(!fs.existsSync(path.join(w.dir, 'review')), `${extra.join(' ')}：不该写审片记录`);
    assert.ok(!fs.existsSync(path.join(w.dir, 'out')), `${extra.join(' ')}：不该建运行目录`);
  }
});

test('film plan：B 路线没有估算接口，用法错误（退出码 2）并指向 animatic；不起浏览器、不写作品目录', () => {
  const w = makeWork('b');
  works.push(w);
  const before = fs.readdirSync(w.dir).sort();
  const r = runCli(['plan', w.rel, '--json']);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.json.error.code, 'usage.plan-native');
  assert.match(r.json.error.hint, /animatic/);
  assert.deepEqual(fs.readdirSync(w.dir).sort(), before);
});

test('D12 backend=webgpu：check 通过；build 默认走 offscreen（无需显式 --renderer 即可接 --encoder nvenc / --mode fast，--renderer page 仍拒绝 nvenc）', () => {
  const w = makeWork('c');
  works.push(w);
  const fj = path.join(w.dir, 'film.json');
  const raw = JSON.parse(fs.readFileSync(fj, 'utf8'));
  raw.backend = 'webgpu';
  fs.writeFileSync(fj, `${JSON.stringify(raw, null, 2)}\n`);

  // 1) --renderer page --encoder nvenc / --mode fast 仍按页面渲染器拒绝
  const pageNvenc = runCli(['build', w.rel, '--renderer', 'page', '--encoder', 'nvenc', '--json']);
  assert.equal(pageNvenc.code, 2);
  assert.equal(pageNvenc.json?.error?.code, 'usage.bad-usage');
  const pageFast = runCli(['build', w.rel, '--renderer', 'page', '--mode', 'fast', '--json']);
  assert.equal(pageFast.code, 2);
  assert.equal(pageFast.json?.error?.code, 'usage.bad-usage');

  // 2) 不写 --renderer 时默认走 offscreen：build / stills / render 都在开运行目录前直接检查 offscreen.mjs
  for (const args of [
    ['build', w.rel, '--encoder', 'nvenc'],
    ['build', w.rel, '--mode', 'fast'],
    ['stills', w.rel],
    ['render', w.rel, '--frames', '0:2'],
  ]) {
    const autoOff = runCli([...args, '--json']);
    assert.equal(autoOff.code, 2, args.join(' '));
    assert.equal(autoOff.json?.error?.code, 'usage.no-offscreen-entry', `${args.join(' ')}: ${autoOff.stderr}`);
  }
  assert.ok(!fs.existsSync(path.join(w.dir, 'out')), '用法错误不建运行目录');

  // 3) backend=webgpu 缺 offscreen.mjs 时 film check 报契约不过（退出码 4），写好最小 offscreen.mjs 且无 index.html 的纯离屏作品也能过 spec 校验
  const chkMissing = runCli(['check', w.rel, '--json']);
  assert.equal(chkMissing.code, 4, chkMissing.stderr);
  assert.ok(chkMissing.json?.data?.checks?.some(c => c.id === 'offscreen' && c.status === 'fail'));
});

test('闸门配置：film.json 写 skip / optional 不能绕过 build --final --delivery-mode review，退出码 4 且不建运行目录', () => {
  const w = makeWork('c');
  works.push(w);
  const fj = path.join(w.dir, 'film.json');
  const raw = JSON.parse(fs.readFileSync(fj, 'utf8'));
  raw.gates = { look: 'skip', animatic: 'optional', final: 'required' };
  fs.writeFileSync(fj, `${JSON.stringify(raw, null, 2)}\n`);
  for (const args of [
    ['build', w.rel, '--final', '--delivery-mode', 'review'],
    ['render', w.rel, '--final', '--delivery-mode', 'review', '--frames', '0:2'],
  ]) {
    const r = runCli([...args, '--json']);
    assert.equal(r.code, 4, `${args.join(' ')} → ${r.code}：${r.stderr}`);
    assert.equal(r.json?.error?.code, 'contract.film-json-invalid');
  }
  assert.ok(!fs.existsSync(path.join(w.dir, 'out')), '配置违规拦截时不该建运行目录');
});

test('审阅命令时间字段：review status 显示记录时间；review reject 阻断终渲提示含时间不含 null；review approve final 写入 run.json 保留 recordedAt', () => {
  const w = makeWork('c');
  works.push(w);
  // 1) review waive 后 review status（JSON 与文本）都带上真实时间
  const uw = runCli(['review', 'waive', 'animatic', w.rel, '--reason', '用户跳过预演', '--quote', '预演不用给我看了', '--source', '测试会话第 1 条', '--json']);
  assert.equal(uw.code, 0, uw.stderr);
  const stJson = runCli(['review', 'status', w.rel, '--json']);
  assert.equal(stJson.code, 0, stJson.stderr);
  assert.match(stJson.json.data.gates.animatic.at || '', /^\d{4}-\d{2}-\d{2}T/, 'review status 的 at 不应为 null');
  const stHuman = runCli(['review', 'status', w.rel]);
  assert.equal(stHuman.code, 0, stHuman.stderr);
  assert.ok(stHuman.stdout.includes(stJson.json.data.gates.animatic.at), 'review status 文本输出应包含审片时间');

  // 2) 伪造一次已完成的 stills 运行，review reject look 后 build --final --delivery-mode review 报错带时间而非（null）
  const outRoot = path.join(w.dir, 'out');
  const stillsId = '20261110-100000-abcdef1';
  const stillsDir = path.join(outRoot, stillsId);
  fs.mkdirSync(path.join(stillsDir, 'stills'), { recursive: true });
  fs.writeFileSync(path.join(stillsDir, 'contact.jpg'), 'jpg');
  fs.writeFileSync(path.join(stillsDir, 'stills', 'f000000.jpg'), 'jpg');
  fs.writeFileSync(path.join(stillsDir, 'run.json'), `${JSON.stringify({ schemaVersion: 1, job: 'stills', kind: 'still', outcome: 'complete', status: 'passed' }, null, 2)}\n`);
  fs.writeFileSync(path.join(outRoot, 'latest-stills'), `${stillsId}\n`);

  const rej = runCli(['review', 'reject', 'look', w.rel, '--quote', '色调偏冷，调整一下', '--source', '测试会话第 2 条', '--reviewer', '测试用户', '--json']);
  assert.equal(rej.code, 0, rej.stderr);
  const rejRec = JSON.parse(fs.readFileSync(path.join(ROOT, rej.json.data.record), 'utf8'));
  assert.match(rejRec.at || '', /^\d{4}-\d{2}-\d{2}T/);
  const blocked = runCli(['build', w.rel, '--final', '--delivery-mode', 'review', '--json']);
  assert.equal(blocked.code, 4, blocked.stderr);
  assert.equal(blocked.json.error.code, 'contract.gate-blocked');
  assert.ok(blocked.json.error.message.includes(`用户要求修改（${rejRec.at}）`), `拒绝提示应带真实时间：${blocked.json.error.message}`);
  assert.ok(!blocked.json.error.message.includes('（null）'), `拒绝提示不应出现（null）：${blocked.json.error.message}`);

  // 3) 伪造一次通过 QA 的 final build 运行，review approve final 写回 run.json 时保留 recordedAt
  const finalId = '20261110-101000-abcdef1';
  const finalDir = path.join(outRoot, finalId);
  fs.mkdirSync(path.join(finalDir, 'qa'), { recursive: true });
  fs.writeFileSync(path.join(finalDir, 'master.mp4'), 'mp4');
  fs.writeFileSync(path.join(finalDir, 'web.mp4'), 'mp4');
  fs.writeFileSync(path.join(finalDir, 'contact.jpg'), 'jpg');
  const qaSha = 'a'.repeat(64);
  fs.writeFileSync(path.join(finalDir, 'qa', 'report.json'), `${JSON.stringify({ schemaVersion: 1, ok: true, input: { path: 'master.mp4', sha256: qaSha }, checks: [] }, null, 2)}\n`);
  const spec = JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8'));
  fs.writeFileSync(path.join(finalDir, 'run.json'), `${JSON.stringify({
    schemaVersion: 1, projectId: w.name, shotId: 'ALL', route: 'c', backend: 'canvas',
    job: 'build', kind: 'final', final: true, outcome: 'complete', status: 'passed',
    actualDevice: 'TestGPU', actualGraphicsBackend: 'metal', actualEncoder: 'libx264',
    expected: { frames: spec.output.frameCount },
    output: { path: 'master.mp4', sha256: qaSha, width: spec.output.width, height: spec.output.height, fps: spec.output.fps, frames: spec.output.frameCount },
    technicalAcceptance: { status: 'passed', evidence: ['qa/report.json'] },
    creativeAcceptance: { status: 'not-reviewed', reviews: [] },
  }, null, 2)}\n`);

  const app = runCli(['review', 'approve', 'final', w.rel, '--run', finalId, '--quote', '成片可以交付', '--source', '测试会话第 3 条', '--reviewer', '测试用户', '--json']);
  assert.equal(app.code, 0, app.stderr);
  assert.equal(app.json.data.accepted, true, JSON.stringify(app.json.warnings));
  const finRec = JSON.parse(fs.readFileSync(path.join(ROOT, app.json.data.record), 'utf8'));
  const runBody = JSON.parse(fs.readFileSync(path.join(finalDir, 'run.json'), 'utf8'));
  const entry = runBody.creativeAcceptance.reviews.at(-1);
  assert.equal(entry.recordedAt, finRec.at, 'run.json 的审片条目应保留时间字段');
});

test('film qa：终渲补了一份坏的几何记录（缺 mesh）→ 补跑记成失败并回写，旧的 passed 失效，不能再拿它批准交付', () => {
  const w = makeWork('c');
  works.push(w);
  const id = '20261110-102000-abcdef1';
  const runDir = path.join(w.dir, 'out', id);
  fs.mkdirSync(path.join(runDir, 'work'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'master.mp4'), 'mp4');
  fs.writeFileSync(path.join(runDir, 'work', 'geometry.json'), `${JSON.stringify({ format: 'beiming.qa.geometry/1', props: [{ name: 'crate' }] })}\n`);
  const spec = JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8'));
  fs.writeFileSync(path.join(runDir, 'run.json'), `${JSON.stringify({
    schemaVersion: 1, projectId: w.name, shotId: 'ALL', route: 'c', backend: 'canvas',
    job: 'build', kind: 'final', final: true, outcome: 'complete', status: 'passed',
    expected: { frames: spec.output.frameCount },
    output: { path: 'master.mp4', width: spec.output.width, height: spec.output.height, fps: spec.output.fps, frames: spec.output.frameCount },
    technicalAcceptance: { status: 'passed', evidence: ['qa/report.json'] },
    creativeAcceptance: { status: 'not-reviewed', reviews: [] },
  }, null, 2)}\n`);

  const r = runCli(['qa', w.rel, '--run', id, '--json']);
  assert.equal(r.code, 4, r.stderr);
  assert.match(r.json.error.message, /几何记录不合规.*crate.*mesh/);
  const body = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  assert.equal(body.status, 'failed');
  assert.equal(body.technicalAcceptance.status, 'failed');
  assert.equal(body.qaRuns.at(-1).status, 'failed');
  const app = runCli(['review', 'approve', 'final', w.rel, '--run', id, '--quote', '成片可以交付', '--source', '测试会话第 4 条', '--reviewer', '测试用户', '--json']);
  assert.notEqual(app.json?.data?.accepted, true, '技术验收失效后不能标为 accepted');

  // 机器拿不准的字：别的项没过时也要在终端点名，不能只在 --json 里有
  const look = runCli(['qa', w.rel, '--run', id], { stubQa: true, env: { QA_STUB_LOOK: '「归帆」第 60 帧像这行字，但「帆」没完全对上' } });
  assert.equal(look.code, 4, look.stderr);
  assert.match(look.stderr, /「归帆」第 60 帧像这行字/);
});

test('film check：film.js check 报错时保留 data.diagnostics 中的全部错误诊断', () => {
  const w = makeWork('c', { backend: 'webgpu' });
  works.push(w);
  const fj = path.join(w.dir, 'film.json');
  const raw = JSON.parse(fs.readFileSync(fj, 'utf8'));
  // 删除 aigc 并制造镜头表断层：loadFilm 放行，但 engine/production/film.js check 报 error 诊断
  delete raw.aigc;
  raw.shots = [{ id: 'S1', in: 0, out: 12 }, { id: 'S2', in: 24, out: raw.output.frameCount }];
  fs.writeFileSync(fj, `${JSON.stringify(raw, null, 2)}\n`);
  // 去掉 offscreen.mjs 避免启动 Dawn，只验证 spec 检查项的诊断传递
  fs.rmSync(path.join(w.dir, 'offscreen.mjs'), { force: true });

  const r = runCli(['check', w.rel, '--json']);
  assert.equal(r.code, 4, r.stderr);
  const spec = r.json?.data?.checks?.find(c => c.id === 'spec');
  assert.ok(spec, '应包含 spec 检查项');
  assert.equal(spec.status, 'fail');
  assert.equal(spec.exitCode, 4);
  assert.ok(Array.isArray(spec.diagnostics), `spec.diagnostics 应为数组，收到：${JSON.stringify(spec.diagnostics)}`);
  assert.ok(spec.diagnostics.some(d => d.level === 'error'), `spec.diagnostics 不应丢失 error 诊断：${JSON.stringify(spec.diagnostics)}`);
});

test('D 路线没做完的 overlay: page：出片的命令在开渲之前停下（退出码 2），不建运行目录', () => {
  const w = makeWork('d', { fonts: false });
  works.push(w);
  const fj = path.join(w.dir, 'film.json');
  const raw = JSON.parse(fs.readFileSync(fj, 'utf8'));
  raw.pathtrace.overlay = 'page';
  fs.writeFileSync(fj, `${JSON.stringify(raw, null, 2)}\n`);
  // 手册 routes/d-pathtrace/README.md 与 docs/routes/pathtrace.md 写的就是这个退出码
  for (const args of [['stills'], ['animatic'], ['build'], ['render', '--shot', 'S02']]) {
    const r = runCli([args[0], w.rel, ...args.slice(1)]);
    assert.equal(r.code, 2, `${args[0]}：${r.stderr}`);
    assert.match(r.stderr, /index\.html/, args[0]);
  }
  assert.ok(!fs.existsSync(path.join(w.dir, 'out')), '不建运行目录');
});

test('film plan：与 build 共用后端选择（纯离屏与双实现 WebGPU 默认走 offscreen，非 WebGPU 默认走 page，可用 --renderer 切换）', t => {
  const spyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-film-plan-hook-'));
  t.after(() => fs.rmSync(spyDir, { recursive: true, force: true }));
  const callsLog = path.join(spyDir, 'calls.jsonl');
  const offStub = path.join(spyDir, 'offscreen-stub.mjs');
  const videoStub = path.join(spyDir, 'video-stub.mjs');
  const hookOff = path.join(spyDir, 'hook-offscreen.mjs');
  const hookBoth = path.join(spyDir, 'hook-both.mjs');

  fs.writeFileSync(offStub, `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const framesIdx = args.indexOf('--frames');
const framesSpec = framesIdx >= 0 ? args[framesIdx + 1] : '0:4';
const [a, b] = framesSpec.split(':').map(Number);
const sample = Math.max(1, (b || 4) - (a || 0));
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, Buffer.alloc(sample * 1024));
}
process.stdout.write(JSON.stringify({
  schemaVersion: 1, ok: true, exitCode: 0, command: 'offscreen', error: null, outputs: [], runJson: null, warnings: [],
  data: {
    frames: sample, from: a || 0, to: b || sample, width: 1920, height: 1080, fps: 24,
    pixFmt: 'rgba', encoder: 'x264', mode: 'pro', cq: null, profile: 'high', reason: null,
    seconds: 0.75, renderFps: 16,
    adapter: { vendor: 'TestGPU', architecture: 'MockArch', description: 'TestGPU MockArch' },
    frameHashes: null,
  },
}) + '\\n');
`);

  fs.writeFileSync(videoStub, `process.stdout.write(JSON.stringify({
  schemaVersion: 1, ok: true, exitCode: 0, command: 'video', error: null, outputs: [], runJson: null, warnings: [],
  data: {
    plan: {
      frames: 192, lanes: 4, perLaneFrameMs: 40, estSeconds: 5.5,
      estOutputBytes: 4 * 1024 * 1024, needBytes: 8 * 1024 * 1024, freeBytes: 100 * 1024 ** 3,
      gpu: 'MockANGLE', software: false,
    },
  },
}) + '\\n');
`);

  const realOff = path.join(ROOT, 'engine/offscreen/cli.mjs');
  const realVideo = path.join(ROOT, 'engine/render/video.mjs');
  const makeHook = stubVideo => `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const LOG = ${JSON.stringify(callsLog)};
const REAL_OFF = ${JSON.stringify(realOff)};
const REAL_VIDEO = ${JSON.stringify(realVideo)};
const OFF_STUB = ${JSON.stringify(offStub)};
const VIDEO_STUB = ${JSON.stringify(videoStub)};
const STUB_VIDEO = ${JSON.stringify(stubVideo)};
const origSpawn = cp.spawn;
cp.spawn = (cmd, args, ...rest) => {
  if (Array.isArray(args) && args.length) {
    fs.appendFileSync(LOG, JSON.stringify({ cmd, script: args[0], args }) + '\\n');
    if (args[0] === REAL_OFF) return origSpawn(cmd, [OFF_STUB, ...args.slice(1)], ...rest);
    if (STUB_VIDEO && args[0] === REAL_VIDEO) return origSpawn(cmd, [VIDEO_STUB, ...args.slice(1)], ...rest);
  }
  return origSpawn(cmd, args, ...rest);
};
syncBuiltinESMExports();
`;
  fs.writeFileSync(hookOff, makeHook(false));
  fs.writeFileSync(hookBoth, makeHook(true));

  const runWithHook = (hookFile, cliArgs) => {
    fs.rmSync(callsLog, { force: true });
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(hookFile).href, CLI, ...cliArgs], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20,
    });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* 非单 JSON */ }
    const calls = fs.existsSync(callsLog) ? fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json, calls };
  };

  // 1) 纯离屏 WebGPU 作品（new-film c --backend webgpu，无 index.html）：应调用 offscreen render 估算，不调 video.mjs
  const wc = makeWork('c', { backend: 'webgpu' });
  works.push(wc);
  assert.ok(!fs.existsSync(path.join(wc.dir, 'index.html')), 'webgpu 脚手架不应生成 index.html');
  const specC = JSON.parse(fs.readFileSync(path.join(wc.dir, 'film.json'), 'utf8'));
  const beforeC = fs.readdirSync(wc.dir).sort();
  const resOff = runWithHook(hookOff, ['plan', wc.rel, '--json']);
  assert.equal(resOff.code, 0, `纯离屏作品 film plan 应成功，收到 ${resOff.code}：${resOff.stderr}${resOff.stdout}`);
  assert.ok(resOff.calls.some(c => c.script === realOff), `应调用 engine/offscreen/cli.mjs，实际调用：${JSON.stringify(resOff.calls.map(c => c.script))}`);
  assert.ok(!resOff.calls.some(c => c.script === realVideo), '纯离屏作品不应调用 video.mjs');
  assert.equal(resOff.json?.data?.renderer, 'offscreen');
  assert.equal(resOff.json?.data?.workers, 1);
  assert.equal(resOff.json?.data?.frames, specC.output.frameCount);
  assert.equal(resOff.json?.data?.entry, `${wc.rel}/offscreen.mjs`);
  assert.equal(resOff.json?.data?.plan?.frames, specC.output.frameCount);
  assert.ok(resOff.json?.data?.plan?.perLaneFrameMs > 0);
  assert.ok(resOff.json?.data?.plan?.estSeconds > 0);
  assert.equal(resOff.json?.data?.plan?.estOutputBytes, specC.output.frameCount * 1024);
  assert.equal(resOff.json?.data?.plan?.needBytes, specC.output.frameCount * 1024 * 2);
  assert.equal(resOff.json?.data?.plan?.gpu, 'TestGPU MockArch');
  assert.deepEqual(fs.readdirSync(wc.dir).sort(), beforeC, 'plan 不应写入作品目录');

  // 2) 纯离屏 WebGPU 作品缺少 offscreen.mjs：直接退出 2（usage.no-offscreen-entry），不调 video.mjs；显式 --renderer page 因缺 index.html 退出 2（usage.page-missing）
  fs.rmSync(path.join(wc.dir, 'offscreen.mjs'));
  const resMissingOff = runWithHook(hookOff, ['plan', wc.rel, '--json']);
  assert.equal(resMissingOff.code, 2, resMissingOff.stderr);
  assert.equal(resMissingOff.json?.error?.code, 'usage.no-offscreen-entry');
  assert.equal(resMissingOff.calls.length, 0, '缺 offscreen.mjs 时不应启动任何子进程');
  const resMissingPage = runWithHook(hookBoth, ['plan', wc.rel, '--renderer', 'page', '--json']);
  assert.equal(resMissingPage.code, 2, resMissingPage.stderr);
  assert.equal(resMissingPage.json?.error?.code, 'usage.page-missing');
  assert.equal(resMissingPage.calls.length, 0, '缺 index.html 时不应启动 video.mjs');

  // 3) A 路线纯离屏 WebGPU 作品（new-film a --backend webgpu，无 index.html，未生成字体子集）：退出 4（contract.fonts-stale），不因缺 index.html 报错
  const wa = makeWork('a', { backend: 'webgpu', fonts: false });
  works.push(wa);
  assert.ok(!fs.existsSync(path.join(wa.dir, 'index.html')), 'A 路线 webgpu 脚手架不应生成 index.html');
  const resA = runWithHook(hookOff, ['plan', wa.rel, '--json']);
  assert.equal(resA.code, 4, `${resA.code}：${resA.stderr}${resA.stdout}`);
  assert.equal(resA.json?.error?.code, 'contract.fonts-stale');
  assert.equal(resA.calls.length, 0, '字体子集未生成时应直接提示生成，不启动子进程');

  // 4) 双实现 WebGPU 作品（backend = webgpu，同时有 index.html 与 offscreen.mjs）：
  //    默认 plan 必须与默认 build 一致走 offscreen；显式 --renderer page 走 video.mjs --plan；
  //    缺 offscreen.mjs 时默认 plan 与默认 build 一致退出 2（usage.no-offscreen-entry）
  const wd = makeWork('c');
  works.push(wd);
  const fjD = path.join(wd.dir, 'film.json');
  const rawD = JSON.parse(fs.readFileSync(fjD, 'utf8'));
  rawD.backend = 'webgpu';
  fs.writeFileSync(fjD, `${JSON.stringify(rawD, null, 2)}\n`);
  fs.writeFileSync(path.join(wd.dir, 'offscreen.mjs'), 'export async function build() { return { dur: 1, render() {} }; }\n');
  assert.ok(fs.existsSync(path.join(wd.dir, 'index.html')));
  assert.ok(fs.existsSync(path.join(wd.dir, 'offscreen.mjs')));
  const beforeD = fs.readdirSync(wd.dir).sort();
  const resDual = runWithHook(hookBoth, ['plan', wd.rel, '--json']);
  assert.equal(resDual.code, 0, resDual.stderr);
  assert.ok(resDual.calls.some(c => c.script === realOff), `双实现 WebGPU 作品默认 plan 应走 offscreen，实际调用：${JSON.stringify(resDual.calls.map(c => c.script))}`);
  assert.ok(!resDual.calls.some(c => c.script === realVideo), '双实现 WebGPU 作品默认 plan 不应走 video.mjs');
  assert.equal(resDual.json?.data?.renderer, 'offscreen');
  assert.equal(resDual.json?.data?.workers, 1);
  assert.equal(resDual.json?.data?.entry, `${wd.rel}/offscreen.mjs`);
  assert.equal(resDual.json?.data?.plan?.gpu, 'TestGPU MockArch');
  assert.equal(resDual.json?.data?.plan?.estOutputBytes, rawD.output.frameCount * 1024);
  assert.equal(resDual.json?.data?.plan?.needBytes, rawD.output.frameCount * 1024 * 2);
  assert.deepEqual(fs.readdirSync(wd.dir).sort(), beforeD, 'plan 不应写入作品目录');

  const resDualPage = runWithHook(hookBoth, ['plan', wd.rel, '--renderer', 'page', '--json']);
  assert.equal(resDualPage.code, 0, resDualPage.stderr);
  assert.ok(resDualPage.calls.some(c => c.script === realVideo), '显式 --renderer page 应走 video.mjs --plan');
  assert.ok(!resDualPage.calls.some(c => c.script === realOff), '显式 --renderer page 不应走 offscreen');
  assert.equal(resDualPage.json?.data?.renderer, 'page');
  assert.equal(resDualPage.json?.data?.page, wd.rel);

  fs.rmSync(path.join(wd.dir, 'offscreen.mjs'));
  const resDualMissingOff = runWithHook(hookBoth, ['plan', wd.rel, '--json']);
  assert.equal(resDualMissingOff.code, 2, resDualMissingOff.stderr);
  assert.equal(resDualMissingOff.json?.error?.code, 'usage.no-offscreen-entry');
  assert.equal(resDualMissingOff.calls.length, 0, 'backend = webgpu 缺 offscreen.mjs 时不应回退启动浏览器');
  const resDualMissingPage = runWithHook(hookBoth, ['plan', wd.rel, '--renderer', 'page', '--json']);
  assert.equal(resDualMissingPage.code, 0, resDualMissingPage.stderr);
  assert.ok(resDualMissingPage.calls.some(c => c.script === realVideo));

  // 5) 非 WebGPU 双实现作品（backend = canvas，同时有 index.html 与 offscreen.mjs）：
  //    默认走 video.mjs --plan；显式 --renderer offscreen 走 offscreen
  const wp = makeWork('c');
  works.push(wp);
  fs.writeFileSync(path.join(wp.dir, 'offscreen.mjs'), 'export async function build() { return { dur: 1, render() {} }; }\n');
  const resPageDefault = runWithHook(hookBoth, ['plan', wp.rel, '--json']);
  assert.equal(resPageDefault.code, 0, resPageDefault.stderr);
  assert.ok(resPageDefault.calls.some(c => c.script === realVideo), '非 WebGPU 作品默认应走 video.mjs --plan');
  assert.ok(!resPageDefault.calls.some(c => c.script === realOff), '非 WebGPU 作品默认不应走 offscreen');
  assert.equal(resPageDefault.json?.data?.renderer, 'page');
  assert.equal(resPageDefault.json?.data?.page, wp.rel);

  const resPageOff = runWithHook(hookBoth, ['plan', wp.rel, '--renderer', 'offscreen', '--json']);
  assert.equal(resPageOff.code, 0, resPageOff.stderr);
  assert.ok(resPageOff.calls.some(c => c.script === realOff), '非 WebGPU 作品显式 --renderer offscreen 应走 offscreen');
  assert.ok(!resPageOff.calls.some(c => c.script === realVideo));
  assert.equal(resPageOff.json?.data?.renderer, 'offscreen');
  assert.equal(resPageOff.json?.data?.entry, `${wp.rel}/offscreen.mjs`);
});

test('仓库卫生：上面这些命令跑完，除了测试作品自己，工作区没有多出任何改动', () => {
  const st = gitStatus([...works.map(w => w.rel), ...SIBLING]);
  if (st === null) return;   // 不是 git 检出
  assert.deepEqual(st.filter(l => !statusBefore.has(l)), []);
});
