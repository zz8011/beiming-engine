// 回归（item:2061 / run 52367953438）：文字峰值 QA 回访（replay/seek）必须开在渲染页所属的同一浏览器里
// （全新页保证 sequential 镜头单向状态隔离与取证页 times/reads 只含回访渲染），不得冷启新浏览器进程——
// Windows SwiftShader 满载 runner 上，渲完 100% 帧后冷启动与别路关浏览器并发竞态触发 timeout.page（exit 124）。
// 负向断言（修前必红）：openFilmFn 不带 browser 选项被调（= 冷启浏览器）即抛错；
// sequential 镜头若把回访渲在本路生产页上，单调时间守卫立即抛错（Codex P1 #5078350782 的复现）。
// win32 跳过：假编码器是 node 脚本，同并发模型由 tests/qa/v11-contrast.test.mjs 真浏览器用例覆盖。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
const { join } = path;
import { renderRange } from '../../engine/render/lib/chunks.mjs';
import { openFilm, closeServer } from '../../engine/render/page.mjs';
import { telemetrySize } from '../../engine/render/lib/visual-telemetry.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { FIX, ROOT } from './helpers.mjs';

const mkTmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// 假 FFmpeg（写文件代替编码）：.partial.mp4 写帧数 JSON，.gray.partial 写精确字节数的灰度帧，供 QA 遥测读回。
const SHEBANG = `#!/usr/bin/env node\n`;
const FAKE_FFMPEG_CJS = `const fs = require('node:fs');
const argv = process.argv.slice(2);
const nIdx = argv.indexOf('-frames:v');
const N = nIdx >= 0 ? Number(argv[nIdx + 1]) : 0;
const grayFrame = Number(process.env.BM_FAKE_GRAY_FRAME_BYTES || 0);
for (const a of argv) {
  if (a.endsWith('.partial.mp4')) fs.writeFileSync(a, JSON.stringify({ frames: N }));
  else if (a.endsWith('.gray.partial')) fs.writeFileSync(a, Buffer.alloc(grayFrame * N, 7));
}
process.exit(0);
`;

const FAKE_FFPROBE_CJS = `const fs = require('node:fs');
const file = process.argv[process.argv.length - 1];
const frames = Number(JSON.parse(fs.readFileSync(file, 'utf8')).frames);
process.stdout.write(JSON.stringify({
  streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 31,
    width: 16, height: 16, pix_fmt: 'yuv420p', color_range: 'tv', color_space: 'bt709',
    color_primaries: 'bt709', color_transfer: 'bt709', r_frame_rate: '24/1', avg_frame_rate: '24/1',
    nb_read_packets: String(frames) }],
  format: { duration: String(frames / 24), size: String(fs.statSync(file).size) },
}));
`;

/** POSIX 直下、win32 包 .cmd 的 node 假可执行文件。 */
function writeNodeTool(dir, name, body) {
  const cjs = writeExecutable(dir, `${name}.cjs`, body);
  if (process.platform === 'win32') {
    return writeExecutable(dir, `${name}.cmd`, `@echo off\r\n"${process.execPath}" "${cjs}" %*\r\n`);
  }
  return writeExecutable(dir, name, `${SHEBANG}${body}`);
}

function writeExecutable(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// 与 makeTinyPng 相同的极简 PNG（合法结构，decodePng 可读）
function makeTinyPng(w = 16, h = 16) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + w * 3) * h, 33);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 假影片页实例。stateful：单向状态模拟（拒绝回退时间）——sequential 镜头的回访若被渲在生产页上必抛错。
 * times 记录本页经历过的 render(t)，供断言「取证页只含回访渲染」。
 */
function makeFilmInstance({ browser, stateful, alphas }) {
  let fatal = null;
  let rejectFailed;
  const failed = new Promise((_, reject) => { rejectFailed = reject; });
  failed.catch(() => {});
  const times = [];
  let lastT = -1;
  const row = (f) => ({ f, t: f / 24, texts: [{ id: 'title', text: '片名', box: [2, 2, 12, 12], alpha: alphas[f] }], runs: [], dom: [], plates: [], contrast: [] });
  const session = {
    send: async (method, params = {}) => {
      if (method === 'Page.captureScreenshot') return { data: makeTinyPng(params.clip?.width ?? 16, params.clip?.height ?? 16).toString('base64') };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f0' } } };
      if (method === 'CSS.createStyleSheet') return { styleSheetId: 's0' };
      return {};
    },
  };
  const film = {
    origin: 'http://127.0.0.1:1',
    browser,
    times,
    page: {
      evaluate: async (fn, arg) => {
        const src = String(fn);
        if (arg && typeof arg === 'object' && 't' in arg) {
          const t = arg.t;
          // 单调时间守卫：单向状态模拟拒绝回退（Codex P1 #5078350782 复现）
          if (stateful && t < lastT - 1e-9) throw new Error(`backwards time: ${t} < ${lastT}`);
          lastT = Math.max(lastT, t);
          times.push(t);
          return 0;
        }
        if (arg && typeof arg === 'object' && 'frame' in arg && 'fps' in arg) return row(arg.frame);
        if (src.includes('backgroundCSS')) return { scrollX: 0, scrollY: 0, text: 'css', layer: 'css' };
        if (src.includes('document.fonts')) return { faces: [], set: [], errors: [] };
        if (src.includes('platesErr')) return { three: false, platesErr: null };
        return 0;
      },
      viewportSize: () => ({ width: 16, height: 16 }),
      context: () => ({ newCDPSession: async () => session }),
    },
    contract: { dur: 1, pageFps: 24, texts: true },
    info: { renderer: 'SwiftShader', angle: 'swiftshader', software: true },
    requests: new Map(),
    external: [],
    warnings: [],
    check() { if (fatal) throw fatal; },
    failed,
    capture: async () => makeTinyPng(16, 16),
    close: async () => {},
    fail(err) { if (!fatal) { fatal = err; rejectFailed(err); } },
  };
  return film;
}

const runOpts = {
  dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 4]], workers: 1,
  intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
  signal: new AbortController().signal, live: new Set(), frameTimeoutMs: 60_000, spoolInput: true, serializeOpen: true,
};

for (const [evaluation, broken] of [['absolute'], ['sequential'], ['absolute', '作品的 notext 页打不开']]) {
  test(`QA 文字峰值回访开在渲染页同浏览器内（${evaluation}${broken ? '，带 ?notext=1 的那一页打不开也照常出完' : ''}，冷启浏览器/回访上生产页必红）`, { skip: process.platform === 'win32' ? '假编码器是 node 脚本，win32 由 v11-contrast 真浏览器用例覆盖同并发模型' : false }, async () => {
    const dir = mkTmp('bm-qa-revisit-');
    const prevEnv = { FFMPEG: process.env.FFMPEG, FFPROBE: process.env.FFPROBE, BM_FAKE_GRAY_FRAME_BYTES: process.env.BM_FAKE_GRAY_FRAME_BYTES };
    try {
      const gray = telemetrySize(16, 16, 4);
      process.env.BM_FAKE_GRAY_FRAME_BYTES = String(gray.w * gray.h);
      process.env.FFMPEG = writeNodeTool(dir, 'fake-ffmpeg', FAKE_FFMPEG_CJS);
      process.env.FFPROBE = writeNodeTool(dir, 'fake-ffprobe', FAKE_FFPROBE_CJS);

      // alpha：第 3 帧最高（0.9）但亚 1 → 峰值定在第 3 帧、未经即时取样 → 分块结束回访补取样
      const alphas = [0.5, 0.5, 0.5, 0.9];
      const sharedBrowser = { id: 'shared-browser' };
      const production = makeFilmInstance({ browser: sharedBrowser, stateful: true, alphas });
      const siblings = [];
      let coldOpens = 0;
      // 负向钩子：不带 browser 选项（= 冷启浏览器进程）必抛；带 browser 给全新隔离页
      const openFilmFn = async (_dir, opts = {}) => {
        if (!opts.browser) {
          coldOpens++;
          throw new Error('QA 回访冷启了新浏览器进程：应开在渲染页所属的同一浏览器内');
        }
        assert.equal(opts.browser, sharedBrowser, '回访必须复用本路已开的浏览器');
        siblings.push(opts.query ?? '');
        if (broken && opts.query) throw new Error(broken);
        return makeFilmInstance({ browser: sharedBrowser, stateful: true, alphas });
      };
      const qaSpec = { width: 16, height: 16, frames: 4, fps: 24, plates: { maxStdPx: 2, minCoverage: 0.9 }, evaluation: [] };
      const shots = [{ id: 's1', in: 0, out: 4, raw: { evaluation } }];
      const res = await renderRange({
        ...runOpts,
        workDir: dir, qaSpec, shots, openOptions: {}, firstFilm: production, openFilmFn,
      });

      assert.equal(coldOpens, 0, '回访全程不得冷启浏览器（旧实现退出码必红）');
      // 假页面的字量不出来，所以带 ?notext=1 的那一套也开了：各只开一页
      assert.deepEqual(siblings, ['', 'notext=1'], '回访页应开在同一浏览器内（全新隔离页），每套一页');
      assert.equal(res.stats.renderedFrames, 4);
      const contrast = res.qaRecords.texts.frames[3].contrast;
      assert.equal(contrast.length, 1, '第 3 帧峰值应经回访补取样并记入 contrast');
      assert.equal(contrast[0].id, 'title');
      // 单调时间守卫：生产页只经历 0–3 前向渲染，sequential 回访若被渲在生产页上早已抛错
      assert.deepEqual(production.times, [0, 1 / 24, 2 / 24, 3 / 24], '生产页只经历前向渲染');
      assert.equal(contrast[0].separable, false);
      assert.equal(contrast[0].notextError, broken);
      assert.equal(runOpts.live.size, 0, '收尾后 live 子进程集合必须清零');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 });
    }
  });
}

test('QA 回访隔离性：取证页 times 只含回访渲染（sequential 全历史 / absolute 只目标帧）', { skip: process.platform === 'win32' ? '假编码器是 node 脚本，win32 由 v11-contrast 真浏览器用例覆盖' : false }, async () => {
  const dir = mkTmp('bm-qa-revisit-iso-');
  const prevEnv = { FFMPEG: process.env.FFMPEG, FFPROBE: process.env.FFPROBE, BM_FAKE_GRAY_FRAME_BYTES: process.env.BM_FAKE_GRAY_FRAME_BYTES };
  try {
    const gray = telemetrySize(16, 16, 4);
    process.env.BM_FAKE_GRAY_FRAME_BYTES = String(gray.w * gray.h);
    process.env.FFMPEG = writeNodeTool(dir, 'fake-ffmpeg', FAKE_FFMPEG_CJS);
    process.env.FFPROBE = writeNodeTool(dir, 'fake-ffprobe', FAKE_FFPROBE_CJS);

    const alphas = [0.5, 0.5, 0.5, 0.9];
    const cases = [
      { evaluation: 'absolute', expectedTimes: [3 / 24] },
      { evaluation: 'sequential', expectedTimes: [0, 1 / 24, 2 / 24, 3 / 24] },
    ];
    for (const [i, { evaluation, expectedTimes }] of cases.entries()) {
      const sharedBrowser = { id: `shared-${evaluation}` };
      const production = makeFilmInstance({ browser: sharedBrowser, stateful: true, alphas });
      const siblings = [];
      const openFilmFn = async (_dir2, opts = {}) => {
        assert.ok(opts.browser, '回访不得冷启浏览器');
        const sibling = makeFilmInstance({ browser: sharedBrowser, stateful: true, alphas });
        siblings.push({ query: opts.query ?? '', sibling });
        return sibling;
      };
      const qaSpec = { width: 16, height: 16, frames: 4, fps: 24, plates: { maxStdPx: 2, minCoverage: 0.9 }, evaluation: [] };
      const shots = [{ id: 's1', in: 0, out: 4, raw: { evaluation } }];
      const workDir = path.join(dir, `case-${i}`);
      fs.mkdirSync(workDir);
      await renderRange({
        ...runOpts,
        workDir, qaSpec, shots, openOptions: {}, firstFilm: production, openFilmFn,
      });
      assert.deepEqual(siblings.map(s => s.query), ['', 'notext=1']);
      // 取证页只含回访渲染：absolute 直取目标帧，sequential 从分块开头重放——都不能混入生产页历史
      for (const { query, sibling } of siblings) assert.deepEqual(sibling.times, expectedTimes, `${evaluation} 回访页${query}的渲染时间线必须隔离`);
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 });
  }
});

// ── L1 盲审 P1（item:3826）：shared 模式（browser 选项）打开页面失败/取消时不得泄漏 ──
// 场景 A：newPage 成功但后续探针注入抛错 → 回滚必须关到这一页的 context，且绝不关共享浏览器。
// 场景 B：newPage 挂起期间 close/abort 先到，newPage 迟到 resolve → 迟到页 context 必被补关，共享浏览器 0 次关闭。
// 两个场景在旧实现（openedPage 迟赋值 + closing ??= 永久缓存空操作）下均红：泄漏 + 缓存空操作。

const FILM_DIR = join(ROOT, FIX, 'page');

function makeFakeSharedBrowser({ newPageImpl }) {
  const calls = { newPage: 0, browserClose: 0, ctxClose: 0 };
  const browser = {
    version: () => 'fake',
    close: async () => { calls.browserClose++; },
    newPage: async (opts) => {
      calls.newPage++;
      const ctx = { close: async () => { calls.ctxClose++; } };
      return newPageImpl(ctx);
    },
  };
  return { browser, calls };
}

const okPage = (ctx) => ({
  context: () => ctx,
  addInitScript: async () => {},
  route: async () => {},
  on: () => {},
});

test('shared 模式场景 A：探针注入抛错回滚必关本页 context、绝不关共享浏览器（修前必红）', async () => {
  const { browser, calls } = makeFakeSharedBrowser({
    newPageImpl: (ctx) => ({ ...okPage(ctx), addInitScript: async () => { throw new Error('探针注入失败'); } }),
  });
  await assert.rejects(
    () => openFilm(FILM_DIR, { browser, w: 16, h: 16, readyTimeoutMs: 5000 }),
    /探针注入失败|初始化页面/,
  );
  await closeServer();
  assert.equal(calls.ctxClose, 1, `回滚必须关闭已创建的页上下文（实得 ${calls.ctxClose}）`);
  assert.equal(calls.browserClose, 0, 'shared 模式绝不允许关闭共享浏览器');
});

test('shared 模式场景 B：提前 close/abort 后 newPage 迟到 resolve，迟到页必被补关（修前必红）', async () => {
  let resolveNewPage;
  const { browser, calls } = makeFakeSharedBrowser({
    newPageImpl: (ctx) => new Promise((resolve) => { resolveNewPage = () => resolve(okPage(ctx)); }),
  });
  const ac = new AbortController();
  const opening = openFilm(FILM_DIR, { browser, w: 16, h: 16, readyTimeoutMs: 60000, signal: ac.signal });
  const failure = opening.catch(e => e);
  // newPage 挂起期间取消：守卫立即以 signal.reason 拒绝，回滚 close() 先行触发
  // watchdog: 场景 B 需让 openFilm 先进入 newPage 挂起态再取消，无确定性信号可替代
  await new Promise(r => setTimeout(r, 50));
  ac.abort(new Error('提前取消'));
  const err = await failure;
  assert.ok(err, '打开应以取消告终');
  // 迟到 resolve：页对象现在才拿到，必须立即补关其 context，不能永久留在共享浏览器里
  resolveNewPage();
  // watchdog: 场景 B 等待迟到 resolve 后的补关 context 微任务链落地，无确定性信号可替代
  await new Promise(r => setTimeout(r, 100));
  await closeServer();
  assert.equal(calls.ctxClose, 1, `迟到 resolve 的页上下文必须补关（实得 ${calls.ctxClose}）`);
  assert.equal(calls.browserClose, 0, 'shared 模式绝不允许关闭共享浏览器');
});
