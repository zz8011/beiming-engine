// tools/film 的库单元测试（不渲染、不启动浏览器，秒级）：node --test tests/film/lib.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs, parseFrames, parseSize, parseTimes } from '../../tools/film/lib/args.mjs';
import { EXIT, FilmError } from '../../tools/film/lib/exit.mjs';
import { contactPlan } from '../../tools/film/lib/deliver.mjs';
import { RUN_ID_RE, createRunDir, acquireLock, setLatest, readLatest, listRuns } from '../../tools/film/lib/rundir.mjs';
import { Legacy } from '../../tools/film/lib/legacy.mjs';
import * as cache from '../../tools/film/lib/cache.mjs';
import { rebuildCommand, resolveProfile, framesAt, BUILTIN } from '../../tools/film/lib/profiles.mjs';
import { parseFilm, shotsAt, cutsOf, normalizeRoute, resolveRenderer } from '../../tools/film/lib/spec.mjs';
import { gateStatus as rawGateStatus, assertFinalAllowed as rawAssertFinalAllowed, passes, reviewProblems, buildRecord, writeRecord, recordWaivers, sourceOf, repoRelIfInside, timingSnapshot, filmView, useBuiltinReviewLib } from '../../tools/film/lib/gates.mjs';
import { reviewCommand } from '../../tools/film/commands/review.mjs';
import { summarize } from '../../tools/film/commands/build.mjs';
import { imageSize, encoderInfo, clickTrack, timecode, framemd5 } from '../../tools/film/lib/media.mjs';
import { rerunCommand, touchedSince } from '../../tools/film/lib/session.mjs';
import { ROOT, cleanupTestRoot } from './helpers.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const gateStatus = film => rawGateStatus(film, { deliveryMode: 'review' });
const assertFinalAllowed = (film, status) => rawAssertFinalAllowed(film, status, { deliveryMode: 'review' });

// makeWork 建在 FILM_TEST_ROOT（默认系统临时目录下的 beiming-film-tests-<pid>）：跑完把这个目录一并删掉
after(cleanupTestRoot);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'film-lib-'));
// code 写短名（'film-busy'）或带前缀的全名（'busy.film-busy'）都行
const codeOk = (e, code) => !code || e.code === code || e.short === code;
const throwsCode = (fn, exitCode, code) => assert.throws(fn, e => e instanceof FilmError && e.exitCode === exitCode && codeOk(e, code));
const rejectsCode = (p, exitCode, code) => assert.rejects(p, e => e instanceof FilmError && e.exitCode === exitCode && codeOk(e, code));

test('参数：未知选项、开关带值、整数范围、枚举、列表都按用法错误（退出码 2）', () => {
  const spec = { positionals: [{ name: '作品目录', required: true }], options: {
    '--json': { type: 'bool' }, '--workers': { type: 'int', min: 1, max: 8 }, '--gpu': { type: 'enum', values: ['required', 'any'] },
    '--waive': { type: 'list', values: ['look', 'animatic'] }, '--no-cache': { type: 'bool' } } };
  const r = parseArgs(['films/x', '--workers=3', '--waive', 'look', '--waive', 'look,animatic', '--no-cache'], spec);
  assert.deepEqual(r.positionals, ['films/x']);
  assert.equal(r.opts.workers, 3);
  assert.deepEqual(r.opts.waive, ['look', 'animatic']);
  assert.equal(r.opts.noCache, true);
  throwsCode(() => parseArgs(['films/x', '--bogus'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '--json=1'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '--workers', '0'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '--workers', '2.5'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '--gpu', 'maybe'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '--waive', 'final'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '--workers'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs([], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['a', 'b'], spec), EXIT.USAGE);
  throwsCode(() => parseArgs(['films/x', '-x'], spec), EXIT.USAGE);
});

test('帧段：半开区间、步长、组合、越界与步长 0', () => {
  assert.deepEqual(parseFrames('72:76', 240), [72, 73, 74, 75]);
  assert.deepEqual(parseFrames('0:240:60', 240), [0, 60, 120, 180]);
  assert.deepEqual(parseFrames('0:2,5,1', 240), [0, 1, 5]);
  throwsCode(() => parseFrames('240', 240), EXIT.USAGE);
  throwsCode(() => parseFrames('10:5', 240), EXIT.USAGE);
  throwsCode(() => parseFrames('0:10:0', 240), EXIT.USAGE);
  throwsCode(() => parseFrames('a:b', 240), EXIT.USAGE);
  assert.deepEqual(parseTimes('0,1.5,9.99', 24, 240), [0, 36, 239]);
  assert.deepEqual(parseSize('1920x1080'), [1920, 1080]);
  throwsCode(() => parseSize('1921x1080'), EXIT.USAGE);
});

test('联系表取帧：24 fps × 240 帧每 12 帧一格（0.5 秒）含片尾；切点前 3 后 3', () => {
  const p = contactPlan({ frames: 240, fps: 24, cuts: [72, 120] });
  assert.equal(p.overview.length, 21);
  assert.deepEqual(p.overview.slice(0, 3), [0, 12, 24]);
  assert.equal(p.overview.at(-1), 239);
  assert.deepEqual(p.strips.map(s => s.frames), [[69, 70, 71, 72, 73, 74], [117, 118, 119, 120, 121, 122]]);
  const short = contactPlan({ frames: 72, fps: 24, cuts: [] });
  assert.ok(short.overview.length >= 12 && short.overview.length <= 24, `72 帧取 ${short.overview.length} 格`);
  const v = contactPlan({ frames: 360, fps: 30, cuts: [0, 359] });
  assert.equal(v.overview[1] - v.overview[0], 30);
  assert.deepEqual(v.strips[0].frames, [0, 1, 2]);
});

test('运行目录：run-id 格式、同秒不重名、latest 指针、作品锁（同机活进程退出码 5，死进程接管）', () => {
  const root = tmp();
  try {
    const d = new Date('2026-11-10T01:02:03Z');
    const a = createRunDir(root, d), b = createRunDir(root, d);
    assert.match(a.id, RUN_ID_RE);
    assert.notEqual(a.id, b.id);
    // 同一秒重名时顺延一秒，不加后缀：作品描述包（state.js）与 QA 门都只认 YYYYMMDD-HHMMSS-<短提交>[-dirty]
    const C4 = /^\d{8}-\d{6}-(?:[0-9a-f]{7,40}|nogit)(-dirty)?$/;
    assert.match(a.id, C4);
    assert.match(b.id, C4);
    assert.ok(a.id.startsWith('20261110-010203-') && b.id.startsWith('20261110-010204-'), `${a.id} ${b.id}`);
    assert.ok(fs.existsSync(a.work) && fs.existsSync(a.logs));
    fs.writeFileSync(path.join(a.dir, 'run.json'), '{"kind":"build"}');
    setLatest(root, 'build', a.id);
    assert.equal(readLatest(root, 'build'), a.id);
    assert.equal(fs.readFileSync(path.join(root, 'latest'), 'utf8').trim(), a.id);
    assert.equal(listRuns(root).length, 2);
    const lock = acquireLock(root, { command: 'test' });
    throwsCode(() => acquireLock(root, { command: 'test2' }), EXIT.BUSY, 'film-busy');
    lock.release();
    fs.writeFileSync(path.join(root, '.lock'), JSON.stringify({ pid: 2 ** 30, host: os.hostname(), startedAt: 'x' }));
    const warnings = [];
    acquireLock(root, { command: 'test3' }, warnings).release();
    assert.equal(warnings[0].code, 'stale-lock');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('旧位置工作区：登记前不存在的删掉、原有的按备份还原（内容一致时不动）', () => {
  const root = tmp();
  try {
    const keep = path.join(root, 'film', 'events.json'), fresh = path.join(root, 'film', 'out', 'mix.wav');
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.writeFileSync(keep, 'original');
    const L = new Legacy(path.join(root, 'backup'));
    const src = path.join(root, 'src.json');
    fs.writeFileSync(src, 'temporary');
    L.place(keep, src);
    L.protect(fresh);
    fs.mkdirSync(path.dirname(fresh), { recursive: true });
    fs.writeFileSync(fresh, 'wav');
    assert.equal(fs.readFileSync(keep, 'utf8'), 'temporary');
    const done = L.restore();
    assert.equal(fs.readFileSync(keep, 'utf8'), 'original');
    assert.ok(!fs.existsSync(fresh));
    assert.ok(!fs.existsSync(path.dirname(fresh)), '登记时不存在的 out/ 也一并删掉');
    assert.deepEqual(done.map(x => x.action).sort(), ['removed', 'restored']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('旧位置工作区：旧位置是硬链接（《北冥》的 out/mix.wav 链到上次运行与缓存）时，脚本原地覆写不会改到另一头', () => {
  const root = tmp();
  try {
    const cached = path.join(root, 'cache', 'mix.wav'), legacy = path.join(root, 'out', 'mix.wav');
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(cached, 'run-1 mix');
    fs.linkSync(cached, legacy);
    const L = new Legacy(path.join(root, 'backup'));
    L.protect(legacy);
    assert.equal(fs.statSync(legacy).nlink, 1, '登记后旧位置是独立的一份');
    fs.writeFileSync(legacy, 'run-2 mix');  // 与 soundfile 一样按截断方式原地写
    assert.equal(fs.readFileSync(cached, 'utf8'), 'run-1 mix', '上次运行与缓存里的混音不能被改');
    L.restore();
    assert.equal(fs.readFileSync(legacy, 'utf8'), 'run-1 mix');
    assert.deepEqual(fs.readdirSync(path.dirname(legacy)), ['mix.wav'], '不留临时文件');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('步骤缓存：存入、命中、文件缺失或大小不对就不命中、每步只留 2 份', () => {
  const root = tmp();
  try {
    const run = path.join(root, 'run1');
    fs.mkdirSync(path.join(run, 'work'), { recursive: true });
    fs.writeFileSync(path.join(run, 'work', 'video.mp4'), 'v1');
    cache.store(root, 'video', 'k1', run, ['work/video.mp4'], { gpu: 'x' }, 'run1');
    const hit = cache.lookup(root, 'video', 'k1');
    assert.equal(hit.runId, 'run1');
    const run2 = path.join(root, 'run2');
    assert.deepEqual(cache.restore(hit, run2), { gpu: 'x' });
    assert.equal(fs.readFileSync(path.join(run2, 'work', 'video.mp4'), 'utf8'), 'v1');
    assert.equal(cache.lookup(root, 'video', 'nope'), null);
    fs.writeFileSync(path.join(root, 'cache', 'video', 'k1', 'work', 'video.mp4'), 'changed size');
    assert.equal(cache.lookup(root, 'video', 'k1'), null);
    for (const k of ['k2', 'k3', 'k4']) cache.store(root, 'video', k, run, ['work/video.mp4'], {}, 'run1');
    assert.equal(fs.readdirSync(path.join(root, 'cache', 'video')).length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('交付档位：D07 内置值、--profile 覆盖、v1 作品按画幅对号、不认识的档位是用法错误、帧率换算', () => {
  const film = { width: 1920, height: 1080, fps: 24, frameCount: 72, profileId: null };
  const w = [];
  assert.equal(resolveProfile(film, {}, w).id, 'web-1080p24');
  assert.equal(BUILTIN['broadcast-1080p25'].lufs, -23);
  assert.equal(BUILTIN['vertical-1080x1920-30'].height, 1920);
  const odd = resolveProfile({ ...film, height: 1040 }, {}, []);
  assert.equal(odd.custom, true);
  assert.equal(resolveProfile({ ...film, height: 1040 }, { override: 'beiming-1040p24' }, []).height, 1040);
  throwsCode(() => resolveProfile(film, { override: 'web-999p' }, []), EXIT.USAGE, 'profile-unknown');
  const sized = resolveProfile(film, { size: [640, 360] }, []);
  assert.equal(sized.width, 640);
  assert.equal(framesAt({ fps: 24, frameCount: 72 }, 30, []), 90);
});

test('作品描述：v1 自动换算帧数、v2 读 output、坏镜头表只告警、占位符与坏路线报错', () => {
  const dir = path.join(ROOT, 'routes/c-style/template');
  const v1 = parseFilm({ route: 'c', title: '墨', dur: 3, fps: 24, size: [1920, 1080] }, { dir });
  assert.equal(v1.frameCount, 72);
  assert.equal(v1.audio.mode, 'script');
  const v2 = parseFilm({ schemaVersion: 2, route: 'c', title: '墨', output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
    shots: [{ id: 'S1', in: 0, out: 48 }, { id: 'S2', in: 48, out: 96 }], events: [{ id: 'hit', frame: 50 }], audio: { mode: 'none' } }, { dir });
  assert.deepEqual(cutsOf(v2.shots), [48]);
  assert.deepEqual(shotsAt(v2, 30).map(s => [s.in, s.out]), [[0, 60], [60, 120]]);
  const gap = parseFilm({ route: 'c', title: '墨', dur: 3, fps: 24, size: [1920, 1080], shots: [{ id: 'S1', in: 0, out: 30 }, { id: 'S2', in: 40, out: 72 }] }, { dir });
  assert.ok(gap.warnings.some(x => x.code === 'shots-unusable'));
  throwsCode(() => parseFilm({ route: 'c', title: '{{TITLE}}', dur: 3, fps: 24, size: [1920, 1080] }, { dir }), EXIT.CONTRACT, 'film-json-invalid');
  throwsCode(() => parseFilm({ route: 'x', title: 't', dur: 3, fps: 24, size: [1920, 1080] }, { dir }), EXIT.CONTRACT);
  throwsCode(() => parseFilm({ route: 'c', title: 't', dur: 3, fps: 24, size: [1921, 1080] }, { dir }), EXIT.CONTRACT);
  assert.deepEqual(normalizeRoute('beiming'), { id: 'a', legacy: true });
  assert.deepEqual(normalizeRoute('c-style'), { id: 'c', legacy: false });
});

test('闸门（内置实现，与 engine/production/review.js 同格式）：没有记录拒绝终渲；agent 记录与内部豁免说明不放行；用户豁免与用户认可放行；改切点后预演认可失效', async () => {
  const dir = tmp();
  useBuiltinReviewLib();
  try {
    const raw = { schemaVersion: 2, output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 }, shots: [{ id: 'S1', in: 0, out: 48 }, { id: 'S2', in: 48, out: 96 }], events: [] };
    const film = { dir, relDir: 'films/t', id: 't', raw, fps: 24, frameCount: 96, gates: { look: 'required', animatic: 'required', final: 'required' } };
    fs.writeFileSync(path.join(dir, 'seen.jpg'), 'jpg');
    throwsCode(() => assertFinalAllowed(film, { look: { required: true, state: 'missing', invalid: [], comments: 0 }, animatic: { required: true, state: 'missing', invalid: [], comments: 0 } }), EXIT.CONTRACT, 'gate-blocked');
    await assert.rejects(async () => assertFinalAllowed(film, await gateStatus(film)), e => e.short === 'gate-blocked');
    // agent 自己写的 approve：校验不过，不写盘
    const fake = await buildRecord(film, { gate: 'look', decision: 'approve', reviewer: { kind: 'ai', name: 'agent' }, quote: '我觉得可以', source: sourceOf('自评'), reviewed: [path.join(dir, 'seen.jpg')] });
    await rejectsCode(writeRecord(film, fake), EXIT.CONTRACT, 'review-invalid');
    // 占位符原话无效
    const ph = await buildRecord(film, { gate: 'look', decision: 'approve', reviewer: { kind: 'human', name: '用户' }, quote: '<用户原话>', source: sourceOf('会话'), reviewed: [path.join(dir, 'seen.jpg')] });
    await rejectsCode(writeRecord(film, ph), EXIT.CONTRACT, 'review-invalid');
    // 没有原话的豁免只记 comment，不放行
    const internal = await recordWaivers(film, ['look', 'animatic'], { reason: '自检' });
    assert.equal(internal.kind, 'internal');
    let st = await gateStatus(film);
    assert.equal(st.look.state, 'missing');
    assert.equal(st.look.comments, 1);
    assert.equal(passes(st.look), false);
    await assert.rejects(async () => assertFinalAllowed(film, st), e => /只有 agent 的记录（不放行）/.test(e.message));
    // 用户认可 look、用户豁免 animatic → 放行
    const lookNow = new Date('2026-11-10T10:00:00Z');
    const look = await buildRecord(film, { gate: 'look', decision: 'approve', reviewer: { kind: 'human', name: '用户' }, quote: '这版可以', source: sourceOf('会话第 3 条', {}, lookNow), reviewed: [path.join(dir, 'seen.jpg')] }, { now: lookNow });
    assert.deepEqual(reviewProblems(look, { filmId: 't' }), []);
    assert.equal(look.reviewed[0].path, 'seen.jpg');
    await writeRecord(film, look);
    await recordWaivers(film, ['animatic'], { reason: '用户说不看预演', quote: '动态预览不用给我看了', source: '会话第 5 条' });
    st = await gateStatus(film);
    const ok = assertFinalAllowed(film, st);
    assert.deepEqual(ok.map(x => x.state), ['approved', 'waived']);
    // 预演认可冻结镜头表：改切点后失效
    const anim = await buildRecord(film, { gate: 'animatic', decision: 'approve', reviewer: { kind: 'human', name: '用户' }, quote: '节奏可以', source: sourceOf('会话第 6 条'), reviewed: [path.join(dir, 'seen.jpg')] }, { now: new Date(Date.now() + 1000) });
    assert.equal(anim.timing.timingSha256, timingSnapshot(filmView(film)).timingSha256);
    await writeRecord(film, anim);
    assert.equal((await gateStatus(film)).animatic.state, 'approved');
    const moved = { ...film, raw: { ...raw, shots: [{ id: 'S1', in: 0, out: 40 }, { id: 'S2', in: 40, out: 96 }] } };
    assert.equal((await gateStatus(moved)).animatic.state, 'stale');
    // 用户要求修改 → 拒绝终渲
    const rej = await buildRecord(film, { gate: 'look', decision: 'reject', reviewer: { kind: 'human', name: '用户' }, quote: '雾再淡一点', source: sourceOf('会话第 7 条') }, { now: new Date(Date.now() + 2000) });
    await writeRecord(film, rej);
    await assert.rejects(async () => assertFinalAllowed(film, await gateStatus(film)), e => e.short === 'gate-blocked' && /用户要求修改/.test(e.message));
    // final 不能豁免；文件名按 <闸>-<日期>[-n].json
    assert.ok(reviewProblems({ ...look, gate: 'final', decision: 'waive' }).some(p => /final 不能豁免/.test(p)));
    assert.ok(fs.readdirSync(path.join(dir, 'review')).every(n => /^(look|animatic)-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/.test(n)));
    throwsCode(() => sourceOf('会话', { kind: 'telepathy' }), EXIT.USAGE);
    assert.equal(sourceOf(path.join(ROOT, 'films/x/review/note.md')).ref, 'films/x/review/note.md', '记录随作品提交，不能写进本机目录');
    assert.equal(sourceOf('微信/群里说的').ref, '微信/群里说的');
    throwsCode(() => sourceOf('会话', { at: '昨天' }), EXIT.USAGE);
  } finally {
    useBuiltinReviewLib(false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sourceOf 与 --style-ref（P2-1）：非文件 /... 不误改；真实仓内文件转相对路径；仓外或越界符号链接 fail-closed 拒绝落盘', async () => {
  const outer = tmp();
  const fakeRoot = tmp();
  const filmDir = tmp();
  const outerFile = path.join(outer, 'secret-note.md');
  const innerFile = path.join(fakeRoot, 'media', 'style.png');
  fs.mkdirSync(path.dirname(innerFile), { recursive: true });
  fs.writeFileSync(outerFile, 'note');
  fs.writeFileSync(innerFile, 'png');
  fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify({
    schemaVersion: 2, id: 't-style', title: 'T', route: 'c', backend: 'page',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 },
    shots: [{ id: 'S1', in: 0, out: 48 }], events: [],
  }));
  const linkEscape = path.join(fakeRoot, 'media', 'escape.png');
  const canLink = (() => {
    if (process.platform === 'win32') return false;
    try { fs.symlinkSync(outerFile, linkEscape); return true; } catch { return false; }
  })();
  try {
    // 非文件出处不得被改写成 ../../wechat/group
    assert.equal(sourceOf('/wechat/group', { kind: 'session' }).ref, '/wechat/group');
    assert.equal(sourceOf('/chat/room/2026-12-23', { kind: 'chat' }).ref, '/chat/room/2026-12-23');
    // 真实存在的仓内文件转 POSIX 仓内相对路径
    assert.equal(sourceOf(path.join(ROOT, 'package.json')).ref, 'package.json');
    // 真实存在的仓外文件：fail-closed 抛 EXIT.USAGE，且错误不泄漏宿主机父目录
    assert.throws(
      () => sourceOf(outerFile),
      e => e instanceof FilmError && e.exitCode === EXIT.USAGE && e.short === 'source-outside-repo' && !e.message.includes(outer),
    );
    // repoRelIfInside：仓内真文件返回相对路径；根本身、不存在、仓外、越界符号链接返回 null
    assert.equal(repoRelIfInside(innerFile, fakeRoot), 'media/style.png');
    assert.equal(repoRelIfInside(fakeRoot, fakeRoot), null);
    assert.equal(repoRelIfInside(path.join(fakeRoot, 'missing.png'), fakeRoot), null);
    assert.equal(repoRelIfInside(outerFile, fakeRoot), null);
    if (canLink) assert.equal(repoRelIfInside(linkEscape, fakeRoot), null);
    // reviewCommand --style-ref 指向仓外文件时 fail-closed，不写任何 review 记录
    await rejectsCode(
      reviewCommand({ quote: '这版终渲可以', source: '会话第 9 条', reviewer: '用户', styleRef: outerFile }, ['approve', 'final', filmDir]),
      EXIT.USAGE,
    );
    assert.equal(fs.existsSync(path.join(filmDir, 'review')), false, '被拒绝时不得写入审片记录');
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
    fs.rmSync(fakeRoot, { recursive: true, force: true });
    fs.rmSync(filmDir, { recursive: true, force: true });
  }
});

test('媒体小工具：PNG / JPEG 尺寸、时间码、提示音 WAV、复现命令的引号', () => {
  const dir = tmp();
  try {
    const wav = path.join(dir, 'c.wav');
    clickTrack({ file: wav, frames: 48, fps: 24, marks: [{ frame: 12, kind: 'event' }, { frame: 24, kind: 'cut' }] });
    const b = fs.readFileSync(wav);
    assert.equal(b.toString('ascii', 0, 4), 'RIFF');
    assert.equal(b.length, 44 + 2 * 48000 * 2 * 2);
    assert.equal(timecode(25, 24), '00:00:01:01');
    const ff = process.env.FFMPEG || 'ffmpeg';
    if (spawnSync(ff, ['-version']).status === 0) {
      const png = path.join(dir, 'a.png'), jpg = path.join(dir, 'a.jpg'), mp4 = path.join(dir, 'a.mp4');
      spawnSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180', '-frames:v', '1', png]);
      spawnSync(ff, ['-v', 'error', '-i', png, jpg]);
      assert.deepEqual(imageSize(png), { width: 320, height: 180 });
      assert.deepEqual(imageSize(jpg), { width: 320, height: 180 });
      spawnSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24', '-frames:v', '24', '-c:v', 'libx264', '-crf', '20', mp4]);
      assert.match(encoderInfo(mp4) || '', /^libx264 core \d+ · crf 20/);
    }
    assert.equal(rerunCommand(['build', 'films/x', '--reason', "用户说'不看'"]), `node tools/film/cli.mjs build films/x --reason '用户说'\\''不看'\\'''`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('framemd5：超过 5000 帧（>400 KB）不被 exec stdout 尾部截断，且清理临时文件', async () => {
  let outFile = null;
  const fakeExec = async (_bin, args) => {
    outFile = args.at(-1);
    const lines = ['#tb 0: 1/24'];
    for (let i = 0; i < 6000; i++) lines.push(`0, ${i}, ${i}, 1, 3110400, ${String(i).padStart(32, 'a')}`);
    fs.writeFileSync(outFile, `${lines.join('\n')}\n`);
    return { code: 0, stdout: '', stderr: '', seconds: 0 };
  };
  const hashes = await framemd5(fakeExec, 'dummy.mp4');
  assert.equal(hashes.length, 6000);
  assert.equal(hashes[0], 'a'.repeat(31) + '0');
  assert.equal(hashes[5999], 'a'.repeat(28) + '5999');
  assert.equal(fs.existsSync(outFile), false, '临时 framemd5 文件必须清理');
});

test('取帧按色彩标记精确换算：BT.709 有限范围的中性灰 128 读回 128（默认换算会读成 126）', async () => {
  const ff = process.env.FFMPEG || 'ffmpeg';
  if (spawnSync(ff, ['-version']).status !== 0) return;
  const { extractFrames, rgbDecode } = await import('../../tools/film/lib/media.mjs');
  const { exec } = await import('../../tools/film/lib/proc.mjs');
  const dir = tmp();
  try {
    const png = path.join(dir, 'g.png'), mp4 = path.join(dir, 'g.mp4');
    spawnSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x808080:s=64x64,format=rgb24', '-frames:v', '1', png]);
    spawnSync(ff, ['-v', 'error', '-i', png, '-vf', 'scale=in_range=full:in_color_matrix=bt601:out_range=limited:out_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=yuv420p',
      '-c:v', 'libx264', '-qp', '0', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', mp4]);
    assert.match(rgbDecode({ range: 'tv', space: 'bt709' }), /in_range=tv:in_color_matrix=bt709/);
    const got = await extractFrames(exec, mp4, [0], path.join(dir, 'f'));
    const raw = spawnSync(ff, ['-v', 'error', '-i', got.get(0), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout;
    assert.deepEqual([...raw.subarray(0, 3)], [128, 128, 128]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('底座接线：错误码按退出码补前缀；AIGC 标识参数；预检项按路线与步骤；QA 的命令行；《北冥》旧参数 --4k', async () => {
  const { prefixed } = await import('../../tools/film/lib/exit.mjs');
  assert.equal(prefixed(2, 'film-dir-missing'), 'usage.film-dir-missing');
  assert.equal(prefixed(4, 'gate-blocked'), 'contract.gate-blocked');
  assert.equal(prefixed(3, 'r3d-missing'), 'env.r3d-missing');
  assert.equal(prefixed(5, 'film-busy'), 'busy.film-busy');
  assert.equal(prefixed(124, 'stalled'), 'timeout.stalled');
  assert.equal(prefixed(130, 'interrupted'), 'signal.sigint');
  assert.equal(prefixed(1, 'step-failed'), 'failure.step-failed');
  assert.equal(prefixed(4, 'contract.x'), 'contract.x', '已带前缀的原样返回');
  const e = new FilmError(4, 'qa-failed', 'QA 不过', '看报告');
  assert.equal(e.code, 'contract.qa-failed');
  assert.equal(e.short, 'qa-failed');
  assert.equal(e.exitCode, 4);

  const { aigcLabel } = await import('../../tools/film/lib/deliver.mjs');
  const { parseImplicitLabel } = await import('../../core/foundation/aigc.mjs');
  const ctx = aigc => ({ film: { id: 'chendu', raw: { aigc } }, run: { id: '20261110-120000-abcdef12' } });
  assert.equal(aigcLabel(ctx({ contains: false })), null);
  assert.equal(aigcLabel(ctx(undefined)), null);
  const L = aigcLabel(ctx({ contains: true, kinds: ['visual', 'voice'], tools: ['Midjourney V8'] }));
  assert.equal(L.args[0], '-metadata');
  assert.ok(L.args[1].startsWith('comment=AIGC{'));
  const parsed = parseImplicitLabel(L.comment);
  assert.ok(parsed.ok, parsed.problems.join('；'));
  assert.equal(parsed.fields.ProduceID, 'chendu@20261110-120000-abcdef12');
  assert.equal(parsed.fields.ContentProducer, '北冥引擎 Beiming Engine');
  assert.match(parsed.statement, /含 AI 生成画面；配音为 AI 合成（生成工具：Midjourney V8）/);
  assert.deepEqual(aigcLabel(ctx({ contains: true, kinds: ['bogus'] })).kinds, ['visual'], '不认识的类别按 visual');

  const { preflightNeeds } = await import('../../tools/film/lib/session.mjs');
  const fctx = (route, kind, audio, extra = {}) => ({ kind, audio, film: { route, cuecheck: null, ...extra } });
  const muxNode = fs.existsSync(path.join(ROOT, 'engine/render/lib/mux.mjs'));
  const a = preflightNeeds(fctx('a', 'build', { mode: 'script', path: 'x/sound.py' }));
  for (const n of ['ffmpeg', 'python', 'browser', 'python:audio']) assert.ok(a.includes(n), `A 出片要 ${n}`);
  assert.equal(a.includes('sh'), !muxNode, '没有 Node 封装时才要 sh');
  assert.ok(!a.includes('r3d'));
  const st = preflightNeeds(fctx('c', 'stills', { mode: 'script', path: 'x/mix.py' }));
  assert.ok(!st.includes('python:audio') && !st.includes('sh'), '静帧不跑声音、不封装');
  assert.ok(preflightNeeds(fctx('a', 'build', { mode: 'script', path: 'audio/build.sh' })).includes('sh'), '.sh 声音脚本要 sh');
  const b = preflightNeeds(fctx('b', 'build', { mode: 'native' }));
  assert.ok(b.includes('r3d') && b.includes('python:audio'));

  const { qaArgs } = await import('../../tools/film/lib/qa.mjs');
  const q = qaArgs({ master: '/r/master.mp4', film: { dir: '/f' }, profile: { id: 'web-1080p24' }, runDir: '/r', pageDir: '/f' });
  assert.deepEqual(q.slice(0, 2), ['report', '/r/master.mp4']);
  assert.equal(q[q.indexOf('--out') + 1], path.join('/r', 'qa'));
  assert.equal(q[q.indexOf('--page') + 1], '/f');
  assert.equal(q[q.indexOf('--profile') + 1], 'web-1080p24');
  assert.ok(!qaArgs({ master: 'm', film: { dir: '/f' }, profile: { id: 'custom', custom: true }, runDir: '/r' }).includes('--profile'), '自定义画幅不传档位');

  const { mapLegacyArgs } = await import('../../tools/film/beiming.mjs');
  assert.deepEqual(mapLegacyArgs(['--4k', '--json']), ['--uhd', '--json']);
  assert.deepEqual(mapLegacyArgs(['--', '--4k']), ['--', '--4k'], '-- 之后不动');
});

test('机器 QA 通过但有字拿不准：把是哪条字、哪一帧带给终端，别的「注意」只报条数', async () => {
  const { runQa } = await import('../../tools/film/lib/qa.mjs');
  const dir = tmp(), message = '「归帆」第 60 帧像这行字，但「帆」没完全对上（相似度 0.97）：请人看一眼';
  const warn = (id, text) => ({ id, status: 'warn', findings: [{ status: 'warn', message: text }] });
  const run = checks => runQa({ master: path.join(dir, 'master.mp4'), film: { dir, relDir: 'films/x' }, profile: { id: 'web-1080p24' }, runDir: dir,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ ok: true, checks }), stderr: '' }) });
  try {
    const r = await run([warn('texts.glyphs', message), warn('texts.duration', '停留偏短')]);
    assert.deepEqual([r.message, r.look], ['QA 通过：2 项（注意 2 项）', [message]]);
    assert.deepEqual((await run([{ id: 'texts.glyphs', status: 'pass' }])).look, []);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('机器 QA 没过：只说真正拦下的那条和它的改法，排在前面的提醒不顶替', async () => {
  const { runQa } = await import('../../tools/film/lib/qa.mjs');
  const dir = tmp(), run = checks => runQa({ master: path.join(dir, 'master.mp4'), film: { dir, relDir: 'films/x' }, profile: { id: 'web-1080p24' }, runDir: dir,
    exec: async () => ({ code: 4, stdout: JSON.stringify({ ok: false, checks }), stderr: '' }) });
  const soft = [1, 2, 3].map(k => ({ status: 'warn', message: `事件 s${k} 早一点`, hint: '不用改' }));
  const sync = { id: 'sync.events', status: 'fail', message: `${soft.map(f => f.message).join('；')}；另有 1 条`, findings: [...soft, { status: 'fail', message: '事件 hit 早 37 ms', hint: '把声音挪到结果帧上' }] };
  try {
    const one = await run([sync]);
    assert.deepEqual([one.message, one.fix], ['QA 硬门不通过：事件 hit 早 37 ms（sync.events）', '把声音挪到结果帧上']);
    const two = await run([{ id: 'delivery.loudness', status: 'fail', message: '未执行：没有 ebur128', findings: [] }, sync]);
    assert.deepEqual([two.message, two.fix], ['QA 硬门不通过：未执行：没有 ebur128（delivery.loudness）；事件 hit 早 37 ms（sync.events）', '把声音挪到结果帧上（sync.events）']);
    assert.equal((await run([{ id: 'delivery.loudness', status: 'fail', message: '未执行：没有 ebur128', hint: '装完整版 FFmpeg' }])).fix, '装完整版 FFmpeg');
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('镜像作品：路径相对仓库根，页面是 entry 所在目录，运行目录在 mirror.outDir', () => {
  const dir = tmp();
  try {
    const raw = { schemaVersion: 2, id: 'beiming-10s', title: '北冥', route: 'a', backend: 'three', entry: 'index.html',
      mirror: { paths: 'repo', outDir: 'out/beiming' }, output: { profile: 'beiming-1040p24', width: 1920, height: 1040, fps: 24, frameCount: 240 },
      shots: [{ id: 'A', in: 0, out: 72 }, { id: 'B', in: 72, out: 120 }, { id: 'C', in: 120, out: 240 }], audio: { mode: 'script', script: 'audio/build.sh' } };
    const f = parseFilm(raw, { dir });
    assert.equal(f.pageDir, ROOT);
    assert.equal(f.pathBase, ROOT);
    assert.equal(f.outRoot, path.join(ROOT, 'out/beiming'));
    assert.equal(f.audio.path, path.join(ROOT, 'audio/build.sh'));
    assert.deepEqual(cutsOf(f.shots), [72, 120]);
    const plain = parseFilm({ ...raw, mirror: undefined, entry: undefined, audio: { mode: 'none' } }, { dir });
    assert.equal(plain.pageDir, dir);
    assert.equal(plain.outRoot, path.join(dir, 'out'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('生效作品描述：档位换了画幅与帧率时 output、镜头、事件、停顿、海报帧、qa 区间与豁免帧段按比例换算，id 显式写上，film.json 不改', async () => {
  const { effectiveFilm, differs, retimeShots, specOf } = await import('../../tools/film/lib/effective.mjs');
  const dir = tmp();
  try {
    const raw = {
      schemaVersion: 2, title: '换算', route: 'c', backend: 'canvas', dur: 3, fps: 24, size: [1920, 1080],
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 72 },
      shots: [{ id: 'S1', in: 0, out: 36, transition: 'cut' }, { id: 'S2', in: 36, out: 72, actorClockOrigin: { kun: 36 } }],
      events: [{ id: 'hit', frame: 36, shot: 'S2', audio: 'hit' }, { id: 'tail', frame: 71, end: 72 }, { id: 'beat', beat: 4 }, { id: 'sec', t: 1.5 }],
      holds: [{ in: 60, out: 72 }], posterFrame: 43,
      qa: { intentional: [{ kind: 'freeze', from: 60, to: 72, reason: '片尾停' }, { kind: 'black', t0: 0, t1: 0.2, reason: '开场黑' }], waivers: [{ check: 'visual.freeze', frames: [10, 20], reason: 'r', approvedBy: '用户', quote: 'q', source: 's' }] },
      deliveries: ['web-1080p24'],
    };
    fs.writeFileSync(path.join(dir, 'film.json'), JSON.stringify(raw));
    const film = parseFilm(raw, { dir });
    const spec = { profileId: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30, frames: 90 };
    assert.equal(differs(film, specOf(film)), false, '与 film.json 相同的规格不需要生效描述');
    assert.equal(differs(film, spec), true);
    const { raw: e, changes } = effectiveFilm(film, spec);
    assert.equal(e.id, path.basename(dir), 'id 显式写上（QA 缺 id 时取所在目录名，运行目录名不是作品 id）');
    assert.deepEqual(e.output, { profile: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30, frameCount: 90 });
    assert.deepEqual([e.dur, e.fps, e.size], [3, 30, [1080, 1920]], 'v1 兼容镜像跟着改');
    assert.deepEqual(e.shots.map(s => [s.id, s.in, s.out]), [['S1', 0, 45], ['S2', 45, 90]]);
    assert.equal(e.shots[0].transition, 'cut', '镜头的其它字段原样保留');
    assert.deepEqual(e.shots[1].actorClockOrigin, { kun: 45 });
    assert.deepEqual(e.events.map(x => [x.id, x.frame, x.end]), [['hit', 45, undefined], ['tail', 89, 90], ['beat', undefined, undefined], ['sec', undefined, undefined]]);
    assert.equal(e.events[3].t, 1.5, '按秒写的事件不动');
    assert.deepEqual(e.holds, [{ in: 75, out: 90 }]);
    assert.equal(e.posterFrame, 54);
    assert.deepEqual(e.qa.intentional[0], { kind: 'freeze', from: 75, to: 90, reason: '片尾停' });
    assert.deepEqual([e.qa.intentional[1].t0, e.qa.intentional[1].t1], [0, 0.2], '按秒写的区间不动');
    assert.deepEqual(e.qa.waivers[0].frames, [13, 25]);
    assert.ok(changes.some(c => /画幅 1920×1080 → 1080×1920/.test(c)) && changes.some(c => /帧率 24 → 30/.test(c)) && changes.some(c => /帧数 72 → 90/.test(c)), changes.join('；'));
    assert.match(e.$comment, /不要手改/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'film.json'), 'utf8')).output.width, 1920, 'film.json 不改');
    assert.deepEqual(raw.shots[1], { id: 'S2', in: 36, out: 72, actorClockOrigin: { kun: 36 } }, '传入的作品描述对象也不改');
    // 只换画幅、不换帧率：帧号全部不动
    const same = effectiveFilm(film, { profileId: 'x', width: 1920, height: 1040, fps: 24, frames: 72 }).raw;
    assert.deepEqual(same.shots.map(s => [s.in, s.out]), [[0, 36], [36, 72]]);
    assert.equal(same.events[0].frame, 36);
    // 换到更低帧率后太短的镜头一帧不剩：拒绝（契约，退出码 4）
    throwsCode(() => retimeShots([{ id: 'A', in: 0, out: 12 }, { id: 'B', in: 12, out: 13 }, { id: 'C', in: 13, out: 72 }], 24 / 30, 58, { oldFrames: 72 }), EXIT.CONTRACT, 'retime-empty-shot');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('交给 video.mjs 的参数：档位换了帧率加 --any-fps（帧数已按本次规格核对）；--size 工作版不再传 --profile（v2 判为用法冲突）', async () => {
  const { videoArgs } = await import('../../engine/render/build.mjs');
  const prof = { id: 'web-1080p24', width: 1920, height: 1080, fps: 24 };
  const ctx = (o = {}) => ({ width: 1920, height: 1080, fps: 24, opts: { workers: 4, gpu: 'required' }, film: { fps: 24 }, profile: prof, anyFps: false, query: null, supports: () => true, ...o });
  const a = videoArgs(ctx());
  assert.ok(!a.includes('--any-fps'));
  assert.deepEqual(a.slice(a.indexOf('--profile'), a.indexOf('--profile') + 2), ['--profile', 'web-1080p24']);
  const v = videoArgs(ctx({ width: 1080, height: 1920, fps: 30, profile: { id: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30 } }));
  assert.ok(v.includes('--any-fps'), '竖屏 30 fps 对 24 fps 的作品：video.mjs 拿 film.json 的帧数核对会必然不符');
  assert.ok(v.includes('--profile'));
  const s = videoArgs(ctx({ width: 960, height: 540, profile: { ...prof, width: 960, height: 540, sizeOverride: true, baseWidth: 1920, baseHeight: 1080 } }));
  assert.ok(!s.includes('--profile'), '--size 960x540 配 --profile web-1080p24 在 video.mjs v2 是 usage.conflict');
  assert.deepEqual(s.slice(0, 2), ['--size', '960x540']);
});

test('本片字体子集（A 模版写了 fonts）：没生成时 build 在开运行目录前退出码 4 并给出生成命令；声明写错同样 4；B、没写 fonts 的不适用', async () => {
  const { openSession } = await import('../../tools/film/lib/session.mjs');
  const { fontsCheck } = await import('../../tools/film/lib/fonts.mjs');
  const { makeWork } = await import('./helpers.mjs');
  const w = makeWork('a', { fonts: false });
  try {
    const before = fs.readdirSync(w.dir).sort();
    await assert.rejects(openSession({ command: 'build', kind: 'build', filmArg: w.dir, opts: {} }), e => e.exitCode === EXIT.CONTRACT && e.short === 'fonts-stale');
    const view = () => ({ route: 'a', dir: w.dir, relDir: w.rel, raw: JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8')) });
    const r = fontsCheck(view());
    assert.equal(r.ok, false);
    assert.ok(r.hint.includes(`beiming fonts subset ${w.rel}`), r.hint);
    assert.deepEqual(fs.readdirSync(w.dir).sort(), before, '只核对：不写作品目录、不建 out/');
    // 字体声明写错（texts 用了没声明的字族）：同样退出码 4，信息来自字体工具
    fs.writeFileSync(path.join(w.dir, 'film.json'), JSON.stringify({ ...view().raw, texts: [{ id: 'x', text: '晨', font: 'No Such Family' }] }));
    const bad = fontsCheck(view());
    assert.equal(bad.exitCode, EXIT.CONTRACT);
    assert.equal(bad.code, 'fonts-spec');
  } finally { w.cleanup(); }
  assert.equal(fontsCheck({ route: 'b', raw: { fonts: [{ family: 'x', source: 'y' }] } }), null, 'B 路线没有页面字体');
  assert.equal(fontsCheck({ route: 'c', raw: {} }), null, '没写 fonts 的作品不适用');
});

test('D 路线的片名字体：fonts 第一项就是片名字体；没取过退出码 3 并给出命令，字节不对、缺字、没写字重退出码 4；没写 fonts 的旧作品不适用', async () => {
  const { fontsCheck, titleFont } = await import('../../tools/film/lib/fonts.mjs');
  const { loadLock, sha256File } = await import('../../tools/fonts/lock.mjs');
  const film = (title, fonts = [{ family: '片名黑体', source: 'noto-sans-sc', weight: 600 }]) => ({ route: 'd', relDir: 'films/x', raw: { title, fonts } });
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-title-font-')), before = process.env.BEIMING_FONT_CACHE;
  try {
    process.env.BEIMING_FONT_CACHE = cache;
    const missing = fontsCheck(film('品牌短片'));
    assert.deepEqual([missing.ok, missing.exitCode, missing.code], [false, EXIT.ENV, 'title-font']);
    assert.match(missing.hint, /beiming fonts fetch --only noto-sans-sc/, '站在作品文件夹里也能照敲');
    assert.ok(!missing.message.includes(cache), '不写本机绝对路径');
    fs.writeFileSync(path.join(cache, 'NotoSansSC[wght].ttf'), '不是字体');
    assert.equal(fontsCheck(film('品牌短片')).exitCode, EXIT.CONTRACT, '缓存里的文件和锁定的不一样');

    // 随仓库的 58 个字当作锁定字体：不联网也能核对缺字
    process.env.BEIMING_FONT_CACHE = path.join(ROOT, 'fonts');
    const lock = loadLock(), file = 'NotoSansSC-var.woff2';
    lock.fonts = lock.fonts.map(f => f.id === 'noto-sans-sc' ? { ...f, file, sha256: sha256File(path.join(ROOT, 'fonts', file)) } : f);
    assert.equal(fontsCheck(film('品牌  短片·2026'), lock).ok, true);
    const { file: found, ...font } = titleFont(film('品牌短片'), lock);
    assert.deepEqual([path.basename(found), font.family, font.weight, font.sha256.length], [file, '片名黑体', 600, 64]);
    const lack = fontsCheck(film('北冥 2026'), lock);
    assert.deepEqual([lack.exitCode, lack.code], [EXIT.CONTRACT, 'title-font']);
    assert.match(lack.message, /「北」U\+5317、「冥」U\+51A5/);
    assert.match(fontsCheck(film('品牌', [{ family: 'x', source: 'noto-sans-sc' }]), lock).message, /weight/);
    assert.equal(fontsCheck(film('品牌', [{ family: 'x', source: 'no-such' }]), lock).exitCode, EXIT.CONTRACT);
  } finally {
    if (before === undefined) delete process.env.BEIMING_FONT_CACHE; else process.env.BEIMING_FONT_CACHE = before;
    await fsRetryRm(cache, { recursive: true, force: true });
  }
  for (const fonts of [undefined, []]) {
    assert.equal(fontsCheck(film('北冥', fonts ?? null)), null, '没写 fonts：不要求字体');
    assert.equal(titleFont(film('北冥', fonts ?? null)), null);
  }
});

test('film check：没写 fonts 的 D 作品先提醒牌子上没有字，不等渲完；只提醒，不算不通过', async () => {
  const { checkCommand } = await import('../../tools/film/commands/check.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-check-d-')), dir = path.join(root, 'old');
  try {
    fs.cpSync(path.join(ROOT, 'routes/d-pathtrace/template'), dir, { recursive: true });
    const file = path.join(dir, 'film.json'), row = async fonts => {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/d-pathtrace/template/film.json'), 'utf8').replaceAll('{{NAME}}', 'old').replaceAll('{{TITLE}}', '北冥'));
      delete doc.next;
      if (!fonts) delete doc.fonts;
      fs.writeFileSync(file, JSON.stringify(doc));
      return (await checkCommand({}, [dir])).env.data.checks.find(c => c.id === 'fonts');
    };
    const old = await row(false);
    assert.equal(old.status, 'warn');
    assert.match(old.message, /routes\/d-pathtrace\/README\.md「给旧作品补片名」/);
    assert.notEqual((await row(true)).status, 'warn', '写了 fonts 的照常核对字体');
  } finally { await fsRetryRm(root, { recursive: true, force: true }); }
});

test('film check：镜头的 shotSpp 比全片的 spp 还低，说一声这一镜加不上采样，不算警告；模版自己不说', async () => {
  const { checkCommand } = await import('../../tools/film/commands/check.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-check-spp-')), dir = path.join(root, 'old');
  try {
    fs.cpSync(path.join(ROOT, 'routes/d-pathtrace/template'), dir, { recursive: true });
    const row = async spp => {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/d-pathtrace/template/film.json'), 'utf8').replaceAll('{{NAME}}', 'old').replaceAll('{{TITLE}}', '北冥'));
      if (spp) doc.pathtrace.spp = spp;
      fs.writeFileSync(path.join(dir, 'film.json'), JSON.stringify(doc));
      return (await checkCommand({}, [dir])).env.data.checks.find(c => c.id === 'samples');
    };
    assert.equal(await row(0), undefined);
    const low = await row(192);
    assert.equal(low.status, 'info');
    assert.match(low.message, /镜头 S02 单独用 48 采样，比全片的 192 低/);
  } finally { await fsRetryRm(root, { recursive: true, force: true }); }
});

test('出片前的检查（planSession）：不写文件；竖屏档位要生效描述；--size 是非交付的工作版；终渲档位要在 deliveries 里；预演、静帧不要生效描述', async () => {
  const { planSession } = await import('../../tools/film/lib/session.mjs');
  const { makeWork } = await import('./helpers.mjs');
  const w = makeWork('c');
  try {
    const before = fs.readdirSync(w.dir).sort();
    // 帧数从模版的 film.json 算（模版片长归 P15，会变）：竖屏 30 fps 的帧数 = frameCount × 30 / fps
    const out = JSON.parse(fs.readFileSync(path.join(w.dir, 'film.json'), 'utf8')).output;
    const want = Math.round(out.frameCount * 30 / out.fps);
    const v = planSession({ kind: 'build', filmArg: w.dir, opts: { profile: 'vertical-1080x1920-30' } });
    assert.deepEqual([v.width, v.height, v.fps, v.frames], [1080, 1920, 30, want]);
    assert.equal(v.effective, true);
    assert.equal(v.sizeWork, false);
    assert.equal(v.shots.at(-1).out, want, '镜头表按帧率换算，最后一镜止于新帧数');
    const s = planSession({ kind: 'build', filmArg: w.dir, opts: { size: '960x540' } });
    assert.equal(s.sizeWork, true);
    assert.equal(s.effective, false, '--size 的工作版不跑交付 QA，不写生效描述');
    assert.deepEqual([s.profile.baseWidth, s.profile.baseHeight], [1920, 1080]);
    assert.ok(s.warnings.some(x => x.code === 'size-not-deliverable'));
    assert.equal(planSession({ kind: 'build', filmArg: w.dir, opts: {} }).effective, false, '与 film.json 一致时直接给 QA film.json');
    assert.equal(planSession({ kind: 'animatic', filmArg: w.dir, opts: { profile: 'vertical-1080x1920-30' } }).effective, false, '预演不是交付件');
    assert.equal(planSession({ kind: 'stills', filmArg: w.dir, opts: { profile: 'vertical-1080x1920-30' } }).effective, false);
    throwsCode(() => planSession({ kind: 'build', filmArg: w.dir, opts: { final: true, profile: 'vertical-1080x1920-30' } }), EXIT.CONTRACT, 'profile-not-delivery');
    throwsCode(() => planSession({ kind: 'build', filmArg: w.dir, opts: { profile: 'no-such-profile' } }), EXIT.USAGE, 'profile-unknown');
    throwsCode(() => planSession({ kind: 'build', filmArg: w.dir, opts: { size: '960x540', final: true } }), EXIT.USAGE, 'size-final');
    assert.deepEqual(fs.readdirSync(w.dir).sort(), before, 'planSession 不写任何文件');
  } finally { w.cleanup(); }
});

test('QA 的命令行：生效描述、页面与视口、页面导出的事件表都交给 QA', async () => {
  const { qaArgs } = await import('../../tools/film/lib/qa.mjs');
  const q = qaArgs({ master: '/r/master.mp4', film: { dir: '/f' }, filmFile: '/r/film.effective.json', profile: { id: 'vertical-1080x1920-30' }, runDir: '/r', pageDir: '/f', size: [1080, 1920], events: '/r/events.json' });
  assert.equal(q[q.indexOf('--film') + 1], '/r/film.effective.json');
  assert.equal(q[q.indexOf('--size') + 1], '1080x1920');
  assert.equal(q[q.indexOf('--events') + 1], '/r/events.json');
  assert.equal(q[q.indexOf('--profile') + 1], 'vertical-1080x1920-30');
  const b = qaArgs({ master: 'm', film: { dir: '/f' }, profile: { id: 'web-1080p24' }, runDir: '/r', size: [1920, 1080] });
  assert.equal(b[b.indexOf('--film') + 1], path.join('/f', 'film.json'), '没有生效描述时给 film.json');
  assert.ok(!b.includes('--size') && !b.includes('--page'), '没有页面（B）时不给视口');
});

test('《北冥》旧文件名：放过去的是独立的一份（cp 原地替换 out/mix.wav 不会改到运行目录与缓存），不留临时文件', async () => {
  const { placeLegacy } = await import('../../tools/film/beiming.mjs');
  const dir = tmp();
  try {
    const src = path.join(dir, 'mix.wav'), dst = path.join(dir, 'out-mix.wav');
    fs.writeFileSync(src, 'A');
    assert.equal(placeLegacy(src, dst), 'placed');
    assert.equal(fs.readFileSync(dst, 'utf8'), 'A');
    assert.equal(fs.statSync(src).nlink, 1, '不是硬链接');
    fs.writeFileSync(dst, 'mine');  // 与 cp 一样原地覆写旧文件名
    assert.equal(fs.readFileSync(src, 'utf8'), 'A', '运行目录里那份不能被改');
    assert.equal(placeLegacy(src, dst), 'placed', '再放一次：照常覆盖');
    assert.equal(fs.readFileSync(dst, 'utf8'), 'A');
    const other = path.join(dir, 'mix2.wav');
    fs.writeFileSync(other, 'B');
    assert.equal(placeLegacy(other, dst), 'placed');
    assert.equal(fs.readFileSync(dst, 'utf8'), 'B');
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), [], '不该留下 <名>.<pid>.tmp');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸门配置：film.json 将闸门设为 optional / skip / not-required 或非 required 值时按契约错误退出 4，且 review 模式恒要求全部闸门', async () => {
  const dir = path.join(ROOT, 'routes/c-style/template');
  const base = {
    schemaVersion: 2, route: 'c', title: '闸门测试',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
    shots: [{ id: 'S1', in: 0, out: 96 }], events: [], audio: { mode: 'none' },
  };
  for (const badGates of [
    { look: 'skip', animatic: 'optional', final: 'required' },
    { look: 'not-required', animatic: 'required', final: 'required' },
    { look: 'required', animatic: 'optional', final: 'required' },
    { look: 'required', animatic: 'required', final: 'skip' },
    { look: false, animatic: 'required', final: 'required' },
    { structure: 'required' },
    'skip',
    null,
    [],
  ]) {
    throwsCode(() => parseFilm({ ...base, gates: badGates }, { dir }), EXIT.CONTRACT, 'film-json-invalid');
  }
  const omitted = parseFilm(base, { dir });
  assert.deepEqual(omitted.gates, { look: 'required', animatic: 'required', final: 'required' });
  const explicit = parseFilm({ ...base, gates: { look: 'required', animatic: 'required', final: 'required' } }, { dir });
  assert.deepEqual(explicit.gates, { look: 'required', animatic: 'required', final: 'required' });

  const workDir = tmp();
  try {
    const forgedFilm = { dir: workDir, relDir: 'films/t', id: 't', raw: base, fps: 24, frameCount: 96, gates: { look: 'optional', animatic: 'optional', final: 'required' } };
    const stRev = await rawGateStatus(forgedFilm, { deliveryMode: 'review' });
    assert.equal(stRev.look.required, true);
    assert.equal(stRev.animatic.required, true);
    assert.equal(stRev.final.required, true);
    throwsCode(() => rawAssertFinalAllowed(forgedFilm, {
      look: { required: false, state: 'missing', invalid: [], comments: 0 },
      animatic: { required: false, state: 'missing', invalid: [], comments: 0 },
      final: { required: false, state: 'missing', invalid: [], comments: 0 },
    }, { deliveryMode: 'review' }), EXIT.CONTRACT, 'gate-blocked');
    const stAuto = await rawGateStatus(forgedFilm, { deliveryMode: 'automatic' });
    assert.equal(stAuto.look.required, false);
    assert.deepEqual(rawAssertFinalAllowed(forgedFilm, stAuto, { deliveryMode: 'automatic' }), [{ mode: 'automatic', checked: false }]);
  } finally { fs.rmSync(workDir, { recursive: true, force: true }); }
});

test('审片记录时间与唯一真源：gateStatus 读出 at 与历史 recordedAt，拒绝提示带真实时间而非 null，校验拦住 agent 伪造名并读取 waivers.json', async () => {
  const dir = tmp();
  try {
    const raw = {
      schemaVersion: 2, id: 't', title: '审片时间测试', route: 'c', backend: 'canvas',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
      shots: [{ id: 'S1', in: 0, out: 48 }, { id: 'S2', in: 48, out: 96 }], events: [],
      audio: { mode: 'none' }, deliveries: ['web-1080p24'], credits: [], aigc: { contains: false },
      gates: { look: 'required', animatic: 'required', final: 'required' },
    };
    fs.writeFileSync(path.join(dir, 'film.json'), `${JSON.stringify(raw, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>\n');
    fs.writeFileSync(path.join(dir, 'seen.jpg'), 'jpg');
    const film = { dir, relDir: 'films/t', id: 't', raw, fps: 24, frameCount: 96, gates: raw.gates };

    const t1 = new Date('2026-11-10T10:00:00Z');
    const look = await buildRecord(film, {
      gate: 'look', decision: 'approve', reviewer: { kind: 'human', name: '用户' },
      quote: '这版色彩可以', source: sourceOf('会话第 1 条', {}, t1), reviewed: [path.join(dir, 'seen.jpg')],
    }, { now: t1 });
    assert.ok(look.at, '新记录应写 at 时间字段');
    assert.equal(look.recordedAt, undefined, '新记录不写旧字段 recordedAt');
    assert.deepEqual(reviewProblems(look, { filmId: 't' }), [], 'reviewProblems 应认可现行 at 字段');
    await writeRecord(film, look);

    const st1 = await gateStatus(film);
    assert.equal(st1.look.state, 'approved');
    assert.equal(st1.look.at, look.at, 'gateStatus 应读出 review.js 输出的 at');

    // 历史 recordedAt 记录仍兼容可读
    const legacyAnim = {
      schemaVersion: 1, film: 't', gate: 'animatic', decision: 'waive',
      reviewer: { kind: 'human', name: '用户' }, quote: '预演不用看了',
      source: { kind: 'session', ref: '会话第 2 条', at: '2026-11-10T18:01:00+08:00' },
      recordedBy: { kind: 'ai', name: 'agent' }, recordedAt: '2026-11-10T18:02:00+08:00',
    };
    fs.writeFileSync(path.join(dir, 'review', 'animatic-2026-11-10.json'), `${JSON.stringify(legacyAnim, null, 2)}\n`);
    assert.deepEqual(reviewProblems(legacyAnim, { filmId: 't' }), []);
    const stLegacy = await gateStatus(film);
    assert.equal(stLegacy.animatic.state, 'waived');
    assert.equal(stLegacy.animatic.at, '2026-11-10T18:02:00+08:00');

    // 拒绝后，assertFinalAllowed 提示应包含真实拒绝时间而非（null）
    const t2 = new Date('2026-11-10T10:05:00Z');
    const rej = await buildRecord(film, {
      gate: 'look', decision: 'reject', reviewer: { kind: 'human', name: '用户' },
      quote: '画面偏暗，调亮一点', source: sourceOf('会话第 3 条', {}, t2),
    }, { now: t2 });
    await writeRecord(film, rej);
    const stRej = await gateStatus(film);
    assert.equal(stRej.look.state, 'rejected');
    assert.equal(stRej.look.at, rej.at);
    assert.throws(
      () => assertFinalAllowed(film, stRej),
      e => e instanceof FilmError && e.short === 'gate-blocked' && e.message.includes(`用户要求修改（${rej.at}）`) && !e.message.includes('（null）'),
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // 切到 useBuiltinReviewLib(true) 时同样与 review.js 同口径：校验 at、拦截伪造 agent 名、读取 waivers.json
  const dir2 = tmp();
  useBuiltinReviewLib(true);
  try {
    const raw = {
      schemaVersion: 2, output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
      shots: [{ id: 'S1', in: 0, out: 96 }], events: [],
    };
    const film = { dir: dir2, relDir: 'films/t2', id: 't2', raw, fps: 24, frameCount: 96, gates: { look: 'required', animatic: 'required', final: 'required' } };
    fs.writeFileSync(path.join(dir2, 'seen.jpg'), 'jpg');
    const t1 = new Date('2026-11-10T10:00:00Z');
    for (const fakeName of ['agent', 'Claude', '助手', 'GPT-5']) {
      const spoofed = await buildRecord(film, {
        gate: 'look', decision: 'approve', reviewer: { kind: 'human', name: fakeName },
        quote: '这版画面可以', source: sourceOf('会话第 1 条', {}, t1), reviewed: [path.join(dir2, 'seen.jpg')],
      }, { now: t1 });
      assert.ok(reviewProblems(spoofed, { filmId: 't2' }).length > 0, `应拦截冒充人类的 agent 名：${fakeName}`);
      await rejectsCode(writeRecord(film, spoofed), EXIT.CONTRACT, 'review-invalid');
    }
    fs.mkdirSync(path.join(dir2, 'review'), { recursive: true });
    fs.writeFileSync(path.join(dir2, 'review', 'waivers.json'), `${JSON.stringify({
      schemaVersion: 1,
      waivers: [
        {
          gate: 'animatic', reviewer: { kind: 'human', name: '用户' }, quote: '动态预演不用看了',
          source: { kind: 'session', ref: '会话第 4 条', at: '2026-11-10T18:09:00+08:00' },
          recordedBy: { kind: 'ai', name: 'agent' }, at: '2026-11-10T18:10:00+08:00',
        },
        {
          gate: 'final', reviewer: { kind: 'human', name: '用户' }, quote: '成片不用看了',
          source: { kind: 'session', ref: '会话第 5 条', at: '2026-11-10T18:11:00+08:00' },
          recordedBy: { kind: 'ai', name: 'agent' }, at: '2026-11-10T18:12:00+08:00',
        },
      ],
    }, null, 2)}\n`);
    const st2 = await gateStatus(film);
    assert.equal(st2.animatic.state, 'waived');
    assert.equal(st2.animatic.at, '2026-11-10T18:10:00+08:00');
    assert.equal(st2.final.state, 'missing');
    assert.ok(st2.final.invalid.includes('waivers.json#2'));
  } finally {
    useBuiltinReviewLib(false);
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('交付档位：broadcast-1080p25 容差为 0.5 且读取 profiles.json 的 audio.loudness 字段（含新增档位）', t => {
  assert.equal(BUILTIN['broadcast-1080p25'].lufsTol, 0.5);
  const bc = resolveProfile({ width: 1920, height: 1080, fps: 25, frameCount: 75, profileId: 'broadcast-1080p25' }, {}, []);
  assert.equal(bc.source, 'engine/production/profiles.json');
  assert.equal(bc.lufs, -23);
  assert.equal(bc.lufsTol, 0.5);
  assert.equal(bc.truePeak, -1);

  const profilesPath = path.join(ROOT, 'engine/production/profiles.json');
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (path.resolve(String(p)) === profilesPath) {
      return JSON.stringify({
        schemaVersion: 2,
        profiles: {
          'cinema-2k24': {
            video: { width: 2048, height: 858, fps: 24 },
            audio: { loudness: { integrated: -18, tolerance: 0.5, truePeak: -2 } },
          },
          'web-1080p24': {
            video: { width: 1920, height: 1080, fps: 24 },
            audio: { loudness: { integrated: -16, tolerance: 0.25, truePeak: -1.5 } },
          },
        },
      });
    }
    return origReadFileSync.call(fs, p, ...rest);
  });

  const added = resolveProfile({ width: 2048, height: 858, fps: 24, frameCount: 48, profileId: 'cinema-2k24' }, {}, []);
  assert.equal(added.source, 'engine/production/profiles.json');
  assert.equal(added.lufs, -18);
  assert.equal(added.lufsTol, 0.5);
  assert.equal(added.truePeak, -2);

  const overridden = resolveProfile({ width: 1920, height: 1080, fps: 24, frameCount: 48, profileId: 'web-1080p24' }, {}, []);
  assert.equal(overridden.lufs, -16);
  assert.equal(overridden.lufsTol, 0.25);
  assert.equal(overridden.truePeak, -1.5);
});

test('渲染后端选择（resolveRenderer）：A/C 按 backend=webgpu 默认 offscreen，显式 --renderer 优先；B/D 固定 native/pathtrace；与 preflightNeeds 同口径', async () => {
  assert.equal(resolveRenderer({ route: 'a', backend: 'webgpu' }), 'offscreen');
  assert.equal(resolveRenderer({ route: 'c', backend: 'webgpu' }), 'offscreen');
  assert.equal(resolveRenderer({ route: 'c', backend: 'webgpu' }, null), 'offscreen');
  assert.equal(resolveRenderer({ route: 'a', backend: 'webgpu' }, 'page'), 'page');
  assert.equal(resolveRenderer({ route: 'c', backend: 'webgpu' }, 'page'), 'page');
  assert.equal(resolveRenderer({ route: 'a', backend: 'three' }), 'page');
  assert.equal(resolveRenderer({ route: 'c', backend: 'canvas' }), 'page');
  assert.equal(resolveRenderer({ route: 'a', backend: 'three' }, 'offscreen'), 'offscreen');
  assert.equal(resolveRenderer({ route: 'c', backend: 'canvas' }, 'offscreen'), 'offscreen');
  assert.equal(resolveRenderer({ route: 'b', backend: 'webgpu' }), 'native');
  assert.equal(resolveRenderer({ route: 'b', backend: 'native' }, 'offscreen'), 'native');
  assert.equal(resolveRenderer({ route: 'd', backend: 'webgpu' }), 'pathtrace');
  assert.equal(resolveRenderer({ route: 'd', backend: 'pathtrace' }, 'offscreen'), 'pathtrace');

  const { preflightNeeds } = await import('../../tools/film/lib/session.mjs');
  const mk = (backend, renderer) => ({ kind: 'build', audio: { mode: 'none' }, film: { route: 'c', backend, cuecheck: null }, opts: { renderer } });
  assert.ok(!preflightNeeds(mk('webgpu', undefined)).includes('browser'), 'webgpu 默认离屏不需要 browser');
  assert.ok(preflightNeeds(mk('webgpu', 'page')).includes('browser'), 'webgpu 显式 --renderer page 需要 browser');
  assert.ok(preflightNeeds(mk('canvas', undefined)).includes('browser'), 'canvas 默认页面需要 browser');
  assert.ok(!preflightNeeds(mk('canvas', 'offscreen')).includes('browser'), 'canvas 显式 --renderer offscreen 不需要 browser');
});

test('迁目录后的镜像样片混音路径：legacyOut 包含 pathBase/out 且镜像根脚本不传多余位置参数', async () => {
  const { mix, legacyOut } = await import('../../engine/render/build.mjs');
  const { loadFilm } = await import('../../tools/film/lib/spec.mjs');

  // 1) 真实加载迁入 films/beiming-10s 后的样片：pageDir === dir，pathBase === ROOT，legacyOut 必须包含仓库根 out/
  const realBeiming = loadFilm(path.join(ROOT, 'films/beiming-10s'), { page: path.join(ROOT, 'films/beiming-10s') });
  assert.equal(realBeiming.pageDir, path.join(ROOT, 'films/beiming-10s'));
  assert.equal(realBeiming.pathBase, ROOT);
  assert.equal(typeof legacyOut, 'function', 'engine/render/build.mjs 应导出 legacyOut');
  assert.ok(legacyOut({ film: realBeiming }).includes(path.join(ROOT, 'out')), '镜像样片 legacyOut 必须包含 pathBase/out（仓库根 out/）');

  // 2) 隔离沙盒：模拟样片 audio/build.sh（.sh）与 audio/mix.py（.py）向 <pathBase>/out/mix.wav 写静音占位，测收进运行目录与还原
  const dir = tmp();
  try {
    const filmDir = path.join(dir, 'films/beiming-10s');
    const audioScriptSh = path.join(dir, 'audio/build.sh');
    const audioScriptPy = path.join(dir, 'audio/mix.py');
    const rootOut = path.join(dir, 'out');
    const runDir = path.join(dir, 'out/beiming/run1');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.mkdirSync(path.dirname(audioScriptSh), { recursive: true });
    fs.mkdirSync(rootOut, { recursive: true });
    fs.mkdirSync(path.join(runDir, 'work'), { recursive: true });
    fs.writeFileSync(audioScriptSh, '#!/bin/sh\n');
    fs.writeFileSync(audioScriptPy, '# mock\n');
    const rootMix = path.join(rootOut, 'mix.wav');
    fs.writeFileSync(rootMix, 'OLD-MIX');

    const makeCtx = (scriptPath, onExec) => {
      const legacy = new Legacy(path.join(runDir, 'work/legacy-backup'));
      const notes = [], warnings = [];
      return {
        kind: 'build',
        opts: { noQa: true },
        sizeWork: false,
        film: { dir: filmDir, pageDir: filmDir, pathBase: dir, mirror: { paths: 'repo', outDir: 'out/beiming' }, raw: { audio: { qa: false } } },
        audio: { mode: 'script', path: scriptPath },
        run: { dir: runDir, work: path.join(runDir, 'work') },
        frames: 240, fps: 24, width: 1920, height: 1040,
        profile: { id: 'beiming-1040p24', custom: false },
        art: {}, env: {}, sh: 'sh', legacy,
        py: a => ['python3', a],
        rel: p => path.relative(dir, p).split(path.sep).join('/'),
        note: (code, message) => notes.push({ code, message }),
        warn: (code, message) => warnings.push({ code, message }),
        fail: (exitCode, code, message, hint) => { throw new FilmError(exitCode, code, message, hint); },
        media: { FFPROBE: () => 'ffprobe' },
        exec: async (cmd, args) => {
          if (cmd === 'ffprobe') {
            return { code: 0, stdout: JSON.stringify({ streams: [{ codec_type: 'audio', sample_rate: '48000', channels: 2 }], format: { duration: '10.0' } }) };
          }
          return onExec(cmd, args);
        },
        _notes: notes,
      };
    };

    // 2a) .sh 脚本向 <pathBase>/out/mix.wav 写新混音：收进运行目录，restore 后恢复原 out/mix.wav
    const ctxSh = makeCtx(audioScriptSh, () => {
      fs.writeFileSync(rootMix, 'NEW-SH-MIX');
      return { code: 0, stdout: '', stderr: '' };
    });
    const metaSh = await mix.run(ctxSh);
    assert.equal(metaSh.script, 'audio/build.sh');
    assert.equal(fs.readFileSync(path.join(runDir, 'audio/mix.wav'), 'utf8'), 'NEW-SH-MIX');
    assert.ok(ctxSh._notes.some(n => n.code === 'legacy-audio-out'));
    ctxSh.legacy.restore();
    assert.equal(fs.readFileSync(rootMix, 'utf8'), 'OLD-MIX', '保护并还原仓库根 out/mix.wav');

    // 2b) 镜像作品默认 audio/mix.py（位于作品目录外）：不把 film.dir 当位置参数传给脚本，且同样收进 out/mix.wav
    fs.rmSync(path.join(runDir, 'audio'), { recursive: true, force: true });
    let seenPyArgs = null;
    const ctxPy = makeCtx(audioScriptPy, (_cmd, args) => {
      seenPyArgs = args;
      fs.writeFileSync(rootMix, 'NEW-PY-MIX');
      return { code: 0, stdout: '', stderr: '' };
    });
    await mix.run(ctxPy);
    assert.deepEqual(seenPyArgs, [audioScriptPy], '镜像仓库根混音脚本不应附加多余的 film.dir 位置参数');
    assert.equal(fs.readFileSync(path.join(runDir, 'audio/mix.wav'), 'utf8'), 'NEW-PY-MIX');
    ctxPy.legacy.restore();
    assert.equal(fs.readFileSync(rootMix, 'utf8'), 'OLD-MIX');

    // 2c) 普通作品自己的 <filmDir>/mix.py 仍然接收 [script, film.dir]
    const plainDir = path.join(dir, 'films/plain');
    const plainScript = path.join(plainDir, 'mix.py');
    fs.mkdirSync(path.join(plainDir, 'out'), { recursive: true });
    fs.writeFileSync(plainScript, '# mock\n');
    fs.rmSync(path.join(runDir, 'audio'), { recursive: true, force: true });
    let plainArgs = null;
    const ctxPlain = makeCtx(plainScript, (_cmd, args) => {
      plainArgs = args;
      fs.writeFileSync(path.join(plainDir, 'out/mix.wav'), 'PLAIN-MIX');
      return { code: 0, stdout: '', stderr: '' };
    });
    ctxPlain.film = { dir: plainDir, pageDir: plainDir, pathBase: plainDir, mirror: null, raw: { audio: { qa: false } } };
    await mix.run(ctxPlain);
    assert.deepEqual(plainArgs, [plainScript, plainDir]);
    assert.equal(fs.readFileSync(path.join(runDir, 'audio/mix.wav'), 'utf8'), 'PLAIN-MIX');
    ctxPlain.legacy.restore();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('默认构建样片（mix.run + 真实 audio/mix.py）不覆盖本地 audio/stems、audio/CREDITS、audio/check 与 out/mix.wav（后续步骤失败亦然）', async () => {
  const { mix } = await import('../../engine/render/build.mjs');
  const { exec } = await import('../../tools/film/lib/proc.mjs');
  const { findPython } = await import('../../tools/film/lib/repo.mjs');
  const py = await findPython();
  assert.equal(py.ok, true, py.error);

  const dir = tmp();
  try {
    const skipAudio = new Set(['stems', 'check', 'samples', '__pycache__', 'test_check.py', 'test_timeline.py']);
    fs.cpSync(path.join(ROOT, 'audio'), path.join(dir, 'audio'), {
      recursive: true,
      filter: src => !skipAudio.has(path.basename(src)),
    });
    fs.cpSync(path.join(ROOT, 'engine/audio'), path.join(dir, 'engine/audio'), {
      recursive: true,
      filter: src => path.basename(src) !== '__pycache__',
    });
    fs.cpSync(path.join(ROOT, 'tools/lib'), path.join(dir, 'tools/lib'), {
      recursive: true,
      filter: src => path.basename(src) !== '__pycache__',
    });
    const filmDir = path.join(dir, 'films/beiming-10s');
    const runDir = path.join(dir, 'out/beiming/run-iso');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.mkdirSync(path.join(runDir, 'work'), { recursive: true });

    // 预置仓库本地已有文件哨兵（验证运行期间及后续失败不调用 restore 时均原封不动）
    const sentinels = new Map([
      [path.join(dir, 'out/mix.wav'), Buffer.from('SENTINEL-OUT-MIX')],
      [path.join(dir, 'audio/stems/amb.wav'), Buffer.from('SENTINEL-STEM-AMB')],
      [path.join(dir, 'audio/CREDITS'), Buffer.from('SENTINEL-CREDITS\n')],
      [path.join(dir, 'audio/check/render.json'), Buffer.from('{"sentinel":true}\n')],
    ]);
    for (const [p, buf] of sentinels) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, buf);
    }

    const legacy = new Legacy(path.join(runDir, 'work/legacy-backup'));
    const ctx = {
      kind: 'build',
      opts: { noQa: true },
      sizeWork: false,
      film: { dir: filmDir, pageDir: filmDir, pathBase: dir, mirror: { paths: 'repo', outDir: 'out/beiming' }, raw: { audio: { qa: false } } },
      audio: { mode: 'script', path: path.join(dir, 'audio/mix.py') },
      run: { dir: runDir, work: path.join(runDir, 'work') },
      frames: 240, fps: 24, width: 1920, height: 1040,
      profile: { id: 'beiming-1040p24', custom: false },
      art: {}, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, sh: 'sh', legacy,
      py: a => [py.cmd, [...py.args, ...a]],
      rel: p => path.relative(dir, p).split(path.sep).join('/'),
      note: () => {},
      warn: () => {},
      fail: (exitCode, code, message, hint) => { throw new FilmError(exitCode, code, message, hint); },
      media: { FFPROBE: () => 'ffprobe' },
      exec: async (cmd, args, opts) => {
        if (cmd === 'ffprobe') {
          return { code: 0, stdout: JSON.stringify({ streams: [{ codec_type: 'audio', sample_rate: '48000', channels: 2 }], format: { duration: '10.0' } }) };
        }
        return exec(cmd, args, { ...opts, cwd: dir });
      },
    };

    const meta = await mix.run(ctx);
    assert.equal(meta.script, 'audio/mix.py');
    assert.ok(fs.existsSync(path.join(runDir, 'audio/mix.wav')), '混音应写入运行目录 audio/mix.wav');
    for (const k of ['amb', 'fx', 'kun', 'ui', 'music']) {
      assert.ok(fs.existsSync(path.join(runDir, 'audio/stems', `${k}.wav`)), `分轨 ${k}.wav 应写入运行目录`);
    }
    assert.ok(fs.existsSync(path.join(runDir, 'audio/CREDITS')), '署名应写入运行目录 audio/CREDITS');
    assert.ok(fs.existsSync(path.join(runDir, 'audio/check/render.json')), 'render.json 应写入运行目录 audio/check/');

    // 模拟后续步骤失败（甚至未执行 legacy.restore）：仓库内既有文件自始至终未被覆写
    for (const [p, want] of sentinels) {
      assert.deepEqual(fs.readFileSync(p), want, `未还原状态下本地文件也不应被改动：${path.relative(dir, p)}`);
    }
    legacy.restore();
    for (const [p, want] of sentinels) {
      assert.deepEqual(fs.readFileSync(p), want, `restore 后本地文件保持逐字节一致：${path.relative(dir, p)}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('网页版步骤（web）记录来源母版指纹并写入 step meta 与 run.json（含缓存复用与码流指纹）', async () => {
  const { web } = await import('../../tools/film/lib/deliver.mjs');
  const { runSteps } = await import('../../tools/film/lib/pipeline.mjs');
  const { runJsonBody } = await import('../../tools/film/lib/session.mjs');
  const { fileHash, hashJson, sha256File } = await import('../../tools/film/lib/repo.mjs');
  const { exec } = await import('../../tools/film/lib/proc.mjs');
  const media = await import('../../tools/film/lib/media.mjs');
  const { videoStreamSha256: refStreamHash } = await import('../../engine/render/lib/video-stream-hash.mjs');

  const dir = tmp();
  try {
    const outRoot = path.join(dir, 'out');
    const makeRun = name => {
      const rdir = path.join(outRoot, name);
      fs.mkdirSync(path.join(rdir, 'work'), { recursive: true });
      fs.mkdirSync(path.join(rdir, 'logs'), { recursive: true });
      const video = path.join(rdir, 'work/video.mp4');
      const master = path.join(rdir, 'master.mp4');
      fs.writeFileSync(video, 'VIDEO-SOURCE-BYTES');
      fs.writeFileSync(master, 'MASTER-FILE-BYTES');
      return { rdir, video, master };
    };

    const fakeStreamHash = 'a1'.repeat(32);
    let encodeCalls = 0;
    const makeCtx = ({ rdir, video, master }, runId) => ({
      command: 'build', kind: 'build', final: false,
      opts: { encoder: 'x264' },
      film: { id: 'demo', title: '试映', route: 'c', backend: 'canvas', relDir: 'films/demo', dir: path.join(dir, 'films/demo'), raw: {} },
      profile: { id: 'web-1080p24', source: 'builtin', width: 1920, height: 1080, fps: 24, lufs: -14, lufsTol: 0.5, truePeak: -1 },
      width: 1920, height: 1080, fps: 24, frames: 24, shots: [{ id: 'S1', in: 0, out: 24 }], cuts: [],
      outRoot, run: { id: runId, dir: rdir, work: path.join(rdir, 'work'), logs: path.join(rdir, 'logs') },
      tools: { node: process.version, ffmpeg: 'ffmpeg-test' }, git: { commit: '0'.repeat(40), short: '00000000', dirty: false },
      startedAt: '2026-12-01T00:00:00Z',
      art: { video, master }, meta: {}, steps: [], timing: {}, outputs: [], warnings: [], notes: [],
      rel: p => path.relative(dir, p).split(path.sep).join('/'),
      logFile: s => path.join(rdir, 'logs', `${s}.log`),
      log: () => {}, warn: () => {}, note: () => {},
      hashJson, fileHash,
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      media: {
        probe: async () => ({ width: 1920, height: 1080, color: { range: 'tv', space: 'bt709', transfer: 'bt709', primaries: 'bt709' } }),
        encodeWeb: async (_exec, { out }) => { encodeCalls++; fs.writeFileSync(out, 'WEB-MP4-BYTES'); return out; },
        videoStreamSha256: async (_exec, f) => {
          assert.equal(f, master);
          return fakeStreamHash;
        },
      },
    });

    const r1 = makeRun('20261201-000001-00000000');
    const ctx1 = makeCtx(r1, '20261201-000001-00000000');
    await runSteps(ctx1, [web]);
    assert.equal(encodeCalls, 1);
    const wantVideoSha = sha256File(r1.video);
    const wantMasterSha = sha256File(r1.master);
    assert.equal(ctx1.meta.web.from, 'out/20261201-000001-00000000/work/video.mp4');
    assert.equal(ctx1.meta.web.fromSha256, wantVideoSha);
    assert.equal(ctx1.meta.web.master, 'out/20261201-000001-00000000/master.mp4');
    assert.equal(ctx1.meta.web.masterSha256, wantMasterSha);
    assert.equal(ctx1.meta.web.masterVideoStreamSha256, fakeStreamHash);

    const body1 = runJsonBody(ctx1);
    const step1 = body1.steps.find(s => s.id === 'web');
    assert.equal(step1?.status, 'done');
    assert.equal(step1?.meta?.masterSha256, wantMasterSha);
    assert.equal(step1?.meta?.masterVideoStreamSha256, fakeStreamHash);
    assert.equal(step1?.meta?.fromSha256, wantVideoSha);

    // 二次运行命中缓存：不重新编码，且 run.json 的 web step meta 仍保留来源母版指纹并指向本次运行路径
    const r2 = makeRun('20261201-000002-00000000');
    const ctx2 = makeCtx(r2, '20261201-000002-00000000');
    await runSteps(ctx2, [web]);
    assert.equal(encodeCalls, 1, '输入未变应复用 web 缓存');
    const body2 = runJsonBody(ctx2);
    const step2 = body2.steps.find(s => s.id === 'web');
    assert.equal(step2?.status, 'cached');
    assert.equal(step2?.meta?.master, 'out/20261201-000002-00000000/master.mp4');
    assert.equal(step2?.meta?.from, 'out/20261201-000002-00000000/work/video.mp4');
    assert.equal(step2?.meta?.masterSha256, wantMasterSha);
    assert.equal(step2?.meta?.masterVideoStreamSha256, fakeStreamHash);
    assert.equal(step2?.meta?.fromSha256, wantVideoSha);

    // 若本机有 ffmpeg，实测 media.videoStreamSha256 与 engine/render/lib/video-stream-hash.mjs 同口径，且写容器元数据后不变
    assert.equal(typeof media.videoStreamSha256, 'function', 'tools/film/lib/media.mjs 应导出 videoStreamSha256');
    const ffCheck = spawnSync(media.FFMPEG(), ['-version'], { encoding: 'utf8' });
    if (ffCheck.status === 0) {
      const mp4 = path.join(dir, 'sample.mp4');
      const gen = spawnSync(media.FFMPEG(), [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=0x406080:s=64x64:r=24:d=0.125',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4,
      ], { encoding: 'utf8' });
      assert.equal(gen.status, 0, gen.stderr);
      const got = await media.videoStreamSha256(exec, mp4);
      const ref = await refStreamHash(mp4, async args => {
        const r = spawnSync(media.FFMPEG(), args, { encoding: 'utf8' });
        return { code: r.status, stdout: r.stdout, stderr: r.stderr };
      });
      assert.match(got, /^[0-9a-f]{64}$/);
      assert.equal(got, ref);
      await media.setMetadata(exec, mp4, ['-metadata', 'comment=test-fingerprint']);
      assert.equal(await media.videoStreamSha256(exec, mp4), got, '容器加元数据后母版视频码流指纹不变');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('终渲只跑一段：提示整片出片的命令带 --final；工作版不带', () => {
  const next = final => summarize({ command: 'build', kind: 'build', final, film: { relDir: 'films/demo' }, run: { dir: path.join(ROOT, 'films/demo/out/r1') }, steps: [{ id: 'mix', status: 'done' }], outputs: [], warnings: [] }, { outcome: 'partial' })
    .split('\n').at(-1).split('整片出片：')[1];
  assert.deepEqual([next(true), next(false)], ['beiming film build films/demo --final', 'beiming film build films/demo']);
});

test('叫人重出的命令：用的不是作品自己的档位才带 --profile', () => {
  const film = { relDir: 'films/demo', profileId: 'web-1080p24' };
  assert.equal(rebuildCommand(film, { final: true, profile: { id: 'uhd-2160p24' } }), 'beiming film build films/demo --final --profile uhd-2160p24');
  assert.equal(rebuildCommand(film, { final: true, profile: { id: 'web-1080p24' } }), 'beiming film build films/demo --final');
  const listed = { ...film, raw: { deliveries: ['web-1080p24'] } };
  assert.equal(rebuildCommand(listed, { final: true, profile: { id: 'uhd-2160p24' } }), 'beiming film build films/demo --final', '不在交付清单里的档位带上 --final 会被拒');
  assert.equal(rebuildCommand(listed, { final: false, profile: { id: 'uhd-2160p24' } }), 'beiming film build films/demo --profile uhd-2160p24');
  assert.equal(rebuildCommand({ relDir: 'films/demo', width: 1920, height: 1080, fps: 24 }, { final: false, profile: { id: 'web-1080p24' } }), 'beiming film build films/demo', '没写档位、按画幅对上的也算自己的');
  assert.equal(rebuildCommand(film, { final: false, profile: { id: 'custom', custom: true } }), 'beiming film build films/demo');
});

test('改画幅的工作版：叫人出交付件的命令带 --final', () => {
  const text = summarize({ command: 'build', kind: 'build', final: false, sizeWork: true, film: { relDir: 'films/demo' }, run: { dir: path.join(ROOT, 'films/demo/out/r1') }, steps: [], outputs: [], warnings: [] }, { outcome: 'complete', technicalAcceptance: { status: 'not-run' } });
  assert.match(text, /要交付按档位出：beiming film build films\/demo --final --profile <档位>/);
});

test('运行期间作品目录以外的改动：另一部片同时出片自己写的不算，别的照报', () => {
  const isFilm = d => ['films/a', 'films/b'].includes(d);
  const touched = lines => touchedSince(new Set([' M docs/old.md']), new Set([' M docs/old.md', ...lines]), ['films/a', 'films/a/out'], isFilm).map(t => t.path);
  assert.deepEqual(touched(['?? films/a/review/runs/1.json', '?? films/b/review/runs/20261226-1.json', '?? films/b/review/runs/20261226-1.json.77.tmp', '?? films/b/events.json', ' M films/b/timeline.json', '?? films/b/kinematics.json', '?? films/b/.events.json.place-77-1']), []);
  const real = ['films/b/film.json', 'films/b/review/look-2026-12-26.json', 'docs/review/runs/1.json', 'engine/events.json', 'README.md'];
  assert.deepEqual(touched(real.map(f => ` M ${f}`)), real);
});
