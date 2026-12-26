// P0 CI 止血回归负测：Windows env-smoke「C 路线出正式版」192/192 帧喂完后 300s 无输出挂死
// （run 51966440687 / job 160671263217，exitCode=124 timeout.stalled）。
// 根因：Windows 上 Node 子进程管道句柄默认可继承（无 CLOEXEC 等价物），后起的浏览器 / FFmpeg 进程会拷走
// 先起的块编码器 stdin 管道写端；该编码器 stdin.end() 后管道里仍有别的进程持有的写端 → EOF 永远不到，
// FFmpeg 输入线程永久阻塞在读管道上 → 'close' 永不触发 → 块收尾 finish() 的 await exited 无限挂起：
// 帧全部喂完（进度停在 192/192）后整进程静默，直到父进程 300s stall 看门狗 IPC stop / 杀树才退出。
// 根治：管道喂帧的 FFmpeg 一律带 -frames:v <块帧数>——喂满即自行退出，收尾不再依赖 stdin EOF
// （与 packages/aesthetic-gates/visual-diff-gate.mjs 管喂 PAM 的既有做法一致；码流与按 EOF 收尾逐字节相同）。
//   node --test tests/render/ffmpeg-stdin-eof-hardening.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { renderRange } from '../../engine/render/lib/chunks.mjs';

const mkTmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmDir = dir => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 });
const FRAME_BYTES = 8;                       // 假编码器约定的一帧字节数（测试喂给 capture 的固定缓冲）
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0
  && spawnSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;

// 最小 film 桩：renderRange 的第 0 路直接复用，不开浏览器；capture 返回固定字节缓冲即一帧
function makeMockFilm(capture) {
  let fatal = null;
  let rejectFailed;
  const failed = new Promise((_, reject) => { rejectFailed = reject; });
  failed.catch(() => {});
  return {
    page: { evaluate: async () => 0, viewportSize: () => ({ width: 16, height: 16 }) },
    contract: { dur: 1, pageFps: 24, texts: false },
    info: { renderer: 'SwiftShader', angle: 'swiftshader', software: true },
    requests: new Map(),
    external: [],
    warnings: [],
    check() { if (fatal) throw fatal; },
    failed,
    capture,
    close: async () => {},
    fail(err) { if (!fatal) { fatal = err; rejectFailed(err); } },
  };
}

// 假 FFmpeg（node 脚本 + shebang，仅 POSIX 直跑；Windows 的 .cmd 不能无 shell spawn，故挂起模拟负测在 win32 跳过）：
//   带 -frames:v N（根治后）：读满 N×帧字节立即写输出、记 marker（eofSeen=false）并退出——不等 stdin EOF；
//   不带（根治前）：stdin 'end' 到了也装没看见（模拟写端被别的进程持有、EOF 永远丢失），进程常驻 = 挂死。
const FAKE_FFMPEG = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const nIdx = argv.indexOf('-frames:v');
const N = nIdx >= 0 ? Number(argv[nIdx + 1]) : null;
const out = argv[argv.length - 1];
const frameBytes = Number(process.env.BM_FAKE_FRAME_BYTES || 8);
const markerDir = process.env.BM_FAKE_MARKER_DIR || '';
let bytes = 0, eof = false, exited = false;
const finish = via => {
  if (exited) return;
  exited = true;
  fs.writeFileSync(out, JSON.stringify({ frames: N }));
  if (markerDir) fs.writeFileSync(path.join(markerDir, 'ff-' + process.pid + '.json'), JSON.stringify({ via, eofSeen: eof }));
  process.exit(0);
};
process.stdin.on('data', d => {
  bytes += d.length;
  if (N !== null && bytes >= N * frameBytes) finish('frames:v');   // 喂满即退：收尾不依赖 EOF
});
process.stdin.on('end', () => {
  eof = true;
  if (N === null) setInterval(() => {}, 3600000);                    // EOF 丢失：永久挂起，等外部杀树
});
`;

// 假 ffprobe：输出文件是 JSON 文本（{ frames: N }），按它回 nb_read_packets
const FAKE_FFPROBE = `#!/usr/bin/env node
const fs = require('node:fs');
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

function writeExecutable(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// 生成最小的合法 16×16 RGB PNG（与 listener-leaks.test.mjs 同款），真 image2pipe 解码用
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((1 + w * 3) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = (x * 16) & 255;
      raw[row + 2 + x * 3] = (y * 16) & 255;
      raw[row + 3 + x * 3] = 128;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('1. 负测：块编码器收尾不得依赖 stdin EOF——EOF 丢失（Windows 句柄继承）场景下喂满即退（run 51966440687）', { skip: process.platform === 'win32' ? '假编码器是 node shebang 脚本，win32 由源码契约 + 真 FFmpeg 对照覆盖' : false }, async () => {
  const dir = mkTmp('bm-ffmpeg-eof-');
  const live = new Set();
  const ac = new AbortController();
  const prevEnv = { FFMPEG: process.env.FFMPEG, FFPROBE: process.env.FFPROBE, BM_FAKE_FRAME_BYTES: process.env.BM_FAKE_FRAME_BYTES, BM_FAKE_MARKER_DIR: process.env.BM_FAKE_MARKER_DIR };
  let samples = 0;
  try {
    const markerDir = path.join(dir, 'markers');
    fs.mkdirSync(markerDir, { recursive: true });
    const fakeFf = writeExecutable(dir, 'fake-ffmpeg.cjs', FAKE_FFMPEG);
    const fakeFp = writeExecutable(dir, 'fake-ffprobe.cjs', FAKE_FFPROBE);
    process.env.FFMPEG = fakeFf;
    process.env.FFPROBE = fakeFp;
    process.env.BM_FAKE_FRAME_BYTES = String(FRAME_BYTES);
    process.env.BM_FAKE_MARKER_DIR = markerDir;

    let fedFrames = 0;
    const film = makeMockFilm(async () => { fedFrames++; return Buffer.alloc(FRAME_BYTES, fedFrames); });
    const run = renderRange({
      dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 3]], workers: 1,
      intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
      workDir: dir, openOptions: {}, firstFilm: film, signal: ac.signal, live, frameTimeoutMs: 60_000,
    });
    const HANG = Symbol('render-stalled');
    // watchdog：3 帧渲染在假编码器下毫秒级完成，10 秒远宽于正常收尾，非精度断言尺子
    let watchdog;
    const winner = await Promise.race([
      run.then(r => ({ ok: r }), e => ({ err: e })),
      // watchdog: EOF 丢失负测下 renderRange 永不返回，需要外部看门狗判定挂死并兜底中止，非精度断言尺子
      new Promise(r => { watchdog = setTimeout(() => r(HANG), 10_000); }),
    ]);
    clearTimeout(watchdog);
    if (winner === HANG) {
      ac.abort(new Error('watchdog：块收尾挂起（等待 stdin EOF），根治未生效'));
      await run.catch(() => {});
      assert.fail('100% 帧喂完后收尾挂死：EOF 丢失场景未根治（Windows env-smoke 192/192 后 300s 无输出同款）');
    }
    if (winner.err) throw winner.err;
    const r = winner.ok;
    assert.equal(fedFrames, 3, '3 帧必须全部喂给编码器');
    assert.equal(r.stats.renderedFrames, 3, 'renderedFrames 必须为 3');
    samples++;
    // 决定性证据：假编码器在读满 3 帧后、stdin 'end' 到来之前就退出了（eofSeen=false）
    const markers = fs.readdirSync(markerDir).filter(n => n.endsWith('.json'));
    assert.equal(markers.length, 1, `假编码器必须恰好退出一次（实得 ${markers.length} 次）`);
    const marker = JSON.parse(fs.readFileSync(path.join(markerDir, markers[0]), 'utf8'));
    assert.equal(marker.via, 'frames:v', '编码器必须经 -frames:v 喂满退出，而非 EOF');
    assert.equal(marker.eofSeen, false, '退出必须发生在 stdin EOF 之前（句柄泄漏下 EOF 永不到达）');
    samples++;
    assert.equal(live.size, 0, '收尾后 live 子进程集合必须清零');
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.partial')), [], '不得残留 .partial 半成品');
    assert.ok(fs.existsSync(path.join(dir, 'master-000000-000003.mp4')), '块文件必须落盘');
    assert.ok(fs.existsSync(path.join(dir, 'master-000000-000003.mp4.json')), '块旁注必须落盘');
    samples++;
    assert.ok(samples === 3, `样本分母必须为 3，实得 ${samples}`);
    process.stderr.write(`[ffmpeg-stdin-eof-hardening] eof-independent chunk finish verified samples=${samples}/3\n`);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rmDir(dir);
  }
});

test('2. 源码契约：chunks.mjs 两个输出分支与 video.mjs planMode 的管喂 FFmpeg 必须带 -frames:v（不得回退成等 EOF）', () => {
  const chunksSrc = fs.readFileSync(path.resolve('engine/render/lib/chunks.mjs'), 'utf8');
  const videoSrc = fs.readFileSync(path.resolve('engine/render/video.mjs'), 'utf8');
  let samples = 0;
  // 单输出分支与多输出分支（filter_complex split）各出现一次，绑死块帧数 b-a
  const chunkHits = chunksSrc.match(/'-frames:v',\s*String\(b - a\)/g) ?? [];
  assert.equal(chunkHits.length, 2, `chunks.mjs 两个输出分支都必须带 -frames:v <块帧数>（实得 ${chunkHits.length} 处）`);
  samples++;
  assert.doesNotMatch(chunksSrc, /'-frames:v',\s*String\(b - a\)[^;]*'-frames:v',\s*String\(b - a\)[^;]*'-frames:v'/, '不得重复叠加 -frames:v');
  samples++;
  // planMode（video.mjs 试渲）每条 lane 喂 k 帧，同样不得等 EOF
  assert.match(videoSrc, /'-frames:v',\s*String\(k\)/, 'video.mjs planMode 的 lane 编码器必须带 -frames:v k');
  samples++;
  // 负向锚：修复前的写法——输出文件直接跟在编码参数后、没有帧数上限（防回退）
  assert.doesNotMatch(chunksSrc, /outputs\[0\]\.args,\s*partial\[0\]\)/, '不得回退为无 -frames:v 的单输出写法');
  samples++;
  assert.ok(samples === 4, `样本分母必须为 4，实得 ${samples}`);
  process.stderr.write(`[ffmpeg-stdin-eof-hardening] source contract verified samples=${samples}/4\n`);
});

test('3. 正向对照：真 FFmpeg 下 -frames:v 参数合法、编码与帧数核对照常通过（全平台，含 win32）', { skip: !hasFfmpeg ? '缺少 FFmpeg' : false }, async () => {
  const dir = mkTmp('bm-ffmpeg-eof-real-');
  const live = new Set();
  const ac = new AbortController();
  let samples = 0;
  try {
    const png = makeTinyPng(16, 16);
    samples++;
    const film = makeMockFilm(async () => png);
    const r = await renderRange({
      dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 2]], workers: 1,
      intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
      workDir: dir, openOptions: {}, firstFilm: film, signal: ac.signal, live, frameTimeoutMs: 60_000,
    });
    assert.equal(r.stats.renderedFrames, 2, 'renderedFrames 必须为 2');
    samples++;
    assert.equal(live.size, 0, '收尾后 live 子进程集合必须清零');
    assert.ok(fs.existsSync(path.join(dir, 'master-000000-000002.mp4')), '块文件必须落盘');
    samples++;
    assert.ok(samples === 3, `样本分母必须为 3，实得 ${samples}`);
    process.stderr.write(`[ffmpeg-stdin-eof-hardening] real-ffmpeg positive control verified samples=${samples}/3\n`);
  } finally {
    await rmDir(dir);
  }
});
