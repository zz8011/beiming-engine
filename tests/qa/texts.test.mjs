// qa texts：文字夹具页面（tests/qa/fixtures/texts-page）里 15 条字各踩一项：缺字（六种写法）、没说是什么字体、出画、停留太短、对比度低、自己画的笔画（只请人看），合格的那条什么都不报。
// 需要无头浏览器（beiming setup 装的 chromium-headless-shell）；没有就跳过并写明原因。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { qa, check, haveBrowser, ROOT, FIXTURES, TEST_PROFILES } from './helpers.mjs';
import { runTexts, readingUnits, parseFontSpec, measureContrast, cjkBreaks } from '../../tools/qa/checks/texts.mjs';
import { loadProfiles, resolveProfile } from '../../tools/qa/lib/profiles.mjs';
import { fontInventoryOffscreen } from '../../tools/qa/lib/offscreen.mjs';
import { loadCanvas } from '../../engine/offscreen/canvas.mjs';
import { PROBE } from '../../engine/render/lib/page-probe.mjs';

const skip = haveBrowser() ? false : '没有无头浏览器（beiming setup 安装 playwright-core 1.63.0 配套的 headless shell），跳过';
const PAGE = path.join(FIXTURES, 'texts-page');

let r;
const bad = id => (check(r.env, id)?.findings || []).filter(f => f.status === 'fail').map(f => f.target);

test('文字夹具：每项检查只抓到它该抓的那条字，exit 4', { skip }, () => {
  r = qa(['texts', '--film', PAGE, '--profiles-file', TEST_PROFILES]);
  assert.equal(r.code, 4, r.stderr);
  assert.equal(check(r.env, 'texts.contract').status, 'pass');
  assert.deepEqual(bad('texts.glyphs').sort(), ['图', '鳍', '鸿', '鹄', '鹏', '镜', '送', '已', '发', '眼', '距', '中', '分'].sort());
  assert.deepEqual(bad('texts.inframe'), ['out']);
  assert.deepEqual(bad('texts.safe-area'), ['out']);
  assert.deepEqual(bad('texts.duration'), ['short']);
  assert.deepEqual(bad('texts.contrast'), ['lowc']);
  const lowContrast = check(r.env, 'texts.contrast').evidence.rows.find(row => row.id === 'lowc');
  assert.equal(lowContrast.frame, 24, '没有渲染记录的旧片仍取 48 个并列峰值的中间帧');
  const ok = r.env.result.checks.flatMap(c => (c.findings || []).filter(f => f.target === 'ok' && f.status === 'fail'));
  assert.deepEqual(ok, [], '合格的那条字不该有硬失败');
});

test('缺字按 cmap 判：报出「图」和字体名，不是只看 document.fonts.check', { skip }, () => {
  const g = check(r.env, 'texts.glyphs');
  const f = g.findings.find(x => x.target === '图');
  assert.match(f.message, /U\+56FE/);
  assert.match(f.message, /QA SC/);
  const face = g.evidence.faces.find(x => x.family === 'QA SC');
  assert.equal(face.status, 'loaded', '字体本身加载成功（document.fonts.check 会说没问题），缺的是子集里的字');
  assert.ok(face.glyphs > 50);
});

test('自己画的笔画（写了 drawn: true）：只请人看那一帧，不拦；字体里碰巧有这几个字也一样要看', { skip }, () => {
  for (const [id, text] of [['strokes', '鲲跃'], ['drawn', '钟乐']]) {
    const [f, ...more] = check(r.env, 'texts.glyphs').findings.filter(x => x.target === id);
    assert.deepEqual([f.status, more.length], ['warn', 0]);
    assert.match(f.message, new RegExp(`「${text}」是自己画的.*请人看第 \\d+ 帧`));
  }
});

test('没写 font 也没写 drawn、加载的字体里又有这几个字：请人看，两条出路都说清；别的行用网页字体写过，不能替它作证', { skip }, () => {
  const [f, ...more] = check(r.env, 'texts.glyphs').findings.filter(x => x.target === 'unsaid');
  assert.deepEqual([f.status, more.length], ['warn', 0]);
  assert.match(f.message, /「聘书」没报字体.*请人看第 \d+ 帧/);
  assert.match(f.hint, /写上 font.*写上 drawn: true/);
});

test('同一个字先用网页字体写过、后来又用系统字体写：照系统字体拦，不看谁先写', { skip }, () => {
  assert.match(check(r.env, 'texts.glyphs').findings.find(f => f.target === '眼').message, /落到通用字体族 serif.*出现在「眼距」/);
});

test('字体还没放进页面就写好、之后只贴图：名字写对了也拦，说是写早了；字体到了以后又重画过的不算', { skip }, () => {
  const all = check(r.env, 'texts.glyphs').findings;
  assert.match(all.find(f => f.target === '中').message, /字体还没加载完.*出现在「中分」/);
  assert.deepEqual(all.filter(f => ['奇', '未', 'redrawn'].includes(f.target)), []);
});

test('没报字体、其实是系统字体写的：开页就写好再贴图的、网页元素写的都照缺字拦，不降成「请人看」', { skip }, () => {
  const all = check(r.env, 'texts.glyphs').findings;
  for (const [ch, id, text] of [['鹏', 'baked', '鹏鳍'], ['已', 'sysfont', '已发'], ['鹄', 'dom', '鸿鹄']]) {
    assert.match(all.find(f => f.target === ch).message, new RegExp(`落到通用字体族 serif.*出现在「${text}」`));
    assert.deepEqual(all.filter(f => f.target === id), []);
  }
});

test('报的字体是对的、写字时名字拼错了：照系统字体拦，说出拼错的那个名字', { skip }, () => {
  assert.match(check(r.env, 'texts.glyphs').findings.find(f => f.target === '镜').message, /字体族「QA SCC」不是页面加载的网页字体.*出现在「镜送」/);
});

test('画布颜色写错了，浏览器不吭声、接着用上一次的颜色：检查替它说，写对的不冒', { skip }, () => {
  assert.deepEqual(r.stderr.match(/画布不认识这个颜色：.*?）/g), ['画布不认识这个颜色：inkk（strokeStyle）', '画布不认识这个颜色：undefined（shadowColor）']);
});

test('豁免：用户批准的豁免把停留时长那条放行；agent 自己批准的无效', { skip }, () => {
  const ok = path.join(FIXTURES, 'waivers.sample.json');
  const r2 = qa(['texts', '--film', PAGE, '--profiles-file', TEST_PROFILES, '--waivers', ok, '--no-contrast']);
  const d = check(r2.env, 'texts.duration');
  const short = d.findings.find(f => f.target === 'short');
  assert.equal(short.status, 'waived');
  assert.equal(short.waiver.approvedBy, '用户');
  assert.ok(r2.env.warnings.some(w => /agent 自己/.test(w)), '署名 agent 的豁免要被忽略并报 warning');
});

// 只有一帧的渲染记录；inked 是开页以来写过的 [写了什么, 用的字体, 那时字体到没到]，runs、dom 是这一帧的画字调用和网页元素，Demo 是页面加载的网页字体
const glyphs = async (items, inked, { runs = [], dom = [] } = {}) => {
  const bin = fs.readFileSync(path.join(ROOT, 'fonts/Barlow-500.woff2')).toString('base64');
  const r2 = await runTexts({ profile: resolveProfile(loadProfiles(), 'web-1080p24'), size: [640, 360], contrast: false, recorded: {
    fps: 24, frameCount: 1, origin: 'http://page.invalid', externalRequests: [], info: { hasTexts: true, dur: 1 / 24 },
    fonts: { faces: [{ family: 'Demo', weight: '500', style: 'normal', status: 'loaded', bin }], set: [], errors: [], inked },
    frames: [{ f: 0, texts: [items].flat().map(item => ({ id: 't', box: [80, 80, 60, 20], alpha: 1, ...item })), runs, dom }] } });
  return r2.checks.find(c => c.id === 'texts.glyphs').findings;
};
const DEMO = '500 20px Demo';

const SERIF = '20px serif', MONO = '20px monospace';
/** 这几行字判成什么：[会拦的字, 请人看的条目] */
const judge = async (items, inked, seen) => {
  const found = await glyphs(items, inked, seen), of = (status, k) => found.filter(f => f.status === status).map(f => f[k]).sort().join(' ');
  return [of('fail', 'target'), of('warn', 'key')];
};
const spell = (text, font) => [...new Set(text)].map(ch => [ch, font]);

test('写字记录：肯定是这一行、又是系统字体的才拦；对的错的都写过、分不清是哪一次的请人看；每帧现写着、看得见的不冤枉', async () => {
  const seen = (text, more) => ({ runs: [{ text, font: DEMO, attached: true, box: [80, 80, 140, 100], alpha: 1, ...more }] });
  const all = '0 6 :', look = 'mixed@t', two = [{ id: 'a', text: 'AI', font: DEMO }, { id: 'b', text: 'KM', font: DEMO }];
  for (const [name, want, inked, on, items = { text: '06:00', font: DEMO }] of [
    // 肯定是它
    ['整行有一次是系统字体，不看先后', [all, ''], [['06:00', DEMO], ['06:00', SERIF]]],
    ['反过来写也一样', [all, ''], [['06:00', SERIF], ['06:00', DEMO]]],
    ['对的那份写在没挂到页面的画布上', [all, ''], [['06:00', SERIF]], seen('06:00', { attached: false })],
    ['对的那份全透明', [all, ''], [['06:00', SERIF]], seen('06:00', { alpha: 0 })],
    ['对的那几个字在画面另一角', [all, ''], [['06:00', SERIF]], seen('06:00', { box: [500, 300, 560, 320] })],
    ['贴上来的带着装饰，没有一次写对过', [all, ''], [['· 06:00 ·', SERIF]]],
    ['两行字一次写成一句', ['A I K M', ''], [['AI KM', SERIF]], {}, two],
    ['报的是小写，画的时候转成大写', ['k m', ''], [['KM', SERIF]], {}, { text: 'km', font: DEMO }],
    ['后半截只用系统字体写过，前半截写对了也不能替它作证', ['0 :', ''], [['06', DEMO], [':00', SERIF]]],
    ['字体没到就写了', [all, ''], [['06:00', DEMO, false]]],
    ['每帧现写的只有前半截，后半截是系统字体写好再贴的', ['0 :', ''], [['06', DEMO], [':00', SERIF]], seen('06')],
    ['后半截是系统字体，道具上另有一个数字：只报后半截的', ['0 :', ''], [['06', DEMO], [':00', SERIF], ['6', MONO]]],
    // 分不清：可能是它，也可能是道具、招牌
    ['片名一个字一个字写，道具上有一个同样的字', ['', look], [...spell('06:00', DEMO), ['6', MONO]]],
    ['片名整行写，钟面上的数字凑齐了整行', ['', look], [['06:00', DEMO], ...spell('06:', MONO)]],
    ['一个字的片名和楼层数字一样', ['', look], [['6', DEMO], ['6', MONO]], {}, { text: '6', font: DEMO }],
    ['整行写对过，又有一大半用系统字体写', ['', look], [['10KM%', DEMO], ['10', SERIF], ['KM', SERIF]], {}, { text: '10KM%', font: DEMO }],
    ['系统字体只写过其中几个字，剩下的没有记录', ['', look], [['0', SERIF], ['6', SERIF]]],
    // 不关它的事
    ['这一行每帧现写着，门牌上一字不差的是系统字体', ['', ''], [['06:00', MONO]], seen('06:00')],
    ['招牌上的字对不上', ['', ''], [['06:00', DEMO], ['ROOM 6 : OPEN', MONO]]],
    ['一字不差的是另一行，只算那一行的', ['0 6 :', ''], [['AT 06:00', DEMO], ['06:00', SERIF]], {}, [{ id: 'a', text: 'A 06:00', font: DEMO }, { id: 'b', text: '06:00', font: DEMO }]],
    ['字体没到时写过一遍，到了又重写一遍', ['', ''], [['06:00', DEMO, false], ['06:00', '500 30px Demo', true]]],
  ]) assert.deepEqual(await judge(items, inked, on), want, name);
  assert.match((await glyphs({ text: '06:00', font: DEMO }, [['· 06:00 ·', SERIF]]))[0].message, /系统字体.*出现在「· 06:00 ·」，字体 20px serif/, '说的是写错的那一句，照着能找到');
  assert.match((await glyphs({ text: '06:00', font: DEMO }, [['06:00', DEMO], ['6', MONO]]))[0].message, /「6」用 20px monospace 写过.*请人看第 0 帧/);
});

test('没报字体的一行：开页时用网页字体写好再贴图的算查过了；写了 drawn 的总要人看；什么都没说的，加载的字体里有就请人看、没有就拦', async () => {
  const say = async (item, inked) => (await glyphs(item, inked)).map(f => [f.status, f.key]);
  assert.deepEqual(await say({ text: '06 00' }, [['06', DEMO], ['0', DEMO]]), []);
  assert.deepEqual(await say({ text: '06', drawn: true }, [['06', DEMO]]), [['warn', 'byhand@t']]);
  assert.deepEqual(await say({ text: '06' }, [['06:00', DEMO]]), [['warn', 'unfonted@t']]);
  assert.deepEqual(await say({ text: '06' }, []), [['warn', 'unfonted@t']]);
  assert.deepEqual(await say({ text: '06鲲' }, []), [['fail', 'unfonted@t']]);
  assert.match((await glyphs({ text: '06:00' }, [['0', '20px serif']]))[0].message, /没报字体，也认不出.*「0」用 20px serif 写过/, '说清是哪一句、哪款字体');
  // 片名是一个字一个字写的，「0」「6」是它的，不能替另一行作证
  assert.deepEqual(await say([{ text: '06:00', font: DEMO }, { id: 'sdf', text: '06' }], [['0', DEMO], ['6', DEMO], [':', DEMO]]), [['warn', 'unfonted@sdf']]);
  const run = (text, attached, box = [80, 80, 140, 100]) => ({ text, font: DEMO, attached, box, alpha: 1 });
  // 片名的字这一帧才写进离屏画布：「0」对得上，也不能把片名的字体安到「08」头上
  assert.deepEqual((await glyphs([{ text: '06:00', font: DEMO }, { id: 'sdf', text: '08' }], [['0', DEMO], ['6', DEMO], [':', DEMO]], { runs: ['0', '6', ':'].map(t => run(t, false)) })).map(f => f.key), ['unfonted@sdf']);
  // 看得见、落在方框里的就是这一行：画布上的、网页元素（SVG 的 <text> 也是）都认；隔得远的不认
  for (const [seen, want] of [[{ runs: [run('06', true)] }, []], [{ dom: [run('06')] }, []], [{ dom: [run('06', undefined, [400, 300, 460, 320])] }, ['unfonted@svg']]]) {
    assert.deepEqual((await glyphs([{ text: '06:00', font: DEMO }, { id: 'svg', text: '06' }], [], seen)).map(f => f.key), want);
  }
  // drawn 不是后门：这几个字真的用系统字体写过，照缺字拦；只是写着像的，在那句「请人看」里点出来
  assert.deepEqual(await say({ text: '6', drawn: true }, [['6', '20px serif']]), [['warn', 'byhand@t'], ['fail', 'glyph@6']]);
  assert.match((await glyphs({ text: '鲲', drawn: true }, [['《鲲》', '20px serif']]))[0].message, /是自己画的.*「《鲲》」用 20px serif 写过/);
  assert.deepEqual(await say({ text: '06鲲', drawn: 'true' }, []), [['fail', 'unfonted@t']], '只认 true，写成字符串的当没写');
  assert.deepEqual(await say({ text: '06鲲', alpha: 0 }, []), [['fail', 'unfonted@t']], '一直看不见的也照拦，和报了字体的一样');
});

test('旧的渲染记录照样读：逐字记、每个字一款字体的，和完全没有这一项的', async () => {
  const say = async (item, inked) => (await glyphs(item, inked)).map(f => [f.status, f.key]);
  assert.deepEqual(await say({ text: '06' }, [['0', DEMO], ['6', DEMO]]), []);
  assert.deepEqual(await say({ text: '06' }, [['0', DEMO], ['6', '20px serif']]), [['fail', 'glyph@6']]);
  assert.deepEqual(await say({ text: '06' }), []);
  assert.deepEqual(await say({ text: '鲲' }), [['fail', 'unfonted@t']]);
});

const canvas = await loadCanvas().catch(() => null);
test('写字记录有两份写法（网页探针、离屏画布），记出来一样：换了字体要记，只换字号不重复记', { skip: canvas ? false : '没有 @napi-rs/canvas' }, async () => {
  const write = c => { for (const font of ['20px Demo', '22.5px Demo', '20px serif']) { c.font = font; c.fillText('听雪', 0, 8); c.strokeText('听雪', 0, 8); } };
  const said = pairs => [...pairs].map(([text, font]) => [text, parseFontSpec(font).families]);
  const want = [['听雪', ['Demo']], ['听雪', ['serif']]];
  class Pen { fillText() {} strokeText() {} }
  Object.assign(globalThis, { window: { CanvasRenderingContext2D: Pen }, HTMLCanvasElement: class { getContext() {} } });   // 探针装进一个假窗口，不用开浏览器
  try { PROBE(null); write(new Pen()); assert.deepEqual(said(window.__BMQA.inked.values()), want); } finally { delete globalThis.window; delete globalThis.HTMLCanvasElement; }
  const inked = new Map();
  globalThis.__BMQA_OFFSCREEN = { inked };
  try { write(canvas.createCanvas(8, 8).getContext('2d')); } finally { globalThis.__BMQA_OFFSCREEN = null; }
  assert.deepEqual(said((await fontInventoryOffscreen({ inked })).inked), want);
});

test('读字单位与字体简写解析（纯函数）', () => {
  assert.equal(readingUnits('远洋聘书 · 回复截止 06:00'), 10);
  assert.equal(readingUnits('BEIMING ENGINE · WEBGL TOON'), 4);
  assert.deepEqual(parseFontSpec('italic 600 22px "BM HUD SC", "Noto Sans SC", sans-serif'), { style: 'italic', weight: 600, families: ['BM HUD SC', 'Noto Sans SC', 'sans-serif'] });
  assert.deepEqual(parseFontSpec('22px Barlow').families, ['Barlow']);
});

test('对比度测量：白字压黑底约 21:1，灰字压灰底低于 3:1（纯函数）', () => {
  const mk = (w, h, fill) => ({ width: w, height: h, data: new Uint8Array(w * h * 4).map((_, i) => (i % 4 === 3 ? 255 : fill)) });
  const paint = (img, box, v) => { for (let y = box[1]; y < box[3]; y++) for (let x = box[0]; x < box[2]; x++) { const i = (y * img.width + x) * 4; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; } };
  const off = mk(80, 40, 0), on = mk(80, 40, 0);
  for (let k = 0; k < 6; k++) paint(on, [10 + k * 10, 12, 14 + k * 10, 28], 255);   // 6 道竖笔画
  const m = measureContrast(on, off, [8, 10, 72, 30]);
  assert.ok(m.separable && m.ratio > 20, JSON.stringify(m));
  const off2 = mk(80, 40, 90), on2 = mk(80, 40, 90);
  for (let k = 0; k < 6; k++) paint(on2, [10 + k * 10, 12, 14 + k * 10, 28], 140);
  const m2 = measureContrast(on2, off2, [8, 10, 72, 30]);
  assert.ok(m2.separable && m2.ratio < 3, JSON.stringify(m2));

  // 浅底深字的竖牌子挂在暗墙上：字的底色是牌子，不是牌子外面的墙。换成和牌子一样深的字，仍要判看不清
  const sign = ink => {
    const wall = mk(200, 260, 30); paint(wall, [70, 40, 130, 220], 230);
    const lit = { ...wall, data: wall.data.slice() };
    for (const y of [60, 90, 140, 170]) paint(lit, [80, y, 120, y + 8], ink);
    for (const x of [84, 108]) for (const y of [60, 140]) paint(lit, [x, y, x + 6, y + 38], ink);
    return measureContrast(lit, wall, [70, 40, 130, 220]);
  };
  assert.ok(sign(25).ratio > 12, JSON.stringify(sign(25)));
  assert.ok(sign(190).ratio < 3, JSON.stringify(sign(190)));
});

test('行首行尾禁则（纯函数）：硬换行分出的每一行单独查，规则表来自 cjk.js', () => {
  assert.deepEqual(cjkBreaks('你好，世界。\n（再见'), []);
  assert.deepEqual(cjkBreaks('远洋聘书\n回复截止'), []);
  assert.deepEqual(cjkBreaks('你好\n，世界').map(v => [v.kind, v.ch]), [['line-start', '，']]);
  assert.deepEqual(cjkBreaks('好（\n你').map(v => [v.kind, v.ch]), [['line-end', '（']]);
});
