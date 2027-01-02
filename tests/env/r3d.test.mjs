// B 路线原生运行时的环境检查（tools/env/lib/checks.mjs 的 checkR3d）：
// 核对仓内 packages/r3d 源码树哈希、构建清单 .beiming-runtime.json、share/beiming_r3d/VERSION 与可执行文件 sha256；
// 不再接受 BNE_ALLOW_VERSION 放行。用临时目录里的假构建产物测，不需要真的运行时。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkR3d, r3dValidatedVersion, loadSpec } from '../../tools/env/lib/checks.mjs';
import { stepRenderer } from '../../tools/env/setup.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { INSTALL_MARK, binaryFileName, bundleLibName, hashSdkTree, platformKey } from '../../engine/native/runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SPEC = loadSpec(ROOT);
const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine/native/runtime.lock.json'), 'utf8'));

function fakeRuntime({ version = LOCK.version, sourceTree = LOCK.sourceTree, body = 'beiming-r3d', withManifest = true, manifestSha = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-r3d-test-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  const exe = path.join(dir, 'bin', binaryFileName());
  fs.writeFileSync(exe, body, { mode: 0o755 });
  const sha = createHash('sha256').update(body).digest('hex');
  const libFile = path.join(dir, 'bin', bundleLibName());
  fs.writeFileSync(libFile, 'fake-bundle', { mode: 0o755 });
  const bundleSha = createHash('sha256').update('fake-bundle').digest('hex');
  const sdkDir = path.join(dir, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src');
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'index.ts'), 'export const ok = true;\n');
  const sdkSha = hashSdkTree(path.join(dir, 'share', 'beiming_r3d', 'sdk'));
  const themeBody = ':root { --brand: red; }\n';
  fs.mkdirSync(path.join(dir, 'share', 'beiming_r3d', 'engine', 'cli', 'template'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'share', 'beiming_r3d', 'engine', 'cli', 'template', 'theme.css'), themeBody);
  if (version !== null) {
    fs.writeFileSync(path.join(dir, 'share', 'beiming_r3d', 'VERSION'), version + '\n');
  }
  if (withManifest) {
    fs.writeFileSync(path.join(dir, INSTALL_MARK), JSON.stringify({
      schemaVersion: 2,
      sourceDir: LOCK.sourceDir,
      sourceTree,
      version: version ?? LOCK.version,
      platform: platformKey(),
      binaryName: LOCK.binaryName,
      bundleLibName: bundleLibName(),
      binarySha256: manifestSha ?? sha,
      bundleSha256: bundleSha,
      sdkSha256: sdkSha,
      themeSha256: createHash('sha256').update(themeBody).digest('hex'),
      builtAt: '2026-12-07T00:00:00.000Z',
    }, null, 2) + '\n');
  }
  return { dir, exe, sha };
}

test('setup 装渲染程序：权利暂停期间以 skipped (rights-hold) 跳过且零网络请求，不影响 A/C/D 路线', async () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-r3d-step-')), names = ['XDG_CACHE_HOME', 'LOCALAPPDATA', 'BEIMING_R3D_MIRROR', 'BEIMING_SKIP_R3D_INSTALL'];
  const old = names.map(n => process.env[n]);
  Object.assign(process.env, { XDG_CACHE_HOME: cache, LOCALAPPDATA: cache, BEIMING_R3D_MIRROR: 'http://127.0.0.1:9', BEIMING_SKIP_R3D_INSTALL: '' });
  try {
    const s = await stepRenderer({});
    assert.equal(s.status, 'skipped', s.detail);
    assert.match(s.detail, /skipped \(rights-hold\)/);
    assert.match(s.detail, /不影响 A\/C\/D 路线/);
    assert.deepEqual(fs.readdirSync(cache), [], 'rights-hold 跳过期间不得写入缓存目录');
  } finally {
    names.forEach((n, i) => { if (old[i] === undefined) delete process.env[n]; else process.env[n] = old[i]; });
    await fsRetryRm(cache, { recursive: true, force: true });
  }
});

test('已验证版本从 engine/render/native.mjs 读，与 spec 备用值及 runtime.lock.json 一致', () => {
  assert.equal(r3dValidatedVersion(ROOT, SPEC), SPEC.r3d.fallbackVersion);
  assert.equal(r3dValidatedVersion(ROOT, SPEC), LOCK.version);
});

test('checkR3d：没设、不存在、缺清单/VERSION、版本不符（BNE_ALLOW_VERSION 不放行）、非 B 路线只作提示', async () => {
  const missing = await checkR3d(ROOT, SPEC, { env: {}, sourceTree: LOCK.sourceTree });
  assert.equal(missing.status, 'fail');
  assert.match(missing.fix, /runtime\.mjs build/);
  assert.equal((await checkR3d(ROOT, SPEC, { env: {}, required: false, sourceTree: LOCK.sourceTree })).status, 'info');
  assert.match((await checkR3d(ROOT, SPEC, { env: { R3D_BIN: path.join(os.tmpdir(), `beiming-no-r3d-${process.pid}`) }, sourceTree: LOCK.sourceTree })).found, /不存在/);

  const noVer = fakeRuntime({ version: null });
  const noManifest = fakeRuntime({ withManifest: false });
  const okRt = fakeRuntime({});
  const wrongVer = fakeRuntime({ version: '9.9.9' });
  try {
    assert.equal((await checkR3d(ROOT, SPEC, { env: { R3D_BIN: noVer.exe }, sourceTree: LOCK.sourceTree })).status, 'fail');
    assert.equal((await checkR3d(ROOT, SPEC, { env: { R3D_BIN: noManifest.exe }, sourceTree: LOCK.sourceTree })).status, 'fail');
    const ok = await checkR3d(ROOT, SPEC, { env: { R3D_BIN: okRt.exe }, sourceTree: LOCK.sourceTree });
    assert.equal(ok.status, 'pass', ok.found);
    assert.equal(ok.data.sha256, okRt.sha);
    assert.equal(ok.data.sourceTree, LOCK.sourceTree);
    const bad = await checkR3d(ROOT, SPEC, { env: { R3D_BIN: wrongVer.exe, BNE_ALLOW_VERSION: '9.9.9' }, sourceTree: LOCK.sourceTree });
    assert.equal(bad.status, 'fail', 'B 路线仓内运行时不再接受 BNE_ALLOW_VERSION 放行');
    assert.match(bad.fix, /runtime\.mjs build/);
  } finally {
    for (const r of [noVer, noManifest, okRt, wrongVer]) fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('checkR3d：源码树漂移、构建过期或可执行文件被篡改 → 全部判失败并提示重建', async () => {
  const okRt = fakeRuntime({});
  const staleRt = fakeRuntime({ sourceTree: '0'.repeat(40) });
  const tamperedRt = fakeRuntime({ manifestSha: 'f'.repeat(64) });
  try {
    const drifted = await checkR3d(ROOT, SPEC, { env: { R3D_BIN: okRt.exe }, sourceTree: '1'.repeat(40) });
    assert.equal(drifted.status, 'fail');
    assert.equal(drifted.data.code, 'env.source-drift');
    assert.match(drifted.fix, /--update-lock/);

    const stale = await checkR3d(ROOT, SPEC, { env: { R3D_BIN: staleRt.exe }, sourceTree: LOCK.sourceTree });
    assert.equal(stale.status, 'fail');
    assert.equal(stale.data.code, 'env.runtime-stale');
    assert.match(stale.fix, /runtime\.mjs build/);

    const tampered = await checkR3d(ROOT, SPEC, { env: { R3D_BIN: tamperedRt.exe }, sourceTree: LOCK.sourceTree });
    assert.equal(tampered.status, 'fail');
    assert.equal(tampered.data.code, 'env.runtime-hash');
    assert.match(tampered.fix, /runtime\.mjs build/);
  } finally {
    for (const r of [okRt, staleRt, tamperedRt]) fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
