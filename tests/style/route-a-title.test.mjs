// A 路线模版的片名排法（routes/a-webgl/template/title.js）：片名里混了字母、数字、标点、空格也要排得齐。
// 画布用假的：每个字给定步进和墨迹上下沿，只看模版把字放在哪，不依赖机器上的字体。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SIZE = 100;
// 每个字：步进、墨迹上沿、下沿（相对基线，单位 em；下沿为负表示墨迹整个在基线上方）
const INK = { 北: [1, 0.8, 0.1], 冥: [1, 0.86, 0.06], 2: [0.4, 0.76, -0.04], o: [0.4, 0.45, 0], '.': [0.2, 0.16, 0], ' ': [9, 0, 0] };
const drawn = [];
const measure = (s) => {
  const inks = [...s].map((ch) => INK[ch]);
  return { width: inks.reduce((a, i) => a + i[0], 0) * SIZE, actualBoundingBoxAscent: Math.max(...inks.map((i) => i[1])) * SIZE, actualBoundingBoxDescent: Math.max(...inks.map((i) => i[2])) * SIZE };
};
globalThis.document = { createElement: () => ({ getContext: () => ({
  measureText: measure, fillText: (ch, x, y) => drawn.push({ ch, y }), putImageData() {},
  getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
}) }) };
// 模版里的引用按新建后的 films/<名字>/ 写，在模版目录里找不到：换成引擎目录的绝对地址再载入
const source = readFileSync(new URL('../../routes/a-webgl/template/title.js', import.meta.url), 'utf8').replaceAll("'../../engine/", `'${new URL('../../engine/', import.meta.url)}`);
const { createTitle } = await import(`data:text/javascript,${encodeURIComponent(source)}`);

const lay = (text) => {
  drawn.length = 0;
  const t = createTitle({ text, font: 'x', size: SIZE, x: 0, y: 0, ls: 0.1 });
  return { t, glyphs: t.glyphs.map((g, i) => ({ ch: g.ch, center: g.x + g.S / 2, w: g.w, baseline: drawn[i].y - g.S / 2 })) };
};

test('字母、数字、标点同在一条基线上，横向按各自的宽度排，外框和实际宽度一致', () => {
  const { t, glyphs } = lay('北冥 2o.');
  const latin = glyphs.filter((g) => '2o.'.includes(g.ch));
  assert.equal(new Set(latin.map((g) => g.baseline)).size, 1, '「2」「o」「.」的基线要相同');
  assert.ok(Math.abs(latin[0].baseline - (glyphs[0].baseline + glyphs[1].baseline) / 2) < 1e-9, '跟着汉字的基线走');
  let x = 0;
  for (const g of glyphs) {
    assert.ok(Math.abs(g.center - (x + g.w / 2)) <= 1, `「${g.ch}」的中心在 ${g.center}，应当在 ${x + g.w / 2}`);
    x += g.w + 0.1 * SIZE;
  }
  assert.ok(Math.abs(t.box()[2] - (x - 0.1 * SIZE)) < 1e-9);
});

test('空格的宽度不看系统字体；纯汉字片名照旧各自居中', () => {
  assert.equal(lay('北 冥').glyphs[1].w, 0.3 * SIZE);
  const { glyphs } = lay('北冥');
  assert.deepEqual(glyphs.map((g) => +g.baseline.toFixed(6)), [35, 40]);
});
