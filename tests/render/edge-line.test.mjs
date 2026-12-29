// 笔直竖边（visual.edge-line）：底板的截断边要报，树干、桅杆、灯柱这种自己就是一根竖着的东西不报。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalyzer } from '../../engine/render/lib/visual-telemetry.mjs';

const w = 480, h = 270, visual = { freezeNoiseDb: -60, blackPixel: 0.1, edgeLineMinFrac: 0.3 };
/** 画面：天空从上到下渐暗，paint(x, y) 返回这一点的亮度，不画就返回 null */
const lines = paint => {
  const lum = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) lum[y * w + x] = paint(x, y) ?? 170 - y / 4;
  const a = createAnalyzer({ w, h, visual }); a.push(lum, 0);
  return a.end().lines.map(l => l.x);
};
const rough = (x, y) => (x * 7 + y * 13) % 11; // 云、树皮上的细碎明暗

test('云片右端被一刀切断：报，位置就在切口上', () => {
  const hit = lines((x, y) => (x < 200 && y > 40 && y < 210 ? 225 - rough(x, y) : null));
  assert.ok(hit.length >= 1 && hit.every(x => Math.abs(x - 200) <= 2), String(hit));
});

test('树干、灯柱：两条边挨着并排，不报；边上另有一道截断边照样报', () => {
  const post = (x0, wide) => (x, y) => (x >= x0 && x < x0 + wide && y > 20 && y < 250 ? 60 + rough(x, y) : null);
  assert.deepEqual(lines(post(300, 5)), []);
  assert.deepEqual(lines(post(300, 24)), []);
  const hit = lines((x, y) => post(300, 8)(x, y) ?? (x < 200 && y > 40 && y < 210 ? 225 : null));
  assert.ok(hit.length >= 1 && hit.every(x => Math.abs(x - 200) <= 2), String(hit));
});

test('一整栋楼：两条边离得远，还是报出来请人看', () => {
  const hit = lines((x, y) => (x >= 150 && x < 330 && y > 60 ? 70 : null));
  assert.ok(hit.some(x => Math.abs(x - 150) <= 2) && hit.some(x => Math.abs(x - 330) <= 2), String(hit));
});
