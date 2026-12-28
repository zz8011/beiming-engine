// 北冥引擎 · GPL-3.0 边界静态守卫（item:1073）：纯 Node 遍历（不依赖 git）：仓内第一方源码零强著佐权声明、零 Angelo 依赖、适配器目录只引内置模块与内核错误。
// 守的是「进程外隔离」这条不变量本身：一旦有人把 Angelo/Blender 的 GPL 源码拷进来或静态链接，这里先红。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOTS = ['core', 'engine', 'tools', 'beiming', 'packages', 'routes', 'skills', 'src', 'tests'];
const SOURCE_EXT = new Set(['.mjs', '.js', '.ts', '.rs', '.py', '.toml', '.wgsl', '.wesl']);
const ANGELO_DIR = 'core/backends/angelo';
const ADAPTER_FILES = ['adapter.mjs', 'contract.mjs', 'handoff.mjs'];
/** 适配器只许引 Node 内置模块、内核错误表、仓内进程回收器与同目录契约：多引一个外部路径就等于给 GPL 代码开了门。 */
const ADAPTER_IMPORTS = /^(node:[a-z_/]+|\.\.\/\.\.\/kernel\/errors\.mjs|\.\.\/worker-reap\.mjs|\.{1,2}\/(?:contract|adapter)\.mjs)$/;

// 许可标识前缀在运行时拼出：本文件与 REUSE 扫描器都不得把它当成一条真实的许可声明。
const SPDX_PREFIX = ['SPDX', 'License-Identifier'].join('-');
const COPYLEFT_SPDX = new RegExp(`${SPDX_PREFIX}:\\s*["']?(?:A?GPL|LGPL|SSPL|EUPL)`, 'i');
const COPYLEFT_CARGO = /license\s*=\s*["'](?:A?GPL|LGPL)[-."']/i;
const ANGELO_DEPENDENCY = /call-me-sensei|(?:^|[^a-z])angelo(?:[^a-z]|$)/i;
const DEPENDENCY_MANIFEST = /(^|\/)(?:package(-lock)?\.json|requirements(?:\.[a-z]+)*\.(?:in|txt|lock)|Cargo\.toml|deny\.toml|pyproject\.toml)$/;
const IMPORT_SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+|require\(\s*)['"]([^'"]+)['"]/g;

const isSource = (file) => SOURCE_EXT.has(path.extname(file)) && SOURCE_ROOTS.includes(file.split('/')[0]);

/** 纯判定：输入 [{ file, text }]，输出违规说明；读盘与 git 在 collectTracked 里，便于注入变异体验证守卫真的会红。 */
function findViolations(entries) {
  const out = [];
  for (const { file, text } of entries) {
    if (DEPENDENCY_MANIFEST.test(file) && ANGELO_DEPENDENCY.test(text)) out.push(`${file}: 依赖清单里出现 Angelo（GPL-3.0）`);
    if (isSource(file) && (COPYLEFT_SPDX.test(text) || (file.endsWith('.toml') && COPYLEFT_CARGO.test(text)))) out.push(`${file}: 第一方源码声明了强著佐权许可`);
    if (file.startsWith(`${ANGELO_DIR}/`) && ADAPTER_FILES.includes(file.slice(ANGELO_DIR.length + 1))) {
      for (const [, specifier] of text.matchAll(IMPORT_SPECIFIER)) {
        if (!ADAPTER_IMPORTS.test(specifier)) out.push(`${file}: 适配器引用了白名单之外的模块 ${specifier}`);
      }
    }
  }
  return out;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'target', 'dist', 'build', '.scratch', '.mimosa']);
const toPosix = (file) => file.split(path.sep).join('/');

/** 纯 Node 递归遍历，不依赖 git：读不到任何目录即抛错（fail-closed，不静默少扫）；返回统一为正斜杠的相对路径。 */
function walk(root, rel = '', out = [], readdir = fs.readdirSync) {
  for (const entry of readdir(path.join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const file = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, file, out, readdir);
    } else if (entry.isFile()) out.push(file);
  }
  return out;
}

function readSource(root, files) {
  return files.map((file) => ({ file, text: fs.readFileSync(path.join(root, ...file.split('/')), 'utf8') }));
}

/** 仓库根目录的依赖清单（package.json、package-lock.json、requirements*.txt 等）不在任何子目录里，要单独收。 */
function rootManifests(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DEPENDENCY_MANIFEST.test(entry.name))
    .map((entry) => ({ file: entry.name, text: fs.readFileSync(path.join(root, entry.name), 'utf8') }));
}

function collectRepo(root) {
  const nested = SOURCE_ROOTS.flatMap((dir) => (fs.existsSync(path.join(root, dir)) ? walk(root, dir) : []));
  const files = readSource(root, nested).filter(({ file }) => isSource(file) || DEPENDENCY_MANIFEST.test(file) || file.startsWith(`${ANGELO_DIR}/`));
  return [...rootManifests(root), ...files];
}

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

test('repo carries zero GPL source and zero Angelo dependency; the Angelo adapter imports only builtins and the kernel error table', () => {
  const entries = collectRepo(ROOT);
  assert.ok(entries.length > 1000, `应扫到大量源码文件，实际 ${entries.length}`);
  assert.ok(entries.some((e) => e.file === `${ANGELO_DIR}/adapter.mjs`), '适配器目录必须在扫描范围内');
  assert.deepEqual(findViolations(entries), []);
  // 真实收集路径必须读到仓库根的依赖清单：子目录遍历碰不到它们
  assert.deepEqual(entries.filter(({ file }) => DEPENDENCY_MANIFEST.test(file) && !file.includes('/')).map(({ file }) => file).sort(), ['deny.toml', 'package-lock.json', 'package.json', 'pyproject.toml', 'requirements.in', 'requirements.lock', 'requirements.txt']);
});

test('guard is live: a vendored GPL file, an Angelo dependency and a foreign adapter import each turn it red', () => {
  const clean = [
    { file: 'core/kernel/errors.mjs', text: `// ${SPDX_PREFIX}: MIT\n` },
    { file: 'package-lock.json', text: '{"name":"beiming-engine","dependencies":{"three":"1.0.0"}}' },
    { file: `${ANGELO_DIR}/adapter.mjs`, text: "import { spawn } from 'node:child_process';\nimport { CoreError } from '../../kernel/errors.mjs';\nimport { ANGELO_BACKEND_ID } from './contract.mjs';" },
    { file: `${ANGELO_DIR}/angelo.test.mjs`, text: "import x from '../../../vendor/anything.mjs';" },
  ];
  assert.deepEqual(findViolations(clean), []);
  const gpl = `${SPDX_PREFIX}: ${'GPL-3.0-only'}`;
  assert.deepEqual(findViolations([...clean, { file: 'core/backends/angelo/vendor/ops.py', text: `# ${gpl}\nimport bpy\n` }]).map((line) => line.split(':')[0]), ['core/backends/angelo/vendor/ops.py']);
  assert.deepEqual(findViolations([...clean, { file: 'packages/for3d/crates/x/Cargo.toml', text: `[package]\nlicense = "GPL-3.0"\n` }]).length, 1);
  assert.deepEqual(findViolations([...clean, { file: 'requirements.in', text: 'call-me-sensei-app-angelo==2.4.0\n' }]).length, 1);
  assert.deepEqual(findViolations([...clean, { file: 'package-lock.json', text: '"node_modules/angelo": {"version": "2.4.0"}' }]).length, 1);
  const foreign = findViolations([...clean, { file: `${ANGELO_DIR}/handoff.mjs`, text: "import { rig } from '../../../vendor/angelo-rig.mjs';" }]);
  assert.equal(foreign.length, 1);
  assert.match(foreign[0], /^core\/backends\/angelo\/handoff\.mjs: .*\.\.\/\.\.\/\.\.\/vendor\/angelo-rig\.mjs$/);
  // 测试与文档不在适配器白名单内：它们本来就是读字面量做断言的地方
  assert.deepEqual(findViolations([{ file: 'docs/PLUGIN.md', text: `Angelo 以 ${gpl} 隔离在进程外` }]), []);
});

test('scan itself never skips: every file under the adapter directory is read, and an unreadable root fails closed', (t) => {
  const inAdapter = collectRepo(ROOT).filter(({ file }) => file.startsWith(`${ANGELO_DIR}/`)).map(({ file }) => file);
  assert.deepEqual(inAdapter.sort(), [...ADAPTER_FILES, 'angelo.test.mjs', 'gpl-isolation.test.mjs'].map((name) => `${ANGELO_DIR}/${name}`).sort());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gpl-walk-'));
  fs.mkdirSync(path.join(root, 'packages', 'x', 'node_modules', 'dep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages', 'ok'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'x', 'node_modules', 'dep', 'a.mjs'), 'x');
  fs.writeFileSync(path.join(root, 'packages', 'ok', 'Cargo.toml'), '[package]\n');
  assert.deepEqual(walk(root, 'packages').map(toPosix).sort(), ['packages/ok/Cargo.toml']);
  // 目录读不到即抛错：注入 EACCES，全平台一致（root 下 chmod 0o000 仍可读，不能用真权限构造）
  const denied = (target, options) => {
    if (path.basename(target) === 'ok') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return fs.readdirSync(target, options);
  };
  assert.throws(() => walk(root, 'packages', [], denied), { code: 'EACCES' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
});
