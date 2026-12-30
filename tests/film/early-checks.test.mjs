// 成片质检才会拦的毛病提前说（tools/film/lib/early-checks.mjs）：措辞、什么时候拦、什么时候不说话。
// 质检子进程用假的 exec，场景包用手写的假宿主，不要浏览器、显卡和渲染程序：node --test tests/film/early-checks.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findingsOf, forecastText, pageTexts, soundPrecheck, animaticPicture, animaticSound, hiddenTextProblems } from '../../tools/film/lib/early-checks.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { unhiddenTexts } from '../../engine/pathtrace/bundle.mjs';
import { mix } from '../../engine/render/build.mjs';
import { prepare } from '../../tools/film/lib/native-steps.mjs';
import { deliverSteps, forecast } from '../../tools/film/lib/deliver.mjs';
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
      e => e.code === 4 && /没有接着渲.*door.*68\.4 ms/.test(e.message));
    assert.deepEqual(asked.slice(1, 3), ['sync', wav]);
    const told = [];
    await soundPrecheck(buildCtx(async () => envelope([check('sync.events', note('事件 door：没测到起音'))]), { warn: (code, m) => told.push(m) }), wav);
    assert.deepEqual(told, ['事件 door：没测到起音']);
    told.length = 0;
    await soundPrecheck(buildCtx(async () => ({ code: 3, stdout: '' }), { warn: (code, m) => told.push(m) }), wav);
    assert.match(told.join(), /声画这会儿没查成.*成片质检再查.*退出码 3/);
    told.length = 0;
    await soundPrecheck(buildCtx(async () => ({ code: 2, stdout: JSON.stringify({ ok: false, error: { code: 'usage.nothing-to-check', message: '作品描述没有要求有声的事件' } }) }), { warn: (code, m) => told.push(m) }), wav);
    assert.deepEqual(told, [], '没有要出声的事件，不是没查成');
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

test('一步没做成：最后那句总结说的是原因，不是跟在后面的提示', async () => {
  const say = s => ['-e', `console.error(${JSON.stringify(s)}); process.exit(4)`];
  for (const s of ['错误[contract.x]：没有字体能画「试」\n提示：换一款字体', '没有字体能画「试」', '错误[contract.x]：没有字体能画「试」\n提示：第一行\n接着写的第二行', '错误：没有字体能画「试」\n下一步：换一款字体']) {
    await assert.rejects(exec(process.execPath, say(s), { quiet: true, label: '出图' }), { message: '出图 失败（退出码 4）：没有字体能画「试」' });
  }
  await assert.rejects(exec(process.execPath, ['-e', "throw new Error('palette.json 里没有 sky')"], { quiet: true, label: '出图' }), { message: '出图 失败（退出码 1）：Error: palette.json 里没有 sky' });
  const missing = path.resolve('/没有/palette.json'); // Windows 上前面带盘符
  await assert.rejects(exec(process.execPath, ['-e', `require('fs').readFileSync(${JSON.stringify(missing)})`], { quiet: true, label: '出图' }), { message: `出图 失败（退出码 1）：Error: ENOENT: no such file or directory, open '${missing}'` });
  await assert.rejects(exec(process.execPath, ['-e', "try { JSON.parse('{x') } catch (e) { console.error(e) } console.error('找不到旁白'); process.exit(1)"], { quiet: true, label: '混音' }), /：SyntaxError: .*；找不到旁白$/, '接住了一个错、最后因为别的事退出：两句都说');
  await assert.rejects(exec(process.execPath, say('[vost#0:0/libx264] Error while opening encoder - maybe incorrect width or height\n[out#0/mp4] Nothing was written into output file\nConversion failed!'), { quiet: true, label: '编码' }), /：\[vost#0:0\/libx264\] Error while opening encoder/);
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

test('网页文字：抽帧查到会拦的就逐帧重查，说的数和成片质检一样；只是提醒的不重查，写明是抽帧量的；现在量不出对比度的只说还不知道', async () => {
  const steps = [];
  const found = await pageTexts(async (cmd, args) => {
    const step = args[args.indexOf('--step') + 1];
    steps.push(step);
    return envelope([check('texts.duration', bad(`停留 ${step}`)), check('texts.contrast', note('没测到', { key: 'unmeasured@a' }))]);
  }, { filmFile: 'f', pageDir: 'p', size: [1920, 1080], profile: { id: 'web-1080p24' }, fps: 24 });
  assert.deepEqual(steps, ['4', '1']);
  assert.deepEqual(found.map(f => [f.level, f.message]), [['fail', '停留 1'], ['info', '没测到，够不够要到成片质检才知道']]);
  const brief = [];
  const warned = await pageTexts(async (cmd, args) => { brief.push(args[args.indexOf('--step') + 1]); return envelope([check('texts.duration', note('停留偏短'))]); },
    { filmFile: 'f', pageDir: 'p', size: [1920, 1080], fps: 24 });
  assert.deepEqual(brief, ['4']);
  assert.deepEqual(warned.map(f => [f.level, f.message]), [['warn', '停留偏短'], ['info', '停留时长的准数（上面是隔 4 帧量的，最多差 0.2 秒）到成片质检才有']]);
  let why = '';
  assert.equal(await pageTexts(async () => ({ code: 1, stdout: JSON.stringify({ error: { message: '页面崩了' } }) }), { filmFile: 'f', pageDir: 'p', size: [1920, 1080], fps: 24 }, { onMiss: m => { why = m; } }), null);
  assert.equal(why, '页面崩了');
});

test('停留时长刚过下限、没超出抽帧误差的，也逐帧重查：抽帧说够、一帧一帧数却不够的不漏说；离得远的、批准过可以短的不多等一遍', async () => {
  const ask = async opaqueSec => {
    const steps = [], found = await pageTexts(async (cmd, args) => {
      steps.push(args[args.indexOf('--step') + 1]);
      return envelope([{ ...check('texts.duration', ...(steps.at(-1) === '1' ? [bad('只停了 0.71 秒')] : [])), evidence: { rows: [{ opaqueSec, needSec: 0.8 }] } }]);
    }, { filmFile: 'f', pageDir: 'p', size: [1920, 1080], fps: 24 });
    return [steps.join(), found.map(f => f.message).join()];
  };
  assert.deepEqual(await ask(0.833), ['4,1', '只停了 0.71 秒']);
  assert.deepEqual(await ask(1), ['4', '']);
  assert.deepEqual(await ask(0.5), ['4', ''], '低于下限、又没有报会拦的，就是批准过的');
});

test('小样最后那句话：「除了对比度」只在对比度没量到的时候说', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'early-say-'));
  try {
    fs.writeFileSync(path.join(dir, 'index.html'), '');
    const say = async found => {
      const told = [], ctx = buildCtx(async (cmd, args) => envelope(args[1] === 'texts' ? [found] : []), {
        kind: 'animatic', film: { dir, pageDir: dir, route: 'a', events: [] }, run: { dir, work: dir }, art: { animatic: 'a.mp4' },
        profile: { id: 'web-1080p24', width: 1920, height: 1080 }, fps: 24, log: m => told.push(m), warn: (id, m) => told.push(m),
      });
      await forecast.run(ctx);
      return told.join();
    };
    assert.match(await say(check('texts.contrast', note('没测到', { key: 'unmeasured@a' }))), /画面异常、文字（除了对比度）没查出会被拦的/);
    assert.match(await say(check('texts.duration', note('停留偏短'))), /画面异常、文字没查出会被拦的/);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('小样最后一步也查声画：B 用素材准备出的混音，别的用配乐那一步的；有对白表、还没有混音的不查，也不说查过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'early-sync-'));
  try {
    const wav = path.join(dir, 'mix.wav'), own = path.join(dir, 'media', 'mix.wav');
    fs.mkdirSync(path.dirname(own));
    const step = async (route, art, off = true) => {
      const heard = [], told = [], ctx = buildCtx(async (cmd, args) => { if (args[1] === 'sync') heard.push(args[2]); return envelope(args[1] === 'sync' && off ? [check('sync.events', bad('声音早了 68.4 ms'))] : []); }, {
        kind: 'animatic', film: { dir, pageDir: dir, route, events: [], ...(route === 'b' && { native: { audio: {} } }) }, run: { dir, work: dir }, art: { animatic: 'a.mp4', ...art },
        profile: { id: 'web-1080p24', width: 1920, height: 1080 }, fps: 24, log: m => told.push(m), warn: (id, m) => told.push(m),
      });
      return [heard, (await forecast.run(ctx)).wouldBlock, /声画/.test(told.join())];
    };
    assert.deepEqual(await step('c', { mix: wav }), [[], [], false], '混音文件还没有');
    for (const f of [wav, own]) fs.writeFileSync(f, 'x');
    assert.deepEqual(await step('c', { mix: wav }), [[wav], ['声音早了 68.4 ms'], false]);
    assert.deepEqual(await step('c', { mix: wav }, false), [[wav], [], true], '没查出来的，说声画也查过');
    assert.deepEqual(await step('b', {}), [[own], ['声音早了 68.4 ms'], false]);
    fs.writeFileSync(path.join(dir, 'dialogue.json'), '{}');
    assert.deepEqual(await step('c', { mix: wav }), [[], [], false], '有对白表时小样是替身配音');
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('小样画面：半分辨率下位置对不上的提醒不报；声画拿混音本身查，不听小样里压过的声音，没有混音就不查', async () => {
  let asked = null;
  const found = await animaticPicture({ ...buildCtx(async (cmd, args) => { asked = args; return envelope([check('delivery.size', bad('半分辨率')), check('visual.black', bad('黑场')), check('visual.edge-line', note('竖边'))]); }), art: { animatic: 'a.mp4' } });
  assert.deepEqual(found.map(f => f.message), ['黑场']);
  assert.match(asked[asked.indexOf('--skip') + 1], /texts.*sync/);
  const wav = path.join(os.tmpdir(), `early-sound-${process.pid}.wav`);
  fs.writeFileSync(wav, 'x');
  try {
    const sound = await animaticSound(buildCtx(async (cmd, args) => { asked = args; return envelope([check('sync.events', bad('声音早了 68.4 ms'))]); }), wav);
    assert.deepEqual([asked.slice(1, 3), sound.map(f => f.message)], [['sync', wav], ['声音早了 68.4 ms']]);
  } finally { await fsRetryRm(wav, { force: true }); }
  assert.equal(await animaticSound(buildCtx(async () => assert.fail('没有混音，不该查')), null), null);
  const missed = [], broken = buildCtx(async () => ({ code: 3, stdout: '' }));
  assert.equal(await animaticPicture({ ...broken, art: { animatic: '/x.mp4' }, run: { work: '/w' } }, why => missed.push(why)), null);
  assert.deepEqual(missed, ['质检退出码 3']);   // 没查成要说得出原因，不能和查过没事一个样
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
