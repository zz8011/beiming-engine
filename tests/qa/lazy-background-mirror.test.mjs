import test from 'node:test';
import assert from 'node:assert/strict';
import { browserOk } from '../ci/browser.mjs';
import { launchBrowser } from '../../engine/render/lib/gpu.mjs';
import { installPageQa, beginPageQaFrame, endPageQaFrame, finishPageQaChunk } from '../../engine/render/lib/page-qa.mjs';
import { measureContrast } from '../../tools/qa/checks/texts.mjs';
import { decodePng } from '../../engine/render/lib/png.mjs';

const W = 320, H = 180, FPS = 24;

async function openTestPage(browser, bodyHtml) {
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  await installPageQa(page, 'http://page.invalid');
  await page.goto('data:text/html,' + encodeURIComponent(`<!doctype html><style>*{margin:0}body{background:#000}canvas{display:block}</style>${bodyHtml}`));
  return page;
}

test('惰性镜像：无字离屏画布零镜像分配与零重放，写字与 drawImage 传播、clip/save/restore/尺寸重置 fail-closed 保真', { skip: !browserOk }, async t => {
  const browser = await launchBrowser({ angle: 'swiftshader', handleSignals: false });
  t.after(() => browser.close());

  // 1) 纯无字离屏画布链路：不分配镜像画布、不触发 backgroundCSS 替换
  const p1 = await openTestPage(browser, `<canvas id=main width=320 height=180></canvas><script>
    const origCreate = document.createElement.bind(document);
    let extraCanvases = 0;
    const makeOff = () => { const c = origCreate('canvas'); c.width = 320; c.height = 180; return c; };
    const wash = makeOff(), stroke = makeOff(), paper = makeOff();
    document.createElement = function (tag, opts) {
      if (String(tag).toLowerCase() === 'canvas') extraCanvases++;
      return origCreate(tag, opts);
    };
    const w = wash.getContext('2d'), s = stroke.getContext('2d'), p = paper.getContext('2d'), g = main.getContext('2d');
    p.fillStyle = '#e8e2d5'; p.fillRect(0, 0, 320, 180);
    w.save(); w.fillStyle = '#333'; w.beginPath(); w.arc(100, 90, 40, 0, Math.PI * 2); w.fill(); w.restore();
    s.filter = 'blur(2px)'; s.drawImage(wash, 0, 0); s.filter = 'none';
    g.drawImage(paper, 0, 0); g.drawImage(stroke, 0, 0);
    window.__stat = () => ({ extraCanvases, css: window.__BMQA.backgroundCSS([{ x: 0, y: 0, width: 320, height: 180 }]) });
  </script>`);
  const s1 = await p1.evaluate(() => window.__stat());
  assert.equal(s1.extraCanvases, 0, '无字画布链不应分配任何镜像画布');
  assert.equal(s1.css.error, false);
  assert.ok(!s1.css.text.includes('data:image/png'), '无字画布不应注入镜像背景 CSS');
  await p1.close();

  // 2) 首次写字惰性物化保留写字前背景像素 + 对比度与真值一致 + clearRect 后解除镜像
  const p2 = await openTestPage(browser, `<canvas id=main width=320 height=180></canvas><script>
    const origCreate = document.createElement.bind(document);
    window.__mirrors = 0;
    document.createElement = function (tag, opts) {
      if (String(tag).toLowerCase() === 'canvas') window.__mirrors++;
      return origCreate(tag, opts);
    };
    const g = main.getContext('2d');
    window.render = mode => {
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.filter = 'none';
      g.clearRect(0, 0, 320, 180);
      g.fillStyle = 'rgb(20, 40, 120)'; g.fillRect(0, 0, 320, 180);
      if (mode === 'text') {
        g.font = 'bold 28px sans-serif'; g.fillStyle = '#ffffff'; g.fillText('LAZY', 30, 70);
      }
    };
    window.TEXTS = () => [{ id: 't', text: 'LAZY', box: [24, 40, 100, 36], alpha: 1 }];
  </script>`);
  const film2 = { page: p2, capture: () => p2.screenshot({ type: 'png' }), check() {}, external: [], contract: { texts: true, dur: 1 } };
  await beginPageQaFrame(film2);
  await p2.evaluate(() => window.render('text'));
  const onPng = await film2.capture();
  const peaks2 = new Map();
  const row2 = await endPageQaFrame(film2, { frame: 0, fps: FPS, peaks: peaks2, onPng });
  await finishPageQaChunk(film2, [row2], peaks2, async () => {});
  assert.equal(row2.contrast.length, 1);
  const onDec = decodePng(onPng);
  const offRef = { ...onDec, data: new Uint8Array(onDec.data.length) };
  for (let i = 0; i < offRef.data.length; i += 4) offRef.data.set([20, 40, 120, 255], i);
  const oracle2 = measureContrast(onDec, offRef, [24, 40, 124, 76]);
  assert.ok(oracle2.separable);
  for (const [k, v] of Object.entries(oracle2)) assert.equal(row2.contrast[0][k], v, `对比度字段 ${k} 应与真值一致`);
  assert.equal(await p2.evaluate(() => window.__mirrors), 2, '仅分配 1 张镜像画布 + 1 张裁切 tile');
  // 全画布 clearRect 后进入无字帧：不再标为含字画布
  await p2.evaluate(() => window.render('notext'));
  const css2After = await p2.evaluate(() => window.__BMQA.backgroundCSS([{ x: 0, y: 0, width: 320, height: 180 }]));
  assert.equal(css2After.error, false);
  assert.ok(!css2After.text.includes('data:image/png'), '全画布 clearRect 后无字帧不应再走镜像 CSS');
  await p2.close();

  // 3) 含字源画布经 drawImage 合成传播 + 写字前/后绘制保留 + 非含字纸层零分配
  const p3 = await openTestPage(browser, `<canvas id=main width=320 height=180></canvas><script>
    const origCreate = document.createElement.bind(document);
    const makeOff = (w = 320, h = 180) => { const c = origCreate('canvas'); c.width = w; c.height = h; return c; };
    const paper = makeOff(), ink = makeOff(), cell = makeOff(120, 60);
    window.__mirrors = 0;
    document.createElement = function (tag, opts) {
      if (String(tag).toLowerCase() === 'canvas') window.__mirrors++;
      return origCreate(tag, opts);
    };
    const pg = paper.getContext('2d'), ig = ink.getContext('2d'), cg = cell.getContext('2d'), g = main.getContext('2d');
    pg.fillStyle = 'rgb(240, 235, 220)'; pg.fillRect(0, 0, 320, 180);
    ig.fillStyle = 'rgb(30, 30, 30)'; ig.fillRect(0, 0, 320, 180);
    cg.font = 'bold 28px sans-serif'; cg.fillStyle = '#ffffff'; cg.fillText('INK', 10, 40);
    ig.save(); ig.drawImage(cell, 20, 20); ig.restore();
    // 写字后再盖一块蓝色色块，验证物化后持续重放
    ig.fillStyle = 'rgb(10, 80, 160)'; ig.fillRect(200, 0, 120, 180);
    g.drawImage(paper, 0, 0);
    g.drawImage(ink, 0, 0);
    window.__check = () => {
      const css = window.__BMQA.backgroundCSS([{ x: 20, y: 20, width: 120, height: 60 }]);
      const m = /url\\((data:image\\/png;base64,[^)]+)\\)/.exec(css.text);
      return { mirrors: window.__mirrors, error: css.error, url: m?.[1] || null };
    };
  </script>`);
  const r3 = await p3.evaluate(() => window.__check());
  assert.equal(r3.error, false);
  assert.ok(r3.url, '含字源经 drawImage 合成到主画布后必须生成无字背景');
  const tile3 = decodePng(Buffer.from(r3.url.split(',')[1], 'base64'));
  // tile3 覆盖 [20..140, 20..80]：应全为 rgb(30,30,30)，无白色 'INK' 像素
  for (let i = 0; i < tile3.data.length; i += 4) {
    assert.deepEqual([...tile3.data.subarray(i, i + 4)], [30, 30, 30, 255], '传播链目标画布背景不应残留源画布文字');
  }
  await p3.close();

  // 4) clip() + save()/restore() + canvas.width 重置：fail-closed 保真不漏字、不失真
  const p4 = await openTestPage(browser, `<canvas id=main width=320 height=180></canvas><script>
    const g = main.getContext('2d');
    g.fillStyle = 'rgb(10, 20, 30)'; g.fillRect(0, 0, 320, 180);
    g.save();
    g.beginPath(); g.rect(0, 0, 160, 180); g.clip();
    g.font = 'bold 28px sans-serif'; g.fillStyle = '#ffffff'; g.fillText('CLIP', 20, 70);
    g.fillStyle = 'rgb(40, 150, 60)'; g.fillRect(100, 0, 220, 180);
    g.restore();
    window.__sample = () => {
      const css = window.__BMQA.backgroundCSS([{ x: 0, y: 0, width: 320, height: 180 }]);
      const m = /url\\((data:image\\/png;base64,[^)]+)\\)/.exec(css.text);
      return { error: css.error, url: m?.[1] || null };
    };
    window.__resetAndWrite = () => {
      main.width = 320;
      g.fillStyle = 'rgb(90, 20, 20)'; g.fillRect(0, 0, 320, 180);
      g.font = 'bold 24px sans-serif'; g.fillStyle = '#ffffff'; g.fillText('NEW', 20, 60);
      const css = window.__BMQA.backgroundCSS([{ x: 0, y: 0, width: 320, height: 180 }]);
      const m = /url\\((data:image\\/png;base64,[^)]+)\\)/.exec(css.text);
      return { error: css.error, url: m?.[1] || null };
    };
  </script>`);
  const r4a = await p4.evaluate(() => window.__sample());
  assert.equal(r4a.error, false);
  assert.ok(r4a.url);
  const bg4a = decodePng(Buffer.from(r4a.url.split(',')[1], 'base64'));
  const pxAt = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
  assert.deepEqual(pxAt(bg4a, 40, 60), [10, 20, 30, 255], 'clip 内文字区域背景保持写字前底色');
  assert.deepEqual(pxAt(bg4a, 120, 60), [40, 150, 60, 255], 'clip 内写字后盖图应同步到镜像');
  assert.deepEqual(pxAt(bg4a, 220, 60), [10, 20, 30, 255], 'clip 外区域不得被越界改写');
  const r4b = await p4.evaluate(() => window.__resetAndWrite());
  assert.equal(r4b.error, false);
  assert.ok(r4b.url);
  const bg4b = decodePng(Buffer.from(r4b.url.split(',')[1], 'base64'));
  assert.deepEqual(pxAt(bg4b, 40, 50), [90, 20, 20, 255], 'width 重置后重新写字应物化新底色且无旧像素残留');
  await p4.close();
});

// 惰性期路径跨 save/restore、跨多次 setTransform 时，各子段须按当时的 CTM 回放。真值取自完全未装探针的同一串绘制（仅省去写字）。
test('惰性镜像：跨 save/restore 与可变 DOMMatrix 的路径物化后与无探针真值逐像素一致', { skip: !browserOk }, async t => {
  const browser = await launchBrowser({ angle: 'swiftshader', handleSignals: false });
  t.after(() => browser.close());
  // path 是只含 g 的绘制源码。clip/fill 区域都盖住文字区 x 24–110、y 40–80；
  // probe 是真值页上被改写的点，kept 是被 clip/fill 排除而保持底色的点。
  const scenes = [
    { name: '跨 save/translate/restore 建路径后 clip', clip: true, probe: [60, 60], kept: [130, 100], path: String(g => {
      g.save(); g.translate(150, 0); g.rect(0, 1, 170, 178); g.restore(); g.rect(0, 1, 110, 178); g.clip();
    }) },
    { name: '已有开放路径再 save/translate/restore 追加子段后 clip', clip: true, probe: [215, 90], kept: [45, 100], path: String(g => {
      g.rect(0, 1, 40, 178); g.save(); g.translate(200, 0); g.arc(60, 90, 50, 0, Math.PI * 2); g.restore(); g.rect(50, 1, 140, 178); g.clip();
    }) },
    { name: '跨 save/restore 建路径后 fillText 再 fill', clip: false, probe: [260, 40], kept: [110, 20], path: String(g => {
      g.save(); g.translate(220, 0); g.rect(0, 1, 100, 89); g.restore(); g.rect(0, 90, 320, 90);
    }) },
    { name: '复用并改写同一 DOMMatrix 多次 setTransform 后 clip', clip: true, probe: [150, 60], kept: [105, 100], path: String(g => {
      const mat = new DOMMatrix();
      for (const e of [0, 120, 240]) { mat.e = e; g.setTransform(mat); g.rect(0, 1, 90, 178); }
      g.clip();
    }) },
  ];
  let compared = 0;
  for (const { name, clip, probe, kept, path } of scenes) {
    // 所有用到的值都经参数传入页面，不依赖本测试的闭包
    const paint = (g, withText, draw, clip) => {
      g.fillStyle = 'rgb(20, 40, 120)'; g.fillRect(0, 0, 320, 180);
      g.beginPath(); draw(g);
      // clip 场景：先盖红再写字；fill 场景：先写字再 fill
      g.setTransform(1, 0, 0, 1, 0, 0);
      if (clip) { g.fillStyle = 'rgb(200, 30, 30)'; g.fillRect(0, 0, 320, 180); }
      if (withText) { g.font = 'bold 28px sans-serif'; g.fillStyle = '#ffffff'; g.fillText('LAZY', 30, 70); }
      if (!clip) { g.fillStyle = 'rgb(30, 160, 60)'; g.fill(); }
    };
    const html = withText => `<canvas id=main width=320 height=180></canvas><script>${withText ? `window.TEXTS = () => [{ id: 't', text: 'LAZY', box: [24, 40, 100, 36], alpha: 1 }]; window.__draw = () =>` : ''}(${paint})(main.getContext('2d'), ${withText}, ${path}, ${clip});</script>`;
    // 真值页不装探针：同一串绘制省去写字，立即取样
    const truth = await browser.newPage({ viewport: { width: W, height: H } });
    await truth.goto('data:text/html,' + encodeURIComponent('<!doctype html><style>*{margin:0}body{background:#000}canvas{display:block}</style>' + html(false)));
    const off = decodePng(Buffer.from((await truth.evaluate(() => document.querySelector('canvas').toDataURL())).split(',')[1], 'base64'));
    await truth.close();
    const page = await openTestPage(browser, html(true));
    const film = { page, capture: () => page.screenshot({ type: 'png' }), check() {}, external: [], contract: { texts: true, dur: 1 } };
    await beginPageQaFrame(film);
    // 探针只记录 begin 之后的写字，被测页此时才画
    await page.evaluate(() => window.__draw());
    const onPng = await film.capture();
    const peaks = new Map();
    const row = await endPageQaFrame(film, { frame: 0, fps: FPS, peaks, onPng });
    await finishPageQaChunk(film, [row], peaks, async () => {});
    const css = await page.evaluate(() => window.__BMQA.backgroundCSS([{ x: 0, y: 0, width: 320, height: 180 }]));
    await page.close();
    assert.equal(css.error, false, `${name}: backgroundError`);
    const m = /url\((data:image\/png;base64,[^)]+)\)/.exec(css.text);
    assert.ok(m, `${name}: 应生成无字背景镜像`);
    const bg = decodePng(Buffer.from(m[1].split(',')[1], 'base64'));
    assert.equal(bg.width, W); assert.equal(bg.height, H);
    // 只比内部区域：SwiftShader 下画布最外圈 1px 的软渲观测差异是既有现象（不在本 PR 范围），几何错位全部落在内部。
    const diff = []; let px = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = (y * W + x) * 4;
      if (!bg.data.subarray(i, i + 4).every((v, j) => v === off.data[i + j])) { px++; if (diff.length < 4) diff.push([x, y]); }
    }
    assert.equal(px, 0, `${name}: 镜像与真值相差 ${px} px，首几处 ${JSON.stringify(diff)}`);
    const at = (img, [x, y]) => [...img.data.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
    // 关键几何点位精确 RGBA 全等
    assert.deepEqual(at(off, probe), [clip ? 200 : 30, clip ? 30 : 160, clip ? 30 : 60, 255], `${name}: 真值改写点`);
    assert.deepEqual(at(off, kept), [20, 40, 120, 255], `${name}: 真值未改写点`);
    assert.deepEqual(at(bg, probe), at(off, probe), `${name}: 镜像改写点`);
    assert.deepEqual(at(bg, kept), at(off, kept), `${name}: 镜像未改写点`);
    assert.equal(row.contrast.length, 1, `${name}: 对比度条目`);
    const on = decodePng(onPng);
    const oracle = measureContrast(on, off, [24, 40, 124, 76]);
    assert.ok(oracle.separable, `${name}: 真值应可分离`);
    for (const [k, v] of Object.entries(oracle)) assert.equal(row.contrast[0][k], v, `${name}: 对比度字段 ${k} 应与真值一致`);
    compared++;
  }
  assert.equal(compared, scenes.length);
});
