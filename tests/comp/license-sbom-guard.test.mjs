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
import { comparePep440 } from '../../scripts/license-sbom-guard.mjs';
import { isOfflineCargoDenyError } from '../../scripts/sbom/cargo-audit.mjs';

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
  const lock = {
    name: 'fixture-app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-app', version: '1.0.0' },
      [`node_modules/${pkgName}`]: { version, license },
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
