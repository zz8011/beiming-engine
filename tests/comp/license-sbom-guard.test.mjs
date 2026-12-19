// 公仓 SBOM 许可证红灯门禁正向 + 负向必红单测套（MIT）。
// 逐一注入模拟 GPL-3.0 / 静态 LGPL-3.0 / AGPL-3.0 / nvdiffrast / nvdiffrec / smplx 等违规夹具，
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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'license-sbom-guard.mjs');

function makeTempFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sbom-fixture-'));
}

function runGuard(root, extraArgs = []) {
  const r = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', root, '--json', ...extraArgs], {
    encoding: 'utf8',
    timeout: 30000,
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
  const denyBin = spawnSync('cargo-deny', ['--version'], { encoding: 'utf8' });
  if (process.env.REQUIRE_CARGO_DENY === '1') {
    assert.equal(denyBin.status, 0, 'cargo-deny must be available when REQUIRE_CARGO_DENY=1');
  }
  if (denyBin.status === 0) {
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
        'cargo-deny',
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

// ───────────────────────── Real Repository Full Scan ─────────────────────────

test('sbom-guard (positive): real beiming-engine dependency tree passes with non-zero denominator', () => {
  const { status, report } = runGuard(REPO_ROOT);
  assert.equal(status, 0, JSON.stringify(report.violations, null, 2));
  assert.equal(report.pass, true);
  assert.ok(report.totalPackages > 100, `expected >100 scanned packages, got ${report.totalPackages}`);
  assert.ok(report.evaluatedLicenseCount > 100, `expected >100 evaluated licenses, got ${report.evaluatedLicenseCount}`);
  assert.equal(report.sources.denyTomlPresent, true);
  assert.ok(report.byEcosystem.npm > 0);
  assert.ok(report.byEcosystem.cargo > 0);
  assert.ok(report.byEcosystem.python > 0);
});
