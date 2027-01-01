// 画进画面里的字（关文字、藏显示层都分不出）：带 ?notext=1 另开一页当背景；第一帧不够清楚换到停留正中；形状算坏时说得出是哪一件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { qa, check, haveBrowser, writeJson, ROOT, TEST_PROFILES } from './helpers.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { finishPageQaChunk, mergePageQaChunks } from '../../engine/render/lib/page-qa.mjs';
import { bareContrasts, measureContrast } from '../../engine/render/lib/text-samples.mjs';
import { NAN_WATCH, pageHint } from '../../engine/render/lib/page-probe.mjs';

const skip = haveBrowser() ? false : '没有无头浏览器（beiming setup 安装），跳过';

// 字事先画进另一张画布再整张贴上去：关文字的样式碰不到它
const page = (honors, plate, boom) => `<!doctype html><style>body{margin:0}</style><canvas width=1920 height=1080></canvas><script>
  const g = document.querySelector('canvas').getContext('2d'), ink = document.createElement('canvas');
  ink.width = 1920; ink.height = 1080;
  const pen = ink.getContext('2d'); pen.font = 'bold 120px sans-serif'; pen.fillStyle = '#111';
  const blank = ${honors} && new URLSearchParams(location.search).has('notext');
  if (blank && ${boom}) throw new Error('没字的那一版写坏了');
  if (!blank) { if (${plate}) { pen.fillStyle = '#fafafa'; pen.fillRect(380, 380, 360, 160); pen.fillStyle = '#d8d8d8'; } pen.fillText('TEST', 400, 500); }
  window.DUR = 2;
  window.render = () => { g.fillStyle = '${plate ? '#1e1e1e' : '#eee'}'; g.fillRect(0, 0, 1920, 1080); g.drawImage(ink, 0, 0); };
  window.TEXTS = () => [{ id: 'title', text: 'TEST', box: [390, 390, 340, 140], drawn: true }];
  window.READY = true;</script>`;

for (const [honors, plate, boom] of [[true, false], [false, false], [true, true], [true, false, true]]) test(`画进画面里的字：作品${honors ? '认' : '不认'} ?notext=1${plate ? '，可是把字后面的牌子也藏了' : boom ? '，可是那一页自己出错' : ''}`, { skip }, context => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'films', 'qa-notext-'));   // 页面要在服务根里
  context.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), page(honors, plate, boom));
  writeJson(path.join(dir, 'film.json'), { title: 'notext', duration: 2, output: { width: 1920, height: 1080, fps: 24 } });
  const r = qa(['texts', '--film', dir, '--profiles-file', TEST_PROFILES]);
  const contrast = check(r.env, 'texts.contrast');
  assert.ok(contrast, r.stdout + r.stderr);
  if (plate) {
    assert.match(contrast.findings.map(f => f.message).join(), /把字后面的牌子也一起藏掉了.*要人看/, JSON.stringify(contrast.evidence.rows));
  } else if (boom) {
    assert.match(contrast.findings.map(f => f.message).join(), /对比度没测到；带 \?notext=1 的那一页没开成：.*没字的那一版写坏了/, r.stderr);
  } else if (honors) {
    const [row] = contrast.evidence.rows;
    assert.deepEqual([row.via, row.separable], ['notext', true], r.stderr);
    assert.ok(row.ratio > 10, JSON.stringify(row));
  } else {
    const finding = contrast.findings.find(f => f.message.includes('没测到'));
    assert.match(finding?.hint ?? '', /\?notext=1 时别画字/, r.stderr);
  }
});

test('一块之内：第一帧不够清楚换到停留正中那一帧，够清楚的不多跑一趟', async () => {
  const run = async ratios => {
    const visited = [], rows = ratios.map((_, f) => ({ f, plates: [], contrast: [] }));
    const tied = rows.map(row => ({ row, it: { id: 't', text: '字', box: [0, 0, 9, 9] } })), peak = { ...tied[0], alpha: 1, tied };
    const revisit = async f => { visited.push(f); peak.measurement = { separable: ratios[f] > 0, ratio: ratios[f] }; };
    await finishPageQaChunk({ contract: {}, external: [] }, rows, new Map([['t', peak]]), revisit, { guardOp: (_, action) => (action.startsWith('字体') ? { faces: [] } : {}) });
    return { visited, saved: rows.flatMap(r => r.contrast.map(c => [r.f, c.ratio])) };
  };
  assert.deepEqual(await run([5.2, 5.2, 5.2]), { visited: [0], saved: [[0, 5.2]] });
  assert.deepEqual(await run([0, 2.1, 5.2, 5.2]), { visited: [0, 2], saved: [[2, 5.2]] }, '刚淡入的那一帧量不到');
  assert.deepEqual(await run([1.4, 3, 5.2, 5.2]), { visited: [0, 2], saved: [[2, 5.2]] }, '刚淡入的那一帧量得到，可是还淡');
});

test('各块各量了一次：认离停留正中最近的，画得再多、再清楚的也不顶替', () => {
  const box = [0, 0, 10, 10], texts = [{ id: 't', text: '字', box, alpha: 1, src: 'TEXTS' }];
  const winner = marks => {
    const rows = Array.from({ length: 9 }, (_, f) => ({ f, runs: [], dom: [], plates: [], texts, contrast: marks[f] ? [{ id: 't', text: '字', box, separable: marks[f].ratio > 0, ...marks[f] }] : [] }));
    return mergePageQaChunks([{ info: { hasTexts: true, hasPlates: false }, rows, fonts: {}, externalRequests: [] }], { width: 100, height: 100, fps: 24, frameCount: 9 }).texts.frames.flatMap(r => r.contrast.map(c => [r.f, c.ratio]));
  };
  assert.deepEqual(winner({ 1: { ratio: 2.1, fgPixels: 900 }, 5: { ratio: 5.2, fgPixels: 400 } }), [[5, 5.2]], '淡入到一半的字又散又淡，像素反而多');
  assert.deepEqual(winner({ 0: { ratio: 9.5 }, 4: { ratio: 0 } }), [[4, 0]], '正中那一段看不出来，照实记没测到');
});

test('量对比度：画了可是看不出来的、牌子也一起没了的，各有记号', () => {
  const shot = paint => ({ width: 60, height: 40, data: Uint8Array.from({ length: 60 * 40 * 4 }, (_, i) => (i % 4 === 3 ? 255 : paint(Math.floor(i / 4) % 60, Math.floor(i / 240)))) });
  const stroke = (x, y) => x >= 15 && x < 45 && y >= 12 && y < 28 && x % 4 < 2, box = [14, 11, 46, 29];
  assert.equal(measureContrast(shot((x, y) => (stroke(x, y) ? 216 : 224)), shot(() => 224), box).faint, true);
  assert.equal(measureContrast(shot((x, y) => (x === 20 && y === 20 ? 20 : 224)), shot(() => 224), box).faint, undefined, '才落了一点墨，是还没画完');
  const sign = { on: shot((x, y) => (stroke(x, y) ? 216 : x > 8 && x < 52 && y > 6 && y < 34 ? 250 : 30)), off: shot(() => 30), box };
  const title = { on: shot((x, y) => (stroke(x, y) ? 20 : 224)), off: shot(() => 224), box };
  assert.deepEqual(bareContrasts([sign, title]).map(m => m.plate), [true, true], '一块牌子跟着没了，同一帧别的字也不算数');
  assert.ok(bareContrasts([title])[0].ratio > 10);
  // 发光的字：字框里处处都变，和藏掉牌子一个样。看不清的照样报比值，不能因为发光就只剩一条提醒
  const glow = (ink, halo, wall) => ({ on: shot((x, y) => (stroke(x, y) ? ink : x > 8 && x < 52 && y > 6 && y < 34 ? halo : wall)), off: shot(() => wall), box });
  const dim = glow(92, 80, 40), clear = glow(250, 170, 40);
  assert.ok(measureContrast(dim.on, dim.off, box).ratio < 3);
  assert.ok(bareContrasts([dim, sign])[0].ratio < 3, '同一帧里别处有牌子没了，也照样报');
  assert.deepEqual(bareContrasts([clear]), [{ separable: false, plate: true }], '看着够清楚的，分不清是不是牌子，请人看');
  assert.ok(measureContrast(clear.on, clear.off, box, Infinity).ratio >= 3, '只关文字的藏不掉牌子，直接算');
});

test('形状算坏了：类型、造型参数、第几个点接在三维库那句话后面', () => {
  const said = [], old = console.error, had = globalThis.window;
  globalThis.window = {};
  console.error = (...a) => said.push(a[0]);
  try {
    NAN_WATCH();
    const at = [0, 0, 0, NaN, 0, 0];
    console.error('BufferGeometry: likely to have NaN values.', { type: 'SphereGeometry', name: '灯', parameters: { radius: NaN, widthSegments: 8, openEnded: true }, attributes: { position: { count: 2, getX: i => at[i * 3], getY: i => at[i * 3 + 1], getZ: i => at[i * 3 + 2] } } });
    console.error('别的报错', 1);
  } finally { console.error = old; globalThis.window = had; }
  assert.match(said[0], /〔形状：「灯」（SphereGeometry），造型参数 radius=NaN、widthSegments=8、openEnded=true，第 1 个点（从 0 数，共 2 个）开始坏〕$/);
  assert.equal(said[1], '别的报错');
  assert.match(pageHint('error', said[0]), /画面里看不到它：是 「灯」.*开始坏。多半是/);
});
