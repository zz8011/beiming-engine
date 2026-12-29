// 画进画面里的字（关文字、藏显示层都分不出）：带 ?notext=1 另开一页当背景；第一帧量不到换一帧；形状算坏时说得出是哪一件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { qa, check, haveBrowser, writeJson, ROOT, TEST_PROFILES } from './helpers.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { mergePageQaChunks } from '../../engine/render/lib/page-qa.mjs';
import { NAN_WATCH, pageHint } from '../../engine/render/lib/page-probe.mjs';

const skip = haveBrowser() ? false : '没有无头浏览器（beiming setup 安装），跳过';

// 字事先画进另一张画布再整张贴上去：关文字的样式碰不到它
const page = honors => `<!doctype html><style>body{margin:0}</style><canvas width=1920 height=1080></canvas><script>
  const g = document.querySelector('canvas').getContext('2d'), ink = document.createElement('canvas');
  ink.width = 1920; ink.height = 1080;
  const pen = ink.getContext('2d'); pen.font = 'bold 120px sans-serif'; pen.fillStyle = '#111';
  const blank = ${honors} && new URLSearchParams(location.search).has('notext');
  if (!blank) pen.fillText('TEST', 400, 500);
  window.DUR = 2;
  window.render = () => { g.fillStyle = '#eee'; g.fillRect(0, 0, 1920, 1080); g.drawImage(ink, 0, 0); };
  window.TEXTS = () => [{ id: 'title', text: 'TEST', box: [390, 390, 340, 140], drawn: true }];
  window.READY = true;</script>`;

for (const honors of [true, false]) test(`画进画面里的字：作品${honors ? '认' : '不认'} ?notext=1`, { skip }, context => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'films', 'qa-notext-'));   // 页面要在服务根里
  context.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), page(honors));
  writeJson(path.join(dir, 'film.json'), { title: 'notext', duration: 2, output: { width: 1920, height: 1080, fps: 24 } });
  const r = qa(['texts', '--film', dir, '--profiles-file', TEST_PROFILES]);
  const contrast = check(r.env, 'texts.contrast');
  assert.ok(contrast, r.stdout + r.stderr);
  if (honors) {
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

test('形状算坏了：类型、造型参数、第几个点接在三维库那句话后面', () => {
  const said = [], old = console.error, had = globalThis.window;
  globalThis.window = {};
  console.error = (...a) => said.push(a[0]);
  try {
    NAN_WATCH();
    const at = [0, 0, 0, NaN, 0, 0];
    console.error('BufferGeometry: likely to have NaN values.', { type: 'SphereGeometry', name: '灯', parameters: { radius: NaN, widthSegments: 8 }, attributes: { position: { count: 2, getX: i => at[i * 3], getY: i => at[i * 3 + 1], getZ: i => at[i * 3 + 2] } } });
    console.error('别的报错', 1);
  } finally { console.error = old; globalThis.window = had; }
  assert.match(said[0], /〔形状：「灯」（SphereGeometry），造型参数 radius=NaN、widthSegments=8，第 1 个点（从 0 数，共 2 个）开始坏〕$/);
  assert.equal(said[1], '别的报错');
  assert.match(pageHint('error', said[0]), /画面里看不到它：是 「灯」.*开始坏。多半是/);
});
