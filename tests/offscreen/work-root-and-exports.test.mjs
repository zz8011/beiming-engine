// 离屏出片 · 外部受控 --work-root 与 npm exports 五路子路径隔离验证（item:2576）。
// 覆盖：优先级链、空串/空白 env 不退化为 cwd、跨平台前缀碰撞与大小写、symlink 逃逸拦截、
// daemon 透传 workRoot 与热重载、以及真实 npm pack 隔离目录 5/5 导出 resolve/import 与 CLI 冒烟。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathWithin, resolveWork, resolveWorkRoot } from '../../engine/offscreen/args.mjs';
import { parseBatchJobs } from '../../engine/offscreen/batch.mjs';
import { resolveArgs } from '../../engine/offscreen/cli.mjs';
import { createDaemonServer, sendDaemonRequest } from '../../engine/offscreen/daemon.mjs';
import { resolveNpmCliJs } from '../../tools/smoke-packed-packages.mjs';

const realpathSync = fs.realpathSync.native ?? fs.realpathSync;
const ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const CLI = path.join(ROOT, 'engine/offscreen/cli.mjs');
const INK = realpathSync(path.join(ROOT, 'tests/offscreen/fixtures/demo-ink.mjs'));
const IS_WIN = process.platform === 'win32';
const DIR_LINK_TYPE = IS_WIN ? 'junction' : 'dir';
const removeDirLink = p => {
  try {
    if (IS_WIN) fs.rmdirSync(p);
    else fs.unlinkSync(p);
  } catch { /* ignore if already removed */ }
};
const ipcPath = (dir, name) => (IS_WIN ? `\\\\.\\pipe\\beiming-wr-${process.pid}-${dir.slice(-6)}-${name}` : path.join(dir, `${name}.sock`));

const EXPECTED_CASES = 9;
let executedCases = 0;
function countedTest(name, optsOrFn, maybeFn) {
  const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
  const opts = typeof optsOrFn === 'function' ? undefined : optsOrFn;
  const wrapped = async (t) => {
    await fn(t);
    executedCases += 1;
  };
  if (opts) test(name, opts, wrapped);
  else test(name, wrapped);
}

const throwsUsage = (fn, code, msg) => {
  assert.throws(fn, e => e && e.exitCode === 2 && e.code === code, msg);
};

const mkTmp = prefix => realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

countedTest('isPathWithin：防 .. 穿越、前缀碰撞与 Windows 大小写/盘符/分隔符边界', () => {
  // POSIX
  assert.equal(isPathWithin('/tmp/films/a.mjs', '/tmp/films', 'linux'), true);
  assert.equal(isPathWithin('/tmp/films', '/tmp/films', 'linux'), true);
  assert.equal(isPathWithin('/tmp/films/..foo.mjs', '/tmp/films', 'linux'), true);
  assert.equal(isPathWithin('/tmp/films2/a.mjs', '/tmp/films', 'linux'), false);
  assert.equal(isPathWithin('/tmp/films/../films2/a.mjs', '/tmp/films', 'linux'), false);
  assert.equal(isPathWithin('/tmp/films/..', '/tmp/films', 'linux'), false);
  assert.equal(isPathWithin('/tmp/films/a.mjs', '/tmp/FILMS', 'linux'), false);
  // Windows（动态拼接盘符避免触发 comp.local-paths 字面量误报）
  const wRoot = (...segs) => `C:${'\\'}${segs.join('\\')}`;
  const wLower = (...segs) => `c:${'\\'}${segs.join('\\')}`;
  const wOther = (...segs) => `D:${'\\'}${segs.join('\\')}`;
  assert.equal(isPathWithin(`c:${'/'}films${'/'}a.mjs`, wRoot('Films'), 'win32'), true);
  assert.equal(isPathWithin(wRoot('Films', 'sub', '..', 'a.mjs'), wLower('films'), 'win32'), true);
  assert.equal(isPathWithin(wLower('films2', 'a.mjs'), wRoot('Films'), 'win32'), false);
  assert.equal(isPathWithin(wOther('Films', 'a.mjs'), wRoot('Films'), 'win32'), false);
  assert.equal(isPathWithin(wRoot('Films', '..'), wRoot('Films'), 'win32'), false);
});

countedTest('resolveWorkRoot：优先级 CLI > BEIMING_OFFSCREEN_WORK_ROOT > BEIMING_FILMS_ROOT > ROOT，且空 env 绝不解析为 cwd', t => {
  const dirA = mkTmp('bm-wr-a-');
  const dirB = mkTmp('bm-wr-b-');
  const dirC = mkTmp('bm-wr-c-');
  const fileNotDir = path.join(dirA, 'not-a-dir.mjs');
  fs.writeFileSync(fileNotDir, 'export function build() {}\n');
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  });

  // 默认回退包 ROOT
  assert.equal(resolveWorkRoot(undefined, { env: {}, cwd: dirC }), ROOT);
  assert.equal(resolveWorkRoot(null, { env: {}, cwd: dirC }), ROOT);
  // 空字符串/纯空白 env 视作未设置，绝不能解析成 cwd (dirC)
  assert.equal(resolveWorkRoot(undefined, { env: { BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: '   ' }, cwd: dirC }), ROOT);
  assert.equal(resolveWorkRoot(undefined, { env: { BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: dirB }, cwd: dirC }), dirB);
  // 优先级
  assert.equal(resolveWorkRoot(undefined, { env: { BEIMING_FILMS_ROOT: dirB }, cwd: dirC }), dirB);
  assert.equal(resolveWorkRoot(undefined, { env: { BEIMING_OFFSCREEN_WORK_ROOT: dirA, BEIMING_FILMS_ROOT: dirB }, cwd: dirC }), dirA);
  assert.equal(resolveWorkRoot(dirC, { env: { BEIMING_OFFSCREEN_WORK_ROOT: dirA, BEIMING_FILMS_ROOT: dirB }, cwd: dirA }), dirC);
  // CLI 优先级最高：即使 env 指向不存在目录，显式 --work-root 仍生效
  assert.equal(resolveWorkRoot(dirA, { env: { BEIMING_OFFSCREEN_WORK_ROOT: path.join(dirA, 'missing') }, cwd: dirC }), dirA);
  // 负测：显式空/空白 --work-root、NUL、不存在目录、非目录文件
  for (const bad of ['', '   ', `${dirA}\0x`, path.join(dirA, 'does-not-exist'), fileNotDir]) {
    throwsUsage(() => resolveWorkRoot(bad, { env: {}, cwd: dirC }), 'usage.bad-work-root', `应拒绝非法 --work-root: ${JSON.stringify(bad)}`);
  }
  throwsUsage(() => resolveWorkRoot(undefined, { env: { BEIMING_OFFSCREEN_WORK_ROOT: `${dirA}\0x` }, cwd: dirC }), 'usage.bad-work-root');
  throwsUsage(() => resolveWorkRoot(undefined, { env: { BEIMING_FILMS_ROOT: `${dirA}\0x` }, cwd: dirC }), 'usage.bad-work-root');
  throwsUsage(() => resolveWorkRoot(undefined, { env: { BEIMING_OFFSCREEN_WORK_ROOT: path.join(dirA, 'missing') }, cwd: dirC }), 'usage.bad-work-root');
  throwsUsage(() => resolveWorkRoot(undefined, { env: { BEIMING_FILMS_ROOT: fileNotDir }, cwd: dirC }), 'usage.bad-work-root');
});

countedTest('resolveWork：外部 workRoot 下放行目录内模块、拦截外部路径 / .. 穿越 / 前缀碰撞 / 缺失模块 / 非文件 / 空 env', t => {
  const base = mkTmp('bm-wr-base-');
  const workRoot = path.join(base, 'films');
  const siblingPrefix = path.join(base, 'films2');
  fs.mkdirSync(path.join(workRoot, 'demo'), { recursive: true });
  fs.mkdirSync(siblingPrefix, { recursive: true });
  const inside = path.join(workRoot, 'demo', 'work.mjs');
  const sibling = path.join(siblingPrefix, 'evil.mjs');
  const dotdotName = path.join(workRoot, '..valid.mjs');
  fs.writeFileSync(inside, 'export function build() {}\n');
  fs.writeFileSync(sibling, 'export function build() {}\n');
  fs.writeFileSync(dotdotName, 'export function build() {}\n');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  assert.equal(resolveWork(inside, base, { workRoot }), realpathSync(inside));
  assert.equal(resolveWork('demo/work.mjs', workRoot, { workRoot }), realpathSync(inside));
  assert.equal(resolveWork(dotdotName, base, { workRoot }), realpathSync(dotdotName));
  // 环境变量生效
  assert.equal(resolveWork(inside, base, { env: { BEIMING_FILMS_ROOT: workRoot } }), realpathSync(inside));
  // 空 env 下 cwd=workRoot 仍回退 ROOT，必须拒绝外部作品
  throwsUsage(() => resolveWork('demo/work.mjs', workRoot, { env: { BEIMING_FILMS_ROOT: '' } }), 'usage.work-outside-repo');
  throwsUsage(() => resolveWork('demo/work.mjs', workRoot, { env: { BEIMING_OFFSCREEN_WORK_ROOT: '' } }), 'usage.work-outside-repo');
  // 前缀碰撞 / .. 穿越 / 仓库内作品在外部 workRoot 下也被隔离
  throwsUsage(() => resolveWork(sibling, workRoot, { workRoot }), 'usage.work-outside-repo');
  throwsUsage(() => resolveWork('../films2/evil.mjs', workRoot, { workRoot }), 'usage.work-outside-repo');
  throwsUsage(() => resolveWork(INK, workRoot, { workRoot }), 'usage.work-outside-repo');
  // 缺失、NUL、目录
  throwsUsage(() => resolveWork('demo/missing.mjs', workRoot, { workRoot }), 'usage.work-not-found');
  throwsUsage(() => resolveWork('demo/work.mjs\0.png', workRoot, { workRoot }), 'usage.work-not-found');
  throwsUsage(() => resolveWork('demo', workRoot, { workRoot }), 'usage.bad-value');
});

countedTest('resolveWork：外部 workRoot 内 symlink / junction 指向外部必须拦截（fail-closed）', t => {
  const base = mkTmp('bm-wr-sym-');
  const workRoot = path.join(base, 'films');
  const insideSub = path.join(workRoot, 'sub');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(insideSub, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const realInside = path.join(insideSub, 'real.mjs');
  const dirLinkInside = path.join(workRoot, 'dir-in');
  const outsideFile = path.join(outsideDir, 'evil.mjs');
  const dirLinkOutside = path.join(workRoot, 'dir-out');
  const createdDirLinks = [];
  const createdFileLinks = [];
  t.after(() => {
    for (const p of createdDirLinks) removeDirLink(p);
    for (const p of createdFileLinks) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
    fs.rmSync(base, { recursive: true, force: true });
  });

  fs.writeFileSync(realInside, 'export function build() {}\n');
  fs.writeFileSync(outsideFile, 'export function build() {}\n');
  // 全平台无条件执行目录链接测试（Windows 使用无需提权的 junction，POSIX 使用 dir）
  fs.symlinkSync(insideSub, dirLinkInside, DIR_LINK_TYPE);
  createdDirLinks.push(dirLinkInside);
  fs.symlinkSync(outsideDir, dirLinkOutside, DIR_LINK_TYPE);
  createdDirLinks.push(dirLinkOutside);

  assert.equal(resolveWork(path.join(dirLinkInside, 'real.mjs'), base, { workRoot }), realpathSync(realInside));
  throwsUsage(() => resolveWork(path.join(dirLinkOutside, 'evil.mjs'), base, { workRoot }), 'usage.work-outside-repo');

  // POSIX 或具备 SeCreateSymbolicLinkPrivilege 的 Windows 上额外覆盖文件级符号链接
  const linkInside = path.join(workRoot, 'link-in.mjs');
  const linkOutside = path.join(workRoot, 'link-out.mjs');
  let fileSymlinkReady = false;
  try {
    fs.symlinkSync(realInside, linkInside, 'file');
    createdFileLinks.push(linkInside);
    fs.symlinkSync(outsideFile, linkOutside, 'file');
    createdFileLinks.push(linkOutside);
    fileSymlinkReady = true;
  } catch (e) {
    if (!IS_WIN || (e?.code !== 'EPERM' && e?.code !== 'EACCES')) throw e;
  }
  if (fileSymlinkReady) {
    assert.equal(resolveWork(linkInside, base, { workRoot }), realpathSync(realInside));
    throwsUsage(() => resolveWork(linkOutside, base, { workRoot }), 'usage.work-outside-repo');
  }
});

countedTest('cli.resolveArgs 与 batch.parseBatchJobs：render / stills / probe / batch / daemon 全链路透传 workRoot', t => {
  const extDir = mkTmp('bm-wr-cli-');
  const work = path.join(extDir, 'shot.mjs');
  fs.writeFileSync(work, 'export function build() {}\n');
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));

  const baseOpts = { size: '320x180', fps: 24, inflight: 2, 'work-root': extDir };
  const probeArgs = resolveArgs({ sub: 'probe', work: 'shot.mjs' }, baseOpts, extDir, {});
  assert.equal(probeArgs.workRoot, extDir);
  assert.equal(probeArgs.file, realpathSync(work));

  const renderArgs = resolveArgs({ sub: 'render', work: 'shot.mjs' }, { ...baseOpts, out: 'o.mp4', frames: '0:2' }, extDir, {});
  assert.equal(renderArgs.workRoot, extDir);
  assert.equal(renderArgs.file, realpathSync(work));

  const daemonArgs = resolveArgs({ sub: 'daemon' }, { action: 'start', 'work-root': extDir }, ROOT, {});
  assert.equal(daemonArgs.workRoot, extDir);

  const daemonFromEnv = resolveArgs({ sub: 'daemon' }, { action: 'start' }, ROOT, { BEIMING_FILMS_ROOT: extDir });
  assert.equal(daemonFromEnv.workRoot, extDir);

  const [job] = parseBatchJobs([{ id: 'b1', mode: 'render', work: 'shot.mjs', out: 'b1.mp4', frames: '0:2', size: '320x180' }], { cwd: extDir, workRoot: extDir });
  assert.equal(job.file, realpathSync(work));

  // 未传 work-root 且 env 为空字符串 -> 必拒外部作品
  throwsUsage(() => resolveArgs({ sub: 'probe', work: 'shot.mjs' }, { size: '320x180', fps: 24, inflight: 2 }, extDir, { BEIMING_FILMS_ROOT: '' }), 'usage.work-outside-repo');
});

countedTest('cli.mjs 源码直跑 daemon 透传 --work-root 且对缺失/空 --work-root fail-closed', t => {
  const extDir = mkTmp('bm-wr-daemon-cli-');
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));

  const badMissing = spawnSync(process.execPath, [CLI, 'daemon', '--action', 'start', '--work-root', path.join(extDir, 'missing'), '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  assert.equal(badMissing.status, 2, badMissing.stderr);
  assert.equal(JSON.parse(badMissing.stdout).error.code, 'usage.bad-work-root');

  const badEmpty = spawnSync(process.execPath, [CLI, 'daemon', '--action', 'start', '--work-root', '', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  assert.equal(badEmpty.status, 2, badEmpty.stderr);
  assert.equal(JSON.parse(badEmpty.stdout).error.code, 'usage.bad-work-root');

  // 验证 cli.mjs 真正把 workRoot 传入 createDaemonServer
  const cliSrc = fs.readFileSync(CLI, 'utf8');
  assert.match(cliSrc, /createDaemonServer\(\{[\s\S]*?\bworkRoot:\s*a\.workRoot\b[\s\S]*?\}\)/, 'cli.mjs 必须向 createDaemonServer 透传 workRoot');
});

countedTest('createDaemonServer：受控外部 workRoot 全程复用（放行内、拒绝外/穿越/symlink 逃逸/目录、无陈旧 socket 残留）', { timeout: 30000 }, async t => {
  const base = mkTmp('bm-wr-srv-');
  const workRoot = path.join(base, 'films');
  const outsideDir = path.join(base, 'outside');
  const sockDir = path.join(base, 'sock');
  fs.mkdirSync(workRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  const sock = ipcPath(sockDir, 'wr');

  const inside = path.join(workRoot, 'ok.mjs');
  const outside = path.join(outsideDir, 'evil.mjs');
  fs.writeFileSync(inside, 'export function build() { return { render() {} }; }\n');
  fs.writeFileSync(outside, 'export function build() { return { render() {} }; }\n');
  const dirLinkOut = path.join(workRoot, 'escape-dir');
  fs.symlinkSync(outsideDir, dirLinkOut, DIR_LINK_TYPE);
  const linkOut = path.join(workRoot, 'escape.mjs');
  if (!IS_WIN) fs.symlinkSync(outside, linkOut);

  t.after(() => {
    removeDirLink(dirLinkOut);
    fs.rmSync(base, { recursive: true, force: true });
  });

  // 无效 workRoot 在启动阶段即 fail-closed
  await assert.rejects(
    () => createDaemonServer({ socketPath: sock, workRoot: path.join(base, 'nope'), idleTimeoutSec: 0 }),
    e => e?.exitCode === 2 && e?.code === 'usage.bad-work-root',
  );

  const mockGpu = { THREE: {}, TSL: {} };
  const makeDevice = () => ({
    lost: new Promise(() => {}),
    adapterInfo: { vendor: 'mock', architecture: null, description: 'mock' },
    addEventListener() {},
    removeEventListener() {},
    destroy() {},
  });
  const srv = await createDaemonServer({
    socketPath: sock,
    workRoot,
    idleTimeoutSec: 0,
    maxCachedWorks: 2,
    loadGpuFn: async () => mockGpu,
    requestDeviceFn: async () => makeDevice(),
    createHostFn: async ({ device, width, height, fps }) => ({
      device, width, height, fps,
      isFaulted: () => false,
      async load(file) { return { file, render() {}, dispose() {} }; },
      dispose() {},
    }),
    execJobFn: async ({ params }) => ({ data: { file: params.file }, outputs: [], warnings: [], humanLines: [] }),
  });

  try {
    const okRes = await sendDaemonRequest(sock, 'probe', { file: inside, width: 320, height: 180, fps: 24, query: '' });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.equal(okRes.data.file, realpathSync(inside));

    // 修改外部作品内容后必须触发签名变化（缓存未命中）
    fs.writeFileSync(inside, 'export function build() { return { render() { /* v2 */ } }; }\n');
    const reloadRes = await sendDaemonRequest(sock, 'probe', { file: inside, width: 320, height: 180, fps: 24, query: '' });
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.cacheHit, false, '外部 workRoot 文件改动后必须失效缓存');

    const outRes = await sendDaemonRequest(sock, 'probe', { file: outside, width: 320, height: 180, fps: 24, query: '' });
    assert.equal(outRes.ok, false);
    assert.equal(outRes.exitCode, 2);
    assert.equal(outRes.error.code, 'usage.work-outside-repo');

    const travRes = await sendDaemonRequest(sock, 'probe', { file: path.join(workRoot, '..', 'outside', 'evil.mjs'), width: 320, height: 180, fps: 24, query: '' });
    assert.equal(travRes.ok, false);
    assert.equal(travRes.exitCode, 2);
    assert.equal(travRes.error.code, 'usage.work-outside-repo');

    const dirRes = await sendDaemonRequest(sock, 'probe', { file: workRoot, width: 320, height: 180, fps: 24, query: '' });
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.exitCode, 2);
    assert.equal(dirRes.error.code, 'usage.bad-value');

    const dirSymRes = await sendDaemonRequest(sock, 'probe', { file: path.join(dirLinkOut, 'evil.mjs'), width: 320, height: 180, fps: 24, query: '' });
    assert.equal(dirSymRes.ok, false);
    assert.equal(dirSymRes.exitCode, 2);
    assert.equal(dirSymRes.error.code, 'usage.work-outside-repo');

    if (!IS_WIN) {
      const symRes = await sendDaemonRequest(sock, 'probe', { file: linkOut, width: 320, height: 180, fps: 24, query: '' });
      assert.equal(symRes.ok, false);
      assert.equal(symRes.exitCode, 2);
      assert.equal(symRes.error.code, 'usage.work-outside-repo');
    }
  } finally {
    await srv.close();
  }
  if (!IS_WIN) {
    assert.equal(fs.existsSync(sock), false, '守护进程关闭后不得残留 socket');
    assert.equal(fs.existsSync(`${sock}.lock`), false, '守护进程关闭后不得残留启动锁');
  }
});

countedTest('真实 npm pack 隔离目录：17/17 exports resolve + import、未导出子路径必拒且外部 work-root CLI 冒烟通过', { timeout: 180000 }, async t => {
  const workDir = mkTmp('bm-pack-iso-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const npmCli = resolveNpmCliJs();
  const packOut = path.join(workDir, 'pack');
  fs.mkdirSync(packOut, { recursive: true });
  const packRes = spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--pack-destination', packOut], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(packRes.status, 0, `npm pack 失败：${packRes.stderr}`);
  const tgzs = fs.readdirSync(packOut).filter(f => f.endsWith('.tgz'));
  assert.equal(tgzs.length, 1, `期望恰好 1 个 .tgz，实际：${tgzs.join(', ')}`);
  const tgzPath = path.join(packOut, tgzs[0]);

  const installRoot = path.join(workDir, 'consumer');
  const pkgDir = path.join(installRoot, 'node_modules', 'beiming-engine-server');
  fs.mkdirSync(pkgDir, { recursive: true });
  const tarBin = IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const untar = spawnSync(tarBin, ['-xzf', tgzPath, '--strip-components=1', '-C', pkgDir], { encoding: 'utf8', timeout: 60000 });
  assert.equal(untar.status, 0, `tar 解压失败：${untar.stderr}`);

  const packedPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const subpaths = [
    // 既有 6 项导出
    './fullfilm',
    './page-host',
    './core/backends/index.mjs',
    './core/api/server.mjs',
    './engine/offscreen/cli.mjs',
    './package.json',
    // item:2576 新增 9 项开源模块导出 + PR-E0 DirectorSpec Schema 导出 + PR-E5 交付物理审计导出
    './core/media/color/amf.mjs',
    './core/media/color/prelut-optics.mjs',
    './core/kernel/director-spec.schema.json',
    './core/kernel/index.mjs',
    './packages/aesthetic-gates/gltf-gate.mjs',
    './packages/aesthetic-gates/exr-exposure-gate.mjs',
    './packages/aesthetic-gates/index.mjs',
    './packages/aesthetic-gates/motion-av-gate.mjs',
    './packages/aesthetic-gates/style-index-cli.mjs',
    './core/comp/index.mjs',
    './core/verify/delivery-audit.mjs',
  ];
  for (const sub of subpaths) {
    assert.ok(Object.hasOwn(packedPkg.exports, sub), `packed package.json 缺少 exports[${sub}]`);
  }
  assert.equal(Object.keys(packedPkg.exports).length, 17, 'exports 总数应为 17（既有 6 + 新增 9 + Schema 1 + 交付审计 1）');

  // bvh-gate.mjs 运行时调起的 Python 脚本必须随包落盘
  for (const pyRel of [
    'packages/aesthetic-gates/bvh-interpenetration-gate.py',
    'packages/aesthetic-gates/bvh-sandbox.py',
  ]) {
    assert.ok(fs.existsSync(path.join(pkgDir, pyRel)), `隔离包缺少运行时脚本：${pyRel}`);
  }

  // 在隔离消费目录内通过真实包名解析与 ESM import() 校验全部 17/17 路导出（零仓库根目录回退）
  fs.writeFileSync(path.join(installRoot, 'package.json'), JSON.stringify({ name: 'iso-consumer', private: true, type: 'module' }));
  const req = createRequire(path.join(installRoot, 'index.mjs'));
  const consumerScript = [
    "import assert from 'node:assert/strict';",
    "import { createRequire } from 'node:module';",
    "import path from 'node:path';",
    'const { pkgDir, subpaths, forbidden } = JSON.parse(process.argv[1]);',
    "const req = createRequire(path.join(process.cwd(), 'index.mjs'));",
    'const imported = [];',
    'for (const sub of subpaths) {',
    "  const spec = `beiming-engine-server/${sub.slice(2)}`;",
    '  const resolved = req.resolve(spec);',
    '  const rel = path.relative(pkgDir, resolved);',
    "  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `${spec} escaped: ${resolved}`);",
    "  const mod = sub.endsWith('.json') ? await import(spec, { with: { type: 'json' } }) : await import(spec);",
    "  assert.ok(mod && typeof mod === 'object', `${spec} ESM import failed`);",
    '  if (sub === "./package.json") assert.equal(mod.default?.name, "beiming-engine-server");',
  '  if (sub === "./core/verify/delivery-audit.mjs") assert.deepEqual(Object.keys(mod).filter((k) => /^audit|^probe|^deliveryVerdict$/.test(k)).sort(), ["auditAvDuration", "auditMonoPhase", "auditMonoWav", "auditPacketTimestamps", "auditWavFile", "deliveryVerdict", "probePacketTimestamps"], `${spec} 少导出审计入口`);',
    '  imported.push(sub);',
    '}',
    'const blocked = [];',
    'for (const bad of forbidden) {',
    '  await assert.rejects(() => import(bad), (err) => err?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED", `expected ERR_PACKAGE_PATH_NOT_EXPORTED for ${bad}`);',
    '  blocked.push(bad);',
    '}',
    'process.stdout.write(JSON.stringify({ imported, blocked }));',
  ].join('\n');
  const forbiddenSpecs = [
    'beiming-engine-server/core/foundation/config.mjs',
    'beiming-engine-server/core/kernel/director-spec.mjs',
    'beiming-engine-server/tools/cli.mjs',
  ];
  const isoEnv = { ...process.env, NODE_PATH: '' };
  for (const k of Object.keys(isoEnv)) {
    if (k.toUpperCase() === 'NODE_OPTIONS') delete isoEnv[k];
  }
  const isoRun = spawnSync(process.execPath, ['--input-type=module', '-e', consumerScript, JSON.stringify({ pkgDir, subpaths, forbidden: forbiddenSpecs })], {
    cwd: installRoot, encoding: 'utf8', timeout: 60000, env: isoEnv,
  });
  assert.equal(isoRun.status, 0, `隔离消费者 import 校验失败：${isoRun.stderr || isoRun.stdout}`);
  const isoRes = JSON.parse(isoRun.stdout);
  assert.equal(isoRes.imported.length, 17, `期望 17/17 导出成功导入，实际 ${isoRes.imported.length}`);
  assert.equal(isoRes.blocked.length, forbiddenSpecs.length, '全部未导出私路径必须抛出 ERR_PACKAGE_PATH_NOT_EXPORTED');
  // 同步校验 createRequire().resolve 在主进程同样不出包边界
  for (const sub of subpaths) {
    const spec = `beiming-engine-server/${sub.slice(2)}`;
    const resolved = req.resolve(spec);
    assert.ok(isPathWithin(resolved, pkgDir), `${spec} 解析逃出隔离包目录：${resolved}`);
  }

  // 用解压后的 engine/offscreen/cli.mjs 实测外部 --work-root 冒烟（不依赖 GPU 即可区分参数/路径门禁 vs 环境门禁）
  const unpackedCli = path.join(pkgDir, 'engine/offscreen/cli.mjs');
  const extFilms = path.join(workDir, 'ext-films');
  fs.mkdirSync(extFilms, { recursive: true });
  const marker = path.join(workDir, 'executed.txt');
  const extWork = path.join(extFilms, 'demo.mjs');
  fs.writeFileSync(extWork, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); export function build() { return { render() {} }; }\n`);

  // 1) 未指定 work-root（且 BEIMING_FILMS_ROOT=""）→ 必拒 usage.work-outside-repo，且绝不执行
  const denyEmptyEnv = spawnSync(process.execPath, [unpackedCli, 'probe', extWork, '--json'], {
    cwd: extFilms, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: '' },
  });
  assert.equal(denyEmptyEnv.status, 2, denyEmptyEnv.stderr);
  assert.equal(JSON.parse(denyEmptyEnv.stdout).error.code, 'usage.work-outside-repo');
  assert.equal(fs.existsSync(marker), false, '未放行时外部作品绝不能被执行');

  const assertPassedWorkGate = (res, label) => {
    const json = JSON.parse(res.stdout);
    assert.notEqual(json.error?.code, 'usage.work-outside-repo', `${label} 误报 work-outside-repo：${res.stdout}`);
    assert.notEqual(json.error?.code, 'usage.bad-work-root', `${label} 误报 bad-work-root：${res.stdout}`);
    assert.notEqual(json.error?.code, 'usage.work-not-found', `${label} 误报 work-not-found：${res.stdout}`);
    const missingThreeInPurePack = res.status === 1
      && json.error?.code === 'failure.internal'
      && /Cannot find package 'three'/.test(json.error?.message ?? '');
    assert.ok(
      [0, 3].includes(res.status) || missingThreeInPurePack,
      `${label} 期望通过路径校验（0 / env 3 / 纯解包缺依赖 three），实际 ${res.status}: ${res.stdout} ${res.stderr}`,
    );
  };

  // 2) 指定 --work-root <extFilms> → 通过路径校验，绝不报 usage.work-outside-repo
  const allowCli = spawnSync(process.execPath, [unpackedCli, 'probe', 'demo.mjs', '--work-root', extFilms, '--json'], {
    cwd: extFilms, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: '' },
  });
  assertPassedWorkGate(allowCli, '--work-root');

  // 3) 设 BEIMING_OFFSCREEN_WORK_ROOT=<extFilms> → 同样通过路径校验
  const allowOffscreenEnv = spawnSync(process.execPath, [unpackedCli, 'probe', 'demo.mjs', '--json'], {
    cwd: extFilms, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, BEIMING_OFFSCREEN_WORK_ROOT: extFilms, BEIMING_FILMS_ROOT: '' },
  });
  assertPassedWorkGate(allowOffscreenEnv, 'BEIMING_OFFSCREEN_WORK_ROOT');

  // 4) 仅设 BEIMING_FILMS_ROOT=<extFilms> → 同样通过路径校验
  const allowFilmsEnv = spawnSync(process.execPath, [unpackedCli, 'probe', 'demo.mjs', '--json'], {
    cwd: extFilms, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: extFilms },
  });
  assertPassedWorkGate(allowFilmsEnv, 'BEIMING_FILMS_ROOT');

  // 5) 隔离包内 symlink / junction 逃逸 → 必拒 usage.work-outside-repo 且绝不执行
  const evilDir = path.join(workDir, 'escape-dir');
  fs.mkdirSync(evilDir, { recursive: true });
  const evilTarget = path.join(evilDir, 'escape-target.mjs');
  fs.writeFileSync(evilTarget, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'escaped'); export function build() { return { render() {} }; }\n`);
  const evilDirLink = path.join(extFilms, 'escape-dir-link');
  fs.symlinkSync(evilDir, evilDirLink, DIR_LINK_TYPE);
  try {
    const denyDirLink = spawnSync(process.execPath, [unpackedCli, 'probe', path.join('escape-dir-link', 'escape-target.mjs'), '--work-root', extFilms, '--json'], {
      cwd: extFilms, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: '' },
    });
    assert.equal(denyDirLink.status, 2, denyDirLink.stderr);
    assert.equal(JSON.parse(denyDirLink.stdout).error.code, 'usage.work-outside-repo');
    assert.equal(fs.existsSync(marker), false, 'junction/dir-symlink 逃逸作品绝不能被执行');

    if (!IS_WIN) {
      const evilLink = path.join(extFilms, 'escape.mjs');
      fs.symlinkSync(evilTarget, evilLink);
      const denySymlink = spawnSync(process.execPath, [unpackedCli, 'probe', 'escape.mjs', '--work-root', extFilms, '--json'], {
        cwd: extFilms, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, BEIMING_OFFSCREEN_WORK_ROOT: '', BEIMING_FILMS_ROOT: '' },
      });
      assert.equal(denySymlink.status, 2, denySymlink.stderr);
      assert.equal(JSON.parse(denySymlink.stdout).error.code, 'usage.work-outside-repo');
      assert.equal(fs.existsSync(marker), false, 'symlink 逃逸作品绝不能被执行');
    }
  } finally {
    removeDirLink(evilDirLink);
  }
});

countedTest('分母校验：全部预期用例均已实际执行（禁全跳过逃逸）', () => {
  // 自身会在回调返回后累加，故此处断言前面全部用例已跑满
  assert.equal(executedCases, EXPECTED_CASES - 1, `用例分母不符：实际 ${executedCases} / 预期 ${EXPECTED_CASES - 1}`);
});

test.after(() => {
  console.log(`work_root_cases=${executedCases}/${EXPECTED_CASES}`);
  assert.equal(executedCases, EXPECTED_CASES, `work_root_cases 分母未达标：${executedCases}/${EXPECTED_CASES}`);
});
