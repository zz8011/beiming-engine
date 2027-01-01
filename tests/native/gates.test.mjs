// B 路线出片入口的两道闸（engine/render/native.mjs，审查要求的回归）：用带合法 .beiming-runtime.json 的假原生运行时（sh 脚本）在临时 git 仓库里跑
//   · GPU 守卫：ComfyUI 队列有任务时，草图帧（--at）也 exit 5（busy.comfy），而且不建运行目录
//   · 运行时自带的成片检查：floor 写出 P1 问题 → exit 4（contract.r3d-check），run.json 的 checks.r3dCheck.ok = false
//   · 运行目录建好之后的失败：--json 信封照样给出 runJson 与已经产出的文件（编排器据此找 run.json、成片与日志）
// 假运行时的 render 用 FFmpeg 造一段 1 秒的纯色 H.264（BT.709 有限范围），floor 按环境变量写出结果；不启动 GPU、不需要真的运行时。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { specHash } from '../../engine/native/prepare.mjs';
import { INSTALL_MARK, bundleLibName, hashSdkTree, platformKey } from '../../engine/native/runtime.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/render/native.mjs', import.meta.url));
const LOCK = JSON.parse(readFileSync(new URL('../../engine/native/runtime.lock.json', import.meta.url), 'utf8'));
const ff = process.env.FFMPEG || 'ffmpeg';
const hasFFmpeg = spawnSync(ff, ['-hide_banner', '-version'], { timeout: 10000 }).status === 0 && /libx264/.test(spawnSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10000 }).stdout);
const skip = (!hasFFmpeg && '本机没有带 libx264 的 FFmpeg') || (process.platform === 'win32' && '假运行时是 sh 脚本');
const sha = buf => createHash('sha256').update(buf).digest('hex');

// 假运行时：render 按 -o 写一段 1920×1080、24 帧的纯色视频（BNE_TEST_RENDER_FAIL 时报 ERROR 并 exit 1）；floor 写 BNE_TEST_CHECK 给的 JSON
const FAKE = `#!/bin/sh
cmd="$1"; shift
out=""; man=""; q=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; --manifest) man="$2"; shift 2;; --quality) q="$2"; shift 2;; *) shift;; esac; done
case "$cmd" in
  render)
    if [ -n "$BNE_TEST_ENV_OUT" ]; then printf '%s:%s:%s:%s\n' "$BEIMING_R3D_AUDIO_MUTE" "$BEIMING_R3D_GOAL_RENDER" "\${BEIMING_R3D_HOME:-UNSET}" "\${BEIMING_R3D_NO_TREE:-UNSET}" > "$BNE_TEST_ENV_OUT"; fi
    if [ -n "$BNE_TEST_ENC_OUT" ]; then printf '%s:%s:%s\n' "$BEIMING_R3D_MEDIA" "$q" "\${PATH%%:*}" > "$BNE_TEST_ENC_OUT"; fi
    if [ -n "$BNE_TEST_RENDER_FAIL" ]; then echo "ERROR shader: 测试用的编译失败" >&2; exit 1; fi
    "$BNE_TEST_FFMPEG" -hide_banner -loglevel error -nostdin -y -f lavfi -i "color=c=0x334455:s=1920x1080:r=24" -frames:v 24 -c:v libx264 -preset ultrafast \\
      -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv "$out" || exit 1
    [ -n "$man" ] && echo '{}' > "$man"
    exit 0;;
  floor|check) printf '%s' "$BNE_TEST_CHECK" > "$out"; exit "\${BNE_TEST_FLOOR_EXIT:-0}";;
  *)
    if [ -n "$BNE_TEST_HELP_ENV_OUT" ]; then printf '%s:%s\n' "\${BEIMING_R3D_HOME:-UNSET}" "\${BEIMING_R3D_NO_TREE:-UNSET}" > "$BNE_TEST_HELP_ENV_OUT"; fi
    echo usage;;
esac
`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'bne-gates-'));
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
  const film = join(root, 'films', 'gate');
  mkdirSync(join(film, 'media'), { recursive: true });
  const native = { entry: 'film.tsx', images: [{ to: 'sky.png', from: 'sky-src.png' }] };
  writeFileSync(join(film, 'film.json'), JSON.stringify({ route: 'b', title: '闸门', dur: 1, fps: 24, size: [1920, 1080], native }));
  writeFileSync(join(film, 'film.tsx'), "import { staticFile } from 'beiming-r3d';\nexport const sky = staticFile('sky.png');\n");
  writeFileSync(join(film, 'media', 'sky.png'), 'not really a png');
  const specs = Object.fromEntries(['images', 'models', 'sequences', 'audio'].map(k => [k, specHash(native, k)]));
  writeFileSync(join(film, 'media', 'prepared.json'), JSON.stringify({ schemaVersion: 1, assets: { 'sky.png': sha(Buffer.from('not really a png')) }, specs }));
  spawnSync('git', ['init', '-q'], { cwd: root, timeout: 30000 });
  // COMFY_URL 指向关着的端口：开发机上真有 ComfyUI 在跑时也不受影响；BEIMING_GPU_BUSY_UTIL=100 避免桌面显卡占用干扰不启动 GPU 的假运行时测试
  const env = { ...process.env, R3D_BIN: exe, BNE_TEST_FFMPEG: ff, COMFY_URL: 'http://127.0.0.1:9', BEIMING_GPU_BUSY_UTIL: '100' };
  delete env.BEIMING_R3D_AUDIO_MUTE;
  delete env.BEIMING_R3D_GOAL_RENDER;
  return { root, film, env };
}

// 异步跑入口（同一进程里起了 HTTP 服务时不能用 spawnSync：会把事件循环卡住）
function runEntry(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [ENTRY, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

test('GPU 守卫：ComfyUI 队列有任务时草图帧（--at）也 exit 5（busy.comfy），不建运行目录', { skip }, async () => {
  const s = setup();
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/queue' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ queue_running: [[1, 'job']], queue_pending: [] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runEntry([s.film, '--at', '0,1', '--json'], { ...s.env, COMFY_URL: `http://127.0.0.1:${server.address().port}` });
    assert.equal(r.code, 5, r.err);
    const e = JSON.parse(r.out);
    assert.equal(e.error.code, 'busy.comfy');
    assert.match(e.error.hint, /从不终止别人的任务/);
    assert.equal(e.runJson, null);
    assert.equal(existsSync(join(s.film, 'out')), false, '守卫拦下时不建运行目录');
  } finally {
    await new Promise(r => server.close(r));
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('成片检查有 P1 问题：exit 4，run.json 记 checks.r3dCheck.ok = false；信封给出 runJson 与已产出的成片', { skip }, async () => {
  const s = setup();
  try {
    const check = { passed: ['响度'], issues: [{ p: 'P1', says: '字幕被裁切（测试）', at: 0.5 }] };
    const r = await runEntry([s.film, '--run-id', 'p1', '--json'], { ...s.env, BNE_TEST_CHECK: JSON.stringify(check) });
    assert.equal(r.code, 4, r.err);
    const e = JSON.parse(r.out);
    assert.equal(e.error.code, 'contract.r3d-check');
    const runJson = join(s.film, 'out', 'p1', 'run.json');
    assert.equal(e.runJson, runJson, '运行目录在仓库外时信封写绝对路径');
    const record = JSON.parse(readFileSync(runJson, 'utf8'));
    assert.equal(record.status, 'failed');
    assert.equal(record.error.code, 'contract.r3d-check');
    assert.equal(record.checks.r3dCheck.ok, false);
    assert.deepEqual(record.checks.r3dCheck.issues, check.issues);
    const kinds = e.outputs.map(o => o.kind);
    for (const k of ['master', 'web', 'run-json', 'r3d-check', 'contact-sheet', 'player', 'log']) assert.ok(kinds.includes(k), `信封 outputs 缺 ${k}：${kinds.join('、')}`);
    assert.equal(e.outputs.find(o => o.kind === 'master').sha256, record.outputs.master.sha256);
    assert.equal(existsSync(join(s.film, 'out', 'latest')), false, '失败的运行不更新 out/latest');
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('成片检查（0.1.4 findings 格式）：findings 含 level=error → exit 4；仅 level=warn 时不拦截', { skip }, async () => {
  const s = setup();
  try {
    const failCheck = { file: 'web.mp4', fps: 24, passed: ['frozen'], findings: [{ check: 'clipped', level: 'error', frames: [22, 50], says: '字幕超出画框（0.1.4 格式）' }] };
    const r = await runEntry([s.film, '--run-id', 'f014-err', '--json'], { ...s.env, BNE_TEST_CHECK: JSON.stringify(failCheck) });
    assert.equal(r.code, 4, r.err);
    const e = JSON.parse(r.out);
    assert.equal(e.error.code, 'contract.r3d-check');
    assert.match(e.error.message, /严重问题 1 项：字幕超出画框（0\.1\.4 格式）（帧 22–50）$/);
    const record = JSON.parse(readFileSync(join(s.film, 'out', 'f014-err', 'run.json'), 'utf8'));
    assert.equal(record.checks.r3dCheck.ok, false);
    assert.deepEqual(record.checks.r3dCheck.issues, failCheck.findings);

    const envOut = join(s.root, 'env.txt');
    const helpEnvOut = join(s.root, 'help-env.txt');
    const chk = await runEntry([s.film, '--check-only', '--json'], { ...s.env, BEIMING_R3D_HOME: '/evil/home', BNE_TEST_HELP_ENV_OUT: helpEnvOut });
    assert.equal(chk.code, 0, chk.err);
    assert.equal(readFileSync(helpEnvOut, 'utf8').trim(), 'UNSET:1', 'native.mjs --check-only 必须清除 BEIMING_R3D_HOME 并设 BEIMING_R3D_NO_TREE=1');
    const warnCheck = { file: 'web.mp4', fps: 24, passed: ['clipped'], findings: [{ check: 'reading', level: 'warn', frames: [0, 10], says: '停留偏短（提示）' }] };
    const ok = await runEntry([s.film, '--run-id', 'f014-warn', '--skip-qa', '--json'], { ...s.env, BEIMING_R3D_HOME: '/evil/home', BNE_TEST_CHECK: JSON.stringify(warnCheck), BNE_TEST_ENV_OUT: envOut });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(readFileSync(envOut, 'utf8').trim(), '1:0:UNSET:1', 'native.mjs 渲染时必须清除 BEIMING_R3D_HOME 并注入 BEIMING_R3D_NO_TREE=1、BEIMING_R3D_AUDIO_MUTE=1 与 BEIMING_R3D_GOAL_RENDER=0');
    const okRec = JSON.parse(readFileSync(join(s.film, 'out', 'f014-warn', 'run.json'), 'utf8'));
    assert.equal(okRec.checks.r3dCheck.ok, true);
    assert.deepEqual(okRec.checks.r3dCheck.issues, warnCheck.findings);

    // 停住不动由机器 QA 的 visual.freeze 判（它认 qa.intentional），运行时这一条不拦
    const still = { check: 'frozen', level: 'error', frames: [2, 3], says: 'nothing changes for 3.6 s' };
    const held = await runEntry([s.film, '--run-id', 'held', '--skip-qa', '--json'], { ...s.env, BNE_TEST_FLOOR_EXIT: '1', BNE_TEST_CHECK: JSON.stringify({ findings: [still] }) });
    assert.equal(held.code, 0, held.err);
    const both = await runEntry([s.film, '--run-id', 'both', '--skip-qa', '--json'], { ...s.env, BNE_TEST_FLOOR_EXIT: '1', BNE_TEST_CHECK: JSON.stringify({ findings: [still, failCheck.findings[0]] }) });
    assert.match(JSON.parse(both.out).error.message, /严重问题 1 项：字幕超出画框/);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('原生渲染失败（运行时报 ERROR、exit 1）：exit 1，信封仍给出 runJson 与 render.log', { skip }, async () => {
  const s = setup();
  try {
    const r = await runEntry([s.film, '--run-id', 'boom', '--json'], { ...s.env, BNE_TEST_RENDER_FAIL: '1' });
    assert.equal(r.code, 1, r.err);
    const e = JSON.parse(r.out);
    assert.equal(e.error.code, 'failure.native-render');
    assert.match(e.error.message, /测试用的编译失败/);
    assert.equal(e.runJson, join(s.film, 'out', 'boom', 'run.json'));
    assert.deepEqual(e.outputs.map(o => o.kind).sort(), ['log', 'run-json']);
    assert.equal(JSON.parse(readFileSync(e.runJson, 'utf8')).status, 'failed');
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('原生出片一律交给 FFmpeg 压：母版 CRF 14，换不回自带编码器，FFMPEG 指到别处时渲染程序用的是同一个', { skip }, async () => {
  const s = setup();
  try {
    const encOut = join(s.root, 'enc.txt');
    const bin = join(s.root, 'ffbin');
    mkdirSync(bin);
    const real = spawnSync('sh', ['-c', `command -v "${ff}"`], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(real, join(bin, 'ffmpeg'));
    const r = await runEntry([s.film, '--run-id', 'enc', '--skip-qa', '--json'], { ...s.env, BEIMING_R3D_MEDIA: 'soft', FFMPEG: join(bin, 'ffmpeg'), BNE_TEST_CHECK: '{"findings":[]}', BNE_TEST_ENC_OUT: encOut });
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(encOut, 'utf8').trim(), `ffmpeg:0.8:${bin}`);
  } finally { await fsRetryRm(s.root, { recursive: true, force: true }); }
});
