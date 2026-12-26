// 原生 B 路线（engine/render/native.mjs）的显卡秒计量与停止收尾测试：
//   1. nativeUsageFromStats：认详细 times.ms_per_frame（每帧 wall - sink，排除 setup_s / finish_s / sound_s / 编码 sink）；
//      cached: true 或 frames: 0 报 0；缺 times、仅 APPLIED 摘要、异常/负值/sink > wall 一律返回 null（不凑数）
//   2. native.mjs 端到端（假 r3d）：
//      · 正常完成带 times.ms_per_frame → run.json 写 usage.final:true 且 --json 信封带 data.cost（扣除 setup_s/sink/封装/网页版/QA）
//      · 仅报 APPLIED（无 times）或 --at 草图帧无逐帧计时 → usage.unmetered = 'native-no-frame-timings'，省略 data.cost 并带 data.costGap
//      · r3d 渲染中途被 SIGTERM / IPC stop 中断 → 终止 r3d 进程组并确认退出，写 unmetered = 'native-interrupted-mid-render'，省略 data.cost
//      · r3d 正常完成后在后置步骤失败（如 r3d check 报 P1）→ run.json 仍保留已完成的 usage.final:true 且错误信封带 data.cost
//      · 预检 / GPU 守卫拦截（未进入 r3d 渲染）→ 不写假完整也不多报
//   node --test tests/native/usage.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { specHash } from '../../engine/native/prepare.mjs';
import { INSTALL_MARK, bundleLibName, hashSdkTree, platformKey } from '../../engine/native/runtime.mjs';
import { gpuNames, nativeUsageFromStats } from '../../engine/render/native.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/render/native.mjs', import.meta.url));
const LOCK = JSON.parse(readFileSync(new URL('../../engine/native/runtime.lock.json', import.meta.url), 'utf8'));
const ff = process.env.FFMPEG || 'ffmpeg';
const hasFFmpeg = spawnSync(ff, ['-hide_banner', '-version'], { timeout: 10000 }).status === 0
  && /libx264/.test(spawnSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10000 }).stdout);
const skip = (!hasFFmpeg && '本机没有带 libx264 的 FFmpeg') || (process.platform === 'win32' && '假运行时是 POSIX sh 脚本');
const sha = buf => createHash('sha256').update(buf).digest('hex');

const FAKE = `#!/bin/sh
cmd="$1"; shift
out=""; man=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; --manifest) man="$2"; shift 2;; *) shift;; esac; done
case "$cmd" in
  render)
    if [ -n "$BNE_TEST_HANG_FILE" ]; then
      printf '%s\\n' "$$" > "$BNE_TEST_HANG_FILE"
      exec sleep 60
    fi
    case "$out" in
      */)
        mkdir -p "$out"
        : > "\${out}frame-000000.png"
        : > "\${out}frame-000001.png"
        [ -n "$BNE_TEST_STATS_JSON" ] && printf '%s\\n' "$BNE_TEST_STATS_JSON"
        exit 0;;
      *.png)
        mkdir -p "$(dirname "$out")"
        : > "$out"
        [ -n "$BNE_TEST_STATS_JSON" ] && printf '%s\\n' "$BNE_TEST_STATS_JSON"
        exit 0;;
    esac
    "$BNE_TEST_FFMPEG" -hide_banner -loglevel error -nostdin -y -f lavfi -i "color=c=0x334455:s=1920x1080:r=24" -frames:v 24 -c:v libx264 -preset ultrafast \\
      -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv "$out" || exit 1
    [ -n "$man" ] && echo '{}' > "$man"
    [ -n "$BNE_TEST_ERROR_BEFORE_STATS" ] && printf '%s\\n' "$BNE_TEST_ERROR_BEFORE_STATS"
    [ -n "$BNE_TEST_STATS_JSON" ] && printf '%s\\n' "$BNE_TEST_STATS_JSON"
    [ -n "$BNE_TEST_ERROR_AFTER_STATS" ] && printf '%s\\n' "$BNE_TEST_ERROR_AFTER_STATS"
    [ -n "$BNE_TEST_APPLIED_LINE" ] && printf '%s\\n' "$BNE_TEST_APPLIED_LINE"
    exit 0;;
  floor|check)
    if [ -n "$BNE_TEST_CHECK_HANG_FILE" ]; then
      printf '%s\\n' "$$" > "$BNE_TEST_CHECK_HANG_FILE"
      exec sleep 60
    fi
    if [ -n "$BNE_TEST_CHECK" ]; then printf '%s' "$BNE_TEST_CHECK" > "$out"; else printf '{"passed":["ok"],"issues":[]}' > "$out"; fi
    exit "\${BNE_TEST_CHECK_CODE:-0}";;
  *) echo usage;;
esac
`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'bne-usage-'));
  const rt = join(root, 'rt', 'r3d');
  mkdirSync(join(rt, 'bin'), { recursive: true });
  mkdirSync(join(rt, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src'), { recursive: true });
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src', 'index.ts'), 'export const ok = true;\n');
  const themeBody = ':root { --brand: red; }\n';
  mkdirSync(join(rt, 'share', 'beiming_r3d', 'engine', 'cli', 'template'), { recursive: true });
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'engine', 'cli', 'template', 'theme.css'), themeBody);
  const exe = join(rt, 'bin', 'beiming-r3d');
  writeFileSync(exe, FAKE);
  chmodSync(exe, 0o755);
  const libFile = join(rt, 'bin', bundleLibName());
  writeFileSync(libFile, 'fake-bundle');
  chmodSync(libFile, 0o755);
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'VERSION'), `${LOCK.version}\n`);
  writeFileSync(join(rt, INSTALL_MARK), JSON.stringify({
    schemaVersion: 2,
    sourceDir: LOCK.sourceDir,
    sourceTree: LOCK.sourceTree,
    version: LOCK.version,
    platform: platformKey(),
    binaryName: LOCK.binaryName,
    bundleLibName: bundleLibName(),
    binarySha256: sha(readFileSync(exe)),
    bundleSha256: sha(readFileSync(libFile)),
    sdkSha256: hashSdkTree(join(rt, 'share', 'beiming_r3d', 'sdk')),
    themeSha256: sha(themeBody),
    builtAt: '2026-12-07T00:00:00.000Z',
  }, null, 2) + '\n');
  const film = join(root, 'films', 'demo');
  mkdirSync(join(film, 'media'), { recursive: true });
  const native = { entry: 'film.tsx', images: [{ to: 'sky.png', from: 'sky-src.png' }] };
  writeFileSync(join(film, 'film.json'), JSON.stringify({ route: 'b', title: '原生计量', dur: 1, fps: 24, size: [1920, 1080], native }));
  writeFileSync(join(film, 'film.tsx'), "import { staticFile } from 'beiming-r3d';\nexport const sky = staticFile('sky.png');\n");
  writeFileSync(join(film, 'media', 'sky.png'), 'not really a png');
  const specs = Object.fromEntries(['images', 'models', 'sequences', 'audio'].map(k => [k, specHash(native, k)]));
  writeFileSync(join(film, 'media', 'prepared.json'), JSON.stringify({ schemaVersion: 1, assets: { 'sky.png': sha(Buffer.from('not really a png')) }, specs }));
  spawnSync('git', ['init', '-q'], { cwd: root, timeout: 30000 });
  const env = { ...process.env, R3D_BIN: exe, BNE_TEST_FFMPEG: ff, COMFY_URL: 'http://127.0.0.1:9', BEIMING_GPU_BUSY_UTIL: '100' };
  return { root, film, env };
}

function runEntry(args, env, { ipc = false, onStart } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [ENTRY, ...args], { env, stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    onStart?.(child);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, out, err }); });
  });
}

test('nativeUsageFromStats：严格按 times.frames × (wall - sink) 计，缓存报 0，缺分段或异常一律返回 null', () => {
  assert.deepEqual(nativeUsageFromStats({
    frames: 240, setup_s: 1.5, finish_s: 0.5, sound_s: 0.2,
    times: { frames: 240, ms_per_frame: { wall: 20.5, sink: 0.5, fed: 19.5, copy: 0.4 } },
  }), { gpuSeconds: 4.8, renderedFrames: 240 });
  assert.deepEqual(nativeUsageFromStats({ cached: true, frames: 240 }), { gpuSeconds: 0, renderedFrames: 0 });
  assert.deepEqual(nativeUsageFromStats({ frames: 0, times: { frames: 0, ms_per_frame: { wall: 0, sink: 0 } } }), { gpuSeconds: 0, renderedFrames: 0 });
  for (const bad of [
    null,
    {},
    { frames: 24, fps_incl_encode: 48 },
    { frames: 24, times: { frames: 24 } },
    { frames: 24, times: { frames: 24, ms_per_frame: { wall: 10 } } },
    { frames: 24, times: { frames: 24, ms_per_frame: { wall: 10, sink: 12 } } },
    { frames: 24, times: { frames: 24, ms_per_frame: { wall: -1, sink: 0 } } },
    { frames: 24, times: { frames: 24, ms_per_frame: { wall: NaN, sink: 0 } } },
    { frames: 24, times: { frames: -1, ms_per_frame: { wall: 10, sink: 1 } } },
  ]) {
    assert.equal(nativeUsageFromStats(bad), null, `应拒绝不完整或异常统计：${JSON.stringify(bad)}`);
  }
});

test('native.mjs：带 times.ms_per_frame 时写定稿并回报 data.cost；仅 APPLIED 或 --at 无分段计时标 unmetered 与 costGap', { skip, timeout: 120000 }, async () => {
  const s = setup();
  try {
    // 1) 正常完成带 times.ms_per_frame：24 帧 × (50 - 5)ms = 1.08s
    const statsJson = JSON.stringify({
      frames: 24, fps_incl_encode: 18, setup_s: 2.0, finish_s: 0.5, video: 'h264 (openh264)',
      times: { frames: 24, ms_per_frame: { wall: 50, sink: 5, fed: 42, copy: 2 } },
    });
    const r1 = await runEntry([s.film, '--skip-qa', '--no-web', '--run-dir', join(s.root, 'run1'), '--json'], { ...s.env, BNE_TEST_STATS_JSON: statsJson });
    assert.equal(r1.code, 0, r1.err);
    const e1 = JSON.parse(r1.out);
    const rec1 = JSON.parse(readFileSync(join(s.root, 'run1', 'run.json'), 'utf8'));
    assert.deepEqual(rec1.usage, { gpuSeconds: 1.08, renderedFrames: 24, final: true });
    assert.deepEqual(e1.data.cost, { gpuSeconds: 1.08, renderedFrames: 24 });
    assert.equal(e1.data.costGap, undefined);

    // 2) 仅报 APPLIED 摘要（无 times.ms_per_frame）：不得凑数，必须标 unmetered 且省略 cost
    const r2 = await runEntry([s.film, '--skip-qa', '--no-web', '--run-dir', join(s.root, 'run2'), '--json'], {
      ...s.env, BNE_TEST_APPLIED_LINE: 'APPLIED 24 frames in 1.2s (50.0 ms a frame)',
    });
    assert.equal(r2.code, 0, r2.err);
    const e2 = JSON.parse(r2.out);
    const rec2 = JSON.parse(readFileSync(join(s.root, 'run2', 'run.json'), 'utf8'));
    assert.equal(rec2.usage.final, true);
    assert.equal(rec2.usage.unmetered, 'native-no-frame-timings');
    assert.equal(rec2.usage.gpuSeconds, null);
    assert.equal(e2.data.cost, undefined, '仅有含编码的 APPLIED 摘要时不得报 cost');
    assert.equal(e2.data.costGap, 'native-no-frame-timings');

    // 3) --at 草图帧无分段计时：同样标 unmetered 与 costGap
    const r3 = await runEntry([s.film, '--at', '0,1', '--run-dir', join(s.root, 'run3'), '--json'], s.env);
    assert.equal(r3.code, 0, r3.err);
    const e3 = JSON.parse(r3.out);
    const rec3 = JSON.parse(readFileSync(join(s.root, 'run3', 'run.json'), 'utf8'));
    assert.equal(rec3.usage.final, true);
    assert.equal(rec3.usage.unmetered, 'native-no-frame-timings');
    assert.equal(e3.data.cost, undefined);
    assert.equal(e3.data.costGap, 'native-no-frame-timings');

    // 4) r3d 已完成并交回 times.ms_per_frame，但后续 r3d check 报 P1 失败：仍保留已完成的定稿与 data.cost
    const r4 = await runEntry([s.film, '--skip-qa', '--no-web', '--run-dir', join(s.root, 'run4'), '--json'], {
      ...s.env, BNE_TEST_STATS_JSON: statsJson,
      BNE_TEST_CHECK: JSON.stringify({ passed: [], issues: [{ level: 'P1', says: '字幕裁切' }] }),
    });
    assert.equal(r4.code, 4, r4.err);
    const e4 = JSON.parse(r4.out);
    const rec4 = JSON.parse(readFileSync(join(s.root, 'run4', 'run.json'), 'utf8'));
    assert.deepEqual(rec4.usage, { gpuSeconds: 1.08, renderedFrames: 24, final: true });
    assert.deepEqual(e4.data.cost, { gpuSeconds: 1.08, renderedFrames: 24 });

    // 5) r3d 日志含 ERROR（分别在统计 JSON 之前与之后，包括紧挨着的 8 行 errorTail 窗口内）：
    //    产物仍判失败（exit 1 / native-error），但已确认的详细统计绝不得被吞掉或记成中途失测
    for (const [tag, extraEnv] of [
      ['err-before', { BNE_TEST_ERROR_BEFORE_STATS: 'ERROR: shader uniform missing' }],
      ['err-after', { BNE_TEST_ERROR_AFTER_STATS: 'ERROR: post layer warning' }],
    ]) {
      const receipt = join(s.root, `${tag}.receipt.json`);
      const rErr = await runEntry([s.film, '--skip-qa', '--no-web', '--run-dir', join(s.root, tag), '--json'], {
        ...s.env, BNE_TEST_STATS_JSON: statsJson, ...extraEnv, BEIMING_USAGE_RECEIPT: receipt,
      });
      assert.equal(rErr.code, 1, `${tag}: ${rErr.err}`);
      const eErr = JSON.parse(rErr.out);
      assert.equal(eErr.error?.code, 'failure.native-error');
      const recErr = JSON.parse(readFileSync(join(s.root, tag, 'run.json'), 'utf8'));
      assert.equal(recErr.status, 'failed');
      assert.deepEqual(recErr.usage, { gpuSeconds: 1.08, renderedFrames: 24, final: true }, `${tag} 统计被吞：${JSON.stringify(recErr.usage)}`);
      assert.deepEqual(eErr.data?.cost, { gpuSeconds: 1.08, renderedFrames: 24 }, `${tag} 错误信封缺 cost：${rErr.out}`);
      assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')).cost, { gpuSeconds: 1.08, renderedFrames: 24 });
    }
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('native.mjs：r3d 渲染中途与渲染完成后收到取消信号，均终止子进程、写定稿并在信号信封与独立回执带出用量或缺口', { skip, timeout: 60000 }, async () => {
  const s = setup();
  const hangFile = join(s.root, 'r3d.pid');
  const runDir = join(s.root, 'run-stop');
  const receiptMid = join(s.root, 'mid.receipt.json');
  const checkHangFile = join(s.root, 'check.pid');
  const runDirAfter = join(s.root, 'run-stop-after');
  const receiptAfter = join(s.root, 'after.receipt.json');
  try {
    // 1) r3d 渲染中途收到 IPC stop：信号信封与独立回执必须带出 costGap='native-interrupted-mid-render' 与 runJson
    let raeaPid = null;
    const r = await runEntry([s.film, '--skip-qa', '--no-web', '--run-dir', runDir, '--json'], {
      ...s.env, BNE_TEST_HANG_FILE: hangFile, BEIMING_USAGE_RECEIPT: receiptMid,
    }, {
      ipc: true,
      onStart: child => {
        const poll = setInterval(() => {
          if (!existsSync(hangFile)) return;
          clearInterval(poll);
          raeaPid = Number(readFileSync(hangFile, 'utf8').trim());
          child.send({ type: 'stop' });
        }, 50);
      },
    });
    assert.equal(r.code, 143, r.err);
    assert.ok(raeaPid > 0, '假 r3d 未启动');
    let alive = false;
    try { process.kill(raeaPid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    assert.equal(alive, false, 'r3d 子进程必须已退出');
    const rec = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    assert.equal(rec.error?.code, 'interrupted');
    assert.equal(rec.usage.final, true);
    assert.equal(rec.usage.unmetered, 'native-interrupted-mid-render');
    assert.equal(rec.usage.gpuSeconds, null);
    const envMid = JSON.parse(r.out);
    assert.equal(envMid.exitCode, 143);
    assert.equal(envMid.data?.costGap, 'native-interrupted-mid-render', `中途取消信封应带 costGap：${r.out}`);
    assert.ok(envMid.runJson, `取消信封应带 runJson：${r.out}`);
    const rcMid = JSON.parse(readFileSync(receiptMid, 'utf8'));
    assert.equal(rcMid.final, true);
    assert.equal(rcMid.costGap, 'native-interrupted-mid-render');

    // 2) r3d 已返回详细统计，在后续步骤（r3d check 阻塞中）收到 IPC stop（跨平台 Windows/POSIX 统一优雅收尾）：
    //    r3d 完成后先落盘 final:false 快照 partialCost，收到 stop 后信号信封与独立回执带出已确认的 final:true data.cost
    const statsJson = JSON.stringify({
      frames: 24, setup_s: 1.0, finish_s: 0.2,
      times: { frames: 24, ms_per_frame: { wall: 50, sink: 5 } },
    });
    let snapshotBeforeStop = null;
    const rAfter = await runEntry([s.film, '--skip-qa', '--no-web', '--run-dir', runDirAfter, '--json'], {
      ...s.env, BNE_TEST_STATS_JSON: statsJson, BNE_TEST_CHECK_HANG_FILE: checkHangFile, BEIMING_USAGE_RECEIPT: receiptAfter,
    }, {
      ipc: true,
      onStart: child => {
        const poll = setInterval(() => {
          if (!existsSync(checkHangFile)) return;
          clearInterval(poll);
          try { snapshotBeforeStop = JSON.parse(readFileSync(receiptAfter, 'utf8')); } catch { /* 读取失败时保留 null，交由后续断言 */ }
          child.send({ type: 'stop' });
        }, 50);
      },
    });
    assert.equal(rAfter.code, 143, rAfter.err);
    assert.equal(snapshotBeforeStop?.final, false, 'r3d 完成后进入后续步骤前应先落盘 final:false 快照');
    assert.deepEqual(snapshotBeforeStop?.partialCost, { gpuSeconds: 1.08, renderedFrames: 24 }, '快照必须先保全已核验 partialCost 防强杀丢账');
    const recAfter = JSON.parse(readFileSync(join(runDirAfter, 'run.json'), 'utf8'));
    assert.deepEqual(recAfter.usage, { gpuSeconds: 1.08, renderedFrames: 24, final: true });
    const envAfter = JSON.parse(rAfter.out);
    assert.equal(envAfter.exitCode, 143);
    assert.deepEqual(envAfter.data?.cost, { gpuSeconds: 1.08, renderedFrames: 24 }, `封装/检查阶段取消信封绝不得丢失已定稿 cost：${rAfter.out}`);
    assert.ok(envAfter.runJson);
    const rcAfter = JSON.parse(readFileSync(receiptAfter, 'utf8'));
    assert.equal(rcAfter.final, true);
    assert.deepEqual(rcAfter.cost, { gpuSeconds: 1.08, renderedFrames: 24 });
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

// 没装英伟达驱动的机器上 nvidia-smi 不存在，runQuick 会抛错；AMD、Intel 显卡照样要记进 run.json，否则终渲被记成 blocked
test('gpuNames：没有 nvidia-smi 时接着问系统', () => {
  const answers = {
    powershell: 'AMD Radeon RX 7650 GRE\r\n',
    lspci: '00:1f.0 ISA bridge: Intel Corporation\n03:00.0 VGA compatible controller: AMD Navi 33\n',
  };
  const run = cmd => {
    if (!(cmd in answers)) throw new Error(`找不到 ${cmd}`);
    return { status: 0, stdout: answers[cmd] };
  };
  assert.deepEqual(gpuNames({ platform: 'win32', run }), ['AMD Radeon RX 7650 GRE']);
  assert.deepEqual(gpuNames({ platform: 'linux', run }), ['AMD Navi 33']);
});

test('gpuNames：powershell 与 lspci 非零退出码不把报错当显卡名，且 Windows 保留 PCI* 过滤', () => {
  const calls = [];
  const failRun = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'nvidia-smi') throw new Error('no nvidia-smi');
    if (cmd === 'powershell') return { status: 1, stdout: 'Get-CimInstance : Access denied\r\n' };
    if (cmd === 'lspci') return { status: 2, stdout: '03:00.0 VGA compatible controller: ERROR TEXT\n' };
    return { status: 1, stdout: '' };
  };
  assert.deepEqual(gpuNames({ platform: 'win32', run: failRun }), []);
  assert.deepEqual(gpuNames({ platform: 'linux', run: failRun }), []);
  const psCall = calls.find(([cmd]) => cmd === 'powershell');
  assert.ok(psCall, 'win32 回退必须调用 powershell');
  assert.match(psCall[1].join(' '), /PNPDeviceID -like 'PCI\*'/, 'Windows 查询必须过滤非 PCI 虚拟显示器');
});
