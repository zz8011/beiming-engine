// 回归（item:2061 / run 52367953438）：文字峰值 QA 回访（replay/seek）必须复用本路已开的页面，
// 不得在渲完 100% 帧后另起冷浏览器——Windows SwiftShader 满载 runner 上该冷启动曾与别路关浏览器并发竞态
// 触发 timeout.page（page.mjs 打开页面超时，exit 124），把整个出正式版步骤判挂。
// 负向断言（修前必红）：openFilmFn 每被多调一次就抛错；workers=1 且 firstFilm 已给时 QA 回访不得再开浏览器。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { renderRange } from '../../engine/render/lib/chunks.mjs';
import { telemetrySize } from '../../engine/render/lib/visual-telemetry.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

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

/** 假影片页：文字 alpha 恒 0.5（永不完全显现）→ 峰值只能到分块结束回访补取样。 */
function makeTextPeakFilm() {
  let fatal = null;
  let rejectFailed;
  const failed = new Promise((_, reject) => { rejectFailed = reject; });
  failed.catch(() => {});
  const row = (f) => ({ f, t: f / 24, texts: [{ id: 'title', text: '片名', box: [2, 2, 12, 12], alpha: 0.5 }], runs: [], dom: [], plates: [], contrast: [] });
  const session = {
    send: async (method, params = {}) => {
      if (method === 'Page.captureScreenshot') return { data: makeTinyPng(params.clip?.width ?? 16, params.clip?.height ?? 16).toString('base64') };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f0' } } };
      if (method === 'CSS.createStyleSheet') return { styleSheetId: 's0' };
      return {};
    },
  };
  return {
    origin: 'http://127.0.0.1:1',
    page: {
      evaluate: async (fn, arg) => {
        const src = String(fn);
        if (arg && typeof arg === 'object' && 'frame' in arg && 'fps' in arg) return row(arg.frame);
        if (arg && typeof arg === 'object' && 't' in arg) return 0;   // render(t) / 收尾上下文检查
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
}

test('QA 文字峰值回访复用本路页面：渲完 100% 帧后不再开新浏览器（修前 openFilmFn 多调一次必红）', async () => {
  const dir = mkTmp('bm-qa-revisit-');
  const prevEnv = { FFMPEG: process.env.FFMPEG, FFPROBE: process.env.FFPROBE, BM_FAKE_GRAY_FRAME_BYTES: process.env.BM_FAKE_GRAY_FRAME_BYTES };
  try {
    const gray = telemetrySize(16, 16, 4);
    process.env.BM_FAKE_GRAY_FRAME_BYTES = String(gray.w * gray.h);
    process.env.FFMPEG = writeNodeTool(dir, 'fake-ffmpeg', FAKE_FFMPEG_CJS);
    process.env.FFPROBE = writeNodeTool(dir, 'fake-ffprobe', FAKE_FFPROBE_CJS);

    const live = new Set();
    const ac = new AbortController();
    const film = makeTextPeakFilm();
    let opens = 0;
    // 负向钩子：QA 回访若仍另起浏览器（旧行为），这里直接抛错，测试必红
    const openFilmFn = async () => { opens++; throw new Error('QA 回访不得新开浏览器：应复用本路已开页面'); };
    const qaSpec = { width: 16, height: 16, frames: 4, fps: 24, plates: { maxStdPx: 2, minCoverage: 0.9 }, evaluation: [] };
    const res = await renderRange({
      dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 4]], workers: 1,
      intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
      workDir: dir, qaSpec, openOptions: {}, firstFilm: film, openFilmFn,
      signal: ac.signal, live, frameTimeoutMs: 60_000, spoolInput: true, serializeOpen: true,
    });

    assert.equal(opens, 0, '回访全程不得调用 openFilmFn（旧实现会冷启新浏览器，此处必红）');
    assert.equal(res.stats.renderedFrames, 4);
    assert.equal(res.qaRecords.texts.frames[0].contrast.length, 1,
      'alpha 恒 0.5 的文字峰值应经回访补取样并记入 contrast');
    assert.equal(res.qaRecords.texts.frames[0].contrast[0].id, 'title');
    assert.equal(live.size, 0, '收尾后 live 子进程集合必须清零');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 });
  }
});
