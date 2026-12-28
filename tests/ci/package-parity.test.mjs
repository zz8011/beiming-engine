// Source-vs-Artifact Parity（源码直跑 vs npm 发行包等价契约回归，`npm run test:parity`）：
// 全程零网络、零工作区污染——`npm pack --ignore-scripts` 把当前源码打成真实 tarball 解到临时目录，
// 逐项比对「源码直跑」与「发行包直跑」的退出码、JSON 信封与 stderr 规范；另审计发行包
// （bin/exports 指向的文件真实存在、白名单/REUSE 审计、不含敏感文件）。
// 比对分母打印为 parity_cases=N（须精确等于全部双侧比对用例数 EXPECTED_PARITY_CASES=11，0 样本或删减用例均判 FAIL）。
//
// 三个环境事实，决定了下面为什么这样写（都是实测结论，改动前先复核）：
// - npm 11 的 `npm pack --json` 在 npm 10 的 `{id, name, …}` 信封外面又套了一层
//   `{ data: <npm 10 信封> }`：不假定外层形状，由 findPackMeta 递归定位含 filename 与 files 的那一层，
//   并核对 meta.filename 与 pack-destination 目录里产出的唯一 .tgz 文件名一致。
// - 内容包 beiming-engine（dependencies 声明 ^2.x）在 CI `npm ci` 后源码仓已装、干净检出可能未装；
//   离线 parity 的口径是「同装同缺行为一致」：若源码仓已装 `node_modules/beiming-engine`，仅离线复制
//   该单个内容包到运行解包目录（绝不联网），纯解包目录仍保持原样用于文件审计、卫生与祖先链隔离核验；
//   `capabilities --json` 与 `beiming content …` 在有/无 `npm ci` 两种环境下均严格对齐。
// - tarball 解包走系统 tar（Node 侧 tar 包不是依赖）；Windows CI 自带 bsdtar（tar.exe）。
//   本文件不写任何墙钟上界断言：解包、打包耗时与机器快慢无关地不构成正确性判据。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findNodeModulesInAncestors, resolveNpmCliJs, validatePackedFiles } from '../../tools/smoke-packed-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const CONTENT_PKG = PKG.dependencies?.['beiming-engine'];

// 双侧比对分母（精准锁死 EXPECTED_PARITY_CASES = 11）：仅由双侧「源码 vs 发行包」parityTest 在真实执行通过后累加；
// 单侧发行包审计/卫生/隔离用例使用普通 test()，不占用 parityCases 席位，避免删减双侧用例逃逸。
// 用 --test-name-pattern 过滤掉这些用例、删减任一双侧用例、或 before() 失败时，末尾精确等值断言必红。
const EXPECTED_PARITY_CASES = 11;
let parityCases = 0;
function parityTest(name, fn) {
  test(name, async (t) => {
    await fn(t);
    parityCases += 1;
  });
}

// ---------- 隔离环境（smoke-packed-packages.mjs 的本地函数不导出，照它的口径自带小副本） ----------

// 剥掉 NODE_OPTIONS、BEIMING_HOME 与宿主机 R3D 环境变量（大小写无关）并清空 NODE_PATH 再解析 npm-cli.js 路径：
// 防止外层注入的 loader/路径解析选项、宿主机 ~/.beiming/plugins.json 或本地 R3D_BIN 把隔离核验带偏
// （与 tools/smoke-packed-packages.mjs 的 buildIsolatedEnv 同口径）。
function isolatedEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const lower = k.toLowerCase();
    if (lower === 'node_options' || lower === 'beiming_home' || lower === 'r3d_bin' || lower === 'beiming_r3d_bin' || lower === 'xdg_cache_home' || lower === 'localappdata') continue;
    env[k] = v;
  }
  env.NODE_PATH = '';
  return env;
}

function resolveNpmIsolated() {
  const env = isolatedEnv();
  const saved = { npmExecpath: process.env.npm_execpath, npmNodePath: process.env.NODE_PATH };
  process.env.npm_execpath = env.npm_execpath ?? '';
  process.env.NODE_PATH = env.NODE_PATH;
  try { return resolveNpmCliJs(); } finally {
    if (saved.npmExecpath === undefined) delete process.env.npm_execpath; else process.env.npm_execpath = saved.npmExecpath;
    if (saved.npmNodePath === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = saved.npmNodePath;
  }
}

function run(cmd, args, { cwd, env, timeoutMs = 120_000 } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: timeoutMs });
  assert.ok(!r.error, `${cmd} ${args.join(' ')} 启动失败：${r.error?.message ?? r.error}`);
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', signal: r.signal };
}

// 直跑统一入口：源码侧 = 仓库里的 tools/cli.mjs；发行包侧 = 运行解包目录里的 package/tools/cli.mjs。
// 不写 BEIMING_CWD、cwd 固定为各自树根：spawnTarget 会给子进程注入 BEIMING_CWD，两侧行为路径一致。
function runCli(root, args, timeoutMs = 120_000) {
  return run(process.execPath, [path.join(root, 'tools', 'cli.mjs'), ...args], { cwd: root, env: ctx?.cleanEnv ?? isolatedEnv(), timeoutMs });
}

// 解析 core/api/cli.mjs 的错误信封（--json 时走 stdout）；成功结果的信封长得不一样，不走这里。
function parseKernelEnvelope(stdout) {
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { throw new Error(`stdout 不是 JSON：${stdout.slice(0, 300)}`); }
  assert.equal(parsed.ok, false, `期望错误信封，实际：${stdout.slice(0, 300)}`);
  assert.ok(Array.isArray(parsed.errors) && parsed.errors.length > 0, `errors 应为非空数组：${stdout.slice(0, 300)}`);
  return parsed;
}

// 直跑内核 CLI（core/api/cli.mjs，5 动词）：成功与错误都走 stdout JSON。
function runKernel(root, args) {
  return run(process.execPath, [path.join(root, 'core', 'api', 'cli.mjs'), ...args], { cwd: root, env: ctx?.cleanEnv ?? isolatedEnv() });
}

// 仅沿源码仓及祖先链查找已安装的 node_modules/beiming-engine（与 cleanEnv 下 NODE_PATH='' 的解析一致，绝不联网）。
function resolveSourceContentPackDir() {
  let dir = path.resolve(ROOT);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'beiming-engine');
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function listRootTarballs(dir) { return readdirSync(dir).filter(f => f.endsWith('.tgz')); }

function parseJsonOutput(r, what) {
  try { return { value: JSON.parse(r.stdout), raw: r.stdout }; }
  catch { throw new Error(`${what}：stdout 不是 JSON：${r.stdout.slice(0, 300)}（stderr：${r.stderr.slice(0, 300)}）`); }
}

// ---------- 比对工具：退出码 / JSON 信封 / stderr 规范 ----------

function assertExitParity(src, art, what) {
  assert.equal(art.code, src.code, `${what}：退出码不一致（源码 ${src.code} / 发行包 ${art.code}）`);
}

// runId 每次运行随机，不能逐字等值比：对单数 error 信封比对全部顶层与载荷字段（schemaVersion/exitCode/command/error/outputs/warnings/runJson/data），
// 对复数 errors[] 信封比对顶层键、ok、非空 runId 及每条错误的键/code/legacyCode/path/规范化 message。
function assertParsedEnvelopeParity(s, a, what) {
  assert.ok(s && typeof s === 'object' && !Array.isArray(s), `${what}（源码）：信封应为 JSON 对象`);
  assert.ok(a && typeof a === 'object' && !Array.isArray(a), `${what}（发行包）：信封应为 JSON 对象`);
  assert.deepEqual(
    Object.keys(a).sort(), Object.keys(s).sort(),
    `${what}：顶层键集合不一致（源码 ${Object.keys(s).sort().join(',')} / 发行包 ${Object.keys(a).sort().join(',')}）`);
  assert.equal(a.ok, s.ok, `${what}：ok 不一致`);

  const hasSingularError = Object.hasOwn(s, 'error') || Object.hasOwn(a, 'error');
  const hasPluralErrors = Object.hasOwn(s, 'errors') || Object.hasOwn(a, 'errors');
  assert.ok(hasSingularError || hasPluralErrors, `${what}：信封必须含 error 或 errors 字段`);

  // core/foundation/cli.mjs 单数 error 信封（含 schemaVersion / exitCode / command / error / outputs / warnings / runJson / data）
  if (hasSingularError) {
    assert.equal(a.schemaVersion, s.schemaVersion, `${what}：schemaVersion 不一致`);
    assert.equal(a.exitCode, s.exitCode, `${what}：exitCode 不一致`);
    assert.equal(a.command, s.command, `${what}：command 不一致`);
    if (s.ok === false) {
      assert.ok(s.error && typeof s.error === 'object' && !Array.isArray(s.error), `${what}（源码）：ok=false 时 error 应为非空对象`);
      assert.ok(a.error && typeof a.error === 'object' && !Array.isArray(a.error), `${what}（发行包）：ok=false 时 error 应为非空对象`);
    }
    if (s.error === null || a.error === null) {
      assert.equal(a.error, s.error, `${what}：error 为 null 状态不一致`);
    } else {
      assert.deepEqual(Object.keys(a.error).sort(), Object.keys(s.error).sort(), `${what}：error 结构键集合不一致`);
      assert.equal(a.error.code, s.error.code, `${what}：error.code 不一致（源码 ${s.error.code} / 发行包 ${a.error.code}）`);
      assert.ok(typeof a.error.code === 'string' && a.error.code.length > 0, `${what}：error.code 应为非空字符串`);
      assert.equal(a.error.message, s.error.message, `${what}：error.message 不一致`);
      assert.equal(a.error.hint, s.error.hint, `${what}：error.hint 不一致`);
      assert.deepEqual(a.error, s.error, `${what}：error 对象不一致`);
    }
    assert.deepEqual(a.outputs, s.outputs, `${what}：outputs 不一致`);
    assert.deepEqual(a.warnings, s.warnings, `${what}：warnings 不一致`);
    assert.deepEqual(a.runJson, s.runJson, `${what}：runJson 不一致`);
    assert.deepEqual(a.data, s.data, `${what}：data 不一致`);
  }

  // core/api/cli.mjs 内核复数 errors[] 信封
  if (hasPluralErrors) {
    assert.ok(typeof s.runId === 'string' && s.runId.length > 0, `${what}（源码）：runId 应为非空字符串`);
    assert.ok(typeof a.runId === 'string' && a.runId.length > 0, `${what}（发行包）：runId 应为非空字符串`);
    assert.ok(Array.isArray(s.errors), `${what}（源码）：errors 应为数组`);
    assert.ok(Array.isArray(a.errors), `${what}（发行包）：errors 应为数组`);
    if (s.ok === false) {
      assert.ok(s.errors.length > 0, `${what}（源码）：ok=false 时 errors[] 应非空`);
      assert.ok(a.errors.length > 0, `${what}（发行包）：ok=false 时 errors[] 应非空`);
    }
    assert.equal(a.errors.length, s.errors.length, `${what}：errors[] 长度不一致`);
    assert.ok(s.errors.every(e => e && typeof e === 'object' && !Array.isArray(e)), `${what}（源码）：errors[] 条目应为对象`);
    assert.ok(a.errors.every(e => e && typeof e === 'object' && !Array.isArray(e)), `${what}（发行包）：errors[] 条目应为对象`);
    assert.deepEqual(a.errors.map(e => Object.keys(e).sort()), s.errors.map(e => Object.keys(e).sort()),
      `${what}：errors[] 条目的键集合不一致`);
    assert.deepEqual(a.errors.map(e => e.code), s.errors.map(e => e.code), `${what}：errors[].code 不一致`);
    assert.deepEqual(a.errors.map(e => e.legacyCode), s.errors.map(e => e.legacyCode), `${what}：errors[].legacyCode 不一致`);
    assert.deepEqual(a.errors.map(e => e.path), s.errors.map(e => e.path), `${what}：errors[].path 不一致`);
    assert.ok(s.errors.every(e => typeof e.message === 'string' && e.message.length > 0), `${what}（源码）：errors[].message 应为非空字符串`);
    assert.ok(a.errors.every(e => typeof e.message === 'string' && e.message.length > 0), `${what}（发行包）：errors[].message 应为非空字符串`);
    assert.deepEqual(
      a.errors.map(e => stripMeta(e.message, ctx?.runPkgDir)),
      s.errors.map(e => stripMeta(e.message)),
      `${what}：errors[].message 不一致`,
    );
  }
}

function assertEnvelopeParity(src, art, what) {
  assertExitParity(src, art, what);
  const s = parseJsonOutput(src, `${what}（源码）`).value;
  const a = parseJsonOutput(art, `${what}（发行包）`).value;
  assertParsedEnvelopeParity(s, a, what);
}

// 确定性 stdout JSON（如 capabilities --json）：解析为对象后做结构与值全等比对（assert.deepEqual）。
function assertJsonParity(src, art, what) {
  assertExitParity(src, art, what);
  const s = parseJsonOutput(src, `${what}（源码）`), a = parseJsonOutput(art, `${what}（发行包）`);
  assert.deepEqual(a.value, s.value, `${what}：stdout JSON 不一致`);
}

// 规范化 stdout/stderr 文本（如 --help 用法与错误输出）：将源码/解包根路径统一为 <ROOT> 并屏蔽时间戳行。
function stripMeta(s, altRoot = null) {
  let out = s
    .replaceAll(path.join(ROOT, 'tools', 'cli.mjs'), '<ROOT>/tools/cli.mjs')
    .replaceAll(path.join(ROOT, 'package.json'), '<ROOT>/package.json');
  if (altRoot) {
    out = out
      .replaceAll(path.join(altRoot, 'tools', 'cli.mjs'), '<ROOT>/tools/cli.mjs')
      .replaceAll(path.join(altRoot, 'package.json'), '<ROOT>/package.json');
  }
  return out.replace(/时间戳[:：]\s*\S+.*$/m, '时间戳：<行已屏蔽>');
}
function assertTextParity(src, art, what) {
  assertExitParity(src, art, what);
  assert.equal(stripMeta(art.stdout, ctx?.runPkgDir), stripMeta(src.stdout), `${what}：stdout 文本不一致`);
  assert.equal(stripMeta(art.stderr, ctx?.runPkgDir), stripMeta(src.stderr), `${what}：stderr 文本不一致`);
}

// ---------- 一次性夹具：隔离临时目录里 npm pack + tar 解包，由 before() catch 与 test.after() 彻底清理 ----------

let ctx = null;
// 模块级 tmpRoot：mkdtemp 一返回就赋值，让 before() 中途任何一步失败都能被 catch 清干净
// （Fail-Safe Temp Cleanup：临时目录与 .tgz 零泄漏，不依赖 ctx 是否已组装完成）。
let tmpRoot = null;

function cleanupTmpRoot() {
  if (!tmpRoot) return;
  const dir = tmpRoot;
  tmpRoot = null;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 清理失败不掩盖原始错误 */ }
}

test.before(async () => {
  try {
    const npmCli = resolveNpmIsolated();
    assert.ok(npmCli, '解析不到 npm-cli.js：本机 npm 不可用，parity 无法执行');
    tmpRoot = mkdtempSync(path.join(tmpdir(), 'beiming-parity-'));
    const packDir = path.join(tmpRoot, 'pack');
    const extractDir = path.join(tmpRoot, 'extract');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    const projDir = path.join(tmpRoot, 'proj');
    const homeDir = path.join(tmpRoot, 'beiming-home');
    const cacheDir = path.join(tmpRoot, 'cache');
    for (const d of [packDir, extractDir, runtimeDir, projDir, homeDir, cacheDir]) {
      // mkdtemp 出来的父目录存在，但子目录要先建：npm pack 的 --pack-destination 必须已存在，否则 enoent。
      mkdirSync(d, { recursive: true });
    }
    const env = isolatedEnv();
    // 源码侧与发行包侧共享同一个隔离空 BEIMING_HOME 与缓存目录，杜绝读到宿主机 plugins.json 或 R3D 缓存。
    const cleanEnv = { ...env, BEIMING_HOME: homeDir, XDG_CACHE_HOME: cacheDir, LOCALAPPDATA: cacheDir };
    delete cleanEnv.npm_execpath;
    const pack = run(process.execPath, [npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', packDir],
      { cwd: ROOT, env: cleanEnv, timeoutMs: 180_000 });
    assert.equal(pack.code, 0, `npm pack 失败（退出码 ${pack.code}）：${pack.stderr.slice(0, 500)}`);
    const tarballs = listRootTarballs(packDir);
    assert.equal(tarballs.length, 1, `pack-destination 里应有 1 个 .tgz，实际 ${tarballs.length}：${tarballs.join(', ')}`);
    const tarball = tarballs[0];
    // npm pack --json 的清单是 validatePackedFiles 的 declared 输入；npm 10/11 的信封外层不同
    // （11 套一层 { data: … }），这里不假定外层形状，递归找出带 filename + files 的那一层。
    let packJson;
    try { packJson = JSON.parse(pack.stdout); } catch { packJson = null; }
    const meta = findPackMeta(packJson);
    assert.ok(meta, `npm pack --json 输出里找不到含 filename 与 files 清单的对象：${String(pack.stdout).slice(0, 300)}`);
    assert.equal(meta.filename, tarball, `npm pack 清单的 filename 应是实际产物 ${tarball}，实际 ${meta.filename}`);
    const tar = run('tar', ['-xzf', path.join(packDir, tarball), '-C', extractDir], { timeoutMs: 60_000 });
    assert.equal(tar.code, 0, `tar 解包失败（退出码 ${tar.code}）：${tar.stderr.slice(0, 500)}`);
    const pkgDir = path.join(extractDir, 'package');
    assert.ok(existsSync(pkgDir) && statSync(pkgDir).isDirectory(), '解包目录里应有 package/');
    // 运行副本用于 CLI parity 执行；纯解包目录 pkgDir 保持原样，供文件审计、卫生与祖先链隔离核验使用。
    const runPkgDir = path.join(runtimeDir, 'package');
    cpSync(pkgDir, runPkgDir, { recursive: true });
    // 离线依赖可用性对齐：源码侧已装内容包 beiming-engine 时，仅离线复制该单个包到运行解包目录，绝不联网。
    const srcContentDir = resolveSourceContentPackDir();
    let contentPackSynced = false;
    if (srcContentDir) {
      const dstContentDir = path.join(runPkgDir, 'node_modules', 'beiming-engine');
      mkdirSync(path.dirname(dstContentDir), { recursive: true });
      cpSync(srcContentDir, dstContentDir, { recursive: true, dereference: true });
      contentPackSynced = true;
    }
    const rootPkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    ctx = {
      tmpRoot, packDir, extractDir, runtimeDir, projDir, homeDir, tarball,
      pkgDir, runPkgDir, contentPackSynced, rootPkg, npmCli, cleanEnv,
      declaredPaths: meta.files.map(f => f?.path),
    };
  } catch (err) {
    cleanupTmpRoot();
    throw err;
  }
});

// 在 npm pack --json 的输出里递归找打包清单元数据（npm 大版本间信封外层会变，不假定形状）。
function findPackMeta(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 4) return null;
  if (typeof node.filename === 'string' && Array.isArray(node.files)) return node;
  for (const value of Object.values(node)) {
    const found = findPackMeta(value, depth + 1);
    if (found) return found;
  }
  return null;
}

test.after(() => {
  cleanupTmpRoot();
});

// ---------- 用例 1：发行包元数据与 bin/exports 完整性 ----------

parityTest('发行包元数据：name/version/bin 指向的文件在 tarball 内真实存在', () => {
  const { pkgDir, rootPkg } = ctx;
  assert.equal(rootPkg.name, PKG.name, '发行包 name 应与源码 package.json 一致');
  assert.equal(rootPkg.version, PKG.version, '发行包 version 应与源码 package.json 一致');
  assert.ok(rootPkg.bin && typeof rootPkg.bin === 'object', '发行包应有 bin 字段');
  for (const [binName, rel] of Object.entries(rootPkg.bin)) {
    assert.equal(binName, 'beiming', 'bin 名应只有 beiming');
    const binPath = path.join(pkgDir, rel);
    assert.ok(existsSync(binPath), `bin「${binName}」指向的 ${rel} 应在 tarball 内存在`);
    const st = lstatSync(binPath);
    assert.ok(st.isFile(), `bin「${binName}」应解出普通文件而不是目录/链接：${rel}`);
    assert.ok(st.size > 0, `bin「${binName}」不应是空文件：${rel}`);
  }
  const pkgExports = readFileSync(path.join(pkgDir, 'package.json'), 'utf8');
  assert.ok(/"exports"|main|bin/.test(pkgExports), 'package.json 应至少声明入口之一');
});

// ---------- 用例 2（单侧审计）：发行包文件审计（白名单/REUSE，复用 smoke-packed-packages.mjs 的规则） ----------

test('发行包文件审计：白名单/REUSE 规则全过，无越界文件', () => {
  const { pkgDir } = ctx;
  // 复用 smoke-packed-packages.mjs 的同一套规则（它默认从仓库根加载 REUSE 规则），不另抄一份名单。
  // declared 输入是 npm pack --json 的 files 清单（before 已核对 filename 与实际产物一致）。
  const result = validatePackedFiles(ctx.declaredPaths, { extractPackageDir: pkgDir });
  assert.ok(result.ok, `发行包文件违反白名单/REUSE 规则：\n${result.violations.map(v => `${v.rule} ${v.file}：${v.message}`).join('\n')}`);
  assert.ok(result.fileCount > 0, '发行包应有文件清单');
});

// ---------- 用例 3（单侧卫生）：发行包不含敏感文件与临时产物 ----------

test('发行包卫生：不含 .orca/bot-tools.json、凭据、本机缓存与临时 out/', () => {
  const { pkgDir } = ctx;
  const all = readdirSync(pkgDir, { recursive: true }).map(f => String(f).replaceAll('\\', '/'));
  for (const banned of ['.orca', 'bot-tools.json', '.env', 'node_modules', '.git', 'films', '.scratch']) {
    assert.ok(!all.some(f => f === banned || f.split('/').includes(banned)),
      `发行包不应包含 ${banned}；实际命中：${all.filter(f => f.split('/').includes(banned)).slice(0, 5).join(', ')}`);
  }
  assert.ok(!all.some(f => f === 'out' || f.startsWith('out/')), '发行包不应包含临时 out/ 目录');
  const scripts = all.filter(f => (f.endsWith('.sh') || f.endsWith('.ps1')) && lstatSync(path.join(pkgDir, f)).isFile());
  assert.ok(scripts.length === 0 || scripts.every(f => !/curl|wget|Invoke-WebRequest/i.test(readFileSync(path.join(pkgDir, f), 'utf8'))),
    '发行包内脚本不应携带下载命令');
});

// ---------- 用例 4：--help 退出码 0，stdout/stderr 规范一致 ----------

parityTest('CLI --help：两侧退出码 0，用法文本规范一致', () => {
  const src = runCli(ROOT, ['--help']);
  const art = runCli(ctx.runPkgDir, ['--help']);
  assertTextParity(src, art, 'beiming --help');
  assert.equal(src.code, 0, `源码侧 --help 应退出 0，实际 ${src.code}`);
  assert.ok(src.stdout.length > 0, '--help 应有 stdout 输出');
});

// ---------- 用例 5：未知子命令的退出码与错误 code 一致 ----------

parityTest('未知子命令 no-such-cmd --json：两侧退出码与错误 code 一致', () => {
  const src = runCli(ROOT, ['no-such-cmd', '--json']);
  const art = runCli(ctx.runPkgDir, ['no-such-cmd', '--json']);
  assertEnvelopeParity(src, art, 'beiming no-such-cmd --json');
  const srcEnv = parseJsonOutput(src, '源码侧信封').value;
  const artEnv = parseJsonOutput(art, '发行包侧信封').value;
  assert.equal(srcEnv.ok, false, '未知子命令应 ok=false');
  assert.equal(srcEnv.exitCode, 2, `未知子命令应退出 2，实际 ${src.code}`);
  assert.equal(srcEnv.error?.code, 'usage.unknown-subcommand', `源码侧错误 code 应为 usage.unknown-subcommand，实际 ${srcEnv.error?.code}`);
  assert.equal(artEnv.error?.code, 'usage.unknown-subcommand', `发行包侧错误 code 应为 usage.unknown-subcommand，实际 ${artEnv.error?.code}`);
});

// ---------- 用例 6：capabilities --json 的结构与内容全量一致 ----------

parityTest('capabilities --json：两侧 stdout JSON 全量一致（结构、能力键集合、schema 版本）', () => {
  assert.equal(ctx.cleanEnv.BEIMING_HOME, ctx.homeDir, 'cleanEnv 必须将 BEIMING_HOME 隔离到临时目录');
  const src = runCli(ROOT, ['capabilities', '--json']);
  const art = runCli(ctx.runPkgDir, ['capabilities', '--json']);
  assertJsonParity(src, art, 'beiming capabilities --json');
  const value = parseJsonOutput(src, '源码侧').value;
  // capabilities --json 直接输出能力对象（不是 run 信封）：schema 版本在 format 键，能力键集合逐一对齐。
  assert.equal(value.format, 'capabilities/1.0', `schema 版本应为 capabilities/1.0，实际 ${value.format}`);
  for (const key of ['product', 'renderModes', 'backends', 'domains', 'canDo', 'cannotDo', 'verbs', 'contentPack', 'for3d']) {
    assert.ok(key in value, `能力对象应含 ${key} 键`);
  }
  assert.equal(value.for3d?.available, true, '内置 beiming-for3D WASM 应在源码与发行包两侧均报告就绪');
  assert.equal(value.contentPack.installed, ctx.contentPackSynced,
    `contentPack.installed 应与离线同步状态一致（期望 ${ctx.contentPackSynced}，实际 ${value.contentPack.installed}）`);
  assert.ok(Array.isArray(value.backends) && value.backends.length > 0, 'backends 应为非空数组');
  assert.deepEqual(Object.keys(parseJsonOutput(art, '发行包侧').value).sort(), Object.keys(value).sort(), '两侧能力键集合应一致');
});

// ---------- 用例 7：合法参数路径——内核 CLI inspect 缺输入文件的错误信封一致 ----------

parityTest('内核 CLI inspect 缺输入文件：两侧退出码与错误信封结构/code/path 一致', () => {
  const missing = path.join(ctx.projDir, 'no-such-input.json');
  const src = runKernel(ROOT, ['inspect', '--input', missing, '--json']);
  const art = runKernel(ctx.runPkgDir, ['inspect', '--input', missing, '--json']);
  assertEnvelopeParity(src, art, 'kernel inspect --input <missing> --json');
  const s = parseKernelEnvelope(src.stdout), a = parseKernelEnvelope(art.stdout);
  assert.equal(s.errors[0].path, '/input', '错误应指向 /input');
  assert.ok(s.errors[0].code, '错误应有 code');
  assert.equal(a.errors[0].path, s.errors[0].path, 'errors[].path 应一致');
});

// ---------- 用例 8：非法选项——内核 CLI 未知选项的错误信封一致 ----------

parityTest('内核 CLI 非法选项 --nope：两侧退出码与错误信封一致', () => {
  // 不带 --json 时内核 CLI 的错误信封走 stderr（stdout 为空）：两侧复用同一 assertParsedEnvelopeParity 严格比对 stderr 信封。
  const src = runKernel(ROOT, ['inspect', '--nope']);
  const art = runKernel(ctx.runPkgDir, ['inspect', '--nope']);
  assertExitParity(src, art, 'kernel inspect --nope');
  assert.equal(src.stdout, '', '不带 --json 时错误信息不应写 stdout');
  assert.equal(art.stdout, '', '发行包侧不带 --json 时错误信息不应写 stdout');
  assert.ok(src.stderr.includes('"ok":false') || src.stderr.includes('"ok": false'), `stderr 应是 JSON 错误信封：${src.stderr.slice(0, 200)}`);
  const s = parseKernelEnvelope(src.stderr), a = parseKernelEnvelope(art.stderr);
  assertParsedEnvelopeParity(s, a, 'kernel inspect --nope（stderr）');
  assert.equal(s.errors[0].path, '/argv/--nope', '错误应指向 /argv/--nope');
});

// ---------- 用例 9：内容包离线 parity——同装同缺行为一致 + 依赖声明离线可验 ----------

parityTest('内容包离线 parity：beiming content find 两侧行为一致；依赖声明 ^2.x 与锁文件条目离线可验', () => {
  // 依赖声明：源码 package.json 必须声明 beiming-engine ^2.x（离线可验，不访问 registry）。
  assert.ok(CONTENT_PKG && /^\^2\./.test(CONTENT_PKG), `package.json 应声明 beiming-engine ^2.x，实际 ${CONTENT_PKG}`);
  // 锁文件条目：package-lock.json 里的 beiming-engine 条目存在且 name 正确（离线可验）。
  const lockPath = path.join(ROOT, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    const entry = lock.packages?.['node_modules/beiming-engine'];
    assert.ok(entry, 'package-lock.json 应有 node_modules/beiming-engine 条目');
    // npm 省略条目里与键名重复的 name 字段：有就核对，没有也不强求。
    if (entry.name !== undefined) assert.equal(entry.name, 'beiming-engine', '锁文件条目的 name 应为 beiming-engine');
    assert.ok(/^\d+\./.test(entry.version ?? ''), `锁文件条目应有版本号，实际 ${entry.version}`);
  }
  // 行为 parity：调用已声明子命令 `content find`——没装内容包时两侧都按 env.missing-content 退出 3（同缺）；
  // 源码已装时运行解包目录已离线同步单个 node_modules/beiming-engine，两侧必须退出 0 并返回一致的候选 JSON 信封（同装）。
  const cmdArgs = ['content', 'find', '水墨', '--kind', 'style', '--top', '3', '--json'];
  const src = runCli(ROOT, cmdArgs);
  const art = runCli(ctx.runPkgDir, cmdArgs);
  assertExitParity(src, art, 'beiming content find --json');
  if (!ctx.contentPackSynced) {
    assert.equal(src.code, 3, `源码侧缺内容包时应退出 3，实际 ${src.code}`);
    assert.equal(art.code, 3, `发行包侧缺内容包时应同样退出 3（同缺同行为），实际 ${art.code}`);
    assertTextParity(src, art, 'beiming content find --json（同缺）');
    assert.match(src.stderr, /env\.missing-content/, '缺内容包时应给出 env.missing-content 诊断');
  } else {
    assert.equal(src.code, 0, `源码侧已装内容包时 content find 应退出 0，实际 ${src.code}：${src.stderr}`);
    assert.equal(art.code, 0, `发行包侧已装内容包时 content find 应退出 0，实际 ${art.code}：${art.stderr}`);
    assertEnvelopeParity(src, art, 'beiming content find --json（同装）');
    assertJsonParity(src, art, 'beiming content find --json（同装）');
    assert.equal(stripMeta(art.stderr, ctx.runPkgDir), stripMeta(src.stderr), 'beiming content find --json（同装）：stderr 不一致');
    const env = parseJsonOutput(src, 'beiming content find --json（源码）').value;
    assert.equal(env.ok, true, 'content find 成功信封 ok 应为 true');
    assert.equal(env.exitCode, 0, 'content find 成功信封 exitCode 应为 0');
    assert.equal(env.command, 'content', 'content find 成功信封 command 应为 content');
    assert.equal(env.error, null, 'content find 成功信封 error 应为 null');
    const candidates = env.data?.candidates;
    assert.ok(Array.isArray(candidates) && candidates.length > 0 && candidates.length <= 3,
      `content find 水墨 --kind style --top 3 应返回 1..3 条候选，实际 ${candidates?.length}`);
    for (const item of candidates) {
      assert.ok(typeof item.id === 'string' && item.id.length > 0, '候选条目应有非空 id');
      assert.equal(item.kind, 'style', `候选条目 kind 应为 style，实际 ${item.kind}`);
      assert.ok(typeof item.title === 'string' && item.title.length > 0, '候选条目应有非空 title');
      assert.ok(typeof item.path === 'string' && item.path.length > 0, '候选条目应有非空 path');
    }
  }
});

// ---------- 用例 10（单侧隔离）：解包目录的 node_modules 隔离——祖先链上不存在可被误解析的 node_modules ----------

test('隔离核验：临时解包目录的祖先链上没有 node_modules（发行包侧不会串到仓库依赖）', () => {
  const foundRaw = findNodeModulesInAncestors(ctx.pkgDir);
  assert.equal(foundRaw, null, `纯解包目录及其祖先链上不应有 node_modules，实际找到 ${foundRaw}`);
  // 运行目录仅允许在源码侧已装内容包时离线同步单个 node_modules/beiming-engine；其严格祖先链上绝不能有 node_modules。
  const foundRunAncestor = findNodeModulesInAncestors(path.dirname(ctx.runPkgDir));
  assert.equal(foundRunAncestor, null, `运行解包目录的祖先链上不应有 node_modules，实际找到 ${foundRunAncestor}`);
  if (ctx.contentPackSynced) {
    const nmEntries = readdirSync(path.join(ctx.runPkgDir, 'node_modules'));
    assert.deepEqual(nmEntries, ['beiming-engine'], `运行解包目录的 node_modules 应只含离线同步的 beiming-engine，实际：${nmEntries.join(', ')}`);
  } else {
    assert.equal(findNodeModulesInAncestors(ctx.runPkgDir), null, '未同步内容包时运行解包目录也不应有 node_modules');
  }
});

// ---------- 用例 11：tarball 内 package.json 与源码声明一致（发行包可复现性） ----------

parityTest('tarball 复现性：解包后的 package.json 与源码声明的 name/version/bin/engines 一致', () => {
  const { rootPkg } = ctx;
  for (const key of ['name', 'version', 'type', 'bin', 'engines']) {
    assert.deepEqual(rootPkg[key], PKG[key], `发行包 package.json 的 ${key} 应与源码一致`);
  }
  for (const key of ['dependencies']) {
    assert.deepEqual(rootPkg[key], PKG[key], `发行包 package.json 的 ${key} 应与源码一致`);
  }
});

// ---------- 用例 12（单侧审计）：optionalDependencies 不含零引用的 uWebSockets.js ----------

test('依赖瘦身：uWebSockets.js 不在 optionalDependencies，核心离屏与浏览器可选依赖保留', () => {
  const opt = ctx.rootPkg.optionalDependencies ?? {};
  assert.equal('uWebSockets.js' in opt, false, '发行包 optionalDependencies 不应包含零引用的 uWebSockets.js');
  for (const keep of ['@napi-rs/canvas', 'bufferutil', 'playwright-core', 'webgpu']) {
    assert.ok(keep in opt, `optionalDependencies 应保留 ${keep}`);
  }
  assert.ok('uWebSockets.js' in (PKG.devDependencies ?? {}), '仓库 devDependencies 应保留 uWebSockets.js 供仓内页面帧宿主测试');
});

// ---------- 用例 13：发行包内 README.md / skills/ 与源码 README.zh-CN.md 零相对死链 ----------

const FENCE = /^```(\w*)\n([\s\S]*?)^```$/gm;
const ZH_STRUCTURED_ADDRESS_RE =
  /(?:[\u4e00-\u9fff]{2,6}(?:省|市|自治区))?[\u4e00-\u9fff]{1,6}(?:区|县)(?:[\u4e00-\u9fff]{1,8}(?:镇|乡|街道|园区|新区|开发区))?(?:[\u4e00-\u9fffA-Za-z0-9]{1,16}(?:路|街|大道|巷|弄|园|社区|大厦|中心|广场)|\d+\s*号)|[\u4e00-\u9fff]{2,10}(?:路|街|大道|巷|弄)\s*\d+\s*号(?:[\u4e00-\u9fffA-Za-z0-9\s]{0,20}(?:栋|座|幢|号楼|单元|室|层|园|社区|大厦|中心|广场))?/;
const EN_STRUCTURED_ADDRESS_RE =
  /(?:(?:Building|Bldg|Suite|Ste|Unit|Room|Floor|Fl)\.?\s+[A-Za-z0-9-]+(?:\s*,\s*[A-Za-z0-9\s.'-]{2,50})*,\s*(?:No\.?\s*)?\d+\s+[A-Za-z][A-Za-z\s.'-]{1,30}\s+(?:Road|Rd|Street|St|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Parkway|Pkwy)\b|(?:No\.?\s*)?\b\d{1,5}\s+[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3}\s+(?:Road|Rd|Street|St|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Parkway|Pkwy)\b|\b(?:Building|Bldg|Suite|Ste|Unit)\s+[A-Z0-9-]+\s*,\s*[A-Z][A-Za-z0-9\s.'-]{1,50}\s+(?:Park|Community|Center|Centre|Plaza|Tower|Mansion)\b)/;
const FOOTER_BRAND_ALLOWLIST = new Set([
  'WonderX · 万有戏（上海）文化科技有限公司',
  '万有戏（上海）文化科技有限公司 · WonderX',
]);
const FOOTER_CONTACT_ALLOWLIST = new Set([
  '<a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a>',
]);
const FOOTER_TAGLINE_ALLOWLIST = new Set([
  'Every story finds its listener.',
  '万物有戏，各有知音',
]);

function assertNoStreetAddress(text, label) {
  assert.doesNotMatch(text, ZH_STRUCTURED_ADDRESS_RE, `${label} 不得含公司实体街道地址`);
  assert.doesNotMatch(text, EN_STRUCTURED_ADDRESS_RE, `${label} 不得含公司实体街道地址`);
}

function assertFooterAllowlist(md, label) {
  const withoutFences = md.replace(FENCE, '');
  const subMatches = [...withoutFences.matchAll(/<sub>([\s\S]*?)<\/sub>/gi)];
  const footerMatches = subMatches.filter(m => /WonderX|万有戏|wonderx\.video/i.test(m[1]));
  assert.equal(footerMatches.length, 1, `${label} 必须有且仅有 1 个 WonderX 页脚 <sub>...</sub>`);
  assert.equal(subMatches.at(-1)?.[1], footerMatches[0][1], `${label} WonderX 页脚 <sub> 必须位于所有 <sub> 之末`);
  const lines = footerMatches[0][1].trim().split(/<br\s*\/?>/i).map(line => line.trim()).filter(Boolean);
  assert.equal(lines.length, 3, `${label} 页脚 <sub>...</sub> 只能包含品牌、联系方式、标语 3 行，实际 ${lines.length} 行`);
  assert.ok(FOOTER_BRAND_ALLOWLIST.has(lines[0]), `${label} 页脚第 1 行不在品牌白名单内：${lines[0]}`);
  assert.ok(FOOTER_CONTACT_ALLOWLIST.has(lines[1]), `${label} 页脚第 2 行不在联系方式白名单内：${lines[1]}`);
  assert.ok(FOOTER_TAGLINE_ALLOWLIST.has(lines[2]), `${label} 页脚第 3 行不在标语白名单内：${lines[2]}`);
}

function collectRelativeDocLinks(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  const mdRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const htmlRe = /(?:href|src)="([^"]+)"/g;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    for (const m of [...line.matchAll(mdRe), ...line.matchAll(htmlRe)]) {
      const raw = m[1].trim();
      if (!raw || /^(?:https?:|mailto:|#)/i.test(raw)) continue;
      out.push({ line: i + 1, raw });
    }
  }
  return out;
}

test('文档链接卫生：发行包内 README.md、skills/**/*.md 与 README.zh-CN.md 无指向未入包路径的相对死链，且包内 README.md 为英文默认并兼容 npmjs.com', () => {
  const { pkgDir } = ctx;
  const packedFiles = new Set(ctx.declaredPaths.map(p => String(p).replaceAll('\\', '/')));
  const packedReadme = readFileSync(path.join(pkgDir, 'README.md'), 'utf8');
  assert.match(packedReadme, /English · \[简体中文\]\(https:\/\/github\.com\/zz8011\/beiming-engine\/blob\/main\/README\.zh-CN\.md\)/,
    '发行包 README.md 顶部须为英文默认且含 GitHub 绝对中文链接');
  assert.match(packedReadme, /^## What It Is$/m, '发行包 README.md 须为英文默认正文');
  assertNoStreetAddress(packedReadme, '发行包 README.md');
  assertFooterAllowlist(packedReadme, '发行包 README.md');
  assert.equal(existsSync(path.join(ROOT, 'README.en.md')), false, '仓库根目录不得保留旧 README.en.md');
  const docEntries = [
    { rel: 'README.md', text: packedReadme },
    ...ctx.declaredPaths
      .map(p => String(p).replaceAll('\\', '/'))
      .filter(p => p.startsWith('skills/') && p.endsWith('.md'))
      .map(rel => ({ rel, text: readFileSync(path.join(pkgDir, rel), 'utf8') })),
  ];
  if (existsSync(path.join(ROOT, 'README.zh-CN.md'))) {
    const zhReadme = readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf8');
    assertNoStreetAddress(zhReadme, 'README.zh-CN.md');
    assertFooterAllowlist(zhReadme, 'README.zh-CN.md');
    docEntries.push({ rel: 'README.zh-CN.md', text: zhReadme });
  }
  const dead = [];
  for (const { rel, text } of docEntries) {
    const base = path.posix.dirname(rel);
    for (const { line, raw } of collectRelativeDocLinks(text)) {
      const target = raw.split('#')[0].split('?')[0];
      if (!target) continue;
      const joined = target.startsWith('/') ? path.posix.normalize(target.slice(1)) : path.posix.normalize(path.posix.join(base, target));
      if (joined.startsWith('..')) { dead.push(`${rel}:${line} -> ${raw}（越出包根）`); continue; }
      const clean = joined.replace(/\/$/, '');
      if (!packedFiles.has(clean)) dead.push(`${rel}:${line} -> ${raw}（未入包：${clean}）`);
    }
  }
  assert.deepEqual(dead, [], `发行包文档存在指向未入包路径的相对死链：\n${dead.join('\n')}`);
});

test('文档地址与页脚白名单负测：注入合成街道地址或越界页脚段时门禁必红', () => {
  assert.throws(() => assertNoStreetAddress('上海市某某区示例镇虚拟路999号示例园Z栋', 'bad-zh-addr'), /公司实体街道地址/);
  assert.throws(() => assertNoStreetAddress('Building Z, Example Park, No. 999 Demo Road, Sample District, Shanghai', 'bad-en-addr'), /公司实体街道地址/);
  assert.throws(
    () => assertFooterAllowlist(
      '<sub>WonderX · 万有戏（上海）文化科技有限公司<br><a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a><br>Every story finds its listener.<br>上海市某某区示例镇虚拟路999号示例园Z栋</sub>',
      'bad-footer-extra-line',
    ),
    /页脚 <sub>\.\.\.<\/sub> 只能包含品牌、联系方式、标语 3 行/,
  );
  assert.doesNotThrow(() => assertNoStreetAddress('万有戏（上海）文化科技有限公司 · Shanghai', 'broad-region-ok'));
});

// ---------- 用例 14：内置 beiming-for3D CLI 两侧等价（--version 与 spec） ----------

parityTest('内置 beiming-for3D CLI：beiming for3d --version 两侧退出码 0 且输出一致', () => {
  const src = runCli(ROOT, ['for3d', '--version']);
  const art = runCli(ctx.runPkgDir, ['for3d', '--version']);
  assertTextParity(src, art, 'beiming for3d --version');
  assert.equal(src.code, 0, `源码侧 for3d --version 应退出 0，实际 ${src.code}：${src.stderr}`);
  assert.match(src.stdout, /^beiming-for3d \d+\.\d+/);
});

// ---------- 用例 15：R3D 预编译安装器干跑两侧等价（--dry-run --json） ----------

parityTest('R3D 安装器干跑：beiming install r3d --dry-run --json 两侧退出码 0 且信封一致', () => {
  const src = runCli(ROOT, ['install', 'r3d', '--dry-run', '--json']);
  const art = runCli(ctx.runPkgDir, ['install', 'r3d', '--dry-run', '--json']);
  assertEnvelopeParity(src, art, 'beiming install r3d --dry-run --json');
  const env = parseJsonOutput(src, 'beiming install r3d --dry-run --json（源码）').value;
  assert.equal(env.ok, true);
  assert.ok(['dry-run', 'pending-release'].includes(env.data?.status), `dry-run 状态应为 dry-run 或 pending-release，实际 ${env.data?.status}`);
  assert.equal(env.data?.dryRun, true);
  assert.ok(typeof env.data?.platform === 'string' && env.data.platform.length > 0);
  assert.ok(typeof env.data?.version === 'string' && env.data.version.length > 0);
});

// ---------- 用例 16：MCP 双条目登记预演两侧等价（beiming + beiming-for3d） ----------

parityTest('MCP 双条目预演：beiming mcp setup claude 两侧退出码 0 且同时列出 beiming 与 beiming-for3d', () => {
  const src = runCli(ROOT, ['mcp', 'setup', 'claude']);
  const art = runCli(ctx.runPkgDir, ['mcp', 'setup', 'claude']);
  assertTextParity(src, art, 'beiming mcp setup claude');
  assert.equal(src.code, 0, `源码侧 mcp setup claude 应退出 0，实际 ${src.code}：${src.stderr}`);
  assert.match(src.stdout, /claude mcp add .*beiming mcp connect/);
  assert.match(src.stdout, /claude mcp add .*beiming for3d mcp/);
});

// ---------- 自检：信封比对器反变异守卫（单侧辅助测试，不计入 parityCases） ----------

test('assertParsedEnvelopeParity：单数信封 payloads（outputs/warnings/runJson/data）与复数信封（runId/errors[].message）差异必红', () => {
  const baseSingular = {
    schemaVersion: 1, ok: false, exitCode: 2, command: 'beiming',
    error: { code: 'usage.unknown-subcommand', message: '未知子命令', hint: '看 --help' },
    outputs: [], runJson: null, warnings: [], data: null,
  };
  assertParsedEnvelopeParity(baseSingular, structuredClone(baseSingular), 'singular-ok');
  assert.throws(() => assertParsedEnvelopeParity(baseSingular, { ...baseSingular, outputs: [{ path: 'a' }] }, 'mut-outputs'), /outputs/);
  assert.throws(() => assertParsedEnvelopeParity(baseSingular, { ...baseSingular, warnings: [{ code: 'w' }] }, 'mut-warnings'), /warnings/);
  assert.throws(() => assertParsedEnvelopeParity(baseSingular, { ...baseSingular, runJson: 'out/run.json' }, 'mut-runJson'), /runJson/);
  assert.throws(() => assertParsedEnvelopeParity(baseSingular, { ...baseSingular, data: { x: 1 } }, 'mut-data'), /data/);

  const basePlural = {
    ok: false,
    runId: 'run_src_1',
    errors: [{ code: 'INVALID_ARGUMENT', legacyCode: 'contract.bad-value', message: '缺少输入文件', path: '/input' }],
  };
  assertParsedEnvelopeParity(basePlural, { ...basePlural, runId: 'run_art_2' }, 'plural-ok');
  assert.throws(() => assertParsedEnvelopeParity(basePlural, { ...basePlural, runId: '' }, 'mut-runId-empty'), /runId/);
  assert.throws(() => assertParsedEnvelopeParity(basePlural, {
    ...basePlural,
    runId: 'run_art_2',
    errors: [{ ...basePlural.errors[0], message: '另一条错误消息' }],
  }, 'mut-message'), /errors\[\]\.message/);
});

// ---------- 收口：双侧比对分母精确守卫 ----------

test(`比对分母：parity_cases 精确等于 ${EXPECTED_PARITY_CASES}（0 样本或删减双侧用例均判 FAIL）`, () => {
  console.log(`parity_cases=${parityCases}`);
  assert.equal(parityCases, EXPECTED_PARITY_CASES, `双侧 parity 用例数应精确等于 ${EXPECTED_PARITY_CASES}，实际 ${parityCases}：存在用例被跳过或删减`);
});