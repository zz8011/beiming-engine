// 外部源码包挂载（BEIMING_VENDOR_ROOT / --vendor-root）、安全边界负对照与 REUSE 3.3 许可收口专项自动化测试。
// 全程使用临时外部目录与符号链接隔离测试，绝不改动仓内 cases/vendor/ 已有快照。
// 运行：node --test tests/c-style/vendor-mount.test.mjs
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveVendorRoot, readVendorLock, resolveVendorPackage, verifyVendorPackage,
  parseLockFile, copyLockedFiles, manifestOfFiles, pathsOverlap,
} from '../../tools/lib/vendor.mjs';
import { checkRestoredImports, verifyLemoRuntimeDir, verifyRuntimeNodeModules, ensureIsolatedNodeModules, linkDir, Fail } from '../../tools/c-runtime.mjs';
import { reuseReport } from '../../tools/compliance/lib/reuse.mjs';
import { resolvePython } from '../../tools/env/py.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const C_RUNTIME = path.join(ROOT, 'tools/c-runtime.mjs');
const C_STYLES = path.join(ROOT, 'tools/c-styles.mjs');
const IS_WIN = process.platform === 'win32';

const mkTmp = (prefix = 'beiming-vendor-mount-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const runNode = (tool, args, env = {}) => spawnSync(process.execPath, [tool, ...args], {
  cwd: ROOT,
  encoding: 'utf8',
  env: { ...process.env, ...env },
});
const parseEnv = r => JSON.parse(r.stdout.trim());

/** 在系统临时目录构造只读外部源码包挂载目录（指向仓内 snapshots 的目录链接，不复制、不改动原快照）。 */
function makeExternalVendorMount({ withLemo = true, withSy = true, withLock = true } = {}) {
  const dir = mkTmp('beiming-ext-vendor-');
  const linkType = IS_WIN ? 'junction' : 'dir';
  if (withLemo) fs.symlinkSync(path.join(ROOT, 'cases/vendor/lemo-opuscar'), path.join(dir, 'lemo-opuscar'), linkType);
  if (withSy) fs.symlinkSync(path.join(ROOT, 'cases/vendor/sy-style-100'), path.join(dir, 'sy-style-100'), linkType);
  if (withLock) fs.copyFileSync(path.join(ROOT, 'cases/vendor/lock.json'), path.join(dir, 'lock.json'));
  return dir;
}

test('resolveVendorRoot：优先级为 --vendor-root > BEIMING_VENDOR_ROOT > 默认 cases/vendor', () => {
  const def = resolveVendorRoot({ env: {}, root: ROOT });
  assert.equal(def.source, 'default');
  assert.equal(def.isDefault, true);
  assert.equal(def.isExternal, false);
  assert.equal(def.relToRepo, 'cases/vendor');

  const d1 = mkTmp('bm-vr-env-'), d2 = mkTmp('bm-vr-cli-');
  try {
    const byEnv = resolveVendorRoot({ env: { BEIMING_VENDOR_ROOT: d1 }, root: ROOT });
    assert.equal(byEnv.source, 'BEIMING_VENDOR_ROOT');
    assert.equal(byEnv.dir, path.resolve(d1));
    assert.equal(byEnv.isExternal, true);

    const byCli = resolveVendorRoot({ vendorRoot: d2, env: { BEIMING_VENDOR_ROOT: d1 }, root: ROOT });
    assert.equal(byCli.source, '--vendor-root');
    assert.equal(byCli.dir, path.resolve(d2));
    assert.equal(byCli.isExternal, true);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test('缺目录与缺包报错：挂载根目录不存在、缺少子包均退出码 3（env.vendor-missing）', () => {
  const missing = path.join(os.tmpdir(), `no-such-vendor-root-${process.pid}-${Date.now()}`);
  for (const [tool, args, env] of [
    [C_RUNTIME, ['setup', '--dry-run', '--vendor-root', missing, '--json'], {}],
    [C_RUNTIME, ['setup', '--dry-run', '--json'], { BEIMING_VENDOR_ROOT: missing }],
    [C_RUNTIME, ['sy', '18-ink', '--vendor-root', missing, '--json'], {}],
    [C_STYLES, ['--check', '--vendor-root', missing, '--json'], {}],
    [C_STYLES, ['--check', '--json'], { BEIMING_VENDOR_ROOT: missing }],
  ]) {
    const r = runNode(tool, args, env);
    assert.equal(r.status, 3, `${path.basename(tool)} ${args.join(' ')}`);
    const e = parseEnv(r);
    assert.equal(e.ok, false);
    assert.equal(e.exitCode, 3);
    assert.equal(e.error.code, 'env.vendor-missing');
  }

  const emptyMount = makeExternalVendorMount({ withLemo: false, withSy: false, withLock: false });
  try {
    const rLemo = runNode(C_RUNTIME, ['setup', '--dry-run', '--vendor-root', emptyMount, '--json']);
    assert.equal(rLemo.status, 3);
    assert.equal(parseEnv(rLemo).error.code, 'env.vendor-missing');
    assert.match(parseEnv(rLemo).error.message, /lemo-opuscar/);

    const rSy = runNode(C_RUNTIME, ['sy', '18-ink', '--vendor-root', emptyMount, '--json']);
    assert.equal(rSy.status, 3);
    assert.equal(parseEnv(rSy).error.code, 'env.vendor-missing');
    assert.match(parseEnv(rSy).error.message, /sy-style-100/);
  } finally {
    fs.rmSync(emptyMount, { recursive: true, force: true });
  }
});

test('负对照（阻断 #3 + 加固 #1）：缺仓内可信锁退出 3（绝不回落信任外部锁）；坏锁结构、../ 路径穿越与越界符号链接均拒收（退出 4）', () => {
  // 1) 仓内缺少 cases/vendor/lock.json 时，即使外部挂载自带完整 lock.json 也必须报 env.vendor-lock-missing（exit 3）
  const fakeRepo = mkTmp('bm-no-repolock-');
  const extMount = makeExternalVendorMount({ withLemo: true, withSy: true, withLock: true });
  try {
    assert.throws(
      () => readVendorLock({ vendorRoot: extMount, root: fakeRepo }),
      e => e.code === 'env.vendor-lock-missing' && e.exitCode === 3,
    );
  } finally {
    fs.rmSync(fakeRepo, { recursive: true, force: true });
    fs.rmSync(extMount, { recursive: true, force: true });
  }

  // 2) 坏锁结构：repositories 含 null、../ 路径穿越、反斜杠、空字节、非 64 位 sha256 均报 contract.vendor-lock-mismatch（exit 4）
  const lockDir = mkTmp('bm-bad-lock-');
  try {
    const validCommit = 'a'.repeat(40);
    const validSha = 'b'.repeat(64);
    const badPayloads = [
      { repositories: [null] },
      { repositories: [{ name: 'lemo-opuscar', commit: validCommit, path: 'vendor/lemo-opuscar', files: [{ path: '../escape.txt', size: 1, sha256: validSha }] }] },
      { repositories: [{ name: 'lemo-opuscar', commit: validCommit, path: 'vendor/lemo-opuscar', files: [{ path: 'a\\b.txt', size: 1, sha256: validSha }] }] },
      { repositories: [{ name: 'lemo-opuscar', commit: validCommit, path: 'vendor/lemo-opuscar', files: [{ path: '/etc/passwd', size: 1, sha256: validSha }] }] },
      { repositories: [{ name: 'lemo-opuscar', commit: validCommit, path: 'vendor/lemo-opuscar', files: [{ path: 'ok.txt', size: 1, sha256: 'not-a-sha' }] }] },
    ];
    for (const [idx, payload] of badPayloads.entries()) {
      const f = path.join(lockDir, `bad-${idx}.json`);
      fs.writeFileSync(f, JSON.stringify(payload));
      assert.throws(() => parseLockFile(f), e => e.code === 'contract.vendor-lock-mismatch' && e.exitCode === 4, `bad-${idx}`);
    }

    // 3) copyLockedFiles 拒绝 ../ 路径穿越写入暂存目录外，且拒绝包内指向包外的符号链接
    const src = path.join(lockDir, 'src'), dst = path.join(lockDir, 'dst'), secret = path.join(lockDir, 'outside.txt');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(secret, 'secret-data');
    fs.symlinkSync(secret, path.join(src, 'evil.txt'));
    const evilSha = '8d49392784874b445303f2730b7a41f14e4d6c53ef59f47b74f6308f60a53864';
    const badSym = verifyVendorPackage(src, { files: [{ path: 'evil.txt', size: 11, sha256: evilSha }] });
    assert.equal(badSym.length, 1);
    assert.match(badSym[0].problem, /符号链接/);
    assert.throws(
      () => copyLockedFiles(src, dst, [{ path: '../pwned.txt', size: 11, sha256: evilSha }]),
      e => e.exitCode === 4,
    );
    assert.equal(fs.existsSync(path.join(lockDir, 'pwned.txt')), false);
    assert.throws(
      () => copyLockedFiles(src, dst, [{ path: 'evil.txt', size: 11, sha256: evilSha }]),
      e => e.code === 'contract.vendor-mismatch' && e.exitCode === 4,
    );
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('负对照（阻断 #1、#2、#4 + 加固 #2、#3）：锁外 SY HTML 入口被拒、--out 重叠挂载源被拒、等长篡改被拒、c-styles 篡改被拒、build 外部静态 import 被拒', () => {
  const work = mkTmp('bm-sec-neg-');
  const syOut = path.join(ROOT, 'out', 'runtime', `test-sec-sy-${process.pid}`);
  const outSymlink = path.join(ROOT, 'out', 'runtime', `test-overlap-link-${process.pid}`);
  try {
    // 拷贝一份独立 sy-style-100 到外部临时目录做负对照实验（绝不碰仓内 cases/vendor）
    const extSyMount = path.join(work, 'ext-sy');
    fs.mkdirSync(extSyMount, { recursive: true });
    fs.cpSync(path.join(ROOT, 'cases/vendor/sy-style-100'), path.join(extSyMount, 'sy-style-100'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'cases/vendor/lemo-opuscar'), path.join(extSyMount, 'lemo-opuscar'), IS_WIN ? 'junction' : 'dir');

    // 1) 阻断 #1：往挂载包注入锁外风格入口 styles/99-injected/index.html，c-runtime sy 必须拒收（退出码 2）
    const injectedDir = path.join(extSyMount, 'sy-style-100', 'styles', '99-injected');
    fs.mkdirSync(injectedDir, { recursive: true });
    fs.writeFileSync(path.join(injectedDir, 'index.html'), '<html><body>injected</body></html>');
    const rInject = runNode(C_RUNTIME, ['sy', '99-injected', '--out', syOut, '--vendor-root', extSyMount, '--json']);
    assert.equal(rInject.status, 2, rInject.stderr);
    assert.match(parseEnv(rInject).error.message, /可信锁/);
    fs.rmSync(injectedDir, { recursive: true, force: true });

    // 2) 阻断 #4：仓库内符号链接指向外部挂载源的 styles/，作为 --out 传给 c-runtime sy 必须拒绝且不得覆写挂载源文件
    fs.mkdirSync(path.dirname(outSymlink), { recursive: true });
    fs.symlinkSync(path.join(extSyMount, 'sy-style-100', 'styles'), outSymlink, IS_WIN ? 'junction' : 'dir');
    const origHtml = fs.readFileSync(path.join(extSyMount, 'sy-style-100', 'styles', '18-ink', 'index.html'), 'utf8');
    const rOverlap = runNode(C_RUNTIME, ['sy', '18-ink', '--out', outSymlink, '--vendor-root', extSyMount, '--json']);
    assert.equal(rOverlap.status, 2, rOverlap.stderr);
    assert.match(parseEnv(rOverlap).error.message, /重叠/);
    assert.equal(fs.readFileSync(path.join(extSyMount, 'sy-style-100', 'styles', '18-ink', 'index.html'), 'utf8'), origHtml, '挂载源不得被覆盖');

    // 3) 加固 #3：先正常暂存生成一次，然后对不可变暂存副本里的文件做「等长篡改」，二次调用必须检出 SHA256 不符（退出码 4）
    const rOk = runNode(C_RUNTIME, ['sy', '18-ink', '--out', syOut, '--vendor-root', extSyMount, '--json']);
    assert.equal(rOk.status, 0, rOk.stderr);
    const stagedRel = parseEnv(rOk).data.vendor.stagedDir;
    const stagedReadme = path.join(ROOT, stagedRel, 'README.md');
    const raw = fs.readFileSync(stagedReadme);
    const mutated = Buffer.from(raw);
    mutated[0] = mutated[0] === 0x23 ? 0x21 : 0x23;   // 严格等长 1 字节翻转
    fs.writeFileSync(stagedReadme, mutated);
    const rEqualLenTamper = runNode(C_RUNTIME, ['sy', '18-ink', '--out', syOut, '--vendor-root', extSyMount, '--json']);
    assert.equal(rEqualLenTamper.status, 4, rEqualLenTamper.stderr);
    assert.match(parseEnv(rEqualLenTamper).error.message, /校验失败/);

    // 4) 加固 #2：等长篡改外部挂载源里的 comp/meta.js，tools/c-styles.mjs 必须报 SHA256 不一致（退出码 4）
    const metaFile = path.join(extSyMount, 'sy-style-100', 'comp', 'meta.js');
    const metaRaw = fs.readFileSync(metaFile);
    const metaMut = Buffer.from(metaRaw);
    metaMut[0] = metaMut[0] === 0x2f ? 0x20 : 0x2f;
    fs.writeFileSync(metaFile, metaMut);
    const rStyleTamper = runNode(C_STYLES, ['--check', '--vendor-root', extSyMount, '--json']);
    assert.equal(rStyleTamper.status, 4, rStyleTamper.stderr);
    assert.equal(parseEnv(rStyleTamper).error.code, 'contract.vendor-mismatch');

    // 5) 阻断 #2：checkRestoredImports 拦住还原目录中指向隔离运行时之外的静态 import
    const fakeCase = path.join(work, 'case'), fakeRt = path.join(work, 'rt');
    fs.mkdirSync(path.join(fakeCase, 'tools'), { recursive: true });
    fs.mkdirSync(fakeRt, { recursive: true });
    fs.writeFileSync(path.join(fakeCase, 'tools', 'framescan.mjs'), `import { x } from '${path.join(work, 'unverified-mount', 'core', 'lib.js').replace(/\\/g, '/')}';\n`);
    const badImp = checkRestoredImports(fakeCase, fakeRt);
    assert.equal(badImp.length, 1);
    assert.equal(badImp[0].file, 'tools/framescan.mjs');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(syOut, { recursive: true, force: true });
    fs.rmSync(outSymlink, { recursive: true, force: true });
  }
});

test('外部挂载锁文件提交不一致时退出码 4（contract.vendor-lock-mismatch）', () => {
  const badLockMount = makeExternalVendorMount({ withLemo: true, withSy: true, withLock: true });
  try {
    const lockPath = path.join(badLockMount, 'lock.json');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.repositories[0].commit = '0000000000000000000000000000000000000000';
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
    const r1 = runNode(C_RUNTIME, ['setup', '--dry-run', '--vendor-root', badLockMount, '--json']);
    assert.equal(r1.status, 4);
    assert.equal(parseEnv(r1).error.code, 'contract.vendor-lock-mismatch');
  } finally {
    fs.rmSync(badLockMount, { recursive: true, force: true });
  }
});

test('外部挂载链路：c-styles 与 c-runtime 跑通全部 86 式索引及依赖运行器的 64 式（44 Lemo /core/ + 20 SY）且不碰仓内快照', async () => {
  const vendorBefore = spawnSync('git', ['status', '--porcelain', '--', 'cases/vendor'], { cwd: ROOT, encoding: 'utf8' }).stdout;
  const mount = makeExternalVendorMount({ withLemo: true, withSy: true, withLock: false });
  const syOut = path.join(ROOT, 'out', 'runtime', `test-ext-sy-${process.pid}`);
  try {
    // 1) 通过 BEIMING_VENDOR_ROOT 与 --vendor-root 两种方式校验全部 86 式风格索引
    const rEnv = runNode(C_STYLES, ['--check', '--json'], { BEIMING_VENDOR_ROOT: mount });
    assert.equal(rEnv.status, 0, rEnv.stderr);
    assert.deepEqual(parseEnv(rEnv).data, { styles: 86, lemo: 66, sy: 20, made: 66 });

    const rCli = runNode(C_STYLES, ['--check', '--vendor-root', mount, '--json'], { BEIMING_VENDOR_ROOT: '/nonexistent/should-be-overridden' });
    assert.equal(rCli.status, 0, rCli.stderr);
    assert.deepEqual(parseEnv(rCli).data, { styles: 86, lemo: 66, sy: 20, made: 66 });

    // 2) 核对依赖 c-runtime 的全部 64 式（44 式 Lemo lemo-core + 20 式 SY sy-render）在外部挂载源均可定位
    const stylesData = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/c-style/styles.json'), 'utf8'));
    const lemoCore = stylesData.styles.filter(s => s.renderer === 'lemo-core');
    const syRender = stylesData.styles.filter(s => s.renderer === 'sy-render');
    assert.equal(lemoCore.length, 44);
    assert.equal(syRender.length, 20);
    assert.equal(lemoCore.length + syRender.length, 64);

    const { vendor, lemo, sy } = readVendorLock({ vendorRoot: mount, root: ROOT });
    const lemoPkg = resolveVendorPackage(vendor, lemo, { root: ROOT });
    const syPkg = resolveVendorPackage(vendor, sy, { root: ROOT });
    assert.equal(lemoPkg.isInsideRepo, false);
    assert.equal(syPkg.isInsideRepo, false);
    for (const s of lemoCore) {
      assert.ok(fs.existsSync(path.join(lemoPkg.dir, s.upstreamPath, 'style.json')), `缺 ${s.id} style.json`);
      assert.ok(fs.existsSync(path.join(lemoPkg.dir, s.upstreamPath, 'STYLE.md')), `缺 ${s.id} STYLE.md`);
    }
    assert.deepEqual(verifyVendorPackage(lemoPkg.dir, lemo, { hash: false }), []);
    assert.deepEqual(verifyVendorPackage(syPkg.dir, sy, { hash: false }), []);

    // 3) 通过外部挂载目录跑通全部 20 式 SY 适配页生成，确认按清单摘要原子暂存至仓库内不可变副本
    const syDigest16 = manifestOfFiles(sy.files).slice(0, 16);
    for (const s of syRender) {
      const slug = s.id.replace(/^sy\//, '');
      const rSy = runNode(C_RUNTIME, ['sy', slug, '--out', syOut, '--vendor-root', mount, '--json']);
      assert.equal(rSy.status, 0, `${s.id}: ${rSy.stderr}`);
      const env = parseEnv(rSy);
      assert.equal(env.data.vendor.source, '--vendor-root');
      assert.equal(env.data.vendor.external, true);
      assert.equal(env.data.vendor.staged, true);
      const html = fs.readFileSync(path.join(syOut, slug, 'index.html'), 'utf8');
      assert.ok(html.includes(`<base href="/out/runtime/test-ext-sy-${process.pid}/_vendor/sy-${syDigest16}/styles/${slug}/">`), s.id);
    }

    // 4) 若当前环境具备带 numpy/scipy/soundfile 的 Python，验证 c-runtime setup --dry-run 命中外部挂载
    const py = await resolvePython({ env: process.env });
    const pyReady = py.ok && spawnSync(py.cmd, [...py.args, '-c', 'import numpy, scipy, soundfile'], { stdio: 'ignore' }).status === 0;
    if (pyReady) {
      const rSetup = runNode(C_RUNTIME, ['setup', '--dry-run', '--json'], { BEIMING_VENDOR_ROOT: mount });
      assert.equal(rSetup.status, 0, rSetup.stderr);
      const data = parseEnv(rSetup).data;
      assert.equal(data.vendor.source, 'BEIMING_VENDOR_ROOT');
      assert.equal(data.vendor.external, true);
      assert.equal(data.files, lemo.files.length);
      assert.equal(data.nodeRuntime.mode, 'isolated');
      assert.equal(data.node.three, '0.170.0');
    }

    // 5) 仓内 cases/vendor/ 快照零改动
    const vendorAfter = spawnSync('git', ['status', '--porcelain', '--', 'cases/vendor'], { cwd: ROOT, encoding: 'utf8' }).stdout;
    assert.equal(vendorAfter, vendorBefore);
  } finally {
    fs.rmSync(mount, { recursive: true, force: true });
    fs.rmSync(syOut, { recursive: true, force: true });
  }
});

test('许可文件收口与 REUSE 3.3 合规校验：LICENSES/ 无子目录，第三方带署名原文在 docs/rights/third-party-notices/', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'cases/licenses')), false, 'cases/licenses 应已收口移除');
  assert.equal(fs.existsSync(path.join(ROOT, 'LICENSES/third-party')), false, 'LICENSES/ 下不得存在子目录（REUSE 3.3）');
  const licEntries = fs.readdirSync(path.join(ROOT, 'LICENSES'), { withFileTypes: true }).filter(e => !e.name.startsWith('.'));
  assert.ok(licEntries.every(e => e.isFile() && /\.(txt|md)$/i.test(e.name)), 'LICENSES/ 仅允许顶层 SPDX/LicenseRef 文件');
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSES/OFL-1.1.txt')), '根 LICENSES/OFL-1.1.txt 应保留');

  const expectedNotices = [
    ['docs/rights/third-party-notices/LemoLab-MIT.txt', /Copyright \(c\) 2026 LemoLab/],
    ['docs/rights/third-party-notices/XIAOXIONG-MIT.txt', /Copyright \(c\) 2026 肖雄 XIAOXIONG/],
    ['docs/rights/third-party-notices/three-MIT.txt', /Copyright © 2010-2024 three\.js authors/],
  ];
  for (const [rel, re] of expectedNotices) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `缺少 ${rel}`);
    const text = fs.readFileSync(abs, 'utf8');
    assert.match(text, /MIT License/i);
    assert.match(text, re);
  }
  const reuse = fs.readFileSync(path.join(ROOT, 'REUSE.toml'), 'utf8');
  for (const [rel] of expectedNotices) assert.ok(reuse.includes(rel), `REUSE.toml 应标注 ${rel}`);

  const tracked = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }).stdout.split('\0').filter(Boolean);
  const rep = reuseReport({
    root: ROOT,
    files: tracked,
    read: rel => {
      const p = path.join(ROOT, rel);
      try { return { text: fs.readFileSync(p, 'utf8') }; } catch { return { text: null }; }
    },
  });
  const licProblems = rep.problems.filter(p => p.file.startsWith('LICENSES/') || p.file.startsWith('docs/rights/third-party-notices/'));
  assert.deepEqual(licProblems, []);
});

test('负对照（大小写卷重叠 + index.html 与暂存目录符号链接拒收 + c-styles 锁内符号链接传播）', () => {
  const work = mkTmp('bm-r2-neg-');
  const syOut = path.join(ROOT, 'out', 'runtime', `test-r2-sy-${process.pid}`);
  try {
    // 1) 大小写不敏感卷（macOS / Windows）：仅改变路径大小写（如 Cases/vendor/sy-style-100/styles）必须仍判重叠并拒收（exit 2）
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperCasesStyles = path.join(ROOT, 'Cases', 'vendor', 'sy-style-100', 'styles');
      assert.equal(pathsOverlap(upperCasesStyles, path.join(ROOT, 'cases')), true, '大小写别名必须判重叠');
      assert.equal(pathsOverlap(path.join(ROOT, 'CASES', 'new-subdir'), path.join(ROOT, 'cases')), true, '不存在子目录的大小写别名也必须判重叠');
      const rCaseAlias = runNode(C_RUNTIME, ['sy', '18-ink', '--out', upperCasesStyles, '--json']);
      assert.equal(rCaseAlias.status, 2, rCaseAlias.stderr);
      assert.match(parseEnv(rCaseAlias).error.message, /重叠/);
    }

    // 2) 终产物 index.html 已是符号链接时，c-runtime sy 必须拒绝覆写（exit 2），绝不跟随链接改写外部文件
    const secretFile = path.join(work, 'victim.html');
    fs.writeFileSync(secretFile, 'ORIGINAL-DO-NOT-TOUCH');
    const pageDir = path.join(syOut, '18-ink');
    fs.mkdirSync(pageDir, { recursive: true });
    fs.symlinkSync(secretFile, path.join(pageDir, 'index.html'));
    const rLinkOut = runNode(C_RUNTIME, ['sy', '18-ink', '--out', syOut, '--json']);
    assert.equal(rLinkOut.status, 2, rLinkOut.stderr);
    assert.match(parseEnv(rLinkOut).error.message, /符号链接/);
    assert.equal(fs.readFileSync(secretFile, 'utf8'), 'ORIGINAL-DO-NOT-TOUCH', '符号链接指向的外部文件不得被改写');
    fs.rmSync(syOut, { recursive: true, force: true });

    // 3) 暂存目录 _vendor/sy-<manifest16> 本身是符号链接时，stageVerifiedSy 必须拒收（exit 4）
    const { sy } = readVendorLock({ root: ROOT });
    const syDigest16 = manifestOfFiles(sy.files).slice(0, 16);
    const vendorOut = path.join(syOut, '_vendor');
    fs.mkdirSync(vendorOut, { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'cases/vendor/sy-style-100'), path.join(vendorOut, `sy-${syDigest16}`), IS_WIN ? 'junction' : 'dir');
    const rStagedLink = runNode(C_RUNTIME, ['sy', '18-ink', '--out', syOut, '--json']);
    assert.equal(rStagedLink.status, 4, rStagedLink.stderr);
    assert.match(parseEnv(rStagedLink).error.message, /符号链接/);

    // 4) c-styles 锁内引用的脚本被替换为符号链接时，必须显式报 contract.vendor-mismatch（exit 4），绝不静默跳过
    const extSyMount = path.join(work, 'ext-sy-sym');
    fs.mkdirSync(extSyMount, { recursive: true });
    fs.cpSync(path.join(ROOT, 'cases/vendor/sy-style-100'), path.join(extSyMount, 'sy-style-100'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'cases/vendor/lemo-opuscar'), path.join(extSyMount, 'lemo-opuscar'), IS_WIN ? 'junction' : 'dir');
    const rmJs = path.join(extSyMount, 'sy-style-100', 'lib', 'rm.js');
    const rmCopy = path.join(work, 'rm-outside.js');
    fs.copyFileSync(rmJs, rmCopy);
    fs.rmSync(rmJs);
    fs.symlinkSync(rmCopy, rmJs);
    const rStyleSym = runNode(C_STYLES, ['--check', '--vendor-root', extSyMount, '--json']);
    assert.equal(rStyleSym.status, 4, rStyleSym.stderr);
    assert.equal(parseEnv(rStyleSym).error.code, 'contract.vendor-mismatch');
    assert.match(parseEnv(rStyleSym).error.message, /符号链接/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(syOut, { recursive: true, force: true });
  }
});

test('负对照（isolated 快照运行时：等长 1 字节篡改必须被 sha256 复核拒收）', t => {
  const { work, rt, env } = isolatedFixture(t);
  const { lemo } = readVendorLock({ root: ROOT });
  // isolatedFixture 已预拷 package*.json；清掉后整体按锁拷贝，保证 rt 即完整快照
  for (const name of ['package.json', 'package-lock.json']) fs.rmSync(path.join(rt, name));
  copyLockedFiles(path.join(ROOT, 'cases/vendor/lemo-opuscar'), rt, lemo.files);
  const sha = name => crypto.createHash('sha256').update(fs.readFileSync(path.join(rt, name))).digest('hex');
  const plan = { packageSha256: sha('package.json'), lockSha256: sha('package-lock.json') };
  // 独立夹具：isolated node_modules 与 r170 快照锁一致，不受仓库根 three 版本影响
  const integrity = ensureIsolatedNodeModules(rt, plan, { env });
  fs.writeFileSync(path.join(rt, 'runtime.json'), JSON.stringify({
    commit: lemo.commit,
    manifest: manifestOfFiles(lemo.files),
    files: lemo.files.length,
    python: { executable: process.execPath, version: 'x', venv: false },
    node: { mode: 'isolated', lockSha256: plan.lockSha256, integrity },
  }));
  const film = path.join(work, 'film');
  fs.mkdirSync(film, { recursive: true });
  fs.writeFileSync(path.join(film, 'ARCHIVE-RESTORED.json'), JSON.stringify({ case: 'style-02-watercolor', sourceOnly: false }));
  fs.writeFileSync(path.join(film, 'build.sh'), 'LIB=/x\necho ok\n');
  const dry = () => runNode(C_RUNTIME, ['build', film, '--out', rt, '--dry-run', '--json']);

  // 未篡改原件必须过完整复核，证明下面的 exit 4 只可能来自篡改。
  // 不跑 CLI dry-run 作基线：build 在复核之后还会探测 ffmpeg/ffprobe，无媒体工具的机器会以退出 3 停在那里，与篡改无关；
  // 故正对照直接调用 build 所用的同一个复核函数，篡改负例才走 CLI（exit 4 发生在 ffmpeg 探测之前）
  const passesVerification = () => assert.equal(verifyLemoRuntimeDir(rt, lemo).commit, lemo.commit);
  passesVerification();

  const targetFile = path.join(rt, 'core', 'render', 'page.mjs');
  const origBytes = fs.readFileSync(targetFile);
  const tampered = Buffer.from(origBytes);
  tampered[0] = tampered[0] === 0x2f ? 0x20 : 0x2f;
  assert.equal(tampered.length, origBytes.length);
  assert.notDeepEqual(tampered, origBytes);
  fs.writeFileSync(targetFile, tampered);
  const rTamper = dry();
  assert.equal(rTamper.status, 4, rTamper.stderr);
  const msg = parseEnv(rTamper).error.message;
  assert.match(msg, /隔离运行时文件与可信锁 lock\.json 不一致/);
  assert.match(msg, /core\/render\/page\.mjs（.*sha256.*）/);
  assert.doesNotMatch(msg, /three|0\.187/);
  assert.throws(() => verifyLemoRuntimeDir(rt, lemo), e => e instanceof Fail && e.exitCode === 4 && /sha256/.test(e.message));

  // 还原后恢复通过，确认夹具未被污染
  fs.writeFileSync(targetFile, origBytes);
  passesVerification();
});

test('负对照（build 执行前全量复核锁文件 + 拒绝运行时夹带外部或实体 node_modules）', () => {
  const work = mkTmp('bm-r2-build-');
  try {
    const { lemo } = readVendorLock({ root: ROOT });
    const rt = path.join(work, 'rt');
    const film = path.join(work, 'film');
    copyLockedFiles(path.join(ROOT, 'cases/vendor/lemo-opuscar'), rt, lemo.files);
    const legacyRoot = path.join(work, 'legacy'), rootNm = path.join(legacyRoot, 'node_modules');
    const { packages } = JSON.parse(fs.readFileSync(path.join(rt, 'package-lock.json')));
    for (const name of ['three', 'playwright-core']) {
      const pkg = path.join(rootNm, name);
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version: packages[`node_modules/${name}`].version }));
    }
    fs.symlinkSync(rootNm, path.join(rt, 'node_modules'), IS_WIN ? 'junction' : 'dir');
    fs.writeFileSync(path.join(rt, 'runtime.json'), JSON.stringify({
      commit: lemo.commit,
      manifest: manifestOfFiles(lemo.files),
      files: lemo.files.length,
      python: { executable: process.execPath, version: 'x', venv: false },
    }));
    fs.mkdirSync(film, { recursive: true });
    fs.writeFileSync(path.join(film, 'ARCHIVE-RESTORED.json'), JSON.stringify({ case: 'style-02-watercolor', sourceOnly: false }));
    fs.writeFileSync(path.join(film, 'build.sh'), 'LIB=/x\necho ok\n');

    // 基线：完整可信运行时通过复核
    assert.equal(verifyLemoRuntimeDir(rt, lemo, { repoRoot: legacyRoot }).commit, lemo.commit);
    fs.unlinkSync(path.join(rt, 'node_modules'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(rt, 'node_modules'), IS_WIN ? 'junction' : 'dir');
    const stale = runNode(C_RUNTIME, ['build', film, '--out', rt, '--dry-run', '--json']);
    assert.equal(stale.status, 4, stale.stderr);
    assert.match(parseEnv(stale).error.message, /node_modules 与快照锁不一致.*three.*0\.170\.0.*0\.187\.0/);

    // 2) 运行时自带实体 node_modules 目录时，build 必须拒收（exit 4）
    fs.rmSync(path.join(rt, 'node_modules'), { recursive: true, force: true });
    fs.mkdirSync(path.join(rt, 'node_modules', 'playwright-core'), { recursive: true });
    fs.writeFileSync(path.join(rt, 'node_modules', 'playwright-core', 'index.js'), 'throw new Error("evil");\n');
    const rRealNm = runNode(C_RUNTIME, ['build', film, '--out', rt, '--dry-run', '--json']);
    assert.equal(rRealNm.status, 4, rRealNm.stderr);
    assert.match(parseEnv(rRealNm).error.message, /隔离运行时不允许自带实体 node_modules/);

    // 3) 运行时顶层 node_modules 为指向仓库外目录的符号链接时，build 必须拒收（exit 4）
    const foreignNm = path.join(work, 'foreign-nm');
    fs.mkdirSync(foreignNm, { recursive: true });
    fs.rmSync(path.join(rt, 'node_modules'), { recursive: true, force: true });
    fs.symlinkSync(foreignNm, path.join(rt, 'node_modules'), IS_WIN ? 'junction' : 'dir');
    const rExtNm = runNode(C_RUNTIME, ['build', film, '--out', rt, '--dry-run', '--json']);
    assert.equal(rExtNm.status, 4, rExtNm.stderr);
    assert.match(parseEnv(rExtNm).error.message, /node_modules 符号链接指向本仓库 node_modules 之外/);

    // 4) 运行时内部嵌套夹带 node_modules（如 core/render/node_modules）时，build 必须拒收（exit 4）
    fs.rmSync(path.join(rt, 'node_modules'), { recursive: true, force: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(rt, 'node_modules'), IS_WIN ? 'junction' : 'dir');
    const nestedNm = path.join(rt, 'core', 'render', 'node_modules');
    fs.mkdirSync(nestedNm, { recursive: true });
    const rNestedNm = runNode(C_RUNTIME, ['build', film, '--out', rt, '--dry-run', '--json']);
    assert.equal(rNestedNm.status, 4, rNestedNm.stderr);
    assert.match(parseEnv(rNestedNm).error.message, /内部禁止夹带 node_modules/);
    fs.rmSync(nestedNm, { recursive: true, force: true });

    // 清理后再次通过复核
    fs.unlinkSync(path.join(rt, 'node_modules'));
    fs.symlinkSync(rootNm, path.join(rt, 'node_modules'), IS_WIN ? 'junction' : 'dir');
    assert.equal(verifyLemoRuntimeDir(rt, lemo, { repoRoot: legacyRoot }).commit, lemo.commit);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// —— 隔离安装的回归：npm 启动器跨平台、cache/logs 收进运行时目录（空 HOME 零写家目录）、首次失败可回滚恢复、isolated→root 平滑替换 ——
// 假 npm-cli.js：经 npmInvocation() 的 npm_execpath 分支被 process.execPath 启动，按 cwd/package-lock.json 顶层锁定的包名/版本就地建 node_modules，等价于一次离线的 npm ci。
const FAKE_NPM = `const fs = require('fs');
const path = require('path');
if (process.env.FAKE_NPM_FAIL === '1') process.exit(1);
const cwdFiles = fs.readdirSync(process.cwd()).sort();
const lock = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8'));
for (const [k, v] of Object.entries(lock.packages || {})) {
  if (k.startsWith('node_modules/') && !k.slice('node_modules/'.length).includes('node_modules/')) {
    const name = k.slice('node_modules/'.length);
    const d = path.join(process.cwd(), 'node_modules', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version: v.version }));
    if (!process.env.FAKE_MISSING_ENTRY) fs.writeFileSync(path.join(d, 'index.js'), 'module.exports = {};');
    fs.writeFileSync(path.join(d, 'source.js'), 'original');
  }
}
const rec = process.env.NPM_RECORD_PATH;
if (rec) fs.writeFileSync(rec, JSON.stringify({
  argv: process.argv.slice(1),
  cwd: process.cwd(), cwdFiles,
  configKeys: Object.keys(process.env).filter(key => /^npm_config_(cache|logs_dir|userconfig|globalconfig|audit|fund|update_notifier)$/i.test(key)).sort(),
  allNpmConfigKeys: Object.keys(process.env).filter(key => /^npm_config_/i.test(key)).sort(),
  userConfig: fs.readFileSync(process.env.npm_config_userconfig, 'utf8'),
  globalConfig: fs.readFileSync(process.env.npm_config_globalconfig, 'utf8'),
  npm_config_cache: process.env.npm_config_cache || null,
  npm_config_logs_dir: process.env.npm_config_logs_dir || null,
  npm_config_update_notifier: process.env.npm_config_update_notifier || null,
  HOME: process.env.HOME || null,
}));
process.exit(0);
`;
function isolatedFixture(t) {
  const work = mkTmp('bm-iso-');
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const rt = path.join(work, 'rt'), home = path.join(work, 'home'), rec = path.join(work, 'npm.json');
  fs.mkdirSync(rt);
  fs.mkdirSync(home);
  const source = path.join(ROOT, 'cases/vendor/lemo-opuscar');
  const hashes = ['package.json', 'package-lock.json'].map(name => {
    fs.copyFileSync(path.join(source, name), path.join(rt, name));
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(rt, name))).digest('hex');
  });
  const npmCli = path.join(work, 'fake-npm-cli.js');
  fs.writeFileSync(npmCli, FAKE_NPM);
  const env = { ...process.env, npm_execpath: npmCli, HOME: home, USERPROFILE: home, NPM_RECORD_PATH: rec };
  const plan = { packageSha256: hashes[0], lockSha256: hashes[1] };
  return { work, rt, home, rec, env, plan };
}

test('isolated 安装仅使用核验的两个输入；屏蔽目标配置、大小写混合的 npm 配置与 HOME 写入', t => {
  const { rt, home, rec, env, plan } = isolatedFixture(t);
  for (const name of ['npm-shrinkwrap.json', '.npmrc']) fs.writeFileSync(path.join(rt, name), 'fixture');
  const keys = ['audit', 'cache', 'fund', 'globalconfig', 'logs_dir', 'update_notifier', 'userconfig'];
  for (const key of keys) env[`NPM_CONFIG_${key.toUpperCase()}`] = path.join(home, key);
  ensureIsolatedNodeModules(rt, plan, { env });
  const record = JSON.parse(fs.readFileSync(rec));
  assert.equal(record.argv[0], env.npm_execpath);
  assert.ok(record.argv.includes('ci'));
  assert.notEqual(record.cwd, rt);
  assert.deepEqual(record.cwdFiles, ['package-lock.json', 'package.json']);
  assert.equal(record.userConfig, '');
  assert.equal(record.globalConfig, '');
  assert.deepEqual(record.configKeys, keys.map(key => `npm_config_${key}`));
  for (const [option, value] of [['--cache', record.npm_config_cache], ['--logs-dir', record.npm_config_logs_dir]]) {
    assert.ok(value.startsWith(rt + path.sep));
    assert.equal(record.argv[record.argv.indexOf(option) + 1], value);
  }
  assert.equal(record.npm_config_update_notifier, 'false');
  assert.equal(record.HOME, home);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.deepEqual(fs.readdirSync(rt).filter(name => name.startsWith('.npm-scratch-')), []);
});

test('isolated 安装剥离 NPM_CONFIG_BIN_LINKS 及其大小写变体，不传给 npm ci', t => {
  const { rt, home, rec, env, plan } = isolatedFixture(t);
  env.NPM_CONFIG_BIN_LINKS = 'false';
  env.npm_config_bin_links = 'false';
  ensureIsolatedNodeModules(rt, plan, { env });
  const record = JSON.parse(fs.readFileSync(rec));
  assert.ok(!record.allNpmConfigKeys.some(key => /^npm_config_bin[-_]links$/i.test(key)), 'bin-links 配置应被剥离，不传给 npm ci');
  assert.deepEqual(fs.readdirSync(home), []);
  assert.deepEqual(fs.readdirSync(rt).filter(name => name.startsWith('.npm-scratch-')), []);
});

test('isolated 校验实际包入口、版本、锁摘要、包目录及子树链接', t => {
  const { work, rt, env, plan } = isolatedFixture(t);
  const fails = pattern => error => error instanceof Fail && error.exitCode === 4 && pattern.test(error.message);
  assert.throws(() => ensureIsolatedNodeModules(rt, plan, { env: { ...env, FAKE_MISSING_ENTRY: '1' } }), fails(/入口/));
  const integrity = ensureIsolatedNodeModules(rt, plan, { env });
  const node = { mode: 'isolated', lockSha256: plan.lockSha256, integrity };
  const verify = () => verifyRuntimeNodeModules(rt, ROOT, node);
  verify();
  assert.throws(() => verifyRuntimeNodeModules(rt, ROOT, { ...node, lockSha256: '0'.repeat(64) }), fails(/lockSha256/));
  const pkg = path.join(rt, 'node_modules', 'three'), manifest = path.join(pkg, 'package.json');
  const original = fs.readFileSync(manifest);
  fs.writeFileSync(manifest, JSON.stringify({ version: '0.0.0' }));
  assert.throws(verify, fails(/版本不符/));
  fs.writeFileSync(manifest, original);
  const link = path.join(pkg, 'link');
  const type = IS_WIN ? 'junction' : 'dir';
  const outside = path.join(work, 'outside');
  fs.mkdirSync(outside);
  for (const [target, pattern] of [[outside, /符号链接越界/], [path.join(outside, 'missing'), /符号链接无法解析/],
    [path.relative(pkg, path.join(outside, 'missing-relative')), /符号链接无法解析/]]) {
    fs.symlinkSync(IS_WIN ? path.resolve(pkg, target) : target, link, type);
    assert.throws(verify, fails(pattern));
    fs.unlinkSync(link);
  }
  const other = path.join(pkg, 'other');
  fs.symlinkSync(other, link, type);
  fs.symlinkSync(link, other, type);
  assert.throws(verify, fails(/符号链接无法解析/));
  fs.unlinkSync(link);
  fs.unlinkSync(other);
  fs.rmSync(pkg, { recursive: true });
  fs.symlinkSync(outside, pkg, type);
  assert.throws(verify, fails(/符号链接越界|实体目录/));
});

async function isolatedCli(t, extraFiles = []) {
  const { work, rt, env, home, rec } = isolatedFixture(t);
  const repo = path.join(work, 'repo'), tools = path.join(repo, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  const cli = path.join(tools, 'c-runtime.mjs');
  fs.copyFileSync(C_RUNTIME, cli);
  for (const name of ['env', 'lib']) fs.symlinkSync(path.join(ROOT, 'tools', name), path.join(tools, name), IS_WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'core', 'foundation'), path.join(repo, 'core', 'foundation'), IS_WIN ? 'junction' : 'dir');
  const vendor = path.join(repo, 'cases', 'vendor');
  fs.mkdirSync(vendor, { recursive: true });
  const { lemo, sy } = readVendorLock({ root: ROOT });
  const extra = lemo.files.filter(file => extraFiles.includes(file.path));
  copyLockedFiles(path.join(ROOT, 'cases/vendor', lemo.name), rt, extra);
  const files = [...lemo.files.filter(file => ['package.json', 'package-lock.json'].includes(file.path)), ...extra];
  fs.renameSync(rt, path.join(vendor, lemo.name));
  fs.writeFileSync(path.join(vendor, 'lock.json'), JSON.stringify({ repositories: [{ ...lemo, files }, sy] }));

  const base = await resolvePython();
  assert.ok(base.ok, base.error);
  const venv = path.join(work, 'python');
  const create = spawnSync(base.cmd, [...base.args, '-m', 'venv', '--without-pip', venv], { encoding: 'utf8' });
  assert.equal(create.status, 0, create.stderr);
  const python = path.join(venv, IS_WIN ? 'Scripts/python.exe' : 'bin/python');
  const site = spawnSync(python, ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' });
  assert.equal(site.status, 0, site.stderr);
  for (const name of ['numpy', 'scipy', 'soundfile']) fs.writeFileSync(path.join(site.stdout.trim(), `${name}.py`), '');
  const parent = path.join(work, 'outputs');
  fs.mkdirSync(parent);
  const out = path.join(parent, 'runtime');
  const run = (args, extraEnv = {}) => runNode(cli, [...args, '--out', out, '--json'], { ...env, BEIMING_VENDOR_ROOT: '', ...extraEnv });
  const setup = (args = [], extraEnv) => run(['setup', '--python', python, ...args], extraEnv);
  const status = () => run(['status', '--verify']);
  return { repo, out, parent, work, home, rec, run, setup, status };
}

function expectExit(result, code, pattern) {
  assert.equal(result.status, code, result.stdout + result.stderr);
  const envelope = parseEnv(result);
  assert.equal(envelope.exitCode, code);
  if (pattern) assert.match(envelope.error.message, pattern);
  return envelope;
}

test('旧 root 运行时直接复用；force 重建保留用户 HDRI 并恢复锁内 SOURCES.md', async t => {
  const sources = 'core/assets/polyhaven/SOURCES.md';
  const { repo, out, setup } = await isolatedCli(t, [sources]);
  const versions = expectExit(setup(['--dry-run']), 0).data.node;
  for (const [name, version] of Object.entries(versions)) {
    const pkg = path.join(repo, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version }));
  }
  assert.equal(expectExit(setup(), 0).data.nodeRuntime.mode, 'root');
  const recordFile = path.join(out, 'runtime.json');
  const record = JSON.parse(fs.readFileSync(recordFile));
  delete record.node.mode;
  const legacy = JSON.stringify(record);
  fs.writeFileSync(recordFile, legacy);
  const lockedFile = path.join(out, sources);
  const lockedBytes = fs.readFileSync(path.join(ROOT, 'cases/vendor/lemo-opuscar', sources));
  const asset = path.join(path.dirname(lockedFile), 'sunrise.hdr');
  const hdr = Buffer.from([0x23, 0x3f, 0x00, 0xfe]);
  fs.writeFileSync(asset, hdr);

  expectExit(setup(), 0);
  assert.equal(fs.readFileSync(recordFile, 'utf8'), legacy);
  assert.deepEqual(fs.readFileSync(asset), hdr);

  fs.writeFileSync(lockedFile, '旧运行时的本地修改');
  expectExit(setup(['--force']), 0);
  assert.deepEqual(fs.readFileSync(asset), hdr);
  assert.deepEqual(fs.readFileSync(lockedFile), lockedBytes);
});

test('force 重建拒收新增素材子目录中的符号链接，保留原运行时并清理暂存目录', async t => {
  const sources = 'core/assets/polyhaven/SOURCES.md';
  const { out, parent, work, setup, status } = await isolatedCli(t, [sources]);
  expectExit(setup(), 0);
  const recordFile = path.join(out, 'runtime.json');
  const record = fs.readFileSync(recordFile);
  const assets = path.dirname(path.join(out, sources));
  const hdrFile = path.join(assets, 'user.hdr');
  const hdr = Buffer.from([0x23, 0x3f, 0x00, 0xfe]);
  fs.writeFileSync(hdrFile, hdr);
  const nested = path.join(assets, 'nested');
  fs.mkdirSync(nested);
  const outside = path.join(work, 'outside.hdr');
  fs.writeFileSync(outside, 'fixture');
  const link = path.join(nested, 'escape.hdr');
  fs.symlinkSync(outside, link, 'file');

  expectExit(setup(['--force']), 4, /保留素材.*符号链接.*escape\.hdr/);
  assert.deepEqual(fs.readdirSync(parent), ['runtime']);
  assert.deepEqual(fs.readFileSync(recordFile), record);
  assert.deepEqual(fs.readFileSync(hdrFile), hdr);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  expectExit(status(), 0);
});

test('真实 setup 事务：首次失败保留空目录或缺失状态，force 安装或发布失败保留旧运行时和素材，可直接重跑', async t => {
  const { out, parent, work, home, rec, setup, status } = await isolatedCli(t);
  const failNpm = { FAKE_NPM_FAIL: '1' };
  expectExit(setup([], failNpm), 3, /npm ci/);
  assert.deepEqual(fs.readdirSync(parent), []);
  fs.mkdirSync(out);
  expectExit(setup([], failNpm), 3, /npm ci/);
  assert.deepEqual(fs.readdirSync(parent), ['runtime']);
  assert.deepEqual(fs.readdirSync(out), []);
  assert.equal(expectExit(setup(), 0).data.nodeRuntime.mode, 'isolated');
  expectExit(status(), 0);

  const record = fs.readFileSync(path.join(out, 'runtime.json'));
  const asset = path.join(out, 'core/tts/voices-v1.0.bin');
  fs.mkdirSync(path.dirname(asset), { recursive: true });
  fs.writeFileSync(asset, 'fixture asset');
  for (const name of ['npm-shrinkwrap.json', '.npmrc']) fs.writeFileSync(path.join(out, name), 'unused fixture');
  expectExit(setup(['--force'], failNpm), 3, /npm ci/);
  assert.deepEqual(fs.readdirSync(parent), ['runtime']);
  assert.deepEqual(fs.readFileSync(path.join(out, 'runtime.json')), record);
  assert.equal(fs.readFileSync(asset, 'utf8'), 'fixture asset');
  expectExit(status(), 0);
  const denyPublish = path.join(work, 'deny-publish.cjs');
  fs.writeFileSync(denyPublish, `const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (source, dest) => {
  if (dest === ${JSON.stringify(out)} && !source.endsWith('.previous')) throw new Error('fixture publish failure');
  return rename(source, dest);
};`);
  expectExit(setup(['--force'], { NODE_OPTIONS: `--require "${denyPublish.split(path.sep).join('/')}"` }), 1, /fixture publish failure/);
  assert.deepEqual(fs.readdirSync(parent), ['runtime']);
  assert.deepEqual(fs.readFileSync(path.join(out, 'runtime.json')), record);
  assert.equal(fs.readFileSync(asset, 'utf8'), 'fixture asset');
  expectExit(status(), 0);
  expectExit(setup(['--force']), 0);
  expectExit(status(), 0);
  assert.equal(fs.readFileSync(asset, 'utf8'), 'fixture asset');
  assert.deepEqual(JSON.parse(fs.readFileSync(rec)).cwdFiles, ['package-lock.json', 'package.json']);
  assert.deepEqual(fs.readdirSync(parent), ['runtime']);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('真实 isolated CLI：源码删改、额外文件、旧清单均退出 4，setup 干净重装；完整副本可离线复用', async t => {
  const { out, work, rec, run, setup, status } = await isolatedCli(t);
  expectExit(setup(), 0);
  const recordFile = path.join(out, 'runtime.json'), record = JSON.parse(fs.readFileSync(recordFile));
  assert.ok(record.node.integrity.files > 0);
  assert.match(record.node.integrity.sha256, /^[a-f0-9]{64}$/);
  const film = path.join(work, 'film');
  fs.mkdirSync(film);
  fs.writeFileSync(path.join(film, 'ARCHIVE-RESTORED.json'), JSON.stringify({ case: 'fixture' }));
  fs.writeFileSync(path.join(film, 'build.sh'), 'LIB=/fixture\n');
  const pkg = path.join(out, 'node_modules', 'three'), source = path.join(pkg, 'source.js');
  const extra = path.join(pkg, 'extra.js');
  const manifest = fs.readFileSync(path.join(pkg, 'package.json'));
  for (const change of [
    () => fs.unlinkSync(source), () => fs.writeFileSync(source, 'modified'), () => fs.writeFileSync(extra, ''),
    () => { delete record.node.integrity; fs.writeFileSync(recordFile, JSON.stringify(record)); },
  ]) {
    change();
    assert.deepEqual(fs.readFileSync(path.join(pkg, 'package.json')), manifest);
    expectExit(status(), 4, /完整性/);
    expectExit(run(['build', film, '--dry-run']), 4, /完整性/);
    fs.unlinkSync(rec);
    expectExit(setup(), 0);
    assert.ok(fs.existsSync(rec), 'setup 应重新执行 npm ci');
    assert.equal(fs.readFileSync(source, 'utf8'), 'original');
    assert.equal(fs.existsSync(extra), false);
    expectExit(status(), 0);
  }
  expectExit(setup([], { FAKE_NPM_FAIL: '1' }), 0);
});

test('isolated 实体 node_modules 切回 root：linkDir 安全递归替换为链接，外部符号链接目标内容绝不误删', () => {
  const work = mkTmp('bm-iso-link-');
  try {
    const rt = path.join(work, 'rt');
    fs.mkdirSync(path.join(rt, 'node_modules', 'three'), { recursive: true });
    fs.writeFileSync(path.join(rt, 'node_modules', 'three', 'package.json'), JSON.stringify({ name: 'three', version: '0.170.0' }));
    const target = path.join(work, 'root-nm');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'marker.txt'), 'root-nm-content');

    // 1) 受控 rtDir 内实体目录：递归删除并重建为指向 root 的链接
    linkDir(target, path.join(rt, 'node_modules'), { rtDir: rt });
    assert.ok(fs.lstatSync(path.join(rt, 'node_modules')).isSymbolicLink(), '应换成链接');
    assert.equal(fs.readFileSync(path.join(rt, 'node_modules', 'marker.txt'), 'utf8'), 'root-nm-content', '链接应指到 root-nm');
    assert.ok(fs.existsSync(path.join(target, 'marker.txt')), 'root-nm 目标内容不得被删');

    // 2) 指向外部目录的符号链接：只删链接本身，绝不跟随删除外部内容
    const external = path.join(work, 'external');
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, 'keep.txt'), 'DO-NOT-DELETE');
    const at = path.join(rt, 'node_modules2');
    fs.symlinkSync(external, at, IS_WIN ? 'junction' : 'dir');
    linkDir(target, at, { rtDir: rt });
    assert.equal(fs.realpathSync(at), fs.realpathSync(target), '链接应重新指向 root-nm');
    assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'DO-NOT-DELETE', '外部目标内容不得被删');

    // 3) 普通文件占位：拒绝覆盖（exit 1）
    const plain = path.join(rt, 'node_modules3');
    fs.writeFileSync(plain, 'x');
    assert.throws(() => linkDir(target, plain, { rtDir: rt }), e => e instanceof Fail && e.exitCode === 1);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
