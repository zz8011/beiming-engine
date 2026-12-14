#!/usr/bin/env node
// Deterministic 10.000s pure-code film renderer driven directly by each style card's evaluate.mjs + comp.mjs.
// Uses ephemeral localhost HTTP + RFC 6455 binary WebSocket -> direct lossless RGBA pipe into ffmpeg.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { isMain } from '../../core/foundation/cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const CATALOG_PATH = path.join(REPO_ROOT, 'routes', 'directing', 'craft', 'styles', 'catalog.json');
// 风格卡已从仓内 beiming/cards/*/craft-style-* 剥离（PR #16），渲染器改由外部目录提供：
// --cards-dir <path> 优先，其次环境变量 BEIMING_STYLE_CARDS_DIR，最后才回落仓内默认目录。
const DEFAULT_CARDS_ROOT = path.join(REPO_ROOT, 'beiming', 'cards');
const CARDS_DIR_ENV = 'BEIMING_STYLE_CARDS_DIR';
const CARD_DIR_PREFIX = 'craft-style-';
const AUDIO_SCRIPT = path.join(HERE, 'synth-style-audio.py');
const CONTACT_SHEET_TIMES = [0.8, 2.2, 4.0, 5.8, 7.6, 9.2];
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME_TYPES = {
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="icon" href="data:,">
<style>
@font-face {
  font-family: 'NotoSansSC';
  src: url('/fonts/NotoSansSC-var.woff2') format('woff2');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'MaShanZheng';
  src: url('/fonts/MaShanZheng-400.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Barlow';
  src: url('/fonts/Barlow-300.woff2') format('woff2');
  font-weight: 300;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Barlow';
  src: url('/fonts/Barlow-400.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Barlow';
  src: url('/fonts/Barlow-500.woff2') format('woff2');
  font-weight: 500;
  font-style: normal;
  font-display: block;
}
html, body { margin: 0; padding: 0; background: #000; overflow: hidden; }
canvas { display: block; }
</style>
</head>
<body>
<canvas id="stage" width="1280" height="720"></canvas>
<script type="module">
function makeBeimingCtx(seed, shotId, fps, duration) {
  function stream(name) {
    let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
    for (let i = 0; i < name.length; i++) {
      const k = name.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    let a = (h1 ^ h2 ^ h3 ^ h4) >>> 0;
    let b = (h2 ^ h1) >>> 0;
    let c = (h3 ^ h1) >>> 0;
    let d = (h4 ^ h1) >>> 0;
    const u32 = () => {
      const t = (((a + b) | 0) + d) | 0;
      d = (d + 1) | 0;
      a = b ^ (b >>> 9);
      b = (c + (c << 3)) | 0;
      c = (((c << 21) | (c >>> 11)) + t) | 0;
      return t >>> 0;
    };
    return Object.freeze({ name, u32, next: () => u32() / 4294967296 });
  }
  return {
    fps,
    duration,
    rng(arg) {
      const clean = String(arg ?? 'style/main').trim() || 'style/main';
      const named = clean.includes('/') ? clean : 'style/' + clean;
      return stream(seed + '/' + shotId + '/' + named);
    },
  };
}

globalThis.__loadFonts = async () => {
  await Promise.all([
    document.fonts.load('700 40px "NotoSansSC"', '北冥风格画廊演示'),
    document.fonts.load('400 40px "MaShanZheng"', '北冥引擎'),
    document.fonts.load('300 24px "Barlow"', '0123456789ABCDEF'),
    document.fonts.load('400 24px "Barlow"', '0123456789ABCDEF'),
    document.fonts.load('500 24px "Barlow"', '0123456789ABCDEF'),
  ]);
  await document.fonts.ready;
  return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family);
};

globalThis.__renderStyleSession = async (cfg) => {
  const { sessionId, slug, evalUrl, compUrl, defaults, width, height, fps, totalFrames, duration } = cfg;
  const canvas = document.getElementById('stage');
  canvas.width = width;
  canvas.height = height;
  const ctx2d = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  const evalMod = await import(evalUrl);
  const compMod = await import(compUrl);
  const ctx = makeBeimingCtx(202633, slug, fps, duration);
  const dt = 1 / fps;
  const handle = compMod.create(ctx, defaults);
  const runPost = typeof handle.object?.process === 'function' && handle.object?.applyPostToCanvas !== false;

  const wsUrl = 'ws://' + location.host + '/ws/' + encodeURIComponent(sessionId);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  let wsErr = null;
  const donePromise = new Promise((resolve, reject) => {
    ws.addEventListener('message', (ev) => {
      if (ev.data === 'OK') resolve();
      else reject(new Error('Unexpected server reply: ' + ev.data));
    });
    ws.addEventListener('error', () => {
      wsErr = new Error('WebSocket error while streaming frames');
      reject(wsErr);
    });
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')), { once: true });
  });

  let renderMs = 0, readMs = 0, postMs = 0, uploadMs = 0;
  const HIGH_WATER = 16 * 1024 * 1024;

  for (let f = 0; f < totalFrames; f++) {
    if (wsErr) throw wsErr;
    const t0 = performance.now();
    const ev = typeof evalMod.evaluate === 'function' ? evalMod.evaluate(ctx, defaults, f, dt) : {};
    const state = ev?.styleState ?? ev ?? {};
    handle.apply(f, dt);
    ctx2d.save();
    ctx2d.setTransform(1, 0, 0, 1, 0, 0);
    ctx2d.fillStyle = '#000000';
    ctx2d.fillRect(0, 0, width, height);
    handle.object.renderCanvas(ctx2d, [width, height], state);
    ctx2d.restore();
    const t1 = performance.now();

    const img = ctx2d.getImageData(0, 0, width, height);
    const t2 = performance.now();
    const bytes = runPost ? handle.object.process(img.data, [width, height]) : img.data;
    const t3 = performance.now();

    ws.send(bytes);
    while (ws.bufferedAmount > HIGH_WATER) {
      await new Promise((r) => setTimeout(r, 1));
    }
    const t4 = performance.now();
    renderMs += t1 - t0;
    readMs += t2 - t1;
    postMs += t3 - t2;
    uploadMs += t4 - t3;
  }

  const tFlush = performance.now();
  await donePromise;
  uploadMs += performance.now() - tFlush;
  ws.close();
  handle.dispose?.();
  return {
    frames: totalFrames,
    runPost,
    profileMs: {
      render: Math.round(renderMs),
      readback: Math.round(readMs),
      post: Math.round(postMs),
      upload: Math.round(uploadMs),
    },
  };
};
</script>
</body>
</html>`;

function resolveChromiumExecutable() {
  if (process.env.BEIMING_CHROME && fs.existsSync(process.env.BEIMING_CHROME)) {
    return process.env.BEIMING_CHROME;
  }
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && fs.existsSync(pwPath)) return pwPath;
  } catch { /* 取不到 playwright 自带 Chromium 时继续回落到缓存目录 */ }
  const cacheRoot = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      const candidates = [
        path.join(cacheRoot, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(cacheRoot, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      for (const c of candidates) if (fs.existsSync(c)) return c;
    }
  }
  const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(sysChrome)) return sysChrome;
  return undefined;
}

function loadCatalog() {
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const bySlug = new Map();
  for (const s of raw.styles) {
    const slug = s.id.replace(/^bm\//, '');
    bySlug.set(slug, { ...s, slug });
  }
  return bySlug;
}

function resolveCardsRoot({ cardsDir, env = process.env } = {}) {
  const raw = (cardsDir ?? '').toString().trim() || (env?.[CARDS_DIR_ENV] ?? '').toString().trim();
  return raw ? path.resolve(raw) : DEFAULT_CARDS_ROOT;
}

/**
 * 发现风格卡。支持两种布局：
 *   1) <cardsRoot>/<kind>/craft-style-<slug>/card.json （仓内默认目录的历史布局）
 *   2) <cardsRoot>/<slug>/card.json                    （外置目录的单层布局，slug 可带或不带 craft-style- 前缀）
 *
 * Fail-Closed：只有 cardsRoot 不存在（ENOENT）才返回空 Map，由调用方给出可操作的错误提示。
 * 目录是普通文件（ENOTDIR）、无权限（EACCES）等其它错误，以及任何损坏的 card.json，
 * 一律带路径与原错误显式抛出——否则 --batch all 会静默漏卡、--style 会误报「未找到」。
 * 所有 readdirSync 条目按字典序排序，保证扫描与解析顺序 100% 确定性。
 */
function discoverStyleCards(cardsRoot = resolveCardsRoot()) {
  const map = new Map();
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(cardsRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return map;
    throw new Error(
      `读取风格卡目录失败：${cardsRoot}（${err?.code ?? 'UNKNOWN'}：${err?.message ?? err}）`,
      { cause: err },
    );
  }
  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  rootEntries.sort(byName);

  const add = (kind, dirName, dirPath) => {
    const cardJsonPath = path.join(dirPath, 'card.json');
    let raw;
    try {
      raw = fs.readFileSync(cardJsonPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw new Error(
        `读取风格卡 card.json 失败：${cardJsonPath}（${err?.code ?? 'UNKNOWN'}：${err?.message ?? err}）`,
        { cause: err },
      );
    }
    let card;
    try {
      card = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `解析风格卡 card.json 失败：${cardJsonPath}（${err?.message ?? err}）`,
        { cause: err },
      );
    }
    const slug = dirName.startsWith(CARD_DIR_PREFIX) ? dirName.slice(CARD_DIR_PREFIX.length) : dirName;
    if (!slug) return;
    // kind 为空串表示单层布局；dirRel 必须是干净相对 cardsRoot 的目录名，绝不能带外置目录名。
    map.set(slug, { slug, kind, dirRel: kind ? `${kind}/${dirName}` : dirName, dir: dirPath, card });
  };

  for (const kindEntry of rootEntries) {
    if (!kindEntry.isDirectory() || kindEntry.name.startsWith('_') || kindEntry.name.startsWith('.')) continue;
    const kindDir = path.join(cardsRoot, kindEntry.name);
    if (fs.existsSync(path.join(kindDir, 'card.json'))) {
      // 单层布局：kind 置空，不得把外置目录名（path.basename(cardsRoot)）当成 kind。
      add('', kindEntry.name, kindDir);
      continue;
    }
    let cardEntries;
    try {
      cardEntries = fs.readdirSync(kindDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw new Error(
        `读取风格卡目录失败：${kindDir}（${err?.code ?? 'UNKNOWN'}：${err?.message ?? err}）`,
        { cause: err },
      );
    }
    cardEntries.sort(byName);
    for (const cardEntry of cardEntries) {
      if (!cardEntry.isDirectory() || !cardEntry.name.startsWith(CARD_DIR_PREFIX)) continue;
      add(kindEntry.name, cardEntry.name, path.join(kindDir, cardEntry.name));
    }
  }
  return map;
}

/**
 * 解析 --style / --batch 并做可执行性校验；找不到任何风格卡时给出可操作的错误提示。
 * 返回 { cardsRoot, cards, slugs }，main() 与单测共用。
 */
function resolveStyleSelection({ style, batch, cardsDir, env = process.env } = {}) {
  const catalog = loadCatalog();
  const cardsRoot = resolveCardsRoot({ cardsDir, env });
  const external = cardsRoot !== DEFAULT_CARDS_ROOT;
  if (external && !fs.existsSync(cardsRoot)) {
    throw new Error(
      `风格卡目录不存在：${cardsRoot}\n`
      + `请用 --cards-dir <外部风格卡目录> 或环境变量 ${CARDS_DIR_ENV} 指向真实存在的目录。`,
    );
  }
  const cards = discoverStyleCards(cardsRoot);

  let slugs;
  if (batch) {
    if (batch.trim().toLowerCase() === 'all') {
      slugs = [...catalog.keys()].filter((s) => cards.get(s)?.card?.livesIn?.includes('comp'));
    } else {
      slugs = batch.split(',').map((s) => s.trim().replace(/^bm\//, '')).filter(Boolean);
    }
  } else {
    slugs = [(style ?? '').trim().replace(/^bm\//, '')].filter(Boolean);
  }

  if (cards.size === 0) {
    throw new Error(
      `在 ${cardsRoot} 下没有发现任何风格卡（${external ? '外置目录' : '仓内默认目录 beiming/cards'}，`
      + '既没有 <kind>/craft-style-<slug>/card.json，也没有 <slug>/card.json）。\n'
      + '仓内风格卡已在 PR #16 剥离，请用 --cards-dir <外部风格卡目录> '
      + `或环境变量 ${CARDS_DIR_ENV} 指定存放风格卡的目录。`,
    );
  }
  if (!slugs.length) throw new Error('No executable style cards matched the selection');

  for (const s of slugs) {
    if (!cards.has(s)) {
      throw new Error(
        `Style card directory not found for slug: ${s}\n`
        + `已在 ${cardsRoot} 发现 ${cards.size} 张风格卡：${[...cards.keys()].sort().join(', ')}\n`
        + '如需换目录请传 --cards-dir <外部风格卡目录>。',
      );
    }
  }
  return { cardsRoot, cards, slugs };
}

function runProcess(cmd, args, { cwd = REPO_ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited ${code}:\n${stderr.slice(-1200)}`));
    });
  });
}

/** Fast aligned 32-bit in-place RFC 6455 XOR unmasker. */
function unmaskInPlace(buf, start, len, maskKey, maskOffset) {
  let i = 0;
  let mo = maskOffset & 3;
  // Leading unaligned bytes until buffer offset is 4-byte aligned
  while (i < len && (((buf.byteOffset + start + i) & 3) !== 0)) {
    buf[start + i] ^= maskKey[mo];
    mo = (mo + 1) & 3;
    i++;
  }
  const rem = len - i;
  const words = rem >> 2;
  if (words > 0) {
    // Little-endian 32-bit rotated mask matching current maskOffset
    const m0 = maskKey[mo];
    const m1 = maskKey[(mo + 1) & 3];
    const m2 = maskKey[(mo + 2) & 3];
    const m3 = maskKey[(mo + 3) & 3];
    const mask32 = (m0 | (m1 << 8) | (m2 << 16) | (m3 << 24)) >>> 0;
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset + start + i, words);
    for (let w = 0; w < words; w++) u32[w] ^= mask32;
    i += words * 4;
  }
  while (i < len) {
    buf[start + i] ^= maskKey[mo];
    mo = (mo + 1) & 3;
    i++;
  }
  return mo;
}

/** Attach RFC 6455 binary WebSocket frame decoder streaming directly into ffmpeg stdin. */
function attachWsFramePipe(sock, session) {
  sock.setNoDelay(true);
  let state = 0; // 0 = header, 1 = payload
  const hdrBuf = Buffer.allocUnsafe(14);
  let hdrLen = 0;
  let hdrNeed = 2;
  let opcode = 0;
  let masked = false;
  let payloadRem = 0;
  let maskOffset = 0;
  const maskKey = new Uint8Array(4);
  let ackSent = false;

  const sendOk = () => {
    if (ackSent || sock.destroyed) return;
    ackSent = true;
    // Unmasked single text frame: FIN=1, opcode=1 ('OK')
    sock.write(Buffer.from([0x81, 0x02, 0x4f, 0x4b]));
  };

  sock.on('data', (chunk) => {
    let pos = 0;
    const n = chunk.length;
    while (pos < n) {
      if (state === 0) {
        const copy = Math.min(hdrNeed - hdrLen, n - pos);
        chunk.copy(hdrBuf, hdrLen, pos, pos + copy);
        hdrLen += copy;
        pos += copy;
        if (hdrLen < hdrNeed) break;

        if (hdrNeed === 2) {
          opcode = hdrBuf[0] & 0x0f;
          masked = (hdrBuf[1] & 0x80) !== 0;
          const len7 = hdrBuf[1] & 0x7f;
          const ext = len7 === 126 ? 2 : len7 === 127 ? 8 : 0;
          hdrNeed = 2 + ext + (masked ? 4 : 0);
          if (hdrLen < hdrNeed) continue;
        }

        const len7 = hdrBuf[1] & 0x7f;
        let off = 2;
        if (len7 === 126) {
          payloadRem = hdrBuf.readUInt16BE(2);
          off = 4;
        } else if (len7 === 127) {
          payloadRem = Number(hdrBuf.readBigUInt64BE(2));
          off = 10;
        } else {
          payloadRem = len7;
        }
        if (masked) {
          maskKey[0] = hdrBuf[off];
          maskKey[1] = hdrBuf[off + 1];
          maskKey[2] = hdrBuf[off + 2];
          maskKey[3] = hdrBuf[off + 3];
        }
        maskOffset = 0;
        hdrLen = 0;
        hdrNeed = 2;
        if (payloadRem === 0) {
          if (opcode === 0x8) sock.end();
          continue;
        }
        state = 1;
      } else {
        const take = Math.min(payloadRem, n - pos);
        if (opcode === 0x2 || opcode === 0x0) {
          if (masked) maskOffset = unmaskInPlace(chunk, pos, take, maskKey, maskOffset);
          const slice = chunk.subarray(pos, pos + take);
          session.receivedBytes += take;
          if (!session.ffmpeg.stdin.writableEnded) {
            if (!session.ffmpeg.stdin.write(slice)) {
              sock.pause();
              session.ffmpeg.stdin.once('drain', () => sock.resume());
            }
          }
          if (session.receivedBytes >= session.totalExpectedBytes) sendOk();
        } else if (opcode === 0x8) {
          sock.end();
        }
        pos += take;
        payloadRem -= take;
        if (payloadRem === 0) state = 0;
      }
    }
  });
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * 只读解析一个磁盘文件并做边界校验：
 *   1) 词法校验（path.resolve 之后仍在 baseAbs 内）——拦路径穿越；
 *   2) fs.realpathSync 校验（真实路径仍在 baseReal 内）——拦符号链接逃逸；
 *   3) 必须存在且是普通文件。
 * 返回 { status: 'ok', real } / { status: 'missing' } / { status: 'forbidden' }，由调用方决定回 403 还是 404。
 */
function resolveSafeFile(abs, baseAbs, baseReal) {
  if (!isInside(baseAbs, abs)) return { status: 'forbidden' };
  const real = realpathOrNull(abs);
  if (!real) return { status: 'missing' };
  if (baseReal && !isInside(baseReal, real)) return { status: 'forbidden' };
  let st;
  try {
    st = fs.statSync(real);
  } catch {
    return { status: 'missing' };
  }
  if (!st.isFile()) return { status: 'missing' };
  return { status: 'ok', real };
}

function sendStaticFile(res, real) {
  const ext = path.extname(real).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  const stream = fs.createReadStream(real);
  stream.on('error', () => { res.destroy(); });
  stream.pipe(res);
}

/**
 * 静态 + WebSocket 服务器。
 * cardsRoot 指向外置风格卡目录时额外挂一条只读 `/cards/<相对路径>` 路由，并让 `/beiming/cards/...`
 * 先在 cardsRoot 下找、再回落到仓内 REPO_ROOT/beiming/cards/...。
 * 两条路由都过 realpath 边界校验：路径穿越或符号链接逃逸出 cardsRoot / REPO_ROOT/beiming 一律 403/404。
 */
function startStaticAndWsServer(sessions, { cardsRoot = DEFAULT_CARDS_ROOT } = {}) {
  const cardsAbs = path.resolve(cardsRoot);
  const realCards = realpathOrNull(cardsAbs);
  const beimingAbs = path.join(REPO_ROOT, 'beiming');
  const realBeiming = realpathOrNull(beimingAbs);
  const fontsAbs = path.join(REPO_ROOT, 'fonts');
  const realFonts = realpathOrNull(fontsAbs);

  const reply = (res, status) => {
    res.writeHead(status);
    res.end(status === 403 ? 'forbidden' : 'not found');
  };

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && urlPath === '/harness.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HARNESS_HTML);
      return;
    }
    if (req.method !== 'GET') {
      reply(res, 404);
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      reply(res, 403);
      return;
    }

    // 专用路由：外置风格卡目录（含 <kind>/craft-style-<slug>/、单层 <slug>/ 与 _style-lib/ 相对导入）
    if (decoded.startsWith('/cards/')) {
      const rel = decoded.slice('/cards/'.length);
      const hit = resolveSafeFile(path.resolve(cardsAbs, rel), cardsAbs, realCards);
      if (hit.status === 'ok') sendStaticFile(res, hit.real);
      else reply(res, hit.status === 'forbidden' ? 403 : 404);
      return;
    }

    if (decoded.startsWith('/beiming/cards/')) {
      const rel = decoded.slice('/beiming/cards/'.length);
      // 优先外置 cardsRoot，其次回落仓内 beiming/cards
      const ext = resolveSafeFile(path.resolve(cardsAbs, rel), cardsAbs, realCards);
      if (ext.status === 'ok') { sendStaticFile(res, ext.real); return; }
      if (ext.status === 'forbidden') { reply(res, 403); return; }
      const inner = resolveSafeFile(path.resolve(beimingAbs, 'cards', rel), beimingAbs, realBeiming);
      if (inner.status === 'ok') { sendStaticFile(res, inner.real); return; }
      reply(res, inner.status === 'forbidden' ? 403 : 404);
      return;
    }

    if (decoded.startsWith('/beiming/') || decoded.startsWith('/fonts/')) {
      const isBeiming = decoded.startsWith('/beiming/');
      const baseAbs = isBeiming ? beimingAbs : fontsAbs;
      const baseReal = isBeiming ? realBeiming : realFonts;
      const hit = resolveSafeFile(path.resolve(REPO_ROOT, decoded.slice(1)), baseAbs, baseReal);
      if (hit.status === 'ok') sendStaticFile(res, hit.real);
      else reply(res, hit.status === 'forbidden' ? 403 : 404);
      return;
    }

    reply(res, 404);
  });

  server.on('connection', (sock) => sock.setNoDelay(true));

  server.on('upgrade', (req, sock) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (!urlPath.startsWith('/ws/')) {
      sock.destroy();
      return;
    }
    const sessionId = decodeURIComponent(urlPath.slice('/ws/'.length));
    const session = sessions.get(sessionId);
    const key = req.headers['sec-websocket-key'];
    if (!session || !key) {
      sock.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    attachWsFramePipe(sock, session);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function extractPosterAndSheet({ mp4Path, posterPath, sheetPath, fps, totalFrames, posterSec }) {
  // 1. Hero poster JPEG (960x540, quality ~86, strictly guaranteed < 80 KiB even on 1-bit dither)
  const clampedPosterSec = Math.min(Math.max(0.1, posterSec), Math.max(0.2, (totalFrames - 2) / fps));
  const attempts = [
    { vf: 'scale=960:540:flags=lanczos', qv: 4 },
    { vf: 'scale=960:540:flags=lanczos', qv: 7 },
    { vf: 'scale=960:540:flags=lanczos', qv: 11 },
    { vf: 'scale=960:540:flags=lanczos', qv: 16 },
    { vf: 'scale=960:540:flags=lanczos', qv: 22 },
    { vf: 'scale=960:540:flags=area', qv: 20 },
    { vf: 'scale=960:540:flags=area,gblur=sigma=0.45', qv: 18 },
    { vf: 'scale=960:540:flags=area,gblur=sigma=0.65', qv: 24 },
  ];
  for (const { vf, qv } of attempts) {
    await runProcess('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', clampedPosterSec.toFixed(3),
      '-i', mp4Path,
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', String(qv),
      posterPath,
    ]);
    if (fs.statSync(posterPath).size < 80 * 1024) break;
  }

  // 2. 6-frame 3x2 visual inspection contact sheet PNG at t = 0.8, 2.2, 4.0, 5.8, 7.6, 9.2s
  const frameNums = CONTACT_SHEET_TIMES.map((sec) => Math.min(totalFrames - 1, Math.max(0, Math.round(sec * fps))));
  const selectExpr = frameNums.map((n) => `eq(n\\,${n})`).join('+');
  await runProcess('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', mp4Path,
    '-vf', `select='${selectExpr}',scale=640:360:flags=lanczos,tile=3x2:padding=6:margin=6:color=0x111116`,
    '-vsync', 'vfr',
    '-frames:v', '1',
    sheetPath,
  ]);
}

/**
 * 把 card.json 的 impl.entry 解析成浏览器模块加载用的静态服务 URL。
 * 兼容历史写法：`cards/<kind>/craft-style-<slug>/evaluate.mjs`、`beiming/cards/...`、
 * 以及直接相对卡目录的 `evaluate.mjs`。解析顺序：
 *   1) 卡目录 + entry（已剥离历史 cards/ 前缀）；
 *   2) cardsRoot + entry（已剥离历史 cards/ 前缀）——两层布局的历史绝对写法靠这条命中；
 *   3) 卡目录 + basename(entry)——单层布局配两层写法时的兜底。
 * 命中后按真实路径反推 URL：落在 cardsRoot 下走 `/cards/...`，否则走 `/beiming/...`，
 * 两层布局、单层布局与 `<cardsRoot>/_style-lib/*` 的相对导入都能拿到 HTTP 200。
 */
function resolveImplUrl(cardInfo, impl, cardsRoot) {
  const raw = String(impl?.entry ?? '').trim().replace(/\\/g, '/');
  if (!raw) throw new Error(`Card ${cardInfo?.card?.id ?? cardInfo?.slug} 的 impl 缺少 entry`);
  const stripped = raw.replace(/^\.\//, '').replace(/^(?:beiming\/)?cards\//, '');
  const dir = path.resolve(cardInfo.dir);
  const candidates = [
    path.resolve(dir, stripped),
    path.resolve(cardsRoot, stripped),
    path.resolve(dir, path.basename(stripped)),
  ];
  const abs = candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  if (!abs) {
    throw new Error(
      `Style card ${cardInfo?.slug} 的 impl 入口在磁盘上找不到：${raw}\n`
      + `已尝试：\n${candidates.map((c) => `  - ${c}`).join('\n')}`,
    );
  }
  const real = fs.realpathSync(abs);
  const realCards = realpathOrNull(path.resolve(cardsRoot));
  if (realCards && isInside(realCards, real)) {
    return `/cards/${path.relative(realCards, real).split(path.sep).join('/')}`;
  }
  const beimingAbs = path.join(REPO_ROOT, 'beiming');
  const realBeiming = realpathOrNull(beimingAbs);
  if (realBeiming && isInside(realBeiming, real)) {
    return `/beiming/${path.relative(realBeiming, real).split(path.sep).join('/')}`;
  }
  throw new Error(`Style card ${cardInfo?.slug} 的 impl 入口越出可服务范围：${real}`);
}

async function renderOneStyle({
  slug,
  catalogEntry,
  cardInfo,
  browser,
  port,
  sessions,
  outDir,
  opts,
  cardsRoot = DEFAULT_CARDS_ROOT,
}) {
  const tStart = performance.now();
  const fps = opts.fps ?? catalogEntry?.fps ?? 30;
  const duration = opts.duration;
  const width = opts.width;
  const height = opts.height;
  const totalFrames = Math.round(duration * fps);
  const cluster = catalogEntry?.family ?? 'sketch-and-illustration';

  const card = cardInfo.card;
  const dataImpl = card.impl?.find((i) => i.livesIn === 'data');
  const compImpl = card.impl?.find((i) => i.livesIn === 'comp');
  if (!dataImpl || !compImpl) {
    throw new Error(`Card ${card.id} is missing data or comp implementation in card.json`);
  }
  const defaults = Object.fromEntries(
    Object.entries(card.params ?? {}).map(([k, p]) => [k, p.default]),
  );

  fs.mkdirSync(outDir, { recursive: true });
  const mp4Path = opts.outMp4 ?? path.join(outDir, `${slug}.mp4`);
  const posterPath = opts.outPoster ?? path.join(outDir, `${slug}-poster.jpg`);
  const sheetPath = opts.outSheet ?? path.join(outDir, `${slug}-sheet.png`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `bm-style-${slug}-`));
  const audioWav = path.join(tmpDir, `${slug}.wav`);
  const sessionId = `${slug}-${Math.floor(tStart * 1000)}`;

  // Synthesize procedural 48kHz stereo soundtrack in parallel with page setup
  const audioPromise = runProcess('python3', [
    AUDIO_SCRIPT,
    '--style', slug,
    '--cluster', cluster,
    '--fps', String(fps),
    '--duration', String(duration),
    '--out', audioWav,
    '--quiet',
  ]);

  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err.message || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(msg.text());
  });

  try {
    await page.goto(`http://127.0.0.1:${port}/harness.html`, { waitUntil: 'load' });
    await page.evaluate(() => globalThis.__loadFonts());
    await audioPromise;

    const ffArgs = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${width}x${height}`,
      '-r', String(fps),
      '-i', 'pipe:0',
      '-i', audioWav,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'libx264',
      '-preset', opts.preset,
      '-crf', String(opts.crf),
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
      '-t', duration.toFixed(3),
      '-movflags', '+faststart',
      mp4Path,
    ];
    const ffmpeg = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
    let ffErr = '';
    ffmpeg.stderr.on('data', (d) => { ffErr += d.toString(); });
    const ffDone = new Promise((resolve, reject) => {
      ffmpeg.on('error', reject);
      ffmpeg.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited ${code}:\n${ffErr.slice(-1200)}`));
      });
    });

    sessions.set(sessionId, {
      ffmpeg,
      totalExpectedBytes: width * height * 4 * totalFrames,
      receivedBytes: 0,
    });

    try {
      const res = await page.evaluate((cfg) => globalThis.__renderStyleSession(cfg), {
        sessionId,
        slug,
        evalUrl: resolveImplUrl(cardInfo, dataImpl, cardsRoot),
        compUrl: resolveImplUrl(cardInfo, compImpl, cardsRoot),
        defaults,
        width,
        height,
        fps,
        totalFrames,
        duration,
      });
      if (pageErrors.length) {
        throw new Error(`Browser errors while rendering ${slug}:\n${pageErrors.join('\n')}`);
      }
      ffmpeg.stdin.end();
      await ffDone;

      await extractPosterAndSheet({
        mp4Path,
        posterPath,
        sheetPath,
        fps,
        totalFrames,
        posterSec: opts.posterSec,
      });

      const elapsedSec = (performance.now() - tStart) / 1000;
      return {
        slug,
        cardId: card.id,
        cluster,
        fps,
        frames: res.frames,
        runPost: res.runPost,
        profileMs: res.profileMs,
        elapsedSec: Number(elapsedSec.toFixed(2)),
        mp4: mp4Path,
        mp4Bytes: fs.statSync(mp4Path).size,
        poster: posterPath,
        posterBytes: fs.statSync(posterPath).size,
        sheet: sheetPath,
      };
    } finally {
      sessions.delete(sessionId);
      if (!ffmpeg.stdin.writableEnded) ffmpeg.stdin.destroy();
    }
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function parseCliFlags(argv) {
  const values = {
    'out-dir': path.join(REPO_ROOT, 'out', 'styles-33'),
    concurrency: '3',
    duration: '10.0',
    width: '1280',
    height: '720',
    'poster-sec': '9.1',
    crf: '19',
    preset: 'fast',
    json: false,
    help: false,
  };
  const boolFlags = new Set(['json', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { values.help = true; continue; }
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (boolFlags.has(key)) {
      values[key] = eq >= 0 ? arg.slice(eq + 1) !== 'false' : true;
    } else if (eq >= 0) {
      values[key] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length) {
      values[key] = argv[++i];
    }
  }
  return values;
}

async function main() {
  const values = parseCliFlags(process.argv.slice(2));

  if (values.help || (!values.style && !values.batch)) {
    process.stdout.write(
      'Usage: node tools/styles-33/render-style-film.mjs (--style <slug> | --batch <s1,s2,...|all>) --out-dir <dir> [options]\n'
      + 'Options: --cards-dir <外部风格卡目录> --concurrency N --fps N --duration 10.0 --width 1280 --height 720 --poster-sec 9.1 --crf 19 --preset fast --json\n'
      + `环境变量 ${CARDS_DIR_ENV} 等价于 --cards-dir（命令行优先）。\n`,
    );
    return;
  }

  const { cards, slugs, cardsRoot } = resolveStyleSelection({
    style: values.style,
    batch: values.batch,
    cardsDir: values['cards-dir'],
  });
  const catalog = loadCatalog();

  const opts = {
    fps: values.fps ? Number(values.fps) : null,
    duration: Number(values.duration),
    width: Number(values.width),
    height: Number(values.height),
    posterSec: Number(values['poster-sec']),
    crf: Number(values.crf),
    preset: values.preset,
    outMp4: slugs.length === 1 && values['out-mp4'] ? path.resolve(values['out-mp4']) : null,
    outPoster: slugs.length === 1 && values['out-poster'] ? path.resolve(values['out-poster']) : null,
    outSheet: slugs.length === 1 && values['out-sheet'] ? path.resolve(values['out-sheet']) : null,
  };
  const outDir = path.resolve(values['out-dir']);
  const concurrency = Math.max(1, Number.parseInt(values.concurrency, 10) || 1);

  const sessions = new Map();
  const { server, port } = await startStaticAndWsServer(sessions, { cardsRoot });
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    const tAll = performance.now();
    const results = await runPool(slugs, concurrency, async (slug) => {
      const r = await renderOneStyle({
        slug,
        catalogEntry: catalog.get(slug),
        cardInfo: cards.get(slug),
        browser,
        port,
        sessions,
        outDir,
        opts,
        cardsRoot,
      });
      if (!values.json) {
        const pm = r.profileMs;
        process.stdout.write(
          `[rendered] ${r.slug} (${r.fps}fps, ${r.frames}f, post=${r.runPost}) in ${r.elapsedSec}s`
          + ` [render=${pm.render}ms read=${pm.readback}ms post=${pm.post}ms upload=${pm.upload}ms]`
          + ` | mp4=${(r.mp4Bytes / 1024).toFixed(0)}KiB poster=${(r.posterBytes / 1024).toFixed(1)}KiB\n`,
        );
      }
      return r;
    });

    const totalSec = Number(((performance.now() - tAll) / 1000).toFixed(2));
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ totalSec, count: results.length, results }, null, 2)}\n`);
    } else if (results.length > 1) {
      process.stdout.write(`[batch done] ${results.length} films rendered in ${totalSec}s (concurrency=${concurrency})\n`);
    }
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

export {
  CARDS_DIR_ENV,
  DEFAULT_CARDS_ROOT,
  discoverStyleCards,
  parseCliFlags,
  resolveCardsRoot,
  resolveImplUrl,
  resolveStyleSelection,
  startStaticAndWsServer,
};

// 只有作为入口脚本执行时才跑 main；被单测 import 时不启动浏览器与 ffmpeg。
// 复用 core/foundation/cli.mjs 的 isMain：按真实路径比较，经符号链接 / /tmp 别名调用也认得出。
if (isMain(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err.stack || err.message || err}\n`);
    process.exitCode = 1;
  });
}
