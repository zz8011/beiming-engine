// 原生序列帧导出（engine/native/sequence.mjs）：页面渲染期间出现未捕获异常不得吞错，
// 打开页面失败时静态服务必须关闭以免挂住进程。使用测试夹具页面与无头浏览器（BEIMING_GPU=software-ok）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browserOk } from '../ci/browser.mjs';
import { EXIT } from '../../engine/native/cli.mjs';
import { checkImage, makeSequence } from '../../engine/native/sequence.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { readPngInfo } from '../../core/foundation/png.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ENTRY = fileURLToPath(new URL('../../engine/native/sequence.mjs', import.meta.url));
const SEQ_URL = new URL('../../engine/native/sequence.mjs', import.meta.url).href;
const PAGE_FIXTURE = 'tests/render/fixtures/page';

const ff = process.env.FFMPEG || 'ffmpeg';
const hasFFmpeg = spawnSync(ff, ['-hide_banner', '-version'], { timeout: 10000 }).status === 0;
const skip = !hasFFmpeg ? '没有 FFmpeg' : !browserOk ? '没有 Playwright 浏览器' : false;

function runChild(args, { env = {}, timeoutMs = 20000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, BEIMING_GPU: 'software-ok', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', killed = false;
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, killed });
    });
  });
}

test('页面渲染期间抛未捕获异步异常时必须失败，不得吞错产出图集', { skip, timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-pageerr-'));
  try {
    const out = join(dir, 'atlas.png');
    const r = await runChild([
      ENTRY, 'page', PAGE_FIXTURE,
      '--from', '0', '--until', '0.25', '--fps', '12',
      '--size', '64x64', '--cell', '32x32',
      '--query', 'fail=pageerror&at=2',
      '--out', out, '--json',
    ]);
    assert.equal(r.killed, false, `进程超时：${r.stderr}`);
    assert.equal(r.code, EXIT.FAIL, `应以失败退出码 1 退出，实际 ${r.code}：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.error.code, 'failure.page-error');
    assert.equal(existsSync(out), false, '失败后不应写出图集文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('打开页面失败时必须关闭静态服务，调用进程应自然退出不挂起', { skip, timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-leak-'));
  try {
    const out = join(dir, 'atlas.png');
    const code = `
import { makeSequence } from ${JSON.stringify(SEQ_URL)};
try {
  await makeSequence({
    kind: 'page',
    src: ${JSON.stringify(PAGE_FIXTURE)},
    from: 0, until: 0.1, fps: 12,
    size: [64, 64], cell: [32, 32],
    query: 'dur=none',
    out: ${JSON.stringify(out)},
  });
  console.log('UNEXPECTED_OK');
} catch (e) {
  console.log('CAUGHT:' + (e.code ?? e.message));
}
`;
    const r = await runChild(['--input-type=module', '-e', code], { timeoutMs: 12000 });
    assert.match(r.stdout, /CAUGHT:contract\.dur/, `应捕获页面契约错误，stdout=${r.stdout} stderr=${r.stderr}`);
    assert.equal(r.killed, false, `静态服务未关闭导致进程挂起（被超时终止）：stdout=${r.stdout} stderr=${r.stderr}`);
    assert.equal(r.code, 0, `捕获异常后进程应自然退出 0，实际 ${r.code}：${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('正常页面序列帧导出：正常产出图集并顺利退出', { skip, timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-ok-'));
  try {
    const out = join(dir, 'atlas.png');
    const r = await runChild([
      ENTRY, 'page', PAGE_FIXTURE,
      '--from', '0', '--until', '0.25', '--fps', '12',
      '--size', '64x64', '--cell', '32x32',
      '--out', out, '--json',
    ]);
    assert.equal(r.killed, false, `进程超时：${r.stderr}`);
    assert.equal(r.code, 0, `正常页面应退出 0，实际 ${r.code}：\nstderr=${r.stderr}`);
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.data.frames, 3);
    assert.equal(existsSync(out), true, '应写出图集文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同进程并发页面序列帧：一个打开失败时不得关闭共享静态服务，最后一个使用者结束才关', { skip: !hasFFmpeg && '没有 FFmpeg', timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-refcount-'));
  try {
    const outOk = join(dir, 'ok.png');
    const outFail = join(dir, 'fail.png');
    // 最小有效 1x1 RGBA PNG（base64），供假截图写出后让 FFmpeg 正常拼图集
    const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const code = `
import { register } from 'node:module';
import { writeFileSync } from 'node:fs';

const mockSrc = \`
import { writeFileSync } from 'node:fs';
const state = (globalThis.__SEQ_MOCK_STATE__ = {
  serverOpen: false,
  closeServerCalls: 0,
  closeCallsWhileActive: 0,
  inFlight: 0,
  okOpened: null,
  okOpenedPromise: null,
  releaseOk: null,
  releaseOkPromise: null,
});
state.okOpenedPromise = new Promise(r => { state.okOpened = r; });
state.releaseOkPromise = new Promise(r => { state.releaseOk = r; });
const PNG = Buffer.from(${JSON.stringify(PNG_1X1_B64)}, 'base64');

export async function openFilm(dir) {
  state.serverOpen = true;
  if (dir === 'film-fail') {
    await state.okOpenedPromise;
    const e = new Error('simulated missing DUR');
    e.code = 'contract.dur';
    throw e;
  }
  state.inFlight += 1;
  state.okOpened();
  let closed = false;
  return {
    page: {
      async evaluate() { return 0.25; },
      async screenshot({ path }) {
        if (!state.serverOpen) throw new Error('SHARED_SERVER_CLOSED_BEFORE_SCREENSHOT');
        writeFileSync(path, PNG);
      },
    },
    failed: new Promise(() => {}),
    check() {},
    async close() {
      if (!closed) {
        closed = true;
        state.inFlight -= 1;
      }
    },
  };
}

export async function renderFrame() {
  await state.releaseOkPromise;
  if (!state.serverOpen) throw new Error('SHARED_SERVER_CLOSED_WHILE_IN_USE');
}

export async function finalFaultCheck() {
  if (!state.serverOpen) throw new Error('SHARED_SERVER_CLOSED_BEFORE_FINAL_CHECK');
}

export async function closeServer() {
  state.closeServerCalls += 1;
  if (state.inFlight > 0) state.closeCallsWhileActive += 1;
  state.serverOpen = false;
}
\`;

const mockUrl = 'data:text/javascript,' + encodeURIComponent(mockSrc);
const hookSrc = \`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('render/page.mjs')) {
    return { shortCircuit: true, url: \${JSON.stringify(mockUrl)} };
  }
  return nextResolve(specifier, context);
}
\`;
register('data:text/javascript,' + encodeURIComponent(hookSrc));

const { makeSequence } = await import(${JSON.stringify(SEQ_URL)});

const okTask = makeSequence({
  kind: 'page',
  src: 'film-ok',
  from: 0, until: 0.25, fps: 12,
  size: [64, 64], cell: [32, 32],
  out: ${JSON.stringify(outOk)},
});

const failTask = makeSequence({
  kind: 'page',
  src: 'film-fail',
  from: 0, until: 0.1, fps: 12,
  size: [64, 64], cell: [32, 32],
  out: ${JSON.stringify(outFail)},
}).catch(e => {
  const st = globalThis.__SEQ_MOCK_STATE__;
  const snapshot = { closeServerCallsAfterFail: st.closeServerCalls, serverOpenAfterFail: st.serverOpen };
  st.releaseOk();
  return { failedWith: e.code ?? e.message, snapshot };
});

const [okRes, failRes] = await Promise.allSettled([okTask, failTask]);
const st = globalThis.__SEQ_MOCK_STATE__;
console.log(JSON.stringify({
  okStatus: okRes.status,
  okReason: okRes.status === 'rejected' ? (okRes.reason?.message ?? String(okRes.reason)) : null,
  okFrames: okRes.status === 'fulfilled' ? okRes.value.frames : null,
  failValue: failRes.status === 'fulfilled' ? failRes.value : null,
  closeServerCalls: st.closeServerCalls,
  closeCallsWhileActive: st.closeCallsWhileActive,
  serverOpenAtEnd: st.serverOpen,
}));
`;
    const r = await runChild(['--input-type=module', '-e', code], { timeoutMs: 15000 });
    assert.equal(r.killed, false, `进程超时：${r.stderr}`);
    assert.equal(r.code, 0, `子进程异常退出 ${r.code}：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.failValue?.failedWith, 'contract.dur', `失败任务应抛出契约错：${r.stdout}`);
    assert.equal(out.failValue?.snapshot?.closeServerCallsAfterFail, 0, `并发中还有其他任务在用静态服务，失败方不应提前关闭：${r.stdout}`);
    assert.equal(out.failValue?.snapshot?.serverOpenAfterFail, true, `失败方清理后共享静态服务应保持开启：${r.stdout}`);
    assert.equal(out.okStatus, 'fulfilled', `在用任务不应被并发失败打断：${r.stdout}`);
    assert.equal(out.okFrames, 3);
    assert.equal(existsSync(outOk), true, '在用任务应正常产出图集');
    assert.equal(out.closeCallsWhileActive, 0, '有活跃使用者时不得调用 closeServer');
    assert.equal(out.closeServerCalls, 1, '最后一个使用者结束后应关闭共享静态服务一次');
    assert.equal(out.serverOpenAtEnd, false, '全部结束后共享静态服务应已关闭');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同进程先后两次页面序列帧：引用计数归零关服后，下一次仍能重新开启并正常关闭', { skip: !hasFFmpeg && '没有 FFmpeg', timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-reuse-'));
  try {
    const out1 = join(dir, 'first.png');
    const out2 = join(dir, 'second.png');
    const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const code = `
import { register } from 'node:module';

const mockSrc = \`
import { writeFileSync } from 'node:fs';
const state = (globalThis.__SEQ_REUSE_STATE__ = { openCalls: 0, closeCalls: 0, serverOpen: false });
const PNG = Buffer.from(${JSON.stringify(PNG_1X1_B64)}, 'base64');
export async function openFilm(dir) {
  state.openCalls += 1;
  state.serverOpen = true;
  if (dir === 'bad') { const e = new Error('bad'); e.code = 'contract.dur'; throw e; }
  return {
    page: {
      async evaluate() { return 0.1; },
      async screenshot({ path }) { writeFileSync(path, PNG); },
    },
    failed: new Promise(() => {}),
    check() {},
    async close() {},
  };
}
export async function renderFrame() {}
export async function finalFaultCheck() {}
export async function closeServer() { state.closeCalls += 1; state.serverOpen = false; }
\`;
const mockUrl = 'data:text/javascript,' + encodeURIComponent(mockSrc);
const hookSrc = \`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('render/page.mjs')) return { shortCircuit: true, url: \${JSON.stringify(mockUrl)} };
  return nextResolve(specifier, context);
}
\`;
register('data:text/javascript,' + encodeURIComponent(hookSrc));

const { makeSequence } = await import(${JSON.stringify(SEQ_URL)});
let firstErr = null;
try {
  await makeSequence({ kind: 'page', src: 'bad', from: 0, until: 0.1, fps: 12, size: [64, 64], cell: [32, 32], out: ${JSON.stringify(out1)} });
} catch (e) { firstErr = e.code; }
const mid = { ...globalThis.__SEQ_REUSE_STATE__ };
const second = await makeSequence({ kind: 'page', src: 'good', from: 0, until: 0.1, fps: 12, size: [64, 64], cell: [32, 32], out: ${JSON.stringify(out2)} });
console.log(JSON.stringify({ firstErr, mid, end: globalThis.__SEQ_REUSE_STATE__, frames: second.frames }));
`;
    const r = await runChild(['--input-type=module', '-e', code], { timeoutMs: 15000 });
    assert.equal(r.killed, false, `进程超时：${r.stderr}`);
    assert.equal(r.code, 0, `子进程异常退出 ${r.code}：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    const res = JSON.parse(r.stdout.trim());
    assert.equal(res.firstErr, 'contract.dur');
    assert.equal(res.mid.closeCalls, 1, '单独失败时作为唯一使用者应关闭静态服务');
    assert.equal(res.mid.serverOpen, false);
    assert.equal(res.frames, 1);
    assert.equal(res.end.closeCalls, 2, '第二次调用结束后应再次关闭静态服务');
    assert.equal(res.end.serverOpen, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('图片目录：PNG 原样拷过去，JPG 转成 PNG，按文件名排序', { skip: !hasFFmpeg && '没有 FFmpeg', timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-dir-'));
  try {
    const src = join(dir, 'src');
    mkdirSync(src);
    // compression_level 0：重新编码过的话字节一定不一样
    for (const [name, extra] of [['a.png', ['-compression_level', '0']], ['b.jpg', []]]) {
      assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=32x16', '-frames:v', '1', ...extra, join(src, name)], { timeout: 10000 }).status, 0);
    }
    const sheet = await makeSequence({ kind: 'frames', src, out: join(dir, 'out'), output: 'frames' });
    assert.equal(sheet.frames, 2);
    assert.deepEqual(sheet.size, [32, 16]);
    assert.ok(readFileSync(join(dir, 'out', '000000.png')).equals(readFileSync(join(src, 'a.png'))));
    assert.equal(readFileSync(join(dir, 'out', '000001.png')).subarray(1, 4).toString(), 'PNG');
    // 名字没补零也按数排；写到一半断掉的图要停下来说，不能悄悄放过去
    const named = join(dir, 'named'), whole = readFileSync(join(src, 'a.png'));
    mkdirSync(named);
    writeFileSync(join(named, 'f_2.png'), whole);
    copyFileSync(join(dir, 'out', '000001.png'), join(named, 'f_10.png'));
    await makeSequence({ kind: 'frames', src: named, out: join(dir, 'named-out'), output: 'frames' });
    assert.ok(readFileSync(join(dir, 'named-out', '000000.png')).equals(whole), 'f_2 要排在 f_10 前面');
    writeFileSync(join(named, 'f_3.png'), whole.subarray(0, whole.length >> 1));
    await assert.rejects(makeSequence({ kind: 'frames', src: named, out: join(dir, 'broken'), output: 'frames' }), /FFmpeg 读不了 f_3\.png/);
    await assert.rejects(makeSequence({ kind: 'frames', src: named, out: join(dir, 'broken.png'), cell: [32, 16] }), /FFmpeg 读不了 f_3\.png/, '拼成一张大图的也一样');
    const jpg = join(dir, 'half.jpg');
    assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x240', '-frames:v', '1', jpg], { timeout: 10000 }).status, 0);
    await checkImage(jpg);
    await checkImage(join(src, 'a.png'));
    writeFileSync(jpg, readFileSync(jpg).subarray(0, 3000));
    await assert.rejects(checkImage(jpg), /FFmpeg 读不了 half\.jpg/);
    await assert.rejects(checkImage(join(named, 'f_3.png')), /FFmpeg 读不了 f_3\.png/);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

function withSrgbChunk(pngBuf) {
  const crcBuf = Buffer.alloc(4);
  const typeAndData = Buffer.from([0x73, 0x52, 0x47, 0x42, 0x00]); // sRGB perceptual=0
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(1, 0);
  crcBuf.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  const chunk = Buffer.concat([lenBuf, typeAndData, crcBuf]);
  // Insert right after IHDR (8B sig + 25B IHDR = 33)
  return Buffer.concat([pngBuf.subarray(0, 33), chunk, pngBuf.subarray(33)]);
}

test('JPEG 路径：APP2 MPF / HDR 增益图尾随载荷可正常解码；截断无 EOI 或损坏扫描数据 fail-closed 报错', { skip: !hasFFmpeg && '没有 FFmpeg', timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-jpg-mpf-'));
  try {
    const primary = join(dir, 'primary.jpg');
    const gain = join(dir, 'gain.jpg');
    assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x64', '-frames:v', '1', primary], { timeout: 10000 }).status, 0);
    assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=32x32', '-frames:v', '1', gain], { timeout: 10000 }).status, 0);
    const pBuf = readFileSync(primary);
    const gBuf = readFileSync(gain);
    const app2 = Buffer.from([0xff, 0xe2, 0x00, 0x10, ...Buffer.from('MPF\x00MM\x00*\x00\x00\x00\x08\x00\x00')]);

    // 正向样本 2 例：带 APP2 MPF + HDR gain map 尾随 JPEG；带 APP2 MPF + 动态照片尾随 MP4 载荷
    const okSrc = join(dir, 'ok-src');
    mkdirSync(okSrc);
    const mpfGainPath = join(okSrc, '01_mpf_gain.jpg');
    const motionPath = join(okSrc, '02_motion_photo.jpg');
    writeFileSync(mpfGainPath, Buffer.concat([pBuf.subarray(0, 2), app2, pBuf.subarray(2), gBuf]));
    writeFileSync(motionPath, Buffer.concat([pBuf.subarray(0, 2), app2, pBuf.subarray(2), Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom')]));
    await checkImage(mpfGainPath);
    await checkImage(motionPath);
    const sheet = await makeSequence({ kind: 'frames', src: okSrc, out: join(dir, 'ok-out'), output: 'frames' });
    assert.equal(sheet.frames, 2);
    assert.deepEqual(sheet.size, [64, 64]);

    // 负向样本 2 例：1) 截断缺 EOI；2) 保留 FF D9 尾但损坏扫描段数据
    const noEoi = join(dir, 'no_eoi.jpg');
    writeFileSync(noEoi, pBuf.subarray(0, pBuf.length - 64));
    await assert.rejects(checkImage(noEoi), /FFmpeg 读不了 no_eoi\.jpg/);

    const badSos = Buffer.from(pBuf);
    const sosIdx = badSos.indexOf(Buffer.from([0xff, 0xda]));
    assert.ok(sosIdx > 0);
    for (let i = sosIdx + 20; i < badSos.length - 2; i++) badSos[i] = 0x55;
    const badSosPath = join(dir, 'bad_sos.jpg');
    writeFileSync(badSosPath, badSos);
    await assert.rejects(checkImage(badSosPath), /FFmpeg 读不了 bad_sos\.jpg/);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('wholePng 快路径收窄：16-bit / 调色板 / 带 sRGB 走 FFmpeg 8-bit RGBA 归一化，IDAT 损坏 fail-closed 不漏过', { skip: !hasFFmpeg && '没有 FFmpeg', timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-seq-wholepng-'));
  try {
    const src = join(dir, 'src');
    mkdirSync(src);
    const p8 = join(dir, 'std8.png');
    const p16 = join(src, '01_depth16.png');
    const ppal = join(src, '02_palette.png');
    const psrgb = join(src, '03_srgb.png');
    assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=16x16', '-frames:v', '1', '-pix_fmt', 'rgba', p8], { timeout: 10000 }).status, 0);
    assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=16x16', '-frames:v', '1', '-pix_fmt', 'rgba64be', p16], { timeout: 10000 }).status, 0);
    assert.equal(spawnSync(ff, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=16x16', '-frames:v', '1', '-pix_fmt', 'pal8', ppal], { timeout: 10000 }).status, 0);
    writeFileSync(psrgb, withSrgbChunk(readFileSync(p8)));

    // 3 类非标准 8-bit RGB(A) PNG 不得直接 copyFile，必须走 FFmpeg 归一化为 8-bit RGBA 且无 PLTE
    const outDir = join(dir, 'norm-out');
    const sheet = await makeSequence({ kind: 'frames', src, out: outDir, output: 'frames' });
    assert.equal(sheet.frames, 3);
    const inputs = [p16, ppal, psrgb];
    for (let i = 0; i < 3; i++) {
      const outBuf = readFileSync(join(outDir, `${String(i).padStart(6, '0')}.png`));
      const info = readPngInfo(outBuf);
      assert.equal(info.bitDepth, 8, `第 ${i} 帧应归一化为 8-bit，实际 ${info.bitDepth}`);
      assert.equal(info.colorType, 6, `第 ${i} 帧应归一化为 RGBA(6)，实际 ${info.colorType}`);
      assert.equal(info.chunks.includes('PLTE'), false, `第 ${i} 帧不应保留 PLTE 块`);
      assert.equal(outBuf.equals(readFileSync(inputs[i])), false, `第 ${i} 帧不得走 copyFile 原样拷贝`);
    }

    // 保持 8B PNG 头和 12B IEND 尾不变，仅破坏 IDAT 字节：checkImage 与 makeSequence 均必报失败
    const badBuf = Buffer.from(readFileSync(p8));
    const idatPos = badBuf.indexOf(Buffer.from('IDAT'));
    assert.ok(idatPos > 8);
    badBuf[idatPos + 10] ^= 0xff;
    const badPng = join(dir, 'bad_idat.png');
    writeFileSync(badPng, badBuf);
    await assert.rejects(checkImage(badPng), /FFmpeg 读不了 bad_idat\.png/);

    const badSrc = join(dir, 'bad-src');
    mkdirSync(badSrc);
    writeFileSync(join(badSrc, 'bad_idat.png'), badBuf);
    await assert.rejects(makeSequence({ kind: 'frames', src: badSrc, out: join(dir, 'bad-out'), output: 'frames' }), /FFmpeg 读不了 bad_idat\.png/);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});
