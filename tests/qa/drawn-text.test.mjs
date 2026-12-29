// D 路线的 texts.glyphs：不信作品自己报的文字，拿同一帧开、关文字两张图和同一款字体画的参考形状逐字比对。
// 画面在这里用画布现画（底牌＋字），字体用随仓库的 58 个字（fonts/NotoSansSC-var.woff2）顶替锁定的完整字体：不联网、不要显卡。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadCanvas } from '../../engine/offscreen/canvas.mjs';
import { renderTitle } from '../../engine/pathtrace/title.mjs';
import { loadLock, sha256File } from '../../tools/fonts/lock.mjs';
import { runTextsFromJson } from '../../tools/qa/checks/texts.mjs';
import { compareGlyphs } from '../../tools/qa/lib/drawn-text.mjs';
import { loadProfiles, resolveProfile } from '../../tools/qa/lib/profiles.mjs';
import { ROOT, cleanup, tmp } from './helpers.mjs';

after(cleanup);
const FONT_FILE = 'NotoSansSC-var.woff2', FILE = path.join(ROOT, 'fonts', FONT_FILE);
const lock = loadLock();
lock.fonts = lock.fonts.map(f => (f.id === 'noto-sans-sc' ? { ...f, file: FONT_FILE, sha256: sha256File(FILE) } : f));
process.env.BEIMING_FONT_CACHE = path.join(ROOT, 'fonts');
const profile = resolveProfile(loadProfiles(), 'web-1080p24', null);
const [W, H, X, Y, EM] = [1920, 1080, 182, 106, 56];
const canvas = await loadCanvas().catch(() => null);
const skip = canvas ? false : '缺可选依赖 @napi-rs/canvas';

const mask = text => renderTitle({ text, file: FILE, weight: 400, em: 128 });
/** 把一行字按 em 像素高画在底牌上：先画大再缩小，叠两遍把边缘推亮，和光追画发光的贴图字差不多（两者整行相似度都是 0.95 上下）。 */
const write = (text, em = EM, wide = 1) => async g => {
  const m = await mask(text), big = canvas.createCanvas(m.width, m.height), b = big.getContext('2d'), px = b.createImageData(m.width, m.height);
  m.alpha.forEach((a, i) => px.data.set([235, 245, 255, a], 4 * i));
  b.putImageData(px, 0, 0);
  g.imageSmoothingQuality = 'high';
  for (let i = 0; i < 2; i++) g.drawImage(big, X, Y, (wide * m.width * em) / 128, (m.height * em) / 128);
};
/** 2.2 版模版的牌子：只有方格，没有字。 */
const tiles = g => { g.fillStyle = '#dce6f5'; for (let c = 0; c < 6; c++) for (let r = 0; r < 2; r++) if ((c + r) % 3) g.fillRect(X + 10 + c * 36, Y + 10 + r * 28, 26, 18); };

/** 画面上画 paint，作品报 says：返回 texts.glyphs 这一项。fonts 缺省照模版写法；pair: false 时没有对照图；hides: false 是场景没按 hideTexts 藏字；under 是字后面的东西，两张图里都有。 */
async function glyphs({ paint, under, says = '品牌短片', font = 'Noto Sans SC', fonts = [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 400 }], title = '品牌短片', pair = true, hides = true, em = EM }) {
  const dir = tmp();
  if (pair) for (const on of [true, false]) {
    const cv = canvas.createCanvas(W, H), g = cv.getContext('2d');
    g.fillStyle = '#1b2433'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#05070c'; g.fillRect(X - 38, Y - 10, 420, 92);
    await under?.(g);
    if (on || !hides) await paint?.(g);
    fs.writeFileSync(path.join(dir, `${on ? 'on' : 'off'}_000024.png`), cv.toBuffer('image/png'));
  }
  const m = says && await mask(says.replace(/\s/g, ' '));
  const items = says ? [{ id: 'title', text: says, box: [X, Y, (m.width * em) / 128, (m.height * em) / 128], alpha: 1, ...(font ? { font } : {}) }] : [];
  const doc = { schemaVersion: 1, width: W, height: H, frameCount: 48, frames: Array.from({ length: 48 }, (_, frame) => ({ frame, items })) };
  const film = { route: 'd', title, fonts, width: W, height: H, frameCount: 48, fps: { num: 24, den: 1, value: 24 }, qa: {} };
  const r = await runTextsFromJson({ doc, profile, film, contrastDir: dir, lock });
  return Object.assign(r.checks.find(c => c.id === 'texts.glyphs'), { duration: r.checks.find(c => c.id === 'texts.duration'), contrast: r.checks.find(c => c.id === 'texts.contrast') });
}

test('画面上画的就是报的那行字：通过，并写明比对的是哪一帧、哪款字体、像到什么程度', { skip }, async () => {
  const c = await glyphs({ paint: write('品牌短片') });
  assert.equal(c.status, 'pass', JSON.stringify(c.findings));
  assert.match(c.value, /品牌短片/);
  const [row] = c.evidence.rows;
  assert.deepEqual([row.id, row.frame, row.font], ['title', 24, 'Noto Sans SC']);
  assert.ok(row.score > 0.9, `${row.score}`);
});

test('报的是片名、画面上是别的：一个字不同、整行不同、只有方格、什么也没有，都不通过，并指出是哪条字、哪一帧', { skip }, async () => {
  const one = await glyphs({ paint: write('概念样品'), says: '概念样片', title: '概念样片' });
  assert.equal(one.status, 'fail');
  assert.deepEqual([one.findings[0].target, one.findings[0].frames], ['title', [24, 25]]);
  assert.match(one.findings[0].message, /「片」/);
  assert.doesNotMatch(one.findings[0].message, /「概」/, '只点出对不上的字');

  for (const [paint, why] of [[write('醒钟'), /画的不是这行字/], [tiles, /画的不是这行字/], [null, /没有这行字/]]) {
    const c = await glyphs({ paint });
    assert.equal(c.status, 'fail');
    assert.match(c.findings[0].message, why);
    assert.match(c.findings[0].hint, /routes\/d-pathtrace\/README\.md.*ctx\.hideTexts/, '字段名照手册和模版里的写法');
  }
  const unhidden = await glyphs({ paint: write('品牌短片'), hides: false });
  assert.equal(unhidden.status, 'fail', '两张图都有字就分不出画面上有没有字');
  assert.match(unhidden.findings[0].message, /没有这行字，或者场景没按 ctx\.hideTexts 藏字/, '字明明在画面上，要说清是哪里没做');

  const old = await glyphs({ paint: tiles, fonts: [] });
  assert.equal(old.status, 'fail', '旧作品没写 fonts：按报的字族名在字体清单里找参考字体');
  assert.match(old.findings[0].hint, /^2\.2\.2 及更早的模版.*本来就没有字.*「给旧作品补片名」/, '先说清是旧牌子没有字，不是片名写错了');
});

test('字压在同样亮的东西上，看不出笔画：不通过，提示里说清要挪开', { skip }, async () => {
  for (const [from, wide, why] of [[EM, EM, /有字对不上：「牌」$/], [0, 400, /没有这行字/]]) {   // 只压住第二个字、整行都压住
    const c = await glyphs({ paint: write('品牌短片'), under: g => { g.fillStyle = 'rgb(235,245,255)'; g.fillRect(X + from, Y - 10, wide, 92); } });
    assert.equal(c.status, 'fail', JSON.stringify(c.evidence.rows));
    assert.match(c.findings[0].message, why);
    assert.match(c.findings[0].hint, /同样亮的东西/);
    if (from) continue;
    assert.equal(c.contrast.status, 'warn');
    assert.match(c.contrast.findings[0].hint, /^多半是字压在同样亮的东西上：把字挪开/, '场景已经按 ctx.hideTexts 藏了字，不能先叫人去加它');
  }
});

test('藏字时把整块牌子也藏掉：说清量到的是牌子，不拿牌子和墙的对比度当成字的', { skip }, async () => {
  for (const [plate, status] of [['#ffffff', 'fail'], ['#2f4a7a', 'warn']]) {   // 白牌子：看不出字形，拦；深色牌子：字形还看得出七八分，提醒
    const paint = async g => { g.fillStyle = plate; g.fillRect(X - 38, Y - 10, 420, 92); await write('品牌短片')(g); };
    const c = await glyphs({ paint });
    assert.equal(c.status, status);
    assert.match(c.findings[0].message, /把字后面的牌子也一起藏掉了/);
    const plain = await glyphs({ paint, font: null });
    assert.equal(plain.contrast.status, 'warn', JSON.stringify(plain.contrast.findings));
    assert.match(plain.contrast.findings[0].message, /对比度没法算/);
  }
});

test('film.json 没写 fonts 时不知道画面用的字重：个别字对不上只请人看，不当成写错字', { skip }, async () => {
  const c = await glyphs({ paint: write('概念样品'), says: '概念样片', title: '概念样片', fonts: [] });
  assert.equal(c.status, 'warn', JSON.stringify(c.findings));
  assert.match(c.findings[0].hint, /film\.json 的 fonts/);
});

test('要核对的字体本机没取过：不通过，并给出取字体的命令', { skip }, async () => {
  process.env.BEIMING_FONT_CACHE = tmp();
  try {
    const c = await glyphs({ paint: write('品牌短片') });
    assert.equal(c.status, 'fail');
    assert.match(c.findings[0].hint, /--only noto-sans-sc/);
    const old = await glyphs({ paint: tiles, fonts: [] });
    assert.equal(old.status, 'fail');
    assert.match(old.findings[0].hint, /--only noto-sans-sc.*「给旧作品补片名」/s, '旧作品从来不需要这款字体，多半没取过：第一次就要说清怎么补');
    assert.equal((await glyphs({ paint: null })).findings[0].message.includes('没有这行字'), true, '画面上什么也没有时不需要字体也看得出');
  } finally { process.env.BEIMING_FONT_CACHE = path.join(ROOT, 'fonts'); }
});

test('没法自动核对的只记一条注意，请人看哪一帧：字体清单里没有的字体、没报字体、分行的字、没有对照图', { skip }, async () => {
  for (const [opts, why] of [
    [{ font: '自带毛笔体' }, /自带毛笔体.*字体清单/],
    [{ font: '品牌体', fonts: [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 400 }, { family: '品牌体', source: 'brand-sans', weight: 400 }] }, /品牌体.*「brand-sans」.*字体清单/],
    [{ font: null }, /没报字体/], [{ says: '品牌\n短片' }, /分行/], [{ pair: false }, /对照图/],
  ]) {
    const c = await glyphs({ paint: write('品牌短片'), ...opts });
    assert.equal(c.status, 'warn', JSON.stringify(c.findings));
    assert.match(c.findings[0].message, why);
    assert.match(c.findings[0].message, /第 24 帧/);
    if (opts.pair === false) assert.match(c.contrast.findings[0].hint, /重新出一次正式版/);
  }
});

test('报的文字里没有片名、或一条文字都没报：记一条注意；作品描述没有片名时不提', { skip }, async () => {
  for (const says of ['概念样片', null]) {
    const c = await glyphs({ paint: says && write(says), says });
    assert.equal(c.status, 'warn', JSON.stringify(c.findings));
    assert.match(c.message, /没有片名「品牌短片」/);
  }
  assert.equal((await glyphs({ says: null, title: null })).status, 'pass');
  for (const says of ['品牌 短片', '品牌\u3000短片']) assert.equal((await glyphs({ paint: write(says), says })).status, 'pass', '片名中间多了空格也算');
});

test('长片名缩成小字：画对了直接通过，换成别的字不通过', { skip }, async () => {
  const says = '品牌短片概念样片有未品牌短片概念样片有未';
  for (const em of [24, 28, 32]) {
    const c = await glyphs({ paint: write(says, em), says, title: says, em });
    assert.equal(c.status, 'pass', `${em} 像素：${JSON.stringify([c.evidence.rows, c.findings])}`);
  }
  const c = await glyphs({ paint: write(says.replace('念', '镜'), 28), says, title: says, em: 28 });
  assert.equal(c.status, 'fail', JSON.stringify(c.evidence.rows));
  assert.match(c.findings[0].message, /「念」/);
  assert.match(c.duration.findings[0].hint, /routes\/d-pathtrace\/README\.md「长片名读不完」/, '20 个字 2 秒读不完：说清去哪看怎么放长镜头');
});

test('字被拉宽了：笔画对得上，但外形和这款字体不一样，请人看一眼', { skip }, async () => {
  const c = await glyphs({ paint: write('品牌短片', EM, 1.3), em: EM * 1.3 });
  assert.equal(c.status, 'warn', JSON.stringify(c.evidence.rows));
  assert.match(c.findings[0].hint, /横竖比例/);
  const big = await glyphs({ paint: write('概念', 600), says: '概念', title: '概念', em: 600 });
  assert.equal(big.status, 'pass', `字很大时边缘虚几个像素，不算拉宽：${JSON.stringify(big.evidence.rows)}`);
});

test('小字最上、最下一行像素淡了（光追画的边缘常这样），竖着量矮一截：画对的字照样通过', { skip }, async () => {
  const says = '品牌短片概念样片有未品牌短片概念样片有未', em = 25, k = em / 128, m = await mask(says);
  const inked = y => m.alpha.subarray(y * m.width, (y + 1) * m.width).some(a => a > 128);
  let top = 0, end = m.height;
  while (!inked(top)) top++;
  while (!inked(end - 1)) end--;
  const soften = async g => {
    await write(says, em)(g);
    g.globalAlpha = 0.55; g.fillStyle = '#05070c';
    for (const y of [Math.floor(Y + top * k), Math.ceil(Y + end * k) - 1]) g.fillRect(X, y, m.width * k, 1);
    g.globalAlpha = 1;
  };
  const c = await glyphs({ paint: soften, says, title: says, em });
  assert.equal(c.status, 'pass', JSON.stringify([c.evidence.rows, c.findings]));
});

test('只差一小笔的字（「未」画成「末」）也认得出来，长片名缩成小字时一样', { skip }, async () => {
  for (const [says, em] of [['有未品牌', EM], ['品牌短片概念样片有未品牌短片概念样片中乐书', 26]]) {
    const m = await mask(says), { x0, x1 } = m.cells[[...says].indexOf('未')], k = em / 128;
    const inked = y => { let n = 0; for (let x = Math.ceil(x0); x < x1; x++) n += m.alpha[y * m.width + x] > 128; return n; };
    let top = 0;
    while (inked(top) < 40) top++;           // 「未」短的那一横从这一行开始
    let end = top;
    while (inked(end) >= 40) end++;
    const lengthen = async g => { await write(says, em)(g); g.fillStyle = 'rgb(235,245,255)'; g.fillRect(X + (x0 + 6) * k, Y + top * k, (x1 - x0 - 12) * k, (end - top) * k); };
    const c = await glyphs({ paint: lengthen, says, title: says, em });
    assert.equal(c.status, 'fail', `${em} 像素高：${JSON.stringify([c.evidence.rows, c.findings])}`);
    assert.match(c.findings[0].message, /有字对不上：「未」$/);
  }
});

test('compareGlyphs 边界加固：参考图全空、画面全空或裁剪框退化时 fail-closed，不出 NaN 不抛 RangeError', async () => {
  const validRef = canvas ? await mask('品牌短片') : { width: 16, height: 16, em: 12, alpha: new Uint8Array(256).fill(255), cells: [{ ch: '品', x0: 2, x1: 14 }] };
  const validInk = new Float32Array(16 * 16).fill(1);
  const cases = [
    ['空参考图 alpha', { width: 16, height: 16, ink: validInk }, { ...validRef, alpha: new Uint8Array(validRef.width * validRef.height) }],
    ['空画面 ink', { width: 16, height: 16, ink: new Float32Array(16 * 16) }, validRef],
    ['退化宽高 sw/sh=0', { width: 0, height: 0, ink: new Float32Array(0) }, validRef],
    ['空 cells', { width: 16, height: 16, ink: validInk }, { ...validRef, cells: [] }],
    ['退化裁剪框 x0>=x1', { width: 16, height: 16, ink: validInk }, { width: 16, height: 16, em: 12, alpha: new Uint8Array(256).fill(255), cells: [{ ch: '品', x0: 8, x1: 8 }] }],
    ['越界裁剪框', { width: 16, height: 16, ink: validInk }, { width: 16, height: 16, em: 12, alpha: new Uint8Array(256).fill(255), cells: [{ ch: '品', x0: 500, x1: 600 }] }],
  ];
  for (const [label, drawn, ref] of cases) {
    const res = compareGlyphs(drawn, ref);
    assert.equal(res.verdict, 'other', label);
    assert.equal(res.score, 0, label);
    assert.ok(Number.isFinite(res.score), `${label}: score 不得为 NaN`);
    assert.deepEqual(res.wrong, [], label);
  }
  // 单个字符裁剪框退化而其它字符正常时，退化字必须被标为 wrong 而非抛错
  const mixedRef = {
    width: 16, height: 16, em: 12, alpha: new Uint8Array(256).fill(255),
    cells: [{ ch: 'A', x0: 0, x1: 16 }, { ch: 'B', x0: 10, x1: 10 }],
  };
  const mixed = compareGlyphs({ width: 16, height: 16, ink: validInk }, mixedRef);
  assert.ok(Number.isFinite(mixed.score), '混合退化裁剪框不得产生 NaN');
});

test('texts.mjs 边界加固：缺单侧对照图 fail-closed，--step > 1 仍核对峰值帧，0 < alpha <= 0.02 不放过', { skip }, async () => {
  // 1. 仅有 on 或仅有 off 对照图（缺失另一侧）：glyphs 与 contrast 均硬失败
  for (const keep of ['on', 'off']) {
    const dir = tmp();
    const cv = canvas.createCanvas(W, H), g = cv.getContext('2d');
    g.fillStyle = '#05070c'; g.fillRect(0, 0, W, H);
    await write('品牌短片')(g);
    fs.writeFileSync(path.join(dir, `${keep}_000024.png`), cv.toBuffer('image/png'));
    const m = await mask('品牌短片');
    const items = [{ id: 'title', text: '品牌短片', box: [X, Y, (m.width * EM) / 128, (m.height * EM) / 128], alpha: 1, font: 'Noto Sans SC' }];
    const doc = { schemaVersion: 1, width: W, height: H, frameCount: 48, frames: [{ frame: 24, items }] };
    const film = { route: 'd', title: '品牌短片', fonts: [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 400 }], width: W, height: H, frameCount: 48, fps: { num: 24, den: 1, value: 24 }, qa: {} };
    const r = await runTextsFromJson({ doc, profile, film, contrastDir: dir, lock });
    const gl = r.checks.find(c => c.id === 'texts.glyphs');
    const ct = r.checks.find(c => c.id === 'texts.contrast');
    assert.equal(gl.status, 'fail', `只保留 ${keep} 时 glyphs 必须 fail-closed`);
    assert.equal(ct.status, 'fail', `只保留 ${keep} 时 contrast 必须 fail-closed`);
    assert.match(gl.findings[0].message, keep === 'on' ? /off PNG/ : /on PNG/);
  }

  // 2. --step = 4 时片名峰值落在未采样帧 25（第 24 帧仅半透明），仍须对齐第 25 帧对照图核对
  {
    const dir = tmp();
    for (const on of [true, false]) {
      const cv = canvas.createCanvas(W, H), g = cv.getContext('2d');
      g.fillStyle = '#05070c'; g.fillRect(0, 0, W, H);
      if (on) await write('概念样品')(g);   // 故意画错字，证明第 25 帧真的被核对了
      fs.writeFileSync(path.join(dir, `${on ? 'on' : 'off'}_000025.png`), cv.toBuffer('image/png'));
    }
    const m = await mask('概念样片');
    const box = [X, Y, (m.width * EM) / 128, (m.height * EM) / 128];
    const doc = {
      schemaVersion: 1, width: W, height: H, frameCount: 48,
      frames: [
        { frame: 24, items: [{ id: 'title', text: '概念样片', box, alpha: 0.5, font: 'Noto Sans SC' }] },
        { frame: 25, items: [{ id: 'title', text: '概念样片', box, alpha: 1, font: 'Noto Sans SC' }] },
      ],
    };
    const film = { route: 'd', title: '概念样片', fonts: [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 400 }], width: W, height: H, frameCount: 48, fps: { num: 24, den: 1, value: 24 }, qa: {} };
    const r = await runTextsFromJson({ doc, profile, film, contrastDir: dir, step: 4, lock });
    const gl = r.checks.find(c => c.id === 'texts.glyphs');
    assert.equal(gl.status, 'fail', `--step=4 必须抓住未采样峰值帧 25 的错字：${JSON.stringify(gl.findings)}`);
    assert.equal(gl.evidence.rows[0].frame, 25);
  }

  // 3. 0 < alpha <= 0.02 灰区：不得既跳过字形比对又不报 title-missing
  {
    const dir = tmp();
    const m = await mask('品牌短片');
    const items = [{ id: 'title', text: '品牌短片', box: [X, Y, (m.width * EM) / 128, (m.height * EM) / 128], alpha: 0.01, font: 'Noto Sans SC' }];
    const doc = { schemaVersion: 1, width: W, height: H, frameCount: 48, frames: [{ frame: 24, items }] };
    const film = { route: 'd', title: '品牌短片', fonts: [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 400 }], width: W, height: H, frameCount: 48, fps: { num: 24, den: 1, value: 24 }, qa: {} };
    const r = await runTextsFromJson({ doc, profile, film, contrastDir: dir, lock });
    const gl = r.checks.find(c => c.id === 'texts.glyphs');
    assert.equal(gl.status, 'fail', `0 < alpha <= 0.02 必须 fail-closed：${JSON.stringify(gl.findings)}`);
    assert.ok(gl.findings.some(f => f.key === 'faint@title'), JSON.stringify(gl.findings));
    assert.ok(gl.findings.some(f => f.key === 'title-missing'), '不可见片名也不得算作已画出片名');
  }
});
