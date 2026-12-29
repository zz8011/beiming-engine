// B 路线出片入口的预检（engine/render/native.mjs --check-only，不启动 GPU）：用带合法 .beiming-runtime.json 的假原生运行时
// 在临时 git 仓库里造一部最小作品，核对预检的几条拒绝路径：
//   · 作品不在 git 工作树里 → exit 3（原生运行时会以 outside … project's folder 拒绝，入口提前说清楚）
//   · 素材在 prepare 之后被改过 → exit 4（contract.asset-hash）
//   · film.json 的素材清单在 prepare 之后改过（例如改了 edge 参数没重新准备）→ exit 4（contract.stale-assets），提示重做哪一类
//   · 都对 → exit 0，信封 data 里有运行时版本与交付档位
//   · 出片途中收到 SIGINT → exit 130，--json 只输出一个信封，run.json 记 interrupted，假运行时子进程被整组终止（不留残留）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { glbHint, specHash } from '../../engine/native/prepare.mjs';
import { ENTRY, LOCK, hasFFmpeg, setup } from './fixtures/fake-runtime.mjs';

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

test('画面代码里的素材名写错了：说名字不在清单里，不叫人重新准备', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, async () => {
  const s = setup();
  try {
    writeFileSync(join(s.film, 'film.tsx'), "import { staticFile } from 'beiming-r3d';\nexport const sky = staticFile('skyy.png');\n");
    const r = s.run(), { error } = envOf(r);
    assert.equal(r.status, 4, r.stderr);
    assert.match(error.message, /skyy\.png 不在 film\.json 的素材清单里/);
    assert.match(error.hint, /改代码/);
  } finally { await fsRetryRm(s.root, { recursive: true, force: true }); }
});

test('外部模型太大、用了没放行的扩展：提示里给出能直接贴的写法，原来写的 validate 留着', () => {
  const m = { to: 'tree.glb', from: 'assets/tree.glb', validate: { animated: true } };
  assert.match(glbHint(m, '文件 80861148 字节，超过上限 20000000'), /tree\.glb 这一条加 "validate": \{"animated":true,"maxBytes":100000000\}/);
  assert.match(glbHint(m, '用了必需扩展 KHR_texture_transform（原生端不保证支持压缩 / 厂商扩展）'), /"allowExtensions":\["KHR_texture_transform"\]/);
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
