// B 路线出片入口的预检（engine/render/native.mjs --check-only，不启动 GPU）：用带合法 .beiming-runtime.json 的假原生运行时
// 在临时 git 仓库里造一部最小作品，核对预检的几条拒绝路径：
//   · 作品不在 git 工作树里 → exit 3（原生运行时会以 outside … project's folder 拒绝，入口提前说清楚）
//   · 素材在 prepare 之后被改过 → exit 4（contract.asset-hash）
//   · film.json 的素材清单在 prepare 之后改过（例如改了 edge 参数没重新准备）→ exit 4（contract.stale-assets），提示重做哪一类
//   · 都对 → exit 0，信封 data 里有运行时版本与交付档位
//   · 出片途中收到 SIGINT → exit 130，--json 只输出一个信封，run.json 记 interrupted，假运行时子进程被整组终止（不留残留）
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { specHash } from '../../engine/native/prepare.mjs';
import { INSTALL_MARK, bundleLibName, hashSdkTree, platformKey } from '../../engine/native/runtime.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/render/native.mjs', import.meta.url));
const LOCK = JSON.parse(readFileSync(new URL('../../engine/native/runtime.lock.json', import.meta.url), 'utf8'));
const ff = process.env.FFMPEG || 'ffmpeg';
const hasFFmpeg = spawnSync(ff, ['-hide_banner', '-version'], { timeout: 10000 }).status === 0 && /libx264/.test(spawnSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10000 }).stdout);
const sha = buf => createHash('sha256').update(buf).digest('hex');

function setup({ git = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bne-pre-'));
  const rt = join(root, 'rt', 'r3d');
  mkdirSync(join(rt, 'bin'), { recursive: true });
  mkdirSync(join(rt, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src'), { recursive: true });
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src', 'index.ts'), 'export const ok = true;\n');
  const themeBody = ':root { --brand: red; }\n';
  mkdirSync(join(rt, 'share', 'beiming_r3d', 'engine', 'cli', 'template'), { recursive: true });
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'engine', 'cli', 'template', 'theme.css'), themeBody);
  const exe = join(rt, 'bin', process.platform === 'win32' ? 'beiming-r3d.cmd' : 'beiming-r3d');
  // 假运行时：render 子命令睡 30 秒（模拟长渲染，供中断测试），其余打印 usage
  writeFileSync(exe, process.platform === 'win32' ? '@echo usage\r\n' : '#!/bin/sh\nif [ "$1" = render ]; then echo "$$" > "$BNE_TEST_PIDFILE"; exec sleep 30; fi\necho usage\n');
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
  writeFileSync(join(film, 'film.json'), JSON.stringify({ route: 'b', title: '预检', dur: 1, fps: 24, size: [1920, 1080], native }));
  writeFileSync(join(film, 'film.tsx'), "import { staticFile } from 'beiming-r3d';\nexport const sky = staticFile('sky.png');\n");
  writeFileSync(join(film, 'media', 'sky.png'), 'not really a png');
  const prepared = { schemaVersion: 1, assets: { 'sky.png': sha(Buffer.from('not really a png')) }, specs: { images: specHash(native, 'images'), models: specHash(native, 'models'), sequences: specHash(native, 'sequences'), audio: specHash(native, 'audio') } };
  writeFileSync(join(film, 'media', 'prepared.json'), JSON.stringify(prepared));
  if (git) spawnSync('git', ['init', '-q'], { cwd: root, timeout: 30000 });
  const env = { ...process.env, R3D_BIN: exe };
  const run = () => spawnSync(process.execPath, [ENTRY, film, '--check-only', '--json'], { encoding: 'utf8', env, timeout: 60000 });
  return { root, film, run, env };
}
const envOf = r => JSON.parse(r.stdout);

test('预检通过：exit 0，信封里有运行时版本、档位与帧数', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, () => {
  const s = setup();
  try {
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    const e = envOf(r);
    assert.equal(e.data.runtime.version, LOCK.version);
    assert.equal(e.data.runtime.sourceTree, LOCK.sourceTree);
    assert.equal(e.data.runtime.verified, true);
    assert.equal(e.data.profile, 'web-1080p24');
    assert.equal(e.data.frames, 24);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('作品不在 git 工作树里：exit 3（env.not-worktree）', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, () => {
  const s = setup({ git: false });
  try {
    const r = s.run();
    if (spawnSync('git', ['-C', s.film, 'rev-parse', '--show-toplevel'], { timeout: 10000 }).status === 0) return;   // 临时目录本身在某个 git 工作树里时无法构造这个场景
    assert.equal(r.status, 3, r.stderr);
    assert.equal(envOf(r).error.code, 'env.not-worktree');
    assert.match(envOf(r).error.hint, /git/);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('素材在 prepare 之后被改过：exit 4（contract.asset-hash）', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, () => {
  const s = setup();
  try {
    writeFileSync(join(s.film, 'media', 'sky.png'), 'changed');
    const r = s.run();
    assert.equal(r.status, 4, r.stderr);
    assert.equal(envOf(r).error.code, 'contract.asset-hash');
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('素材清单在 prepare 之后改过（改了 edge 没重做）：exit 4（contract.stale-assets），提示 --only 那一类', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, () => {
  const s = setup();
  try {
    const j = JSON.parse(readFileSync(join(s.film, 'film.json'), 'utf8'));
    j.native.images[0].edge = { left: 0.2, round: 1 };
    writeFileSync(join(s.film, 'film.json'), JSON.stringify(j));
    const r = s.run();
    assert.equal(r.status, 4, r.stderr);
    const e = envOf(r);
    assert.equal(e.error.code, 'contract.stale-assets');
    assert.match(e.error.hint, /--only images/);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('film check：素材准备以后又改了清单，说成作品的毛病，写明原因和要敲的命令，不说缺环境', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, async () => {
  const s = setup();
  try {
    const f = join(s.film, 'film.json'), film = JSON.parse(readFileSync(f, 'utf8'));
    film.native.images[0].edge = { left: 0.2 };
    writeFileSync(f, JSON.stringify(film));
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../tools/film/cli.mjs', import.meta.url)), 'check', s.film, '--json'], { encoding: 'utf8', env: s.env, timeout: 60000 });
    const native = envOf(r).data.checks.find(c => c.id === 'native');
    assert.equal(native.status, 'fail', r.stderr);
    assert.match(native.message, /素材清单（images）在 prepare 之后改过/);
    assert.match(native.hint, /beiming b prepare .* --only images（film build 会自动做）/);
  } finally { await fsRetryRm(s.root, { recursive: true, force: true }); }
});

test('specHash：键的顺序不影响指纹，内容变了指纹就变', () => {
  assert.equal(specHash({ images: [{ to: 'a', from: 'b' }] }, 'images'), specHash({ images: [{ from: 'b', to: 'a' }] }, 'images'));
  assert.notEqual(specHash({ images: [{ to: 'a', edge: { left: 0.1 } }] }, 'images'), specHash({ images: [{ to: 'a', edge: { left: 0.2 } }] }, 'images'));
  assert.equal(specHash({}, 'audio'), specHash({ audio: null }, 'audio'));
});

test('出片途中收到 SIGINT：exit 130、单个信封、run.json 记 interrupted、运行时子进程被终止', { skip: (!hasFFmpeg && '本机没有带 libx264 的 FFmpeg') || (process.platform === 'win32' && 'Windows 没有 POSIX 信号') }, async () => {
  const s = setup();
  try {
    const pidFile = join(s.root, 'child.pid');
    const child = spawn(process.execPath, [ENTRY, s.film, '--run-id', 'sig', '--json'], { env: { ...s.env, BNE_TEST_PIDFILE: pidFile, COMFY_URL: 'http://127.0.0.1:9', BEIMING_GPU_BUSY_UTIL: '100' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const closed = new Promise(r => child.on('close', c => r(c)));
    for (let i = 0; i < 200 && child.exitCode === null; i++) { try { readFileSync(pidFile); break; } catch { await new Promise(r => setTimeout(r, 50)); } }
    if (child.exitCode === null) child.kill('SIGINT');
    const code = await closed;
    assert.equal(code, 130, err);
    const env = JSON.parse(out);
    assert.equal(env.exitCode, 130);
    assert.equal(env.error.code, 'signal.sigint');
    const record = JSON.parse(readFileSync(join(s.film, 'out', 'sig', 'run.json'), 'utf8'));
    assert.equal(record.status, 'failed');
    assert.equal(record.error.code, 'interrupted');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) { try { process.kill(pid, 0); await new Promise(r => setTimeout(r, 50)); } catch { alive = false; } }
    assert.equal(alive, false, '假运行时子进程要被终止');
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});
