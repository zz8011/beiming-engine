// 打包干跑与离线空白目录八动词 MCP 冒烟门禁单测。
// 覆盖：CLI 契约、打包白名单/许可真值/泄露纯函数、路径与隔离绕过 Fail-Closed、pack-clean 微型仓库端到端全绿，
// 以及 Windows npm 命令解析路径与零 shell 回归。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { licenseIds, parseReuseToml } from '../../tools/compliance/lib/reuse.mjs';
import {
  EXPECTED_MCP_VERBS,
  INSTALL_SMOKE_PART_PHASES,
  INSTALL_SMOKE_PARTS,
  INSTALL_SMOKE_PHASES,
  findNodeModulesInAncestors,
  resolveInstallSmokePart,
  resolveNpmCliJs,
  smokePackedPackages,
  validatePackedFiles,
} from '../../tools/smoke-packed-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/smoke-packed-packages.mjs');
// 包内 MCP 入口（包相对路径，正斜杠与 npm pack 清单一致；测试微型仓库也按此结构落盘）。
const MCP_ENTRY = path.posix.join('core', 'api', 'mcp.mjs');

function runTool(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
}

function tempBase(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 生成 MCP 入口源码：server.tools 与 wire tools/list 可分别配置，prelude 为 import 时的副作用。 */
function mcpSource({ server = EXPECTED_MCP_VERBS, wire = EXPECTED_MCP_VERBS, prelude = '' } = {}) {
  return [
    prelude,
    `const SERVER = ${JSON.stringify(server.map((name) => ({ name })))};`,
    `const WIRE = ${JSON.stringify(wire.map((name) => ({ name })))};`,
    'export function createV4McpServer() {',
    '  return {',
    '    tools: SERVER,',
    '    handleMessage: async (msg) => {',
    "      if (msg.method === 'initialize') return { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } };",
    "      if (msg.method === 'tools/list') return { jsonrpc: '2.0', id: msg.id, result: { tools: WIRE } };",
    "      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool' } };",
    '    },',
    '  };',
    '}',
    '',
  ].join('\n');
}

/** 落盘微型包仓库：package.json（files 白名单）、REUSE.toml（兜底 MIT）与指定的 core/api/mcp.mjs。 */
function writeRepo(parentDir, name, { mcp = mcpSource(), files = ['core/**/*.mjs'] } = {}) {
  const repo = path.join(parentDir, name);
  mkdirSync(path.join(repo, 'core', 'api'), { recursive: true });
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: `beiming-${name}-test`,
    version: '0.0.1',
    type: 'module',
    files,
  }, null, 2));
  writeFileSync(path.join(repo, 'REUSE.toml'), 'version = 1\n\n[[annotations]]\npath = "**"\nprecedence = "closest"\nSPDX-FileCopyrightText = "test"\nSPDX-License-Identifier = "MIT"\n');
  writeFileSync(path.join(repo, MCP_ENTRY), mcp);
  return repo;
}

/** 跑一次端到端冒烟；smokeModules 传 null 时用默认清单。 */
function runSmoke(root, smokeModules = [MCP_ENTRY]) {
  let workDir = null;
  try {
    return { result: smokePackedPackages({ root, smokeModules, onTempDir: (d) => { workDir = d; } }), workDir };
  } catch (error) {
    return { error, workDir };
  }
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

test('validatePackedFiles 严厉拦截 cases/films/site/out/.git/r3d/非宽松许可/测试文件与宿主机路径泄露', (t) => {
  const forbiddenSamples = [
    'cases/catalog.json',
    'films/du/film.json',
    'site/index.html',
    'out/video.mp4',
    '.git/HEAD',
    '.kb/notes.md',
    'packages/r3d/Cargo.toml',
    'LICENSES/LicenseRef-AllRightsReserved.txt',
    'core/kernel/sample.test.mjs',
    'core/kernel/__bench__/perf.bench.mjs',
    'engine/audio/test_mix.py',
  ];
  const res = validatePackedFiles(['package.json', MCP_ENTRY, ...forbiddenSamples]);
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, forbiddenSamples.length, JSON.stringify(res.violations, null, 2));
  // packages/r3d 不靠目录名拦，靠 REUSE.toml 登记的源码可得许可
  assert.equal(res.violations.find((v) => v.file === 'packages/r3d/Cargo.toml')?.rule, 'rights-reserved');

  const dir = tempBase(t, 'bm-pack-audit-');
  mkdirSync(path.join(dir, 'core'), { recursive: true });
  const fakeHost = `${'/'}Users${'/'}alice${'/'}secret`;
  const fakeFsl = `${'FSL'}-1.1-ALv2`;
  writeFileSync(path.join(dir, 'core/leak.mjs'), `export const a = "${fakeHost}"; export const b = "${fakeFsl}";\n`);
  const leakRes = validatePackedFiles(['core/leak.mjs'], { extractPackageDir: dir });
  assert.equal(leakRes.ok, false);
  assert.ok(leakRes.violations.some((v) => v.rule === 'host-path'), JSON.stringify(leakRes.violations));
  // 登记表如实写的标准许可名不算泄露，只有宿主机路径命中
  assert.deepEqual(leakRes.violations.map((v) => v.rule), ['host-path'], JSON.stringify(leakRes.violations));
});

test('validatePackedFiles 放行已归 MIT 的 beiming-for3D 运行时四目录，拦截 crates/tests 与非 MIT 顶层文件', () => {
  const allowed = validatePackedFiles([
    'package.json',
    MCP_ENTRY,
    'packages/for3d/bin/beiming-for3d.mjs',
    'packages/for3d/lib/index.mjs',
    'packages/for3d/wasm/beiming-for3d.wasm',
    'packages/for3d/grammar/beiming-for3d_pipe.gbnf',
  ]);
  assert.equal(allowed.ok, true, JSON.stringify(allowed.violations, null, 2));

  const res = validatePackedFiles([
    'package.json',
    MCP_ENTRY,
    'packages/for3d/crates/beiming-for3d-core/src/lib.rs',
    'packages/for3d/tests/npm_smoke.mjs',
    'packages/for3d/package.json',
    'packages/for3d/LICENSE',
  ]);
  assert.equal(res.ok, false);
  assert.equal(res.violations.find((v) => v.file === 'packages/for3d/crates/beiming-for3d-core/src/lib.rs')?.rule, 'forbidden-prefix');
  assert.equal(res.violations.find((v) => v.file === 'packages/for3d/tests/npm_smoke.mjs')?.rule, 'forbidden-prefix');
  assert.equal(res.violations.find((v) => v.file === 'packages/for3d/package.json')?.rule, 'rights-reserved');
  assert.equal(res.violations.find((v) => v.file === 'packages/for3d/LICENSE')?.rule, 'rights-reserved');
});

test('validatePackedFiles 以 REUSE.toml 为单源真值：保留权利 / 源码可得 / 归档路径全部拦截，MIT 例外放行', (t) => {
  const PERMISSIVE = ['MIT', 'OFL-1.1', 'CC0-1.0', 'CC-BY-4.0'];
  const rules = new Map();
  for (const ann of parseReuseToml(readFileSync(path.join(ROOT, 'REUSE.toml'), 'utf8')).annotations) {
    const reserved = ann.license.flatMap(licenseIds).some((id) => !PERMISSIVE.includes(id));
    for (const glob of ann.path) {
      rules.delete(glob);
      rules.set(glob, reserved);
    }
  }
  const reservedGlobs = [...rules].filter(([, reserved]) => reserved).map(([glob]) => glob);
  assert.ok(reservedGlobs.length >= 9, `保留 glob 只有 ${reservedGlobs.length} 个`);
  t.diagnostic(`REUSE 保留 glob 分母：${reservedGlobs.length}`);
  const samples = reservedGlobs.map((glob) => glob.replaceAll('**', 'x').replaceAll('*', 'x'));
  const res = validatePackedFiles(samples);
  const hit = new Set(res.violations.map((v) => v.file));
  assert.deepEqual(samples.filter((rel) => !hit.has(rel)), [], '每个保留 glob 的样本路径都必须被拦截');
  // 前缀拦不住的四个保留子树，必须落在 rights-reserved 规则上
  for (const sample of [
    'assets/plates/paper.png',
    'MEDIA/clip.mp4',
    'ASSETS/plates/paper.png',
    'Docs/R3d/Media/a.png',
    'media/clip.mp4',
    'docs/r3d/media/a.png',
    'docs/cases/gt3rs-provoke-v6/images/a.jpg',
  ]) {
    assert.ok(validatePackedFiles([sample]).violations.some((v) => v.rule === 'rights-reserved'), sample);
  }
  // MIT 例外与宽松许可放行
  assert.deepEqual(
    validatePackedFiles(['package.json', 'assets/plates/plates.json', 'fonts/NotoSansSC-x.woff2', 'core/kernel/index.mjs']),
    { ok: true, violations: [], fileCount: 4 },
  );
});

test('validatePackedFiles 拒绝对抗路径：NUL、盘符、绝对路径、空段、. / .. 段、嵌套 node_modules / .git 与大小写变体', () => {
  const drive = ['C', ':'].join('');
  const adversarial = [
    `core/${'\0'}/evil.mjs`,
    `${drive}/npm-cli.js`,
    '/etc/passwd',
    'core//api/mcp.mjs',
    './core/api/mcp.mjs',
    'core/./api/mcp.mjs',
    'core/../core/api/mcp.mjs',
    'core/..\\core/api/mcp.mjs',
    'core/node_modules/fake-phantom-pkg/index.js',
    'Core/Node_Modules/fake/index.js',
    'core/node_modules./fake/index.js',
    'core/.git/config',
    'CORE/.GIT/config',
    'CASES/catalog.json',
    'Packages/For3d/package.json',
    '.NPMRC',
    'cases./foo.txt',
    'packages/for3d /x.js',
    '.npmrc.',
    '',
    null,
    7,
  ];
  const res = validatePackedFiles(adversarial);
  assert.equal(res.ok, false);
  const expectRel = (raw) => (typeof raw === 'string' ? raw.replaceAll('\\', '/') : String(raw));
  const missed = adversarial.filter((raw) => !res.violations.some((v) => v.file === expectRel(raw)));
  assert.deepEqual(missed, [], `以下对抗路径未被拦截：${JSON.stringify(missed)}`);
  assert.ok(res.violations.some((v) => v.rule === 'forbidden-segment' && v.file === 'core/node_modules/fake-phantom-pkg/index.js'), JSON.stringify(res.violations));
  assert.ok(res.violations.some((v) => v.rule === 'forbidden-segment' && v.file === 'Core/Node_Modules/fake/index.js'), '嵌套 node_modules 大小写无关');
});

test('findNodeModulesInAncestors 沿完整祖先链 Fail-Closed 识别 node_modules（含经符号链接的真实路径链）', (t) => {
  const base = tempBase(t, 'bm-ancestor-probe');
  const start = path.join(base, 'a', 'b', 'c');
  const hitAt = path.join(base, 'a');
  const hit = findNodeModulesInAncestors(start, {
    exists: (p) => p === path.join(hitAt, 'node_modules'),
  });
  assert.equal(hit, hitAt);
  assert.equal(findNodeModulesInAncestors(start, { exists: () => false }), null);

  const realBase = path.join(base, 'realbase');
  mkdirSync(path.join(realBase, 'deep', 'real', 'a', 'b'), { recursive: true });
  mkdirSync(path.join(realBase, 'deep', 'node_modules'));
  symlinkSync(path.join(realBase, 'deep', 'real'), path.join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const viaLink = findNodeModulesInAncestors(path.join(base, 'link', 'a', 'b'));
  assert.equal(viaLink, realpathSync(path.join(realBase, 'deep')), '字面路径没有 node_modules 时仍应沿 realpath 链命中');
});

test('负例：微型包引入幻影依赖或打包 cases/ 时 Fail-Closed 拦截并彻底清理临时目录', (t) => {
  const base = tempBase(t, 'bm-pack-neg-');

  const phantomRepo = writeRepo(base, 'phantom', { mcp: "import 'nonexistent-phantom-dep-xyz';\nexport const createV4McpServer = () => null;\n" });
  let seenTmpA = null;
  assert.throws(
    () => smokePackedPackages({ root: phantomRepo, smokeModules: [MCP_ENTRY], onTempDir: (d) => { seenTmpA = d; } }),
    (err) => err?.code === 'contract.phantom-dependency',
  );
  assert.ok(seenTmpA && !existsSync(seenTmpA), '幻影依赖失败后也必须清理 /tmp/bm-smoke-* 目录');

  const leakRepo = writeRepo(base, 'leak', { files: ['core/**/*.mjs', 'cases/**/*'] });
  mkdirSync(path.join(leakRepo, 'cases'), { recursive: true });
  writeFileSync(path.join(leakRepo, 'cases/demo.txt'), 'not allowed in tarball\n');
  let seenTmpB = null;
  assert.throws(
    () => smokePackedPackages({ root: leakRepo, smokeModules: [MCP_ENTRY], onTempDir: (d) => { seenTmpB = d; } }),
    (err) => err?.code === 'contract.pack-forbidden-files',
  );
  assert.ok(seenTmpB && !existsSync(seenTmpB), '白名单拦截失败后也必须清理 /tmp/bm-smoke-* 目录');
});

test('正例：pack-clean 微型仓库端到端全绿（显式 smokeModules，零幻影依赖、八动词 MCP 可引导、临时目录清理）', (t) => {
  const base = tempBase(t, 'bm-pack-pos-');
  const repo = writeRepo(base, 'explicit');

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
  const base = tempBase(t, 'bm-pack-def-');
  const repo = writeRepo(base, 'defaults');

  let seenTmp = null;
  const res = smokePackedPackages({ root: repo, onTempDir: (d) => { seenTmp = d; } });
  assert.equal(res.forbiddenCount, 0);
  assert.equal(res.zeroPhantomDeps, true);
  assert.deepEqual(res.verifiedVerbs, [...EXPECTED_MCP_VERBS]);
  assert.ok(res.loadedModules.includes(MCP_ENTRY), JSON.stringify(res.loadedModules));
  assert.equal(res.tempDirCleaned, true);
  assert.ok(seenTmp && !existsSync(seenTmp), '成功后也必须清理 /tmp/bm-smoke-* 目录');
});

test('负例：八动词 MCP 的 server.tools 或 wire tools/list 重复 / 缺 / 多动词时 Fail-Closed', (t) => {
  const base = tempBase(t, 'bm-pack-verbs-');
  const dup = Array(EXPECTED_MCP_VERBS.length).fill('compile');
  const cases = [
    ['wireDup', { wire: dup }],
    ['serverDup', { server: dup }],
    ['wireMissing', { wire: EXPECTED_MCP_VERBS.slice(0, -1) }],
    ['wireExtra', { wire: [...EXPECTED_MCP_VERBS, 'paint-approve'] }],
  ];
  for (const [name, variant] of cases) {
    const { error } = runSmoke(writeRepo(base, name, { mcp: mcpSource(variant) }));
    assert.equal(error?.code, 'contract.smoke-failed', `${name}：${error?.message}`);
  }
});

test('负例：包内嵌套 node_modules 提供幻影依赖时按路径段拦截，不得误报零幻影依赖', (t) => {
  const base = tempBase(t, 'bm-pack-nested-nm-');
  const repo = writeRepo(base, 'nested', { mcp: mcpSource({ prelude: "import 'fake-phantom-pkg';" }), files: ['core/**/*'] });
  const dep = path.join(repo, 'core', 'node_modules', 'fake-phantom-pkg');
  mkdirSync(dep, { recursive: true });
  writeFileSync(path.join(dep, 'package.json'), '{"name":"fake-phantom-pkg","version":"1.0.0","main":"index.js"}');
  writeFileSync(path.join(dep, 'index.js'), 'module.exports = 1;\n');
  const { error } = runSmoke(repo);
  assert.equal(error?.code, 'contract.pack-forbidden-files', error?.message);
  assert.ok(
    error.data.violations.some((v) => v.rule === 'forbidden-segment' && v.file === 'core/node_modules/fake-phantom-pkg/index.js'),
    JSON.stringify(error.data.violations),
  );
});

test('冒烟结果只认带 nonce 的结果帧：被测模块打印 {"ok":true} 不污染判定，提前退出伪造成功被拦截', (t) => {
  const base = tempBase(t, 'bm-pack-frame-');
  const noise = writeRepo(base, 'noise', { mcp: mcpSource({ prelude: "process.stdout.write('{\"ok\":true}\\n');" }) });
  const ok = runSmoke(noise);
  assert.equal(ok.error, undefined, ok.error?.message);
  assert.deepEqual(ok.result.verifiedVerbs, [...EXPECTED_MCP_VERBS]);
  const forged = writeRepo(base, 'forged', { mcp: "process.stdout.write('{\"ok\":true}');\nprocess.exit(0);\n" });
  assert.equal(runSmoke(forged).error?.code, 'contract.smoke-json-invalid', '伪造的成功帧不得被采信');
});

test('负例：宿主 NODE_OPTIONS --import 预加载不得穿透隔离冒烟（幻影依赖仍被识破）', (t) => {
  const base = tempBase(t, 'bm-pack-node-options-');
  const preloadPath = path.join(base, 'preload.mjs');
  writeFileSync(preloadPath, "import { register } from 'node:module';\nregister('./hooks.mjs', import.meta.url);\n");
  writeFileSync(path.join(base, 'hooks.mjs'), [
    'export const resolve = (specifier, context, next) => (',
    "  specifier === 'nonexistent-phantom-dep-xyz' ? { url: 'data:text/javascript,export default 0', shortCircuit: true } : next(specifier, context)",
    ');',
    '',
  ].join('\n'));
  const repo = writeRepo(base, 'phantom', { mcp: "import 'nonexistent-phantom-dep-xyz';\nexport const createV4McpServer = () => null;\n" });
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--import=${pathToFileURL(preloadPath).href}`;
  try {
    const { error } = runSmoke(repo);
    assert.equal(error?.code, 'contract.phantom-dependency', error?.message);
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  }
});

test('validatePackedFiles 双向核对声明清单与落盘文件，非常规文件显式报违例', (t) => {
  const dir = tempBase(t, 'bm-pack-bidir-');
  mkdirSync(path.join(dir, 'core'), { recursive: true });
  writeFileSync(path.join(dir, 'core/real.mjs'), 'export const a = 1;\n');
  const ghost = validatePackedFiles(['core/real.mjs', 'core/ghost.mjs'], { extractPackageDir: dir });
  assert.deepEqual(ghost.violations.map((v) => v.rule), ['declared-not-on-disk'], JSON.stringify(ghost.violations));
  assert.deepEqual(validatePackedFiles(['core/real.mjs'], { extractPackageDir: dir }), { ok: true, violations: [], fileCount: 1 });

  const fifo = path.join(dir, 'core', 'pipe');
  if (spawnSync('mkfifo', [fifo]).status === 0) {
    const res = validatePackedFiles(['core/real.mjs', 'core/pipe'], { extractPackageDir: dir });
    assert.ok(res.violations.some((v) => v.rule === 'forbidden-special-file' && v.file === 'core/pipe'), JSON.stringify(res.violations));
  }
});

test('泄露扫描覆盖新增文本类型与无后缀 LICENSE / NOTICE，放行标准许可名，并拦截 .npmrc', (t) => {
  const dir = tempBase(t, 'bm-pack-leak-');
  const ref = ['LicenseRef', 'beiming-source-available'].join('-');
  const allRights = ['LicenseRef', 'AllRightsReserved'].join('-');
  const casebook = ['LicenseRef', 'Casebook-Archive'].join('-');
  const host = `${'/'}home${'/'}alice${'/'}x`;
  const files = {
    'a.d.ts': host, 'b.mts': host, 'c.cts': host, 'd.yml': host, 'e.yaml': host, 'f.toml': host,
    'g.sh': host, 'h.ps1': host, 'i.py': host, 'j.rs': host, 'k.wgsl': host, 'l.svg': host,
    'm.ts': host, 'LICENSE': host, 'NOTICE': host,
  };
  const registry = `${ref} ${allRights} ${casebook} ${'FSL'}-1.1-ALv2`;
  writeFileSync(path.join(dir, 'routes.json'), registry);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  const res = validatePackedFiles([...Object.keys(files), 'routes.json', '.npmrc'], { extractPackageDir: dir });
  for (const name of Object.keys(files)) {
    assert.ok(res.violations.some((v) => v.file === name && v.rule === 'host-path'), `${name}: ${JSON.stringify(res.violations)}`);
  }
  assert.equal(res.violations.some((v) => v.file === 'routes.json'), false, JSON.stringify(res.violations));
  assert.ok(res.violations.some((v) => v.file === '.npmrc' && v.rule === 'forbidden-file'), JSON.stringify(res.violations));
});

test('onTempDir 回调抛错时临时目录仍被清理；REUSE.toml 缺失时 Fail-Closed 且不落临时目录', (t) => {
  const base = tempBase(t, 'bm-pack-cleanup-');
  const repo = writeRepo(base, 'clean');
  let seen = null;
  assert.throws(
    () => smokePackedPackages({ root: repo, smokeModules: [MCP_ENTRY], onTempDir: (d) => { seen = d; throw new Error('callback boom'); } }),
    /callback boom/,
  );
  assert.ok(seen && !existsSync(seen), 'onTempDir 抛错后也必须清理 workDir');

  rmSync(path.join(repo, 'REUSE.toml'));
  let called = false;
  assert.throws(
    () => smokePackedPackages({ root: repo, onTempDir: () => { called = true; } }),
    (err) => err?.code === 'contract.reuse-unavailable',
  );
  assert.equal(called, false, 'REUSE.toml 缺失时应先 Fail-Closed，不创建临时目录');
});

test('负例：显式指定的冒烟模块不在发行包内时报错，不静默跳过', (t) => {
  const base = tempBase(t, 'bm-pack-missing-module-');
  const { error, workDir } = runSmoke(writeRepo(base, 'missing'), ['core/api/mcp.mjs', 'core/ghost.mjs']);
  assert.equal(error?.code, 'contract.pack-missing-smoke-module', error?.message);
  assert.ok(workDir && !existsSync(workDir), '失败后也必须清理临时目录');
});

test('Windows npm 命令解析：经 process.execPath 直跑 npm-cli.js，绝不回落 npm.cmd / shell', () => {
  const winDrive = ['C', ':'].join('');
  const winNode = path.win32.join(winDrive, 'Program Files', 'nodejs', 'node.exe');
  const bundledCli = path.win32.join(path.win32.dirname(winNode), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const customCli = path.win32.join(winDrive, 'tools', 'npm', 'npm-cli.js');
  const pnpmCli = path.win32.join(winDrive, 'tools', 'pnpm.cjs');
  const isFile = { isFile: () => true };
  const stat = () => isFile;

  // 1. npm_execpath 优先
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: { npm_execpath: customCli }, exists: (p) => p === customCli, stat }),
    customCli,
  );
  // 2. 无 npm_execpath 时安全解析随 Node 捆绑的 npm-cli.js（而非 npm.cmd）
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: {}, exists: (p) => p === bundledCli, stat }),
    bundledCli,
  );
  // 3. npm_execpath 指向非 npm-cli.js（如 pnpm.cjs）时忽略，回落捆绑路径
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: { npm_execpath: pnpmCli }, exists: (p) => p === bundledCli, stat }),
    bundledCli,
  );
  // 4. 全找不到时返回 null（由调用方报错），而不是回落 shell / npm.cmd
  assert.equal(
    resolveNpmCliJs({ platform: 'win32', execPath: winNode, env: {}, exists: () => false, stat }),
    null,
  );
  // 5. npm_execpath 为相对路径 / 选项形状 / 非常规文件时拒收，回落捆绑路径
  for (const bad of [
    path.win32.join('tools', 'npm-cli.js'),
    `${['-', '-eval='].join('')}${winDrive}${'\\npm-cli.js'}`,
    customCli,
  ]) {
    assert.equal(
      resolveNpmCliJs({
        platform: 'win32',
        execPath: winNode,
        env: { npm_execpath: bad },
        exists: (p) => p === bad || p === bundledCli,
        stat: (p) => (p === customCli ? { isFile: () => false } : isFile),
      }),
      bundledCli,
      bad,
    );
  }
});

test('零 shell / 零裸 npm.cmd 回归：工具源码只经 process.execPath + npm-cli.js 启动 npm', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.doesNotMatch(src, /shell\s*:/i, '工具源码严禁出现 shell: 选项');
  assert.doesNotMatch(src, /npm\.cmd/i, '工具源码严禁直接引用 npm.cmd');
  assert.match(src, /process\.execPath/, '必须经 process.execPath 启动子进程');
  assert.match(src, /npm-cli\.js/, '必须解析 npm-cli.js 路径');
});

test('文件头声明了非宽松许可的文件放在默认 MIT 的目录里也拦下，并指出文件；MIT 文件头放行', (t) => {
  const dir = tempBase(t, 'bm-pack-header-');
  mkdirSync(path.join(dir, 'core'), { recursive: true });
  const tag = ['SPDX', 'License', 'Identifier'].join('-');
  writeFileSync(path.join(dir, 'core/fsl.mjs'), `// ${tag}: ${['LicenseRef', 'FSL', '1.1', 'ALv2'].join('-')}\nexport const a = 1;\n`);
  writeFileSync(path.join(dir, 'core/arr.py'), `# ${tag}: ${['LicenseRef', 'AllRightsReserved'].join('-')}\n`);
  writeFileSync(path.join(dir, 'core/ok.mjs'), `// ${tag}: MIT\nexport const b = 1;\n`);
  const res = validatePackedFiles(['core/fsl.mjs', 'core/arr.py', 'core/ok.mjs'], { extractPackageDir: dir });
  assert.deepEqual(res.violations.filter((v) => v.rule === 'header-license').map((v) => v.file).sort(), ['core/arr.py', 'core/fsl.mjs'], JSON.stringify(res.violations));
  assert.equal(res.violations.some((v) => v.file === 'core/ok.mjs'), false);
});

test('维护者工具不许进发行包', () => {
  for (const rel of ['tools/repo-check/rules/x.mjs', 'tools/eval/run.mjs', 'tools/baseline/golden.mjs', 'tools/nightly/x.mjs', 'tools/compliance/scan.mjs', 'tools/ci/x.mjs']) {
    assert.ok(validatePackedFiles([rel]).violations.some((v) => v.rule === 'forbidden-prefix'), rel);
  }
});

test('精确放行非测试的 director-spec 运行时文件，其余 *-spec.* 与测试文件仍必须拦截', () => {
  assert.deepEqual(
    validatePackedFiles(['core/kernel/director-spec.mjs', 'core/kernel/director-spec.schema.json']),
    { ok: true, violations: [], fileCount: 2 },
  );
  // 拼接合成路径字符串，避免 ci-plan 的文本依赖扫描误判本测读取 core/kernel 测试文件
  const syntheticDirectorTest = ['core/kernel/director-spec', 'test.mjs'].join('.');
  for (const bad of ['core/kernel/fake-spec.mjs', syntheticDirectorTest, 'packages/aesthetic-gates/foo-spec.mjs', 'core/kernel/DIRECTOR-SPEC.mjs']) {
    assert.ok(validatePackedFiles([bad]).violations.some((v) => v.rule === 'forbidden-file'), bad);
  }
});

test('installSmoke 分片 parity：所有分片并集与全量阶段严格 1:1 守恒（零漏、零重），且源码每个 phaseSet.has 都已编入分片', () => {
  assert.ok(INSTALL_SMOKE_PHASES.length >= 5, `全量阶段数过少：${INSTALL_SMOKE_PHASES.length}`);
  assert.ok(INSTALL_SMOKE_PARTS.length >= 2, `分片数应不少于 2：${INSTALL_SMOKE_PARTS.length}`);

  const seen = new Map();
  for (const part of INSTALL_SMOKE_PARTS) {
    const phases = INSTALL_SMOKE_PART_PHASES[part];
    assert.ok(Array.isArray(phases) && phases.length > 0, `分片 ${part} 不能为空`);
    const resolved = resolveInstallSmokePart(part);
    assert.equal(resolved.part, part);
    assert.deepEqual(resolved.phases, phases);
    for (const p of phases) {
      assert.ok(!seen.has(p), `阶段 ${p} 被重复分派到 ${seen.get(p)} 与 ${part}`);
      seen.set(p, part);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), [...INSTALL_SMOKE_PHASES].sort(), '分片并集必须与 INSTALL_SMOKE_PHASES 完全一致');

  // 不传 --part（undefined / null）必须回到全量阶段
  assert.deepEqual(resolveInstallSmokePart(undefined), { part: null, phases: INSTALL_SMOKE_PHASES });
  assert.deepEqual(resolveInstallSmokePart(null), { part: null, phases: INSTALL_SMOKE_PHASES });

  // 源码里所有 phaseSet.has('...') 引用都必须登记在 INSTALL_SMOKE_PHASES（防新增阶段漏编分片）
  const src = readFileSync(CLI, 'utf8');
  const referenced = [...new Set([...src.matchAll(/phaseSet\.has\('([^']+)'\)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(referenced, [...INSTALL_SMOKE_PHASES].sort(), '源码 phaseSet.has 引用必须与 INSTALL_SMOKE_PHASES 逐项一致');
  // c-final 分片只豁免 animatic、不双豁免 look,animatic（避免切入 direct=true 破坏正常看片流程语义）
  assert.doesNotMatch(src, /'waive',\s*'look,animatic'/, 'c-final 不得同时豁免 look,animatic 切入 direct 模式');
});

test('负例（Fail-Closed）：非法 --part、空 --part、原型键与未带 --install 的 --part 一律非零退出（exit 2）', () => {
  for (const bad of ['', 'unknown-part', 'all', '__proto__', 'toString', 'constructor', 42]) {
    assert.throws(
      () => resolveInstallSmokePart(bad),
      (err) => err?.code === 'usage.bad-argument',
      `非法 part=${String(bad)} 必须抛 usage.bad-argument`,
    );
  }

  for (const args of [
    ['--install', '--part', 'no-such-part', '--json'],
    ['--install', '--part', '', '--json'],
    ['--install', '--part', 'constructor', '--json'],
    ['--part', INSTALL_SMOKE_PARTS[0], '--json'],
    ['--part', '', '--json'],
  ]) {
    const r = runTool(args);
    assert.equal(r.status, 2, `${args.join(' ')} 应返回退出码 2，实得 ${r.status}：${r.stderr}`);
    const env = JSON.parse(r.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.exitCode, 2);
    assert.equal(env.error.code, 'usage.bad-argument');
  }
});

test('正向 CLI 回归：不带 --install 且不带 --part 调用时，parseArgs 默认 part=null 不得误报 usage.bad-argument', (t) => {
  const base = tempBase(t, 'bm-cli-no-install-');
  const repo = writeRepo(base, 'clean');
  const r = runTool(['--root', repo, '--json']);
  assert.equal(r.status, 0, `预期退出码 0，实得 ${r.status}：${r.stdout} ${r.stderr}`);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.exitCode, 0);
  assert.equal(env.data.zeroPhantomDeps, true);
  assert.deepEqual(env.data.verifiedVerbs, [...EXPECTED_MCP_VERBS]);
});
