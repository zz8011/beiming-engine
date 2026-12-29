import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { assertGlyphCoverage } from '../../engine/offscreen/c2d-direct.mjs';
import { loadCanvas } from '../../engine/offscreen/canvas.mjs';
import { FFMPEG, FFPROBE } from '../../engine/render/lib/ffmpeg.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(root, 'tools/c2d-direct-render.mjs');
const host = new URL('../../engine/offscreen/c2d-direct.mjs', import.meta.url).href;
const io = new URL('../../engine/offscreen/io.mjs', import.meta.url).href;
const font = new URL('../../films/chendu/fonts/bm-title-400.woff2', import.meta.url).href;
const run = (bin, args, cwd = root) => spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 30000 });
const runCli = (args, cwd) => run(process.execPath, [cli, ...args, '--json'], cwd);
let depsMissing;
try { await loadCanvas(); }
catch (error) {
  if (error.code !== 'env.offscreen-deps') throw error;
  depsMissing = '缺少 @napi-rs/canvas 原生依赖';
}
if (!depsMissing && [FFMPEG(), FFPROBE()].some(bin => run(bin, ['-version']).error?.code === 'ENOENT')) {
  depsMissing = '缺少 FFmpeg 或 FFprobe';
}

test('字形门禁列出可见的缺字和完整码位', () => {
  const sets = [new Set([0x6668]), new Set([0x6e21])];
  assert.doesNotThrow(() => assertGlyphCoverage(['晨 渡\n\t　', { text: '𠀀', alpha: 0 }, { text: '𠀀', drawn: true }], sets));
  assert.throws(() => assertGlyphCoverage([{ text: '晨𠀀A𠀀' }], sets), error => {
    assert.equal(error.code, 'contract.font-missing');
    assert.equal(error.exitCode, 4);
    assert.match(error.message, /「𠀀」U\+20000、「A」U\+0041/);
    assert.equal(error.message.match(/U\+20000/g).length, 1);
    return true;
  });
});

test('命令在加载作品前拒绝无效参数', () => {
  for (const flags of [[], ['--out', 'a.avi'], ['--out', 'a.mp4', '--size', '1919x1080'],
    ['--out', 'a.mp4', '--frames', '24:24'], ['--out', 'a.mp4', '--strict-fonts', '--no-strict-fonts']]) {
    const r = runCli(['missing.mjs', ...flags]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(JSON.parse(r.stdout).error.code, /^usage\./);
  }
});

function fixture(t, { text = '晨渡', declared = true, post = false, standard = false, family = 'Direct Test' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), '北冥 Canvas 直通 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, '作品.mjs');
  writeFileSync(work, `
    ${standard ? `import { createDirectCanvasFilm } from ${JSON.stringify(host)};` : ''}
    export async function ${standard ? 'build' : 'buildDirect'}({ width, height, fps, query${standard ? '' : ', createDirectCanvasFilm'} }) {
      if (!(query instanceof URLSearchParams)) throw new Error('缺少作品 query');
      const text = ${JSON.stringify(text)};
      const film = await createDirectCanvasFilm({ width, height, fonts: [{
        family: 'Direct Test', src: new URL(${JSON.stringify(font)}), unicodeRange: 'U+0000-10FFFF',
      }] });
      return film.work({
        dur: 1, fps,
        ${declared ? 'texts: () => [{ text, box: [6, 6, 40, 20] }],' : ''}
        ${post ? 'post: () => ({ grain: 1 }),' : ''}
        draw(ctx, t, f) {
          ctx.fillStyle = '#153249';
          ctx.fillRect(0, 0, width, height);
          ctx.fillStyle = '#df6735';
          ctx.fillRect(3 + f * 2, 30, 14, 12);
          ctx.strokeStyle = '#e6cb98';
          ctx.beginPath();
          ctx.arc(62, 32, 4 + t * 7, 0, 2 * Math.PI);
          ctx.stroke();
          ctx.fillStyle = 'white';
          ctx.font = ${JSON.stringify(`16px "${family}"`)};
          ctx.fillText(text, 6, 24);
        },
      });
    }
  `);
  return { dir, work };
}

function encode({ dir, work }, name, flags = []) {
  const file = join(dir, name);
  const r = runCli([work, '--out', file, '--size', '96x64', '--fps', '24', ...flags], dir);
  assert.ifError(r.error);
  const json = JSON.parse(r.stdout);
  assert.ok(!r.stdout.includes(dir) && !r.stdout.includes(root.trimEnd()), r.stdout);
  assert.deepEqual(json.outputs, [], '仓库外的临时文件不列入 JSON 产物清单');
  return { r, json, file };
}

function checked(bin, args) {
  const r = run(bin, args);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('CPU 直通完整编码 24 帧，色彩标记完整且两次解码逐帧一致', { skip: depsMissing }, t => {
  const input = fixture(t);
  const flags = ['--timescale', '12288', '--gop', '12'];
  const a = encode(input, '第一次.mp4', flags);
  const b = encode(input, '第二次.mp4', [...flags, '--frames', '0:24']);
  for (const { r, json, file } of [a, b]) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(json.data.frames, 24);
    assert.equal(json.data.fps, 24);
    assert.equal(json.data.sha256, createHash('sha256').update(readFileSync(file)).digest('hex'));
    assert.ok(json.data.fpsAvg > 0);
  }
  const { streams: [video] } = JSON.parse(checked(FFPROBE(), ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames,color_range,color_space,color_primaries,color_transfer,time_base', '-of', 'json', a.file]));
  assert.deepEqual(video, { nb_read_frames: '24', color_range: 'tv', color_space: 'bt709', color_primaries: 'bt709', color_transfer: 'bt709', time_base: '1/12288' });
  const md5 = file => checked(FFMPEG(), ['-v', 'error', '-i', file, '-f', 'framemd5', '-']).split(/\r?\n/).filter(line => /^\d+,/.test(line));
  const frames = md5(a.file);
  assert.equal(frames.length, 24);
  assert.equal(new Set(frames.map(line => line.split(',').at(-1))).size, 24);
  assert.deepEqual(frames, md5(b.file));
});

test('声明的缺字即使落在宽泛 unicode-range 内也在创建输出前失败', { skip: depsMissing }, t => {
  const { r, json, file } = encode(fixture(t, { text: '晨𠀀' }), '缺字.mp4', ['--strict-fonts']);
  assert.equal(r.status, 4, r.stderr);
  assert.equal(json.error.code, 'contract.font-missing');
  assert.match(json.error.message, /「𠀀」U\+20000/);
  assert.equal(existsSync(file), false);
});

test('默认门禁检查实际绘字与指定字族，标准 build 可以显式关闭门禁', { skip: depsMissing }, t => {
  const input = fixture(t, { text: '晨', declared: false, standard: true, family: 'sans-serif' });
  const denied = encode(input, '缺少注册字族.mp4');
  assert.equal(denied.r.status, 4, denied.r.stderr);
  assert.equal(denied.json.error.code, 'contract.font-missing');
  assert.match(denied.json.error.message, /「晨」U\+6668/);
  assert.equal(existsSync(denied.file), false);
  const allowed = encode(input, '关闭门禁.mp4', ['--no-strict-fonts', '--frames', '7:9']);
  assert.equal(allowed.r.status, 0, allowed.r.stderr);
  assert.equal(allowed.json.data.frames, 2);
});

test('标准 build 的辅助画布缺字时保留原成片并清理暂存文件', { skip: depsMissing }, t => {
  const input = fixture(t);
  writeFileSync(input.work, `
    export function build({ width, height, fps }) {
      const ctx = document.createElement('canvas').getContext('2d');
      return {
        dur: 2 / fps,
        render(f) {
          if (f === 1) ctx.strokeText('𠀀', 0, 1);
          return new Uint8Array(width * height * 4);
        },
      };
    }
  `);
  const file = join(input.dir, '原片.mp4');
  writeFileSync(file, '原片内容');
  const { r, json } = encode(input, '原片.mp4');
  assert.equal(r.status, 4, r.stderr);
  assert.equal(json.error.code, 'contract.font-missing');
  assert.match(json.error.message, /「𠀀」U\+20000/);
  assert.equal(readFileSync(file, 'utf8'), '原片内容');
  assert.deepEqual(readdirSync(input.dir).sort(), ['作品.mjs', '原片.mp4'].sort());
});

test('带 post 回调的作品被明确拒绝', { skip: depsMissing }, t => {
  const { r, json, file } = encode(fixture(t, { post: true }), '后期.mp4');
  assert.equal(r.status, 4, r.stderr);
  assert.equal(json.error.code, 'contract.c2d-direct-no-post');
  assert.match(json.error.hint, /WebGPU/);
  assert.equal(existsSync(file), false);
});

function workModule(t, source) {
  const dir = mkdtempSync(join(tmpdir(), '北冥 Canvas 直通 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, '作品.mjs');
  writeFileSync(work, source);
  return { dir, work };
}

function cachedBuildFixture(t, {
  text = '晨渡',
  family = 'Direct Test',
  register = 'none', // 'none' | 'before' | 'after'
  op = 'fillText',
  topLevel = false,
  disposeMarker = null,
} = {}) {
  const registerStmt = `await registerCanvasFontsIso([{ family: 'Direct Test', src: new URL(${JSON.stringify(font)}) }]);`;
  const drawLines = `
    const aux = document.createElement('canvas');
    aux.width = 96;
    aux.height = 64;
    const auxCtx = aux.getContext('2d');
    auxCtx.fillStyle = '#153249';
    auxCtx.fillRect(0, 0, aux.width, aux.height);
    auxCtx.fillStyle = '#ffffff';
    auxCtx.strokeStyle = '#ffffff';
    auxCtx.font = ${JSON.stringify(`16px "${family}"`)};
    auxCtx.${op}(${JSON.stringify(text)}, 6, 24);
  `;
  return workModule(t, `
    import { writeFileSync } from 'node:fs';
    import { registerCanvasFontsIso } from ${JSON.stringify(io)};
    ${topLevel ? drawLines : ''}
    export async function build({ width, height, fps }) {
      ${!topLevel && register === 'before' ? registerStmt : ''}
      ${!topLevel ? drawLines : ''}
      ${!topLevel && register === 'after' ? registerStmt : ''}
      const frame = document.createElement('canvas');
      frame.width = width;
      frame.height = height;
      const frameCtx = frame.getContext('2d');
      return {
        dur: 2 / fps,
        render() {
          frameCtx.clearRect(0, 0, width, height);
          frameCtx.drawImage(aux, 0, 0);
          const { buffer, byteOffset, byteLength } = frameCtx.getImageData(0, 0, width, height).data;
          return new Uint8Array(buffer, byteOffset, byteLength);
        },
        dispose() {
          ${disposeMarker ? `writeFileSync(${JSON.stringify(disposeMarker)}, 'disposed');` : ''}
        },
      };
    }
  `);
}

test('build 构造期预渲染辅助画布在帧期仅 drawImage 时仍受严格字体门禁约束', { skip: depsMissing }, t => {
  const markerDir = mkdtempSync(join(tmpdir(), '北冥 dispose '));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const marker = join(markerDir, 'disposed.txt');

  // 1) 未注册字族且不声明 texts → 默认门禁拒绝，调用 dispose 且不产出 MP4
  const unregistered = cachedBuildFixture(t, { text: '晨', family: 'sans-serif', register: 'none', disposeMarker: marker });
  const denied = encode(unregistered, '构造未注册.mp4');
  assert.equal(denied.r.status, 4, denied.r.stderr);
  assert.equal(denied.json.error.code, 'contract.font-missing');
  assert.match(denied.json.error.message, /「晨」U\+6668/);
  assert.equal(existsSync(denied.file), false);
  assert.equal(existsSync(marker), true, '构造期门禁失败时应清理已返回的 work');
  assert.deepEqual(readdirSync(unregistered.dir), ['作品.mjs']);

  // 2) 显式 --no-strict-fonts 允许跳过构造期门禁正常出片
  const skipped = encode(unregistered, '关闭门禁.mp4', ['--no-strict-fonts']);
  assert.equal(skipped.r.status, 0, skipped.r.stderr);
  assert.equal(skipped.json.data.frames, 2);
  assert.equal(existsSync(skipped.file), true);

  // 3) 构造期先注册有效 WOFF2 再预渲染缺失字形 → 拒绝
  const missingGlyph = cachedBuildFixture(t, { text: '晨𠀀', family: 'Direct Test', register: 'before', op: 'strokeText' });
  const deniedGlyph = encode(missingGlyph, '构造缺字.mp4');
  assert.equal(deniedGlyph.r.status, 4, deniedGlyph.r.stderr);
  assert.equal(deniedGlyph.json.error.code, 'contract.font-missing');
  assert.match(deniedGlyph.json.error.message, /「𠀀」U\+20000/);
  assert.equal(existsSync(deniedGlyph.file), false);

  // 4) 构造期先注册有效 WOFF2 再预渲染已覆盖字形 → 默认门禁正常通过并出片
  const covered = cachedBuildFixture(t, { text: '晨渡', family: 'Direct Test', register: 'before' });
  const passed = encode(covered, '构造合法.mp4');
  assert.equal(passed.r.status, 0, passed.r.stderr);
  assert.equal(passed.json.data.frames, 2);
  assert.equal(existsSync(passed.file), true);

  // 5) 时序绕过：先在辅助画布画字、之后才注册 WOFF2 → 必须仍以 contract.font-missing 拒绝
  const afterMarker = join(markerDir, 'disposed-after.txt');
  const drawBeforeRegister = cachedBuildFixture(t, { text: '晨', family: 'Direct Test', register: 'after', disposeMarker: afterMarker });
  const deniedOrder = encode(drawBeforeRegister, '先画后注册.mp4');
  assert.equal(deniedOrder.r.status, 4, deniedOrder.r.stderr);
  assert.equal(deniedOrder.json.error.code, 'contract.font-missing');
  assert.match(deniedOrder.json.error.message, /「晨」U\+6668/);
  assert.equal(existsSync(deniedOrder.file), false);
  assert.equal(existsSync(afterMarker), true, '时序绕过被拒时也应清理已返回的 work');

  // 6) 模块顶层加载期预渲染到辅助画布 → 同样在默认门禁下被拒绝
  const topLevelWork = cachedBuildFixture(t, { text: '晨', family: 'sans-serif', topLevel: true });
  const deniedTop = encode(topLevelWork, '顶层未注册.mp4');
  assert.equal(deniedTop.r.status, 4, deniedTop.r.stderr);
  assert.equal(deniedTop.json.error.code, 'contract.font-missing');
  assert.match(deniedTop.json.error.message, /「晨」U\+6668/);
  assert.equal(existsSync(deniedTop.file), false);
});

function cachedBuildDirectFixture(t, { text = '晨渡', drawBeforeFilm = false } = {}) {
  const drawLines = `
    const aux = document.createElement('canvas');
    aux.width = width;
    aux.height = height;
    const auxCtx = aux.getContext('2d');
    auxCtx.fillStyle = '#153249';
    auxCtx.fillRect(0, 0, width, height);
    auxCtx.fillStyle = '#ffffff';
    auxCtx.font = '16px "Direct Test"';
    auxCtx.fillText(${JSON.stringify(text)}, 6, 24);
  `;
  const createFilmStmt = `
    const film = await createDirectCanvasFilm({
      width, height,
      fonts: [{ family: 'Direct Test', src: new URL(${JSON.stringify(font)}), unicodeRange: 'U+0000-10FFFF' }],
    });
  `;
  return workModule(t, `
    export async function buildDirect({ width, height, fps, createDirectCanvasFilm }) {
      ${drawBeforeFilm ? drawLines : createFilmStmt}
      ${drawBeforeFilm ? createFilmStmt : drawLines}
      return film.work({
        dur: 2 / fps,
        fps,
        draw(ctx) {
          ctx.drawImage(aux, 0, 0);
        },
      });
    }
  `);
}

test('buildDirect 构造期预渲染辅助画布在帧期仅 drawImage 时校验子集字形与注册时序', { skip: depsMissing }, t => {
  // 1) 加载子集 WOFF2 后在辅助画布画缺失字形 → 拒绝且不产出 MP4
  const missing = cachedBuildDirectFixture(t, { text: '晨𠀀' });
  const denied = encode(missing, '直通构造缺字.mp4');
  assert.equal(denied.r.status, 4, denied.r.stderr);
  assert.equal(denied.json.error.code, 'contract.font-missing');
  assert.match(denied.json.error.message, /「𠀀」U\+20000/);
  assert.equal(existsSync(denied.file), false);
  assert.deepEqual(readdirSync(missing.dir), ['作品.mjs']);

  // 2) 加载子集 WOFF2 后在辅助画布画子集覆盖字形 → 正常通过并出片
  const covered = cachedBuildDirectFixture(t, { text: '晨渡' });
  const passed = encode(covered, '直通构造合法.mp4');
  assert.equal(passed.r.status, 0, passed.r.stderr);
  assert.equal(passed.json.data.frames, 2);
  assert.equal(existsSync(passed.file), true);

  // 3) 先在辅助画布画字、之后才调 createDirectCanvasFilm 注册字体 → 拒绝
  const late = cachedBuildDirectFixture(t, { text: '晨', drawBeforeFilm: true });
  const deniedLate = encode(late, '直通先画后注册.mp4');
  assert.equal(deniedLate.r.status, 4, deniedLate.r.stderr);
  assert.equal(deniedLate.json.error.code, 'contract.font-missing');
  assert.match(deniedLate.json.error.message, /「晨」U\+6668/);
  assert.equal(existsSync(deniedLate.file), false);
});
