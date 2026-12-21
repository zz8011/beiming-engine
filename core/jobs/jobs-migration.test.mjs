// 北冥引擎 · EXP-PR51-P2-2 回归测试：beiming/jobs -> core/jobs 迁移契约、纯净守卫与显式注入边界。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as coreSandbox from './sandbox.mjs';
import * as coreReaper from './win32-reaper.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

function makeFixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-jobs-mig-')));
  const root = path.join(base, 'ws-root');
  const own = path.join(root, 'alpha');
  const app = path.join(base, 'app');
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  return { base, root, own, app, tmpDir: path.join(base, 'tmp') };
}

test('EXP-PR51-P2-2: core/jobs 权威导出与 beiming/jobs 兼容垫片一致、纯净守卫零违例且显式注入 fail-closed', async (t) => {
  let verified = 0;

  // 1. 权威导出完整性（sandbox / win32-reaper 保持独立入口，避免扩大 core/jobs/index.mjs 发行包闭包）
  const reaperExports = [
    'WIN32_REAPER_SOURCE', 'win32ReaperCachePath', 'win32CscCandidates',
    'win32ReaperArgs', 'ensureWin32Reaper', 'runWin32Reaper', 'reapWin32Orphans',
  ];
  for (const name of reaperExports) {
    assert.ok(name in coreReaper, `core/jobs/win32-reaper.mjs 应导出 ${name}`);
  }
  const sandboxExports = [
    'AUTHOR_MODE', 'enforceAuthorMode', 'resolveWorkspace',
    'buildContainerSpec', 'validateContainerSpec', 'detectSandboxBackend',
    'planSandboxExec', 'runInWorkspaceSandbox', 'WarmProcessPool',
  ];
  for (const name of sandboxExports) {
    assert.ok(name in coreSandbox, `core/jobs/sandbox.mjs 应导出 ${name}`);
  }

  // 2. core/jobs 迁入文件纯净度、SPDX 头、行数 ≤ 600 与 guard.mjs 棘轮清理
  const migratedFiles = ['sandbox.mjs', 'sandbox-collect.mjs', 'win32-reaper.mjs'];
  for (const name of migratedFiles) {
    const filePath = path.join(HERE, name);
    const src = fs.readFileSync(filePath, 'utf8');
    const lines = src.trimEnd().split('\n').length;
    assert.ok(lines <= 600, `core/jobs/${name} 行数 ${lines} 必须 ≤ 600`);
    const spdxId = ['SPDX', 'License-Identifier'].join('-');
    const spdxText = ['SPDX', 'FileCopyrightText'].join('-');
    assert.ok(new RegExp(`^// ${spdxId}: MIT$`, 'm').test(src), `core/jobs/${name} 缺少 MIT 许可头`);
    assert.ok(new RegExp(`^// ${spdxText}: 2026 `, 'm').test(src), `core/jobs/${name} 缺少版权声明头`);
    assert.doesNotMatch(src, /\bprocess\.env\b/, `core/jobs/${name} 不得直读 process.env`);
    assert.doesNotMatch(src, /from\s+['"][^'"]*beiming\//, `core/jobs/${name} 不得逆向依赖 beiming/`);
  }
  const guardSrc = fs.readFileSync(path.join(REPO_ROOT, 'beiming', 'kernel', 'guard.mjs'), 'utf8');
  assert.doesNotMatch(guardSrc, /'beiming\/jobs\/sandbox\.mjs'\s*:/, 'guard.mjs 不应再保留 beiming/jobs/sandbox.mjs 超限棘轮');

  // 3. 负向与正向：win32CscCandidates 与 core/jobs planSandboxExec 不隐式读 process.env
  const prevRoot = process.env.SystemRoot;
  const prevWindir = process.env.windir;
  const prevDrive = process.env.SYSTEMDRIVE;
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    if (prevRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = prevRoot;
    if (prevWindir === undefined) delete process.env.windir; else process.env.windir = prevWindir;
    if (prevDrive === undefined) delete process.env.SYSTEMDRIVE; else process.env.SYSTEMDRIVE = prevDrive;
    Object.defineProperty(process, 'platform', platformDesc);
  });
  const fx = makeFixture(t);
  const spec = coreSandbox.buildContainerSpec({
    workspacesRoot: fx.root,
    workspaceDir: fx.own,
    appDir: fx.app,
    command: ['node', '/app/job.mjs'],
  });
  try {
    process.env.SystemRoot = 'POLLUTED_ROOT';
    process.env.windir = 'POLLUTED_WIN';
    process.env.SYSTEMDRIVE = 'Z:';

    assert.equal(coreReaper.win32CscCandidates()[0], 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
    assert.equal(coreReaper.win32CscCandidates({ SystemRoot: 'EXPLICIT_SYS' })[0], 'EXPLICIT_SYS\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');

    Object.defineProperty(process, 'platform', { ...platformDesc, value: 'win32' });
    const coreWinPlan = coreSandbox.planSandboxExec(spec, { backend: 'portable', allowDegraded: true, tmpDir: fx.tmpDir });
    assert.equal(coreWinPlan.env.SystemRoot, 'C:\\Windows', 'core/jobs 不应隐式读取被污染的 process.env.SystemRoot');
    assert.equal(coreWinPlan.env.WINDIR, 'C:\\Windows', 'core/jobs 不应隐式读取被污染的 process.env.windir');
    assert.equal(coreWinPlan.env.SYSTEMDRIVE, 'C:', 'core/jobs 不应隐式读取被污染的 process.env.SYSTEMDRIVE');
    const explicitWinPlan = coreSandbox.planSandboxExec(spec, {
      backend: 'portable',
      allowDegraded: true,
      tmpDir: fx.tmpDir,
      env: { SystemRoot: 'EXPLICIT_WIN_ROOT', WINDIR: 'EXPLICIT_WIN_DIR', SYSTEMDRIVE: 'X:' },
    });
    assert.equal(explicitWinPlan.env.SystemRoot, 'EXPLICIT_WIN_ROOT');
    assert.equal(explicitWinPlan.env.WINDIR, 'EXPLICIT_WIN_DIR');
    assert.equal(explicitWinPlan.env.SYSTEMDRIVE, 'X:');
    Object.defineProperty(process, 'platform', { ...platformDesc, value: 'linux' });
    const coreLinuxPlan = coreSandbox.planSandboxExec(spec, { backend: 'portable', allowDegraded: true, tmpDir: fx.tmpDir });
    assert.equal(coreLinuxPlan.env.SystemRoot, undefined, 'linux 下 core/jobs 不应注入未显式传入的 SystemRoot');
  } finally {
    if (prevRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = prevRoot;
    if (prevWindir === undefined) delete process.env.windir; else process.env.windir = prevWindir;
    if (prevDrive === undefined) delete process.env.SYSTEMDRIVE; else process.env.SYSTEMDRIVE = prevDrive;
    Object.defineProperty(process, 'platform', platformDesc);
  }

  // 4. fail-closed：core/jobs 使用 audit.auditDir 但未注入 auditPort 时必须拒绝
  await assert.rejects(
    () => coreSandbox.runInWorkspaceSandbox({
      request: { mode: 'cards-data' },
      backend: 'portable',
      allowDegraded: true,
      workspacesRoot: fx.root,
      workspaceDir: fx.own,
      appDir: fx.app,
      command: ['node', '/app/job.mjs'],
      audit: { jobId: 'mig-no-port', attempt: 1, auditDir: path.join(fx.base, 'audit') },
    }),
    (err) => err?.code === 'usage.bad-argument',
  );

  // 5. 正向：显式注入 auditPort 可通过预检并在沙箱执行时回调
  const scriptDir = path.join(fx.app, 'ok');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(path.join(scriptDir, 'run.mjs'), 'process.stdout.write("mig-ok");\n');
  let resolvedCount = 0;
  let appendedCount = 0;
  const run = await coreSandbox.runInWorkspaceSandbox({
    request: { mode: 'cards-data' },
    backend: 'portable',
    allowDegraded: true,
    workspacesRoot: fx.root,
    workspaceDir: fx.own,
    appDir: fx.app,
    command: ['node', '/app/ok/run.mjs'],
    env: process.platform === 'win32'
      ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, SYSTEMDRIVE: process.env.SYSTEMDRIVE }
      : {},
    audit: { jobId: 'mig-port-ok', attempt: 1, auditDir: path.join(fx.base, 'audit') },
    auditPort: {
      resolveHostAuditPath: () => { resolvedCount += 1; return { dir: fx.base, file: path.join(fx.base, 'a.jsonl') }; },
      tryAppendProcessAudit: () => { appendedCount += 1; return { ok: true, retryable: false }; },
    },
  });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, 'mig-ok');
  assert.equal(resolvedCount, 1);
  assert.equal(appendedCount, 1);
  verified += 1;

  assert.ok(verified > 0, 'p2_items_verified 样本分母不得为 0');
  console.log(`p2_items_verified=${verified}`);
});
