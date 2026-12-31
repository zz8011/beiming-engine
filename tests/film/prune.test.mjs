// film prune 与 build 结束时体积提示的契约测试（不渲染、几秒）：node --test tests/film/prune.test.mjs
//   默认预演零写入 · 含 master.mp4 的运行 / out/latest 指向的运行 / 最近 2 个完整运行默认保留 · 硬链接共用的数据释放量只算一次
//   目录边界（只认 run-id 与 out/cache/，链接不跟）· 读不到 inode / 硬链接数时标明「估算未做硬链接去重」· --help 零副作用 · C2 信封
// 夹具都放在仓库外的临时目录里（作品目录直接给绝对路径），不碰 films/；Windows 上目录链接用不需要特权的目录联接。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PRUNE_HINT_BYTES, pruneCommand, pruneHint } from '../../tools/film/commands/prune.mjs';
import { pruneNotice } from '../../tools/film/commands/build.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/film/cli.mjs');
const SPY = pathToFileURL(path.join(ROOT, 'tests/film/fixtures/fs-write-spy.mjs')).href;
const ENVELOPE_KEYS = ['schemaVersion', 'ok', 'exitCode', 'command', 'error', 'outputs', 'runJson', 'warnings', 'data'];
const COMPLETE = { outcome: 'complete', status: 'passed' };
const FAILED = { outcome: 'failed', status: 'failed', error: { code: 'qa-failed' } };

const works = [];
after(async () => { for (const d of works) await fsRetryRm(d, { recursive: true, force: true }); });

const rid = n => `202512${String(n).padStart(2, '0')}-000000-${(n * 0x9e3779b1 >>> 0).toString(16).padStart(8, '0')}`;
const exists = p => fs.existsSync(p);
// 目录链接：Windows 用不需要特权的目录联接。返回链接自己的路径
const linkDir = (target, at) => { fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir'); return at; };
const sizeOf = (...files) => files.reduce((n, f) => n + fs.statSync(f).size, 0);

// 一个临时作品目录：out/ 下要什么自己放（{ out: false } 连 out/ 都不建）。
//   run(n, { run, master, bytes })  一次运行：run.json + work/video.mp4（内容是 n），master 时再加 master.mp4；
//                                   run 是 run.json 的内容，null = 没有 run.json（可能正在跑），字符串 = 原样写（坏的 JSON）
//   cache(step, name, n)            一个步骤缓存条目 cache/<step>/<name>/manifest.json，修改时间 = 12 月 n 日（n 大的新）
//   touch(rel, n)                   把修改时间设回 12 月 n 日（往条目里加硬链接会把它刷成现在，排序就变了）
// 条目名字的字典序与新旧同向：文件系统的时间精度粗时排序也不变
function makeOut({ out: withOut = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-film-prune-')), out = path.join(dir, 'out');
  works.push(dir);
  if (withOut) fs.mkdirSync(out);
  const at = (...rel) => path.join(out, ...rel);
  const put = (rel, data) => { const p = at(rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
  const touch = (rel, n) => { const t = new Date(Date.UTC(2025, 11, n)); fs.utimesSync(at(rel), t, t); return rel; };
  const run = (n, { run: record = COMPLETE, master = false, bytes = 4096 } = {}) => {
    const id = rid(n);
    if (record !== null) put(`${id}/run.json`, typeof record === 'string' ? record : JSON.stringify(record));
    put(`${id}/work/video.mp4`, Buffer.alloc(bytes, n));
    if (master) put(`${id}/master.mp4`, Buffer.alloc(bytes, 0x5a));
    return id;
  };
  const cache = (step, name, n) => { put(`cache/${step}/${name}/manifest.json`, JSON.stringify({ step, name })); return touch(`cache/${step}/${name}`, n); };
  return { dir, out, at, put, touch, run, cache };
}

// 目录里的一切：目录、文件（大小 + 内容）、链接（指向哪里），排序后逐项比
function snapshot(root) {
  const list = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), r = path.relative(root, p);
      if (fs.lstatSync(p).isSymbolicLink()) list.push(`L ${r} -> ${fs.readlinkSync(p)}`);
      else if (e.isDirectory()) { list.push(`D ${r}`); walk(p); }
      else list.push(`F ${r} ${fs.statSync(p).size} ${fs.readFileSync(p).toString('hex')}`);
    }
  };
  walk(root);
  return list.sort();
}

const cli = (args, env = {}) => {
  const r = spawnSync(process.execPath, [CLI, 'prune', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 << 20 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 不是信封 */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
};
const call = (dir, opts = {}, deps) => pruneCommand(opts, [dir], deps);
const ids = r => r.env.data.delete.map(e => e.id);
const why = (r, id) => r.env.data.protected.find(p => p.id === id)?.reason;
// 输出里列了这一项：一行「  运行|缓存  <id>  …」
const listed = (human, id) => human.split('\n').some(l => /^ {2}(运行|缓存) {2}/.test(l) && l.includes(`  ${id}  `));

test('含 master.mp4 的运行默认不删（passed / failed / blocked / 缺 run.json 都一样）；--runs 点名再加 --apply 才删', t => {
  const states = [[COMPLETE, 'passed'], [FAILED, 'failed'], [{ outcome: 'complete', status: 'blocked' }, 'blocked'], [null, '缺 run.json']];
  const w = makeOut();
  const control = w.run(1, { run: FAILED });   // 对照：没有 master.mp4 的 failed 运行，默认清掉
  const guarded = states.map(([record], i) => w.run(3 + i, { run: record, master: true }));
  const recent = [w.run(10), w.run(11)];
  w.put('latest', `${recent[1]}\n`);
  const before = snapshot(w.dir);
  const dry = call(w.dir);
  assert.equal(dry.env.exitCode, 0, dry.human);
  assert.deepEqual(snapshot(w.dir), before, '不带 --apply 什么都不该变');
  const applied = call(w.dir, { apply: true });
  assert.equal(applied.env.exitCode, 0, applied.human);
  assert.ok(!exists(w.at(control)), '对照：不含 master.mp4 的 failed 运行该被默认清掉（没清说明保留规则判宽了）');
  for (const [i, id] of guarded.entries()) {
    const label = states[i][1];
    assert.ok(exists(w.at(id, 'master.mp4')), `${label} 的运行含 master.mp4：默认 --apply 也不该删`);
    assert.equal(why(applied, id), 'master', label);
  }
  assert.match(applied.human, /含 master\.mp4（要删用 --runs <run-id> 点名）/);
  for (const id of recent) assert.ok(exists(w.at(id, 'work/video.mp4')), '最近 2 个完整运行留着');
  // 只点名、不带 --apply：只列出来
  const listedOnly = call(w.dir, { runs: `${guarded[1]}, ${guarded[2]}` });
  assert.deepEqual(ids(listedOnly), [guarded[1], guarded[2]]);
  assert.ok(exists(w.at(guarded[1], 'master.mp4')));
  // 点名 + --apply：只删点名的
  const named = call(w.dir, { runs: `${guarded[1]},${guarded[2]}`, apply: true });
  assert.equal(named.env.exitCode, 0, named.human);
  assert.deepEqual(named.env.data.deleted.map(e => e.id), [guarded[1], guarded[2]]);
  assert.deepEqual(fs.readdirSync(w.out).sort(), [guarded[0], guarded[3], ...recent, 'latest'].sort());
  assert.ok(exists(w.at(guarded[0], 'master.mp4')) && exists(w.at(guarded[3], 'master.mp4')), '没点名的照旧留着');
  assert.ok(!exists(w.at('.lock')), '删完要放锁');
  t.diagnostic(`样本分母：含 master.mp4 的运行 ${states.length} 种 run.json 状态（${states.map(s => s[1]).join(' / ')}）`);
});

test('不带 --apply：默认预演前后文件清单完全一样（文件、目录、内容、latest），不建 .lock；输出列出每一项待删与预计释放字节', t => {
  const w = makeOut();
  w.run(1, { run: FAILED });
  w.run(2, { run: { outcome: 'interrupted', status: 'failed', error: { code: 'x' } } });
  for (const n of [10, 11, 12, 13]) w.run(n);   // 完整运行留最近 2 个：12、13 留，10、11 清
  for (const name of ['k01', 'k02', 'k03', 'k04']) w.cache('video', name, Number(name.slice(1)));
  for (const name of ['f01', 'f02', 'f03', 'f04', 'f05']) w.cache('frames', name, Number(name.slice(1)));
  w.put('latest', `${rid(13)}\n`);
  const before = snapshot(w.dir);
  const r = call(w.dir);
  assert.equal(r.env.exitCode, 0, r.human);
  assert.deepEqual(snapshot(w.dir), before, '预演不该改任何东西');
  assert.ok(!exists(w.at('.lock')), '预演不拿作品锁');
  assert.equal(fs.readFileSync(w.at('latest'), 'utf8'), `${rid(13)}\n`);
  // 默认清：不合保留规则的运行（1、2、10、11）、video 超出 KEEP = 2 的两份、frames 超出 KEEP + 1 = 3 的两份
  assert.deepEqual(ids(r), [rid(1), rid(2), rid(10), rid(11), 'cache/frames/f01', 'cache/frames/f02', 'cache/video/k01', 'cache/video/k02']);
  assert.equal(why(r, rid(12)), 'recent');
  assert.equal(why(r, rid(13)), 'latest', '既是 latest 又是最近完整运行：按最要紧的说');
  const files = [1, 2, 10, 11].flatMap(n => [w.at(rid(n), 'run.json'), w.at(rid(n), 'work/video.mp4')])
    .concat(['cache/frames/f01', 'cache/frames/f02', 'cache/video/k01', 'cache/video/k02'].map(k => w.at(k, 'manifest.json')));
  const bytes = sizeOf(...files);
  assert.equal(r.env.data.reclaim.bytes, bytes);
  assert.equal(r.env.data.reclaim.files, files.length);
  assert.equal(r.env.data.delete.reduce((n, e) => n + e.bytes, 0), bytes, '各条目的释放量加起来要等于总数');
  for (const id of ids(r)) assert.ok(listed(r.human, id), `输出要列出 ${id}`);
  assert.match(r.human, /^将删 8 项，预计释放 .*（\d+ 字节），共 \d+ 个文件（预演：没有删任何文件，加 --apply 才真删）$/m);
  assert.equal(Number(/（(\d+) 字节），共/.exec(r.human)[1]), bytes);
  // 命令行打出来的是同一段文字；--json 时 stdout 只有信封
  const c = cli([w.dir]);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.stdout.trim(), r.human);
  const j = cli([w.dir, '--json']);
  assert.equal(j.code, 0, j.stderr);
  assert.equal(j.json?.data?.reclaim?.bytes, bytes);
  assert.deepEqual(snapshot(w.dir), before, '命令行预演过两遍之后还是什么都不该变');
  t.diagnostic(`样本分母：预演 3 次（直接调用、命令行、命令行 --json），每次前后逐项比对清单 ${before.length} 条；待删 ${ids(r).length} 项 ${files.length} 个文件`);
});

test('out/latest 指向的运行永不删：它既不含 master.mp4、也不是完整运行，默认 --apply 留着；--runs 点它的名整条命令拒绝，一个文件都不动', t => {
  const w = makeOut();
  const latest = w.run(9, { run: FAILED });
  const plain = w.run(1, { run: FAILED });
  for (const name of ['k01', 'k02', 'k03']) w.cache('video', name, Number(name.slice(1)));
  w.put('latest', `${latest}\n`);
  const a = call(w.dir, { apply: true });
  assert.equal(a.env.exitCode, 0, a.human);
  assert.ok(exists(w.at(latest, 'work/video.mp4')), 'latest 指向的运行：默认 --apply 也不该删');
  assert.equal(why(a, latest), 'latest');
  assert.ok(!exists(w.at(plain)), '对照：别的 failed 运行照常清掉');
  assert.ok(!exists(w.at('cache/video/k01')), '对照：缓存照常清掉');
  for (const spare of [w.run(2, { run: FAILED }), w.run(3, { run: FAILED })]) {   // 再放一个「本该被清」的，证明点名 latest 时什么都不删
    const before = snapshot(w.dir);
    // 子命令对用法错误一律抛 FilmError（runCli 落成信封）；命令行那一层在下面单独验
    assert.throws(() => call(w.dir, { runs: latest, apply: true }), { code: 'usage.prune-latest-protected', exitCode: 2, short: 'prune-latest-protected' });
    assert.deepEqual(snapshot(w.dir), before, '拒绝了就该一个文件都不动');
    const c = cli([w.dir, '--runs', `${latest},${spare}`, '--apply', '--json']);
    assert.equal(c.code, 2);
    assert.equal(c.json.error.code, 'usage.prune-latest-protected');
    assert.ok(exists(w.at(spare, 'work/video.mp4')));
  }
  assert.ok(!exists(w.at('.lock')));
  // latest 指着的运行目录没有 run.json（readLatest 读不出它）：一样不删，点名也拒。单独一个夹具——同一个夹具里挪走指针，前一个 latest 就成了普通运行
  const d = makeOut();
  const dangling = d.run(8, { run: null }), other = d.run(1, { run: FAILED });
  d.put('latest', `${dangling}\n`);
  const kept = call(d.dir, { apply: true });
  assert.equal(kept.env.exitCode, 0, kept.human);
  assert.ok(exists(d.at(dangling, 'work/video.mp4')), 'latest 指着、缺 run.json 的运行：默认 --apply 也不该删');
  assert.equal(why(kept, dangling), 'latest');
  assert.ok(!exists(d.at(other)), '对照：别的 failed 运行照常清掉');
  const before = snapshot(d.dir);
  assert.throws(() => call(d.dir, { runs: dangling, apply: true }), { code: 'usage.prune-latest-protected', exitCode: 2 });
  assert.deepEqual(snapshot(d.dir), before, '拒绝了就该一个文件都不动');
  const c = cli([d.dir, '--runs', dangling, '--apply', '--json']);
  assert.equal(c.code, 2);
  assert.equal(c.json.error.code, 'usage.prune-latest-protected');
  t.diagnostic('样本分母：latest 指向的运行 2 种（run.json 在 / 不在）× 默认 --apply，点名 latest 被拒 3 × 直接调用 + 命令行');
});

test('latest-<kind> 指向的运行、缺 run.json 或 run.json 坏了的运行默认留着并说明原因；--runs 点名可以删', t => {
  const w = makeOut();
  const animatic = w.run(8, { run: { outcome: 'complete', status: 'rendered' } }), running = w.run(1, { run: null }), broken = w.run(2, { run: '{ 不是 json' });
  w.put('latest', `${w.run(11)}\n`);
  w.put('latest-animatic', `${animatic}\n`);
  w.put('latest-render', `${rid(9)}\n`);   // 指向不存在的运行：不算
  const a = call(w.dir, { apply: true });
  assert.equal(a.env.exitCode, 0, a.human);
  assert.equal(why(a, animatic), 'pointer');
  assert.equal(why(a, running), 'no-run-json');
  assert.equal(why(a, broken), 'no-run-json');
  for (const id of [animatic, running, broken]) assert.ok(exists(w.at(id)), id);
  assert.match(a.human, /out\/latest-<kind> 指向它（要删用 --runs <run-id> 点名）/);
  const n = call(w.dir, { runs: `${animatic},${broken}`, apply: true });
  assert.equal(n.env.exitCode, 0, n.human);
  assert.deepEqual(n.env.data.deleted.map(e => e.id), [broken, animatic]);
  assert.ok(exists(w.at(running)), '没点名的不动');
  assert.equal(why(n, running), 'no-run-json');
  t.diagnostic('样本分母：默认留着的运行 3 种（latest-animatic 指向 / 缺 run.json / run.json 坏了）+ 指向不存在运行的指针 1 个；--runs 点名删 2 个');
});

test('硬链接共用的数据释放量不重复计：两侧都在待删集只算一次；另一侧留着的，这一侧算 0，留着的数据完好', t => {
  const w = makeOut(), S = 8192;
  const both = w.run(1, { run: FAILED, bytes: S }), side = w.run(2, { run: FAILED, bytes: S }), latest = w.run(11);
  const k = Object.fromEntries(['k01', 'k02', 'k03'].map(name => [name, w.cache('video', name, Number(name.slice(1)))]));   // 每步留最新 2 份：最旧的 k01 清
  w.put('latest', `${latest}\n`);
  fs.linkSync(w.at(both, 'work/video.mp4'), w.at(k.k01, 'shared-both.bin'));      // 两侧都清
  fs.linkSync(w.at(side, 'work/video.mp4'), w.at(k.k03, 'shared-side.bin'));      // 只清运行这一侧
  fs.linkSync(w.at(latest, 'work/video.mp4'), w.at(k.k01, 'shared-latest.bin'));  // 只清缓存这一侧
  for (const name of ['k01', 'k02', 'k03']) w.touch(k[name], Number(name.slice(1)));
  for (const [key, file] of [[k.k01, 'shared-both.bin'], [k.k03, 'shared-side.bin'], [k.k01, 'shared-latest.bin']]) assert.equal(fs.statSync(w.at(key, file)).nlink, 2, `夹具要是 nlink = 2 的硬链接：${file}`);
  const r = call(w.dir);
  assert.equal(r.env.exitCode, 0, r.human);
  assert.deepEqual(ids(r), [both, side, k.k01]);
  const [bothJson, sideJson, manifest] = [w.at(both, 'run.json'), w.at(side, 'run.json'), w.at(k.k01, 'manifest.json')].map(f => fs.statSync(f).size);
  assert.equal(r.env.data.reclaim.bytes, bothJson + sideJson + manifest + S, '共用的那份只算一次');
  assert.notEqual(r.env.data.reclaim.bytes, bothJson + sideJson + manifest + 2 * S, '绝不是 2 × fileSize');
  assert.deepEqual(Object.fromEntries(r.env.data.delete.map(e => [e.id, e.bytes])), { [both]: bothJson + S, [side]: sideJson, [k.k01]: manifest }, '各条目的数加起来要等于总数，一份也不漏');
  const a = call(w.dir, { apply: true });
  assert.equal(a.env.exitCode, 0, a.human);
  assert.ok(!exists(w.at(both)) && !exists(w.at(side)) && !exists(w.at(k.k01)));
  for (const [file, byte] of [[w.at(k.k03, 'shared-side.bin'), 2], [w.at(latest, 'work/video.mp4'), 11]]) {
    assert.equal(fs.statSync(file).nlink, 1);
    assert.equal(fs.readFileSync(file).readUInt8(0), byte, '留着的那一侧数据完好');
  }
  t.diagnostic('样本分母：3 个 nlink = 2 的硬链接（两侧都清 1 个、只清一侧 2 个）');
});

test('目录边界：--apply 只动 run-id 运行目录与 out/cache/<步骤>/<键>/；其它目录、散落文件、.partial、各种链接和链接指向的东西完好无损', t => {
  const w = makeOut();
  const doomed = w.run(1, { run: FAILED }), withLink = w.run(2, { run: FAILED });   // withLink 里放了一个链接：整个运行留着
  w.put('latest', `${w.run(11)}\n`);
  for (const name of ['k01', 'k02', 'k03']) w.cache('video', name, Number(name.slice(1)));
  const keep = ['dialogue/a.wav', 'stills/s001.jpg', 'merged_work/x.mp4', 'README.txt', 'nogit.txt', 'cache/video/manifest.json', 'cache/video/new.partial/work.tmp', 'cache/old.partial/x', 'cache/x', '20251201-000000-XYZ', '20251201-000000-abc', `${rid(3)}.partial`, `${rid(4)}-extra`];
  for (const rel of keep) w.put(rel, Buffer.alloc(64, 7));
  const target = path.join(w.dir, 'elsewhere'), precious = path.join(target, 'precious.txt');
  fs.mkdirSync(target);
  fs.writeFileSync(precious, 'precious');
  const links = [linkDir(target, w.at(rid(5))), linkDir(target, w.at('cache', 'video', 'k00')), linkDir(target, w.at(withLink, 'elsewhere'))];   // 长得像运行目录、像缓存条目、在要删的运行里
  let fileLink = null;
  try { fs.symlinkSync(precious, w.at('loose-link'), 'file'); fileLink = 'loose-link'; } catch (e) { t.diagnostic(`文件符号链接建不了，这个样本不计：${e.code}`); }
  const r = call(w.dir, { apply: true });
  assert.equal(r.env.exitCode, 0, r.human);
  assert.deepEqual(r.env.data.deleted.map(e => e.id), [doomed, 'cache/video/k01'], '对照：没有链接的 failed 运行、超出 KEEP 的缓存条目照常清掉');
  for (const rel of keep) assert.equal(fs.readFileSync(w.at(rel)).length, 64, `${rel} 不该动`);
  for (const l of [...links, ...(fileLink ? [w.at(fileLink)] : [])]) assert.ok(fs.lstatSync(l).isSymbolicLink(), `${l} 该还是链接`);
  assert.equal(fs.readFileSync(precious, 'utf8'), 'precious', '链接指向的东西不该动');
  assert.deepEqual(fs.readdirSync(target), ['precious.txt']);
  assert.ok(exists(w.at(withLink, 'run.json')) && exists(w.at(withLink, 'work/video.mp4')), '要删的运行目录里有链接：整个运行留着');
  assert.equal(why(r, withLink), 'unsafe');
  assert.match(r.human, /目录里有符号链接或读不了的东西，没动/);
  assert.equal(r.env.data.untouched.filter(u => u.reason === 'symlink').length, links.length + (fileLink ? 1 : 0));
  assert.ok(!exists(w.at('.lock')));
  t.diagnostic(`样本分母：不碰的东西 ${keep.length} 个路径 + 目录链接 ${links.length} 个${fileLink ? ' + 文件链接 1 个' : ''}`);
});

test('要删的缓存条目里有链接：整个条目留着；--runs 点名含链接的运行也不删', t => {
  const w = makeOut();
  const a = w.run(1, { run: FAILED }), b = w.run(2, { run: FAILED });
  w.put('latest', `${w.run(11)}\n`);
  for (const name of ['k01', 'k02', 'k03']) w.cache('video', name, Number(name.slice(1)));
  const target = path.join(w.dir, 'elsewhere');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  linkDir(target, w.at('cache/video/k01/link'));   // k01 最旧，本该清掉
  w.touch('cache/video/k01', 1);
  linkDir(target, w.at(a, 'link'));                // 运行 a 本该清掉
  const r = call(w.dir, { apply: true });
  assert.equal(r.env.exitCode, 0, r.human);
  assert.ok(!exists(w.at(b)), '对照：没有链接的照常删');
  assert.ok(exists(w.at('cache/video/k01/manifest.json')));
  assert.deepEqual(r.env.data.protected.filter(p => p.kind === 'cache').map(p => [p.id, p.reason]), [['cache/video/k01', 'unsafe']]);
  assert.match(r.human, /保留 1 个缓存目录（目录里有符号链接或读不了的东西）：cache\/video\/k01/);
  assert.ok(exists(w.at(a, 'run.json')), '对照：里面有链接的运行留着');
  const n = call(w.dir, { runs: a, apply: true });
  assert.equal(n.env.exitCode, 0, n.human);
  assert.deepEqual(n.env.data.deleted, [], '点名里面有链接的运行：照样不删');
  assert.equal(why(n, a), 'unsafe');
  t.diagnostic('样本分母：含链接的条目 2 个（缓存条目、运行目录各 1）：默认 --apply 都留着，运行目录点名 --runs 也不删');
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep');
});

test('读不到有效的 inode / 硬链接数：明说「估算未做硬链接去重」并带 hardlinkDedup: false；stat 读不了的文件不删', t => {
  const real = p => fs.statSync(p, { bigint: true });
  const S = 8192;
  const cases = [['ino = 0', st => ({ ...st, ino: 0n })], ['nlink = 0', st => ({ ...st, nlink: 0n })], ['ino、nlink 都读不到', st => ({ ...st, ino: 0n, nlink: 0n })]];
  for (const [label, tweak] of cases) {
    const w = makeOut();
    const id = w.run(1, { run: FAILED, bytes: S });
    const k = Object.fromEntries(['k01', 'k02', 'k03'].map(name => [name, w.cache('video', name, Number(name.slice(1)))]));
    fs.linkSync(w.at(id, 'work/video.mp4'), w.at(k.k01, 'shared.bin'));
    w.touch(k.k01, 1);
    const r = call(w.dir, {}, { stat: p => tweak(real(p)) });
    assert.equal(r.env.exitCode, 0, r.human);
    assert.equal(r.env.data.reclaim.hardlinkDedup, false, label);
    assert.match(r.env.data.reclaim.hardlinkNote, /^估算未做硬链接去重/, label);
    assert.match(r.human, /^估算未做硬链接去重：/m, label);
    assert.equal(r.env.data.reclaim.bytes, sizeOf(w.at(id, 'run.json'), w.at(k.k01, 'manifest.json')) + 2 * S, `${label}：退回按文件大小相加`);
  }
  const w = makeOut();
  const id = w.run(1, { run: FAILED });
  w.put('latest', `${w.run(11)}\n`);
  const r = call(w.dir, { apply: true }, { stat: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } });
  assert.equal(r.env.exitCode, 0, r.human);
  assert.ok(exists(w.at(id, 'work/video.mp4')), '大小都读不出的文件不删');
  assert.deepEqual(r.env.data.delete, []);
  assert.ok(r.env.data.untouched.some(u => u.reason === 'stat-failed' && u.path.endsWith('run.json')));
  assert.match(r.human, /没碰的 \d+ 处（符号链接、读不了或不是普通文件）/);
  t.diagnostic(`样本分母：降级 ${cases.length} 种 + stat 抛错 1 种`);
});

test('build 结束的体积提示：超过阈值才给恰好一行、带可复制的 prune 命令；没超过、统计不出来都不给', t => {
  assert.equal(PRUNE_HINT_BYTES, 10 * 1024 ** 3);
  const w = makeOut();
  const sparse = (rel, bytes) => { const p = w.put(rel, ''); fs.truncateSync(p, bytes); return p; };   // 稀疏文件：不占盘，大小是真的
  const ctx = { outRoot: w.out, film: { dir: w.dir, relDir: 'films/demo' } };
  assert.equal(pruneHint(w.out, 'films/demo'), null, '空的 out/ 不提示');
  assert.equal(pruneHint(w.out, 'films/demo', { threshold: 1024 }), null, '没超阈值不提示');
  sparse('20251201-000000-aaaaaaaa/work/video.mp4', 10 * 1024 ** 3);
  assert.equal(pruneHint(w.out, 'films/demo'), null, '刚好 10 GiB 不算超过');
  sparse('20251201-000000-aaaaaaaa/master.mp4', 512 * 1024 ** 2);
  assert.equal(pruneHint(w.out, 'films/demo'), '提示：films/demo/out 当前约 10.5 GB（超过 10 GB），可执行 beiming film prune films/demo 预演清理（加 --apply 执行，默认保留 latest 与含 master.mp4 的运行）');
  fs.mkdirSync(w.at('cache/video/k01'), { recursive: true });
  fs.linkSync(w.at('20251201-000000-aaaaaaaa/master.mp4'), w.at('cache/video/k01/a.bin'));   // 两处共用一份：算一份
  assert.match(pruneHint(w.out, 'films/demo'), /^提示：films\/demo\/out 当前约 10\.5 GB（超过 10 GB），可执行 beiming film prune films\/demo 预演清理/m);
  assert.equal(pruneHint(w.out, 'films/demo', { threshold: 10 * 1024 ** 3 + 512 * 1024 ** 2 }), null, '硬链接去重后刚好等于阈值：不提示');
  // 只在 film build、给人看的输出、out/ 就是 <作品>/out 时给（mix / assemble / animatic 也走 buildCommand）
  const notice = pruneNotice({ json: false }, 'build', ctx);
  assert.equal(notice, pruneHint(w.out, 'films/demo'), '接进 build 的就是只读统计函数给的那一行');
  assert.equal(notice.split('\n').length, 1, '恰好一行');
  const elsewhere = makeOut();   // out/ 在别处（--out-root、镜像作品）：它自己够大，但提示里的 prune 命令清的不是它
  elsewhere.put('cache/video/k01/a.bin', Buffer.alloc(2048, 1));
  assert.match(pruneHint(elsewhere.out, 'films/demo', { threshold: 1024 }), /^提示：/);
  const quiet = [['mix', ctx, {}], ['assemble', ctx, {}], ['animatic', ctx, {}], ['build', ctx, { json: true }], ['build', { ...ctx, outRoot: elsewhere.out }, {}]];
  for (const [command, c, opts] of quiet) assert.equal(pruneNotice(opts, command, c, { threshold: 1024 }), null, `${command}${JSON.stringify(opts)}${c.outRoot !== ctx.outRoot ? '（out/ 在别处）' : ''} 不该提示`);
  // 统计不出来：不给，也不抛
  assert.equal(pruneHint(path.join(w.dir, 'nope'), 'films/demo'), null, 'out/ 不存在');
  const noOut = makeOut({ out: false });
  linkDir(w.out, noOut.out);
  assert.equal(pruneHint(noOut.out, 'films/demo'), null, 'out/ 是链接时不顺着它去统计');
  t.diagnostic(`样本分母：不给提示的情形 ${quiet.length} 种门控 + 空 / 未超 / 刚好等于 / 去重后等于 / out 不存在 / out 是链接`);
});

test('--help：零副作用（钩子记下的写操作、起的子进程都是零），文案写全保留与清理规则', () => {
  const w = makeOut();
  const spy = { NODE_OPTIONS: `--import ${SPY}`, BEIMING_FS_SPY_LOG: path.join(w.dir, 'writes.log') };
  for (const h of ['--help', '-h']) {
    const r = cli([w.dir, h, '--apply', '--runs', '../..', '--no-such'], spy);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /用法/);
    assert.match(r.stdout, /退出码/);
  }
  assert.deepEqual(fs.readdirSync(w.dir), ['out'], '--help 不该有任何文件系统写操作，也不该起子进程');
  assert.deepEqual(fs.readdirSync(w.out), []);
  const text = cli([w.dir, '--help']).stdout;
  for (const rule of ['默认只预演', 'out/latest 指向的运行——点名也删不了', '任何位置有 master.mp4', '最近 2 个完整运行', 'out/cache/<步骤>/<输入哈希>/', '留最近 2 份', 'frames 逐帧缓存留 3 份', '.partial 临时目录不碰', '符号链接一概不碰', '--runs <run-id>', '估算未做硬链接去重', '什么都不删']) {
    assert.ok(text.includes(rule), `--help 没讲规则：${rule}`);
  }
  assert.match(spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' }).stdout, /\n {2}prune <作品目录>/);
});

test('--json 是 C2 信封；用法错误与正忙也是信封，退出码按 C1', t => {
  const w = makeOut();
  const id = w.run(1, { run: FAILED }), latest = w.run(11);
  w.put('latest', `${latest}\n`);
  const ok = cli([w.dir, '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  for (const k of ENVELOPE_KEYS) assert.ok(k in ok.json, `信封缺 ${k}`);
  assert.equal(ok.json.schemaVersion, 1);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.command, 'film prune');
  assert.deepEqual(ids({ env: ok.json }), [id]);
  assert.equal(ok.json.data.mode, 'dry-run');
  const cases = [
    [['--runs', latest, '--apply'], 'usage.prune-latest-protected'],
    [['--runs', '20251201-000001-abcdef02'], 'usage.prune-run-missing'],
    [['--runs', 'a,,b'], 'usage.prune-bad-run-id'],
    [['--apply', '--no-such'], 'usage.unknown-option'],
    [['--apply', 'films/extra'], 'usage.extra-argument'],
  ];
  for (const [args, error] of cases) {
    const r = cli([w.dir, ...args, '--json']);
    assert.equal(r.code, 2, `${args.join(' ')} → ${r.code}：${r.stderr}`);
    for (const k of ENVELOPE_KEYS) assert.ok(k in r.json, `信封缺 ${k}`);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.exitCode, 2);
    assert.equal(r.json.error.code, error, args.join(' '));
  }
  const none = cli(['--json']);
  assert.equal(none.code, 2);
  assert.equal(none.json.error.code, 'usage.missing-argument');
  assert.deepEqual(fs.readdirSync(w.out).sort(), [id, latest, 'latest'].sort(), '报用法错误时不该删任何东西');
  const busyAt = makeOut();
  busyAt.put('.lock', JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), command: 'build' }));
  const busy = cli([busyAt.dir, '--apply', '--json']);
  assert.equal(busy.code, 5, busy.stderr);
  assert.equal(busy.json.error.code, 'busy.film-busy');
  assert.ok(exists(busyAt.at('.lock')), '别人的锁不该被删');
  t.diagnostic(`样本分母：用法错误 ${cases.length + 1} 种 + 正忙 1 种`);
});

test('fail-closed：--runs 的非法 ID（分隔符、..、多余字符、空白、空串）都是用法错误，一个文件都不删', t => {
  const w = makeOut();
  w.run(1, { run: FAILED });
  w.put('latest', `${w.run(11)}\n`);
  for (const name of ['k01', 'k02', 'k03']) w.cache('video', name, Number(name.slice(1)));
  const bad = [`../${rid(9)}`, `${rid(9)}/..`, `..\\${rid(9)}`, `${rid(9)}/work`, `a${path.sep}b`, 'nogit', '', ' ', `${rid(1)},`, `,${rid(1)}`, `${rid(9)}x`, `x${rid(9)}`, `${rid(1)} ${rid(2)}`, '20251201-000000-ABCDEFAB'];
  const before = snapshot(w.dir);
  for (const v of bad) {
    const r = cli([w.dir, '--runs', v, '--apply', '--json']);
    assert.equal(r.code, 2, `--runs「${v}」该是退出码 2，实际 ${r.code}`);
    assert.equal(r.json?.error?.code, 'usage.prune-bad-run-id', `--runs「${v}」`);
  }
  assert.deepEqual(snapshot(w.dir), before);
  t.diagnostic(`样本分母：非法 --runs 取值 ${bad.length} 个`);
});

test('fail-closed：作品目录或 out/ 不对——明确的错误码，不顺手建目录；作品目录本身是链接时照常处理', t => {
  const w = makeOut();
  const id = w.run(1, { run: FAILED }), latest = w.run(11);
  w.put('latest', `${latest}\n`);
  const empty = makeOut({ out: false }), linked = makeOut({ out: false });
  const realOut = path.join(linked.dir, 'real-out');
  fs.mkdirSync(realOut);
  linkDir(realOut, linked.out);   // out/ 是指向别处的链接
  fs.writeFileSync(path.join(w.dir, 'a-file'), '');
  const cases = [[path.join(w.dir, 'nope'), 'usage.film-dir-missing'], [path.join(w.dir, 'a-file'), 'usage.film-dir-missing'], [empty.dir, 'usage.prune-no-out'], [linked.dir, 'usage.prune-no-out']];
  for (const [dir, code] of cases) {
    const r = cli([dir, '--apply', '--json']);
    assert.equal(r.code, 2, `${dir} → ${r.code}：${r.stderr}`);
    assert.equal(r.json.error.code, code, dir);
  }
  assert.deepEqual(fs.readdirSync(empty.dir), [], '不该顺手建出 out/');
  assert.deepEqual(fs.readdirSync(linked.dir).sort(), ['out', 'real-out'].sort(), 'out/ 是链接时不该被换成真目录');
  assert.equal(fs.lstatSync(linked.out).isSymbolicLink(), true);
  assert.ok(exists(w.at(id, 'work/video.mp4')), '别的作品不该被动');
  // A / C 作品本体放在别处、films/<名> 是链接的布局：清的是链接里面的 out/
  const asLink = path.join(makeOut().dir, 'linked-work');
  linkDir(w.dir, asLink);
  const viaLink = cli([asLink, '--apply', '--json']);
  assert.equal(viaLink.code, 0, viaLink.stderr);
  assert.deepEqual(viaLink.json.data.deleted.map(e => e.id), [id]);
  assert.ok(!exists(w.at(id)) && exists(w.at(latest, 'work/video.mp4')), '删的是链接指向的那份 out/ 里该清的');
  t.diagnostic(`样本分母：目录不对 ${cases.length} 种 + 作品目录是链接 1 种`);
});

test('扫描之后、删除之前，待删的文件被换成了链接：不删它、不删那个条目里的 run.json，如实报错（退出码 1）；链接和它指向的东西原样留着', t => {
  const w = makeOut();
  const a = w.run(1, { run: FAILED });
  w.put(`${a}/work/other.bin`, Buffer.alloc(100, 3));
  w.put('latest', `${w.run(11)}\n`);
  const target = path.join(w.dir, 'elsewhere');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  const real = p => fs.statSync(p, { bigint: true });
  const [runJson, video, other] = ['run.json', 'work/video.mp4', 'work/other.bin'].map(r => w.at(a, r));
  const mine = [runJson, video, other], order = [];
  // a 的三个文件都扫完的那一刻（最后一个还在 stat 里，扫描不再回来），把其中一个换成目录链接。哪个先被扫到不定，所以按扫描顺序挑：
  // 优先挑排在 run.json 之后的——run.json 留到最后删，删到一半出错时它必须还在
  let victim = null;
  const stat = p => {
    if (mine.includes(p)) {
      order.push(p);
      if (order.length === mine.length) {
        victim = order.filter(f => f !== p && f !== runJson && order.indexOf(f) > order.indexOf(runJson)).at(-1) || order.find(f => f !== p && f !== runJson);
        fs.unlinkSync(victim);
        linkDir(target, victim);
      }
    }
    return real(p);
  };
  const r = call(w.dir, { apply: true }, { stat });
  assert.ok(victim && victim !== runJson, '夹具：确实换掉了一个文件');
  assert.equal(r.env.exitCode, 1, r.human);
  assert.equal(r.env.error.code, 'failure.prune-incomplete');
  assert.deepEqual(r.env.data.deleted, []);
  assert.deepEqual(r.env.data.failed.map(e => e.id), [a]);
  assert.ok(fs.lstatSync(victim).isSymbolicLink(), '被换成的链接不该被删');
  assert.ok(exists(runJson), 'run.json 留到最后删：前面出错时它还在，下次清理时规则判定不变');
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep', '链接指向的东西不该动');
  assert.match(r.human, new RegExp(`^  没删干净  ${a}  .*不是普通文件（符号链接或已变样）$`, 'm'));
  assert.ok(!exists(w.at('.lock')), '出了错也要放锁');
  t.diagnostic(`样本分母：换成链接的文件 ${path.relative(w.at(a), victim)}（扫描顺序 ${order.map(f => path.relative(w.at(a), f)).join(' → ')}）`);
});

test('删到一半有文件删不掉：别的条目照删，没删干净的说清楚，退出码 1，锁放掉，中途冒出来的文件不碰', t => {
  const w = makeOut();
  const a = w.run(1, { run: FAILED }), b = w.run(2, { run: FAILED });
  w.put('latest', `${w.run(11)}\n`);
  const real = p => fs.statSync(p, { bigint: true }), seen = [];
  // 扫描后、删除前，先扫到的那个运行目录里多出一个文件（与别的进程撞车）。先扫到的是哪个不确定：后扫到的那个当触发点
  const stat = p => {
    const which = [a, b].find(id => w.at(id, 'work/video.mp4') === p);
    if (!which) return real(p);
    const first = seen.length ? seen[0] : null;
    seen.push(which);
    if (first) fs.writeFileSync(w.at(first, 'late.txt'), 'late');
    return real(p);
  };
  const r = call(w.dir, { apply: true }, { stat });
  assert.equal(r.env.exitCode, 1, r.human);
  assert.equal(r.env.error.code, 'failure.prune-incomplete');
  assert.deepEqual(r.env.data.deleted.map(e => e.id), [seen[1]]);
  assert.deepEqual(r.env.data.failed.map(e => e.id), [seen[0]]);
  assert.equal(fs.readFileSync(w.at(seen[0], 'late.txt'), 'utf8'), 'late', '中途冒出来的文件不碰');
  assert.ok(!exists(w.at(seen[0], 'run.json')) && exists(w.at(seen[0])), '那个目录里的旧文件已删、目录因为不空留着');
  assert.ok(!exists(w.at(seen[1])));
  assert.match(r.human, new RegExp(`^删掉 1 项，释放 .*，另有 1 项没删干净$`, 'm'));
  assert.match(r.human, new RegExp(`^  没删干净  ${seen[0]}  `, 'm'));
  assert.ok(!exists(w.at('.lock')), '出了错也要放锁');
  t.diagnostic('样本分母：扫描与删除之间目录里冒出新文件 1 种；两个运行目录谁先被扫到不定，两种顺序结果相同');
});

test('--runs 点名时缓存不动：out/cache/ 里有默认会清的旧条目，也不列、不删；只删点名的运行', t => {
  const w = makeOut();
  const named = w.run(2, { run: FAILED }), other = w.run(1, { run: FAILED });
  const keys = ['k01', 'k02', 'k03'].map(name => w.cache('video', name, Number(name.slice(1))));   // 每步留最近 2 份：k01 默认会清
  const doomed = ids(call(w.dir));
  assert.deepEqual(doomed, [other, named, 'cache/video/k01'], '夹具：默认规则下两个 failed 运行与最旧的缓存都是待删项');
  const r = call(w.dir, { runs: named, apply: true });
  assert.equal(r.env.exitCode, 0, r.human);
  assert.deepEqual(r.env.data.deleted.map(e => e.id), [named], '只删点名的');
  assert.ok(!exists(w.at(named)));
  assert.ok(exists(w.at(other, 'work/video.mp4')), '没点名的运行不动');
  assert.equal(why(r, other), 'not-named');
  assert.equal(r.env.data.protected.filter(p => p.kind === 'cache').length, 0, '缓存不进保留清单：给了 --runs 就不给缓存做任何事');
  for (const key of keys) assert.ok(exists(w.at(key, 'manifest.json')), `${key} 不该动`);
  t.diagnostic(`样本分母：缓存 ${keys.length} 份 + failed 运行 2 个，默认规则下待删 ${doomed.length} 项；--runs 点名 1 个、删 ${r.env.data.deleted.length} 项`);
});

test('master.mp4 不在运行目录顶层也算：藏在 work/final/ 这样的深层子目录里，运行照样默认保留，原因还是 master', t => {
  const w = makeOut();
  const deep = w.run(3, { run: FAILED }), top = w.run(2, { run: FAILED, master: true }), control = w.run(1, { run: FAILED });
  w.put(`${deep}/work/final/master.mp4`, Buffer.alloc(64, 0x5a));
  w.put('latest', `${w.run(11)}\n`);
  const r = call(w.dir, { apply: true });
  assert.equal(r.env.exitCode, 0, r.human);
  assert.ok(exists(w.at(deep, 'work/final/master.mp4')) && exists(w.at(deep, 'run.json')), '深层有 master.mp4 的运行：默认 --apply 也不该删');
  assert.equal(why(r, deep), 'master');
  assert.ok(exists(w.at(top, 'master.mp4')));
  assert.equal(why(r, top), 'master');
  assert.ok(!exists(w.at(control)), '对照：不含 master.mp4 的 failed 运行照常清掉');
  t.diagnostic(`样本分母：master.mp4 的位置 2 处（运行目录顶层、work${path.sep}final${path.sep} 深层）+ 不含 master.mp4 的对照 1 个`);
});

test('预演不拿作品锁：out/.lock 里有别人活跃的锁（本机、pid 还在、刚刷新），不带 --apply 照常退出码 0 列出待删、锁文件不动；同一夹具带 --apply 退出码 5，什么都不删', t => {
  const w = makeOut();
  const doomed = w.run(1, { run: FAILED });
  for (const name of ['k01', 'k02', 'k03']) w.cache('video', name, Number(name.slice(1)));
  w.put('latest', `${w.run(11)}\n`);
  w.put('.lock', JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), command: 'build' }));
  const lock = w.at('.lock'), body = fs.readFileSync(lock, 'utf8'), mtime = fs.statSync(lock).mtimeMs;
  const before = snapshot(w.dir), expected = [doomed, 'cache/video/k01'];
  const dry = cli([w.dir, '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.json.data.delete.map(e => e.id), expected, '有别人的锁也照常列出待删');
  assert.equal(fs.readFileSync(lock, 'utf8'), body, '预演不该改锁文件');
  assert.equal(fs.statSync(lock).mtimeMs, mtime, '预演不该碰锁文件的修改时间');
  assert.deepEqual(snapshot(w.dir), before, '预演什么都不该改');
  const busy = cli([w.dir, '--apply', '--json']);
  assert.equal(busy.code, 5, busy.stderr);
  assert.equal(busy.json.error.code, 'busy.film-busy');
  assert.deepEqual(snapshot(w.dir), before, '正忙被拒：什么都不该删，锁文件也不该动');
  assert.ok(exists(w.at(doomed, 'work/video.mp4')) && exists(w.at('cache/video/k01/manifest.json')), '待删的运行与缓存都还在');
  assert.equal(fs.statSync(lock).mtimeMs, mtime, '别人的锁不该被刷新');
  t.diagnostic(`样本分母：活跃的他人锁 1 个（本机 pid ${process.pid}）；预演 1 次列出待删 ${expected.length} 项 + --apply 1 次，每次前后逐项比对清单 ${before.length} 条`);
});

test('指针保护认全 latest-<kind>：latest-animatic、latest-stills、latest-render 各指向一个 failed 运行，默认 --apply 三个都留着、原因都是 pointer', t => {
  const w = makeOut();
  const kinds = ['animatic', 'stills', 'render'];
  const pointed = kinds.map((kind, i) => { const id = w.run(3 + i, { run: FAILED }); w.put(`latest-${kind}`, `${id}\n`); return id; });
  const plain = w.run(1, { run: FAILED }), notKind = w.run(2, { run: FAILED });   // 对照：没有指针指向的 failed 运行照常清；latest-render2 不是 latest-<kind> 的写法，不算指针
  w.put('latest-render2', `${notKind}\n`);
  w.put('latest', `${w.run(11)}\n`);
  const r = call(w.dir, { apply: true });
  assert.equal(r.env.exitCode, 0, r.human);
  for (const id of pointed) {
    assert.ok(exists(w.at(id, 'work/video.mp4')), `${id} 该留着`);
    assert.equal(why(r, id), 'pointer');
  }
  assert.deepEqual(r.env.data.deleted.map(e => e.id), [plain, notKind], '对照：没有指针指向的 failed 运行照常清掉');
  t.diagnostic(`样本分母：指针 ${kinds.length} 个（${kinds.map(k => `latest-${k}`).join(' / ')}）各指向 1 个 failed 运行 + 对照 2 个（没有指针指向、指针名不是 latest-<kind>）`);
});
