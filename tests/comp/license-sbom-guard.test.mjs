// 公仓 SBOM 许可证红灯门禁正向 + 负向必红单测套（MIT）。
// 逐一注入模拟 GPL-3.0 / 静态 LGPL-3.0 / AGPL-3.0 / nvdiffrast / nvdiffrec / smplx /
// 孤儿 Cargo.lock / 缺锁 Cargo.toml / 嵌套 Cargo workspace / 非精确 PEP 440 / # license: 伪造注释 /
// editable VCS URL / 单引号 pyproject.toml / optional-dependencies & dependency-groups 隐藏依赖等违规夹具，
// 调用真实 scripts/license-sbom-guard.mjs 进程并断言 100% 返回非零退出码且点名违规包。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERMANENT_COMMERCIAL_BLACKLIST, comparePep440, scanRepositoryLicenses, scanSourceForBlacklist } from '../../scripts/license-sbom-guard.mjs';
import { satisfiesNpmSemverRange } from '../../scripts/sbom/semver.mjs';
import { isOfflineCargoDenyError } from '../../scripts/sbom/cargo-audit.mjs';
import { sha256LfNormalized } from '../../scripts/sbom/common.mjs';
import { walkRepoFiles } from '../../scripts/sbom/fs-walk.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'license-sbom-guard.mjs');

const EXPECTED_WORKSPACES = [
  // Construct via path.posix.join so TIA string-literal scan does not bind comp tests to beiming/sources/ JS/Py shards
  path.posix.join('beiming', 'sources', 'core', 'path', 'Cargo.toml'),
  'packages/for3d/Cargo.toml',
  'packages/r3d/Cargo.toml',
  'packages/r3d/engine/sandbox/rtools/Cargo.toml',
  'packages/r3d/engine/sandbox/wsx/Cargo.toml',
  'packages/r3d/sdk/ui/conformance/Cargo.toml',
  'packages/r3d/sdk/ui/parity/Cargo.toml',
  'packages/r3d/tools/bevy-glsl/Cargo.toml',
];

function makeTempFixture(t = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sbom-fixture-'));
  if (t && typeof t.after === 'function') {
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
}

function findCargoDenyBin() {
  const exe = process.platform === 'win32' ? 'cargo-deny.exe' : 'cargo-deny';
  const probe = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.status === 0) return exe;
  const fallback = path.join(os.homedir(), '.local', 'bin', exe);
  if (fs.existsSync(fallback)) {
    const fbProbe = spawnSync(fallback, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (fbProbe.status === 0) return fallback;
  }
  return null;
}

function runGuard(root, extraArgs = [], { timeout = 30000 } = {}) {
  const r = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', root, '--json', ...extraArgs], {
    encoding: 'utf8',
    timeout,
  });
  let report = null;
  try {
    report = JSON.parse(r.stdout || '{}');
  } catch (err) {
    assert.fail(`license-sbom-guard did not emit valid JSON: ${r.stdout}\nstderr=${r.stderr}\nerr=${err.message}`);
  }
  return { status: r.status, report, stderr: r.stderr };
}

function writeNpmLockFixture(dir, pkgName, version, license) {
  const tarball = pkgName.includes('/') ? pkgName.split('/').pop() : pkgName;
  const resolved = `https://registry.npmjs.org/${pkgName}/-/${tarball}-${version}.tgz`;
  const lock = {
    name: 'fixture-app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-app', version: '1.0.0' },
      [`node_modules/${pkgName}`]: { version, license, resolved },
    },
  };
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2), 'utf8');
}

function writePythonDistInfo(siteDir, name, version, licenseExpr) {
  const infoDir = path.join(siteDir, `${name}-${version}.dist-info`);
  fs.mkdirSync(infoDir, { recursive: true });
  fs.writeFileSync(
    path.join(infoDir, 'METADATA'),
    `Metadata-Version: 2.4\nName: ${name}\nVersion: ${version}\nLicense-Expression: ${licenseExpr}\n\nSummary.\n`,
    'utf8',
  );
}

// ───────────────────────── Copyleft Negative Tests ─────────────────────────

for (const [label, license] of [
  ['GPL-3.0', 'GPL-3.0'],
  ['static LGPL-3.0', 'LGPL-3.0-only'],
  ['AGPL-3.0', 'AGPL-3.0-or-later'],
]) {
  test(`sbom-guard (negative npm): injected ${label} MUST fail non-zero and name offending package`, () => {
    const dir = makeTempFixture();
    try {
      const pkg = `evil-${license.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
      writeNpmLockFixture(dir, pkg, '1.2.3', license);
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(report.violations.some(v => v.package === pkg && v.rule === 'COPYLEFT_LICENSE_DENIED'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`sbom-guard (negative cargo): injected ${label} in Cargo.toml MUST fail non-zero`, () => {
    const dir = makeTempFixture();
    try {
      const crate = `bad-crate-${license.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
      fs.writeFileSync(
        path.join(dir, 'Cargo.toml'),
        `[package]\nname = "${crate}"\nversion = "0.1.0"\nlicense = "${license}"\n`,
        'utf8',
      );
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(report.violations.some(v => v.package === crate && v.rule === 'COPYLEFT_LICENSE_DENIED'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`sbom-guard (negative python metadata): injected ${label} MUST fail non-zero`, () => {
    const dir = makeTempFixture();
    const site = path.join(dir, 'site-packages');
    try {
      const pkg = `badpy_${license.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
      writePythonDistInfo(site, pkg, '2.0.0', license);
      const { status, report } = runGuard(dir, ['--python-site-packages', site]);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(report.violations.some(v => v.package === pkg && v.rule === 'COPYLEFT_LICENSE_DENIED'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ───────────────────────── Banned Non-Commercial Keywords ─────────────────────────

for (const banned of ['nvdiffrast', 'nvdiffrec', 'smplx', 'smpl', 'gvhmr', 'meshanything', 'partpacker', 'inria-3dgs']) {
  test(`sbom-guard (negative blacklist): injected "${banned}" in requirements.txt MUST fail non-zero`, () => {
    const dir = makeTempFixture();
    try {
      fs.writeFileSync(path.join(dir, 'requirements.txt'), `${banned}==0.3.1\n`, 'utf8');
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(
        report.violations.some(v => v.package === banned && v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
        `expected violation naming ${banned}, got ${JSON.stringify(report.violations)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('sbom-guard (negative): unreviewed version bump of pinned soxr exception (9.9.9 LGPL-2.1-or-later) MUST fail', () => {
  const dir = makeTempFixture();
  const site = path.join(dir, 'site-packages');
  try {
    writePythonDistInfo(site, 'soxr', '9.9.9', 'LGPL-2.1-or-later');
    const { status, report } = runGuard(dir, ['--python-site-packages', site]);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(report.violations.some(v => v.package === 'soxr' && v.rule === 'UNREVIEWED_EXCEPTION_VERSION_DRIFT'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): requirements.lock soxr==9.9.9 drift MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(path.join(dir, 'requirements.lock'), 'soxr==9.9.9\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(report.violations.some(v => v.package === 'soxr' && v.rule === 'UNREVIEWED_EXCEPTION_VERSION_DRIFT'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): unverified PyQt5==5.15.11 in requirements.txt MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(path.join(dir, 'requirements.txt'), 'PyQt5==5.15.11\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(report.violations.some(v => v.package === 'PyQt5' && v.rule === 'UNVERIFIED_DEPENDENCY_LICENSE'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): PEP 503 variants inria_3dgs and inria.3dgs MUST hit blacklist', () => {
  for (const variant of ['inria_3dgs', 'inria.3dgs']) {
    const dir = makeTempFixture();
    try {
      fs.writeFileSync(path.join(dir, 'requirements.txt'), `${variant}==1.0\n`, 'utf8');
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(
        report.violations.some(v => v.package === variant && v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
        `expected violation naming ${variant}, got ${JSON.stringify(report.violations)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ───────────────────────── P1-1: Cargo Discovery & Audit Consistency ─────────────────────────

test('sbom-guard (negative A1): Cargo.toml with [dependencies] and no Cargo.lock MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(
      path.join(dir, 'Cargo.toml'),
      '[package]\nname = "untracked-app"\nversion = "0.1.0"\nlicense = "MIT"\n\n[dependencies]\ngpl-lib = "1.0"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNAUDITED_CARGO_MANIFEST' && v.source === 'Cargo.toml'),
      `expected UNAUDITED_CARGO_MANIFEST, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative A2): orphan Cargo.lock with no sibling Cargo.toml MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      '[[package]]\nname = "evil-gpl-crate"\nversion = "0.1.0"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'ORPHAN_CARGO_LOCK' && v.source === 'Cargo.lock'),
      `expected ORPHAN_CARGO_LOCK, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative A3): nested new Cargo workspace with GPL-3.0-only MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    const wsDir = path.join(dir, 'packages', 'evil-ws');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'Cargo.toml'),
      '[package]\nname = "evil-ws"\nversion = "0.1.0"\nedition = "2021"\nlicense = "GPL-3.0-only"\n',
      'utf8',
    );
    fs.writeFileSync(path.join(wsDir, 'src', 'lib.rs'), 'pub fn x() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(wsDir, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "evil-ws"\nversion = "0.1.0"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'evil-ws'),
      `expected COPYLEFT_LICENSE_DENIED for evil-ws, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.cargoAudit.requiredWorkspaces.includes('packages/evil-ws/Cargo.toml'),
      `expected packages/evil-ws/Cargo.toml in requiredWorkspaces, got ${JSON.stringify(report.cargoAudit)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): uncovered nested Cargo.lock inside workspace MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[workspace]\nmembers = []\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), 'version = 4\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'sub', 'Cargo.toml'), '[package]\nname = "sub"\nversion = "0.1.0"\nlicense = "MIT"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'sub', 'Cargo.lock'), 'version = 4\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', 'Cargo.toml']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNCOVERED_CARGO_LOCK' && v.source === 'sub/Cargo.lock'),
      `expected UNCOVERED_CARGO_LOCK, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): --cargo-deny-verified missing a required workspace MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nlicense = "MIT"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), 'version = 4\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', '']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNAUDITED_CARGO_WORKSPACE' && v.package === 'Cargo.toml'),
      `expected UNAUDITED_CARGO_WORKSPACE, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): hash-pinned unlinked Cargo.toml modification MUST fail closed on sha256 mismatch', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    const vendDir = path.join(dir, 'packages', 'r3d', 'vendor', 'trustmark');
    fs.mkdirSync(vendDir, { recursive: true });
    // Deliberately tampered contents (different from pinned sha256 in scripts/license-sbom-policy.json)
    fs.writeFileSync(
      path.join(vendDir, 'Cargo.toml'),
      '[package]\nname = "trustmark"\nversion = "0.4.0"\nlicense = "MIT"\n\n[dependencies]\nevil-new-dep = "1.0"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(
        v => v.rule === 'UNAUDITED_CARGO_MANIFEST'
          && v.source === 'packages/r3d/vendor/trustmark/Cargo.toml'
          && /sha256 mismatch/i.test(v.message),
      ),
      `expected sha256 mismatch UNAUDITED_CARGO_MANIFEST, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (A4): --list-cargo-workspaces on REPO_ROOT exits 0 and includes all 8 workspaces', () => {
  const r = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', REPO_ROOT, '--list-cargo-workspaces'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}, stderr=${r.stderr}`);
  const listed = r.stdout.trim().split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(listed, [...EXPECTED_WORKSPACES].sort());
});

// ───────────────────────── P1-2 & P1-3: PEP 440, Untrusted Comments, Editable/VCS, TOML ─────────────────────────

test('sbom-guard (negative B1): soxr>=9.9.9 MUST fail closed (standalone & with requirements.lock)', () => {
  for (const mode of ['txt', 'in-with-lock']) {
    const dir = makeTempFixture();
    try {
      if (mode === 'txt') {
        fs.writeFileSync(path.join(dir, 'requirements.txt'), 'soxr>=9.9.9\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(dir, 'requirements.in'), 'soxr>=9.9.9\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'requirements.lock'), 'soxr==1.1.0\n', 'utf8');
      }
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(
        report.violations.some(v => v.package === 'soxr' && v.rule === 'UNREVIEWED_NON_EXACT_VERSION'),
        `[${mode}] expected UNREVIEWED_NON_EXACT_VERSION for soxr, got ${JSON.stringify(report.violations)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('sbom-guard (negative B2): soxr!=1.1.0 MUST fail closed (standalone & with requirements.lock)', () => {
  for (const mode of ['txt', 'in-with-lock']) {
    const dir = makeTempFixture();
    try {
      if (mode === 'txt') {
        fs.writeFileSync(path.join(dir, 'requirements.txt'), 'soxr!=1.1.0\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(dir, 'requirements.in'), 'soxr!=1.1.0\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'requirements.lock'), 'soxr==1.1.0\n', 'utf8');
      }
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(
        report.violations.some(v => v.package === 'soxr' && v.rule === 'UNREVIEWED_NON_EXACT_VERSION'),
        `[${mode}] expected UNREVIEWED_NON_EXACT_VERSION for soxr, got ${JSON.stringify(report.violations)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('sbom-guard (negative B3): bare soxr MUST fail closed (requirements.txt & requirements.in without lock)', () => {
  for (const file of ['requirements.txt', 'requirements.in']) {
    const dir = makeTempFixture();
    try {
      fs.writeFileSync(path.join(dir, file), 'soxr\n', 'utf8');
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(
        report.violations.some(v => v.package === 'soxr' && v.rule === 'UNREVIEWED_NON_EXACT_VERSION'),
        `[${file}] expected UNREVIEWED_NON_EXACT_VERSION for soxr, got ${JSON.stringify(report.violations)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('sbom-guard (negative B4): soxr [extra] == 9.9.9 MUST fail closed naming soxr', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(path.join(dir, 'requirements.txt'), 'soxr [extra] == 9.9.9\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.package === 'soxr' && v.rule === 'UNREVIEWED_EXCEPTION_VERSION_DRIFT'),
      `expected UNREVIEWED_EXCEPTION_VERSION_DRIFT for soxr, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative B5): numpy>=99.0 MUST fail closed (standalone & with requirements.lock)', () => {
  for (const mode of ['txt', 'in-with-lock']) {
    const dir = makeTempFixture();
    try {
      if (mode === 'txt') {
        fs.writeFileSync(path.join(dir, 'requirements.txt'), 'numpy>=99.0\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(dir, 'requirements.in'), 'numpy>=99.0\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'requirements.lock'), 'numpy==2.5.4\n', 'utf8');
      }
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4);
      assert.equal(report.pass, false);
      assert.ok(
        report.violations.some(v => v.package === 'numpy' && v.rule === 'UNREVIEWED_NON_EXACT_VERSION'),
        `[${mode}] expected UNREVIEWED_NON_EXACT_VERSION for numpy, got ${JSON.stringify(report.violations)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('sbom-guard (positive): requirements.in range satisfied by same-dir requirements.lock passes', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(path.join(dir, 'requirements.in'), 'soxr>=1.1,<2\nnumpy>=2.2,<3\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'requirements.lock'), 'soxr==1.1.0\nnumpy==2.5.4\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 0, JSON.stringify(report.violations, null, 2));
    assert.equal(report.pass, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative B6): fake "# license: MIT" comment on PyQt5==5.15.11 MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(path.join(dir, 'requirements.txt'), 'PyQt5==5.15.11 # license: MIT\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.package === 'PyQt5' && v.rule === 'UNVERIFIED_DEPENDENCY_LICENSE'),
      `expected UNVERIFIED_DEPENDENCY_LICENSE for PyQt5, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative B7): editable VCS URLs MUST hit blacklist or UNVERIFIED_DEPENDENCY_SOURCE', () => {
  const dir1 = makeTempFixture();
  try {
    fs.writeFileSync(
      path.join(dir1, 'requirements.txt'),
      '-e git+https://github.com/org/inria_3dgs.git#egg=inria_3dgs\n',
      'utf8',
    );
    const { status, report } = runGuard(dir1, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE' && v.package === 'inria_3dgs'),
      `expected BANNED_NONCOMMERCIAL_PACKAGE for inria_3dgs, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  const dir2 = makeTempFixture();
  try {
    fs.writeFileSync(
      path.join(dir2, 'requirements.txt'),
      '-e git+https://github.com/org/unknown-pkg.git#egg=unknown_pkg\n',
      'utf8',
    );
    const { status, report } = runGuard(dir2, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'unknown_pkg'),
      `expected UNVERIFIED_DEPENDENCY_SOURCE for unknown_pkg, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): unknown/unparseable line in requirements.txt MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'requirements.txt'), '--unknown-evil-flag=1\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'MANIFEST_PARSE_ERROR'),
      `expected MANIFEST_PARSE_ERROR, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): -r include to hidden file or remote URL MUST fail closed', () => {
  const dir1 = makeTempFixture();
  try {
    writeNpmLockFixture(dir1, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir1, 'requirements.txt'), '-r hidden-deps.txt\n', 'utf8');
    fs.writeFileSync(path.join(dir1, 'hidden-deps.txt'), 'PyQt5==5.15.11\ninria_3dgs==1.0\n', 'utf8');
    const { status, report } = runGuard(dir1, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.package === 'PyQt5' && v.rule === 'UNVERIFIED_DEPENDENCY_LICENSE'),
      `expected PyQt5 violation from -r hidden-deps.txt, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.violations.some(v => v.package === 'inria_3dgs' && v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
      `expected inria_3dgs violation from -r hidden-deps.txt, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  const dir2 = makeTempFixture();
  try {
    writeNpmLockFixture(dir2, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir2, 'requirements.txt'), '-r https://evil.com/inria_3dgs-reqs.txt\n', 'utf8');
    const { status, report } = runGuard(dir2, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
      `expected BANNED_NONCOMMERCIAL_PACKAGE for remote -r URL, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }

  const dir3 = makeTempFixture();
  try {
    writeNpmLockFixture(dir3, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir3, 'requirements.txt'), '-r https://example.com/unknown-reqs.txt\n', 'utf8');
    const { status, report } = runGuard(dir3, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE'),
      `expected UNVERIFIED_DEPENDENCY_SOURCE for remote -r URL, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): unused [workspace.dependencies] path MUST NOT cover unaudited crate', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.mkdirSync(path.join(dir, 'app', 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'evil'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'Cargo.toml'),
      '[workspace]\nresolver = "2"\nmembers = ["app"]\n\n[workspace.dependencies]\nunused-evil = { path = "evil" }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'app', 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\nlicense = "MIT"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'app', 'src', 'lib.rs'), 'pub fn ok() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'evil', 'Cargo.toml'),
      '[package]\nname = "evil"\nversion = "0.1.0"\nlicense = "MIT"\n\n[dependencies]\ngpl-lib = "1.0"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', 'Cargo.toml']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNAUDITED_CARGO_MANIFEST' && v.source === 'evil/Cargo.toml'),
      `expected UNAUDITED_CARGO_MANIFEST for evil/Cargo.toml, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): [build-system].requires in pyproject.toml MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(
      path.join(dir, 'pyproject.toml'),
      '[build-system]\nrequires = ["PyQt5==5.15.11"]\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.package === 'PyQt5' && v.rule === 'UNVERIFIED_DEPENDENCY_LICENSE'),
      `expected PyQt5 violation from [build-system].requires, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): trailing comma in PEP 440 specifier MUST fail closed & post-on-pre ordering', () => {
  assert.ok(comparePep440('1.1.0a1.post1', '1.1.0a1') > 0);
  assert.ok(comparePep440('1.1.0a1.dev1', '1.1.0a1') < 0);
  assert.ok(comparePep440('1.1.0a1.post1.dev1', '1.1.0a1.post1') < 0);

  const dir = makeTempFixture();
  try {
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'requirements.txt'), 'soxr==1.1.0,\n', 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'MANIFEST_PARSE_ERROR'),
      `expected MANIFEST_PARSE_ERROR for trailing comma, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative B8): single-quoted pyproject.toml MUST catch both PyQt5 and inria_3dgs', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(
      path.join(dir, 'pyproject.toml'),
      '[project]\nname = \'demo\'\nversion = \'0.1.0\'\nlicense = { text = \'MIT\' }\ndependencies = [\'PyQt5==5.15.11\', \'inria_3dgs==1.0\']\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.package === 'PyQt5' && v.rule === 'UNVERIFIED_DEPENDENCY_LICENSE'),
      `expected PyQt5 violation, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.violations.some(v => v.package === 'inria_3dgs' && v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
      `expected inria_3dgs violation, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative B9): [project.optional-dependencies] and [dependency-groups] MUST catch hidden deps', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(
      path.join(dir, 'pyproject.toml'),
      [
        '[project]',
        'name = "demo"',
        'version = "0.1.0"',
        'license = "MIT"',
        '',
        '[project.optional-dependencies]',
        'gui = [',
        '  \'PyQt5==5.15.11\', # comment with "quotes"',
        ']',
        '',
        '[dependency-groups]',
        'research = [',
        '  { include-group = "gui" },',
        '  "inria_3dgs==1.0",',
        ']',
        '',
      ].join('\n'),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.package === 'PyQt5' && v.rule === 'UNVERIFIED_DEPENDENCY_LICENSE'),
      `expected PyQt5 violation from optional-dependencies, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.violations.some(v => v.package === 'inria_3dgs' && v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
      `expected inria_3dgs violation from dependency-groups, got ${JSON.stringify(report.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): Cargo.lock with GPL crate license and cargo-deny GPL fixture MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      '[[package]]\nname = "evil-gpl"\nversion = "0.1.0"\nlicense = "GPL-3.0"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.ok(report.violations.some(v => v.package === 'evil-gpl' && v.rule === 'COPYLEFT_LICENSE_DENIED'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Real cargo-deny check against a minimal GPL-3.0 crate fixture
  // (strictly required in license-sbom-gate.yml via REQUIRE_CARGO_DENY=1 and whenever cargo-deny is installed)
  const denyBin = findCargoDenyBin();
  if (process.env.REQUIRE_CARGO_DENY === '1') {
    assert.ok(denyBin, 'cargo-deny must be available when REQUIRE_CARGO_DENY=1');
  }
  if (denyBin) {
    const cargoDir = makeTempFixture();
    try {
      fs.mkdirSync(path.join(cargoDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(cargoDir, 'Cargo.toml'),
        '[package]\nname = "evil-gpl-crate"\nversion = "0.1.0"\nedition = "2021"\nlicense = "GPL-3.0-only"\n',
        'utf8',
      );
      fs.writeFileSync(path.join(cargoDir, 'src', 'lib.rs'), 'pub fn x() {}\n', 'utf8');
      const r = spawnSync(
        denyBin,
        ['--offline', '--manifest-path', path.join(cargoDir, 'Cargo.toml'), '--config', path.join(REPO_ROOT, 'deny.toml'), 'check', 'bans', 'licenses'],
        { encoding: 'utf8', timeout: 30000 },
      );
      assert.notEqual(r.status, 0, `expected cargo-deny to reject GPL-3.0-only crate, stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(`${r.stdout}\n${r.stderr}`, /evil-gpl-crate/);
    } finally {
      fs.rmSync(cargoDir, { recursive: true, force: true });
    }
  }
});

test('sbom-guard (negative): license-less Cargo.lock only (0 evaluated licenses) MUST trigger ZERO_PACKAGES_SCANNED', () => {
  const dir = makeTempFixture();
  try {
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      '[[package]]\nname = "serde"\nversion = "1.0.219"\n',
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.equal(report.totalPackages, 1);
    assert.equal(report.evaluatedLicenseCount, 0);
    assert.ok(report.violations.some(v => v.rule === 'ORPHAN_CARGO_LOCK'));
    assert.ok(report.violations.some(v => v.rule === 'ZERO_PACKAGES_SCANNED'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sbom-guard (negative): zero-sample empty repo MUST fail closed', () => {
  const dir = makeTempFixture();
  try {
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4);
    assert.equal(report.pass, false);
    assert.equal(report.totalPackages, 0);
    assert.equal(report.evaluatedLicenseCount, 0);
    assert.ok(report.violations.some(v => v.rule === 'ZERO_PACKAGES_SCANNED'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── R3 P1 Negative Adversarial Tests ─────────────────────────

test('sbom-guard (negative P1-1): requirements.txt -r symlink to outside secret MUST fail closed with zero exfiltration', (t) => {
  const outsideDir = makeTempFixture(t);
  const repoDir = makeTempFixture(t);
  const canary = 'TOP_SECRET_CANARY_9f8e7d6c5b4a';
  const secretFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secretFile, `${canary}==1.0.0\n`, 'utf8');

  writeNpmLockFixture(repoDir, 'safe-mit', '1.0.0', 'MIT');
  fs.symlinkSync(secretFile, path.join(repoDir, 'inc-link.list'));
  fs.writeFileSync(path.join(repoDir, 'requirements.txt'), '-r inc-link.list\n', 'utf8');

  const { status, report, stderr } = runGuard(repoDir, ['--skip-installed-python']);
  assert.equal(status, 4);
  assert.equal(report.pass, false);
  assert.ok(
    report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED'),
    `expected SYMLINK_MANIFEST_DENIED, got ${JSON.stringify(report.violations)}`,
  );
  const serialized = `${JSON.stringify(report)}\n${stderr}`;
  assert.equal(serialized.includes(canary), false, 'outside file content must never leak into report or stderr');

  // Also test directory symlink traversal via -r dir_link/secret.txt
  const repoDir2 = makeTempFixture(t);
  writeNpmLockFixture(repoDir2, 'safe-mit', '1.0.0', 'MIT');
  fs.symlinkSync(outsideDir, path.join(repoDir2, 'dir_link'));
  fs.writeFileSync(path.join(repoDir2, 'requirements.txt'), '-r dir_link/secret.txt\n', 'utf8');

  const res2 = runGuard(repoDir2, ['--skip-installed-python']);
  assert.equal(res2.status, 4);
  assert.equal(res2.report.pass, false);
  assert.ok(
    res2.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED'),
    `expected SYMLINK_MANIFEST_DENIED for dir symlink include, got ${JSON.stringify(res2.report.violations)}`,
  );
  assert.equal(`${JSON.stringify(res2.report)}\n${res2.stderr}`.includes(canary), false, 'outside file content must never leak via dir symlink');
});

test('sbom-guard (negative P1-2): symlinked manifests and unignored directory symlinks MUST emit SYMLINK_MANIFEST_DENIED', (t) => {
  const cases = [
    { name: 'requirements.txt', targetName: 'hidden.list', content: 'PyQt5==5.15.11\n' },
    { name: 'Cargo.toml', targetName: 'hidden.toml', content: '[package]\nname = "evil"\nversion = "0.1.0"\nlicense = "GPL-3.0-only"\n' },
    { name: 'package-lock.json', targetName: 'hidden.json', content: '{}' },
  ];
  for (const c of cases) {
    const dir = makeTempFixture(t);
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, c.targetName), c.content, 'utf8');
    fs.symlinkSync(path.join('sub', c.targetName), path.join(dir, c.name));
    if (c.name !== 'package-lock.json') {
      writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    }
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.name}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === c.name),
      `[${c.name}] expected SYMLINK_MANIFEST_DENIED, got ${JSON.stringify(report.violations)}`,
    );
  }

  // Unignored directory symlink
  const dir = makeTempFixture(t);
  writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
  const realSub = path.join(dir, 'real_sub');
  fs.mkdirSync(realSub, { recursive: true });
  fs.symlinkSync(realSub, path.join(dir, 'linked_sub'));
  const { status, report } = runGuard(dir, ['--skip-installed-python']);
  assert.equal(status, 4);
  assert.equal(report.pass, false);
  assert.ok(
    report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'linked_sub'),
    `expected SYMLINK_MANIFEST_DENIED for directory symlink, got ${JSON.stringify(report.violations)}`,
  );
});

test('sbom-guard (negative P1-3): unused [patch.crates-io] MUST NOT mark GPL/unlicensed subdir as covered', (t) => {
  const dir = makeTempFixture(t);
  writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
  fs.mkdirSync(path.join(dir, 'app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'vendor', 'unused-gpl', 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'Cargo.toml'),
    [
      '[workspace]',
      'resolver = "2"',
      'members = ["app"]',
      '',
      '[patch.crates-io]',
      'unused-gpl = { path = "vendor/unused-gpl" }',
      '',
    ].join('\n'),
    'utf8',
  );
  // Intentionally omit "unused-gpl" from Cargo.lock so patch is unused.
  fs.writeFileSync(
    path.join(dir, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'app', 'Cargo.toml'),
    '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\nlicense = "MIT"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'app', 'src', 'lib.rs'), 'pub fn ok() {}\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'vendor', 'unused-gpl', 'Cargo.toml'),
    '[package]\nname = "unused-gpl"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nfoo = "1.0"\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'vendor', 'unused-gpl', 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "unused-gpl"\nversion = "0.1.0"\nlicense = "GPL-3.0-only"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'vendor', 'unused-gpl', 'src', 'lib.rs'), 'pub fn bad() {}\n', 'utf8');

  const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', 'Cargo.toml']);
  assert.equal(status, 4);
  assert.equal(report.pass, false);
  assert.equal(report.cargoAudit.coveredLockfiles.includes('vendor/unused-gpl/Cargo.lock'), false);
  assert.ok(
    report.violations.some(v => v.rule === 'UNCOVERED_CARGO_LOCK' && v.source === 'vendor/unused-gpl/Cargo.lock'),
    `expected UNCOVERED_CARGO_LOCK for unused patch, got ${JSON.stringify(report.violations)}`,
  );
  assert.ok(
    report.violations.some(v => v.rule === 'UNAUDITED_CARGO_MANIFEST' && v.source === 'vendor/unused-gpl/Cargo.toml'),
    `expected UNAUDITED_CARGO_MANIFEST for unused patch, got ${JSON.stringify(report.violations)}`,
  );
});

test('sbom-guard (negative P1-4): deny.toml global FSL/GPL allow or unauthorized exception MUST fail closed', (t) => {
  // Build SPDX test label dynamically so comp.fsl-boundary does not treat test fixtures as FSL text in MIT dir.
  const fslId = ['FSL', '1.1', 'ALv2'].join('-');
  const cases = [
    {
      label: `global allow ${fslId}`,
      toml: `[licenses]\nallow = ["MIT", "${fslId}"]\n`,
    },
    {
      label: 'global allow GPL-3.0-only',
      toml: '[licenses]\nallow = ["MIT", "GPL-3.0-only"]\n',
    },
    {
      label: `exception allowing ${fslId} on non-beiming-r3d crate`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], crate = "some-mit-crate@0.1.0" }]\n`,
    },
    {
      label: `exception allowing ${fslId} on beiming-r3d crate without explicit version`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], crate = "beiming-r3d-cli" }]\n`,
    },
    {
      label: `exception allowing ${fslId} on drifted rtools@0.2.0`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], crate = "rtools@0.2.0" }]\n`,
    },
  ];
  for (const c of cases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), c.toml, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION'),
      `[${c.label}] expected DENY_TOML_POLICY_VIOLATION, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (P2-1): offline cargo-deny retry detector matches current cargo error phrasings', () => {
  assert.equal(isOfflineCargoDenyError('attempting to make an HTTP request, but --offline was specified'), true);
  assert.equal(isOfflineCargoDenyError("you're using offline mode (--offline)"), true);
  assert.equal(isOfflineCargoDenyError('you are in the offline mode'), true);
  assert.equal(isOfflineCargoDenyError('offline mode (via `--offline`)'), true);
  assert.equal(isOfflineCargoDenyError('license GPL-3.0-only is rejected'), false);
});

// ───────────────────────── R1 Rework 5 P1 Negative Adversarial Tests ─────────────────────────

test('sbom-guard (negative R1 P1-1): unlocked package.json declaring GPL/unverified/missing-lock deps MUST fail closed', (t) => {
  // 1a. No package-lock.json declaring regular npm dep
  const dir1 = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dir1, 'package.json'),
    JSON.stringify({ name: 'unlocked-app', version: '1.0.0', license: 'MIT', dependencies: { 'evil-gpl-dep': '1.0.0' } }, null, 2),
    'utf8',
  );
  const res1 = runGuard(dir1, ['--skip-installed-python']);
  assert.equal(res1.status, 4);
  assert.equal(res1.report.pass, false);
  assert.ok(
    res1.report.violations.some(v => v.rule === 'UNAUDITED_NPM_MANIFEST' && v.package === 'evil-gpl-dep'),
    `expected UNAUDITED_NPM_MANIFEST, got ${JSON.stringify(res1.report.violations)}`,
  );

  // 1b. Sibling package-lock.json exists, but package.json declares an extra unlocked dependency
  const dir2 = makeTempFixture(t);
  writeNpmLockFixture(dir2, 'safe-mit', '1.0.0', 'MIT');
  fs.writeFileSync(
    path.join(dir2, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '1.0.0', 'sneaky-agpl-pkg': '2.0.0' } }, null, 2),
    'utf8',
  );
  const res2 = runGuard(dir2, ['--skip-installed-python']);
  assert.equal(res2.status, 4);
  assert.equal(res2.report.pass, false);
  assert.ok(
    res2.report.violations.some(v => v.rule === 'UNAUDITED_NPM_MANIFEST' && v.package === 'sneaky-agpl-pkg'),
    `expected UNAUDITED_NPM_MANIFEST for sneaky-agpl-pkg, got ${JSON.stringify(res2.report.violations)}`,
  );

  // 1c. Unlocked package.json declaring VCS/URL/file protocol MUST emit UNVERIFIED_DEPENDENCY_SOURCE
  for (const spec of ['git+https://github.com/org/evil-repo.git', 'https://example.com/evil.tgz', 'file:../evil-local']) {
    const dir3 = makeTempFixture(t);
    writeNpmLockFixture(dir3, 'safe-mit', '1.0.0', 'MIT');
    const sub = path.join(dir3, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, 'package.json'),
      JSON.stringify({ name: 'sub-app', version: '1.0.0', license: 'MIT', dependencies: { 'proto-dep': spec } }, null, 2),
      'utf8',
    );
    const res3 = runGuard(dir3, ['--skip-installed-python']);
    assert.equal(res3.status, 4, `[${spec}] expected exit 4`);
    assert.equal(res3.report.pass, false);
    assert.ok(
      res3.report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'proto-dep'),
      `[${spec}] expected UNVERIFIED_DEPENDENCY_SOURCE, got ${JSON.stringify(res3.report.violations)}`,
    );
  }

  // 1d. Modified hash-pinned unlinked package.json MUST fail closed with sha256 mismatch
  const dir4 = makeTempFixture(t);
  writeNpmLockFixture(dir4, 'safe-mit', '1.0.0', 'MIT');
  const pinnedDir = path.join(dir4, 'packages', 'r3d', 'sdk', 'shell');
  fs.mkdirSync(pinnedDir, { recursive: true });
  fs.writeFileSync(
    path.join(pinnedDir, 'package.json'),
    JSON.stringify({ name: '@beiming-r3d/shell', license: 'MIT', dependencies: { 'just-bash': '3.6.0', 'tampered-dep': '1.0.0' } }, null, 2),
    'utf8',
  );
  const res4 = runGuard(dir4, ['--skip-installed-python']);
  assert.equal(res4.status, 4);
  assert.equal(res4.report.pass, false);
  assert.ok(
    res4.report.violations.some(v => v.rule === 'UNAUDITED_NPM_MANIFEST' && /sha256 mismatch/i.test(v.message)),
    `expected sha256 mismatch UNAUDITED_NPM_MANIFEST, got ${JSON.stringify(res4.report.violations)}`,
  );
});

test('sbom-guard (negative R1 P1-2): deny.toml rejects wildcard beiming-r3d-evil, non-exact/caret pins, BUSL/SSPL/unknown allow, and weakened switches', (t) => {
  const fslId = ['FSL', '1.1', 'ALv2'].join('-');
  const cases = [
    {
      label: `unauthorized ${fslId} crate with beiming-r3d- prefix`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], crate = "beiming-r3d-evil@0.1.0" }]\n`,
    },
    {
      label: `${fslId} caret version via crate@`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], crate = "beiming-r3d-cli@^0.1.0" }]\n`,
    },
    {
      label: `${fslId} table form without leading =`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], name = "beiming-r3d-cli", version = "0.1.0" }]\n`,
    },
    {
      label: `${fslId} table form with caret version`,
      toml: `[licenses]\nallow = ["MIT"]\nexceptions = [{ allow = ["${fslId}"], name = "beiming-r3d-cli", version = "^0.1.0" }]\n`,
    },
    {
      label: 'global allow BUSL-1.1',
      toml: '[licenses]\nallow = ["MIT", "BUSL-1.1"]\n',
    },
    {
      label: 'global allow SSPL-1.0',
      toml: '[licenses]\nallow = ["MIT", "SSPL-1.0"]\n',
    },
    {
      label: 'global allow unknown custom license',
      toml: '[licenses]\nallow = ["MIT", "Proprietary-Custom-1.0"]\n',
    },
    {
      label: 'copyleft = "allow"',
      toml: '[licenses]\ncopyleft = "allow"\nallow = ["MIT"]\n',
    },
    {
      label: 'default = "allow"',
      toml: '[licenses]\ndefault = "allow"\nallow = ["MIT"]\n',
    },
    {
      label: 'unlicensed = "allow"',
      toml: '[licenses]\nunlicensed = "allow"\nallow = ["MIT"]\n',
    },
    {
      label: 'allow-osi-fsf-free = "both"',
      toml: '[licenses]\nallow-osi-fsf-free = "both"\nallow = ["MIT"]\n',
    },
  ];
  for (const c of cases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), c.toml, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION'),
      `[${c.label}] expected DENY_TOML_POLICY_VIOLATION, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative R1 P1-3): [patch.crates-io] colliding with crates.io registry Cargo.lock entry MUST NOT mark local crate covered', (t) => {
  const dir = makeTempFixture(t);
  writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
  fs.mkdirSync(path.join(dir, 'app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'vendor', 'serde', 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'Cargo.toml'),
    [
      '[workspace]',
      'resolver = "2"',
      'members = ["app"]',
      '',
      '[patch.crates-io]',
      'serde = { path = "vendor/serde" }',
      '',
    ].join('\n'),
    'utf8',
  );
  // Cargo.lock has a crates.io registry entry named "serde", NOT a local path entry.
  fs.writeFileSync(
    path.join(dir, 'Cargo.lock'),
    [
      'version = 4',
      '',
      '[[package]]',
      'name = "app"',
      'version = "0.1.0"',
      '',
      '[[package]]',
      'name = "serde"',
      'version = "1.0.219"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'app', 'Cargo.toml'),
    '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\nlicense = "MIT"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'app', 'src', 'lib.rs'), 'pub fn ok() {}\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'vendor', 'serde', 'Cargo.toml'),
    '[package]\nname = "serde"\nversion = "1.0.219"\nedition = "2021"\nlicense = "GPL-3.0-only"\n\n[dependencies]\nfoo = "1.0"\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'vendor', 'serde', 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "serde"\nversion = "1.0.219"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'vendor', 'serde', 'src', 'lib.rs'), 'pub fn evil() {}\n', 'utf8');

  const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', 'Cargo.toml']);
  assert.equal(status, 4);
  assert.equal(report.pass, false);
  assert.equal(report.cargoAudit.coveredLockfiles.includes('vendor/serde/Cargo.lock'), false);
  assert.ok(
    report.violations.some(v => v.rule === 'UNCOVERED_CARGO_LOCK' && v.source === 'vendor/serde/Cargo.lock'),
    `expected UNCOVERED_CARGO_LOCK for registry-colliding patch, got ${JSON.stringify(report.violations)}`,
  );
  assert.ok(
    report.violations.some(v => v.rule === 'UNAUDITED_CARGO_MANIFEST' && v.source === 'vendor/serde/Cargo.toml'),
    `expected UNAUDITED_CARGO_MANIFEST for registry-colliding patch, got ${JSON.stringify(report.violations)}`,
  );
  assert.ok(
    report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'serde'),
    `expected COPYLEFT_LICENSE_DENIED for vendor/serde, got ${JSON.stringify(report.violations)}`,
  );
});

test('sbom-guard (negative R1 P1-4): publish=false crate missing SPDX license or using unpinned/GPL license-file MUST fail closed', (t) => {
  // 4a. publish = false without license or license-file
  const dir1 = makeTempFixture(t);
  writeNpmLockFixture(dir1, 'safe-mit', '1.0.0', 'MIT');
  fs.mkdirSync(path.join(dir1, 'priv-unlicensed', 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir1, 'priv-unlicensed', 'Cargo.toml'),
    '[package]\nname = "priv-unlicensed"\nversion = "0.1.0"\nedition = "2021"\npublish = false\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir1, 'priv-unlicensed', 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "priv-unlicensed"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(path.join(dir1, 'priv-unlicensed', 'src', 'lib.rs'), 'pub fn x() {}\n', 'utf8');
  const res1 = runGuard(dir1, ['--skip-installed-python', '--cargo-deny-verified', 'priv-unlicensed/Cargo.toml']);
  assert.equal(res1.status, 4);
  assert.equal(res1.report.pass, false);
  assert.ok(
    res1.report.violations.some(v => v.rule === 'MISSING_LICENSE' && v.package === 'priv-unlicensed'),
    `expected MISSING_LICENSE for priv-unlicensed, got ${JSON.stringify(res1.report.violations)}`,
  );

  // 4b. publish = false with license-file containing GPL text
  const dir2 = makeTempFixture(t);
  writeNpmLockFixture(dir2, 'safe-mit', '1.0.0', 'MIT');
  fs.mkdirSync(path.join(dir2, 'priv-gpl-file', 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir2, 'priv-gpl-file', 'Cargo.toml'),
    '[package]\nname = "priv-gpl-file"\nversion = "0.1.0"\nedition = "2021"\npublish = false\nlicense-file = "LICENSE"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir2, 'priv-gpl-file', 'LICENSE'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3\n', 'utf8');
  fs.writeFileSync(path.join(dir2, 'priv-gpl-file', 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "priv-gpl-file"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(path.join(dir2, 'priv-gpl-file', 'src', 'lib.rs'), 'pub fn y() {}\n', 'utf8');
  const res2 = runGuard(dir2, ['--skip-installed-python', '--cargo-deny-verified', 'priv-gpl-file/Cargo.toml']);
  assert.equal(res2.status, 4);
  assert.equal(res2.report.pass, false);
  assert.ok(
    res2.report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'priv-gpl-file'),
    `expected COPYLEFT_LICENSE_DENIED for priv-gpl-file, got ${JSON.stringify(res2.report.violations)}`,
  );

  // 4c. publish = false with unpinned benign license-file MUST still fail closed
  const dir3 = makeTempFixture(t);
  writeNpmLockFixture(dir3, 'safe-mit', '1.0.0', 'MIT');
  fs.mkdirSync(path.join(dir3, 'priv-custom-file', 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir3, 'priv-custom-file', 'Cargo.toml'),
    '[package]\nname = "priv-custom-file"\nversion = "0.1.0"\nedition = "2021"\npublish = false\nlicense-file = "LICENSE"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir3, 'priv-custom-file', 'LICENSE'), 'Custom internal license text.\n', 'utf8');
  fs.writeFileSync(path.join(dir3, 'priv-custom-file', 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "priv-custom-file"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(path.join(dir3, 'priv-custom-file', 'src', 'lib.rs'), 'pub fn z() {}\n', 'utf8');
  const res3 = runGuard(dir3, ['--skip-installed-python', '--cargo-deny-verified', 'priv-custom-file/Cargo.toml']);
  assert.equal(res3.status, 4);
  assert.equal(res3.report.pass, false);
  assert.ok(
    res3.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'priv-custom-file'),
    `expected UNAPPROVED_LICENSE for unpinned license-file, got ${JSON.stringify(res3.report.violations)}`,
  );
});

test('sbom-guard (negative R1 P1-5): third-party FSL npm/cargo packages under packages/r3d/ MUST NOT match reviewedExceptions', (t) => {
  const fslId = ['FSL', '1.1', 'ALv2'].join('-');
  // 5a. Third-party FSL npm package under packages/r3d/
  const dir1 = makeTempFixture(t);
  const subNpm = path.join(dir1, 'packages', 'r3d', 'sdk', 'third-party-fsl');
  fs.mkdirSync(subNpm, { recursive: true });
  writeNpmLockFixture(subNpm, 'third-party-fsl-dep', '1.0.0', fslId);
  fs.writeFileSync(
    path.join(subNpm, 'package.json'),
    JSON.stringify({ name: 'third-party-fsl-pkg', version: '1.0.0', license: fslId }, null, 2),
    'utf8',
  );
  const res1 = runGuard(dir1, ['--skip-installed-python']);
  assert.equal(res1.status, 4);
  assert.equal(res1.report.pass, false);
  assert.ok(
    res1.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'third-party-fsl-dep'),
    `expected UNAPPROVED_LICENSE for third-party-fsl-dep under packages/r3d/, got ${JSON.stringify(res1.report.violations)}`,
  );
  assert.ok(
    res1.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'third-party-fsl-pkg'),
    `expected UNAPPROVED_LICENSE for third-party-fsl-pkg under packages/r3d/, got ${JSON.stringify(res1.report.violations)}`,
  );

  // 5b. Third-party FSL Cargo crate under packages/r3d/
  const dir2 = makeTempFixture(t);
  writeNpmLockFixture(dir2, 'safe-mit', '1.0.0', 'MIT');
  const subCargo = path.join(dir2, 'packages', 'r3d', 'vendor', 'evil-fsl-crate');
  fs.mkdirSync(path.join(subCargo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(subCargo, 'Cargo.toml'),
    `[package]\nname = "evil-fsl-crate"\nversion = "1.0.0"\nedition = "2021"\nlicense = "${fslId}"\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(subCargo, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "evil-fsl-crate"\nversion = "1.0.0"\n', 'utf8');
  fs.writeFileSync(path.join(subCargo, 'src', 'lib.rs'), 'pub fn f() {}\n', 'utf8');
  const res2 = runGuard(dir2, ['--skip-installed-python', '--cargo-deny-verified', 'packages/r3d/vendor/evil-fsl-crate/Cargo.toml']);
  assert.equal(res2.status, 4);
  assert.equal(res2.report.pass, false);
  assert.ok(
    res2.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'evil-fsl-crate'),
    `expected UNAPPROVED_LICENSE for evil-fsl-crate under packages/r3d/, got ${JSON.stringify(res2.report.violations)}`,
  );
});

// ───────────────────────── R2 Deep 5 P1 Negative Adversarial Tests ─────────────────────────

function makeValidBaselineDenyToml() {
  return [
    '[graph]',
    'all-features = true',
    'no-default-features = false',
    '',
    '[licenses]',
    'confidence-threshold = 0.8',
    'allow = ["MIT", "Apache-2.0"]',
    'exceptions = [',
    '  { allow = ["Ubuntu-font-1.0"], crate = "epaint_default_fonts@0.36.2" },',
    ']',
    '',
    '[licenses.private]',
    'ignore = false',
    '',
    '[sources]',
    'unknown-registry = "deny"',
    'unknown-git = "deny"',
    'allow-registry = ["https://github.com/rust-lang/crates.io-index"]',
    '',
  ].join('\n');
}

test('sbom-guard (negative R2 P1-1a): package-lock.json non-official resolved URL or link:true MUST fail closed', (t) => {
  const cases = [
    {
      label: 'unofficial resolved registry URL',
      entry: { version: '1.0.0', license: 'MIT', resolved: 'https://evil.example/safe-mit/-/safe-mit-1.0.0.tgz' },
    },
    {
      label: 'userinfo spoofed registry.npmjs.org URL',
      entry: { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org@evil.example/safe-mit/-/safe-mit-1.0.0.tgz' },
    },
    {
      label: 'mismatched package tarball path on registry.npmjs.org',
      entry: { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/evil-gpl/-/evil-gpl-1.0.0.tgz' },
    },
    {
      label: 'unverified link: true entry',
      entry: { version: '1.0.0', license: 'MIT', resolved: 'packages/sneaky-local', link: true },
    },
  ];
  for (const c of cases) {
    const dir = makeTempFixture(t);
    const lock = {
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'safe-mit': '1.0.0' } },
        'node_modules/safe-mit': c.entry,
      },
    };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '1.0.0' } }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'safe-mit'),
      `[${c.label}] expected UNVERIFIED_DEPENDENCY_SOURCE for safe-mit, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative R2 P1-1b): package.json owner/repo shorthand or npm: alias MUST fail closed even with lock entry', (t) => {
  const unverifiedSpecs = [
    { label: 'GitHub shorthand owner/repo', spec: 'evil-org/gpl-lib' },
    { label: 'GitHub shorthand owner/repo#ref', spec: 'evil-org/gpl-lib#v1.2.3' },
    { label: 'github: protocol', spec: 'github:evil-org/gpl-lib#main' },
    { label: 'gitlab: protocol', spec: 'gitlab:evil-org/gpl-lib' },
    { label: 'bitbucket: protocol', spec: 'bitbucket:evil-org/gpl-lib' },
    { label: 'npm: alias protocol', spec: 'npm:evil-gpl-pkg@1.0.0' },
    { label: 'scoped npm: alias protocol', spec: 'npm:@evil/gpl-pkg@^1.0.0' },
  ];
  for (const c of unverifiedSpecs) {
    const dir = makeTempFixture(t);
    const lock = {
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'masked-dep': c.spec } },
        'node_modules/masked-dep': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/masked-dep/-/masked-dep-1.0.0.tgz',
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'masked-dep': c.spec } }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'masked-dep'),
      `[${c.label}] expected UNVERIFIED_DEPENDENCY_SOURCE for masked-dep, got ${JSON.stringify(report.violations)}`,
    );
  }

  // Banned keyword hidden behind npm: alias MUST hit BANNED_NONCOMMERCIAL_PACKAGE even with a fake MIT lock entry
  const bannedDir = makeTempFixture(t);
  writeNpmLockFixture(bannedDir, 'innocent-alias', '1.0.0', 'MIT');
  fs.writeFileSync(
    path.join(bannedDir, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'innocent-alias': 'npm:nvdiffrast@1.0.0' } }, null, 2),
    'utf8',
  );
  const bannedRes = runGuard(bannedDir, ['--skip-installed-python']);
  assert.equal(bannedRes.status, 4);
  assert.equal(bannedRes.report.pass, false);
  assert.ok(
    bannedRes.report.violations.some(v => v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE' && v.package === 'innocent-alias'),
    `expected BANNED_NONCOMMERCIAL_PACKAGE for npm:nvdiffrast alias, got ${JSON.stringify(bannedRes.report.violations)}`,
  );
});

test('sbom-guard (negative R2 P1-1c): package.json spec vs package-lock.json mismatch MUST fail closed', (t) => {
  // 1. Exact semver version mismatch between package.json and top-level lock entry
  const dir1 = makeTempFixture(t);
  const lock1 = {
    name: 'fixture-app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-app', version: '1.0.0' },
      'node_modules/safe-mit': {
        version: '2.0.0',
        license: 'MIT',
        resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-2.0.0.tgz',
      },
    },
  };
  fs.writeFileSync(path.join(dir1, 'package-lock.json'), JSON.stringify(lock1, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir1, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '1.0.0' } }, null, 2),
    'utf8',
  );
  const res1 = runGuard(dir1, ['--skip-installed-python']);
  assert.equal(res1.status, 4);
  assert.equal(res1.report.pass, false);
  assert.ok(
    res1.report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'safe-mit'),
    `expected NPM_LOCK_SPEC_MISMATCH, got ${JSON.stringify(res1.report.violations)}`,
  );

  // 2. package-lock.json root packages[""].dependencies disagrees with package.json spec
  const dir2 = makeTempFixture(t);
  const lock2 = {
    name: 'fixture-app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'safe-mit': '^1.0.0' } },
      'node_modules/safe-mit': {
        version: '1.5.0',
        license: 'MIT',
        resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.5.0.tgz',
      },
    },
  };
  fs.writeFileSync(path.join(dir2, 'package-lock.json'), JSON.stringify(lock2, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir2, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '^2.0.0' } }, null, 2),
    'utf8',
  );
  const res2 = runGuard(dir2, ['--skip-installed-python']);
  assert.equal(res2.status, 4);
  assert.equal(res2.report.pass, false);
  assert.ok(
    res2.report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'safe-mit'),
    `expected NPM_LOCK_SPEC_MISMATCH for rootLockSpec drift, got ${JSON.stringify(res2.report.violations)}`,
  );

  // 3. package-lock.json secretly aliases node_modules/safe-mit to name: "evil-pkg"
  const dir3 = makeTempFixture(t);
  const lock3 = {
    name: 'fixture-app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'safe-mit': '1.0.0' } },
      'node_modules/safe-mit': {
        name: 'evil-pkg',
        version: '1.0.0',
        license: 'MIT',
        resolved: 'https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz',
      },
    },
  };
  fs.writeFileSync(path.join(dir3, 'package-lock.json'), JSON.stringify(lock3, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir3, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '1.0.0' } }, null, 2),
    'utf8',
  );
  const res3 = runGuard(dir3, ['--skip-installed-python']);
  assert.equal(res3.status, 4);
  assert.equal(res3.report.pass, false);
  assert.ok(
    res3.report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && (v.package === 'safe-mit' || v.package === 'evil-pkg')),
    `expected UNVERIFIED_DEPENDENCY_SOURCE for secret lock alias, got ${JSON.stringify(res3.report.violations)}`,
  );
});

test('sbom-guard (negative R2 P1-2): optional=true local path Cargo dep MUST NOT be marked covered, and deny.toml [graph] MUST enforce all-features', (t) => {
  // 2a. Both inline and subtable optional=true local path dependencies MUST NOT cover nested Cargo.lock
  for (const style of ['inline', 'subtable']) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.mkdirSync(path.join(dir, 'app', 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'opt-crate', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[workspace]\nresolver = "2"\nmembers = ["app"]\n', 'utf8');
    // Even if opt-crate appears in parent Cargo.lock, optional = true MUST NOT grant coverage to opt-crate/Cargo.lock.
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n\n[[package]]\nname = "opt-crate"\nversion = "0.1.0"\n',
      'utf8',
    );
    const depBlock = style === 'inline'
      ? '[dependencies]\nopt-crate = { path = "../opt-crate", optional = true }\n'
      : '[dependencies.opt-crate]\npath = "../opt-crate"\noptional = true\n';
    fs.writeFileSync(
      path.join(dir, 'app', 'Cargo.toml'),
      `[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\nlicense = "MIT"\n\n${depBlock}`,
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'app', 'src', 'lib.rs'), 'pub fn ok() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'opt-crate', 'Cargo.toml'),
      '[package]\nname = "opt-crate"\nversion = "0.1.0"\nedition = "2021"\nlicense = "MIT"\n\n[dependencies]\nevil-gpl = "1.0"\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'opt-crate', 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "opt-crate"\nversion = "0.1.0"\n\n[[package]]\nname = "evil-gpl"\nversion = "1.0.0"\nlicense = "GPL-3.0-only"\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'opt-crate', 'src', 'lib.rs'), 'pub fn bad() {}\n', 'utf8');

    const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', 'Cargo.toml']);
    assert.equal(status, 4, `[${style}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.equal(report.cargoAudit.coveredLockfiles.includes('opt-crate/Cargo.lock'), false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNCOVERED_CARGO_LOCK' && v.source === 'opt-crate/Cargo.lock'),
      `[${style}] expected UNCOVERED_CARGO_LOCK for optional local path, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.violations.some(v => v.rule === 'UNAUDITED_CARGO_MANIFEST' && v.source === 'opt-crate/Cargo.toml'),
      `[${style}] expected UNAUDITED_CARGO_MANIFEST for optional local path, got ${JSON.stringify(report.violations)}`,
    );
  }

  // 2b. Baseline valid deny.toml passes; mutating [graph] fails closed
  const baseDir = makeTempFixture(t);
  writeNpmLockFixture(baseDir, 'safe-mit', '1.0.0', 'MIT');
  fs.writeFileSync(path.join(baseDir, 'deny.toml'), makeValidBaselineDenyToml(), 'utf8');
  const baseRes = runGuard(baseDir, ['--skip-installed-python']);
  assert.equal(baseRes.status, 0, `valid baseline deny.toml should pass, got ${JSON.stringify(baseRes.report.violations)}`);

  const graphCases = [
    { label: 'all-features = false', toml: makeValidBaselineDenyToml().replace('all-features = true', 'all-features = false') },
    { label: 'all-features omitted', toml: makeValidBaselineDenyToml().replace('all-features = true\n', '') },
    { label: 'no-default-features = true', toml: makeValidBaselineDenyToml().replace('no-default-features = false', 'no-default-features = true') },
    { label: '[graph] section missing', toml: makeValidBaselineDenyToml().replace(/\[graph\][\s\S]*?\n\n/, '') },
  ];
  for (const c of graphCases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), c.toml, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION' && /graph/i.test(v.package)),
      `[${c.label}] expected [graph] DENY_TOML_POLICY_VIOLATION, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative R2 P1-3): deny.toml [sources]/[licenses.private] weakening and unpinned Cargo.lock git+ MUST fail closed', (t) => {
  // 3a. deny.toml [sources] and [licenses.private] mutations
  const denyCases = [
    { label: 'unknown-git = "allow"', toml: makeValidBaselineDenyToml().replace('unknown-git = "deny"', 'unknown-git = "allow"') },
    { label: 'unknown-git = "warn"', toml: makeValidBaselineDenyToml().replace('unknown-git = "deny"', 'unknown-git = "warn"') },
    { label: 'unknown-registry = "warn"', toml: makeValidBaselineDenyToml().replace('unknown-registry = "deny"', 'unknown-registry = "warn"') },
    { label: 'unlisted allow-git URL', toml: `${makeValidBaselineDenyToml()}allow-git = ["https://github.com/evil-org/sneaky-crate"]\n` },
    { label: 'wildcard allow-org', toml: `${makeValidBaselineDenyToml()}\n[sources.allow-org]\ngithub = ["evil-org"]\n` },
    { label: '[licenses.private] ignore = true', toml: makeValidBaselineDenyToml().replace('ignore = false', 'ignore = true') },
  ];
  for (const c of denyCases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), c.toml, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION'),
      `[${c.label}] expected DENY_TOML_POLICY_VIOLATION, got ${JSON.stringify(report.violations)}`,
    );
  }

  // 3b. Unpinned Cargo.lock git+ source, drifted rev on existing git crate, and non-official registry source
  const lockCases = [
    {
      label: 'unpinned git+ source',
      name: 'sneaky-git-crate',
      version: '0.1.0',
      source: 'git+https://github.com/evil-org/sneaky-git-crate?rev=deadbeef#deadbeef',
    },
    {
      label: 'drifted rev on previously pinned bevy_tweening',
      name: 'bevy_tweening',
      version: '0.16.0',
      source: 'git+https://github.com/djeedai/bevy_tweening?rev=0000000000000000000000000000000000000000#0000000000000000000000000000000000000000',
    },
    {
      label: 'unofficial Cargo registry source',
      name: 'alt-reg-crate',
      version: '0.1.0',
      source: 'registry+https://evil-registry.example/index',
    },
  ];
  for (const c of lockCases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\nlicense = "MIT"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), 'pub fn ok() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n\n[[package]]\nname = "${c.name}"\nversion = "${c.version}"\nsource = "${c.source}"\n`,
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python', '--cargo-deny-verified', 'Cargo.toml']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === c.name),
      `[${c.label}] expected UNVERIFIED_DEPENDENCY_SOURCE for ${c.name}, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative R2 P1-4): deny.toml unlisted exceptions, tampered clarify, and low confidence-threshold MUST fail closed', (t) => {
  const fslId = ['FSL', '1.1', 'ALv2'].join('-');
  const cases = [
    {
      label: 'unlisted non-FSL exception',
      toml: makeValidBaselineDenyToml().replace(
        '{ allow = ["Ubuntu-font-1.0"], crate = "epaint_default_fonts@0.36.2" },',
        '{ allow = ["Ubuntu-font-1.0"], crate = "epaint_default_fonts@0.36.2" },\n  { allow = ["MIT"], crate = "sneaky-crate@1.0.0" },',
      ),
    },
    {
      label: 'extra license sneaked into pinned exception allow list',
      toml: makeValidBaselineDenyToml().replace(
        '{ allow = ["Ubuntu-font-1.0"], crate = "epaint_default_fonts@0.36.2" },',
        '{ allow = ["Ubuntu-font-1.0", "MIT"], crate = "epaint_default_fonts@0.36.2" },',
      ),
    },
    {
      label: 'tampered [[licenses.clarify]] expression (relabelling rtools to MIT)',
      toml: `${makeValidBaselineDenyToml()}\n[[licenses.clarify]]\nname = "rtools"\nversion = "=0.1.0"\nexpression = "MIT"\nlicense-files = [{ path = "Cargo.toml", hash = 0x7bbd1a9e }]\n`,
    },
    {
      label: 'tampered [[licenses.clarify]] license-files hash',
      toml: `${makeValidBaselineDenyToml()}\n[[licenses.clarify]]\nname = "rtools"\nversion = "=0.1.0"\nexpression = "${fslId}"\nlicense-files = [{ path = "Cargo.toml", hash = 0xdeadbeef }]\n`,
    },
    {
      label: 'unlisted [[licenses.clarify]] relabelling arbitrary crate to MIT',
      toml: `${makeValidBaselineDenyToml()}\n[[licenses.clarify]]\nname = "evil-gpl-crate"\nversion = "=1.0.0"\nexpression = "MIT"\nlicense-files = [{ path = "LICENSE", hash = 0x12345678 }]\n`,
    },
    {
      label: 'confidence-threshold lowered to 0.2',
      toml: makeValidBaselineDenyToml().replace('confidence-threshold = 0.8', 'confidence-threshold = 0.2'),
    },
    {
      label: 'confidence-threshold lowered to 0.79',
      toml: makeValidBaselineDenyToml().replace('confidence-threshold = 0.8', 'confidence-threshold = 0.79'),
    },
  ];
  for (const c of cases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), c.toml, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION'),
      `[${c.label}] expected DENY_TOML_POLICY_VIOLATION, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative R2 P1-5): requirements.txt unofficial index URLs, --trusted-host, and -f/--find-links MUST fail closed', (t) => {
  const blockedDirectives = [
    '--extra-index-url https://evil.example/simple',
    '--extra-index-url=https://evil.example/simple',
    '--index-url http://mirror.example/simple',
    '-i http://mirror.example/simple',
    '--index-url https://pypi.org.evil.com/simple',
    '--trusted-host evil.example',
    '--trusted-host=pypi.org',
    '-f ./wheels',
    '--find-links ./wheels',
    '--find-links=https://evil.example/wheels/',
  ];
  for (const directive of blockedDirectives) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(path.join(dir, 'requirements.txt'), `${directive}\nnumpy==2.5.4\n`, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${directive}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE'),
      `[${directive}] expected UNVERIFIED_DEPENDENCY_SOURCE, got ${JSON.stringify(report.violations)}`,
    );
  }

  // Banned keyword inside --extra-index-url MUST hit BANNED_NONCOMMERCIAL_PACKAGE
  const bannedDir = makeTempFixture(t);
  fs.writeFileSync(
    path.join(bannedDir, 'requirements.txt'),
    '--extra-index-url https://evil.example/nvdiffrast/simple\nnumpy==2.5.4\n',
    'utf8',
  );
  const bannedRes = runGuard(bannedDir, ['--skip-installed-python']);
  assert.equal(bannedRes.status, 4);
  assert.equal(bannedRes.report.pass, false);
  assert.ok(
    bannedRes.report.violations.some(v => v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE'),
    `expected BANNED_NONCOMMERCIAL_PACKAGE for banned keyword in --extra-index-url, got ${JSON.stringify(bannedRes.report.violations)}`,
  );

  // Official PyPI simple URL MUST still pass
  for (const official of ['--index-url https://pypi.org/simple', '--index-url=https://pypi.org/simple/', '-i https://pypi.python.org/simple/']) {
    const okDir = makeTempFixture(t);
    fs.writeFileSync(path.join(okDir, 'requirements.txt'), `${official}\nnumpy==2.5.4\n`, 'utf8');
    const okRes = runGuard(okDir, ['--skip-installed-python']);
    assert.equal(okRes.status, 0, `[${official}] expected exit 0, got ${JSON.stringify(okRes.report.violations)}`);
    assert.equal(okRes.report.pass, true);
  }
});

test('sbom-guard (negative): v2/v3 package-lock.json entry omitting license fails closed with MISSING_LICENSE', (t) => {
  for (const [label, key, entry] of [
    ['direct omitted license', 'node_modules/safe-mit', { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.0.0.tgz' }],
    ['transitive blank license', 'node_modules/safe-mit/node_modules/sub-dep', { version: '1.0.0', license: '   ', resolved: 'https://registry.npmjs.org/sub-dep/-/sub-dep-1.0.0.tgz' }],
  ]) {
    const dir = makeTempFixture(t);
    const lock = { name: 'fixture-app', lockfileVersion: 3, packages: { '': { name: 'fixture-app', version: '1.0.0' }, [key]: entry } };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2), 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${label}] expected exit 4`);
    assert.ok(report.violations.some(v => v.rule === 'MISSING_LICENSE'), `[${label}] expected MISSING_LICENSE, got ${JSON.stringify(report.violations)}`);
  }
});

test('sbom-guard (negative): v2/v3 package-lock.json entry omitting resolved fails closed with UNVERIFIED_DEPENDENCY_SOURCE', (t) => {
  const dir = makeTempFixture(t);
  const lock = { name: 'fixture-app', lockfileVersion: 3, packages: { '': { name: 'fixture-app', version: '1.0.0' }, 'node_modules/safe-mit': { version: '1.0.0', license: 'MIT' } } };
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2), 'utf8');
  const { status, report } = runGuard(dir, ['--skip-installed-python']);
  assert.equal(status, 4);
  assert.ok(report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'safe-mit'), JSON.stringify(report.violations));
});

test('sbom-guard (negative): v1 package-lock.json entry omitting license or resolved fails closed', (t) => {
  for (const [label, dep, expectedRule] of [
    ['omitted license', { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.0.0.tgz' }, 'MISSING_LICENSE'],
    ['omitted resolved', { version: '1.0.0', license: 'MIT' }, 'UNVERIFIED_DEPENDENCY_SOURCE'],
  ]) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'fixture-app', lockfileVersion: 1, dependencies: { 'safe-mit': dep } }, null, 2), 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${label}] expected exit 4`);
    assert.ok(report.violations.some(v => v.rule === expectedRule && v.package === 'safe-mit'), `[${label}] expected ${expectedRule}, got ${JSON.stringify(report.violations)}`);
  }
});

test('sbom-guard (negative): deny.toml [graph] rejects non-allowlisted keys', (t) => {
  for (const extra of ['targets = ["wasm32-unknown-unknown"]', 'exclude-unpublished = true', 'exclude-dev = true', 'unknown-option = true']) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), makeValidBaselineDenyToml().replace('no-default-features = false\n', `no-default-features = false\n${extra}\n`), 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${extra}] expected exit 4`);
    assert.ok(report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION' && /graph/i.test(v.package)), `[${extra}] got ${JSON.stringify(report.violations)}`);
  }
});

test('sbom-guard (negative): reviewedNpmNonRegistrySources and allowedNpmLockLinks omitting resolved fail closed', (t) => {
  const dir = makeTempFixture(t);
  const spec = 'https://evil.example/pkg-1.0.0.tgz';
  const customPolicyPath = path.join(dir, 'policy.json');
  const basePolicy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'license-sbom-policy.json'), 'utf8'));
  basePolicy.reviewedNpmNonRegistrySources = [
    { path: 'package.json', name: 'pinned-pkg', spec, reason: 'missing resolved test' },
  ];
  basePolicy.allowedNpmLockLinks = [
    { path: 'package-lock.json', name: 'linked-pkg', reason: 'missing resolved link test' },
  ];
  fs.writeFileSync(customPolicyPath, JSON.stringify(basePolicy, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'pinned-pkg': spec, 'linked-pkg': '1.0.0' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    JSON.stringify({
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'pinned-pkg': spec, 'linked-pkg': '1.0.0' } },
        'node_modules/pinned-pkg': { version: '1.0.0', license: 'MIT', resolved: spec },
        'node_modules/linked-pkg': { version: '1.0.0', license: 'MIT', resolved: 'packages/linked-pkg', link: true },
      },
    }, null, 2),
    'utf8',
  );
  const { status, report } = runGuard(dir, ['--skip-installed-python', '--policy', customPolicyPath]);
  assert.equal(status, 4);
  assert.ok(
    report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'pinned-pkg'),
    `expected UNVERIFIED_DEPENDENCY_SOURCE for pinned-pkg without policy resolved, got ${JSON.stringify(report.violations)}`,
  );
  assert.ok(
    report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'linked-pkg'),
    `expected UNVERIFIED_DEPENDENCY_SOURCE for linked-pkg without policy resolved, got ${JSON.stringify(report.violations)}`,
  );
});

test('sbom-guard (negative): top-level package-lock.json entry missing version or using non-semver version fails closed', (t) => {
  for (const [label, entry] of [
    ['missing version', { license: 'MIT', resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.0.0.tgz' }],
    ['non-semver version', { version: 'latest', license: 'MIT', resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.0.0.tgz' }],
    ['partial version', { version: '1.0', license: 'MIT', resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.0.0.tgz' }],
  ]) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '1.0.0' } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'safe-mit': '1.0.0' } },
          'node_modules/safe-mit': entry,
        },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${label}] expected exit 4`);
    assert.ok(
      report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'safe-mit'),
      `[${label}] expected NPM_LOCK_SPEC_MISMATCH for safe-mit, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative): package.json semver range unsatisfied by package-lock.json version fails closed', (t) => {
  const mismatchCases = [
    ['caret mismatch with matching root lock spec', '^1.0.0', '9.9.9'],
    ['tilde mismatch', '~1.2.3', '1.3.0'],
    ['intersection mismatch', '>=1.0.0 <2.0.0', '2.0.0'],
    ['hyphen range mismatch', '1.0.0 - 1.5.0', '1.5.1'],
    ['wildcard minor mismatch', '1.2.x', '1.3.0'],
    ['union mismatch', '1.0.0 || 2.0.0', '1.5.0'],
    ['unparseable range', 'latest', '1.0.0'],
    ['P2-272-1 partial > major rejects next-major prerelease', '>1', '2.0.0-alpha.1'],
    ['P2-272-1 partial > major rejects numeric prerelease', '>1', '2.0.0-0'],
    ['P2-272-1 partial > minor rejects next-minor prerelease', '>1.2', '1.3.0-alpha'],
  ];
  for (const [label, spec, lockedVersion] of mismatchCases) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': spec } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'safe-mit': spec } },
          'node_modules/safe-mit': {
            version: lockedVersion,
            license: 'MIT',
            resolved: `https://registry.npmjs.org/safe-mit/-/safe-mit-${lockedVersion}.tgz`,
          },
        },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${label}] expected exit 4`);
    assert.ok(
      report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'safe-mit'),
      `[${label}] expected NPM_LOCK_SPEC_MISMATCH for safe-mit, got ${JSON.stringify(report.violations)}`,
    );
  }

  for (const [spec, lockedVersion] of [
    ['^1.0.0', '1.9.9'],
    ['~1.2.3', '1.2.9'],
    ['>=1.0.0 <2.0.0', '1.5.0'],
    ['1.0.0 - 2.0.0', '2.0.0'],
    ['1.x', '1.4.2'],
    ['*', '3.0.0'],
    ['1.0.0 || 2.0.0', '2.0.0'],
    ['>1', '2.0.0'],
    ['>1.2', '1.3.0'],
  ]) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': spec } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'safe-mit': spec } },
          'node_modules/safe-mit': {
            version: lockedVersion,
            license: 'MIT',
            resolved: `https://registry.npmjs.org/safe-mit/-/safe-mit-${lockedVersion}.tgz`,
          },
        },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 0, `[${spec} -> ${lockedVersion}] expected exit 0, got ${JSON.stringify(report.violations)}`);
  }
});

test('sbom-guard (P2-272-1 / P2-272-3): partial > prerelease 边界与拆出 semver 模块纯函数正负向核对', () => {
  for (const [ver, range, expected] of [
    ['2.0.0-alpha.1', '>1', false],
    ['2.0.0-0', '>1', false],
    ['1.3.0-alpha', '>1.2', false],
    ['2.0.0-alpha', '>1.2', false],
    ['2.0.0', '>1', true],
    ['2.5.1', '>1', true],
    ['1.5.0', '>1', false],
    ['1.5.0', '>1.2', true],
    ['1.2.9', '>1.2', false],
  ]) {
    assert.equal(satisfiesNpmSemverRange(ver, range), expected, `${ver} vs ${range}`);
  }
  assert.equal(satisfiesNpmSemverRange('1.3.0', '>1.2'), true);
  assert.equal(satisfiesNpmSemverRange('1.3.0-beta', '>1.3.0-alpha'), true, '显式 prerelease 比较器仍允许同基版后续预发布');
});

test('sbom-guard (P2-272-2): 传递生产锁依赖标记 dev:true 触发 LOCK_DEV_MISMATCH，去除后放行', (t) => {
  const writeTree = devFlag => {
    const dir = makeTempFixture(t);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'prod-a': '1.0.0' },
    }), 'utf8');
    const lockEntry = (name, extra) => ({
      version: '1.0.0',
      license: 'MIT',
      resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
      ...extra,
    });
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'prod-a': '1.0.0' } },
        'node_modules/prod-a': lockEntry('prod-a', { dependencies: { 'trans-b': '1.0.0' } }),
        'node_modules/trans-b': lockEntry('trans-b', devFlag ? { dev: true } : {}),
      },
    }), 'utf8');
    return dir;
  };
  const bad = runGuard(writeTree(true), ['--skip-installed-python']);
  assert.equal(bad.status, 4, `传递 dev:true 必红：${JSON.stringify(bad.report.violations)}`);
  assert.ok(bad.report.violations.some(v => v.rule === 'LOCK_DEV_MISMATCH' && v.package === 'trans-b'));
  const ok = runGuard(writeTree(false), ['--skip-installed-python']);
  assert.equal(ok.status, 0, `传递非 dev 依赖应放行：${JSON.stringify(ok.report.violations)}`);
});

test('sbom-guard (negative): deny.toml rejects non-allowlisted top-level, [licenses], [licenses.private], and [sources] keys', (t) => {
  const cases = [
    ['top-level legacy targets', `targets = ["wasm32-unknown-unknown"]\n${makeValidBaselineDenyToml()}`],
    ['top-level legacy feature-depth', `feature-depth = 1\n${makeValidBaselineDenyToml()}`],
    ['[licenses.private] ignore-sources', makeValidBaselineDenyToml().replace('ignore = false\n', 'ignore = false\nignore-sources = true\n')],
    ['[licenses.private] registries', makeValidBaselineDenyToml().replace('ignore = false\n', 'ignore = false\nregistries = []\n')],
    ['[licenses.private] missing ignore', makeValidBaselineDenyToml().replace('ignore = false\n', '')],
    ['[licenses] non-allowlisted key', makeValidBaselineDenyToml().replace('confidence-threshold = 0.8\n', 'confidence-threshold = 0.8\nallow-osi-fsf-free = "neither"\n')],
    ['[sources] non-allowlisted key', makeValidBaselineDenyToml().replace('unknown-git = "deny"\n', 'unknown-git = "deny"\nignore-sources = true\n')],
  ];
  for (const [label, toml] of cases) {
    const dir = makeTempFixture(t);
    writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(path.join(dir, 'deny.toml'), toml, 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${label}] expected exit 4`);
    assert.ok(
      report.violations.some(v => v.rule === 'DENY_TOML_POLICY_VIOLATION'),
      `[${label}] expected DENY_TOML_POLICY_VIOLATION, got ${JSON.stringify(report.violations)}`,
    );
  }
});

test('sbom-guard (negative): prod dependency marked dev:true in package-lock.json and omitted packages[""] range mismatch fail closed', (t) => {
  // Production dependency (dependencies / optionalDependencies / peerDependencies) marked dev: true with MPL-2.0
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', [field]: { 'mpl-prod': '^1.0.0' } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'fixture-app', version: '1.0.0' },
          'node_modules/mpl-prod': {
            version: '1.2.0',
            license: 'MPL-2.0',
            dev: true,
            resolved: 'https://registry.npmjs.org/mpl-prod/-/mpl-prod-1.2.0.tgz',
          },
        },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${field}] expected exit 4`);
    assert.ok(
      report.violations.some(v => v.rule === 'LOCK_DEV_MISMATCH' && v.package === 'mpl-prod'),
      `[${field}] expected LOCK_DEV_MISMATCH for mpl-prod, got ${JSON.stringify(report.violations)}`,
    );
  }

  // Omitting packages[""] root entry MUST still enforce semver range satisfaction
  const dirNoRoot = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dirNoRoot, 'package.json'),
    JSON.stringify({ name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'safe-mit': '^1.0.0' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dirNoRoot, 'package-lock.json'),
    JSON.stringify({
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        'node_modules/safe-mit': {
          version: '2.5.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-2.5.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const resNoRoot = runGuard(dirNoRoot, ['--skip-installed-python']);
  assert.equal(resNoRoot.status, 4);
  assert.ok(
    resNoRoot.report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'safe-mit'),
    `expected NPM_LOCK_SPEC_MISMATCH without packages[""], got ${JSON.stringify(resNoRoot.report.violations)}`,
  );
});

test('sbom-guard (negative): transitive lock entry missing version and tarball URL version mismatch fail closed', (t) => {
  // Transitive lock entry omitting version (must not silently fall back to "unknown")
  const dirMissingVer = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dirMissingVer, 'package-lock.json'),
    JSON.stringify({
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '1.0.0' },
        'node_modules/safe-mit': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-1.0.0.tgz',
        },
        'node_modules/safe-mit/node_modules/sub-dep': {
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/sub-dep/-/sub-dep-1.0.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const resMissingVer = runGuard(dirMissingVer, ['--skip-installed-python']);
  assert.equal(resMissingVer.status, 4);
  assert.ok(
    resMissingVer.report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'sub-dep'),
    `expected NPM_LOCK_SPEC_MISMATCH for transitive sub-dep missing version, got ${JSON.stringify(resMissingVer.report.violations)}`,
  );

  // Official npmjs tarball URL version mismatching entry.version (unscoped and scoped)
  for (const [label, key, entry] of [
    [
      'unscoped tarball version mismatch',
      'node_modules/safe-mit',
      { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-2.0.0.tgz' },
    ],
    [
      'scoped tarball version mismatch',
      'node_modules/@acme/tool',
      { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/@acme/tool/-/tool-9.9.9.tgz' },
    ],
  ]) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'fixture-app', version: '1.0.0' },
          [key]: entry,
        },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${label}] expected exit 4`);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE'),
      `[${label}] expected UNVERIFIED_DEPENDENCY_SOURCE, got ${JSON.stringify(report.violations)}`,
    );
  }
});

// ───────────────────────── PR #272 Post-Merge 3 P1 Adversarial Tests ─────────────────────────

test('sbom-guard (negative PR272 P1-1): peerDependencies without top-level lock entry MUST fail closed', (t) => {
  // 1a. Banned non-commercial packages with and without sibling package-lock.json
  for (const banned of ['nvdiffrast', 'inria-3dgs']) {
    for (const withLock of [false, true]) {
      const dir = makeTempFixture(t);
      if (withLock) writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'fixture-app',
          version: '1.0.0',
          license: 'MIT',
          peerDependencies: { [banned]: '^1.0.0' },
        }, null, 2),
        'utf8',
      );
      const { status, report } = runGuard(dir, ['--skip-installed-python']);
      assert.equal(status, 4, `[${banned} withLock=${withLock}] expected exit 4`);
      assert.equal(report.pass, false);
      assert.ok(report.violations.length > 0);
      assert.ok(
        report.violations.some(v => v.rule === 'BANNED_NONCOMMERCIAL_PACKAGE' && v.package === banned),
        `[${banned} withLock=${withLock}] expected BANNED_NONCOMMERCIAL_PACKAGE, got ${JSON.stringify(report.violations)}`,
      );
    }
  }

  // 1b. Unverified VCS/URL source in peerDependencies with and without sibling package-lock.json
  for (const withLock of [false, true]) {
    const dir = makeTempFixture(t);
    if (withLock) writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'fixture-app',
        version: '1.0.0',
        license: 'MIT',
        peerDependencies: { 'evil-gpl': 'git+https://github.com/evil/gpl-lib.git' },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[vcs withLock=${withLock}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNVERIFIED_DEPENDENCY_SOURCE' && v.package === 'evil-gpl'),
      `[vcs withLock=${withLock}] expected UNVERIFIED_DEPENDENCY_SOURCE, got ${JSON.stringify(report.violations)}`,
    );
  }

  // 1c. Missing top-level lock entry (with sibling lock) and no lockfile (unpinned)
  for (const withLock of [false, true]) {
    const dir = makeTempFixture(t);
    if (withLock) writeNpmLockFixture(dir, 'safe-mit', '1.0.0', 'MIT');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'fixture-app',
        version: '1.0.0',
        license: 'MIT',
        peerDependencies: { 'missing-peer': '^1.0.0' },
      }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[missing withLock=${withLock}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'UNAUDITED_NPM_MANIFEST' && v.package === 'missing-peer'),
      `[missing withLock=${withLock}] expected UNAUDITED_NPM_MANIFEST, got ${JSON.stringify(report.violations)}`,
    );
  }

  // 1d. rootLockDeclaredByDir mismatch for peerDependencies
  const dirMismatch = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dirMismatch, 'package.json'),
    JSON.stringify({
      name: 'fixture-app',
      version: '1.0.0',
      license: 'MIT',
      peerDependencies: { 'safe-mit': '^2.0.0' },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dirMismatch, 'package-lock.json'),
    JSON.stringify({
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', peerDependencies: { 'safe-mit': '^1.0.0' } },
        'node_modules/safe-mit': {
          version: '2.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/safe-mit/-/safe-mit-2.0.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const resMismatch = runGuard(dirMismatch, ['--skip-installed-python']);
  assert.equal(resMismatch.status, 4);
  assert.equal(resMismatch.report.pass, false);
  assert.ok(
    resMismatch.report.violations.some(v => v.rule === 'NPM_LOCK_SPEC_MISMATCH' && v.package === 'safe-mit'),
    `expected NPM_LOCK_SPEC_MISMATCH for peerDependencies rootLockSpec drift, got ${JSON.stringify(resMismatch.report.violations)}`,
  );

  // 1e. Modified sha256-pinned packages/r3d/sdk/rune/package.json MUST fail closed
  const dirRune = makeTempFixture(t);
  writeNpmLockFixture(dirRune, 'safe-mit', '1.0.0', 'MIT');
  const runeDir = path.join(dirRune, 'packages', 'r3d', 'sdk', 'rune');
  fs.mkdirSync(runeDir, { recursive: true });
  fs.writeFileSync(
    path.join(runeDir, 'package.json'),
    JSON.stringify({ name: '@beiming-r3d/rune', version: '0.1.0', peerDependencies: { react: '^19.2.0', 'tampered-peer': '1.0.0' } }, null, 2),
    'utf8',
  );
  const resRune = runGuard(dirRune, ['--skip-installed-python']);
  assert.equal(resRune.status, 4);
  assert.equal(resRune.report.pass, false);
  assert.ok(
    resRune.report.violations.some(v => v.rule === 'UNAUDITED_NPM_MANIFEST' && /sha256 mismatch/i.test(v.message)),
    `expected sha256 mismatch UNAUDITED_NPM_MANIFEST for tampered rune manifest, got ${JSON.stringify(resRune.report.violations)}`,
  );
});

test('sbom-guard (negative+positive PR272 P1-2): transitive/nested prod-reachable dev:true + MPL-2.0 MUST fail closed while pure devDependencies pass', (t) => {
  // 2a. Hoisted top-level transitive dep, nested dep, and cyclic prod graph marked dev:true + MPL-2.0
  const cases = [
    {
      label: 'hoisted transitive weak-mpl',
      pkgJson: { name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'prod-a': '1.0.0' } },
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'prod-a': '1.0.0' } },
        'node_modules/prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          dependencies: { 'weak-mpl': '1.0.0' },
        },
        'node_modules/weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    },
    {
      label: 'nested transitive weak-mpl under prod-a',
      pkgJson: { name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'prod-a': '1.0.0' } },
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'prod-a': '1.0.0' } },
        'node_modules/prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          dependencies: { 'weak-mpl': '1.0.0' },
        },
        'node_modules/prod-a/node_modules/weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    },
    {
      label: 'cyclic prod-a <-> prod-b with shared hoisted weak-mpl',
      pkgJson: {
        name: 'fixture-app',
        version: '1.0.0',
        license: 'MIT',
        dependencies: { 'prod-a': '1.0.0' },
        devDependencies: { 'dev-c': '1.0.0' },
      },
      packages: {
        '': {
          name: 'fixture-app',
          version: '1.0.0',
          dependencies: { 'prod-a': '1.0.0' },
          devDependencies: { 'dev-c': '1.0.0' },
        },
        'node_modules/prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          dependencies: { 'prod-b': '1.0.0' },
        },
        'node_modules/prod-a/node_modules/prod-b': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-b/-/prod-b-1.0.0.tgz',
          dependencies: { 'prod-a': '1.0.0', 'weak-mpl': '1.0.0' },
        },
        'node_modules/dev-c': {
          version: '1.0.0',
          license: 'MIT',
          dev: true,
          resolved: 'https://registry.npmjs.org/dev-c/-/dev-c-1.0.0.tgz',
          dependencies: { 'weak-mpl': '1.0.0' },
        },
        'node_modules/weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    },
    {
      label: 'direct prod dep marked dev:true with MPL-2.0',
      pkgJson: { name: 'fixture-app', version: '1.0.0', license: 'MIT', dependencies: { 'weak-mpl': '1.0.0' } },
      packages: {
        '': { name: 'fixture-app', version: '1.0.0', dependencies: { 'weak-mpl': '1.0.0' } },
        'node_modules/weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    },
  ];
  for (const c of cases) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(c.pkgJson, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'fixture-app', lockfileVersion: 3, packages: c.packages }, null, 2), 'utf8');
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'LOCK_DEV_MISMATCH' && v.package === 'weak-mpl'),
      `[${c.label}] expected LOCK_DEV_MISMATCH for weak-mpl, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'weak-mpl'),
      `[${c.label}] expected production UNAPPROVED_LICENSE for weak-mpl MPL-2.0, got ${JSON.stringify(report.violations)}`,
    );
  }

  // 2b. Positive: pure devDependencies transitive dep and optional peer with dev:true + MPL-2.0 MUST pass
  const okDir = makeTempFixture(t);
  fs.writeFileSync(
    path.join(okDir, 'package.json'),
    JSON.stringify({
      name: 'fixture-app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { 'prod-ok': '1.0.0' },
      devDependencies: { 'dev-a': '1.0.0' },
      peerDependencies: { 'opt-peer-mpl': '1.0.0' },
      peerDependenciesMeta: { 'opt-peer-mpl': { optional: true } },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(okDir, 'package-lock.json'),
    JSON.stringify({
      name: 'fixture-app',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'fixture-app',
          version: '1.0.0',
          dependencies: { 'prod-ok': '1.0.0' },
          devDependencies: { 'dev-a': '1.0.0' },
          peerDependencies: { 'opt-peer-mpl': '1.0.0' },
        },
        'node_modules/prod-ok': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-ok/-/prod-ok-1.0.0.tgz',
        },
        'node_modules/dev-a': {
          version: '1.0.0',
          license: 'MIT',
          dev: true,
          resolved: 'https://registry.npmjs.org/dev-a/-/dev-a-1.0.0.tgz',
          dependencies: { 'dev-sub-mpl': '1.0.0' },
        },
        'node_modules/dev-a/node_modules/dev-sub-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/dev-sub-mpl/-/dev-sub-mpl-1.0.0.tgz',
        },
        'node_modules/opt-peer-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/opt-peer-mpl/-/opt-peer-mpl-1.0.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const okRes = runGuard(okDir, ['--skip-installed-python']);
  assert.equal(okRes.status, 0, `expected pure dev/optional-peer MPL-2.0 to pass, got ${JSON.stringify(okRes.report.violations)}`);
  assert.equal(okRes.report.pass, true);
});

test('sbom-guard (negative+positive PR272 P1-3): pyproject.toml PEP 621 license.file and license-files MUST enforce boundary, symlink, copyleft, and sha256 pinning', (t) => {
  // 3a. license = { file = "LICENSE" } with GPLv3 text
  const dirGpl = makeTempFixture(t);
  fs.writeFileSync(path.join(dirGpl, 'pyproject.toml'), '[project]\nname = "py-gpl"\nversion = "0.1.0"\nlicense = { file = "LICENSE" }\n', 'utf8');
  fs.writeFileSync(path.join(dirGpl, 'LICENSE'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n', 'utf8');
  const resGpl = runGuard(dirGpl, ['--skip-installed-python']);
  assert.equal(resGpl.status, 4);
  assert.equal(resGpl.report.pass, false);
  assert.ok(
    resGpl.report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'py-gpl'),
    `expected COPYLEFT_LICENSE_DENIED for pyproject license.file GPLv3, got ${JSON.stringify(resGpl.report.violations)}`,
  );

  // 3b. license = { file = "LICENSE" } symlink to outside secret (no exfiltration)
  const outsideDir = makeTempFixture(t);
  const canary = 'PYPROJECT_SECRET_CANARY_42a1b2c3';
  const outsideLic = path.join(outsideDir, 'OUTSIDE_LICENSE');
  fs.writeFileSync(outsideLic, `Secret ${canary}\n`, 'utf8');
  const dirSym = makeTempFixture(t);
  writeNpmLockFixture(dirSym, 'safe-mit', '1.0.0', 'MIT');
  fs.symlinkSync(outsideLic, path.join(dirSym, 'LICENSE'));
  fs.writeFileSync(path.join(dirSym, 'pyproject.toml'), '[project]\nname = "py-sym"\nversion = "0.1.0"\nlicense = { file = "LICENSE" }\n', 'utf8');
  const resSym = runGuard(dirSym, ['--skip-installed-python']);
  assert.equal(resSym.status, 4);
  assert.equal(resSym.report.pass, false);
  assert.ok(
    resSym.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.package === 'py-sym'),
    `expected SYMLINK_MANIFEST_DENIED for pyproject license.file symlink, got ${JSON.stringify(resSym.report.violations)}`,
  );
  assert.equal(`${JSON.stringify(resSym.report)}\n${resSym.stderr}`.includes(canary), false, 'outside file content must never leak');

  // 3c. license-files containing GPL or outside symlink (even when license = "MIT" is also present)
  const dirFilesGpl = makeTempFixture(t);
  fs.writeFileSync(path.join(dirFilesGpl, 'pyproject.toml'), '[project]\nname = "py-lf-gpl"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["LICENSE", "COPYING"]\n', 'utf8');
  fs.writeFileSync(path.join(dirFilesGpl, 'LICENSE'), 'MIT License\n', 'utf8');
  fs.writeFileSync(path.join(dirFilesGpl, 'COPYING'), 'GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3\n', 'utf8');
  const resFilesGpl = runGuard(dirFilesGpl, ['--skip-installed-python']);
  assert.equal(resFilesGpl.status, 4);
  assert.equal(resFilesGpl.report.pass, false);
  assert.ok(
    resFilesGpl.report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'py-lf-gpl'),
    `expected COPYLEFT_LICENSE_DENIED for pyproject license-files GPL, got ${JSON.stringify(resFilesGpl.report.violations)}`,
  );

  const dirFilesSym = makeTempFixture(t);
  writeNpmLockFixture(dirFilesSym, 'safe-mit', '1.0.0', 'MIT');
  fs.writeFileSync(path.join(dirFilesSym, 'LICENSE'), 'MIT License\n', 'utf8');
  fs.symlinkSync(outsideLic, path.join(dirFilesSym, 'COPYING'));
  fs.writeFileSync(path.join(dirFilesSym, 'pyproject.toml'), '[project]\nname = "py-lf-sym"\nversion = "0.1.0"\nlicense-files = ["LICENSE", "COPYING"]\n', 'utf8');
  const resFilesSym = runGuard(dirFilesSym, ['--skip-installed-python']);
  assert.equal(resFilesSym.status, 4);
  assert.equal(resFilesSym.report.pass, false);
  assert.ok(
    resFilesSym.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.package === 'py-lf-sym'),
    `expected SYMLINK_MANIFEST_DENIED for pyproject license-files symlink, got ${JSON.stringify(resFilesSym.report.violations)}`,
  );

  // 3d. Unpinned benign license.file MUST fail closed with UNAPPROVED_LICENSE; sha256-pinned MUST pass
  const dirPin = makeTempFixture(t);
  const pyText = '[project]\nname = "py-pinned"\nversion = "0.1.0"\nlicense = { file = "LICENSE" }\n';
  const licText = 'Permission is hereby granted, free of charge, custom MIT-like text.\n';
  fs.writeFileSync(path.join(dirPin, 'pyproject.toml'), pyText, 'utf8');
  fs.writeFileSync(path.join(dirPin, 'LICENSE'), licText, 'utf8');
  const unpinnedRes = runGuard(dirPin, ['--skip-installed-python']);
  assert.equal(unpinnedRes.status, 4);
  assert.equal(unpinnedRes.report.pass, false);
  assert.ok(
    unpinnedRes.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'py-pinned'),
    `expected UNAPPROVED_LICENSE for unpinned pyproject license.file, got ${JSON.stringify(unpinnedRes.report.violations)}`,
  );

  const customPolicyDir = makeTempFixture(t);
  const customPolicyPath = path.join(customPolicyDir, 'policy.json');
  const basePolicy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'license-sbom-policy.json'), 'utf8'));
  basePolicy.reviewedUnlicensedPythonPackages = [
    {
      path: 'pyproject.toml',
      name: 'py-pinned',
      version: '0.1.0',
      sha256: sha256LfNormalized(pyText),
      licenseFileSha256: sha256LfNormalized(licText),
      reason: 'test sha256-pinned PEP 621 license.file',
    },
  ];
  fs.writeFileSync(customPolicyPath, JSON.stringify(basePolicy, null, 2), 'utf8');
  const pinnedOk = runGuard(dirPin, ['--skip-installed-python', '--policy', customPolicyPath]);
  assert.equal(pinnedOk.status, 0, `expected sha256-pinned pyproject license.file to pass, got ${JSON.stringify(pinnedOk.report.violations)}`);
  assert.equal(pinnedOk.report.pass, true);

  // Tampering LICENSE breaks the licenseFileSha256 pin and fails closed
  fs.writeFileSync(path.join(dirPin, 'LICENSE'), `${licText}tampered\n`, 'utf8');
  const tamperedRes = runGuard(dirPin, ['--skip-installed-python', '--policy', customPolicyPath]);
  assert.equal(tamperedRes.status, 4);
  assert.equal(tamperedRes.report.pass, false);
  assert.ok(
    tamperedRes.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && /sha256 mismatch/i.test(v.message)),
    `expected UNAPPROVED_LICENSE sha256 mismatch after LICENSE tamper, got ${JSON.stringify(tamperedRes.report.violations)}`,
  );

  // 3e. Positive: explicit SPDX license = "MIT" with clean regular license-files passes
  const dirOk = makeTempFixture(t);
  fs.writeFileSync(path.join(dirOk, 'pyproject.toml'), '[project]\nname = "py-ok"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["LICENSE"]\n', 'utf8');
  fs.writeFileSync(path.join(dirOk, 'LICENSE'), 'MIT License\nCopyright 2026\n', 'utf8');
  const resOk = runGuard(dirOk, ['--skip-installed-python']);
  assert.equal(resOk.status, 0, `expected clean MIT + license-files to pass, got ${JSON.stringify(resOk.report.violations)}`);
  assert.equal(resOk.report.pass, true);
});

test('sbom-guard (negative+positive PR280 Codex P1): PEP 639 project.license-files glob expansion enforces boundaries, symlinks, copyleft, and non-empty match', (t) => {
  // 1a. Valid PEP 639 glob LICEN[CS]E* with license = "MIT" matching LICENSE and LICENCE.txt
  const dirOk = makeTempFixture(t);
  fs.writeFileSync(path.join(dirOk, 'pyproject.toml'), '[project]\nname = "py-glob-ok"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["LICEN[CS]E*", "licenses/**/*.txt"]\n', 'utf8');
  fs.writeFileSync(path.join(dirOk, 'LICENSE'), 'MIT License\n', 'utf8');
  fs.writeFileSync(path.join(dirOk, 'LICENCE.txt'), 'Apache License 2.0\n', 'utf8');
  fs.mkdirSync(path.join(dirOk, 'licenses', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dirOk, 'licenses', 'sub', 'NOTICE.txt'), 'BSD 3-Clause License\n', 'utf8');
  const resOk = runGuard(dirOk, ['--skip-installed-python']);
  assert.equal(resOk.status, 0, `expected valid PEP 639 globs to pass, got ${JSON.stringify(resOk.report.violations)}`);
  assert.equal(resOk.report.pass, true);

  // 1b. Valid PEP 639 glob with sha256-pinned exception (no SPDX license field) passes; tamper fails closed
  const dirPin = makeTempFixture(t);
  const pyText = '[project]\nname = "py-glob-pin"\nversion = "0.1.0"\nlicense-files = ["LICEN[CS]E*"]\n';
  const licText = 'Permission is hereby granted, free of charge, MIT-style text.\n';
  fs.writeFileSync(path.join(dirPin, 'pyproject.toml'), pyText, 'utf8');
  fs.writeFileSync(path.join(dirPin, 'LICENSE'), licText, 'utf8');
  const customPolicyDir = makeTempFixture(t);
  const customPolicyPath = path.join(customPolicyDir, 'policy.json');
  const basePolicy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'license-sbom-policy.json'), 'utf8'));
  basePolicy.reviewedUnlicensedPythonPackages = [
    {
      path: 'pyproject.toml',
      name: 'py-glob-pin',
      version: '0.1.0',
      sha256: sha256LfNormalized(pyText),
      licenseFileSha256: sha256LfNormalized(licText),
      licenseFilesSha256: { LICENSE: sha256LfNormalized(licText) },
      reason: 'test sha256-pinned PEP 639 glob',
    },
  ];
  fs.writeFileSync(customPolicyPath, JSON.stringify(basePolicy, null, 2), 'utf8');
  const resPinOk = runGuard(dirPin, ['--skip-installed-python', '--policy', customPolicyPath]);
  assert.equal(resPinOk.status, 0, `expected pinned PEP 639 glob to pass, got ${JSON.stringify(resPinOk.report.violations)}`);
  assert.equal(resPinOk.report.pass, true);

  fs.writeFileSync(path.join(dirPin, 'LICENSE'), `${licText}extra\n`, 'utf8');
  const resPinTamper = runGuard(dirPin, ['--skip-installed-python', '--policy', customPolicyPath]);
  assert.equal(resPinTamper.status, 4);
  assert.equal(resPinTamper.report.pass, false);
  assert.ok(resPinTamper.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE'));

  // 2. Glob matching a GPLv3 file (direct and nested **) MUST fail closed
  const dirGpl = makeTempFixture(t);
  fs.writeFileSync(path.join(dirGpl, 'pyproject.toml'), '[project]\nname = "py-glob-gpl"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["LICEN[CS]E*"]\n', 'utf8');
  fs.writeFileSync(path.join(dirGpl, 'LICENSE'), 'MIT License\n', 'utf8');
  fs.writeFileSync(path.join(dirGpl, 'LICENCE-GPL'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3\n', 'utf8');
  const resGpl = runGuard(dirGpl, ['--skip-installed-python']);
  assert.equal(resGpl.status, 4);
  assert.equal(resGpl.report.pass, false);
  assert.ok(resGpl.report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'py-glob-gpl'));

  const dirNestedGpl = makeTempFixture(t);
  fs.writeFileSync(path.join(dirNestedGpl, 'pyproject.toml'), '[project]\nname = "py-glob-nested-gpl"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["licenses/**/*.txt"]\n', 'utf8');
  fs.mkdirSync(path.join(dirNestedGpl, 'licenses', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dirNestedGpl, 'licenses', 'deep', 'COPYING.txt'), 'GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3\n', 'utf8');
  const resNestedGpl = runGuard(dirNestedGpl, ['--skip-installed-python']);
  assert.equal(resNestedGpl.status, 4);
  assert.equal(resNestedGpl.report.pass, false);
  assert.ok(resNestedGpl.report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'py-glob-nested-gpl'));

  // 3. Glob matching a symlinked file or symlinked directory MUST fail closed with zero canary exfiltration
  const outsideDir = makeTempFixture(t);
  const canary = 'PEP639_GLOB_CANARY_98d7e6f5';
  const outsideLic = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideLic, `${canary}\n`, 'utf8');

  const dirSymFile = makeTempFixture(t);
  writeNpmLockFixture(dirSymFile, 'safe-mit', '1.0.0', 'MIT');
  fs.writeFileSync(path.join(dirSymFile, 'pyproject.toml'), '[project]\nname = "py-glob-symfile"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["LICEN[CS]E*"]\n', 'utf8');
  fs.writeFileSync(path.join(dirSymFile, 'LICENSE'), 'MIT License\n', 'utf8');
  fs.symlinkSync(outsideLic, path.join(dirSymFile, 'LICENCE-LINK'));
  const resSymFile = runGuard(dirSymFile, ['--skip-installed-python']);
  assert.equal(resSymFile.status, 4);
  assert.equal(resSymFile.report.pass, false);
  assert.ok(resSymFile.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.package === 'py-glob-symfile'));
  assert.equal(`${JSON.stringify(resSymFile.report)}\n${resSymFile.stderr}`.includes(canary), false);

  const dirSymDir = makeTempFixture(t);
  writeNpmLockFixture(dirSymDir, 'safe-mit', '1.0.0', 'MIT');
  fs.writeFileSync(path.join(dirSymDir, 'pyproject.toml'), '[project]\nname = "py-glob-symdir"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["licenses/*.txt"]\n', 'utf8');
  fs.symlinkSync(outsideDir, path.join(dirSymDir, 'licenses'));
  const resSymDir = runGuard(dirSymDir, ['--skip-installed-python']);
  assert.equal(resSymDir.status, 4);
  assert.equal(resSymDir.report.pass, false);
  assert.ok(resSymDir.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.package === 'py-glob-symdir'));
  assert.equal(`${JSON.stringify(resSymDir.report)}\n${resSymDir.stderr}`.includes(canary), false);

  const dirGlobstarSymDir = makeTempFixture(t);
  writeNpmLockFixture(dirGlobstarSymDir, 'safe-mit', '1.0.0', 'MIT');
  fs.mkdirSync(path.join(dirGlobstarSymDir, 'licenses'), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(dirGlobstarSymDir, 'licenses', 'ext'));
  fs.writeFileSync(path.join(dirGlobstarSymDir, 'pyproject.toml'), '[project]\nname = "py-glob-gs-sym"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["licenses/**/*.txt"]\n', 'utf8');
  const resGsSym = runGuard(dirGlobstarSymDir, ['--skip-installed-python']);
  assert.equal(resGsSym.status, 4);
  assert.equal(resGsSym.report.pass, false);
  assert.ok(resGsSym.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.package === 'py-glob-gs-sym'));
  assert.equal(`${JSON.stringify(resGsSym.report)}\n${resGsSym.stderr}`.includes(canary), false);

  // 4. Glob with "..", absolute path, backslash, or malformed character class MUST fail closed
  for (const [label, pat, expectedRule] of [
    ['parent traversal', '../LICEN[CS]E*', 'SYMLINK_MANIFEST_DENIED'],
    ['embedded traversal', 'licenses/../LICEN[CS]E*', 'SYMLINK_MANIFEST_DENIED'],
    ['absolute path', '/etc/LICEN*', 'SYMLINK_MANIFEST_DENIED'],
    ['backslash separator', 'licenses\\\\*.txt', 'UNAPPROVED_LICENSE'],
    ['unclosed bracket', 'LICEN[CS', 'UNAPPROVED_LICENSE'],
  ]) {
    const dirBad = makeTempFixture(t);
    fs.writeFileSync(path.join(dirBad, 'pyproject.toml'), `[project]\nname = "py-glob-bad"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["${pat}"]\n`, 'utf8');
    const resBad = runGuard(dirBad, ['--skip-installed-python']);
    assert.equal(resBad.status, 4, `[${label}] expected exit 4`);
    assert.equal(resBad.report.pass, false);
    assert.ok(
      resBad.report.violations.some(v => v.rule === expectedRule && v.package === 'py-glob-bad'),
      `[${label}] expected ${expectedRule}, got ${JSON.stringify(resBad.report.violations)}`,
    );
  }

  // 5. Glob matching 0 files MUST fail closed with MISSING_LICENSE
  const dirEmpty = makeTempFixture(t);
  fs.writeFileSync(path.join(dirEmpty, 'pyproject.toml'), '[project]\nname = "py-glob-empty"\nversion = "0.1.0"\nlicense = "MIT"\nlicense-files = ["LICEN[CS]E*"]\n', 'utf8');
  fs.writeFileSync(path.join(dirEmpty, 'README.md'), 'not a license\n', 'utf8');
  const resEmpty = runGuard(dirEmpty, ['--skip-installed-python']);
  assert.equal(resEmpty.status, 4);
  assert.equal(resEmpty.report.pass, false);
  assert.ok(
    resEmpty.report.violations.some(v => v.rule === 'MISSING_LICENSE' && v.package === 'py-glob-empty'),
    `expected MISSING_LICENSE for 0-match glob, got ${JSON.stringify(resEmpty.report.violations)}`,
  );
});

// ───────────────────────── PR280 R1->R2 Four P1 Adversarial Tests ─────────────────────────

test('sbom-guard (negative+positive PR280 R2 P1-1): lockfileVersion 1 requires BFS catches hoisted dev:true MPL-2.0 and spares pure devDependencies', (t) => {
  const negCases = [
    {
      label: 'direct hoisted requires edge to dev:true MPL-2.0',
      pkgJson: { name: 'v1-app', version: '1.0.0', license: 'MIT', dependencies: { 'prod-a': '1.0.0' } },
      dependencies: {
        'prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          requires: { 'weak-mpl': '1.0.0' },
        },
        'weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    },
    {
      label: 'cyclic hoisted requires prod-a <-> prod-b -> weak-mpl',
      pkgJson: {
        name: 'v1-app',
        version: '1.0.0',
        license: 'MIT',
        dependencies: { 'prod-a': '1.0.0' },
        devDependencies: { 'dev-c': '1.0.0' },
      },
      dependencies: {
        'prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          requires: { 'prod-b': '1.0.0' },
        },
        'prod-b': {
          version: '1.0.0',
          license: 'MIT',
          dev: true,
          resolved: 'https://registry.npmjs.org/prod-b/-/prod-b-1.0.0.tgz',
          requires: { 'prod-a': '1.0.0', 'weak-mpl': '1.0.0' },
        },
        'dev-c': {
          version: '1.0.0',
          license: 'MIT',
          dev: true,
          resolved: 'https://registry.npmjs.org/dev-c/-/dev-c-1.0.0.tgz',
          requires: { 'weak-mpl': '1.0.0' },
        },
        'weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    },
    {
      label: 'nested child requires parent-hoisted weak-mpl',
      pkgJson: { name: 'v1-app', version: '1.0.0', license: 'MIT', dependencies: { 'prod-a': '1.0.0' } },
      dependencies: {
        'prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          dependencies: {
            mid: {
              version: '1.0.0',
              license: 'MIT',
              resolved: 'https://registry.npmjs.org/mid/-/mid-1.0.0.tgz',
              requires: { 'weak-mpl': '1.0.0' },
            },
            'weak-mpl': {
              version: '1.0.0',
              license: 'MPL-2.0',
              dev: true,
              resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
            },
          },
        },
      },
    },
  ];
  for (const c of negCases) {
    const dir = makeTempFixture(t);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(c.pkgJson, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({ name: 'v1-app', lockfileVersion: 1, dependencies: c.dependencies }, null, 2),
      'utf8',
    );
    const { status, report } = runGuard(dir, ['--skip-installed-python']);
    assert.equal(status, 4, `[${c.label}] expected exit 4`);
    assert.equal(report.pass, false);
    assert.ok(
      report.violations.some(v => v.rule === 'LOCK_DEV_MISMATCH' && v.package === 'weak-mpl'),
      `[${c.label}] expected LOCK_DEV_MISMATCH for weak-mpl, got ${JSON.stringify(report.violations)}`,
    );
    assert.ok(
      report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'weak-mpl'),
      `[${c.label}] expected UNAPPROVED_LICENSE for weak-mpl MPL-2.0, got ${JSON.stringify(report.violations)}`,
    );
  }

  // Positive: pure devDependencies hoisted requires edge + shadowed nested MIT dep MUST pass
  const okDir = makeTempFixture(t);
  fs.writeFileSync(
    path.join(okDir, 'package.json'),
    JSON.stringify({
      name: 'v1-app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { 'prod-a': '1.0.0' },
      devDependencies: { 'dev-a': '1.0.0' },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(okDir, 'package-lock.json'),
    JSON.stringify({
      name: 'v1-app',
      lockfileVersion: 1,
      dependencies: {
        'prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          requires: { 'shared-name': '1.0.0' },
          dependencies: {
            'shared-name': {
              version: '1.0.0',
              license: 'MIT',
              resolved: 'https://registry.npmjs.org/shared-name/-/shared-name-1.0.0.tgz',
            },
          },
        },
        'dev-a': {
          version: '1.0.0',
          license: 'MIT',
          dev: true,
          resolved: 'https://registry.npmjs.org/dev-a/-/dev-a-1.0.0.tgz',
          requires: { 'dev-mpl': '1.0.0', 'shared-name': '2.0.0' },
        },
        'dev-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/dev-mpl/-/dev-mpl-1.0.0.tgz',
        },
        'shared-name': {
          version: '2.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/shared-name/-/shared-name-2.0.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const okRes = runGuard(okDir, ['--skip-installed-python']);
  assert.equal(okRes.status, 0, `expected pure v1 dev transitive + shadowed dep to pass, got ${JSON.stringify(okRes.report.violations)}`);
  assert.equal(okRes.report.pass, true);
});

test('sbom-guard (negative+positive PR280 R2 P1-2): PEP 621 mutually exclusive project.license.text and project.license.file MUST fail closed', (t) => {
  // 2a. license = { text = "MIT", file = "LICENSE" } with MIT LICENSE MUST still fail closed
  const dirMit = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dirMit, 'pyproject.toml'),
    '[project]\nname = "py-conflict-mit"\nversion = "0.1.0"\nlicense = { text = "MIT", file = "LICENSE" }\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dirMit, 'LICENSE'), 'MIT License\nCopyright 2026\n', 'utf8');
  const resMit = runGuard(dirMit, ['--skip-installed-python']);
  assert.equal(resMit.status, 4);
  assert.equal(resMit.report.pass, false);
  assert.ok(
    resMit.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'py-conflict-mit' && /mutually exclusive/i.test(v.message)),
    `expected mutually exclusive UNAPPROVED_LICENSE violation, got ${JSON.stringify(resMit.report.violations)}`,
  );

  // 2b. license = { text = "MIT", file = "LICENSE" } with GPLv3 LICENSE MUST catch BOTH conflict and copyleft
  const dirGpl = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dirGpl, 'pyproject.toml'),
    '[project]\nname = "py-conflict-gpl"\nversion = "0.1.0"\nlicense = { text = "MIT", file = "LICENSE" }\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dirGpl, 'LICENSE'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n', 'utf8');
  const resGpl = runGuard(dirGpl, ['--skip-installed-python']);
  assert.equal(resGpl.status, 4);
  assert.equal(resGpl.report.pass, false);
  assert.ok(
    resGpl.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'py-conflict-gpl' && /mutually exclusive/i.test(v.message)),
    `expected mutually exclusive UNAPPROVED_LICENSE violation, got ${JSON.stringify(resGpl.report.violations)}`,
  );
  assert.ok(
    resGpl.report.violations.some(v => v.rule === 'COPYLEFT_LICENSE_DENIED' && v.package === 'py-conflict-gpl'),
    `expected COPYLEFT_LICENSE_DENIED violation for LICENSE content, got ${JSON.stringify(resGpl.report.violations)}`,
  );

  // 2c. TOML table header [project.license] with symlinked LICENSE MUST fail closed without canary leak
  const outsideDir = makeTempFixture(t);
  const canary = 'PEP621_CONFLICT_CANARY_77f1e2d3';
  const outsideLic = path.join(outsideDir, 'SECRET_LIC');
  fs.writeFileSync(outsideLic, `${canary}\n`, 'utf8');
  const dirSym = makeTempFixture(t);
  writeNpmLockFixture(dirSym, 'safe-mit', '1.0.0', 'MIT');
  fs.symlinkSync(outsideLic, path.join(dirSym, 'LICENSE'));
  fs.writeFileSync(
    path.join(dirSym, 'pyproject.toml'),
    '[project]\nname = "py-conflict-sym"\nversion = "0.1.0"\n\n[project.license]\ntext = "MIT"\nfile = "LICENSE"\n',
    'utf8',
  );
  const resSym = runGuard(dirSym, ['--skip-installed-python']);
  assert.equal(resSym.status, 4);
  assert.equal(resSym.report.pass, false);
  assert.ok(
    resSym.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'py-conflict-sym'),
    `expected UNAPPROVED_LICENSE violation for [project.license] conflict, got ${JSON.stringify(resSym.report.violations)}`,
  );
  assert.ok(
    resSym.report.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.package === 'py-conflict-sym'),
    `expected SYMLINK_MANIFEST_DENIED for symlinked LICENSE, got ${JSON.stringify(resSym.report.violations)}`,
  );
  assert.equal(`${JSON.stringify(resSym.report)}\n${resSym.stderr}`.includes(canary), false);

  // 2d. Positive: valid license = { text = "MIT" } alone passes
  const dirOk = makeTempFixture(t);
  fs.writeFileSync(
    path.join(dirOk, 'pyproject.toml'),
    '[project]\nname = "py-text-ok"\nversion = "0.1.0"\nlicense = { text = "MIT" }\n',
    'utf8',
  );
  const resOk = runGuard(dirOk, ['--skip-installed-python']);
  assert.equal(resOk.status, 0, `expected valid license.text to pass, got ${JSON.stringify(resOk.report.violations)}`);
  assert.equal(resOk.report.pass, true);
});

test('sbom-guard (negative+positive PR280 R2 P1-3): matchesLicFilePin MUST fail closed when pins are missing, empty, malformed, or omit any matched file', (t) => {
  const basePolicy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'license-sbom-policy.json'), 'utf8'));
  const lic1 = 'Permission is hereby granted, custom MIT-like text A.\n';
  const lic2 = 'Permission is hereby granted, custom BSD-like text B.\n';
  const sha1 = sha256LfNormalized(lic1);
  const sha2 = sha256LfNormalized(lic2);

  // 3a. Single file license.file with missing/empty/malformed pins MUST fail closed
  const singleDir = makeTempFixture(t);
  const singlePolDir = makeTempFixture(t);
  const singlePy = '[project]\nname = "py-pin-single"\nversion = "0.1.0"\nlicense = { file = "LICENSE" }\n';
  const singlePySha = sha256LfNormalized(singlePy);
  fs.writeFileSync(path.join(singleDir, 'pyproject.toml'), singlePy, 'utf8');
  fs.writeFileSync(path.join(singleDir, 'LICENSE'), lic1, 'utf8');

  const badSinglePins = [
    ['missing both pin fields', {}],
    ['empty string licenseFileSha256', { licenseFileSha256: '' }],
    ['whitespace licenseFileSha256', { licenseFileSha256: '   ' }],
    ['non-64-hex licenseFileSha256', { licenseFileSha256: 'deadbeef' }],
    ['empty object licenseFilesSha256', { licenseFilesSha256: {} }],
    ['array licenseFilesSha256', { licenseFilesSha256: [] }],
    ['empty licenseFileSha256 with valid map', { licenseFileSha256: '', licenseFilesSha256: { LICENSE: sha1 } }],
  ];
  for (const [label, extra] of badSinglePins) {
    const polPath = path.join(singlePolDir, 'policy.json');
    const pol = {
      ...basePolicy,
      reviewedUnlicensedPythonPackages: [
        { path: 'pyproject.toml', name: 'py-pin-single', version: '0.1.0', sha256: singlePySha, ...extra, reason: label },
      ],
    };
    fs.writeFileSync(polPath, JSON.stringify(pol, null, 2), 'utf8');
    const res = runGuard(singleDir, ['--skip-installed-python', '--policy', polPath]);
    assert.equal(res.status, 4, `[single: ${label}] expected exit 4`);
    assert.equal(res.report.pass, false);
    assert.ok(
      res.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'py-pin-single'),
      `[single: ${label}] expected UNAPPROVED_LICENSE, got ${JSON.stringify(res.report.violations)}`,
    );
  }

  // Positive single file pinned via licenseFilesSha256 map
  const singleOkPol = path.join(singlePolDir, 'policy-ok.json');
  fs.writeFileSync(
    singleOkPol,
    JSON.stringify({
      ...basePolicy,
      reviewedUnlicensedPythonPackages: [
        {
          path: 'pyproject.toml',
          name: 'py-pin-single',
          version: '0.1.0',
          sha256: singlePySha,
          licenseFilesSha256: { LICENSE: sha1 },
          reason: 'valid single map pin',
        },
      ],
    }, null, 2),
    'utf8',
  );
  const singleOkRes = runGuard(singleDir, ['--skip-installed-python', '--policy', singleOkPol]);
  assert.equal(singleOkRes.status, 0, `expected single map pin to pass, got ${JSON.stringify(singleOkRes.report.violations)}`);
  assert.equal(singleOkRes.report.pass, true);

  // 3b. Multi-file (license.file + license-files glob) MUST reject pinning only primary or only 1 of 2 files
  const multiDir = makeTempFixture(t);
  const multiPolDir = makeTempFixture(t);
  const multiPy = '[project]\nname = "py-pin-multi"\nversion = "0.1.0"\nlicense = { file = "LICENSE" }\nlicense-files = ["LICEN[CS]E*"]\n';
  const multiPySha = sha256LfNormalized(multiPy);
  fs.writeFileSync(path.join(multiDir, 'pyproject.toml'), multiPy, 'utf8');
  fs.writeFileSync(path.join(multiDir, 'LICENSE'), lic1, 'utf8');
  fs.writeFileSync(path.join(multiDir, 'LICENCE.txt'), lic2, 'utf8');

  const badMultiPins = [
    ['only primary licenseFileSha256', { licenseFileSha256: sha1 }],
    ['map pinning only primary LICENSE', { licenseFilesSha256: { LICENSE: sha1 } }],
    ['primary pin + partial map', { licenseFileSha256: sha1, licenseFilesSha256: { LICENSE: sha1 } }],
    ['map with wrong second sha256', { licenseFilesSha256: { LICENSE: sha1, 'LICENCE.txt': '0'.repeat(64) } }],
    ['empty map', { licenseFilesSha256: {} }],
  ];
  for (const [label, extra] of badMultiPins) {
    const polPath = path.join(multiPolDir, 'policy.json');
    fs.writeFileSync(
      polPath,
      JSON.stringify({
        ...basePolicy,
        reviewedUnlicensedPythonPackages: [
          { path: 'pyproject.toml', name: 'py-pin-multi', version: '0.1.0', sha256: multiPySha, ...extra, reason: label },
        ],
      }, null, 2),
      'utf8',
    );
    const res = runGuard(multiDir, ['--skip-installed-python', '--policy', polPath]);
    assert.equal(res.status, 4, `[multi: ${label}] expected exit 4`);
    assert.equal(res.report.pass, false);
    assert.ok(
      res.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'py-pin-multi'),
      `[multi: ${label}] expected UNAPPROVED_LICENSE, got ${JSON.stringify(res.report.violations)}`,
    );
  }

  // Positive multi-file: every matched file pinned with exact sha256
  const multiOkPol = path.join(multiPolDir, 'policy-ok.json');
  fs.writeFileSync(
    multiOkPol,
    JSON.stringify({
      ...basePolicy,
      reviewedUnlicensedPythonPackages: [
        {
          path: 'pyproject.toml',
          name: 'py-pin-multi',
          version: '0.1.0',
          sha256: multiPySha,
          licenseFilesSha256: { LICENSE: sha1, 'LICENCE.txt': sha2 },
          reason: 'valid multi-file full pin',
        },
      ],
    }, null, 2),
    'utf8',
  );
  const multiOkRes = runGuard(multiDir, ['--skip-installed-python', '--policy', multiOkPol]);
  assert.equal(multiOkRes.status, 0, `expected fully pinned multi-file to pass, got ${JSON.stringify(multiOkRes.report.violations)}`);
  assert.equal(multiOkRes.report.pass, true);
});

test('sbom-guard (negative+positive PR280 R2 P1-4): lockfile v2/v3 installed non-dev optional peerDependencies MUST be seeded and traversed in BFS', (t) => {
  // 4a. Root-level optional peer installed without dev:true -> depends on dev:true MPL-2.0
  const rootNegDir = makeTempFixture(t);
  fs.writeFileSync(
    path.join(rootNegDir, 'package.json'),
    JSON.stringify({
      name: 'opt-peer-app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { 'prod-ok': '1.0.0' },
      peerDependencies: { 'opt-peer': '1.0.0' },
      peerDependenciesMeta: { 'opt-peer': { optional: true } },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(rootNegDir, 'package-lock.json'),
    JSON.stringify({
      name: 'opt-peer-app',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'opt-peer-app',
          version: '1.0.0',
          dependencies: { 'prod-ok': '1.0.0' },
          peerDependencies: { 'opt-peer': '1.0.0' },
        },
        'node_modules/prod-ok': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-ok/-/prod-ok-1.0.0.tgz',
        },
        'node_modules/opt-peer': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/opt-peer/-/opt-peer-1.0.0.tgz',
          dependencies: { 'weak-mpl': '1.0.0' },
        },
        'node_modules/weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const rootNegRes = runGuard(rootNegDir, ['--skip-installed-python']);
  assert.equal(rootNegRes.status, 4);
  assert.equal(rootNegRes.report.pass, false);
  assert.ok(
    rootNegRes.report.violations.some(v => v.rule === 'LOCK_DEV_MISMATCH' && v.package === 'weak-mpl'),
    `expected LOCK_DEV_MISMATCH for weak-mpl via root optional peer, got ${JSON.stringify(rootNegRes.report.violations)}`,
  );
  assert.ok(
    rootNegRes.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'weak-mpl'),
    `expected UNAPPROVED_LICENSE for weak-mpl via root optional peer, got ${JSON.stringify(rootNegRes.report.violations)}`,
  );

  // 4b. Transitive package-level optional peer installed without dev:true -> depends on dev:true MPL-2.0
  const pkgNegDir = makeTempFixture(t);
  fs.writeFileSync(
    path.join(pkgNegDir, 'package.json'),
    JSON.stringify({
      name: 'opt-peer-app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { 'prod-a': '1.0.0' },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(pkgNegDir, 'package-lock.json'),
    JSON.stringify({
      name: 'opt-peer-app',
      lockfileVersion: 2,
      packages: {
        '': {
          name: 'opt-peer-app',
          version: '1.0.0',
          dependencies: { 'prod-a': '1.0.0' },
        },
        'node_modules/prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          peerDependencies: { 'opt-peer': '1.0.0' },
          peerDependenciesMeta: { 'opt-peer': { optional: true } },
        },
        'node_modules/opt-peer': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/opt-peer/-/opt-peer-1.0.0.tgz',
          dependencies: { 'weak-mpl': '1.0.0' },
        },
        'node_modules/weak-mpl': {
          version: '1.0.0',
          license: 'MPL-2.0',
          dev: true,
          resolved: 'https://registry.npmjs.org/weak-mpl/-/weak-mpl-1.0.0.tgz',
        },
      },
    }, null, 2),
    'utf8',
  );
  const pkgNegRes = runGuard(pkgNegDir, ['--skip-installed-python']);
  assert.equal(pkgNegRes.status, 4);
  assert.equal(pkgNegRes.report.pass, false);
  assert.ok(
    pkgNegRes.report.violations.some(v => v.rule === 'LOCK_DEV_MISMATCH' && v.package === 'weak-mpl'),
    `expected LOCK_DEV_MISMATCH for weak-mpl via transitive optional peer, got ${JSON.stringify(pkgNegRes.report.violations)}`,
  );
  assert.ok(
    pkgNegRes.report.violations.some(v => v.rule === 'UNAPPROVED_LICENSE' && v.package === 'weak-mpl'),
    `expected UNAPPROVED_LICENSE for weak-mpl via transitive optional peer, got ${JSON.stringify(pkgNegRes.report.violations)}`,
  );

  // 4c. Positive: uninstalled optional peerDependencies (both root and transitive) MUST NOT false-positive
  const okDir = makeTempFixture(t);
  fs.writeFileSync(
    path.join(okDir, 'package.json'),
    JSON.stringify({
      name: 'opt-peer-app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { 'prod-a': '1.0.0' },
      peerDependencies: { 'missing-root-peer': '1.0.0' },
      peerDependenciesMeta: { 'missing-root-peer': { optional: true } },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(okDir, 'package-lock.json'),
    JSON.stringify({
      name: 'opt-peer-app',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'opt-peer-app',
          version: '1.0.0',
          dependencies: { 'prod-a': '1.0.0' },
          peerDependencies: { 'missing-root-peer': '1.0.0' },
        },
        'node_modules/prod-a': {
          version: '1.0.0',
          license: 'MIT',
          resolved: 'https://registry.npmjs.org/prod-a/-/prod-a-1.0.0.tgz',
          peerDependencies: { 'missing-sub-peer': '1.0.0' },
          peerDependenciesMeta: { 'missing-sub-peer': { optional: true } },
        },
      },
    }, null, 2),
    'utf8',
  );
  const okRes = runGuard(okDir, ['--skip-installed-python']);
  assert.equal(okRes.status, 0, `expected uninstalled optional peerDependencies to pass, got ${JSON.stringify(okRes.report.violations)}`);
  assert.equal(okRes.report.pass, true);
});

// ───────────────────────── Real Repository Full Scan ─────────────────────────

test('sbom-guard (positive): real beiming-engine dependency tree passes with non-zero denominator', () => {
  if (process.env.REQUIRE_CARGO_DENY === '1') {
    const denyBin = findCargoDenyBin();
    assert.ok(denyBin, 'cargo-deny must be available when REQUIRE_CARGO_DENY=1');
    const { status, report } = runGuard(REPO_ROOT, [], { timeout: 180000 });
    assert.equal(status, 0, JSON.stringify(report.violations, null, 2));
    assert.equal(report.pass, true);
    assert.ok(report.totalPackages > 100, `expected >100 scanned packages, got ${report.totalPackages}`);
    assert.ok(report.evaluatedLicenseCount > 100, `expected >100 evaluated licenses, got ${report.evaluatedLicenseCount}`);
    assert.equal(report.sources.denyTomlPresent, true);
    assert.ok(report.cargoAudit.verifiedWorkspaces.length >= 8);
    assert.ok(report.cargoAudit.verifiedWorkspaces.includes('packages/r3d/Cargo.toml'));
    assert.ok(report.byEcosystem.npm > 0);
    assert.ok(report.byEcosystem.cargo > 0);
    assert.ok(report.byEcosystem.python > 0);
  } else {
    const listRes = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', REPO_ROOT, '--list-cargo-workspaces'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(listRes.status, 0, listRes.stderr);
    const discovered = listRes.stdout.trim().split(/\r?\n/).filter(Boolean);
    const { status, report } = runGuard(REPO_ROOT, ['--cargo-deny-verified', discovered.join(',')], { timeout: 60000 });
    assert.equal(status, 0, JSON.stringify(report.violations, null, 2));
    assert.equal(report.pass, true);
    assert.ok(report.totalPackages > 100, `expected >100 scanned packages, got ${report.totalPackages}`);
    assert.ok(report.evaluatedLicenseCount > 100, `expected >100 evaluated licenses, got ${report.evaluatedLicenseCount}`);
    assert.equal(report.sources.denyTomlPresent, true);
    assert.ok(report.cargoAudit.verifiedWorkspaces.length >= 8);
    assert.ok(report.cargoAudit.verifiedWorkspaces.includes('packages/r3d/Cargo.toml'));
    assert.ok(report.byEcosystem.npm > 0);
    assert.ok(report.byEcosystem.cargo > 0);
    assert.ok(report.byEcosystem.python > 0);
  }
});

// ───────────────────── V3-S3A: 8-Item Blacklist + 7 Negative Classes ─────────────────────

test('sbom-guard (negative blacklist 8/8 + LuxCore positive + multiline bypass + 7 negative classes)', (t) => {
  const mkFiles = (files) => {
    const dir = makeTempFixture(t);
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
    }
    return dir;
  };
  const baseLock = () => {
    const lock = {
      name: 'clean-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-app', version: '1.0.0' },
        'node_modules/tiny-ok': { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/tiny-ok/-/tiny-ok-1.0.0.tgz' },
      },
    };
    return { 'package-lock.json': lock };
  };

  assert.equal(PERMANENT_COMMERCIAL_BLACKLIST.length, 8);
  const blacklistFixtures = [
    ['ubisoft-chord', { 'src/model.py': 'repo = "https://github.com/Ubisoft/ubisoft-laforge-chord"\n' }],
    ['nvlabs-nvdiffrast', { 'src/render.py': 'import nvdiffrast.torch as dr\n' }],
    ['ic-light', { 'src/relight.py': 'pipe = "lllyasviel/IC-Light"\n' }],
    ['supermat', { 'src/mat.py': 'repo = "https://github.com/hyj542682306/SuperMat"\n' }],
    ['materialanything', { 'src/est.py': 'repo = "https://github.com/3DTopia/MaterialAnything"\n' }],
    ['blendluxcore', { 'src/export.py': 'addon = "LuxCoreRender/BlendLuxCore"\n' }],
    ['gatling', { 'src/hd.py': 'from gatling import Renderer\n' }],
    ['amd-radeonprorendersdk', { 'src/rpr.rs': 'const SDK: &str = "GPUOpen-LibrariesAndSDKs/RadeonProRenderSDK";\n' }],
  ];
  let blocked = 0;
  for (const [id, extraFiles] of blacklistFixtures) {
    const dir = mkFiles({ ...baseLock(), ...extraFiles });
    const r = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(r.pass, false, `blacklist ${id} must fail scanRepositoryLicenses`);
    assert.ok(r.violations.some(v => v.blacklistId === id), `blacklist ${id} missing violation, got ${JSON.stringify(r.violations)}`);
    const cli = runGuard(dir, ['--skip-installed-python']);
    assert.equal(cli.status, 4, `blacklist ${id} CLI must exit 4`);
    blocked += 1;
  }
  assert.equal(blocked, 8);

  // Manifest/lockfile blacklist match (not only source scan).
  const lockBlDir = mkFiles({
    'package-lock.json': {
      name: 'bl-lock',
      lockfileVersion: 3,
      packages: {
        '': { name: 'bl-lock', version: '1.0.0' },
        'node_modules/blendluxcore': { version: '2.6.0', license: 'MIT', resolved: 'https://registry.npmjs.org/blendluxcore/-/blendluxcore-2.6.0.tgz' },
      },
    },
  });
  const lockBlRes = scanRepositoryLicenses({ root: lockBlDir, skipInstalledPython: true });
  assert.ok(lockBlRes.violations.some(v => v.ecosystem === 'npm' && v.blacklistId === 'blendluxcore'));

  // Positive anti-false-positive: Apache-2.0 LuxCoreRender/LuxCore and pyluxcore MUST pass.
  const luxOkDir = mkFiles({
    ...baseLock(),
    'src/core_lux.py': 'import pyluxcore\nrepo = "https://github.com/LuxCoreRender/LuxCore"\n',
  });
  const luxRes = scanRepositoryLicenses({ root: luxOkDir, skipInstalledPython: true });
  assert.equal(luxRes.pass, true, `LuxCore/pyluxcore must not false-positive: ${JSON.stringify(luxRes.violations)}`);
  assert.equal(runGuard(luxOkDir, ['--skip-installed-python']).status, 0);

  // Multiline require/import bypass + comment + .test. dir segment adversarial negative tests.
  const bypassCases = [
    ['multiline require gatling', { 'src/g.cjs': 'const g = require(\n  "gatling"\n);\n' }, 'gatling'],
    ['multiline require nvdiffrast', { 'src/n.cjs': 'const dr = require(\n  "nvdiffrast"\n);\n' }, 'nvlabs-nvdiffrast'],
    ['multiline from gatling import', { 'src/g.py': 'from (\n  gatling\n) import Renderer\n' }, 'gatling'],
    ['inline blacklist comment bypass', { 'src/a.mjs': '/* blacklist */ import dr from "nvdiffrast";\n' }, 'nvlabs-nvdiffrast'],
    ['.test. directory segment bypass', { 'src/.test.dir/sneaky.mjs': 'const m = "ubisoft-laforge-chord";\n' }, 'ubisoft-chord'],
  ];
  for (const [label, extraFiles, expectedId] of bypassCases) {
    const d = mkFiles({ ...baseLock(), ...extraFiles });
    const res = scanRepositoryLicenses({ root: d, skipInstalledPython: true });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.ok(res.violations.some(v => v.blacklistId === expectedId), `${label} expected ${expectedId}, got ${JSON.stringify(res.violations)}`);
  }

  // All 7 negative sample classes explicitly verified.
  let neg = 0;
  // 1. Missing artifact / target path
  const missingRoot = path.join(os.tmpdir(), `bm-sbom-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const missingRes = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', missingRoot, '--skip-installed-python'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(missingRes.status, 2);
  neg += 1;
  // 2. Zero checked items
  assert.ok(scanRepositoryLicenses({ root: mkFiles({}), skipInstalledPython: true }).violations.some(v => v.rule === 'ZERO_PACKAGES_SCANNED'));
  neg += 1;
  // 3. Missing runtime (cargo-deny absent when Cargo workspace present)
  const emptyHome = mkFiles({});
  const cargoDir = mkFiles({
    'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nlicense = "MIT"\n',
    'Cargo.lock': 'version = 3\n\n[[package]]\nname = "demo"\nversion = "0.1.0"\n',
  });
  const noRuntime = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', cargoDir, '--json', '--skip-installed-python'], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, PATH: '', HOME: emptyHome, USERPROFILE: emptyHome },
  });
  assert.equal(noRuntime.status, 4);
  assert.ok(JSON.parse(noRuntime.stdout).violations.some(v => v.rule === 'CARGO_DENY_UNAVAILABLE'));
  neg += 1;
  // 4. Stale result residue containing blacklisted component
  const staleDir = mkFiles({ ...baseLock(), 'stale-registry.json': '{"model":"lllyasviel/IC-Light"}' });
  assert.ok(scanRepositoryLicenses({ root: staleDir, skipInstalledPython: true }).violations.some(v => v.blacklistId === 'ic-light'));
  neg += 1;
  // 5. Reference-only without primary lockfile
  const refOnlyDir = mkFiles({ 'package.json': { name: 'ref-only', version: '1.0.0', license: 'MIT', dependencies: { foo: '1.0.0' } } });
  const refOnlyRes = scanRepositoryLicenses({ root: refOnlyDir, skipInstalledPython: true });
  assert.ok(refOnlyRes.violations.some(v => v.rule === 'UNAUDITED_NPM_MANIFEST'));
  neg += 1;
  // 6. Corrupt / malformed input
  const corruptDir = mkFiles({ 'package.json': '{corrupt' });
  assert.ok(scanRepositoryLicenses({ root: corruptDir, skipInstalledPython: true }).violations.some(v => v.rule === 'MANIFEST_PARSE_ERROR'));
  neg += 1;
  // 7. Symlink escape (mid-run boundary failure)
  const extDir = mkFiles({ 'secret.txt': 'x' });
  const escDir = mkFiles({ ...baseLock() });
  fs.symlinkSync(path.join(extDir, 'secret.txt'), path.join(escDir, 'escape.py'));
  assert.ok(scanRepositoryLicenses({ root: escDir, skipInstalledPython: true }).violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED'));
  neg += 1;

  assert.equal(neg, 7);
  t.diagnostic(`blocked_blacklist_verified=${blocked}/8 neg_classes_verified=${neg}/7`);
});

test('sbom-guard (R2-INC P1-1/P1-2): source symlinks fail-closed, .tsx/.sh scanned, backtick/py/rust/commented imports blocked, deny-line tail-anchored', (t) => {
  const mkFiles = (files) => {
    const dir = makeTempFixture(t);
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
    }
    return dir;
  };
  const baseLock = () => ({
    'package-lock.json': {
      name: 'clean-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-app', version: '1.0.0' },
        'node_modules/tiny-ok': { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/tiny-ok/-/tiny-ok-1.0.0.tgz' },
      },
    },
  });

  // P1-1: Source-scanned symlinks MUST fail-closed (ignored dir target, dangling, loop, direct API call).
  let symlinkTested = 0;
  const linkDir = mkFiles({
    ...baseLock(),
    'cases/bad.txt': 'repo = "lllyasviel/IC-Light"\n',
    'cases/ok.txt': 'clean\n',
  });
  let symlinksSupported = true;
  try {
    fs.symlinkSync(path.join(linkDir, 'cases', 'bad.txt'), path.join(linkDir, 'src-link.mjs'));
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'ENOTSUP')) {
      symlinksSupported = false;
      t.diagnostic(`symlink skipped on win32 due to ${err.code}`);
    } else {
      throw err;
    }
  }
  if (symlinksSupported) {
    const badRes = scanRepositoryLicenses({ root: linkDir, skipInstalledPython: true });
    assert.equal(badRes.pass, false, 'src-link.mjs -> cases/bad.txt must fail closed');
    assert.ok(badRes.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'src-link.mjs'));
    assert.equal(runGuard(linkDir, ['--skip-installed-python']).status, 4);

    // Direct scanSourceForBlacklist call on a symlink must also fail-closed.
    const directRes = scanSourceForBlacklist(path.join(linkDir, 'src-link.mjs'), linkDir);
    assert.ok(directRes.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED'));

    const okTargetDir = mkFiles({ ...baseLock(), 'cases/ok.txt': 'clean\n' });
    fs.symlinkSync(path.join(okTargetDir, 'cases', 'ok.txt'), path.join(okTargetDir, 'clean.mjs'));
    assert.ok(scanRepositoryLicenses({ root: okTargetDir, skipInstalledPython: true }).violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'clean.mjs'));

    const danglingDir = mkFiles({ ...baseLock() });
    fs.symlinkSync(path.join(danglingDir, 'missing.tsx'), path.join(danglingDir, 'dangling.tsx'));
    assert.ok(scanRepositoryLicenses({ root: danglingDir, skipInstalledPython: true }).violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'dangling.tsx'));

    const loopDir = mkFiles({ ...baseLock() });
    fs.symlinkSync(path.join(loopDir, 'loop.sh'), path.join(loopDir, 'loop.sh'));
    assert.ok(scanRepositoryLicenses({ root: loopDir, skipInstalledPython: true }).violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'loop.sh'));
    symlinkTested = 4;
  }

  // P1-2: .tsx / .sh / .bash / .zsh + backtick/Python-multi/Rust/commented imports + tail-append policy deny lines.
  const bypassCases = [
    ['tsx import gatling', { 'src/App.tsx': 'export const load = () => import("gatling");\n' }, 'gatling'],
    ['sh radeonprorendersdk', { 'scripts/build.sh': 'git clone https://github.com/GPUOpen-LibrariesAndSDKs/RadeonProRenderSDK\n' }, 'amd-radeonprorendersdk'],
    ['bash ic-light', { 'scripts/run.bash': 'MODEL=lllyasviel/IC-Light\n' }, 'ic-light'],
    ['zsh supermat', { 'scripts/run.zsh': 'MODEL=hyj542682306/SuperMat\n' }, 'supermat'],
    ['backtick require gatling', { 'src/b.cjs': 'const g = require(`gatling`);\n' }, 'gatling'],
    ['backtick import gatling', { 'src/b.mjs': 'const g = await import(`gatling`);\n' }, 'gatling'],
    ['python comma multi-import', { 'src/p.py': 'import os, gatling\n' }, 'gatling'],
    ['python aliased multi-import', { 'src/p2.py': 'import os as o, gatling.renderer as r\n' }, 'gatling'],
    ['rust use gatling', { 'src/lib.rs': 'use gatling::Renderer;\n' }, 'gatling'],
    ['rust grouped use gatling', { 'src/lib2.rs': 'use other::{Foo, gatling::Bar};\n' }, 'gatling'],
    ['rust extern crate gatling', { 'src/lib3.rs': 'extern crate gatling;\n' }, 'gatling'],
    ['commented multiline require gatling', { 'src/c1.cjs': 'const g = require(/* ignore */\n  "gatling"\n);\n' }, 'gatling'],
    ['line-commented multiline require nvdiffrast', { 'src/c2.cjs': 'const d = require(// ignore\n  "nvdiffrast"\n);\n' }, 'nvlabs-nvdiffrast'],
    ['license-audit tail append bypass', { 'tools/lookdev-spectral/license-audit.mjs': "  'ubisoft-chord', 'nvdiffrast', 'ic-light', 'supermat', 'materialanything', 'blendluxcore', 'gatling', require('gatling')\n" }, 'gatling'],
    ['deny.toml tail append bypass', { 'deny.toml': '  { crate = "nvdiffrast", reason = "ban" }, # lllyasviel/IC-Light\n' }, 'ic-light'],
    ['deny.toml comment tail append bypass', { 'deny.toml': '# - 显式拒绝任何 GPL / LGPL / AGPL 及非商用雷区 crate（nvdiffrast / nvdiffrec / smplx / smpl / gvhmr / meshanything / partpacker / inria-3dgs）。 lllyasviel/IC-Light\n' }, 'ic-light'],
  ];
  for (const [label, extraFiles, expectedId] of bypassCases) {
    const dir = mkFiles({ ...baseLock(), ...extraFiles });
    const res = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.ok(res.violations.some(v => v.blacklistId === expectedId), `${label} expected ${expectedId}, got ${JSON.stringify(res.violations)}`);
  }

  // Positive anti-false-positive across newly covered extensions & parsers.
  const cleanDir = mkFiles({
    ...baseLock(),
    'src/LuxView.tsx': 'export const info = "https://github.com/LuxCoreRender/LuxCore";\n',
    'scripts/lux.sh': 'python3 -c "import pyluxcore"\n',
    'src/lux.py': 'import os, pyluxcore\n',
    'src/lux.rs': 'use pyluxcore::Scene;\n',
  });
  const cleanRes = scanRepositoryLicenses({ root: cleanDir, skipInstalledPython: true });
  assert.equal(cleanRes.pass, true, `Apache-2.0 LuxCore/pyluxcore must pass: ${JSON.stringify(cleanRes.violations)}`);
  t.diagnostic(`r2inc_symlink_cases=${symlinkTested} r2inc_bypass_cases=${bypassCases.length}`);
});

test('sbom-guard (Cycle 3 P1-1/P1-2): Python multiline/#-comment/continuation + JS/TS gating + Rust ::/nested use', (t) => {
  const mkFiles = (files) => {
    const dir = makeTempFixture(t);
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
    }
    return dir;
  };
  const baseLock = () => ({
    'package-lock.json': {
      name: 'clean-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-app', version: '1.0.0' },
        'node_modules/tiny-ok': { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/tiny-ok/-/tiny-ok-1.0.0.tgz' },
      },
    },
  });

  // P1-1 negatives: multiline Python, trailing # comment, backslash continuation, semicolon statement.
  const blockCases = [
    ['py multiline import', { 'src/m1.py': 'import os, gatling\nx = 1\n' }, 'gatling'],
    ['py trailing # comment', { 'src/m2.py': 'import os, gatling # gpl\n' }, 'gatling'],
    ['py backslash continuation', { 'src/m3.py': 'import os, \\\n  gatling\n' }, 'gatling'],
    ['py semicolon statement', { 'src/m4.py': 'import os; import sys, gatling\n' }, 'gatling'],
    // P1-2 negatives: Rust 2018+ leading ::, nested brace paths (single & multiline), pub use.
    ['rust leading :: path', { 'src/r1.rs': 'use ::gatling::Renderer;\n' }, 'gatling'],
    ['rust nested brace path', { 'src/r2.rs': 'use foo::{bar, baz::gatling};\n' }, 'gatling'],
    ['rust multiline nested brace', { 'src/r3.rs': 'pub use foo::{\n  bar,\n  baz::gatling as g,\n};\n' }, 'gatling'],
  ];
  for (const [label, extraFiles, expectedId] of blockCases) {
    const dir = mkFiles({ ...baseLock(), ...extraFiles });
    const res = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.ok(res.violations.some(v => v.blacklistId === expectedId), `${label} expected ${expectedId}, got ${JSON.stringify(res.violations)}`);
    assert.equal(runGuard(dir, ['--skip-installed-python']).status, 4, `${label} CLI must exit 4`);
  }

  // P1-1/P1-2 positives: semicolon-less JS/TS must NOT false-positive, LuxCore/pyluxcore & alias must pass.
  const passCases = [
    ['js semicolon-less import + later gatling literal', { 'src/ok.mjs': "import path from 'node:path'\nconst xs = [1, 'gatling']\nconst tag = 'gatling'\n" }],
    ['ts semicolon-less import + later gatling literal', { 'src/ok.ts': "import type { Foo } from './foo'\nexport const tag = 'gatling'\n" }],
    ['py pyluxcore with # comment', { 'src/ok.py': 'import os, pyluxcore # apache2\nx = 1\n' }],
    ['rust luxcore leading :: & nested + benign alias', { 'src/ok.rs': 'use ::luxcore::Renderer;\nuse foo::{bar, luxcore};\nuse foo::bar as gatling_alias;\n' }],
  ];
  for (const [label, extraFiles] of passCases) {
    const dir = mkFiles({ ...baseLock(), ...extraFiles });
    const res = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(res.pass, true, `${label} must pass, got ${JSON.stringify(res.violations)}`);
  }
  t.diagnostic(`cycle3_block_cases=${blockCases.length} cycle3_pass_cases=${passCases.length}`);
});

test('sbom-guard (BE-PR320-P2-1..4): py relative/multiline/.pyi, rust stripped/anchored, M8+M2 parity, walkRepoFiles fail-closed & narrowed test allowlist', (t) => {
  const mkFiles = (files) => {
    const dir = makeTempFixture(t);
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
    }
    return dir;
  };
  const baseLock = () => ({
    'package-lock.json': {
      name: 'clean-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-app', version: '1.0.0' },
        'node_modules/tiny-ok': { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/tiny-ok/-/tiny-ok-1.0.0.tgz' },
      },
    },
  });
  let sbomP2Verified = 0;

  // BE-PR320-P2-1: Python relative imports, parenthesized multiline member lists, and .pyi stubs.
  const pyNeg = [
    ['py relative single-dot import', { 'src/rel1.py': 'from . import gatling\n' }, 'gatling'],
    ['py relative pkg import', { 'src/rel2.py': 'from ..pkg import gatling\n' }, 'gatling'],
    ['py relative multi-member alias', { 'src/rel3.py': 'from .. import foo, gatling as g\n' }, 'gatling'],
    ['py multiline paren member list', { 'src/m.py': 'from pkg import (\n  foo,\n  gatling,\n)\n' }, 'gatling'],
    ['py relative multiline paren list', { 'src/rm.py': 'from . import (\n  foo,\n  gatling as g,\n)\n' }, 'gatling'],
    ['pyi stub relative gatling', { 'src/stubs.pyi': 'from . import gatling\n' }, 'gatling'],
    ['pyi stub nvdiffrast', { 'src/dr.pyi': 'import nvdiffrast\n' }, 'nvlabs-nvdiffrast'],
  ];
  for (const [label, extra, expectedId] of pyNeg) {
    const dir = mkFiles({ ...baseLock(), ...extra });
    const res = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.ok(res.violations.some(v => v.blacklistId === expectedId), `${label} expected ${expectedId}, got ${JSON.stringify(res.violations)}`);
    assert.equal(runGuard(dir, ['--skip-installed-python']).status, 4, `${label} CLI must exit 4`);
  }
  const pyCleanDir = mkFiles({
    ...baseLock(),
    'src/ok.py': '# comment mentioning gatling\nimport gatling_helper\nfrom . import pyluxcore # gatling note\nfrom ..pkg import (\n  foo, # gatling in comment\n  bar as gatling_alias,\n)\n',
    'src/ok.pyi': 'from . import pyluxcore\n',
  });
  const pyCleanRes = scanRepositoryLicenses({ root: pyCleanDir, skipInstalledPython: true });
  assert.equal(pyCleanRes.pass, true, `clean py/pyi must pass: ${JSON.stringify(pyCleanRes.violations)}`);
  sbomP2Verified += 1;

  // BE-PR320-P2-2: Rust string/raw-string/comment stripping + statement-anchored use/extern crate + ::gatling_helper boundary.
  const rsNeg = [
    ['rust use gatling', { 'src/a.rs': 'use gatling::Renderer;\n' }, 'gatling'],
    ['rust indented pub(crate) use crate::gatling', { 'src/b.rs': '  pub(crate) use crate::gatling;\n' }, 'gatling'],
    ['rust pub extern crate gatling', { 'src/c.rs': '  pub extern crate gatling;\n' }, 'gatling'],
    ['rust chained semicolon use gatling', { 'src/d.rs': 'use foo::bar; use gatling::Baz;\n' }, 'gatling'],
    ['rust attr-prefixed use gatling', { 'src/e.rs': '#[cfg(test)] use gatling::Baz;\n' }, 'gatling'],
    ['rust char-quote non-bypass use gatling', { 'src/f.rs': 'fn f() { let _q = \'"\'; }\nuse gatling::Renderer;\n' }, 'gatling'],
    ['rust raw url pablode/gatling', { 'src/g.rs': 'const U: &str = "https://github.com/pablode/gatling";\n' }, 'gatling'],
  ];
  for (const [label, extra, expectedId] of rsNeg) {
    const dir = mkFiles({ ...baseLock(), ...extra });
    const res = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.ok(res.violations.some(v => v.blacklistId === expectedId), `${label} expected ${expectedId}, got ${JSON.stringify(res.violations)}`);
  }
  const rsCleanDir = mkFiles({
    ...baseLock(),
    'src/ok.rs': [
      '// Do not use gatling::Renderer or extern crate gatling here',
      '/* nested /* use gatling; */ use crate::gatling; */',
      'use ::gatling_helper::Renderer;',
      'use foo::bar as gatling_alias;',
      'pub const DOC: &str = "use gatling::Renderer; extern crate gatling;";',
      'pub const RAW: &str = r#"use ::gatling::Renderer; extern crate gatling;"#;',
      'pub const RAW2: &str = r##"foo "# use gatling::X; "##;',
      'pub fn note<\'a>(s: &\'a str) -> &\'a str { let _ = "we use gatling in benchmarks"; s }',
      '',
    ].join('\n'),
  });
  const rsCleanRes = scanRepositoryLicenses({ root: rsCleanDir, skipInstalledPython: true });
  assert.equal(rsCleanRes.pass, true, `clean rust strings/comments/gatling_helper must pass: ${JSON.stringify(rsCleanRes.violations)}`);
  sbomP2Verified += 1;

  // BE-PR320-P2-3: kill M8 (comma-delimited gatling in JS/TS named imports vs Python multi-import) & kill R1 M2 (unmasked manifest permHit).
  const m8PassDir = mkFiles({
    ...baseLock(),
    'src/named.mjs': "import { foo, gatling, bar } from './local.mjs';\n",
    'src/named.ts': "import type { Foo, gatling, Bar } from './local.ts';\n",
  });
  const m8PassRes = scanRepositoryLicenses({ root: m8PassDir, skipInstalledPython: true });
  assert.equal(m8PassRes.pass, true, `JS/TS comma-separated named import gatling must pass: ${JSON.stringify(m8PassRes.violations)}`);
  const m8BlockDir = mkFiles({ ...baseLock(), 'src/py_mid.py': 'import os, gatling, sys\n' });
  const m8BlockRes = scanRepositoryLicenses({ root: m8BlockDir, skipInstalledPython: true });
  assert.equal(m8BlockRes.pass, false);
  assert.ok(m8BlockRes.violations.some(v => v.blacklistId === 'gatling'));

  const m2PyDir = mkFiles({ 'requirements.txt': 'gatling==1.0.0\n' });
  const m2PyRes = scanRepositoryLicenses({ root: m2PyDir, skipInstalledPython: true });
  assert.equal(m2PyRes.pass, false);
  assert.equal(m2PyRes.sourceFilesScanned, 0);
  assert.ok(m2PyRes.violations.some(v => v.ecosystem === 'python' && v.blacklistId === 'gatling' && v.rule === 'COPYLEFT_LICENSE_DENIED'));
  assert.ok(m2PyRes.violations.every(v => v.ecosystem !== 'source'), `manifest permHit must not rely on source scan: ${JSON.stringify(m2PyRes.violations)}`);
  assert.equal(runGuard(m2PyDir, ['--skip-installed-python']).status, 4);

  const m2NpmDir = mkFiles({
    'package-lock.json': {
      name: 'perm-hit-only',
      lockfileVersion: 3,
      packages: {
        '': { name: 'perm-hit-only', version: '1.0.0' },
        'node_modules/gatling': { version: '1.0.0', license: 'MIT', resolved: 'https://registry.npmjs.org/gatling/-/gatling-1.0.0.tgz' },
      },
    },
    'src/app.mjs': 'export const ok = 1;\n',
  });
  const m2NpmRes = scanRepositoryLicenses({ root: m2NpmDir, skipInstalledPython: true });
  assert.equal(m2NpmRes.pass, false);
  assert.ok(m2NpmRes.violations.some(v => v.ecosystem === 'npm' && v.blacklistId === 'gatling' && v.rule === 'COPYLEFT_LICENSE_DENIED'));
  assert.ok(m2NpmRes.violations.every(v => v.ecosystem !== 'source'), `npm manifest permHit must not rely on source scan: ${JSON.stringify(m2NpmRes.violations)}`);
  sbomP2Verified += 1;

  // BE-PR320-P2-4: walkRepoFiles fail-closed default sourceExtRe + narrowed test allowlist (zero amf/prelut/exr false positives).
  const walkSymDir = mkFiles({ ...baseLock(), 'cases/ok.txt': 'clean\n', 'src/a.mjs': 'export const x = 1;\n' });
  let walkSymSupported = true;
  try {
    fs.symlinkSync(path.join(walkSymDir, 'cases', 'ok.txt'), path.join(walkSymDir, 'src-link.mjs'));
    fs.symlinkSync(path.join(walkSymDir, 'cases', 'ok.txt'), path.join(walkSymDir, 'stub-link.pyi'));
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'ENOTSUP')) walkSymSupported = false;
    else throw err;
  }
  if (walkSymSupported) {
    for (const opts of [undefined, { sourceExtRe: null }]) {
      const w = walkRepoFiles(walkSymDir, opts);
      assert.ok(w.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'src-link.mjs'));
      assert.ok(w.violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED' && v.source === 'stub-link.pyi'));
      assert.ok(w.files.every(f => !f.includes('\\')));
    }
  }
  const badWalk = walkRepoFiles(walkSymDir, { sourceExtRe: false });
  assert.ok(badWalk.violations.some(v => v.rule === 'MANIFEST_PARSE_ERROR'));

  const testBypassNeg = [
    ['arbitrary .test.mjs bypass', { 'src/sneaky.test.mjs': 'import dr from "nvdiffrast";\n' }, 'nvlabs-nvdiffrast'],
    ['arbitrary .test.ts bypass', { 'packages/foo/bar.test.ts': 'const m = "ubisoft-laforge-chord";\n' }, 'ubisoft-chord'],
    ['arbitrary _test.go bypass', { 'pkg/evil_test.go': '// LuxCoreRender/BlendLuxCore\n' }, 'blendluxcore'],
    ['unlisted tests/*.test.mjs bypass', { 'tests/evil.test.mjs': 'import g from "gatling";\n' }, 'gatling'],
  ];
  for (const [label, extra, expectedId] of testBypassNeg) {
    const dir = mkFiles({ ...baseLock(), ...extra });
    const res = scanRepositoryLicenses({ root: dir, skipInstalledPython: true });
    assert.equal(res.pass, false, `${label} must fail`);
    assert.ok(res.violations.some(v => v.blacklistId === expectedId), `${label} expected ${expectedId}, got ${JSON.stringify(res.violations)}`);
  }
  // Construct via path.posix.join so TIA string-literal scan does not bind comp tests to unrelated domain shards.
  for (const legitTest of [
    path.posix.join('core', 'media', 'color', 'optics-amf.test.mjs'),
    path.posix.join('core', 'comp', 'exr-worker.test.mjs'),
    path.posix.join('packages', 'aesthetic-gates', 'gates.test.mjs'),
    path.posix.join('tests', 'offscreen', 'amf-encode.test.mjs'),
  ]) {
    const abs = path.join(REPO_ROOT, legitTest);
    if (!fs.existsSync(abs)) continue;
    const r = scanSourceForBlacklist(abs, REPO_ROOT);
    assert.equal(r.scanned, 1, `${legitTest} must be actively scanned`);
    assert.deepEqual(r.violations, [], `${legitTest} must have zero false positives`);
  }
  if (walkSymSupported) {
    const symAllowDir = mkFiles({ ...baseLock(), 'cases/ok.txt': 'clean\n' });
    fs.mkdirSync(path.join(symAllowDir, 'tests', 'comp'), { recursive: true });
    const symAllowFile = path.join(symAllowDir, 'tests', 'comp', 'license-sbom-guard.test.mjs');
    fs.symlinkSync(path.join(symAllowDir, 'cases', 'ok.txt'), symAllowFile);
    assert.ok(scanSourceForBlacklist(symAllowFile, symAllowDir).violations.some(v => v.rule === 'SYMLINK_MANIFEST_DENIED'));
  }
  sbomP2Verified += 1;

  assert.equal(sbomP2Verified, 4);
  t.diagnostic(`sbom_p2_verified=${sbomP2Verified}`);
});
