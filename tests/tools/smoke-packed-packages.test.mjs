// 打包干跑与离线空白目录 8-MCP 冒烟门禁单测（Stage 4 / T4.2c）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXPECTED_MCP_VERBS, smokePackedPackages, validatePackedFiles } from '../../tools/smoke-packed-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/smoke-packed-packages.mjs');

function runTool(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
}

test('CLI 契约：--help 退出 0；未知选项退出 2 并返回合法 C2 JSON 信封', () => {
  const help = runTool(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);

  const bad = runTool(['--no-such-flag', '--json']);
  assert.equal(bad.status, 2, bad.stderr);
  const env = JSON.parse(bad.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, false);
  assert.equal(env.exitCode, 2);
  assert.equal(env.error.code, 'usage.unknown-option');
});

test('validatePackedFiles 严厉拦截 cases/films/site/out/.git/raea/非MIT/测试文件与宿主机路径泄露', (t) => {
  const forbiddenSamples = [
    'cases/catalog.json',
    'films/du/film.json',
    'site/index.html',
    'out/video.mp4',
    '.git/HEAD',
    '.kb/notes.md',
    'packages/raea/Cargo.toml',
    'LICENSES/LicenseRef-AllRightsReserved.txt',
    'core/kernel/sample.test.mjs',
    'core/kernel/__bench__/perf.bench.mjs',
  ];
  const res = validatePackedFiles(['package.json', 'core/api/contract.mjs', ...forbiddenSamples]);
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, forbiddenSamples.length, JSON.stringify(res.violations, null, 2));

  const dir = mkdtempSync(path.join(tmpdir(), 'bm-pack-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'core'), { recursive: true });
  const fakeHost = `${'/'}Users${'/'}alice${'/'}secret`;
  const fakeFsl = `${'FSL'}-1.1`;
  writeFileSync(path.join(dir, 'core/leak.mjs'), `export const a = "${fakeHost}"; export const b = "${fakeFsl}";\n`);
  const leakRes = validatePackedFiles(['core/leak.mjs'], { extractPackageDir: dir });
  assert.equal(leakRes.ok, false);
  assert.ok(leakRes.violations.some((v) => v.rule === 'host-path'), JSON.stringify(leakRes.violations));
  assert.ok(leakRes.violations.some((v) => v.rule === 'non-mit-license'), JSON.stringify(leakRes.violations));
});

test('负例：微型包引入幻影依赖或打包 cases/ 时 Fail-Closed 拦截并彻底清理临时目录', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bm-pack-neg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 1. 幻影依赖
  const phantomRepo = path.join(base, 'phantom');
  mkdirSync(path.join(phantomRepo, 'core/api'), { recursive: true });
  writeFileSync(path.join(phantomRepo, 'package.json'), JSON.stringify({
    name: 'beiming-phantom-test',
    version: '0.0.1',
    type: 'module',
    files: ['core/**/*.mjs'],
  }, null, 2));
  writeFileSync(path.join(phantomRepo, 'core/api/contract.mjs'), `export const CONTRACT_VERB_NAMES = ${JSON.stringify(EXPECTED_MCP_VERBS)};\n`);
  writeFileSync(path.join(phantomRepo, 'core/api/mcp.mjs'), "import 'nonexistent-phantom-dep-xyz';\nexport const createV4McpServer = () => null;\n");
  let seenTmpA = null;
  assert.throws(
    () => smokePackedPackages({ root: phantomRepo, smokeModules: ['core/api/contract.mjs', 'core/api/mcp.mjs'], onTempDir: (d) => { seenTmpA = d; } }),
    (err) => err?.code === 'contract.phantom-dependency',
  );
  assert.ok(seenTmpA && !existsSync(seenTmpA), '幻影依赖失败后也必须清理 /tmp/bm-smoke-* 目录');

  // 2. 禁止目录 cases/ 被误打进包
  const leakRepo = path.join(base, 'leak');
  mkdirSync(path.join(leakRepo, 'core/api'), { recursive: true });
  mkdirSync(path.join(leakRepo, 'cases'), { recursive: true });
  writeFileSync(path.join(leakRepo, 'package.json'), JSON.stringify({
    name: 'beiming-leak-test',
    version: '0.0.1',
    type: 'module',
    files: ['core/**/*.mjs', 'cases/**/*'],
  }, null, 2));
  writeFileSync(path.join(leakRepo, 'core/api/contract.mjs'), `export const CONTRACT_VERB_NAMES = ${JSON.stringify(EXPECTED_MCP_VERBS)};\n`);
  writeFileSync(path.join(leakRepo, 'core/api/mcp.mjs'), 'export const createV4McpServer = () => null;\n');
  writeFileSync(path.join(leakRepo, 'cases/demo.txt'), 'not allowed in tarball\n');
  let seenTmpB = null;
  assert.throws(
    () => smokePackedPackages({ root: leakRepo, smokeModules: ['core/api/contract.mjs', 'core/api/mcp.mjs'], onTempDir: (d) => { seenTmpB = d; } }),
    (err) => err?.code === 'contract.pack-forbidden-files',
  );
  assert.ok(seenTmpB && !existsSync(seenTmpB), '白名单拦截失败后也必须清理 /tmp/bm-smoke-* 目录');
});

test('真实仓库端到端：npm pack 干跑 + 独立空白目录零幻影依赖 8-MCP 冒烟通过且零残留', () => {
  const beforeTgz = readdirSync(ROOT).filter((n) => n.endsWith('.tgz'));
  const run = runTool(['--json']);
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  const env = JSON.parse(run.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, true);
  assert.equal(env.exitCode, 0);
  assert.equal(env.data.forbiddenCount, 0);
  assert.equal(env.data.zeroPhantomDeps, true);
  assert.equal(env.data.capabilitiesOk, true);
  assert.equal(env.data.approvalRejected, true);
  assert.equal(env.data.tempDirCleaned, true);
  assert.deepEqual(env.data.verifiedVerbs, [...EXPECTED_MCP_VERBS]);
  assert.ok(env.data.packedFileCount >= 50, `unexpected packedFileCount=${env.data.packedFileCount}`);

  const afterTgz = readdirSync(ROOT).filter((n) => n.endsWith('.tgz'));
  assert.deepEqual(afterTgz, beforeTgz, '仓库根目录不得残留 .tgz 打包文件');
});
