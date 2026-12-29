// 金标准与确定性工具的单元测试（不开浏览器，1 秒内跑完）：node --test tests/golden/units.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { decodePNG, encodePNG, pixelSha256 } from '../../tools/baseline/lib/png.mjs';
import { compareFrames } from '../../tools/baseline/lib/compare.mjs';
import { compareImages, judge, diffHeatmap, downscale, contactSheet } from '../../core/verify/pixel.mjs';
import { validateSets, loadSets, setHash, expandSet, resolveTimes, frameId, frameFile } from '../../tools/baseline/lib/sets.mjs';
import { backendOf, isSoftware, deviceSlug } from '../../tools/baseline/lib/platform.mjs';
import { framesDigest, toBaseline, validateManifest, validatePlatform, diffFrames, listReferences, readManifest } from '../../tools/baseline/lib/manifest.mjs';
import { stripCode, scanFiles, listFiles, defaultTargets } from '../../engine/production/determinism-scan.mjs';
import { CliError, parseSize, codeFor, EXIT, displayPath } from '../../tools/baseline/lib/cli.mjs';
import { materializeTemplate, resolvePageDir } from '../../tools/baseline/lib/capture.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const img = (w, h, f) => { const rgb = Buffer.alloc(w * h * 3); for (let i = 0; i < w * h; i++) { const [r, g, b] = f(i % w, Math.floor(i / w)); rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b; } return { width: w, height: h, rgb }; };

// 手写一张 RGBA PNG，五行分别用过滤类型 0–4，验证解码器的反过滤
function fixtureCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function rgbaPngAllFilters(px, w, h) {
  const bpp = 4, stride = w * bpp, rows = [];
  const raw = r => px.subarray(r * stride, (r + 1) * stride);
  for (let y = 0; y < h; y++) {
    const ft = y % 5, cur = raw(y), prev = y ? raw(y - 1) : Buffer.alloc(stride), out = Buffer.alloc(stride + 1);
    out[0] = ft;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let p;
      if (ft === 0) p = 0; else if (ft === 1) p = a; else if (ft === 2) p = b; else if (ft === 3) p = (a + b) >> 1;
      else { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[x + 1] = (cur[x] - p) & 255;
    }
    rows.push(out);
  }
  const chunk = (t, d) => { const h8 = Buffer.alloc(8); h8.writeUInt32BE(d.length); h8.write(t, 4, 'latin1'); const c = Buffer.alloc(4); c.writeUInt32BE(fixtureCrc32(Buffer.concat([h8.subarray(4), d]))); return Buffer.concat([h8, d, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

test('PNG：RGB 编码后能原样解回；RGBA 的五种过滤都解对', () => {
  const a = img(37, 23, (x, y) => [(x * 7) & 255, (y * 11) & 255, (x * y) & 255]);
  const back = decodePNG(encodePNG(a));
  assert.equal(back.width, 37); assert.equal(back.height, 23);
  assert.ok(back.rgb.equals(a.rgb));
  const w = 9, h = 10, px = Buffer.alloc(w * h * 4);
  for (let i = 0; i < px.length; i++) px[i] = (i * 37 + (i >> 3) * 5) & 255;
  for (let i = 3; i < px.length; i += 4) px[i] = 255;
  const d = decodePNG(rgbaPngAllFilters(px, w, h));
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) assert.equal(d.rgb[i * 3 + c], px[i * 4 + c], `像素 ${i} 通道 ${c}`);
  assert.throws(() => decodePNG(Buffer.from('not a png')), /不是 PNG/);

  // 截断缺少 IEND 的 PNG 必拒
  const encoded = encodePNG(a);
  const noIend = encoded.subarray(0, encoded.length - 12);
  assert.throws(() => decodePNG(noIend), /IEND/);

  // 损坏 chunk CRC 必拒
  const badCrc = Buffer.from(encoded);
  badCrc[8 + 4 + 4 + 13] ^= 0xff;
  assert.throws(() => decodePNG(badCrc), /CRC/);

  // 16 位 RGB PNG（取高字节）也能经公共 PNG 内核解码
  const chunk = (t, data) => {
    const h8 = Buffer.alloc(8); h8.writeUInt32BE(data.length, 0); h8.write(t, 4, 'latin1');
    const c = Buffer.alloc(4); c.writeUInt32BE(fixtureCrc32(Buffer.concat([h8.subarray(4), data])), 0);
    return Buffer.concat([h8, data, c]);
  };
  const ihdr16 = Buffer.alloc(13); ihdr16.writeUInt32BE(2, 0); ihdr16.writeUInt32BE(1, 4); ihdr16[8] = 16; ihdr16[9] = 2;
  const raw16 = Buffer.from([0, 0x12, 0xaa, 0x34, 0xbb, 0x56, 0xcc, 0x78, 0x00, 0x9a, 0x11, 0xbc, 0x22]);
  const png16 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr16), chunk('IDAT', zlib.deflateSync(raw16)), chunk('IEND', Buffer.alloc(0))]);
  const d16 = decodePNG(png16);
  assert.equal(d16.width, 2); assert.equal(d16.height, 1);
  assert.deepEqual([...d16.rgb], [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]);
});

test('像素哈希只看像素：公式固定，不受 PNG 压缩影响', () => {
  const a = img(4, 2, () => [1, 2, 3]);
  const want = crypto.createHash('sha256').update('RGB8 4x2\n').update(a.rgb).digest('hex');
  assert.equal(pixelSha256(a), want);
  assert.equal(pixelSha256(decodePNG(encodePNG(a))), want);
});

test('逐像素差、PSNR、SSIM 与容差判定', () => {
  const a = img(64, 48, (x, y) => [(x * 4) & 255, (y * 5) & 255, 128]);
  const same = compareImages(a, { ...a, rgb: Buffer.from(a.rgb) });
  assert.equal(same.identical, true); assert.equal(same.ssim, 1); assert.equal(same.psnr, null);
  const b = { ...a, rgb: Buffer.from(a.rgb) };
  b.rgb[0] += 2; b.rgb[300] += 1;                       // 一个像素差 2 级、一个差 1 级
  const s = compareImages(a, b);
  assert.equal(s.identical, false); assert.equal(s.differing, 2); assert.equal(s.maxDiff, 2);
  assert.equal(s.fracAbove1, 1 / (64 * 48)); assert.equal(s.fracAbove2, 0);
  const mse = (4 + 1) / (64 * 48 * 3);
  assert.ok(Math.abs(s.psnr - 10 * Math.log10(65025 / mse)) < 1e-2);
  assert.ok(s.ssim > 0.999 && s.ssim < 1);
  assert.equal(judge(s, { maxFracAbove1: 0.001 }).ok, true);
  assert.equal(judge(s, { maxFracAbove1: 0 }).ok, false);
  const noisy = { ...a, rgb: Buffer.from(a.rgb.map((v, i) => Math.max(0, Math.min(255, v + ((i * 7919) % 41) - 20)))) };
  const n = compareImages(a, noisy);
  assert.ok(n.ssim < 0.95, `加噪后 SSIM 应明显下降，实为 ${n.ssim}`);
  assert.equal(judge(n, { ssimMin: 0.97 }).ok, false);
  assert.equal(compareImages(a, img(32, 48, () => [0, 0, 0])).sizeMismatch, true);
  const heat = diffHeatmap(a, b);
  assert.deepEqual([heat.rgb[0], heat.rgb[1] < 235], [255, true]);
  assert.equal(downscale(a, 16).width, 16);
  const sheet = contactSheet([[a, b, heat]], { tileW: 32 });
  assert.ok(sheet.width >= 96 && sheet.height >= 24);
});

test('仓库里的 sets.json 合法，三套金标准帧数与约定一致', () => {
  const sets = loadSets(`${ROOT}tools/baseline/sets.json`);
  const count = name => expandSet(sets, name).reduce((s, g) => s + (Array.isArray(g.times) ? g.times.length : g.times.count || g.times.uniformMid || g.times.frames.length), 0);
  assert.equal(count('beiming-core'), 44);   // 40 帧 + 原生 4K 4 帧
  assert.equal(count('lab'), 60);            // 10 页 × 6
  assert.equal(count('templates'), 12);
  assert.equal(count('beiming-original-v1'), 20);   // 认可参照：6 关键时刻 × 2（带 / 不带显示层）+ 3 块 4K 局部 + 5 个后期中间层
  assert.equal(count('ci'), 38);                    // CI 冒烟：半分辨率、无原生 4K
  const ci = expandSet(sets, 'ci');
  assert.ok(ci.every(g => g.size[0] * g.size[1] <= 960 * 540), 'ci 集合不放全分辨率与 4K（SwiftShader 太慢）');
  assert.ok(!ci.some(g => g.pageId === 'lab:kun_peng'), 'lab:kun_peng 在 SwiftShader 下每次渲染都有几个像素随机不同，不进 ci 集合');
  const core = expandSet(sets, 'beiming-core');
  const t = resolveTimes(core[0].times, 10, 24);
  assert.equal(t[0].t, 0.05); assert.equal(t[39].t, 9.8); assert.equal(t[1].t, 0.3);
  assert.deepEqual(core[1].times, [1.6, 4.0, 7.6, 9.9]);
  assert.deepEqual(resolveTimes({ uniformMid: 6 }, 4, 24).map(e => e.t), [0.333333, 1, 1.666667, 2.333333, 3, 3.666667]);
  assert.deepEqual(resolveTimes({ frames: [72] }, 10, 24), [{ t: 3, f: 72 }]);
});

test('集合哈希：改帧会变、改说明不变；结构错误给出中文原因', () => {
  const sets = loadSets(`${ROOT}tools/baseline/sets.json`);
  const h = setHash(sets, 'lab');
  const s2 = structuredClone(sets); s2.sets.lab.description = '换个说明';
  assert.equal(setHash(s2, 'lab'), h);
  s2.sets.lab.shots[0].times = { uniformMid: 5 };
  assert.notEqual(setHash(s2, 'lab'), h);
  const bad = structuredClone(sets); bad.sets.x = { shots: [{ page: 'nope', size: [1921, 1080], times: {} }] };
  const errs = validateSets(bad).join('\n');
  assert.match(errs, /不存在的页面 nope/); assert.match(errs, /size/); assert.match(errs, /times/);
});

test('集合哈希的算法不能改：固定定义的哈希钉死；冻结的认可参照与登记时一致', () => {
  // 算法一改，已登记的清单与冻结的认可参照会全部被判成「集合定义已变」（WIP e871994 改过一次，那个算法这里算出 e9e625e4…）。
  // 回归基线「定义改了、待经审批重新登记」是正常的过渡状态（规则 baseline.manifests 给提示），不在这里查。
  const fixed = { schema: 'beiming-golden-sets/v1', pages: { p: { dir: '.', 说明: '页面说明进哈希' } }, sets: { s: { description: '集合说明不进哈希', shots: [{ page: 'p', size: [16, 16], times: [0] }] } } };
  assert.equal(setHash(fixed, 's'), '9ea6fc6461652e92c8e850483d8523652e90e386cfcd6baab6ee623de0dc1a01');
  const sets = loadSets(`${ROOT}tools/baseline/sets.json`);
  assert.equal(sets.pages.film.dir, 'films/beiming-10s', '样片入口应已切换至 films/beiming-10s');
  assert.equal(expandSet(sets, 'beiming-core')[0].page.dir, 'films/beiming-10s', '回归集合 beiming-core 应使用 films/beiming-10s');
  assert.equal(expandSet(sets, 'beiming-original-v1')[0].page.dir, '.', '冻结参照集合 beiming-original-v1 运行时应保持冻结页面目录 .');
  const refs = listReferences(ROOT).map(x => readManifest(x.file));
  assert.ok(refs.length >= 1, '至少有 beiming-original@v1');
  for (const m of refs) assert.equal(m.setHash, setHash(sets, m.set), `认可参照 ${m.referenceId}（${m.platformKey}）的集合定义冻结，不能改`);

  const badFrozen = structuredClone(sets);
  badFrozen.annotations.film.frozenFor['no-such-set'] = { dir: '.' };
  badFrozen.annotations.film.frozenFor['beiming-original-v1'] = { dir: '.', template: 'x' };
  const errs = validateSets(badFrozen).join('\n');
  assert.match(errs, /不存在的集合 no-such-set/);
  assert.match(errs, /dir 与 template/);
});

test('页面目录解析：优先使用当前 dir，历史快照缺少新目录时回落到 annotations.legacyDir', () => {
  const sets = loadSets(`${ROOT}tools/baseline/sets.json`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-pagedir-'));
  try {
    // 只有历史根目录 index.html（模拟迁移前提交 c49da14）
    fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html>');
    assert.equal(resolvePageDir(tmp, sets, 'film', sets.pages.film), tmp);
    // 迁移后存在 films/beiming-10s/index.html 时优先使用新目录
    fs.mkdirSync(path.join(tmp, 'films/beiming-10s'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'films/beiming-10s/index.html'), '<!doctype html>');
    assert.equal(resolvePageDir(tmp, sets, 'film', sets.pages.film), path.join(tmp, 'films/beiming-10s'));
    // 未声明 legacyDir 且缺页面时返回 null
    assert.equal(resolvePageDir(tmp, sets, 'fixture:pure', sets.pages['fixture:pure']), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('帧编号与文件名：可读、可移植、不撞名', () => {
  const g = { pageId: 'lab:kun', query: 'test=kun', clip: null };
  assert.equal(frameId(g, 1920, 1040, { t: 1 / 3 }), 'lab:kun?test=kun@1920x1040#t=0.3333');
  assert.equal(frameId({ pageId: 'film', query: '', clip: [1, 2, 3, 4] }, 3840, 2080, { t: 7.6, f: 182 }), 'film@3840x2080[1,2,3,4]#f=182');
  const a = frameFile('lab:kun?test=kun@1920x1040#t=0.3333'), b = frameFile('lab:kun?test=kun@1920x1040#t=0.3334');
  assert.match(a, /^[A-Za-z0-9._=-]+\.png$/); assert.notEqual(a, b);
});

test('平台键：从 WebGL 渲染器串认出后端与设备', () => {
  const metal = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro, Unspecified Version)';
  const ss = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
  const vk = 'ANGLE (NVIDIA, Vulkan 1.4.312 (NVIDIA GeForce RTX 5090 (0x00002B85)), NVIDIA-576.88.0.0)';
  const dx = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 5090 (0x00002B85) Direct3D11 vs_5_0 ps_5_0, D3D11)';
  assert.deepEqual([backendOf(metal), backendOf(ss), backendOf(vk), backendOf(dx), backendOf('llvmpipe (LLVM 15.0.7, 256 bits)')], ['metal', 'swiftshader', 'vulkan', 'd3d11', 'llvmpipe']);
  assert.deepEqual([deviceSlug(metal), deviceSlug(ss), deviceSlug(vk), deviceSlug(dx)], ['apple-m5-pro', 'swiftshader-device-subzero', 'nvidia-geforce-rtx-5090', 'nvidia-geforce-rtx-5090']);
  assert.equal(isSoftware('swiftshader'), true); assert.equal(isSoftware('metal'), false);
});

test('基线清单：摘要可复算，手改帧会被发现，审批字段必填', () => {
  const cap = {
    set: 'fixtures', setHash: 'a'.repeat(64), platformKey: 'darwin-metal', device: 'apple-m5-pro', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro, x)',
    browser: '153.0.8010.12', env: { os: 'darwin' }, source: { commit: 'b'.repeat(40), dirty: false }, capturedAt: '2026-11-10T00:00:00Z',
    frames: [{ id: 'p@2x2#t=0.0000', page: 'p', t: 0, w: 2, h: 2, width: 2, height: 2, pixelSha256: 'c'.repeat(64), pngSha256: 'd'.repeat(64), bytes: 9, file: 'frames/x.png' }],
  };
  const m = toBaseline(cap, { by: '集成负责人', reason: '首次建立', commit: 'b'.repeat(40), at: '2026-11-10T00:00:00Z' });
  assert.deepEqual(validateManifest(m), []);
  assert.equal(m.frames[0].file, undefined, '清单里不能有本机路径');
  assert.equal(m.framesDigest, framesDigest(m.frames));
  const tampered = structuredClone(m); tampered.frames[0].pixelSha256 = 'e'.repeat(64);
  assert.match(validateManifest(tampered).join(), /framesDigest/);
  const noApproval = structuredClone(m); delete noApproval.approval.by;
  assert.match(validateManifest(noApproval).join(), /approval/);
  const dirty = structuredClone(m); dirty.source.dirty = true;
  assert.match(validateManifest(dirty).join(), /已提交/);
  // 待审批候选：没有 approval、带像素路径摘要；默认不放行，审批时（allowCandidate）合法
  const cand = toBaseline({ ...cap, source: { ...cap.source, pixelTree: 'e'.repeat(64), pixelPaths: ['engine'] } }, null);
  assert.equal(cand.status, 'candidate'); assert.equal(cand.approval, null);
  assert.match(validateManifest(cand).join(), /候选/);
  assert.deepEqual(validateManifest(cand, { allowCandidate: true }), []);
  const noTree = structuredClone(cand); delete noTree.source.pixelTree;
  assert.match(validateManifest(noTree, { allowCandidate: true }).join(), /pixelTree/);
  // 平台清单：键与内容、平台键一致
  assert.deepEqual(validatePlatform({ schema: 'beiming-golden-platform/v1', platformKey: 'darwin-metal', sets: { fixtures: m } }, 'darwin-metal'), []);
  assert.match(validatePlatform({ schema: 'beiming-golden-platform/v1', platformKey: 'darwin-metal', sets: { other: m } }, 'darwin-metal').join(), /键是 other/);
  assert.match(validatePlatform({ schema: 'beiming-golden-platform/v1', platformKey: 'linux-swiftshader', sets: { fixtures: m } }, 'linux-swiftshader').join(), /不属于/);
  assert.deepEqual(diffFrames([{ id: 'a', pixelSha256: '1' }, { id: 'b', pixelSha256: '2' }], [{ id: 'b', pixelSha256: '3' }, { id: 'c', pixelSha256: '4' }]),
    { added: ['c'], removed: ['a'], changed: ['b'] });
});

test('静态扫描：只认代码里的不确定 API，注释与字符串不算，可行内豁免或登记', () => {
  const src = [
    '// 不用 Math.random',
    "const s = 'Date.now() 只是字符串';",
    'const a = Math.random();',
    'const t0 = performance.now(); // determinism-ok: 计时',
    'const d = new Date();',
    'const k = `${Date.now()}`;',
  ].join('\n');
  const code = stripCode(src);
  assert.equal(code.split('\n').length, 6);
  assert.ok(!/Math\.random/.test(code.split('\n')[0]) && !/Date\.now/.test(code.split('\n')[1]));
  fs.mkdirSync(`${ROOT}out`, { recursive: true });   // 扫描只认仓库里的文件；out/ 被 gitignore，新检出的仓库里还没有它
  const dir = fs.mkdtempSync(`${ROOT}out/scan-test-`);
  try {
    fs.writeFileSync(`${dir}/a.js`, src);
    const rel = dir.slice(ROOT.length) + '/a.js';
    const r = scanFiles(ROOT, [rel], [{ file: rel, api: 'new Date', re: /new Date/, reason: '测试登记' }]);
    assert.deepEqual(r.findings.map(f => [f.line, f.api, f.allowed]), [[3, 'Math.random', false], [4, 'performance.now', true], [5, 'new Date', true], [6, 'Date.now', false]]);
    assert.equal(r.errors.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('尺寸参数与错误码前缀：--size 要偶数宽高；子进程的短错误名按退出码补前缀', () => {
  assert.deepEqual(parseSize('3840x2080'), [3840, 2080]);
  assert.throws(() => parseSize('1921x1080'), e => e.exitCode === 2 && e.code === 'usage.bad-argument');
  assert.equal(codeFor(EXIT.ENV, 'no-browser'), 'env.no-browser');
  assert.equal(codeFor(EXIT.CONTRACT, 'missing-page'), 'contract.missing-page');
  assert.equal(codeFor(EXIT.FAIL, 'render-failed'), 'failure.render-failed');
  assert.equal(codeFor(EXIT.TIMEOUT, 'timeout'), 'timeout.timeout');
  assert.equal(codeFor(EXIT.ENV, 'env.already'), 'env.already');
  assert.equal(displayPath(ROOT, ROOT), '.');
  assert.equal(displayPath(ROOT, path.join(ROOT, '..foo', 'x.png')), '..foo/x.png');
});

test('页面快照：只导出指定路径，字节与提交里一致，不建 worktree', async t => {
  const { isGitRepo, exportPaths, git } = await import('../../tools/baseline/lib/git.mjs');
  if (!isGitRepo(ROOT)) return t.skip('不在 git 工作树里');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-snap-test-'));   // 导出目标不必在仓库里
  const before = git(['worktree', 'list', '--porcelain'], { cwd: ROOT });
  try {
    const r = exportPaths(ROOT, 'HEAD', ['tests/golden/fixtures', 'tools/baseline/sets.json'], dir);
    assert.ok(r.files >= 4, `至少导出 3 个夹具页与 sets.json，实际 ${r.files}`);
    for (const f of ['tests/golden/fixtures/pure/index.html', 'tools/baseline/sets.json']) {
      const want = execFileSync('git', ['cat-file', 'blob', `HEAD:${f}`], { cwd: ROOT });   // 原字节，不经 trim
      const got = fs.readFileSync(`${dir}/${f}`);
      assert.equal(crypto.createHash('sha256').update(got).digest('hex'), crypto.createHash('sha256').update(want).digest('hex'), f);
    }
    assert.equal(fs.existsSync(`${dir}/engine`), false, '没要的路径不导出');
    assert.equal(git(['worktree', 'list', '--porcelain'], { cwd: ROOT }), before, '不改仓库的 worktree 列表');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('模版在运行时按 ../../ 读到的仓库文件都在像素相关路径里（--against、自动现渲源提交、keyframes 导出的快照才完整）', async () => {
  const { PIXEL_PATHS } = await import('../../tools/baseline/lib/git.mjs');
  const exported = PIXEL_PATHS.filter(p => p !== 'tools/baseline/sets.json');   // withSnapshot 导出的就是这些
  const inside = rel => exported.some(p => rel === p || rel.startsWith(`${p}/`));
  const templates = [...new Set(Object.values(loadSets(`${ROOT}tools/baseline/sets.json`).pages).filter(p => p.template).map(p => p.template))];
  assert.ok(templates.length >= 2, `sets.json 里应有 A、C 两个模版页，实际 ${templates.join('、')}`);
  const outside = [];
  for (const tpl of templates) {
    let refs = 0;
    for (const f of fs.readdirSync(path.join(ROOT, tpl), { recursive: true })) {
      if (!/\.(m?js|html|json|css)$/.test(f)) continue;   // README 等文档里的链接不在运行时读
      const text = fs.readFileSync(path.join(ROOT, tpl, f), 'utf8');
      for (const m of text.matchAll(/['"`(]((?:\.\.\/)+)([^'"`)\s?#]+)/g)) {
        // 模版实例化后在 films/<名>/ 下运行（与仓库根隔两级）：按文件在那里的位置解析，shots/ 里的 ../../../engine 也是仓库根的 engine
        const line = text.slice(text.lastIndexOf('\n', m.index) + 1, text.indexOf('\n', m.index) >>> 0);
        if (/"baseline"\s*:/.test(line)) continue;   // 画风基准图只给审片指标读，页面运行时不读
        const rel = path.posix.normalize(path.posix.join('films/_t', path.posix.dirname(f.split(path.sep).join('/')), m[1] + m[2]));
        if (rel.startsWith('..') || rel.startsWith('films/_t/')) continue;
        refs++;
        if (m[2].includes('${')) continue;   // 运行时由画风登记拼出的路径（纸纹 assets/plates/paper.png），已在 assets 下
        if (!inside(rel)) outside.push(`${tpl}/${f} → ${rel}`);
      }
    }
    assert.ok(refs > 0, `${tpl} 里一处 ../../ 引用都没扫到，扫描写法可能失效了`);
  }
  assert.deepEqual(outside, [], '这些文件不在 tools/baseline/lib/git.mjs 的 PIXEL_PATHS 里：把所在目录加进去');
});

test('模版字体子集生成失败时按子进程退出码返回 CliError：缺环境退出 3、运行失败退出 1，且保留原因与提示', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-tpl-err-'));
  try {
    fs.mkdirSync(path.join(tree, 'routes/a-webgl/template'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'tools/fonts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'routes/a-webgl/template/film.json'), path.join(tree, 'routes/a-webgl/template/film.json'));

    fs.writeFileSync(path.join(tree, 'tools/fonts/subset.mjs'),
      "console.error('错误[env.font-source-missing]：缺少原始字体缓存');\nprocess.exit(3);\n");
    assert.throws(
      () => materializeTemplate(tree, 'routes/a-webgl/template', { NAME: 'demo', TITLE: '测试' }, 'env-fail'),
      err => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, EXIT.ENV);
        assert.equal(err.code, 'env.template-fonts');
        assert.match(err.message, /字体子集没生成/);
        assert.match(err.message, /缺少原始字体缓存/);
        assert.match(err.hint || '', /tools\/fonts\/fetch\.mjs/);
        return true;
      },
    );
    assert.deepEqual(fs.readdirSync(path.join(tree, 'out')), [], '失败时应清理临时模版目录');

    fs.writeFileSync(path.join(tree, 'tools/fonts/subset.mjs'),
      "console.error('错误[failure.fonttools]：子集化失败');\nprocess.exit(1);\n");
    assert.throws(
      () => materializeTemplate(tree, 'routes/a-webgl/template', { NAME: 'demo', TITLE: '测试' }, 'run-fail'),
      err => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, EXIT.FAIL);
        assert.equal(err.code, 'failure.template-fonts');
        assert.match(err.message, /字体子集没生成/);
        assert.match(err.message, /子集化失败/);
        assert.match(err.hint || '', /tools\/fonts\/fetch\.mjs/);
        return true;
      },
    );
  } finally { fs.rmSync(tree, { recursive: true, force: true }); }
});

test('页面快照：存在时链接主工作树的字体缓存与虚拟环境，不破坏显式环境变量，缺失时不报错', async t => {
  const { isGitRepo, withSnapshot } = await import('../../tools/baseline/lib/git.mjs');
  if (!isGitRepo(ROOT)) return t.skip('不在 git 工作树里');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-snap-env-')));
  const customCache = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-custom-font-')));
  const envKeys = ['BEIMING_FONT_CACHE', 'BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON'];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  try {
    for (const p of ['tools/lib', 'tools/env/lib', 'core/foundation', 'fonts/licenses']) {
      fs.cpSync(path.join(ROOT, p), path.join(repo, p), { recursive: true });
    }
    fs.mkdirSync(path.join(repo, 'tools/fonts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'tools/fonts/lock.mjs'), path.join(repo, 'tools/fonts/lock.mjs'));
    fs.copyFileSync(path.join(ROOT, 'fonts/fonts.lock.json'), path.join(repo, 'fonts/fonts.lock.json'));
    fs.mkdirSync(path.join(repo, 'routes/a-webgl/template'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'routes/a-webgl/template/film.json'), path.join(repo, 'routes/a-webgl/template/film.json'));
    fs.copyFileSync(path.join(ROOT, 'routes/a-webgl/template/index.html'), path.join(repo, 'routes/a-webgl/template/index.html'));
    fs.mkdirSync(path.join(repo, 'engine/style'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'engine/style/fonts.js'), path.join(repo, 'engine/style/fonts.js'));
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'snap-sandbox', private: true, type: 'module', version: '0.0.0' }));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n.cache/\n.venv/\nout/\n');
    // 在快照里用真实的 lock.mjs 与 python.mjs 解析默认缓存和虚拟环境，检查两者是否都可见
    fs.writeFileSync(path.join(repo, 'tools/fonts/subset.mjs'), [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { loadLock, cacheDir } from './lock.mjs';",
      "import { candidates } from '../../core/foundation/python.mjs';",
      'const dst = process.argv[2];',
      'const cdir = cacheDir(loadLock(), null, process.env);',
      'const cands = candidates({ env: process.env });',
      "const hasFont = fs.existsSync(path.join(cdir, 'sentinel.ttf'));",
      "const first = cands[0] || null;",
      "const pyOk = !!first && (first.source === '.venv' ? fs.existsSync(first.cmd) : first.explicit === true);",
      "fs.mkdirSync(path.join(dst, 'fonts'), { recursive: true });",
      "fs.writeFileSync(path.join(dst, 'probe.json'), JSON.stringify({ cacheDir: cdir, hasFont, first }));",
      'if (!hasFont) { console.error(`missing font cache: ${cdir}`); process.exit(3); }',
      'if (!pyOk) { console.error(`missing venv python: ${JSON.stringify(first)}`); process.exit(3); }',
      "fs.writeFileSync(path.join(dst, 'fonts', 'fonts.json'), '{}');",
    ].join('\n') + '\n');

    const runGit = (...a) => {
      const r = spawnSync('git', ['-c', 'user.name=sandbox', '-c', 'user.email=sandbox', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    runGit('init', '-q');
    runGit('add', '-A');
    runGit('commit', '-q', '-m', 'sandbox');

    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(repo, '.cache', 'fonts'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.cache', 'fonts', 'sentinel.ttf'), 'font-bytes');
    fs.mkdirSync(path.join(repo, '.venv', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.venv', 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.venv', 'bin', 'python'), '');
    fs.writeFileSync(path.join(repo, '.venv', 'Scripts', 'python.exe'), '');

    // 1. 未显式设环境变量时，快照自动透传主工作树的 .cache/fonts 与 .venv
    for (const k of envKeys) delete process.env[k];
    let seenSnap = '';
    await withSnapshot(repo, 'HEAD', {}, async snapDir => {
      seenSnap = snapDir;
      const tpl = materializeTemplate(snapDir, 'routes/a-webgl/template', { NAME: 'snap-default', TITLE: '测试' }, 'snap-default');
      try {
        const probe = JSON.parse(fs.readFileSync(path.join(tpl.dir, 'probe.json'), 'utf8'));
        assert.equal(probe.hasFont, true);
        assert.equal(fs.realpathSync(probe.cacheDir), fs.realpathSync(path.join(repo, '.cache', 'fonts')));
        assert.equal(probe.first.source, '.venv');
        assert.equal(fs.realpathSync(path.join(snapDir, '.venv')), fs.realpathSync(path.join(repo, '.venv')));
      } finally { tpl.remove(); }
    });
    assert.equal(fs.existsSync(seenSnap), false, '快照结束后应删除临时目录');
    assert.equal(fs.existsSync(path.join(repo, '.cache', 'fonts', 'sentinel.ttf')), true, '删除快照不能伤及主工作树字体缓存');
    assert.equal(fs.existsSync(path.join(repo, '.venv', 'bin', 'python')), true, '删除快照不能伤及主工作树虚拟环境');

    // 2. 用户显式设了环境变量时，快照内优先使用用户指定路径
    fs.writeFileSync(path.join(customCache, 'sentinel.ttf'), 'custom-font');
    const customPy = path.join(customCache, 'custom-python');
    fs.writeFileSync(customPy, '');
    process.env.BEIMING_FONT_CACHE = customCache;
    process.env.BEIMING_PYTHON = customPy;
    await withSnapshot(repo, 'HEAD', {}, async snapDir => {
      const tpl = materializeTemplate(snapDir, 'routes/a-webgl/template', { NAME: 'snap-explicit', TITLE: '测试' }, 'snap-explicit');
      try {
        const probe = JSON.parse(fs.readFileSync(path.join(tpl.dir, 'probe.json'), 'utf8'));
        assert.equal(probe.hasFont, true);
        assert.equal(fs.realpathSync(probe.cacheDir), fs.realpathSync(customCache));
        assert.equal(probe.first.source, 'BEIMING_PYTHON');
        assert.equal(probe.first.cmd, customPy);
      } finally { tpl.remove(); }
    });

    // 3. 主工作树不存在 .cache/fonts 与 .venv 时，建快照不得报错
    for (const k of envKeys) delete process.env[k];
    fs.rmSync(path.join(repo, '.cache'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, '.venv'), { recursive: true, force: true });
    await withSnapshot(repo, 'HEAD', {}, async snapDir => {
      assert.equal(fs.existsSync(path.join(snapDir, '.cache', 'fonts')), false);
      assert.equal(fs.existsSync(path.join(snapDir, '.venv')), false);
    });
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(customCache, { recursive: true, force: true });
  }
});

test('静态扫描默认范围包含路径追踪路线模版并能拦截其中的不确定 API', () => {
  assert.ok(defaultTargets(ROOT).includes('routes/d-pathtrace/template'), '仓库默认扫描范围应含路径追踪模版');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scan-d-'));
  try {
    fs.mkdirSync(path.join(tmp, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'engine/ok.js'), 'export const f = t => t;\n');
    fs.mkdirSync(path.join(tmp, 'routes/d-pathtrace/template'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'routes/d-pathtrace/template/scene.ts'), 'export const jitter = () => Math.random();\n');
    const targets = defaultTargets(tmp);
    assert.ok(targets.includes('routes/d-pathtrace/template'));
    const r = scanFiles(tmp, listFiles(tmp, targets));
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].file, 'routes/d-pathtrace/template/scene.ts');
    assert.equal(r.errors[0].api, 'Math.random');
    assert.equal(r.errors[0].line, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('确定性检查针对仓库根入口时静态扫描覆盖基准样片真实源码（页面与离屏两种路径）', () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-det-root-scan-')));
  try {
    for (const p of ['tools/baseline', 'engine/production/determinism-scan.mjs', 'tools/lib', 'core/foundation', 'core/verify']) {
      fs.cpSync(path.join(ROOT, p), path.join(d, p), { recursive: true });
    }
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'det-root-scan', private: true, type: 'module', version: '0.0.0' }));
    fs.writeFileSync(path.join(d, 'tools/baseline/determinism-allow.json'), JSON.stringify({ allow: [] }));
    fs.writeFileSync(path.join(d, 'index.html'), '<!doctype html><script type="module" src="./films/beiming-10s/src/boot.js"></script>\n');
    fs.writeFileSync(path.join(d, 'offscreen.mjs'), 'export const dur = 1;\n');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src/boot.js'), "export * from '../films/beiming-10s/src/boot.js';\n");
    fs.mkdirSync(path.join(d, 'films/beiming-10s/src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'films/beiming-10s/src/boot.js'), 'export const seed = Math.random();\n');

    // 页面渲染器桩（在 NODE_SIDE 内，不引入额外扫描命中，也不启真实浏览器）
    fs.mkdirSync(path.join(d, 'engine/render'), { recursive: true });
    fs.writeFileSync(path.join(d, 'engine/render/page.mjs'), [
      "import { encodePNG } from '../../tools/baseline/lib/png.mjs';",
      'const png = encodePNG({ width: 16, height: 16, rgb: Buffer.alloc(16 * 16 * 3) });',
      'export async function openFilm() {',
      '  return {',
      "    gpu: 'ANGLE (Apple, ANGLE Metal Renderer: Stub)',",
      "    browser: { version: () => '1.0.0-stub', close: async () => {} },",
      '    page: {',
      "      evaluate: async (_fn, arg) => (arg === undefined ? { DUR: 1, render: 'function', FPS: 24 } : undefined),",
      '      screenshot: async () => png,',
      '    },',
      '    close: async () => {},',
      '  };',
      '}',
      'export async function closeServer() {}',
    ].join('\n') + '\n');

    // 离屏渲染器桩（返回全零确定性帧，不依赖硬件 GPU）
    fs.mkdirSync(path.join(d, 'engine/offscreen'), { recursive: true });
    fs.mkdirSync(path.join(d, 'core/backends/webgpu'), { recursive: true });
    fs.writeFileSync(path.join(d, 'engine/offscreen/load.mjs'), 'export async function loadGpu() { return {}; }\n');
    fs.writeFileSync(path.join(d, 'core/backends/webgpu/host.mjs'), [
      'export async function createHost({ width, height }) {',
      '  const px = new Uint8Array(width * height * 4);',
      '  return {',
      "    device: { adapterInfo: { vendor: 'stub', architecture: 'stub', description: 'stub' } },",
      '    load: async () => ({ dur: 1 }),',
      '    renderFrame: async () => px,',
      '    dispose() {},',
      '  };',
      '}',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(d, 'engine/offscreen/frames.mjs'), [
      'export async function renderFrames({ host, work, from, to, onFrame }) {',
      '  for (let f = from; f < to; f++) onFrame(f, await host.renderFrame(work, f));',
      '}',
    ].join('\n') + '\n');

    const det = path.join(d, 'tools/baseline/determinism.mjs');
    for (const mode of ['page', 'offscreen']) {
      const r = spawnSync(process.execPath, [det, '.', '--frames', '0,1', '--size', '16x16', '--renderer', mode, '--gpu', 'any', '--out', path.join(d, 'out', mode), '--json'], { cwd: d, encoding: 'utf8', timeout: 60000 });
      assert.equal(r.status, 4, `${mode} 路径应拦截 films/beiming-10s/src 中的非确定性 API，实际退出 ${r.status}：${r.stderr}`);
      const j = JSON.parse(r.stdout);
      assert.equal(j.ok, false);
      assert.equal(j.error.code, 'contract.nondeterministic-api');
      const rep = JSON.parse(fs.readFileSync(path.join(d, j.runJson), 'utf8'));
      assert.ok(rep.scan.errors.some(e => e.file === 'films/beiming-10s/src/boot.js' && e.api === 'Math.random'), `${mode} 报告应列出 films/beiming-10s/src/boot.js`);
    }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('静态扫描：正则内引号、模板插值内嵌花括号与字符串续行不漏报且行号对齐', async t => {
  const scanSnippet = (name, src) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scan-lex-'));
    try {
      fs.writeFileSync(path.join(tmp, name), src);
      return scanFiles(tmp, [name], []);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  };

  await t.test('正则字面量内的引号与字符类不吞掉后续代码，除法与 JSX 闭合标签不误判为正则', () => {
    const src = [
      "const r1 = /don't/; const a = Math.random();",
      'const r2 = /["\'`]/; const b = Date.now();',
      "if (ok) /can't/.test(s); const c = performance.now();",
      "const r3 = /[/']/; const d = new Date();",
      'const div = shot.in / fps + (a + b) / 2 + x++ / 2 + Math.random() / 4;',
    ].join('\n');
    const r = scanSnippet('regex.js', src);
    assert.deepEqual(r.findings.map(f => [f.line, f.api, f.allowed]), [
      [1, 'Math.random', false],
      [2, 'Date.now', false],
      [3, 'performance.now', false],
      [4, 'new Date', false],
      [5, 'Math.random', false],
    ]);
    const rt = scanSnippet('view.tsx', 'export const v = () => <Foo>ok</Foo><Bar>{Math.random()}</Bar>;\n');
    assert.deepEqual(rt.findings.map(f => [f.line, f.api, f.allowed]), [[1, 'Math.random', false]]);
  });

  await t.test('对象/函数/类表达式结尾花括号后的除法不误判为正则，语句块结尾花括号后的正则仍正确剥离', () => {
    const src = [
      'const scale = {valueOf() { return 1; }} / Math.random() / 2;',
      'function f() { return { valueOf() { return 1; } } / Date.now() / 2; }',
      'const q = ok ? { a: 1 } / performance.now() / 2 : { b: 2 } / Math.random() / 2;',
      'const nested = { inner: { valueOf() { return 1; } } / Date.now() / 2 };',
      'const tpl = `${{ valueOf() { return 1; } } / Math.random() / 2}`;',
      'const fnDiv = function() { return 1; } / Math.random() / 2;',
      'const clsDiv = class { static valueOf() { return 1; } } / Date.now() / 2;',
      "if (ok) { foo(); } /don't/.test(s); const a = Math.random();",
      "{ foo(); } /can't/.test(s); const b = Date.now();",
      "function decl() { return 1; } /won't/.test(s); const c = performance.now();",
      'const arrow = () => { return 1; }',
      "/ain't/.test(s); const d = new Date();",
      "try { a(); } catch { b(); } /isn't/.test(s); const e = Math.random();",
      "const fnLabel = function() { label: {} /don't/.test(s); return Math.random(); };",
      "const objMethodLabel = { m() { label: {} /can't/.test(s); return Date.now(); } } / performance.now() / 2;",
      'const clsFnExt = class extends function () {} {} / Math.random() / 2;',
      'class extends function () {} {} / Math.random() / 2;',
      'const clsClsExt = class extends class {} {} / Date.now() / 2;',
      "class DeclFnExt extends function () {} {} /won't/.test(s); const afterDecl = Math.random();",
    ].join('\n');
    const r = scanSnippet('brace-div-regex.js', src);
    assert.deepEqual(r.findings.map(f => [f.line, f.api, f.allowed]), [
      [1, 'Math.random', false],
      [2, 'Date.now', false],
      [3, 'Math.random', false],
      [3, 'performance.now', false],
      [4, 'Date.now', false],
      [5, 'Math.random', false],
      [6, 'Math.random', false],
      [7, 'Date.now', false],
      [8, 'Math.random', false],
      [9, 'Date.now', false],
      [10, 'performance.now', false],
      [12, 'new Date', false],
      [13, 'Math.random', false],
      [14, 'Math.random', false],
      [15, 'Date.now', false],
      [15, 'performance.now', false],
      [16, 'Math.random', false],
      [17, 'Math.random', false],
      [18, 'Date.now', false],
      [19, 'Math.random', false],
    ]);
  });

  await t.test('模板插值内嵌字符串、注释、正则与嵌套模板中的花括号不提前闭合', () => {
    const src = [
      'const t1 = `${"}" + Math.random()}`;',
      'const t2 = `${"{" + Date.now()}`;',
      'const t3 = `${/* } */ performance.now()}`;',
      'const t4 = `${/}/.test(s) ? Math.random() : 0}`;',
      'const t5 = `${`${"}"}` + Math.random()}`;',
      'const t6 = `${({ a: 1 }).a + Date.now()}`;',
    ].join('\n');
    const r = scanSnippet('tpl.js', src);
    assert.deepEqual(r.findings.map(f => [f.line, f.api, f.allowed]), [
      [1, 'Math.random', false],
      [2, 'Date.now', false],
      [3, 'performance.now', false],
      [4, 'Math.random', false],
      [5, 'Math.random', false],
      [6, 'Date.now', false],
    ]);
    const rOpen = scanSnippet('tpl-open.js', 'const t = `${"{" + Date.now()}`;\nconst x = Math.random();\n');
    assert.deepEqual(rOpen.findings.map(f => [f.line, f.api, f.allowed]), [
      [1, 'Date.now', false],
      [2, 'Math.random', false],
    ]);
  });

  await t.test('字符串续行（LF 与 CRLF）保留换行，不使后续行号与行内豁免错位', () => {
    const src = [
      'const cont = "a\\',
      'b";',
      'const okLine = performance.now(); // determinism-ok: 计时',
      'const sep = 1;',
      'const badLine = Math.random();',
    ].join('\n');
    assert.equal(stripCode(src).split('\n').length, 5, 'LF 续行后行数必须保持为 5');
    const r = scanSnippet('lf.js', src);
    assert.deepEqual(r.findings.map(f => [f.line, f.api, f.allowed]), [
      [3, 'performance.now', true],
      [5, 'Math.random', false],
    ]);

    const crlf = 'const s = "a\\\r\nb";\r\nconst t = performance.now(); // determinism-ok: 计时\r\nconst sep = 1;\r\nconst e = Math.random();\r\n';
    assert.equal(stripCode(crlf).split('\n').length, crlf.split('\n').length, 'CRLF 续行后行数必须保持一致');
    const rc = scanSnippet('crlf.js', crlf);
    assert.deepEqual(rc.findings.map(f => [f.line, f.api, f.allowed]), [
      [3, 'performance.now', true],
      [5, 'Math.random', false],
    ]);
  });
});

test('帧比对：差异热图相对路径 row.diff 始终使用 POSIX 斜杠（不受系统分隔符影响）', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cmp-posix-'));
  try {
    const refDir = path.join(tmp, 'ref'), curDir = path.join(tmp, 'cur'), outDir = path.join(tmp, 'out');
    fs.mkdirSync(path.join(refDir, 'frames'), { recursive: true });
    fs.mkdirSync(path.join(curDir, 'frames'), { recursive: true });
    const a = img(8, 8, () => [10, 20, 30]);
    const b = img(8, 8, () => [200, 20, 30]);
    fs.writeFileSync(path.join(refDir, 'frames', 'f0.png'), encodePNG(a));
    fs.writeFileSync(path.join(curDir, 'frames', 'f0.png'), encodePNG(b));

    const origJoin = path.join;
    t.mock.method(path, 'join', (...parts) => (parts[0] === 'diff' ? path.win32.join(...parts) : origJoin(...parts)));

    const res = compareFrames({
      ref: { dir: refDir, frames: [{ id: 'f0', width: 8, height: 8, pixelSha256: pixelSha256(a), file: 'frames/f0.png' }] },
      cur: { dir: curDir, frames: [{ id: 'f0', width: 8, height: 8, pixelSha256: pixelSha256(b), file: 'frames/f0.png' }] },
      tolerance: { maxFracAbove1: 0 },
      strict: true,
      outDir,
    });
    assert.equal(res.ok, false);
    assert.equal(res.frames[0].diff, 'diff/f0.png');
    assert.ok(!res.frames[0].diff.includes('\\'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('确定性检查离屏路径：平台键规范化、完整 RGBA 判定（透明黑与不透明黑必判不一致）且差图路径为 POSIX 风格', async t => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-det-offscreen-align-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));

  for (const p of ['tools/baseline', 'engine/production/determinism-scan.mjs', 'tools/lib', 'core/foundation', 'core/verify']) {
    fs.cpSync(path.join(ROOT, p), path.join(d, p), { recursive: true });
  }
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'det-offscreen-align', private: true, type: 'module', version: '0.0.0' }));
  fs.writeFileSync(path.join(d, 'tools/baseline/determinism-allow.json'), JSON.stringify({ allow: [] }));
  fs.writeFileSync(path.join(d, 'offscreen.mjs'), 'export const dur = 1;\n');

  // 桩：模拟 win32 平台、带空格与标点的适配器名、以及 Windows 分隔符下的 path.join('diff', ...)
  fs.mkdirSync(path.join(d, 'engine/offscreen'), { recursive: true });
  fs.mkdirSync(path.join(d, 'core/backends/webgpu'), { recursive: true });
  fs.writeFileSync(path.join(d, 'engine/offscreen/load.mjs'), [
    "import path from 'node:path';",
    'export async function loadGpu() {',
    "  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });",
    '  const origJoin = path.join;',
    "  path.join = (...parts) => (parts[0] === 'diff' ? path.win32.join(...parts) : origJoin(...parts));",
    '  return {};',
    '}',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(d, 'core/backends/webgpu/host.mjs'), [
    'let hostSeq = 0;',
    'export async function createHost({ width, height, query = "" }) {',
    '  const hid = ++hostSeq;',
    '  return {',
    "    device: { adapterInfo: { vendor: 'NVIDIA Corporation', architecture: 'Ada (Lovelace)', description: 'RTX Stub' } },",
    '    load: async () => ({ dur: 1 }),',
    '    renderFrame: async (_w, f) => {',
    '      const px = new Uint8Array(width * height * 4);',
    '      for (let i = 0; i < width * height; i++) {',
    "        if (query === 'mode=alpha') {",
    '          // 新宿主单帧为全透明黑 [0,0,0,0]，顺序渲染为不透明黑 [0,0,0,255]',
    '          px[i * 4] = 0; px[i * 4 + 1] = 0; px[i * 4 + 2] = 0; px[i * 4 + 3] = hid <= 3 ? 0 : 255;',
    '          continue;',
    '        }',
    '        let r = 80 + f * 10;',
    '        let a = 255;',
    "        if (query === 'mode=rgb' && hid <= 3 && f === 1) r = 240;",
    '        px[i * 4] = r; px[i * 4 + 1] = 100; px[i * 4 + 2] = 120; px[i * 4 + 3] = a;',
    '      }',
    '      return px;',
    '    },',
    '    dispose() {},',
    '  };',
    '}',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(d, 'engine/offscreen/frames.mjs'), [
    'export async function renderFrames({ host, work, from, to, onFrame }) {',
    '  for (let f = from; f < to; f++) onFrame(f, await host.renderFrame(work, f));',
    '}',
  ].join('\n') + '\n');

  const det = path.join(d, 'tools/baseline/determinism.mjs');
  const runDet = (query, sub) => spawnSync(
    process.execPath,
    [det, '.', '--frames', '0,1', '--size', '16x16', '--renderer', 'offscreen', '--query', query, '--no-scan', '--gpu', 'any', '--out', path.join(d, 'out', sub), '--json'],
    { cwd: d, encoding: 'utf8', timeout: 60000 },
  );

  await t.test('平台键使用 osKey 且 vendor 与 device 统一 slug 化', () => {
    const r = runDet('mode=same', 'same');
    assert.equal(r.status, 0, r.stderr);
    const rep = JSON.parse(fs.readFileSync(path.join(d, JSON.parse(r.stdout).runJson), 'utf8'));
    assert.equal(rep.platformKey, 'offscreen-win-nvidia-corporation');
    assert.equal(rep.device, 'nvidia-corporation-ada-lovelace');
  });

  await t.test('全透明黑与不透明黑（仅 alpha 不同）必须判不一致，产出非零差值统计与差异热图', () => {
    const r = runDet('mode=alpha', 'alpha');
    assert.equal(r.status, 4, `透明黑与不透明黑必须判不一致（退出 4），实际退出 ${r.status}：${r.stderr}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.error.code, 'contract.nondeterministic');
    const rep = JSON.parse(fs.readFileSync(path.join(d, j.runJson), 'utf8'));
    assert.ok(rep.rows.every(row => row.status === 'differs'));
    const badRow = rep.rows.find(row => row.f === 1);
    assert.notEqual(badRow.hashes.fresh, badRow.hashes.sequential);
    assert.equal(badRow.stats.identical, false);
    assert.equal(badRow.stats.maxDiff, 255);
    assert.equal(badRow.stats.alphaMaxDiff, 255);
    assert.equal(badRow.diff, 'diff/f00001-fresh-vs-sequential.png');
    assert.ok(!badRow.diff.includes('\\'));
    const heat = decodePNG(fs.readFileSync(path.join(d, 'out/alpha', badRow.diff)));
    assert.ok(heat.rgb.some(v => v > 0), '仅 alpha 差异时热图应明确标出差异像素');
  });

  await t.test('RGB 差异时退出 4，stats 与差异热图一致且 row.diff 为 POSIX 斜杠', () => {
    const r = runDet('mode=rgb', 'rgb');
    assert.equal(r.status, 4, `RGB 差异时应退出 4，实际退出 ${r.status}：${r.stderr}`);
    const rep = JSON.parse(fs.readFileSync(path.join(d, JSON.parse(r.stdout).runJson), 'utf8'));
    const badRow = rep.rows.find(row => row.f === 1);
    assert.equal(badRow.status, 'differs');
    assert.equal(badRow.stats.identical, false);
    assert.ok(badRow.stats.maxDiff > 0);
    assert.equal(badRow.diff, 'diff/f00001-fresh-vs-sequential.png');
    assert.ok(!badRow.diff.includes('\\'));
  });
});
