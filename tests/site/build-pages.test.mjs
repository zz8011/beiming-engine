// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// L2 fail-closed negative & positive tests for tools/build-pages.mjs + tools/lib/pages-docs.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { assertSafeOutPath, buildPages, BUILD_MARKER_FILE, BUILD_MARKER_ID, DEFAULT_REPO_ROOT, isSameOrDescendant, LEGACY_BUILD_MARKER_FILE, prepareOutDir, RELEASE_ASSET_PREFIX, validateShowcaseManifest } from '../../tools/build-pages.mjs';
import { assertSafeRepoRelativePath, collectDocs } from '../../tools/lib/pages-docs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/build-pages.mjs');
const REAL_MANIFEST = path.join(ROOT, 'site/data/showcase-manifest.json');

function makeSandbox(t, prefix = 'bm-pages-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}

function writeFiles(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(base, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function validManifest(override = {}) {
  return {
    schemaVersion: 1,
    releaseTag: 'pages-showcase-assets',
    items: [
      {
        id: 'sample-one',
        route: 'PathTrace',
        title_en: 'Sample One',
        title_zh: '样片一',
        summary_en: 'Open-source render sample.',
        summary_zh: '开源渲染样片。',
        command: 'node engine/offscreen/cli.mjs render films/demo/offscreen.mjs',
        resolution: '1280x720',
        fps: 24,
        duration_sec: 3,
        sha256: 'a'.repeat(64),
        video_url: `${RELEASE_ASSET_PREFIX}sample-one.mp4`,
        poster_url: `${RELEASE_ASSET_PREFIX}sample-one-poster.webp`,
        aigc: false,
        ...override,
      },
    ],
  };
}

function seedMinimalRepo(base) {
  writeFiles(base, {
    'README.md': '# Beiming Engine\n\nOpen-source procedural film engine.\n\n## Quickstart\n\nRun CLI.\n',
    'README.zh-CN.md': '# 北冥引擎\n\n开源程序化影视渲染引擎，提供四条渲染路线与自动化验收工具链，覆盖离线与实时出片全流程。\n\n## 快速开始\n\n运行命令。\n',
    'docs/SETUP.md': '# Setup\n\nInstall Node 24.\n',
    'docs/CLI.md': '# CLI\n\nCommand reference.\n',
    'docs/PLUGINS.md': '# Plugins\n\nPlugin interface.\n',
    'docs/creative-review/README.md': '# Creative Review\n\nReview workflow.\n',
    'routes/a-webgl/LOOKDEV.md': '# Route A Lookdev\n\nToon shaders.\n',
    'routes/b-native/LOOKDEV.md': '# Route B Lookdev\n\nNative shaders.\n',
    'routes/d-pathtrace/LOOKDEV.md': '# Route D Lookdev\n\nPath tracing.\n',
    'site/index.html': '<!doctype html><html lang="en"><head><link rel="stylesheet" href="css/app.css"></head><body><img src="assets/logo.svg" alt="logo"></body></html>\n',
    'site/css/app.css': 'body { color: #111; }\n',
    'site/assets/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
    'site/package.json': '{"name":"should-not-copy"}\n',
    'site/node_modules/pkg/index.js': 'export default 1;\n',
  });
  const manifestPath = path.join(base, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(validManifest(), null, 2), 'utf8');
  return {
    manifestPath,
    docGroups: [
      { id: 'overview', en: 'Overview', zh: '概览', files: ['README.md', 'README.zh-CN.md', 'docs/SETUP.md'] },
      { id: 'routes', en: 'Routes', zh: '路线', files: ['routes/a-webgl/LOOKDEV.md', 'routes/b-native/LOOKDEV.md', 'routes/d-pathtrace/LOOKDEV.md'] },
      { id: 'core', en: 'Core', zh: '核心', files: ['docs/CLI.md', 'docs/PLUGINS.md', 'docs/creative-review/README.md'] },
    ],
  };
}

test('E2E positive: real repo + real showcase-manifest.json builds clean SSOT docs & 4 showcase items', (t) => {
  const tmp = makeSandbox(t, 'bm-pages-e2e-');
  const outDir = path.join(tmp, 'site-out');
  const res = spawnSync(process.execPath, [CLI, '--manifest', REAL_MANIFEST, '--out', outDir], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `build-pages failed:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /\[build-pages\] OK/);

  const docs = JSON.parse(fs.readFileSync(path.join(outDir, 'data/docs.json'), 'utf8'));
  const showcase = JSON.parse(fs.readFileSync(path.join(outDir, 'data/showcase.json'), 'utf8'));
  const paths = new Set(docs.docs.map((d) => d.path));

  for (const req of ['README.md', 'README.zh-CN.md', 'docs/CLI.md', 'docs/creative-review/README.md', 'docs/PLUGINS.md', 'docs/SETUP.md']) {
    assert.ok(paths.has(req), `missing required SSOT doc: ${req}`);
  }
  const lookdevs = docs.docs.filter((d) => /^routes\/[^/]+\/LOOKDEV\.md$/.test(d.path));
  assert.ok(lookdevs.length >= 3, `expected >=3 LOOKDEV.md, got ${lookdevs.length}`);
  assert.equal(docs.docs.some((d) => d.path.startsWith('docs/cases/') || d.path.startsWith('docs/style-baselines/') || d.path === 'docs/rights/register.md'), false);
  assert.equal(showcase.items.length, 4);
  assert.deepEqual(
    showcase.items.map((x) => x.id),
    ['pathtrace-studio', 'toon-ink-beat', 'native-beiming-r3d', '2d-calibration-ring'],
  );
  const inkBeat = showcase.items.find((x) => x.id === 'toon-ink-beat');
  assert.match(inkBeat.command, /--out\s+\S+\.mp4/, 'toon-ink-beat command must include --out <file.mp4>');
  for (const item of showcase.items) {
    assert.doesNotMatch(item.command, /\([^)]*\)/, `showcase "${item.id}" command must not contain unescaped parenthetical notes`);
    assert.doesNotMatch(item.command, /\bBEIMING_ANGLE=vulkan\b/, `showcase "${item.id}" command must be cross-platform (no BEIMING_ANGLE=vulkan)`);
  }
  assert.equal(fs.existsSync(path.join(outDir, 'package.json')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'node_modules')), false);
  const marker = JSON.parse(fs.readFileSync(path.join(outDir, BUILD_MARKER_FILE), 'utf8'));
  assert.equal(marker.marker, BUILD_MARKER_ID);
  assert.equal(marker.schemaVersion, 1);
  assert.equal(marker.counts.showcase, 4);
  assert.ok(marker.counts.docs >= 30);
});

test('L2 negative 1: missing manifest & unknown CLI flag fail closed with non-zero exit', (t) => {
  const tmp = makeSandbox(t, 'bm-pages-neg1-');
  const outDir = path.join(tmp, 'out');
  const missing = spawnSync(process.execPath, [CLI, '--manifest', path.join(tmp, 'missing.json'), '--out', outDir], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Showcase manifest not found/);
  assert.equal(fs.existsSync(outDir), false, 'failed build must not leave output dir');

  const badFlag = spawnSync(process.execPath, [CLI, '--unknown-flag'], { cwd: DEFAULT_REPO_ROOT, encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
});

test('L2 negative 2: broken local HTML link & invalid poster/video URL fail closed', async (t) => {
  const tmp = makeSandbox(t, 'bm-pages-neg2-');
  const { manifestPath, docGroups } = seedMinimalRepo(tmp);
  fs.writeFileSync(
    path.join(tmp, 'site/index.html'),
    '<!doctype html><html><body><img src="assets/missing-poster.png"></body></html>\n',
    'utf8',
  );
  await assert.rejects(
    () => buildPages({ repoRoot: tmp, siteDir: path.join(tmp, 'site'), outDir: path.join(tmp, 'out'), manifestPath, docGroups }),
    /Broken local HTML links/,
  );

  assert.throws(() => validateShowcaseManifest(validManifest({ video_url: 'https://example.com/bad.mp4' })), /video_url/);
  assert.throws(() => validateShowcaseManifest(validManifest({ poster_url: '' })), /poster_url/);
});

test('L2 negative 3: public banned rules & --extra-banned-file synthetic denylist fail closed', async (t) => {
  const publicLeaks = [
    ['legacy-repo', 'https://github.com/cuiyucheng0104-afk/beiming-engine'],
    ['deleted-release', 'https://github.com/zz8011/beiming-engine/releases/tag/gt3rs-v6-2026.12'],
    ['upstream-codename', 'powered by RAEA runtime'],
    ['upstream-style-lib', 'derived from sy-style-100'],
  ];
  for (const [name, payload] of publicLeaks) {
    const tmp = makeSandbox(t, `bm-pages-leak-${name}-`);
    const { manifestPath, docGroups } = seedMinimalRepo(tmp);
    fs.writeFileSync(path.join(tmp, 'site/index.html'), `<!doctype html><html><body><p>${payload}</p></body></html>\n`, 'utf8');
    await assert.rejects(
      () => buildPages({ repoRoot: tmp, siteDir: path.join(tmp, 'site'), outDir: path.join(tmp, 'out'), manifestPath, docGroups }),
      /Compliance scan failed/,
      `expected leak "${name}" to fail closed`,
    );
  }

  const extTmp = makeSandbox(t, 'bm-pages-ext-');
  const { manifestPath, docGroups } = seedMinimalRepo(extTmp);
  const denylistPath = path.join(extTmp, 'extra-banned.txt');
  fs.writeFileSync(denylistPath, '# synthetic private denylist\nSYNTHETIC_CLIENT_ALPHA\n999 Example Road\nsynthetic-internal-node-01\n', 'utf8');
  for (const term of ['SYNTHETIC_CLIENT_ALPHA', '999 Example Road', 'synthetic-internal-node-01']) {
    fs.writeFileSync(path.join(extTmp, 'site/index.html'), `<!doctype html><html><body><p>${term}</p></body></html>\n`, 'utf8');
    await assert.rejects(
      () => buildPages({ repoRoot: extTmp, siteDir: path.join(extTmp, 'site'), outDir: path.join(extTmp, 'out'), manifestPath, docGroups, extraBannedFile: denylistPath }),
      /Compliance scan failed/,
      `expected synthetic extra-banned term "${term}" to fail closed`,
    );
  }
  await assert.rejects(
    () => buildPages({ repoRoot: extTmp, siteDir: path.join(extTmp, 'site'), outDir: path.join(extTmp, 'out'), manifestPath, docGroups, extraBannedFile: path.join(extTmp, 'missing.txt') }),
    /Failed to read extra banned file/,
  );
  const badJson = path.join(extTmp, 'bad.json');
  fs.writeFileSync(badJson, '[ "broken', 'utf8');
  await assert.rejects(
    () => buildPages({ repoRoot: extTmp, siteDir: path.join(extTmp, 'site'), outDir: path.join(extTmp, 'out'), manifestPath, docGroups, extraBannedFile: badJson }),
    /Corrupted JSON in extra banned file/,
  );
});

test('L2 negative 4: empty EN or ZH showcase copy or empty/missing bilingual SSOT doc fails closed', async (t) => {
  assert.throws(() => validateShowcaseManifest(validManifest({ title_en: '   ' })), /title_en/);
  assert.throws(() => validateShowcaseManifest(validManifest({ summary_zh: '' })), /summary_zh/);
  for (const badAigc of [undefined, null, 'true', 1]) {
    assert.throws(() => validateShowcaseManifest(validManifest({ aigc: badAigc })), /invalid aigc/);
  }

  const tmp = makeSandbox(t, 'bm-pages-neg4-');
  const { manifestPath, docGroups } = seedMinimalRepo(tmp);
  fs.writeFileSync(path.join(tmp, 'README.zh-CN.md'), '   \n', 'utf8');
  await assert.rejects(
    () => buildPages({ repoRoot: tmp, siteDir: path.join(tmp, 'site'), outDir: path.join(tmp, 'out'), manifestPath, docGroups }),
    /Empty SSOT doc rejected/,
  );
});

test('L2 negative 5: forbidden docs (docs/cases, docs/style-baselines, docs/rights/register.md) are rejected', (t) => {
  const tmp = makeSandbox(t, 'bm-pages-neg5-');
  writeFiles(tmp, {
    'docs/cases/secret/README.md': '# Secret\n',
    'docs/style-baselines/base.md': '# Base\n',
    'docs/rights/register.md': '# Register\n',
  });
  for (const forbidden of ['docs/cases/secret/README.md', 'docs/style-baselines/base.md', 'docs/rights/register.md']) {
    assert.throws(() => assertSafeRepoRelativePath(tmp, forbidden), /Forbidden doc path rejected/);
    assert.throws(
      () => collectDocs(tmp, { groups: [{ id: 'bad', en: 'Bad', zh: '坏', files: [forbidden] }] }),
      /Forbidden doc path rejected/,
    );
  }
});

test('L2 negative 6: path escape (..) and symlink escape in docs or site source fail closed', async (t) => {
  const tmp = makeSandbox(t, 'bm-pages-neg6-');
  const { manifestPath, docGroups } = seedMinimalRepo(tmp);
  const outside = path.join(tmp, 'outside.md');
  fs.writeFileSync(outside, '# Outside\n', 'utf8');

  assert.throws(() => assertSafeRepoRelativePath(tmp, '../outside.md'), /Path escape rejected/);

  const docLink = path.join(tmp, 'docs/escaped.md');
  fs.symlinkSync(outside, docLink);
  assert.throws(() => assertSafeRepoRelativePath(tmp, 'docs/escaped.md'), /Symlink rejected/);

  const siteLink = path.join(tmp, 'site/assets/escape.txt');
  fs.symlinkSync(outside, siteLink);
  await assert.rejects(
    () => buildPages({ repoRoot: tmp, siteDir: path.join(tmp, 'site'), outDir: path.join(tmp, 'out'), manifestPath, docGroups }),
    /Symlink rejected/,
  );
});

test('L2 negative 7: corrupted showcase manifest JSON fails closed via CLI', (t) => {
  const tmp = makeSandbox(t, 'bm-pages-neg7-');
  const badJson = path.join(tmp, 'broken-manifest.json');
  fs.writeFileSync(badJson, '{ "items": [ INVALID JSON ', 'utf8');
  const res = spawnSync(process.execPath, [CLI, '--manifest', badJson, '--out', path.join(tmp, 'out')], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Corrupted showcase manifest JSON/);
});

test('L2 negative 8: prepareOutDir refuses unrelated non-empty dir (preserving important.txt) and protected source dirs', (t) => {
  const unrelated = makeSandbox(t, 'bm-pages-protect-');
  const important = path.join(unrelated, 'important.txt');
  fs.writeFileSync(important, 'DO NOT DELETE\n', 'utf8');

  const res = spawnSync(process.execPath, [CLI, '--manifest', REAL_MANIFEST, '--out', unrelated], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0, 'must fail closed on unrelated non-empty outDir');
  assert.match(res.stderr, /Refusing to overwrite non-empty directory/);
  assert.equal(fs.readFileSync(important, 'utf8'), 'DO NOT DELETE\n', 'important.txt must remain intact');

  assert.throws(() => prepareOutDir(DEFAULT_REPO_ROOT, { repoRoot: DEFAULT_REPO_ROOT }), /Refusing protected output directory/);
  assert.throws(() => prepareOutDir(path.join(DEFAULT_REPO_ROOT, 'site'), { repoRoot: DEFAULT_REPO_ROOT }), /Refusing protected/);
  assert.throws(() => prepareOutDir(path.join(DEFAULT_REPO_ROOT, 'docs'), { repoRoot: DEFAULT_REPO_ROOT }), /Refusing protected source directory/);
});

test('L2 migration & negative 9: valid legacy .site-build.json migrates cleanly; invalid/building .site-build.json fails closed', (t) => {
  const legacyOk = makeSandbox(t, 'bm-pages-legacy-ok-');
  fs.writeFileSync(path.join(legacyOk, LEGACY_BUILD_MARKER_FILE), JSON.stringify({ counts: { all: 131 }, previews: 'none' }), 'utf8');
  fs.writeFileSync(path.join(legacyOk, 'stale.txt'), 'old\n', 'utf8');
  const okRes = spawnSync(process.execPath, [CLI, '--manifest', REAL_MANIFEST, '--out', legacyOk], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(okRes.status, 0, `legacy migration failed:\n${okRes.stdout}\n${okRes.stderr}`);
  assert.equal(fs.existsSync(path.join(legacyOk, BUILD_MARKER_FILE)), true);
  assert.equal(fs.existsSync(path.join(legacyOk, 'stale.txt')), false);

  const legacyBad = makeSandbox(t, 'bm-pages-legacy-bad-');
  const important = path.join(legacyBad, 'important.txt');
  fs.writeFileSync(path.join(legacyBad, LEGACY_BUILD_MARKER_FILE), JSON.stringify({ status: 'building' }), 'utf8');
  fs.writeFileSync(important, 'KEEP ME\n', 'utf8');
  const badRes = spawnSync(process.execPath, [CLI, '--manifest', REAL_MANIFEST, '--out', legacyBad], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /Refusing to overwrite non-empty directory/);
  assert.equal(fs.readFileSync(important, 'utf8'), 'KEEP ME\n');
});

test('L2 cross-drive & win32 guard 10: path.win32 allows C: temp vs D: repo and rejects same-drive ancestors/protected dirs', () => {
  const winRepo = path.win32.join('D:\\', 'a', 'beiming-engine', 'beiming-engine');
  const winTemp = path.win32.join('C:\\', 'Temp', 'RUNNER~1', 'AppData', 'Local', 'Temp', 'bm-pages-out');
  const winHome = path.win32.join('C:\\', 'Temp', 'runneradmin');
  const winOpts = {
    repoRoot: winRepo,
    siteDir: path.win32.join(winRepo, 'site'),
    homeDir: winHome,
    pathImpl: path.win32,
  };
  assert.equal(isSameOrDescendant(winTemp, winOpts.repoRoot, path.win32), false);
  assert.equal(assertSafeOutPath(winTemp, winOpts), winTemp);
  assert.equal(assertSafeOutPath('D:\\a\\beiming-engine-other', winOpts), 'D:\\a\\beiming-engine-other');
  assert.equal(assertSafeOutPath('D:\\a\\beiming-engine\\beiming-engine\\out\\site', winOpts), 'D:\\a\\beiming-engine\\beiming-engine\\out\\site');

  for (const blocked of [
    'D:\\',
    'D:\\a',
    'D:\\a\\beiming-engine',
    'd:\\a\\beiming-engine',
    winHome,
    winRepo,
    path.win32.join(winRepo, 'site'),
  ]) {
    assert.throws(() => assertSafeOutPath(blocked, winOpts), /Refusing protected/, `expected blocked win32 path: ${blocked}`);
  }
});
