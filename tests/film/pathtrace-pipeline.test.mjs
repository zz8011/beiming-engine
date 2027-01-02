// D 路线（北冥光追 · 物理路径追踪，决定 D13）出片流水线测试：
//   1. engine/production/film.js check 对 D 路线作品目录通过，并拦截未知镜头 shotSpp 与残留时间字段
//   2. pathtrace-steps：缺运行时退出 3（含 BEIMING_PT_BIN 提示）；软件渲染按 --gpu required 拦截
//   3. renderPathtraceFrames（stills / render）：首轮渲染落进 out/cache/pt-frames/<sceneKey>/f_NNNNNN.png，次轮 0 帧重渲
//   4. animatic（半分辨率 preview 4 SPP）与 build（CRF 14 BT.709 tv + shotSpp 分镜采样 + QA 离线 texts.json 与 WCAG 对比度实测）
//   5. 修改单镜 shotSpp 时，未改动镜头全部命中帧缓存，只重渲改动镜头；--encoder nvenc 区分步骤缓存键
//   6. 帧缓存配真打包器：只改采样数才复用，其他内容改了、场景代码自己读采样数、换图中途停掉，都不拿旧帧顶替
//   7. 自写着色代码有语法错：帧号归因只认错误输出上的作业标记（场景入口真正的 set 钩子写），出错批 0 张落缓存、已核验用量不含出错帧
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FilmError } from '../../tools/film/lib/exit.mjs';
import { preflight as envPreflight } from '../../tools/env/preflight.mjs';
import { exec as rawExec, isolatedEnv, killAll } from '../../tools/film/lib/proc.mjs';
import { fileHash, hashJson, hashTree, rel } from '../../tools/film/lib/repo.mjs';
import { createRunDir } from '../../tools/film/lib/rundir.mjs';
import { loadFilm } from '../../tools/film/lib/spec.mjs';
import { openSession, closeSession, addOutput } from '../../tools/film/lib/session.mjs';
import { runSteps } from '../../tools/film/lib/pipeline.mjs';
import { deliverSteps } from '../../tools/film/lib/deliver.mjs';
import { createPathtraceStep, pathtraceReason, pathtraceSteps, renderPathtraceFrames } from '../../tools/film/lib/pathtrace-steps.mjs';
import { cacheDir, cacheStatus, loadLock } from '../../tools/fonts/lock.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILM_JS = path.join(ROOT, 'engine/production/film.js');

// 替身渲染器采用当前 node 原生可执行文件 + --import 预加载钩子（与 tests/native/rt.test.mjs 423c04c、tests/film/helpers.mjs 同法）：
// Linux / macOS / Windows 均直接启动原生二进制，不依赖 POSIX sh shebang 或 Windows .cmd（避免无 Git Bash 或 spawn EINVAL）。
function makeMockRuntime(tmpDir, { deviceType = 'DiscreteGpu', adapter = 'Mock RTX 5090' } = {}) {
  const presetsDir = path.join(tmpDir, 'mock-pt', 'presets');
  const sdkDir = path.join(tmpDir, 'mock-pt', 'sdk');
  const callsLog = path.join(tmpDir, 'serve-calls.jsonl');
  const hookPath = path.join(tmpDir, 'mock-pt', 'mock-threert-hook.mjs');
  fs.mkdirSync(presetsDir, { recursive: true });
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  for (const name of ['cinematic', 'preview']) {
    fs.writeFileSync(path.join(presetsDir, `${name}.json`), JSON.stringify({ name, native: { spp: 32, denoise: true } }, null, 2) + '\n');
  }
  const exe = process.execPath;
  const hookScript = `import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { definePathtraceFilm } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'engine/pathtrace/index.js')).href)};

const CALLS = ${JSON.stringify(callsLog)};
const INFO = ${JSON.stringify({ adapter, backend: 'Vulkan', device_type: deviceType, driver: 'NVIDIA', hwrt: deviceType === 'DiscreteGpu' })};

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function writeTestPng(file, W, H, frame, hideTexts) {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  const shot2 = frame >= 12;
  const baseR = shot2 ? 24 : 52;
  const baseG = shot2 ? 30 : 42;
  const baseB = shot2 ? 44 : 28;
  const barX = Math.floor(((frame * 37) % Math.max(1, W - 80)));
  // 比例坐标确保在任意分辨率下文字框与背景对比分明
  const tx0 = Math.floor(W * 0.2), tx1 = Math.floor(W * 0.5);
  const ty0 = Math.floor(H * 0.2), ty1 = Math.floor(H * 0.32);
  for (let y = 0; y < H; y++) {
    const row = y * (W * 3 + 1);
    raw[row] = 0;
    const grad = Math.floor((y / Math.max(1, H)) * 28);
    let r = baseR + grad, g = baseG + grad, b = baseB + grad;
    for (let x = 0; x < W; x++) {
      let pr = r, pg = g, pb = b;
      if (x >= barX && x < barX + 64) { pr += 55; pg += 45; pb += 35; }
      if (!hideTexts && shot2 && x >= tx0 && x < tx1 && y >= ty0 && y < ty1) {
        const stripe = (x + y) % 7 < 3;   // 笔画占四成多，和真字差不多
        if (stripe) { pr = 242; pg = 245; pb = 250; }
      }
      const p = row + 1 + x * 3;
      raw[p] = pr; raw[p + 1] = pg; raw[p + 2] = pb;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png);
}

const sub = process.argv[1] ? path.basename(process.argv[1]) : '';
if (sub === 'info' && process.argv.length === 2) {
  process.stdout.write(JSON.stringify(INFO) + '\\n');
  process.exit(0);
}
if (sub === 'serve' && process.argv[2] === '--presets') {
  // 场景包的入口：下面只跑它真正的 set 钩子，作业标记的格式跟着它走
  const GAME = definePathtraceFilm(() => ({ scene: {}, camera: {}, renderFrame() {} }));
  const stdin = fs.readFileSync(0, 'utf8');
  process.stdout.write(JSON.stringify({ ready: true, adapter: INFO.adapter, init_ms: 5 }) + '\\n');
  let left = Number(process.env.MOCK_PT_DIE_AFTER ?? Infinity);
  for (const line of stdin.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean)) {
    if (left-- === 0) {   // 渲到一半没了；或者卡在这一帧，等着被停
      if (!process.env.MOCK_PT_HANG) process.exit(1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    }
    const job = JSON.parse(line);
    const rawTag = job.state?.__beimingServeJob;   // 编排塞给这个作业的标记；真渲染程序里只有场景入口的 set 钩子见得到
    if (!process.env.MOCK_PT_NO_JOB_MARKERS) {
      // 照渲染程序的走法：作业一开工先 setState，场景入口的 set 钩子这时往错误输出写作业标记。
      // 钩子跑完才轮到「场景代码」，所以从这往下的 job.state 里不该再有那个内部键
      const info = console.info;
      console.info = (...a) => fs.writeSync(2, '[game] ' + a.map(String).join(' ') + '\\n');   // 渲染程序里 console.info 冠着 [game] 写错误输出
      try { GAME.handlers.set({ set() {} }, job.state); } finally { console.info = info; }
    }
    const mode = process.env.MOCK_PT_DROPPED_MODE;
    let iocpFast = false;
    const dropAt = Number(process.env.MOCK_PT_DROPPED_AT);
    const isDropFrame = job.state?.frame === dropAt;
    const waitMs = ms => new Promise(r => setTimeout(r, ms));
    if (isDropFrame && Number(process.env.MOCK_PT_DROP_START_MS) > 0) await waitMs(Number(process.env.MOCK_PT_DROP_START_MS));
    if (process.env.MOCK_PT_FORGE_MARKERS && isDropFrame) {
      // 场景代码伪造作业标记，紧挨在那句真话前面往错误输出里塞（就当随机串被它偷看到了）
      const leak = String(rawTag).split(':')[0];
      for (const text of [
        '[beiming-job:' + '0'.repeat(32) + ':' + (job.id + 1) + ']',                        // 串是编的
        '[beiming-job:' + leak + ':999]',                                                    // 串对，作业号不是这一批的
        'frame ' + job.state.frame + ' [beiming-job:' + leak + ':' + (job.id + 1) + ']',     // 串对，夹在别的话里
      ]) fs.writeSync(2, '[game] ' + text + '\\n');
      fs.writeSync(2, '[beiming-job:' + leak + ':' + (job.id + 1) + ']\\n');                 // 串对，没冠 [game]
    }
    if (mode === 'burst' && !isDropFrame) {
      // 前几帧紧挨着画完就应答；fs.writeSync 确保写入管道后再进入下一帧（MOCK_PT_BURST_NOWAIT=1 时零等待紧连触发）
      fs.appendFileSync(CALLS, JSON.stringify(job) + '\\n');
      writeTestPng(job.out, job.width, job.height, job.state?.frame ?? 0, Boolean(job.state?.hideTexts));
      fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: { timings_ms: { trace_ms: 4.2 } } }) + '\\n');
      if (!process.env.MOCK_PT_BURST_NOWAIT) await waitMs(3);
      continue;
    }
    if (mode === 'burst' && isDropFrame) {
      // 一开工就说这句话，不等不睡；出错帧之后发不发应答由 MOCK_PT_BURST_REPLY 定
      fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\n    --> package::kernel:1131:5\\n     |\\n1131 |     o.base = vec3<f32>(n);\\n     |     ^ chars 9..10\\n");
      if (process.env.MOCK_PT_BURST_REPLY) fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: { timings_ms: { trace_ms: 4.2 } } }) + '\\n');
      continue;
    }
    if (isDropFrame && (mode === 'iocp-race' || mode === 'chunked-crlf' || mode === 'early-slow')) {
      fs.appendFileSync(CALLS, JSON.stringify(job) + '\\n');
      writeTestPng(job.out, job.width, job.height, job.state?.frame ?? 0, Boolean(job.state?.hideTexts));
      if (mode === 'iocp-race') {
        // 模拟 Windows IOCP：stdout 应答先于 stderr 12ms 到达同一/相邻事件循环轮次
        fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: { timings_ms: { trace_ms: 4.2 } } }) + '\\r\\n');
        await waitMs(12);
        iocpFast = true;
        fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\r\\n    --> package::kernel:1131:5\\r\\n     |\\r\\n1131 |     o.base = vec3<f32>(n);\\r\\n     |     ^ chars 9..10\\r\\n");
      } else if (mode === 'early-slow') {
        // 模拟「上一帧已过 settle 窗口入账、本帧一开工就说这句话且渲得慢」：这句话算在本帧头上
        fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\r\\n    --> package::kernel:1131:5\\r\\n     |\\r\\n1131 |     o.base = vec3<f32>(n);\\r\\n     |     ^ chars 9..10\\r\\n");
        await waitMs(150);
        fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: { timings_ms: { trace_ms: 4.2 } } }) + '\\r\\n');
      } else {
        // 模拟分块 + CRLF 跨 tick 到达，且 stdout 夹在首行与源码行之间、上下文行先于 ^ 出错行到达
        fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\r");
        fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: { timings_ms: { trace_ms: 4.2 } } }) + '\\r\\n');
        await waitMs(8);
        fs.writeSync(2, "\\n    --> package::kernel:1131:5\\r\\n     |\\r\\n1130 |     let n = normalize(p);\\r\\n");
        await waitMs(8);
        fs.writeSync(2, "1131 |     o.base = vec3<f32>(n);\\r\\n     |     ^ chars 9..10\\r\\n");
      }
      await waitMs(iocpFast ? 5 : 80);   // IOCP 竞态时下一帧很快也应答了
      continue;
    }
    // 自写的着色代码有语法错：渲染程序去掉它们照样画、照样应答成功，只在错误输出里说一句。MOCK_PT_DROPPED_LATE：应答先到、那句话后到
    const dropped = () => {
      if (job.state?.frame !== Number(process.env.MOCK_PT_DROPPED_AT)) return;
      const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);   // 真渲一帧要几十毫秒，前后两帧不会挤在一起
      nap();
      fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\n    --> package::kernel:1131:5\\n     |\\n1131 |     o.base = vec3<f32>(n);\\n     |     ^ chars 9..10\\n");
      nap();
    };
    if (!process.env.MOCK_PT_DROPPED_LATE) dropped();
    fs.appendFileSync(CALLS, JSON.stringify(job) + '\\n');
    writeTestPng(job.out, job.width, job.height, job.state?.frame ?? 0, Boolean(job.state?.hideTexts));
    process.stdout.write(JSON.stringify({ id: job.id, ok: true, stats: { timings_ms: { trace_ms: 4.2 } } }) + '\\n');
    if (process.env.MOCK_PT_DROPPED_LATE) dropped();
  }
  process.exit(0);
}
`;
  fs.writeFileSync(hookPath, hookScript);
  const hookFlag = `--import ${pathToFileURL(hookPath).href}`;
  const binarySha256 = createHash('sha256').update(hookScript).digest('hex');

  const withEnv = (base = process.env) => ({
    ...base,
    NODE_OPTIONS: [base.NODE_OPTIONS, hookFlag].filter(Boolean).join(' '),
  });
  const attach = ctx => {
    ctx.env = withEnv(ctx.env);
    return ctx;
  };

  const runtime = {
    async resolvePathtrace() {
      return { exe, homeDir: path.join(tmpDir, 'mock-pt'), presetsDir, sdkDir, version: '0.1.1-beiming.1', platform: `${process.platform}-${os.arch()}`, binarySha256, verified: true, oidn: false };
    },
  };
  const bundler = {
    async bundlePathtraceFilm({ outBundle, probeOut, film, width, height, fps, titleFont }) {
      bundler.titleFont = titleFont;
      const frameCount = film.output.frameCount;
      fs.mkdirSync(path.dirname(outBundle), { recursive: true });
      const code = `// mock bundle for ${film.id}\nexport const FRAMES = ${frameCount};\n`;
      fs.writeFileSync(outBundle, code);
      const bundleSha256 = createHash('sha256').update(code).digest('hex');
      const eventsPath = path.join(probeOut, 'events.json');
      const timelinePath = path.join(probeOut, 'timeline.json');
      const textsPath = path.join(probeOut, 'work', 'texts.json');
      fs.mkdirSync(path.dirname(textsPath), { recursive: true });
      fs.writeFileSync(eventsPath, JSON.stringify({ events: film.events || [] }, null, 2) + '\n');
      fs.writeFileSync(timelinePath, JSON.stringify({ fps, frameCount, shots: film.shots }, null, 2) + '\n');
      const box = [Math.floor(width * 0.2), Math.floor(height * 0.2), Math.floor(width * 0.3), Math.floor(height * 0.12)];
      const frames = [];
      for (let f = 12; f < frameCount; f++) {
        frames.push({ frame: f, t: +(f / fps).toFixed(6), items: [{ id: 'badge', text: 'WONDERX', box, alpha: 1 }] });
      }
      fs.writeFileSync(textsPath, JSON.stringify({ schemaVersion: 1, fps, frameCount, width, height, frames }, null, 2) + '\n');
      return { bundlePath: outBundle, bundleSha256, eventsPath, timelinePath, textsPath, frameCount, fps, width, height };
    },
  };
  const readCalls = () => (fs.existsSync(callsLog) ? fs.readFileSync(callsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : []);
  const clearCalls = () => fs.rmSync(callsLog, { force: true });
  return { exe, presetsDir, sdkDir, runtime, bundler, withEnv, attach, readCalls, clearCalls };
}

// 不依赖 FFmpeg / Python 预检的轻量运行上下文（供 CI 的 unit 与 windows-paths 在无 FFmpeg 环境下验证光追预检、帧级缓存与缓存键）
function makeLightCtx({ filmDir, outRoot, kind = 'build', opts = {}, env = process.env }) {
  const film = loadFilm(filmDir);
  const run = createRunDir(outRoot);
  const runEnv = isolatedEnv(env, run.tmp);
  const warnings = [];
  const ctx = {
    command: kind,
    kind,
    opts,
    film,
    width: film.width,
    height: film.height,
    fps: film.fps,
    frames: film.frameCount,
    shots: film.shots,
    outRoot,
    run,
    tools: { node: process.versions.node, ffmpeg: 'mock-ffmpeg-8' },
    env: runEnv,
    warnings,
    art: {},
    meta: {},
    steps: [],
    timing: {},
    gpu: null,
    nativeDevice: null,
    ptRuntime: null,
    currentStep: null,
    rel,
    hashTree,
    hashJson,
    fileHash,
    log: () => {},
    warn: (code, message) => { warnings.push({ code, message }); },
    fail: (exitCode, code, message, hint) => { throw new FilmError(exitCode, code, message, hint); },
    logFile: step => path.join(run.logs, `${step}.log`),
    relLog: step => rel(path.join(run.logs, `${step}.log`)),
  };
  ctx.exec = (cmd, args, o = {}) => {
    const logFile = o.logFile !== undefined ? o.logFile : (ctx.currentStep ? ctx.logFile(ctx.currentStep) : null);
    return rawExec(cmd, args, { cwd: ROOT, env: ctx.env, ...o, logFile });
  };
  return ctx;
}

function writeSilentToneWav(file, durationSec = 1.5, sampleRate = 48000) {
  const samples = Math.round(durationSec * sampleRate);
  const channels = 2;
  const dataSize = samples * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  // 温和的 220 Hz 正弦波，让 mux.mjs 的两遍 loudnorm 稳定收敛到 -14 LUFS
  for (let i = 0; i < samples; i++) {
    const env = Math.min(1, i / 480, (samples - 1 - i) / 480);
    const v = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 6000 * env);
    const o = 44 + i * 4;
    buf.writeInt16LE(v, o);
    buf.writeInt16LE(v, o + 2);
  }
  fs.writeFileSync(file, buf);
}

function createTempRouteDFilm(name, overrides = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-film-work-'));
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  writeSilentToneWav(path.join(dir, 'tone.wav'), 1.5);
  fs.writeFileSync(path.join(dir, 'scene.ts'), '// mock route D scene\nexport default {};\n');
  const filmJson = {
    schemaVersion: 2,
    id: name,
    title: '光追流水线测试片',
    route: 'd',
    backend: 'pathtrace',
    entry: 'scene.ts',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 36 },
    shots: [
      { id: 'S01', in: 0, out: 12, transition: 'cut' },
      { id: 'S02', in: 12, out: 36, transition: 'cut' },
    ],
    events: [
      { id: 'reveal-lock', frame: 12, shot: 'S02', visual: '铭牌切入显现' },
    ],
    audio: { mode: 'wav', wav: 'tone.wav' },
    deliveries: ['web-1080p24'],
    pathtrace: {
      preset: 'cinematic',
      spp: 24,
      animaticSpp: 4,
      denoise: 'auto',
      seed: 2026,
      shotSpp: { S02: 48 },
      overlay: 'none',
    },
    credits: [{ what: '路径追踪运行时（ThreeRT）', owner: 'meshy-dev / ThreeRT contributors', license: 'MIT', source: 'https://github.com/meshy-dev/ThreeRT' }],
    aigc: { contains: false, note: '程序化几何与测试正弦波音频' },
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'film.json'), JSON.stringify(filmJson, null, 2) + '\n');
  return { dir, rel: dir, cleanup: () => fs.rmSync(parent, { recursive: true, force: true }) };
}

test('film.js check：D 路线作品目录通过，shotSpp 未知镜头与时间字段被拦截', () => {
  const f = createTempRouteDFilm(`pt-chk-${process.pid}`);
  try {
    const ok = spawnSync(process.execPath, [FILM_JS, 'check', f.dir, '--json'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    const j = JSON.parse(ok.stdout);
    assert.equal(j.ok, true);

    const bad = JSON.parse(fs.readFileSync(path.join(f.dir, 'film.json'), 'utf8'));
    bad.pathtrace.shotSpp = { S99: 64 };
    bad.pathtrace.holdSec = 1.5;
    fs.writeFileSync(path.join(f.dir, 'film.json'), JSON.stringify(bad, null, 2) + '\n');
    const fail = spawnSync(process.execPath, [FILM_JS, 'check', f.dir, '--json'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(fail.status, 4);
    const fj = JSON.parse(fail.stdout);
    const diags = fj.data?.diagnostics || fj.result?.diagnostics || fj.diagnostics || [];
    const codes = diags.map(d => d.code);
    assert.ok(codes.includes('pathtrace-shot-unknown'), JSON.stringify(fj));
    assert.ok(codes.includes('orphan-time-field'), JSON.stringify(fj));
  } finally {
    f.cleanup();
  }
});

test('pathtrace preflight 与帧级缓存（不依赖 FFmpeg）：缺少运行时退出 3、软件渲染退出 3、stills 单帧缓存复用与 nvenc 缓存键区分', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-preflight-'));
  const f = createTempRouteDFilm(`pt-pre-${process.pid}`);
  try {
    const missingRuntime = {
      async resolvePathtrace() {
        const err = new Error('未找到 threert-render 可执行文件');
        err.code = 'env.pathtrace-missing';
        err.hint = '设 BEIMING_PT_BIN 指向 threert-render 可执行文件';
        throw err;
      },
    };
    const ctx1 = makeLightCtx({ filmDir: f.dir, outRoot: path.join(tmp, 'out1'), kind: 'build', opts: { gpu: 'required' } });
    let caught = null;
    try {
      await runSteps(ctx1, pathtraceSteps({ kind: 'build', runtime: missingRuntime }).slice(0, 1));
    } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(caught.exitCode, 3);
    assert.match(`${caught.message} ${caught.hint}`, /BEIMING_PT_BIN/);

    const swMock = makeMockRuntime(path.join(tmp, 'sw'), { deviceType: 'Cpu', adapter: 'llvmpipe (LLVM 19)' });
    const ctx2 = swMock.attach(makeLightCtx({ filmDir: f.dir, outRoot: path.join(tmp, 'out2'), kind: 'build', opts: { gpu: 'required' } }));
    let swErr = null;
    try {
      await runSteps(ctx2, pathtraceSteps({ kind: 'build', runtime: swMock.runtime, bundler: swMock.bundler }).slice(0, 1));
    } catch (e) { swErr = e; }
    assert.ok(swErr);
    assert.equal(swErr.exitCode, 3);
    assert.equal(swErr.short, 'software-render');

    // 在无 FFmpeg 的 unit / windows-paths 环境也直接验证 stills 帧级缓存命中、shotSpp 覆盖与 nvenc 缓存键区分
    const hwMock = makeMockRuntime(path.join(tmp, 'hw'));
    const cacheOutRoot = path.join(tmp, 'out-cache');
    const sCtx1 = hwMock.attach(makeLightCtx({ filmDir: f.dir, outRoot: cacheOutRoot, kind: 'stills', opts: { gpu: 'required' } }));
    const sr1 = await renderPathtraceFrames(sCtx1, [6, 24], path.join(sCtx1.run.dir, 'stills'), { runtime: hwMock.runtime, bundler: hwMock.bundler });
    assert.equal(sr1.rendered, 2);
    assert.equal(sr1.reused, 0);
    const firstCalls = hwMock.readCalls();
    assert.equal(firstCalls.find(j => j.state.frame === 6)?.spp, 24, 'S01 应用基准 24 SPP');
    assert.equal(firstCalls.find(j => j.state.frame === 24)?.spp, 48, 'S02 应用 shotSpp 覆盖的 48 SPP');

    hwMock.clearCalls();
    const sCtx2 = hwMock.attach(makeLightCtx({ filmDir: f.dir, outRoot: cacheOutRoot, kind: 'stills', opts: { gpu: 'required' } }));
    const sr2 = await renderPathtraceFrames(sCtx2, [6, 24], path.join(sCtx2.run.dir, 'stills'), { runtime: hwMock.runtime, bundler: hwMock.bundler });
    assert.equal(sr2.rendered, 0);
    assert.equal(sr2.reused, 2);
    assert.equal(hwMock.readCalls().length, 0);

    const ptStep = createPathtraceStep({ runtime: hwMock.runtime, bundler: hwMock.bundler });
    const x264Key = await ptStep.key({ ...sCtx2, kind: 'build', opts: { ...sCtx2.opts, encoder: 'x264' } });
    const nvencKey = await ptStep.key({ ...sCtx2, kind: 'build', opts: { ...sCtx2.opts, encoder: 'nvenc' } });
    assert.notEqual(x264Key, nvencKey, '--encoder nvenc 应与默认 x264 拥有不同的 pathtrace 视频编码缓存键');
  } finally {
    f.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('film.json 写了 fonts 的 D 作品：本机没取过片名字体时，开运行目录之前就停（退出码 3，给出取字体的命令）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-title-')), before = process.env.BEIMING_FONT_CACHE;
  const f = createTempRouteDFilm(`pt-font-${process.pid}`, { fonts: [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 600 }] });
  try {
    process.env.BEIMING_FONT_CACHE = tmp;
    await assert.rejects(openSession({ command: 'build', kind: 'build', filmArg: f.dir, opts: {} }), e => e.exitCode === 3 && e.short === 'title-font' && /--only noto-sans-sc/.test(e.hint));
    assert.ok(!fs.existsSync(path.join(f.dir, 'out')));
  } finally {
    if (before === undefined) delete process.env.BEIMING_FONT_CACHE; else process.env.BEIMING_FONT_CACHE = before;
    f.cleanup();
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

test('出静帧、出片时把 fonts 第一项的字体文件交给打包器；没写 fonts 的旧作品不交', async t => {
  const lock = loadLock();
  const ready = cacheStatus(lock, cacheDir(lock), ['noto-sans-sc'])[0].state === 'ok';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-title-')), mock = makeMockRuntime(tmp);
  const handed = async (name, overrides) => {
    const f = createTempRouteDFilm(`${name}-${process.pid}`, overrides);
    try {
      const ctx = mock.attach(makeLightCtx({ filmDir: f.dir, outRoot: path.join(tmp, name), kind: 'stills', opts: { gpu: 'required' } }));
      await renderPathtraceFrames(ctx, [6], path.join(ctx.run.dir, 'stills'), { runtime: mock.runtime, bundler: mock.bundler });
      return mock.bundler.titleFont;
    } finally { f.cleanup(); }
  };
  try {
    assert.equal(await handed('pt-nofont', {}), null);
    if (!ready) return t.skip('本机没取过 noto-sans-sc（node tools/fonts/fetch.mjs --only noto-sans-sc，或设 BEIMING_FONT_CACHE）');
    const font = await handed('pt-font', { fonts: [{ family: 'Noto Sans SC', source: 'noto-sans-sc', weight: 600 }] });
    assert.deepEqual([path.basename(font.file), font.family, font.weight], ['NotoSansSC[wght].ttf', 'Noto Sans SC', 600]);
  } finally { await fsRetryRm(tmp, { recursive: true, force: true }); }
});

test('D 路线完整流水线：stills 帧缓存复用、animatic 半分辨率预演、build 终检（含离线 texts.json + 对比度实测）与分镜 shotSpp 局部重渲', async t => {
  const pre = await envPreflight(['ffmpeg', 'python:audio']);
  if (!pre.ok) {
    t.skip(`缺少完整封装/交付预检依赖（${pre.failed.map(c => c.id).join('、')}；CI 的 unit / windows-paths 跳过，在 smoke-render 中执行）`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-pipe-'));
  const outRoot = path.join(tmp, 'out');
  const mock = makeMockRuntime(tmp);
  const f = createTempRouteDFilm(`pt-e2e-${process.pid}`);
  try {
    // 1. stills：首轮渲 2 张（S01、S02 各取中间帧），落进 pt-frames/<sceneKey>/f_NNNNNN.png；第二轮 0 张新渲
    const sCtx1 = mock.attach(await openSession({ command: 'stills', kind: 'stills', filmArg: f.dir, opts: { gpu: 'required', outRoot } }));
    const sDest1 = path.join(sCtx1.run.dir, 'stills');
    const sr1 = await renderPathtraceFrames(sCtx1, [6, 24], sDest1, { runtime: mock.runtime, bundler: mock.bundler });
    sCtx1.art.frames = path.join(sCtx1.run.dir, 'frames.json');
    fs.writeFileSync(sCtx1.art.frames, '{"frames":2}\n');
    sCtx1.nonDeliverable = true;
    sCtx1.specCheck = { status: 'passed', evidence: ['frames.json'], by: 'test', summary: '2 frames' };
    const sBody1 = await closeSession(sCtx1, { complete: true, output: { path: 'stills', sha256: 'a'.repeat(64), width: 1920, height: 1080, fps: 24, frames: 2 } });
    assert.equal(sr1.rendered, 2);
    assert.equal(sr1.reused, 0);
    assert.ok(fs.existsSync(path.join(outRoot, 'cache', 'pt-frames', sr1.cacheKey, 'f_000006.png')));
    assert.ok(fs.existsSync(path.join(sDest1, 'f000006.png')));
    assert.equal(sBody1.validation.ok, true, JSON.stringify(sBody1.validation));

    mock.clearCalls();
    const sCtx2 = mock.attach(await openSession({ command: 'stills', kind: 'stills', filmArg: f.dir, opts: { gpu: 'required', outRoot } }));
    const sr2 = await renderPathtraceFrames(sCtx2, [6, 24], path.join(sCtx2.run.dir, 'stills'), { runtime: mock.runtime, bundler: mock.bundler });
    sCtx2.art.frames = path.join(sCtx2.run.dir, 'frames.json');
    fs.writeFileSync(sCtx2.art.frames, '{"frames":2}\n');
    sCtx2.nonDeliverable = true;
    sCtx2.specCheck = { status: 'passed', evidence: ['frames.json'], by: 'test', summary: '2 frames' };
    await closeSession(sCtx2, { complete: true, output: { path: 'stills', sha256: 'a'.repeat(64), width: 1920, height: 1080, fps: 24, frames: 2 } });
    assert.equal(sr2.rendered, 0);
    assert.equal(sr2.reused, 2);
    assert.equal(mock.readCalls().length, 0, '命中 pt-frames 缓存时不应再起 serve 渲染任务');

    // 2. animatic：半分辨率 960x540、preset=preview、animaticSpp=4
    mock.clearCalls();
    const aCtx = mock.attach(await openSession({ command: 'animatic', kind: 'animatic', filmArg: f.dir, opts: { gpu: 'required', outRoot } }));
    assert.equal(aCtx.width, 960);
    assert.equal(aCtx.height, 540);
    await runSteps(aCtx, [...pathtraceSteps({ kind: 'animatic', runtime: mock.runtime, bundler: mock.bundler }), ...deliverSteps({ kind: 'animatic' })]);
    addOutput(aCtx, aCtx.art.animatic, 'animatic');
    const aInfo = await aCtx.media.probe(aCtx.exec, aCtx.art.animatic);
    aCtx.nonDeliverable = true;
    aCtx.specCheck = { status: 'passed', evidence: ['animatic.mp4'], by: 'test', summary: 'animatic ok' };
    const aBody = await closeSession(aCtx, {
      complete: true,
      output: { path: 'animatic.mp4', sha256: aCtx.outputs[0].sha256, width: aInfo.width, height: aInfo.height, fps: aInfo.fps, frames: aInfo.frames },
    });
    const aCalls = mock.readCalls();
    assert.equal(aCalls.length, 36);
    assert.ok(aCalls.every(j => j.preset === 'preview' && j.spp === 4 && j.width === 960 && j.height === 540));
    assert.equal(aBody.status, 'rendered');
    assert.equal(aBody.validation.ok, true, JSON.stringify(aBody.validation));

    // 3. build：复用 stills 已渲过的第 6、24 帧（36 - 2 = 34 张新渲 + 1 张 hideTexts 对比度帧），过真实机器 QA 门
    mock.clearCalls();
    const bCtx = mock.attach(await openSession({ command: 'build', kind: 'build', filmArg: f.dir, opts: { gpu: 'required', outRoot } }));
    await runSteps(bCtx, [...pathtraceSteps({ kind: 'build', runtime: mock.runtime, bundler: mock.bundler }), ...deliverSteps({ kind: 'build' })]);
    for (const [k, kd] of Object.entries({ master: 'master', web: 'web', player: 'player', contact: 'contact', poster: 'poster', qaReport: 'qa-report' })) {
      addOutput(bCtx, bCtx.art[k], kd);
    }
    const mInfo = await bCtx.media.probe(bCtx.exec, bCtx.art.master);
    const bBody = await closeSession(bCtx, {
      complete: true,
      output: { path: 'master.mp4', sha256: bCtx.outputs.find(o => o.kind === 'master').sha256, width: mInfo.width, height: mInfo.height, fps: mInfo.fps, frames: mInfo.frames },
    });
    const bCalls = mock.readCalls();
    const normalJobs = bCalls.filter(j => !j.state?.hideTexts);
    const contrastJobs = bCalls.filter(j => j.state?.hideTexts === true);
    assert.equal(normalJobs.length, 34, '第 6 与第 24 帧已在 stills 缓存，应只补渲其余 34 帧');
    assert.equal(contrastJobs.length, 1, '应为 S02 文字代表帧渲 1 张关文字对照帧');
    assert.ok(normalJobs.filter(j => j.state.frame < 12).every(j => j.spp === 24), 'S01 应用基准 24 SPP');
    assert.ok(normalJobs.filter(j => j.state.frame >= 12).every(j => j.spp === 48), 'S02 应用 shotSpp 覆盖的 48 SPP');
    assert.equal(bCtx.meta.mux.videoCopied, true, 'work/video.mp4 已具备完整 BT.709 tv 标记，封装应直接逐位复制画面');
    assert.equal(mInfo.color.range, 'tv');
    assert.equal(mInfo.color.space, 'bt709');
    assert.equal(bCtx.qa.status, 'passed', bCtx.qa.message);
    const qaChecks = Object.fromEntries(bCtx.qa.report.checks.map(c => [c.id, c]));
    assert.equal(qaChecks['texts.inframe'].status, 'pass');
    assert.equal(qaChecks['texts.safe-area'].status, 'pass');
    assert.ok(['pass', 'warn'].includes(qaChecks['texts.duration'].status), '1.0s 超过 0.8s 硬下限（低于导演建议 1.72s 软项时记 warn）');
    assert.equal(qaChecks['texts.glyphs'].status, 'warn', '替身画的是条纹、没报字体：不再照单放行，请人看图');
    assert.match(qaChecks['texts.glyphs'].message, /没报字体.*没有片名「光追流水线测试片」/);
    assert.match(bCtx.warnings.map(w => w.message).join('\n'), /第 \d+ 帧没报字体.*请人看这一帧/, '要人看的字在终端点名，不能只写进报告');
    assert.equal(qaChecks['texts.contrast'].status, 'pass');
    assert.ok(qaChecks['texts.contrast'].evidence.rows[0].ratio > 7, '实测发光字与深色背景的 WCAG 对比度应远高于 4.5:1');
    assert.equal(bBody.status, 'passed');
    assert.equal(bBody.validation.ok, true, JSON.stringify(bBody.validation));
    assert.equal(bBody.actualDevice, 'Mock RTX 5090');
    assert.equal(bBody.tools.pathtrace, '0.1.1-beiming.1');

    // 4. 仅把 S02 的 shotSpp 从 48 提到 64：S01 的 12 帧全部复用，只重渲 S02 的 24 帧（+ 1 张对照帧）
    const updated = JSON.parse(fs.readFileSync(path.join(f.dir, 'film.json'), 'utf8'));
    updated.pathtrace.shotSpp = { S02: 64 };
    fs.writeFileSync(path.join(f.dir, 'film.json'), JSON.stringify(updated, null, 2) + '\n');
    mock.clearCalls();
    const bCtx2 = mock.attach(await openSession({ command: 'build', kind: 'build', filmArg: f.dir, opts: { gpu: 'required', outRoot, noQa: true } }));
    await runSteps(bCtx2, pathtraceSteps({ kind: 'build', runtime: mock.runtime, bundler: mock.bundler }));
    await closeSession(bCtx2, { complete: false });
    const bCalls2 = mock.readCalls();
    const normal2 = bCalls2.filter(j => !j.state?.hideTexts);
    assert.equal(bCtx2.meta.pathtrace.reused, 12, 'S01 的 12 帧未改采样数，应全部复用');
    assert.equal(normal2.length, 24, '只重渲 S02 的 24 帧');
    assert.ok(normal2.every(j => j.state.frame >= 12 && j.spp === 64));
  } finally {
    f.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 以下几条不传替身打包器，走真的 engine/pathtrace/bundle.mjs：替身的输出只含作品 id 与帧数，film.json 改了什么它看不见。
const REAL_SCENE = `import { definePathtraceFilm } from '../../engine/pathtrace/index.js';
export default definePathtraceFilm(({ film }) => ({
  scene: {}, camera: {}, renderFrame() {},
  textsAt(f) { return f >= 12 ? [{ text: 'WONDERX', box: [12, 8, 20, 6] }] : []; },
}));
`;

async function withRealBundler(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-reuse-'));
  const mock = makeMockRuntime(tmp);
  for (const name of ['scene', 'gameplay']) fs.mkdirSync(path.join(mock.sdkDir, 'packages', name), { recursive: true });
  fs.writeFileSync(path.join(mock.sdkDir, 'packages/scene/index.js'), '');
  fs.copyFileSync(path.join(ROOT, 'tests/film/fixtures/mock-gameplay.mjs'), path.join(mock.sdkDir, 'packages/gameplay/index.js'));
  const f = createTempRouteDFilm(`pt-reuse-${process.pid}`);
  const outRoot = path.join(tmp, 'out'), filmJson = path.join(f.dir, 'film.json');
  const setScene = code => fs.writeFileSync(path.join(f.dir, 'scene.ts'), code);
  const setFilm = change => {
    const film = JSON.parse(fs.readFileSync(filmJson, 'utf8'));
    change(film);
    fs.writeFileSync(filmJson, JSON.stringify(film, null, 2) + '\n');
  };
  const newCtx = (kind, width = 64) => {
    mock.clearCalls();
    return Object.assign(mock.attach(makeLightCtx({ filmDir: f.dir, outRoot, kind, opts: { gpu: 'required' } })), { width, height: 36 });
  };
  // 出一次成片：预检、打包、逐帧渲染三步都是真的，只有 FFmpeg 编码是替身。
  // 渲了几帧数渲染程序真收到的任务：整步沿用上次结果时，ctx.meta 里是上次的数
  const build = async ({ width, from } = {}) => {
    const ctx = newCtx('build', width);
    const { exec } = ctx;
    ctx.media = { FFMPEG: () => 'mock-ffmpeg', probe: async () => ({ frames: 36, width: ctx.width, height: 36, fps: 24 }), encoderInfo: () => 'libx264' };
    ctx.exec = async (cmd, args, o) => (cmd === 'mock-ffmpeg' ? fs.writeFileSync(args.at(-1), 'mp4') : exec(cmd, args, o));
    await runSteps(ctx, pathtraceSteps({ runtime: mock.runtime }).filter(s => ['preflight', 'bundle', 'pathtrace'].includes(s.id)), { from });
    const jobs = mock.readCalls();
    return { jobs, rendered: jobs.filter(j => !j.state.hideTexts).length };
  };
  const stills = (frames, { wrapExec } = {}) => {
    const ctx = newCtx('stills');
    if (wrapExec) ctx.exec = wrapExec(ctx.exec);
    return renderPathtraceFrames(ctx, frames, path.join(ctx.run.dir, 'stills'), { runtime: mock.runtime });
  };
  try {
    setScene(REAL_SCENE);
    await fn({ dir: f.dir, setScene, setFilm, build, stills, outRoot, calls: () => mock.readCalls() });
  } finally {
    f.cleanup();
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
}

test('真打包器：先出的静帧成片时照用；只改 S02 的 shotSpp，S01 的帧全部复用，只重渲 S02', () => withRealBundler(async ({ setFilm, build, stills }) => {
  assert.equal((await stills([6, 24])).rendered, 2);
  assert.equal((await build()).rendered, 34);

  setFilm(film => { film.pathtrace.shotSpp.S02 = 40; });
  const { rendered, jobs } = await build();
  assert.equal(rendered, 24);
  assert.equal(jobs.length, 25, '另外重渲 1 张关文字对照帧');
  assert.ok(jobs.every(j => j.state.frame >= 12 && j.spp === 40), '重渲的都是 S02、都按新采样数');
  assert.doesNotMatch(fs.readFileSync(jobs[0].game, 'utf8').split('\n', 1)[0], /spp/i, '帧缓存不认的采样数，也不能交给渲染程序');
}));

test('真打包器：场景代码、片名、种子、画质预设、降噪、画面尺寸，任何一项改了都全片重渲', () => withRealBundler(async ({ setScene, setFilm, build }) => {
  assert.equal((await build()).rendered, 36);
  const changes = {
    场景代码: () => setScene(REAL_SCENE.replace('[12, 8, 20, 6]', '[13, 8, 20, 6]')),
    片名: () => setFilm(film => { film.title = '换了片名'; }),
    种子: () => setFilm(film => { film.pathtrace.seed = 7; }),
    画质预设: () => setFilm(film => { film.pathtrace.preset = 'preview'; }),
    降噪: () => setFilm(film => { film.pathtrace.denoise = 'none'; }),
  };
  for (const [what, change] of Object.entries(changes)) {
    change();
    assert.equal((await build()).rendered, 36, `只改了${what}`);
  }
  assert.equal((await build({ width: 80 })).rendered, 36, '只改了画面尺寸');
}));

test('真打包器：只改镜头说明、需求文件、文档位置，静帧和成片都一帧不重渲', () => withRealBundler(async ({ dir, setFilm, build, stills }) => {
  assert.equal((await stills([6, 24])).rendered, 2);
  assert.equal((await build()).rendered, 34);
  setFilm(film => { Object.assign(film, { flow: 1, docs: { brief: 'brief.md' } }).shots[1].purpose = '铭牌从黑里亮起来'; });
  fs.writeFileSync(path.join(dir, 'brief.md'), '# 需求\n');
  assert.equal((await stills([6, 24])).rendered, 0);
  assert.equal((await build()).rendered, 0);
  // 声音脚本也改了：场景要重新打包，打出来的包里没有说明，帧照样沿用
  fs.writeFileSync(path.join(dir, 'mix.py'), '# 配乐轻一点\n');
  setFilm(film => { film.shots[1].purpose = '铭牌从黑里慢慢亮起来'; });
  assert.equal((await build()).rendered, 0);
}));

test('真打包器：场景代码自己读采样数，或看不出读没读，改 shotSpp 就全片重渲', () => withRealBundler(async ({ setScene, setFilm, build }) => {
  const scenes = {
    渲到S02才读: REAL_SCENE.replace('renderFrame() {}', 'renderFrame(f) { if (f >= 12) this.grain = 1 / film.pathtrace.shotSpp.S02; }'),
    直接导出函数的入口读: 'export default () => ({ scene: { grain: globalThis.__BEIMING_FILM_BOOT__.film.pathtrace.shotSpp.S02 }, camera: {} });\n',
    要引擎真回话才跑得下去: "export default { setup: () => ({ scene: globalThis.__engine.physics('state', {}).body.x, camera: {} }) };\n",
  };
  let spp = 48;
  for (const [what, code] of Object.entries(scenes)) {
    setScene(code);
    assert.equal((await build()).rendered, 36);
    setFilm(film => { film.pathtrace.shotSpp.S02 = ++spp; });
    assert.equal((await build()).rendered, 36, what);
  }
}));

test('真打包器：出静帧只看要渲的那几帧读没读采样数，换一批帧重新看', () => withRealBundler(async ({ setScene, setFilm, stills }) => {
  setScene(REAL_SCENE.replace('renderFrame() {}', 'renderFrame(f) { if (f === 8) this.grain = 1 / film.pathtrace.shotSpp.S02; }'));
  await stills([6]);
  await stills([6, 8]);
  setFilm(film => { film.pathtrace.shotSpp.S02 = 40; });
  assert.equal((await stills([6])).rendered, 0, '第 6 帧没读过，照用');
  assert.equal((await stills([6, 8])).rendered, 2, '第 8 帧读过，这一批要重渲');
}));

test('真打包器：看过几批静帧，再从中间一步往下出（film assemble、build --from），前面几步照样沿用', () => withRealBundler(async ({ setFilm, build, stills }) => {
  await build();
  for (const f of [1, 2]) await stills([f]);
  assert.equal((await build({ from: 'pathtrace' })).rendered, 0);

  setFilm(film => { film.pathtrace.shotSpp.S02 = 40; });
  await stills([20]);
  assert.equal((await build({ from: 'pathtrace' })).rendered, 23);
}));

test('真打包器：渲到一半停下，渲好的帧下次接着用，只渲剩下的；这时改了场景就全片重渲', () => withRealBundler(async ({ setScene, setFilm, build, stills, outRoot }) => {
  const half = async (n, run) => {
    process.env.MOCK_PT_DIE_AFTER = n;
    try { await assert.rejects(run); } finally { delete process.env.MOCK_PT_DIE_AFTER; }
  };
  await half(10, () => build());
  await half(2, () => stills([20, 21, 22]));
  // 按 Ctrl+C 时出片命令就是这样停渲染程序的：killAll 一回来就写记录、退出，等不到这一步自己报错
  const logs = () => fs.readdirSync(outRoot, { recursive: true }).filter(n => n.endsWith('pathtrace-stills.log')).map(n => fs.readFileSync(path.join(outRoot, n), 'utf8')).join('');
  process.env.MOCK_PT_HANG = '1';
  await half(4, async () => {
    const run = stills([24, 25, 26, 27, 28]);
    let over = false;
    run.catch(() => { over = true; });
    while (!over && !logs().includes('"id":28,')) await new Promise(r => setImmediate(r));
    await killAll();
    const [key] = fs.readdirSync(path.join(outRoot, 'cache', 'pt-frames'));
    const saved = Object.keys(JSON.parse(fs.readFileSync(path.join(outRoot, 'cache', 'pt-frames', key, 'spp.json'), 'utf8')));
    assert.deepEqual(saved.slice(-4), ['24', '25', '26', '27']);
    await run;
  });
  delete process.env.MOCK_PT_HANG;
  const rest = await build();
  assert.deepEqual(rest.jobs.filter(j => !j.state.hideTexts).map(j => j.state.frame), Array.from({ length: 36 }, (_, f) => f).filter(f => f >= 10 && ![20, 21, 24, 25, 26, 27].includes(f)));

  // 换采样数渲到一半再停：换好的 5 帧是新的，没换到的还是原来那批
  setFilm(film => { film.pathtrace.shotSpp.S02 = 40; });
  await half(5, () => build());
  assert.equal((await build()).rendered, 19);
  setFilm(film => { film.pathtrace.shotSpp.S02 = 56; });
  await half(5, () => build());
  setFilm(film => { film.pathtrace.shotSpp.S02 = 40; });
  assert.equal((await stills([15, 16, 17, 18])).rendered, 2);

  await half(10, () => build({ width: 80 }));
  setScene(REAL_SCENE.replace('[12, 8, 20, 6]', '[13, 8, 20, 6]'));
  assert.equal((await build({ width: 80 })).rendered, 36);
}));

const lastStillsUsage = outRoot => {
  const usageFiles = fs.readdirSync(outRoot, { recursive: true }).filter(n => n.endsWith('pathtrace-stills.usage.json')).sort();
  return JSON.parse(fs.readFileSync(path.join(outRoot, usageFiles.at(-1)), 'utf8')).usage;
};
const nothingKept = outRoot => fs.readdirSync(outRoot, { recursive: true }).filter(n => /pt-frames.*\.png$|video\.mp4$/.test(n));
const shaderErrorAt = (frame, seen) => seen.includes(`第 ${frame} 帧`) && /渲不出来：自写的着色代码有语法错：unexpected token `identifier `o``/.test(seen);

// 那句话走错误输出、应答走标准输出，两条管子谁先到都不能让画错的帧留下来
for (const late of [false, true]) {
  test(`真打包器：自写着色代码有语法错，渲染程序去掉它们照样画（那句话比应答${late ? '晚' : '早'}到）：当场停、说出是哪一行，这一批一张也不进缓存和成片`, () => withRealBundler(async ({ stills, build, outRoot }) => {
    const failed = e => e.exitCode === 1 && e.short === 'pathtrace-job-failed'
      && /渲不出来：自写的着色代码有语法错：unexpected token `identifier `o``（出错的那一行：o\.base = vec3<f32>\(n\);；也可能是它上一行少了分号或括号）/.test(e.message);
    const kept = () => fs.readdirSync(outRoot, { recursive: true }).filter(n => /pt-frames.*\.png$|video\.mp4$/.test(n));
    assert.equal((await stills([20])).rendered, 1);
    process.env.MOCK_PT_DROPPED_AT = 22;
    if (late) process.env.MOCK_PT_DROPPED_LATE = 1;
    try {
      // 第 22 帧排第一：应答一到就存；只有它一张：应答收齐了那句话才到；排在后面：先攒着，停下时才存。每次都是接着上一次再渲
      for (const frames of [[22, 23], [22], [20, 21, 22, 23]]) {
        await assert.rejects(() => stills(frames), e => failed(e) && e.message.includes('第 22 帧'), '那句话比应答早到晚到，报的都是出错的那一帧');
        assert.deepEqual(kept(), []);
        // 那句话晚到 80ms：出错帧的应答早过了 settle 窗口入了账，也要撤回，已核验只剩它前面的帧
        assert.deepEqual(lastStillsUsage(outRoot).verified, { gpuSeconds: frames.length > 2 ? 0.008 : 0, renderedFrames: frames.length > 2 ? 2 : 0 });
      }
      await assert.rejects(() => build(), failed);
      assert.deepEqual(kept(), []);
    } finally { delete process.env.MOCK_PT_DROPPED_AT; delete process.env.MOCK_PT_DROPPED_LATE; }
    assert.equal((await stills([20, 21, 22, 23])).rendered, 4, '出过错的那一批，一张也不接着用');
  }));
}

test('真打包器：Windows IOCP/CRLF 竞态下 stdout 先于 stderr 或分块到达，仍确定性归因第 22 帧、不落一张缓存', () => withRealBundler(async ({ stills, outRoot }) => {
  const failed22 = e => e.exitCode === 1 && e.short === 'pathtrace-job-failed'
    && e.message.includes('第 22 帧')
    && /渲不出来：自写的着色代码有语法错：unexpected token `identifier `o``（出错的那一行：o\.base = vec3<f32>\(n\);；也可能是它上一行少了分号或括号）/.test(e.message);
  const kept = () => fs.readdirSync(outRoot, { recursive: true }).filter(n => /pt-frames.*\.png$|video\.mp4$/.test(n));
  // 0ms：同批应答都挤在 settle 窗口里（出错帧自己的应答也早到）；45ms/80ms：前两帧已过 30ms 入账，出错帧才到达
  for (const [mode, frames, startMs] of [
    ['iocp-race', [20, 21, 22, 23], 0],
    ['iocp-race', [22, 23], 0],
    ['iocp-race', [22, 23], 45],
    ['iocp-race', [20, 21, 22, 23], 45],
    ['chunked-crlf', [22, 23], 0],
    ['early-slow', [22, 23], 0],
    ['early-slow', [20, 21, 22, 23], 80],
  ]) {
    process.env.MOCK_PT_DROPPED_AT = 22;
    process.env.MOCK_PT_DROPPED_MODE = mode;
    process.env.MOCK_PT_DROP_START_MS = String(startMs);
    try {
      const seen = await stills(frames).then(() => '', e => e.message);
      assert.ok(failed22({ exitCode: 1, short: 'pathtrace-job-failed', message: seen }), `${mode} ${JSON.stringify(frames)} 必须确定性报第 22 帧，实际：${seen}`);
      assert.deepEqual(kept(), [], `${mode} ${JSON.stringify(frames)} 出错批一张也不能进缓存`);
      const usageFiles = fs.readdirSync(outRoot, { recursive: true }).filter(n => n.endsWith('pathtrace-stills.usage.json')).sort();
      const lastUsage = JSON.parse(fs.readFileSync(path.join(outRoot, usageFiles.at(-1)), 'utf8')).usage;
      assert.equal(lastUsage.renderedFrames, null, `${mode} 出错批不得报完整 renderedFrames`);
      assert.equal(lastUsage.verified?.renderedFrames ?? 0, frames.length > 2 ? 2 : 0, `${mode} ${JSON.stringify(frames)} ${startMs}ms 只有出错帧之前的 ${frames.length > 2 ? 2 : 0} 帧算已核验`);
      if (frames.length > 2) assert.deepEqual(lastUsage.verified, { gpuSeconds: 0.008, renderedFrames: 2 }, `${mode} ${startMs}ms 出错帧自己应答早到也不计入已核验`);
      assert.doesNotMatch(seen, /beiming-job/, '作业标记不进报错原文');
    } finally {
      delete process.env.MOCK_PT_DROPPED_AT;
      delete process.env.MOCK_PT_DROPPED_MODE;
      delete process.env.MOCK_PT_DROP_START_MS;
    }
  }
  assert.equal((await stills([20, 21, 22, 23])).rendered, 4, '恢复后需完整重渲，不能沿用竞态批的帧');
  assert.match(pathtraceReason("functions do not compile, so it is drawn without them: error: bad\r1131 | o.base = vec3<f32>(n);\r     | ^\r"), /o\.base = vec3<f32>\(n\);/);
}));

test('真打包器：前两帧的应答还攒在 settle 窗口里、出错帧紧接着就说那句话（无人工等待），归因第 22 帧且保留前两帧已核验用量', () => withRealBundler(async ({ stills, outRoot }) => {
  const failed22 = e => e.exitCode === 1 && e.short === 'pathtrace-job-failed'
    && e.message.includes('第 22 帧')
    && /自写的着色代码有语法错：unexpected token `identifier `o``/.test(e.message);
  const kept = () => fs.readdirSync(outRoot, { recursive: true }).filter(n => /pt-frames.*\.png$|video\.mp4$/.test(n));
  process.env.MOCK_PT_DROPPED_AT = 22;
  process.env.MOCK_PT_DROPPED_MODE = 'burst';
  try {
    for (const replies of [0, 1]) {
      if (replies) process.env.MOCK_PT_BURST_REPLY = '1'; else delete process.env.MOCK_PT_BURST_REPLY;
      const seen = await stills([20, 21, 22, 23]).then(() => '', e => e.message);
      assert.ok(failed22({ exitCode: 1, short: 'pathtrace-job-failed', message: seen }), `出错帧${replies ? '发' : '不发'}应答：必须报第 22 帧，实际：${seen}`);
      assert.deepEqual(kept(), []);
      const usageFiles = fs.readdirSync(outRoot, { recursive: true }).filter(n => n.endsWith('pathtrace-stills.usage.json')).sort();
      const lastUsage = JSON.parse(fs.readFileSync(path.join(outRoot, usageFiles.at(-1)), 'utf8')).usage;
      assert.equal(lastUsage.renderedFrames, null);
      assert.deepEqual(lastUsage.verified, { gpuSeconds: 0.008, renderedFrames: 2 }, '第 20、21 帧在出错前已画完，已核验用量不能丢');
    }
  } finally {
    delete process.env.MOCK_PT_DROPPED_AT;
    delete process.env.MOCK_PT_DROPPED_MODE;
    delete process.env.MOCK_PT_BURST_REPLY;
  }
  assert.equal((await stills([20, 21, 22, 23])).rendered, 4, '出错批一张也不接着用');
}));

// 归因只认错误输出上的作业标记，不看应答早晚：下面头一种里出错帧的应答早到、后一种里前几帧的应答都还攒着，
// 父进程看到的和第 22 帧出错时一模一样，照样各报各的帧
test('真打包器：第 21 帧出错而它的应答早到、第 23 帧出错而前几帧的应答还攒着，都报出错的那一帧，已核验只算它之前的', () => withRealBundler(async ({ stills, outRoot }) => {
  for (const [mode, drop, replies, verified] of [
    ['iocp-race', 21, 0, { gpuSeconds: 0.004, renderedFrames: 1 }],
    ['burst', 23, 0, { gpuSeconds: 0.013, renderedFrames: 3 }],
    ['burst', 23, 1, { gpuSeconds: 0.013, renderedFrames: 3 }],
  ]) {
    process.env.MOCK_PT_DROPPED_AT = String(drop);
    process.env.MOCK_PT_DROPPED_MODE = mode;
    process.env.MOCK_PT_DROP_START_MS = '0';
    if (replies) process.env.MOCK_PT_BURST_REPLY = '1';
    try {
      const seen = await stills([20, 21, 22, 23]).then(() => '', e => e.message);
      assert.ok(shaderErrorAt(drop, seen), `${mode} 第 ${drop} 帧出错必须报第 ${drop} 帧，实际：${seen}`);
      assert.deepEqual(nothingKept(outRoot), []);
      assert.deepEqual(lastStillsUsage(outRoot).verified, verified, `${mode} 第 ${drop} 帧出错：只有它之前的 ${verified.renderedFrames} 帧算已核验`);
    } finally {
      delete process.env.MOCK_PT_DROPPED_AT;
      delete process.env.MOCK_PT_DROPPED_MODE;
      delete process.env.MOCK_PT_DROP_START_MS;
      delete process.env.MOCK_PT_BURST_REPLY;
    }
  }
}));

test('真打包器：burst 第 23 帧出错时前序帧 stdout 应答晚于 stderr 到达（且后续作业标记已到达），仍完整核验前 3 帧且不落缓存', () => withRealBundler(async ({ stills, outRoot }) => {
  process.env.MOCK_PT_DROPPED_AT = '23';
  process.env.MOCK_PT_DROPPED_MODE = 'burst';
  process.env.MOCK_PT_BURST_NOWAIT = '1';
  process.env.MOCK_PT_BURST_REPLY = '1';
  try {
    // 确定性复现 Windows IOCP 双管乱序：第 22 帧（id=23）应答压到第 23 帧 stderr 错误与 ^ 之后才吐出，
    // 并且第 24 帧（id=25）的作业标记先于 id=23 到达，验证 stderrIndex 在 dropped 后锁定、id=23 照常入账而 id=24 不入账
    const wrapExec = orig => (cmd, args, o = {}) => {
      if (args[0] !== 'serve') return orig(cmd, args, o);
      let held23 = null, flushed = false, caretSeen = false;
      const origOut = o.onStdoutLine, origErr = o.onStderrLine;
      const flushHeld = () => { if (held23 && !flushed) { flushed = true; origOut?.(held23); } };
      return orig(cmd, args, {
        ...o,
        onStdoutLine: (line, stopNow) => {
          if (line.includes('"id":23,')) { held23 = line; if (caretSeen) flushHeld(); return; }
          origOut?.(line, stopNow);
        },
        onStderrLine: (line, stopNow) => {
          origErr?.(line, stopNow);
          if (line.includes('^')) {
            const m = /"__beimingServeJob":"([0-9a-f]{32}):/.exec(o.input || '');
            if (m) origErr?.(`[game] [beiming-job:${m[1]}:25]`, stopNow);
            caretSeen = true;
            flushHeld();
          }
        },
      });
    };
    const seen = await stills([20, 21, 22, 23, 24], { wrapExec }).then(() => '', e => e.message);
    assert.ok(shaderErrorAt(23, seen), `实际：${seen}`);
    assert.deepEqual(nothingKept(outRoot), []);
    assert.deepEqual(lastStillsUsage(outRoot).verified, { gpuSeconds: 0.013, renderedFrames: 3 });
  } finally {
    delete process.env.MOCK_PT_DROPPED_AT;
    delete process.env.MOCK_PT_DROPPED_MODE;
    delete process.env.MOCK_PT_BURST_NOWAIT;
    delete process.env.MOCK_PT_BURST_REPLY;
  }
}));

test('proc.exec：stderr 触发 stopNow 后子进程在退出前才吐出的 stdout 尾行，onStopped 之前必须先排空读到', async () => {
  const script = `const fs = require('fs');
    process.on('message', m => {
      if (m && m.type === 'stop') {
        fs.writeSync(1, 'DRAINED_BEFORE_EXIT\\n');
        process.exit(0);
      }
    });
    fs.writeSync(2, 'STOP_NOW\\n');
    setInterval(() => {}, 1000);`;
  const events = [];
  await rawExec(process.execPath, ['-e', script], {
    quiet: true,
    ipcStop: true,
    onStderrLine: (line, stopNow) => {
      if (line === 'STOP_NOW') { events.push('stderr-stop'); stopNow(); }
    },
    onStdoutLine: line => {
      if (line === 'DRAINED_BEFORE_EXIT') events.push('stdout-drained');
    },
    onStopped: () => events.push('stopped'),
  }).catch(() => {});
  assert.deepEqual(events, ['stderr-stop', 'stdout-drained', 'stopped']);
});

test('真打包器：场景代码往错误输出里伪造作业标记（串是编的、串对但作业号不对、夹在别的话里、没冠 [game]），都劫持不了归因', () => withRealBundler(async ({ stills, outRoot }) => {
  process.env.MOCK_PT_DROPPED_AT = '22';
  process.env.MOCK_PT_DROPPED_MODE = 'iocp-race';
  process.env.MOCK_PT_DROP_START_MS = '0';
  process.env.MOCK_PT_FORGE_MARKERS = '1';
  try {
    const seen = await stills([20, 21, 22, 23]).then(() => '', e => e.message);
    assert.ok(shaderErrorAt(22, seen), `伪造的标记不能把归因带走，实际：${seen}`);
    assert.deepEqual(nothingKept(outRoot), []);
    assert.deepEqual(lastStillsUsage(outRoot).verified, { gpuSeconds: 0.008, renderedFrames: 2 });
  } finally {
    delete process.env.MOCK_PT_DROPPED_AT;
    delete process.env.MOCK_PT_DROPPED_MODE;
    delete process.env.MOCK_PT_DROP_START_MS;
    delete process.env.MOCK_PT_FORGE_MARKERS;
  }
}));

test('真打包器：编排塞给作业的标记只有场景入口的 set 钩子见得到：轮到场景代码时 state 里已经没有它', () => withRealBundler(async ({ stills, calls }) => {
  assert.equal((await stills([20, 21, 22, 23])).rendered, 4);
  assert.deepEqual(calls().map(j => j.state), [{ frame: 20 }, { frame: 21 }, { frame: 22 }, { frame: 23 }]);
}));

test('真打包器：场景包不写作业标记时退回按 settle 窗口归因：窗口里恰一条应答，仍算出错帧的、不入账', () => withRealBundler(async ({ stills, outRoot }) => {
  process.env.MOCK_PT_NO_JOB_MARKERS = '1';
  process.env.MOCK_PT_DROPPED_AT = '22';
  process.env.MOCK_PT_DROPPED_MODE = 'iocp-race';
  process.env.MOCK_PT_DROP_START_MS = '0';
  try {
    const seen = await stills([22, 23]).then(() => '', e => e.message);
    assert.ok(shaderErrorAt(22, seen), `实际：${seen}`);
    assert.deepEqual(nothingKept(outRoot), []);
    assert.deepEqual(lastStillsUsage(outRoot).verified, { gpuSeconds: 0, renderedFrames: 0 });
  } finally {
    delete process.env.MOCK_PT_NO_JOB_MARKERS;
    delete process.env.MOCK_PT_DROPPED_AT;
    delete process.env.MOCK_PT_DROPPED_MODE;
    delete process.env.MOCK_PT_DROP_START_MS;
  }
}));

test('真打包器：按新采样数渲好的帧，写进缓存时中途停掉，之后不会被当成原来采样数的帧', () => withRealBundler(async ({ setFilm, build, stills, outRoot }) => {
  const frames = [12, 13, 14];
  for (const interrupted of [() => stills(frames), () => build()]) {
    const { cacheKey } = await stills(frames);
    // 第 14 帧的位置放一个目录，换图换到这里必然报错：第 12、13 帧已经换成 40 的图，第 14 帧还没换
    const blocked = path.join(outRoot, 'cache', 'pt-frames', cacheKey, 'f_000014.png');
    await fsRetryRm(blocked);
    fs.mkdirSync(blocked);
    setFilm(film => { film.pathtrace.shotSpp.S02 = 40; });
    await assert.rejects(interrupted, e => e.message.includes('f_000014.png'));
    await fsRetryRm(blocked, { recursive: true });

    setFilm(film => { film.pathtrace.shotSpp.S02 = 48; });
    assert.equal((await stills(frames)).rendered, 3);
  }
}));

// 画面依赖前面帧的场景：有逐帧出生的粒子、逐帧累加，或者场景代码看物理推到哪了
const frameScene = body => REAL_SCENE.replace('renderFrame() {}', `renderFrame(f) { ${body} }`);
const SPAWN_SCENE = frameScene('if (f > 0 && f <= 20) globalThis.__engine?.particlesSpawn(1, []);');
const ACCUMULATE_SCENE = REAL_SCENE.replace('scene: {}, camera: {}, renderFrame() {},', 'scene: { x: 0 }, camera: {}, renderFrame() { this.scene.x += 1; },');
const warmFrames = jobs => jobs.filter(j => j.width === 64 && j.spp === 1).map(j => j.state.frame);
const range = n => Array.from({ length: n }, (_, f) => f);
for (const [what, scene] of [['逐帧出生的粒子', SPAWN_SCENE], ['逐帧累加', ACCUMULATE_SCENE],
  ['第 0 帧推一下', frameScene("if (f === 0) globalThis.__engine?.physics('impulse', { body: 1 });")],
  ['镜头跟着物理物体', frameScene('globalThis.__engine?.physicsPoses?.();')],
  ['落地才亮灯', frameScene("globalThis.__engine?.physics('contacts', {});")]]) {
  test(`真打包器：${what}的场景单抽一帧，先按顺序补跑前面的帧，补的帧不进缓存、不算渲了几帧`, () => withRealBundler(async ({ setScene, stills, calls, outRoot }) => {
    setScene(scene);
    assert.equal((await stills([9])).rendered, 1);
    const jobs = calls();
    assert.deepEqual(jobs.map(j => j.state.frame), range(10));
    assert.deepEqual(warmFrames(jobs), range(9));
    const [key] = fs.readdirSync(path.join(outRoot, 'cache', 'pt-frames'));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(outRoot, 'cache', 'pt-frames', key, 'spp.json'), 'utf8'))), ['9']);
    assert.equal((await stills([9])).rendered, 0);
    assert.deepEqual(calls(), []);
  }));
}

test('真打包器：画面只由帧号决定的场景不补帧', () => withRealBundler(async ({ setScene, stills, calls }) => {
  setScene(REAL_SCENE.replace('scene: {}, camera: {}, renderFrame() {},', 'scene: { x: 0 }, camera: {}, renderFrame(f) { this.scene.x = f * 2; },'));
  await stills([9]);
  assert.deepEqual(calls().map(j => j.state.frame), [9]);
}));

// 两个镜头各画各的：水面只在 S01（第 0–11 帧）里更新，切走就藏起来，停在第 11 帧的样子
const TWO_SHOT_SCENE = REAL_SCENE.replace('renderFrame() {}', `renderFrame(f) {
  const e = globalThis.__engine;
  if (!e) return;
  if (!this.made) { this.made = true; e.material(1, { color: [0, 0, 0] }); e.object(2, { name: 'water', parent: null, kind: 'mesh', geometry: 1, material: 1 }); }
  e.visible(2, f < 12);
  if (f < 12) e.material(1, { color: [f, 0, 0] });
}`);
test('真打包器：别的镜头里藏起来的东西停在哪一帧，不算依赖前面的帧', () => withRealBundler(async ({ setScene, stills, calls }) => {
  setScene(TWO_SHOT_SCENE);
  await stills([20]);
  assert.deepEqual(calls().map(j => j.state.frame), [20]);
}));

test('真打包器：打开了就不再关上的东西，倒着跑会不一样，要从头跑', () => withRealBundler(async ({ setScene, stills, calls }) => {
  setScene(TWO_SHOT_SCENE.replace('e.visible(2, f < 12);', 'this.open ||= f >= 12; e.visible(2, !!this.open);'));
  await stills([20]);
  assert.deepEqual(calls().map(j => j.state.frame), range(21));
}));

test('真打包器：中途打开、过几帧又关上的东西也认得出来，不管落在哪几帧', () => withRealBundler(async ({ setScene, stills, calls }) => {
  setScene(TWO_SHOT_SCENE.replace('e.visible(2, f < 12);', 'if (f === 15) this.on = true; if (f === 18) this.on = false; e.visible(2, !!this.on);'));
  await stills([16]);
  assert.deepEqual(calls().map(j => j.state.frame), range(17));
}));

test('真打包器：要从头跑的片子渲到一半停下，接着渲时从第 0 帧补过来', () => withRealBundler(async ({ setScene, build }) => {
  setScene(SPAWN_SCENE);
  process.env.MOCK_PT_DIE_AFTER = 10;
  try { await assert.rejects(() => build()); } finally { delete process.env.MOCK_PT_DIE_AFTER; }
  const { jobs } = await build();
  // 成片帧一个渲染进程：第 0–9 帧已经有了，只补跑；文字对照帧另起一个进程，也从第 0 帧补到它
  const main = jobs.slice(0, 36);
  assert.deepEqual(main.map(j => j.state.frame), range(36));
  assert.deepEqual(warmFrames(main), range(10));
  const contrast = jobs.slice(36);
  assert.equal(contrast.filter(j => j.state.hideTexts).length, 1);
  assert.deepEqual(contrast.map(j => j.state.frame), range(contrast.length));
}));
