// 成片质检才会拦的毛病提前说（tools/film/lib/early-checks.mjs）：措辞、什么时候拦、什么时候不说话。
// 质检子进程用假的 exec，场景包用手写的假宿主，不要浏览器、显卡和渲染程序：node --test tests/film/early-checks.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findingsOf, forecastText, pageTexts, soundPrecheck, animaticPicture, hiddenTextProblems } from '../../tools/film/lib/early-checks.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { unhiddenTexts } from '../../engine/pathtrace/bundle.mjs';
import { mix } from '../../engine/render/build.mjs';
import { prepare } from '../../tools/film/lib/native-steps.mjs';
import { deliverSteps } from '../../tools/film/lib/deliver.mjs';
import { runSteps } from '../../tools/film/lib/pipeline.mjs';
import { exec } from '../../tools/film/lib/proc.mjs';

const envelope = checks => ({ code: checks.some(c => c.findings.some(f => f.status === 'fail')) ? 4 : 0, stdout: JSON.stringify({ result: { checks } }) });
const check = (id, ...findings) => ({ id, findings });
const bad = (message, more = {}) => ({ status: 'fail', key: 'k', message, ...more });
const note = (message, more = {}) => ({ status: 'warn', key: 'k', message, ...more });

test('一条发现写成一句：是什么、第几帧、怎么改；豁免过的不说', () => {
  const found = findingsOf([check('visual.black', bad('黑场', { frames: [0, 4], hint: '删掉开头的黑' }), { status: 'waived', key: 'k', message: '批过的' }), check('texts.contrast', bad('未执行：x', { key: 'not-run' })), check('texts.duration', note('「甲」第 3 帧停留短'))]);
  assert.deepEqual(found.map(f => [f.level, f.message]), [['fail', '黑场（第 0 帧）。改法：删掉开头的黑'], ['warn', '「甲」第 3 帧停留短']]);
});

test('缺字一个字一条：同一个原因的合成一句，原因不同的分开说', () => {
  const lost = (ch, why) => bad(`「${ch}」${why}`, { key: `glyph@${ch}`, target: ch, detail: { why } });
  const found = findingsOf([check('texts.glyphs', lost('墨', '不是网页字体'), lost('滴', '不是网页字体'), lost('鲲', '子集里没有'))]);
  assert.deepEqual(found.map(f => f.message), ['2 个字是同一个原因（墨滴），头一个：「墨」不是网页字体', '「鲲」子集里没有']);
});

test('小样的话：有几条会被拦；没有就一行说完；小样最后一步就是它', () => {
  assert.equal(deliverSteps({ kind: 'animatic' }).at(-1).id, 'forecast');
  assert.match(forecastText([{ level: 'fail', message: '甲' }, { level: 'warn', message: '乙' }], ['画面异常']), /会被拦的有 1 条：\n {2}1\. 甲\n另有要留意的 1 条：\n {2}- 乙/);
  assert.equal(forecastText([], ['画面异常', '文字']), '照这样出整片：画面异常、文字没查出会被拦的');
  assert.match(forecastText([{ level: 'info', message: '「听雪」分不出字和背景' }], ['文字（除了对比度）']), /^照这样出整片：文字（除了对比度）没查出会被拦的\n还不知道：「听雪」/);
});

const buildCtx = (exec, more = {}) => ({
  kind: 'build', opts: {}, sizeWork: false, film: { dir: os.tmpdir(), relDir: 'films/x', events: [{ id: 'a' }] }, run: { dir: os.tmpdir(), work: os.tmpdir() },
  filmEffective: null, profile: { id: 'web-1080p24' }, exec,
  fail: (code, id, message) => { throw Object.assign(new Error(message), { code, id }); }, ...more,
});

test('混音完先查声画：会被拦的当场停（退出码 4），提醒和查不了的放行', async () => {
  const wav = path.join(os.tmpdir(), `early-${process.pid}.wav`);
  fs.writeFileSync(wav, 'x');
  try {
    let asked = null;
    await assert.rejects(soundPrecheck(buildCtx(async (cmd, args) => { asked = args; return envelope([check('sync.events', bad('事件 door：声音比结果帧早 68.4 ms'))]); }), wav),
      e => e.code === 4 && /整片没有渲.*door.*68\.4 ms/.test(e.message));
    assert.deepEqual(asked.slice(1, 3), ['sync', wav]);
    const told = [];
    await soundPrecheck(buildCtx(async () => envelope([check('sync.events', note('事件 door：没测到起音'))]), { warn: (code, m) => told.push(m) }), wav);
    assert.deepEqual(told, ['事件 door：没测到起音']);
    await soundPrecheck(buildCtx(async () => ({ code: 3, stdout: '' })), wav);
    const never = async () => assert.fail('这种情况不该查');
    await soundPrecheck(buildCtx(never, { opts: { noQa: true } }), wav);
    await soundPrecheck(buildCtx(never, { sizeWork: true }), wav);
    await soundPrecheck(buildCtx(never, { kind: 'animatic' }), wav);
  } finally { await fsRetryRm(wav, { force: true }); }
});

test('混音新做的、复用缓存的都过一遍声画；B 的混音是素材准备那一步出的', async () => {
  const seen = [], dir = path.join(os.tmpdir(), `early-b-${process.pid}`), b = { film: { dir, native: { audio: {} } }, opts: {}, exec: async () => ({}), afterMix: async (ctx, wav) => seen.push(wav) };
  await prepare.run(b);
  await prepare.restored(b);
  assert.deepEqual(seen.splice(0), Array(2).fill(path.join(dir, 'media', 'mix.wav')));
  await mix.restored({ art: { mix: '/x/mix.wav' }, opts: {}, kind: 'animatic', afterMix: async (ctx, wav) => seen.push(wav) });
  await mix.restored({ art: {}, opts: {}, kind: 'animatic' });
  assert.deepEqual(seen, ['/x/mix.wav']);
});

test('复用混音时被拦停：运行记录里这一步是失败，带原因，不停在没跑完的样子', async () => {
  for (const restored of [async () => { throw new Error('没对上'); }, () => { throw new Error('没对上'); }]) {
    const ctx = { art: {}, meta: {}, steps: [], timing: {}, run: { id: 'r', dir: os.tmpdir() }, log() {} };
    await assert.rejects(runSteps(ctx, [{ id: 'mix', title: '混音', key: () => 'k', cacheHit: () => ({ runId: 'r0' }), restored, run: async () => assert.fail('有缓存，不该重跑') }]), /没对上/);
    assert.deepEqual([ctx.steps[0].status, ctx.steps[0].error], ['failed', '没对上']);
  }
});

test('被叫停的渲染进程收尾时说的话不进终端，免得排在真正的原因前面', { skip: process.platform === 'win32' }, async () => {
  const ac = new AbortController(), said = [], write = process.stderr.write;
  process.stderr.write = s => { said.push(String(s)); if (/开始/.test(s)) ac.abort(new Error('声音和画面没对上')); return true; };
  try {
    await assert.rejects(exec(process.execPath, ['-e', "process.on('SIGTERM', () => { console.error('错误[signal.sigterm]'); process.exit(143); }); console.error('开始'); setInterval(() => {}, 1000);"], { signal: ac.signal }),
      e => /没对上/.test(e.message) && /signal\.sigterm/.test(e.details.stderr));
  } finally { process.stderr.write = write; }
  assert.deepEqual(said.filter(s => /signal/.test(s)), []);
});

test('网页文字：抽帧查到毛病就逐帧重查，说的数和成片质检一样；现在量不出对比度的只说还不知道', async () => {
  const steps = [];
  const found = await pageTexts(async (cmd, args) => {
    const step = args[args.indexOf('--step') + 1];
    steps.push(step);
    return envelope([check('texts.duration', bad(`停留 ${step}`)), check('texts.contrast', note('没测到', { key: 'unmeasured@a' }))]);
  }, { filmFile: 'f', pageDir: 'p', size: [1920, 1080], profile: { id: 'web-1080p24' }, fps: 24 });
  assert.deepEqual(steps, ['4', '1']);
  assert.deepEqual(found.map(f => [f.level, f.message]), [['fail', '停留 1'], ['info', '没测到，够不够要到成片质检才知道']]);
  let why = '';
  assert.equal(await pageTexts(async () => ({ code: 1, stdout: JSON.stringify({ error: { message: '页面崩了' } }) }), { filmFile: 'f', pageDir: 'p', size: [1920, 1080], fps: 24 }, { onMiss: m => { why = m; } }), null);
  assert.equal(why, '页面崩了');
});

test('小样画面：半分辨率下位置对不上的提醒不报；没有混音不查声画', async () => {
  let asked = null;
  const found = await animaticPicture({ ...buildCtx(async (cmd, args) => { asked = args; return envelope([check('delivery.size', bad('半分辨率')), check('visual.black', bad('黑场')), check('visual.edge-line', note('竖边'))]); }), art: { animatic: 'a.mp4' } }, { sync: false });
  assert.deepEqual(found.map(f => f.message), ['黑场']);
  assert.match(asked[asked.indexOf('--skip') + 1], /texts.*sync/);
});

// 假场景包：宿主按 hideTexts 决定字看不看得见。hide=false 就是「没按 ctx.hideTexts 藏字」
function fakeBundle(dir, hide) {
  const file = path.join(dir, `b-${hide}.js`);
  fs.writeFileSync(file, `globalThis.__BEIMING_FILM_BOOT__ = ${JSON.stringify({ film: { id: 'x', output: { frameCount: 10 }, shots: [] }, fps: 24 })};\n
    let hidden = false, made = false;
    globalThis.__threert = { setup() {}, seek() {}, setState(s) { hidden = JSON.parse(s).hideTexts; }, sync() {
      if (!made) { made = true; __engine.object(1, { kind: 'mesh' }); }
      __engine.visible(1, ${hide} ? !hidden : true);
    } };`);
  return file;
}
const textFrames = [2, 3, 4].map(frame => ({ frame, items: [{ id: 'title', text: '雨歇', alpha: 1 }] }));

test('D 场景里的字没藏掉：开、关文字两次画面一样就报，藏得掉的不报，豁免照认', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'early-pt-'));
  try {
    assert.deepEqual(await unhiddenTexts(fakeBundle(dir, false), textFrames), [{ id: 'title', text: '雨歇', frame: 3 }]);
    assert.deepEqual(await unhiddenTexts(fakeBundle(dir, true), textFrames), []);
    const textsFile = path.join(dir, 'texts.json');
    fs.writeFileSync(textsFile, JSON.stringify({ frames: textFrames }));
    const film = { dir, id: 'x', raw: {} };
    const [one] = await hiddenTextProblems(film, fakeBundle(dir, false), textsFile);
    assert.match(one.message, /「雨歇」第 3 帧.*没按 ctx\.hideTexts 藏字.*改法/);
    const waived = { ...film, raw: { qa: { waivers: [{ check: 'texts.glyphs', target: 'title', reason: '故意的', approvedBy: '王', quote: '可以', source: '对话' }] } } };
    assert.deepEqual(await hiddenTextProblems(waived, fakeBundle(dir, false), textsFile), []);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});
