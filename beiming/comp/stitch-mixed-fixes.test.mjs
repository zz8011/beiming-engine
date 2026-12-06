// 拼接、查找表滤镜链与浮点叠加层边界条件的回归测试。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CompError,
  SHAPER,
  escapeFilterValue,
  framePath,
  normalizeShot,
  renderAnchoredOverlayFrames,
  renderRaw,
  runTool,
  shaperFilter,
  shaperValue,
  srgbEncode,
  stitchGraph,
  tools,
} from './index.mjs';
import { applyShaperAndLut, ffmpegFilter, parseCube } from './lut/bake-agx.mjs';
import { srgbLut1dPath } from './stitch.mjs';

const isBadArg = (e) => e instanceof CompError && e.code === 'usage.bad-argument';

let HAS_FFMPEG = false;
try {
  const bin = tools();
  HAS_FFMPEG = spawnSync(bin.ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }).status === 0;
} catch (e) {
  if (e?.code !== 'env.ffmpeg-missing') throw e;
}

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function identityCubeText(size = 2) {
  const lines = ['TITLE "ident"', `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  const g = (i) => i / (size - 1);
  for (let b = 0; b < size; b++) {
    for (let gi = 0; gi < size; gi++) {
      for (let r = 0; r < size; r++) lines.push(`${g(r).toFixed(6)} ${g(gi).toFixed(6)} ${g(b).toFixed(6)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

test('显式工作目录里的 sRGB 表每次按当前生成器刷新', (t) => {
  const dir = makeTempDir(t, 'beiming-srgb-refresh-');
  const path = srgbLut1dPath(dir);
  const expected = readFileSync(path, 'utf8');
  writeFileSync(path, identityCubeText());
  assert.equal(srgbLut1dPath(dir), path);
  assert.equal(readFileSync(path, 'utf8'), expected);
});

test('统一入口导出的 SHAPER 可直接传给 shaperFilter 与 shaperValue，且与显式 ev 字段口径一致', (t) => {
  const evShaper = { minEv: SHAPER.minStops, maxEv: SHAPER.maxStops, mid: SHAPER.midGray };
  assert.equal(shaperFilter(SHAPER), shaperFilter(evShaper));
  assert.equal(shaperValue(0.18, SHAPER), shaperValue(0.18, evShaper));
  assert.equal(shaperValue(4, SHAPER), shaperValue(4, evShaper));

  const dir = makeTempDir(t, 'beiming-shaper-compat-');
  const cubePath = join(dir, 'ident.cube');
  writeFileSync(cubePath, identityCubeText());
  const graphFromShaper = stitchGraph({
    shots: [{ id: 's01', in: 0, out: 2, colorRef: 'scene', pattern: join(dir, 'f.%04d.exr') }],
    size: [16, 16],
    fps: '24/1',
    view: { lutPath: cubePath, shaper: SHAPER },
    checkFiles: false,
  });
  const graphFromEv = stitchGraph({
    shots: [{ id: 's01', in: 0, out: 2, colorRef: 'scene', pattern: join(dir, 'f.%04d.exr') }],
    size: [16, 16],
    fps: '24/1',
    view: { lutPath: cubePath, shaper: evShaper },
    checkFiles: false,
  });
  assert.equal(graphFromShaper.filter, graphFromEv.filter);

  for (const invalid of [
    null,
    {},
    { minStops: 2, maxStops: 1, midGray: 0.18 },
    { minStops: -10, maxStops: 6.5, midGray: 0 },
    { minEv: -10, maxStops: 6.5, mid: 0.18 },
  ]) {
    assert.throws(() => shaperFilter(invalid), isBadArg, JSON.stringify(invalid));
  }
});

test('bake-agx 的 ffmpegFilter 支持 Windows 路径并按滤镜图规则转义特殊字符', (t) => {
  const winPath = ['C:', 'luts', 'agx.cube'].join('\\');
  const winFilter = ffmpegFilter('scene', winPath);
  assert.ok(winFilter.endsWith(`,lut3d=file=${escapeFilterValue(winPath)}:interp=tetrahedral`), winFilter);

  const trickyPath = "/tmp/a,b[1];c'd=e:f g.cube";
  const trickyFilter = ffmpegFilter('scene', trickyPath);
  assert.ok(trickyFilter.endsWith(`,lut3d=file=${escapeFilterValue(trickyPath)}:interp=tetrahedral`), trickyFilter);

  for (const badPath of ['', null, undefined, '/tmp/a\0b.cube']) {
    assert.throws(() => ffmpegFilter('scene', badPath), /路径/);
  }

  if (!HAS_FFMPEG) return;
  const dir = makeTempDir(t, 'beiming-lut-escape-');
  const cubePath = join(dir, "agx,lut[1];a'b=c d.cube");
  const cubeText = identityCubeText(5);
  writeFileSync(cubePath, cubeText);
  const lut = parseCube(cubeText);
  const pixels = [[0.18, 0.18, 0.18], [3.2, 0.8, 0.4]];
  const rawIn = Buffer.alloc(pixels.length * 3 * 4);
  [1, 2, 0].forEach((c, plane) => pixels.forEach((p, x) => rawIn.writeFloatLE(p[c], (plane * pixels.length + x) * 4)));
  const inFile = join(dir, 'in.raw');
  const outFile = join(dir, 'out.raw');
  writeFileSync(inFile, rawIn);
  runTool(tools().ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'gbrpf32le', '-s', `${pixels.length}x1`, '-i', inFile,
    '-an', '-vf', ffmpegFilter('scene', cubePath), '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'gbrpf32le', outFile,
  ], { what: '特殊字符路径查找表测试' });
  const rawOut = runTool(tools().ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'gbrpf32le', '-s', `${pixels.length}x1`, '-i', outFile,
    '-f', 'rawvideo', '-pix_fmt', 'gbrpf32le', '-',
  ], { what: '读回浮点像素' }).stdout;
  for (let x = 0; x < pixels.length; x++) {
    const got = [2, 0, 1].map((plane) => rawOut.readFloatLE((plane * pixels.length + x) * 4));
    const want = applyShaperAndLut(pixels[x], lut);
    got.forEach((v, c) => assert.ok(Math.abs(v - want[c]) <= 1e-4, `像素 ${x} 分量 ${c}：期望 ${want[c]}，实际 ${v}`));
  }
});

test('framePath 仅替换文件名占位符并统一零填充', () => {
  assert.equal(framePath('f.%4d.png', 7), 'f.0007.png');
  assert.equal(framePath('f.%04d.png', 7), 'f.0007.png');
  assert.equal(framePath('f.%d.png', 7), 'f.7.png');
  assert.equal(framePath('/work/100%2d/f.%04d.png', 7), '/work/100%2d/f.0007.png');
  assert.equal(framePath(['C:', 'work', '100%2d', 'f.%4d.png'].join('\\'), 7), ['C:', 'work', '100%2d', 'f.0007.png'].join('\\'));
});

test('normalizeShot 校验文件名占位符（接受 %d 与 %0Nd）与帧号上限，overlay 仍仅收 %0Nd', (t) => {
  const dir = makeTempDir(t, 'beiming-shot-validate-');
  for (const badPattern of [
    'f.png',
    'f.%4d.png',
    'f.%0d.png',
    'f.%00d.png',
    'f.%d.%d.png',
    'f.%04d.%04d.png',
    'f.%0256d.png',
    'f.%04d.png\0',
    join(dir, '100%2d', 'f.%04d.png'),
    join(dir, '100%2d', 'f.%d.png'),
  ]) {
    assert.throws(
      () => normalizeShot({ id: 's01', in: 0, out: 2, colorRef: 'display', pattern: badPattern }, { checkFiles: false }),
      isBadArg,
      badPattern,
    );
  }
  assert.throws(
    () => normalizeShot({
      id: 's01', in: 0, out: 2, colorRef: 'display', pattern: join(dir, 'f.%04d.png'),
      overlay: { pattern: 'f.%d.png' },
    }, { checkFiles: false }),
    isBadArg,
    'overlay 仍应拒绝无补零 %d',
  );
  assert.throws(
    () => normalizeShot({ id: 's01', in: 0, out: 2, colorRef: 'display', pattern: join(dir, 'f.%04d.png'), start: 2147483647 }, { checkFiles: false }),
    isBadArg,
  );
});

test('normalizeShot 拦截同名目录，不把目录误作帧文件放行', (t) => {
  const dir = makeTempDir(t, 'beiming-shot-isdir-');
  const pattern = join(dir, 'f.%04d.png');
  mkdirSync(framePath(pattern, 0));
  writeFileSync(framePath(pattern, 1), Buffer.from([0]));
  assert.throws(
    () => normalizeShot({ id: 's01', in: 0, out: 2, colorRef: 'display', pattern }, { checkFiles: true }),
    isBadArg,
  );

  rmSync(framePath(pattern, 0), { recursive: true, force: true });
  writeFileSync(framePath(pattern, 0), Buffer.from([0]));
  const ok = normalizeShot({ id: 's01', in: 0, out: 2, colorRef: 'display', pattern }, { checkFiles: true });
  assert.equal(ok.count, 2);
});

test('normalizeShot 与 stitchGraph 接受合法的 %d 底图序列并能用真实帧文件合成，同时保持 overlay 仅收 %0Nd', (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const iconPattern = join(repoRoot, 'site', 'assets', 'ui-icon-%d.png');

  const single = normalizeShot(
    { id: 's01', in: 0, out: 1, colorRef: 'display', pattern: iconPattern, start: 180 },
    { checkFiles: true },
  );
  assert.equal(single.start, 180);
  assert.equal(single.count, 1);

  const singleGraph = stitchGraph({
    shots: [{ id: 's01', in: 0, out: 1, colorRef: 'display', pattern: iconPattern, start: 180 }],
    size: [32, 32],
    fps: '24/1',
    checkFiles: true,
  });
  if (HAS_FFMPEG) {
    const raw = renderRaw(singleGraph);
    assert.equal(raw.length, 32 * 32 * 3 / 2);
    assert.ok(raw.some((b) => b !== 0), '真实 PNG 底图应产出非全零帧');
  }

  // 跨位数的 %d 序列（9 -> 10）同样可校验并合成，且 overlay 仍拒绝 %d
  if (HAS_FFMPEG) {
    const dir = makeTempDir(t, 'beiming-shot-unpadded-');
    const seqPattern = join(dir, 'frame-%d.png');
    runTool(tools().ffmpeg, [
      '-hide_banner', '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=gray:s=16x16:r=24',
      '-frames:v', '2', '-start_number', '9', '-pix_fmt', 'rgb24', seqPattern,
    ], { what: '生成无补零 %d 测试帧序列' });
    const multiGraph = stitchGraph({
      shots: [{ id: 's01', in: 0, out: 2, colorRef: 'display', pattern: seqPattern, start: 9 }],
      size: [16, 16],
      fps: '24/1',
      checkFiles: true,
    });
    const rawMulti = renderRaw(multiGraph);
    assert.equal(rawMulti.length, 2 * (16 * 16 * 3 / 2));
  }

  assert.throws(
    () => normalizeShot({
      id: 's01',
      in: 0,
      out: 1,
      colorRef: 'display',
      pattern: iconPattern,
      start: 180,
      overlay: { pattern: 'overlay-%d.png', start: 0 },
    }, { checkFiles: false }),
    isBadArg,
  );
});

const OVERLAY_SIZE = [64, 64];
const OVERLAY_META = [{
  format: 'meta/0.1',
  film: 'test-film',
  shot: 's01',
  frame: 0,
  shotFrame: 0,
  size: OVERLAY_SIZE,
  fps: '24/1',
  seed: 1,
  camera: { world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], proj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], fovYDeg: 40 },
  entities: [{ id: 1, name: 'board', class: 'part', role: 'hero', bbox2d: [0, 0, 64, 64], visible: 1, pxArea: 1, anchors: { chip: { world: [0, 0, 0], screen: [32, 32] } } }],
  stats: { luma: { p1: 0, p50: 0.5, p99: 1 }, noise: null, tris: 2 },
}];
const OVERLAY_PARAMS = {
  callouts: [{ id: 'board', entity: 'board', anchor: 'chip', text: 'A', dx: 0, dy: 0 }],
  dotRadiusPx: 2, strokePx: 1, safeMarginPx: 4, fontPx: 10, ink: '#FFFFFF',
};

function overlayFloatBuf(pixels) {
  const buf = Buffer.alloc(OVERLAY_SIZE[0] * OVERLAY_SIZE[1] * 4 * 4);
  pixels.forEach((px, idx) => px.forEach((v, c) => buf.writeFloatLE(v, (idx * 4 + c) * 4)));
  return buf;
}

function overlayPageSource(floatBuf) {
  return {
    async open(_req, { workspace }) {
      mkdirSync(workspace, { recursive: true });
      return {
        async render(f) {
          const file = `color-${f}.raw`;
          writeFileSync(join(workspace, file), floatBuf);
          return { layers: { color: { file } } };
        },
        async close() {},
      };
    },
  };
}

test('renderAnchoredOverlayFrames 钳制越界的有限浮点 alpha，正常范围逐字节不变', { skip: !HAS_FFMPEG && '环境缺少 ffmpeg' }, async (t) => {
  const dir = makeTempDir(t, 'beiming-mixed-alpha-');
  const size = OVERLAY_SIZE;

  const pixels = [
    [0.5, 0.25, 0.1, 1.003],        // 微超 1：应钳制到 1，不回绕成 0
    [0.5, 0.5, 0.5, -0.003],        // 微低于 0：应钳制到 0，不回绕成 255
    [0.0, 0.0, 0.0, 0.0],           // 正常透明
    [0.09, 0.25, 0.5, 0.5],         // 正常半透明预乘
    [0.18, 0.5, 1.0, 1.0],          // 正常不透明
  ];

  const overlay = await renderAnchoredOverlayFrames({
    meta: OVERLAY_META,
    params: OVERLAY_PARAMS,
    pageSource: overlayPageSource(overlayFloatBuf(pixels)),
    outDir: join(dir, 'overlay'),
  });
  const decoded = runTool(tools().ffmpeg, [
    '-hide_banner', '-nostdin', '-v', 'error',
    '-i', framePath(overlay.pattern, 0),
    '-threads:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
  ], { what: '解码叠加层 PNG' }).stdout;

  const expected = Buffer.alloc(size[0] * size[1] * 4);
  Buffer.from([
    Math.round(255 * srgbEncode(0.5)), Math.round(255 * srgbEncode(0.25)), Math.round(255 * srgbEncode(0.1)), 255,
    0, 0, 0, 0,
    0, 0, 0, 0,
    Math.round(255 * srgbEncode(0.09 / 0.5)), Math.round(255 * srgbEncode(0.25 / 0.5)), Math.round(255 * srgbEncode(0.5 / 0.5)), Math.round(0.5 * 255),
    Math.round(255 * srgbEncode(0.18)), Math.round(255 * srgbEncode(0.5)), 255, 255,
  ]).copy(expected, 0);
  assert.deepEqual(decoded.subarray(0, 20), expected.subarray(0, 20));
  assert.deepEqual(decoded, expected);
});

test('renderAnchoredOverlayFrames 遇 NaN / ±Infinity 按 INV-02 抛 VERIFY_PIXEL_NON_FINITE，绝不静默归零', { skip: !HAS_FFMPEG && '环境缺少 ffmpeg' }, async (t) => {
  const dir = makeTempDir(t, 'beiming-mixed-non-finite-');
  const channels = ['R', 'G', 'B', 'A'];
  let seq = 0;
  for (let c = 0; c < 4; c++) {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      const px = [0.25, 0.25, 0.25, 0.5];
      px[c] = value;
      const outDir = join(dir, `overlay-${seq}`);
      seq += 1;
      await assert.rejects(
        renderAnchoredOverlayFrames({
          meta: OVERLAY_META,
          params: OVERLAY_PARAMS,
          pageSource: overlayPageSource(overlayFloatBuf([px])),
          outDir,
        }),
        (err) => err?.code === 'VERIFY_PIXEL_NON_FINITE',
        `${channels[c]}=${value} 应当抛 VERIFY_PIXEL_NON_FINITE`,
      );
      assert.ok(!existsSync(outDir), `${channels[c]}=${value} 不应留下任何叠加层输出`);
    }
  }
});
