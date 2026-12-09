// 打包干跑与离线空白目录 5-MCP 冒烟门禁单测（Stage 4 / T4.2c）。
// 覆盖：CLI 契约、打包白名单/泄露纯函数、幻影依赖与禁止目录 Fail-Closed、
// pack-clean 微型仓库端到端全绿，以及 Windows npm 命令解析路径与零 shell 回归。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXPECTED_MCP_VERBS, findNodeModulesInAncestors, resolveNpmCliJs, smokePackedPackages, validatePackedFiles } from '../../tools/smoke-packed-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/smoke-packed-packages.mjs');
// 包内 MCP 入口（包相对路径，正斜杠与 npm pack 清单一致；测试微型仓库也按此结构落盘）。
const MCP_ENTRY = path.posix.join('core', 'api', 'mcp.mjs');

function runTool(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
}

/** 落盘一个只含 core/api/mcp.mjs 的洁净微包（5 动词 MCP 可引导），返回仓库目录。 */
function writeCleanMcpRepo(parentDir, name) {
  const repo = path.join(parentDir, name);
  mkdirSync(path.join(repo, 'core', 'api'), { recursive: true });
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: `beiming-${name}-test`,
    version: '0.0.1',
    type: 'module',
    files: ['core/**/*.mjs'],
  }, null, 2));
  const fakeTools = EXPECTED_MCP_VERBS.map((verb) => ({ name: verb }));
  writeFileSync(path.join(repo, MCP_ENTRY), [
    `const TOOLS = ${JSON.stringify(fakeTools)};`,
    'export function createMcpServer() {',
    '  return {',
    '    tools: TOOLS,',
    '    handleMessage: async (msg) => {',
    "      if (msg.method === 'initialize') return { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } };",
    "      if (msg.method === 'tools/list') return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };",
    "      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool: ' + String(msg.params && msg.params.name) } };",
    '    },',
    '  };',
    '}',
    '',
  ].join('\n'));
  return repo;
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
  const res = validatePackedFiles(['package.json', MCP_ENTRY, ...forbiddenSamples]);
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

test('validatePackedFiles 拒绝非 MIT 的 packages/forma/ 子树进入 MIT 打包审计', () => {
  const res = validatePackedFiles(['package.json', MCP_ENTRY, 'packages/forma/package.json', 'packages/forma/LICENSE']);
  assert.equal(res.ok, false);
  assert.ok(res.violations.length > 0, JSON.stringify(res.violations, null, 2));
  for (const v of res.violations) {
    assert.equal(v.rule, 'forbidden-prefix', JSON.stringify(v));
    assert.match(v.file, /^packages\/forma\//, JSON.stringify(v));
  }
});

test('findNodeModulesInAncestors 沿完整祖先链 Fail-Closed 识别 node_modules', () => {
  const base = path.join(tmpdir(), 'bm-ancestor-probe');
  const start = path.join(base, 'a', 'b', 'c');
  const hitAt = path.join(base, 'a');
  const hit = findNodeModulesInAncestors(start, {
    exists: (p) => p === path.join(hitAt, 'node_modules'),
  });
  assert.equal(hit, hitAt);
  assert.equal(findNodeModulesInAncestors(start, { exists: () => false }), null);
});

test('负例：微型包引入幻影依赖或打包 cases/ 时 Fail-Closed 拦截并彻底清理临时目录', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bm-pack-neg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 1. 幻影依赖
  const phantomRepo = path.join(base, 'phantom');
  mkdirSync(path.join(phantomRepo, 'core', 'api'), { recursive: true });
  writeFileSync(path.join(phantomRepo, 'package.json'), JSON.stringify({
    name: 'beiming-phantom-test',
    version: '0.0.1',
    type: 'module',
    files: ['core/**/*.mjs'],
  }, null, 2));
  writeFileSync(path.join(phantomRepo, MCP_ENTRY), "import 'nonexistent-phantom-dep-xyz';\nexport const createMcpServer = () => null;\n");
  let seenTmpA = null;
  assert.throws(
    () => smokePackedPackages({ root: phantomRepo, smokeModules: [MCP_ENTRY], onTempDir: (d) => { seenTmpA = d; } }),
    (err) => err?.code === 'contract.phantom-dependency',
  );
  assert.ok(seenTmpA && !existsSync(seenTmpA), '幻影依赖失败后也必须清理 /tmp/bm-smoke-* 目录');

  // 2. 禁止目录 cases/ 被误打进包
  const leakRepo = path.join(base, 'leak');
  mkdirSync(path.join(leakRepo, 'core', 'api'), { recursive: true });
  mkdirSync(path.join(leakRepo, 'cases'), { recursive: true });
  writeFileSync(path.join(leakRepo, 'package.json'), JSON.stringify({
    name: 'beiming-leak-test',
    version: '0.0.1',
    type: 'module',
    files: ['core/**/*.mjs', 'cases/**/*'],
  }, null, 2));
  writeFileSync(path.join(leakRepo, MCP_ENTRY), 'export const createMcpServer = () => null;\n');
  writeFileSync(path.join(leakRepo, 'cases/demo.txt'), 'not allowed in tarball\n');
  let seenTmpB = null;
  assert.throws(
    () => smokePackedPackages({ root: leakRepo, smokeModules: [MCP_ENTRY], onTempDir: (d) => { seenTmpB = d; } }),
    (err) => err?.code === 'contract.pack-forbidden-files',
  );
  assert.ok(seenTmpB && !existsSync(seenTmpB), '白名单拦截失败后也必须清理 /tmp/bm-smoke-* 目录');
});

test('正例：pack-clean 微型仓库端到端全绿（显式 smokeModules，零幻影依赖、5 动词 MCP 可引导、临时目录清理）', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bm-pack-pos-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = writeCleanMcpRepo(base, 'explicit');

  let seenTmp = null;
  const res = smokePackedPackages({ root: repo, smokeModules: [MCP_ENTRY], onTempDir: (d) => { seenTmp = d; } });
  assert.equal(res.forbiddenCount, 0);
  assert.equal(res.zeroPhantomDeps, true);
  assert.equal(res.unknownToolRejected, true);
  assert.deepEqual(res.verifiedVerbs, [...EXPECTED_MCP_VERBS]);
  assert.equal(res.tempDirCleaned, true);
  assert.ok(seenTmp && !existsSync(seenTmp), '成功后也必须清理 /tmp/bm-smoke-* 目录');
});

test('正例：默认 smokeModules（不显式传）下洁净微包含 core/api/mcp.mjs 即通过，不误报 contract.pack-missing-entry', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bm-pack-def-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = writeCleanMcpRepo(base, 'defaults');

  let seenTmp = null;
  const res = smokePackedPackages({ root: repo, onTempDir: (d) => { seenTmp = d; } });
  assert.equal(res.forbiddenCount, 0);
  assert.equal(res.zeroPhantomDeps, true);
  assert.deepEqual(res.verifiedVerbs, [...EXPECTED_MCP_VERBS]);
  assert.ok(res.loadedModules.includes(MCP_ENTRY), JSON.stringify(res.loadedModules));
  assert.equal(res.tempDirCleaned, true);
  assert.ok(seenTmp && !existsSync(seenTmp), '成功后也必须清理 /tmp/bm-smoke-* 目录');
});

test('Windows npm 命令解析：经 process.execPath 直跑 npm-cli.js，绝不回落 npm.cmd / shell', () => {
  const winDrive = ['C', ':'].join('');
  const winNode = path.win32.join(winDrive, 'Program Files', 'nodejs', 'node.exe');
  const bundledCli = path.win32.join(path.win32.dirname(winNode), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const customCli = path.win32.join(winDrive, 'tools', 'npm', 'npm-cli.js');
  const pnpmCli = path.win32.join(winDrive, 'tools', 'pnpm.cjs');

  // 1. npm_execpath 优先
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: { npm_execpath: customCli }, exists: (p) => p === customCli }),
    customCli,
  );
  // 2. 无 npm_execpath 时安全解析随 Node 捆绑的 npm-cli.js（而非 npm.cmd）
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: {}, exists: (p) => p === bundledCli }),
    bundledCli,
  );
  // 3. npm_execpath 指向非 npm-cli.js（如 pnpm.cjs）时忽略，回落捆绑路径
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: { npm_execpath: pnpmCli }, exists: (p) => p === bundledCli }),
    bundledCli,
  );
  // 4. 全找不到时返回 null（由调用方报错），而不是回落 shell / npm.cmd
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: {}, exists: () => false }),
    null,
  );
});

test('零 shell / 零裸 npm.cmd 回归：工具源码只经 process.execPath + npm-cli.js 启动 npm', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.doesNotMatch(src, /shell\s*:/i, '工具源码严禁出现 shell: 选项');
  assert.doesNotMatch(src, /npm\.cmd/i, '工具源码严禁直接引用 npm.cmd');
  assert.match(src, /process\.execPath/, '必须经 process.execPath 启动子进程');
  assert.match(src, /npm-cli\.js/, '必须解析 npm-cli.js 路径');
});
