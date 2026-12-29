// 画进画面里的字（关文字、藏显示层都分不出）：带 ?notext=1 另开一页当背景；第一帧量不到换一帧；形状算坏时说得出是哪一件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { qa, check, haveBrowser, writeJson, ROOT, TEST_PROFILES } from './helpers.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { mergePageQaChunks } from '../../engine/render/lib/page-qa.mjs';
import { measureContrast } from '../../engine/render/lib/text-samples.mjs';
import { NAN_WATCH, pageHint } from '../../engine/render/lib/page-probe.mjs';

const skip = haveBrowser() ? false : '没有无头浏览器（beiming setup 安装），跳过';

// 字事先画进另一张画布再整张贴上去：关文字的样式碰不到它
const page = (honors, plate) => `<!doctype html><style>body{margin:0}</style><canvas width=1920 height=1080></canvas><script>
  const g = document.querySelector('canvas').getContext('2d'), ink = document.createElement('canvas');
  ink.width = 1920; ink.height = 1080;
  const pen = ink.getContext('2d'); pen.font = 'bold 120px sans-serif'; pen.fillStyle = '#111';
  const blank = ${honors} && new URLSearchParams(location.search).has('notext');
  if (!blank) { if (${plate}) { pen.fillStyle = '#fafafa'; pen.fillRect(380, 380, 360, 160); pen.fillStyle = '#d8d8d8'; } pen.fillText('TEST', 400, 500); }
  window.DUR = 2;
  window.render = () => { g.fillStyle = '${plate ? '#1e1e1e' : '#eee'}'; g.fillRect(0, 0, 1920, 1080); g.drawImage(ink, 0, 0); };
  window.TEXTS = () => [{ id: 'title', text: 'TEST', box: [390, 390, 340, 140], drawn: true }];
  window.READY = true;</script>`;

for (const [honors, plate] of [[true, false], [false, false], [true, true]]) test(`画进画面里的字：作品${honors ? '认' : '不认'} ?notext=1${plate ? '，可是把字后面的牌子也藏了' : ''}`, { skip }, context => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'films', 'qa-notext-'));   // 页面要在服务根里
  context.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), page(honors, plate));
  writeJson(path.join(dir, 'film.json'), { title: 'notext', duration: 2, output: { width: 1920, height: 1080, fps: 24 } });
  const r = qa(['texts', '--film', dir, '--profiles-file', TEST_PROFILES]);
  const contrast = check(r.env, 'texts.contrast');
  assert.ok(contrast, r.stdout + r.stderr);
  if (plate) {
    assert.match(contrast.findings.map(f => f.message).join(), /把字后面的牌子也一起藏掉了.*要人看/, JSON.stringify(contrast.evidence.rows));
  } else if (honors) {
    const [row] = contrast.evidence.rows;
    assert.deepEqual([row.via, row.separable], ['notext', true], r.stderr);
    assert.ok(row.ratio > 10, JSON.stringify(row));
  } else {
    const finding = contrast.findings.find(f => f.message.includes('没测到'));
    assert.match(finding?.hint ?? '', /\?notext=1 时别画字/, r.stderr);
  }
});

test('并列峰值：第一帧量到了认第一帧，量不到认画得最全的那次', () => {
  const info = { hasTexts: true, hasPlates: false }, box = [0, 0, 10, 10];
  const winner = separable => {
    const rows = Array.from({ length: 9 }, (_, f) => ({ f, runs: [], dom: [], plates: [], texts: [{ id: 't', text: '字', box, alpha: 1, src: 'TEXTS' }],
      contrast: f in separable ? [{ id: 't', text: '字', box, separable: separable[f] > 0, fgPixels: separable[f] }] : [] }));
    return mergePageQaChunks([{ info, rows, fonts: {}, externalRequests: [] }], { width: 100, height: 100, fps: 24, frameCount: 9 }).texts.frames.filter(r => r.contrast.length).map(r => r.f);
  };
  assert.deepEqual(winner({ 0: 0, 4: 90, 6: 400 }), [6], '第一帧量不到：认笔画最多的那次');
  assert.deepEqual(winner({ 0: 90, 4: 400 }), [0]);
});

test('换了一帧才量到的：别的帧更不清楚，记下最差的那次', () => {
  const box = [0, 0, 10, 10], texts = [{ id: 't', text: '字', box, alpha: 1, src: 'TEXTS' }];
  const dim = marks => {
    const rows = Array.from({ length: 6 }, (_, f) => ({ f, runs: [], dom: [], plates: [], texts, contrast: marks[f] ? [{ id: 't', text: '字', box, ...marks[f] }] : [] }));
    const { frames } = mergePageQaChunks([{ info: { hasTexts: true, hasPlates: false }, rows, fonts: {}, externalRequests: [] }], { width: 100, height: 100, fps: 24, frameCount: 6 }).texts;
    return frames.flatMap(r => r.contrast.map(c => [r.f, c.ratio, c.dim]));
  };
  const good = { separable: true, ratio: 9.5, fgPixels: 400 };
  assert.deepEqual(dim({ 1: { separable: false }, 5: good }), [[5, 9.5, undefined]], '还没画出来的不算');
  assert.deepEqual(dim({ 1: { separable: false, faint: true }, 5: good }), [[5, 9.5, { f: 1, ratio: 1 }]]);
  assert.deepEqual(dim({ 1: { separable: false }, 3: { separable: true, ratio: 1.8, fgPixels: 90 }, 5: good }), [[5, 9.5, { f: 3, ratio: 1.8 }]]);
  assert.deepEqual(dim({ 5: { ...good, dim: { f: 0, ratio: 1 } } }), [[5, 9.5, { f: 0, ratio: 1 }]], '同一块里换的帧');
});

test('量对比度：画了可是看不出来的、牌子也一起没了的，各有记号', () => {
  const shot = paint => ({ width: 60, height: 40, data: Uint8Array.from({ length: 60 * 40 * 4 }, (_, i) => (i % 4 === 3 ? 255 : paint(Math.floor(i / 4) % 60, Math.floor(i / 240)))) });
  const stroke = (x, y) => x >= 15 && x < 45 && y >= 12 && y < 28 && x % 4 < 2, box = [14, 11, 46, 29];
  assert.equal(measureContrast(shot((x, y) => (stroke(x, y) ? 216 : 224)), shot(() => 224), box).faint, true);
  assert.equal(measureContrast(shot((x, y) => (x === 20 && y === 20 ? 20 : 224)), shot(() => 224), box).faint, undefined, '才落了一点墨，是还没画完');
  assert.equal(measureContrast(shot((x, y) => (stroke(x, y) ? 216 : x > 8 && x < 52 && y > 6 && y < 34 ? 250 : 30)), shot(() => 30), box, 0.2).plate, true);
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
