// asset.forma 的离线自测：正反例覆盖求值、五种格式导出、魔数校验、语法面与参数校验。
//
// 跑的是 forma 的 WASM 通道，不需要 Rust 工具链，也不起子进程。
//   node --test beiming/cards/asset/forma/selftest.test.mjs
// 文末的 P1-2 隔离回归例外：它另起一个 node 子进程，在「node_modules 里没有该包」的空目录里加载本卡。
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { cp, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { create, describe, evaluate, exportBytes, FORMA_FORMATS, preservesModuleSymlinks, renderBlueprint, renderPreview } from './index.mjs';

/** 一个最小但完整的零件：带中心孔与四角孔的底板。 */
const PART = `
flange = box(4, 2, 0.4)
  | cut(cyl(0.5, 1.0))
  | cut(cyl(0.25, 1.0), at=[(-1.4,-0.5,0), (-1.4,0.5,0), (1.4,-0.5,0), (1.4,0.5,0)])
`;

test('求值交出水密且无流形的观测', async () => {
  const obs = await evaluate(PART);
  assert.equal(obs.ok, true);
  assert.match(obs.text, /WT=ok/, '零件应水密');
  assert.match(obs.text, /NM=0/, '不应有非流形边');
});

test('五种格式都能导出，且 GLB 带 glTF 魔数', async () => {
  assert.deepEqual([...FORMA_FORMATS], ['glb', 'step', '3mf', 'stl', 'obj']);
  for (const fmt of FORMA_FORMATS) {
    const bytes = await exportBytes(PART, fmt);
    assert.ok(bytes instanceof Uint8Array, `${fmt} 应返回 Uint8Array`);
    assert.ok(bytes.length > 100, `${fmt} 应有实质内容（实得 ${bytes.length}）`);
    if (fmt === 'glb') {
      assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'glTF', 'GLB 魔数');
    }
  }
});

test('PNG 预览与 SVG 蓝图是可识别的文档', async () => {
  const png = await renderPreview(PART, 256);
  assert.equal(png[0], 0x89, 'PNG 高字节魔数');
  assert.equal(png[1], 0x50, 'PNG 低字节魔数（P）');
  const svg = await renderBlueprint(PART);
  assert.ok(svg.includes('<svg'), 'SVG 应是合法文档');
});

test('语法面可取：总规格与分主题', async () => {
  const spec = await describe();
  assert.ok(spec.includes('Forma-Pipe'), '总规格应含 Forma-Pipe');
  const gbnf = await describe({ gbnf: true });
  assert.match(gbnf, /root\s*::=/, 'gbnf 应有 root 规则');
  const topic = await describe({ topic: 'deform' });
  assert.ok(topic.length > 0, 'deform 主题应有内容');
});

test('create 交出格式、字节与尺寸，withPreview 时多一份 PNG', async () => {
  const plain = await create({ code: PART });
  assert.equal(plain.ok, true);
  assert.equal(plain.format, 'glb');
  assert.ok(plain.size > 100);
  assert.equal(plain.preview, undefined, '没要预览就不该带 preview');

  const withPreview = await create({ code: PART, withPreview: true });
  assert.ok(withPreview.preview instanceof Uint8Array);
  assert.equal(withPreview.preview[0], 0x89);
});

test('确定性：同一段源码两次导出逐字节相同', async () => {
  const a = await exportBytes(PART, 'glb');
  const b = await exportBytes(PART, 'glb');
  assert.equal(Buffer.from(a).toString('hex'), Buffer.from(b).toString('hex'), '两次导出应逐字节一致');
});

test('反例：非法格式、空源码、多余字段、坏语法都报错', async () => {
  await assert.rejects(() => exportBytes(PART, 'fbx'), /不支持的导出格式/);
  await assert.rejects(() => exportBytes('', 'glb'), /code 必须是非空字符串/);
  await assert.rejects(() => exportBytes('   ', 'glb'), /code 必须是非空字符串/);
  await assert.rejects(() => create({ code: PART, bogus: 1 }), /不认识字段/);
  await assert.rejects(() => create(null), /params 必须是普通对象/);
  await assert.rejects(() => create({ code: 'box 4 2 0.4' }), /unknown identifier|求值失败/, '空格分隔的旧写法应报错');
  await assert.rejects(() => renderPreview(PART, 32), /\[64, 4096\]/);
  await assert.rejects(() => renderPreview(PART, 5000), /\[64, 4096\]/);
});

test('preservesModuleSymlinks 按序解析、后者覆盖前者（last-flag-wins），引号值与前缀不误判', () => {
  const cases = [
    ['默认关闭', [], {}, false],
    ['NODE_PRESERVE_SYMLINKS=1 开启', [], { NODE_PRESERVE_SYMLINKS: '1' }, true],
    ['NODE_PRESERVE_SYMLINKS=1 被 NODE_OPTIONS 关覆盖', [], { NODE_PRESERVE_SYMLINKS: '1', NODE_OPTIONS: '--no-preserve-symlinks' }, false],
    ['argv 开', ['--preserve-symlinks'], {}, true],
    ['argv 下划线开', ['--preserve_symlinks'], {}, true],
    ['argv 关', ['--no-preserve-symlinks'], {}, false],
    ['argv 下划线关', ['--no_preserve_symlinks'], {}, false],
    ['NODE_OPTIONS 开 -> argv 关', ['--no-preserve-symlinks'], { NODE_OPTIONS: '--preserve-symlinks' }, false],
    ['NODE_OPTIONS 关 -> argv 开', ['--preserve-symlinks'], { NODE_OPTIONS: '--no-preserve-symlinks' }, true],
    ['开 -> 关', [], { NODE_OPTIONS: '--preserve-symlinks --no-preserve-symlinks' }, false],
    ['关 -> 开', [], { NODE_OPTIONS: '--no-preserve-symlinks --preserve_symlinks' }, true],
    ['下划线 开 -> 关', [], { NODE_OPTIONS: '--preserve_symlinks --no_preserve_symlinks' }, false],
    ['下划线 关 -> 开', [], { NODE_OPTIONS: '--no_preserve_symlinks --preserve-symlinks' }, true],
    ['-- 停止，其后脚本参数不算', [], { NODE_OPTIONS: '-- --preserve-symlinks' }, false],
    ['引号值内 --preserve-symlinks 不算', [], { NODE_OPTIONS: '--title="x --preserve-symlinks y"' }, false],
    ['引号值内 --preserve_symlinks 不算', [], { NODE_OPTIONS: '--title="x --preserve_symlinks y"' }, false],
    ['前缀 --preserve-symlinks-main 不算', [], { NODE_OPTIONS: '--preserve-symlinks-main' }, false],
    ['前缀 --preserve_symlinks_main 不算', [], { NODE_OPTIONS: '--preserve_symlinks_main' }, false],
    ['值内 TAB 不拆出 --no-preserve-symlinks', [], { NODE_OPTIONS: '--preserve-symlinks --title=x\t--no-preserve-symlinks' }, true],
    ['值内 LF 不拆出 --no-preserve-symlinks', [], { NODE_OPTIONS: '--preserve-symlinks --title=x\n--no-preserve-symlinks' }, true],
  ];
  for (const [label, execArgv, env, expected] of cases) {
    assert.equal(preservesModuleSymlinks(execArgv, env), expected, label);
  }
});

test('preservesModuleSymlinks 是纯函数：显式参数不受全局 process.env 影响', () => {
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--preserve-symlinks';
  try {
    assert.equal(preservesModuleSymlinks([], { NODE_OPTIONS: '--no-preserve-symlinks' }), false, '显式 env 关闭时全局开启也不影响');
    assert.equal(preservesModuleSymlinks([], {}), false, '不读全局 env');
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = saved;
  }
});

test('preservesModuleSymlinks 缺省 env 或传 null/undefined 时回退 process.env 且不抛 TypeError', () => {
  const savedOptions = process.env.NODE_OPTIONS;
  const savedPreserve = process.env.NODE_PRESERVE_SYMLINKS;
  try {
    delete process.env.NODE_OPTIONS;
    process.env.NODE_PRESERVE_SYMLINKS = '1';
    assert.equal(preservesModuleSymlinks([]), true, '单参数调用回退 process.env');
    assert.equal(preservesModuleSymlinks([], undefined), true, '显式 undefined 回退 process.env');
    assert.equal(preservesModuleSymlinks([], null), true, '显式 null 回退 process.env');
    process.env.NODE_PRESERVE_SYMLINKS = '0';
    assert.equal(preservesModuleSymlinks([]), false, 'process.env 关闭时单参数调用为 false');
  } finally {
    if (savedOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedOptions;
    if (savedPreserve === undefined) delete process.env.NODE_PRESERVE_SYMLINKS; else process.env.NODE_PRESERVE_SYMLINKS = savedPreserve;
  }
});

const FORMA_SRC = new URL('../../../../packages/forma/', import.meta.url);
const INSTALLED_PKG = join('node_modules', 'beiming-forma-3d');

/** 自 dir 起沿祖先链（含 realpath）找实际包含 beiming-forma-3d 的 node_modules，命中则返回该祖先目录，否则 null。 */
function ancestorWithInstalledForma(dir) {
  const walk = (start) => {
    for (let cur = start; ; cur = dirname(cur)) {
      if (existsSync(join(cur, INSTALLED_PKG))) return cur;
      if (dirname(cur) === cur) return null;
    }
  };
  const direct = walk(dir);
  if (direct) return direct;
  try {
    const real = realpathSync(dir);
    if (real !== dir) return walk(real);
  } catch { /* 路径不存在时按未命中处理 */ }
  return null;
}

/** 铺出源码仓 `npm ci --omit=dev` 之后的布局：资产卡 + 随源码交付的 packages/forma；node_modules 在，但没有该包。 */
async function materializeOmitDev(root) {
  const cardDir = join(root, 'beiming', 'cards', 'asset', 'forma');
  const pkgDir = join(root, 'packages', 'forma');
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await mkdir(cardDir, { recursive: true });
  await mkdir(pkgDir, { recursive: true });
  await copyFile(fileURLToPath(new URL('./index.mjs', import.meta.url)), join(cardDir, 'index.mjs'));
  await copyFile(new URL('package.json', FORMA_SRC), join(pkgDir, 'package.json'));
  await cp(new URL('lib/', FORMA_SRC), join(pkgDir, 'lib'), { recursive: true });
  await cp(new URL('wasm/', FORMA_SRC), join(pkgDir, 'wasm'), { recursive: true });
  return { cardDir, pkgDir };
}

/** 在隔离布局里起一个 node 子进程加载本卡并求值，回传 {ok, text} 或 {ok:false, code, message}。 */
function evaluateInIsolation(root, cardDir, flags = [], nodeEnv = {}, clearStartupEnv = false) {
  const script = `
    const { evaluate } = await import(process.argv[1]);
    if (${clearStartupEnv}) {
      delete process.env.NODE_OPTIONS;
      delete process.env.NODE_PRESERVE_SYMLINKS;
    }
    try {
      process.stdout.write(JSON.stringify(await evaluate(process.argv[2])));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message).slice(0, 300) }));
    }`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PRESERVE_SYMLINKS;
  Object.assign(env, nodeEnv);
  return JSON.parse(execFileSync(process.execPath, [...flags, '--input-type=module', '-e', script, pathToFileURL(join(cardDir, 'index.mjs')).href, PART], { cwd: root, env, encoding: 'utf8' }));
}

/** 导入期临时清空 NODE_OPTIONS、求值前恢复：验证「启动快照 + 求值时 env」双参考（P2-5）。 */
function evaluateWithImportTimeClear(root, cardDir, nodeEnv = {}) {
  const script = `
    const savedOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    const { evaluate } = await import(process.argv[1]);
    if (savedOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedOptions;
    try {
      process.stdout.write(JSON.stringify(await evaluate(process.argv[2])));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message).slice(0, 300) }));
    }`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PRESERVE_SYMLINKS;
  Object.assign(env, nodeEnv);
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(join(cardDir, 'index.mjs')).href, PART], { cwd: root, env, encoding: 'utf8' }));
}

/** 在隔离布局里起 node 子进程加载本卡并调用 describe()，回传 {ok, text} 或 {ok:false, code, message}。 */
function describeInIsolation(root, cardDir, flags = [], nodeEnv = {}) {
  const script = `
    const { describe } = await import(process.argv[1]);
    try {
      process.stdout.write(JSON.stringify({ ok: true, text: String(await describe()).slice(0, 120) }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message).slice(0, 300) }));
    }`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PRESERVE_SYMLINKS;
  Object.assign(env, nodeEnv);
  return JSON.parse(execFileSync(process.execPath, [...flags, '--input-type=module', '-e', script, pathToFileURL(join(cardDir, 'index.mjs')).href], { cwd: root, env, encoding: 'utf8' }));
}

/** 导入后迁址：把卡目录改名到物理位置并以原路径软链指回，随后求值前改 env，回传 {ok, ...} 或 {ok:false, code, message}。 */
function relocateAfterImportAndEvaluate(root, cardDir, physicalCard, mode) {
  const script = `
    import { rename, symlink } from 'node:fs/promises';
    import { dirname } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const { evaluate } = await import(process.argv[1]);
    const cardDir = dirname(fileURLToPath(process.argv[1]));
    await rename(cardDir, process.argv[2]);
    await symlink(process.argv[2], cardDir, 'junction');
    if (process.argv[3] === 'NODE_PRESERVE_SYMLINKS') process.env.NODE_PRESERVE_SYMLINKS = '1';
    else process.env.NODE_OPTIONS = '--preserve-symlinks';
    try {
      process.stdout.write(JSON.stringify(await evaluate(process.argv[4])));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message).slice(0, 300) }));
    }`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PRESERVE_SYMLINKS;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(join(cardDir, 'index.mjs')).href, physicalCard, mode, PART], { cwd: root, env, encoding: 'utf8' }));
}

test('P1-2：node_modules 里没有 beiming-forma-3d（npm ci --omit=dev）时，仍加载随源码交付的 Forma 并求值水密零件', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forma-omit-dev-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { cardDir } = await materializeOmitDev(root);
  assert.equal(ancestorWithInstalledForma(dirname(root)), null, '隔离目录的祖先链不得含 node_modules/beiming-forma-3d，否则隐式依赖会掩盖缺包');
  assert.equal(existsSync(join(root, INSTALLED_PKG)), false, '隔离布局里不该有已安装的包');
  const obs = evaluateInIsolation(root, cardDir);
  assert.equal(obs.ok, true, JSON.stringify(obs));
  assert.match(obs.text, /WT=ok/, `零件应水密：${obs.text}`);
  assert.match(obs.text, /NM=0/, `不应有非流形边：${obs.text}`);
  t.diagnostic(`P1-2 隔离样本 1 例：缺包环境求值通过，观测文本 ${JSON.stringify(obs.text)}`);
});

test('祖先目录含不含 Forma 的普通 node_modules 时不误拒，仅拦截实际含 beiming-forma-3d 的祖先', async (t) => {
  const outer = await mkdtemp(join(tmpdir(), 'forma-ancestor-nm-'));
  t.after(() => rm(outer, { recursive: true, force: true }));
  await mkdir(join(outer, 'node_modules', 'unrelated-pkg'), { recursive: true });
  const nested = join(outer, 'workspace');
  const { cardDir } = await materializeOmitDev(nested);
  assert.equal(ancestorWithInstalledForma(dirname(nested)), null, '不含 beiming-forma-3d 的祖先 node_modules 不应被误拒');
  const obs = evaluateInIsolation(nested, cardDir);
  assert.equal(obs.ok, true, JSON.stringify(obs));
  assert.match(obs.text, /WT=ok/);

  await mkdir(join(outer, INSTALLED_PKG), { recursive: true });
  assert.equal(ancestorWithInstalledForma(dirname(nested)), outer, '祖先含 node_modules/beiming-forma-3d 时必须命中');
});

test('保留符号链接时仅沿逻辑祖先解析 Forma', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forma-preserve-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { cardDir } = await materializeOmitDev(join(root, 'logical'));
  const physical = join(root, 'physical');
  const { cardDir: physicalCard } = await materializeOmitDev(physical);
  await mkdir(join(physical, INSTALLED_PKG), { recursive: true });
  await rm(cardDir, { recursive: true });
  await symlink(physicalCard, cardDir, 'junction');
  for (const [name, flags, env, clearStartupEnv] of [
    ['argv', ['--preserve-symlinks'], {}],
    ['argv underscore', ['--preserve_symlinks'], {}],
    ['NODE_OPTIONS', [], { NODE_OPTIONS: '--preserve-symlinks' }],
    ['NODE_OPTIONS quoted', [], { NODE_OPTIONS: '--trace-warnings "--preserve-symlinks"' }],
    ['NODE_OPTIONS underscore', [], { NODE_OPTIONS: '--trace-warnings "--preserve_symlinks"' }],
    ['NODE_OPTIONS snapshot', [], { NODE_OPTIONS: '--preserve-symlinks' }, true],
    ['NODE_PRESERVE_SYMLINKS snapshot', [], { NODE_PRESERVE_SYMLINKS: '1' }, true],
  ]) {
    await t.test(name, () => {
      const obs = evaluateInIsolation(root, cardDir, flags, env, clearStartupEnv);
      assert.equal(obs.ok, true, JSON.stringify({ flags, env, obs }));
      assert.match(obs.text, /WT=ok/);
    });
  }
  const mainOnly = evaluateInIsolation(root, cardDir, [], { NODE_OPTIONS: '--preserve-symlinks-main' });
  assert.equal(mainOnly.code, 'ERR_MODULE_NOT_FOUND', JSON.stringify(mainOnly));
  assert.match(mainOnly.message, /beiming-forma-3d/);
});

test('P2-5：导入期临时清空 NODE_OPTIONS、求值前恢复，仍按当前 env 保留解析', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forma-import-clear-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { cardDir } = await materializeOmitDev(join(root, 'logical'));
  const physical = join(root, 'physical');
  const { cardDir: physicalCard } = await materializeOmitDev(physical);
  await mkdir(join(physical, INSTALLED_PKG), { recursive: true });
  await rm(cardDir, { recursive: true });
  await symlink(physicalCard, cardDir, 'junction');
  const obs = evaluateWithImportTimeClear(root, cardDir, { NODE_OPTIONS: '--preserve-symlinks' });
  assert.equal(obs.ok, true, JSON.stringify(obs));
  assert.match(obs.text, /WT=ok/);
});

test('P1-1：NODE_OPTIONS 仅按 ASCII 空格 0x20 拆词，值内 TAB/LF 不把 --no-preserve-symlinks 误拆成关开关', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forma-ascii-token-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { cardDir } = await materializeOmitDev(join(root, 'logical'));
  const physical = join(root, 'physical');
  const { cardDir: physicalCard } = await materializeOmitDev(physical);
  await mkdir(join(physical, INSTALLED_PKG), { recursive: true });
  await rm(cardDir, { recursive: true });
  await symlink(physicalCard, cardDir, 'junction');
  for (const [name, ws] of [['TAB', '\t'], ['LF', '\n']]) {
    await t.test(name, () => {
      const nodeOptions = `--preserve-symlinks --title=x${ws}--no-preserve-symlinks`;
      const obs = describeInIsolation(root, cardDir, [], { NODE_OPTIONS: nodeOptions });
      assert.equal(obs.ok, true, JSON.stringify({ nodeOptions, obs }));
      assert.match(obs.text, /Forma-Pipe/, `describe() 应返回规格：${obs.text}`);
    });
  }
});

test('P1-2：导入后目录迁址软链 + 求值前改 env，仍原样抛 ERR_MODULE_NOT_FOUND 不静默回退', async (t) => {
  for (const mode of ['NODE_OPTIONS', 'NODE_PRESERVE_SYMLINKS']) {
    await t.test(mode, async () => {
      const root = await mkdtemp(join(tmpdir(), 'forma-relocate-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const { cardDir } = await materializeOmitDev(join(root, 'logical'));
      const physical = join(root, 'physical');
      await mkdir(join(physical, INSTALLED_PKG), { recursive: true });
      const physicalCard = join(physical, 'forma');
      const obs = relocateAfterImportAndEvaluate(root, cardDir, physicalCard, mode);
      assert.equal(obs.ok, false, JSON.stringify({ mode, obs }));
      assert.equal(obs.code, 'ERR_MODULE_NOT_FOUND', JSON.stringify({ mode, obs }));
      assert.match(obs.message, /beiming-forma-3d/);
    });
  }
});

test('物理祖先检查包条目时原样传播读取错误', async (t) => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'forma-real-error-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { cardDir } = await materializeOmitDev(root);
  const physical = join(root, 'physical');
  const hook = join(root, 'physical-path.mjs');
  await writeFile(hook, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { realpathSync, lstatSync } = fs;
    fs.realpathSync = (p, ...args) => p === ${JSON.stringify(cardDir)} ? ${JSON.stringify(physical)} : realpathSync(p, ...args);
    fs.lstatSync = (p, ...args) => {
      if (p === ${JSON.stringify(join(physical, INSTALLED_PKG))}) throw Object.assign(new Error('physical-entry'), { code: 'EACCES' });
      return lstatSync(p, ...args);
    };
    syncBuiltinESMExports();
  `);
  for (const env of [
    { NODE_OPTIONS: '--preserve-symlinks-main' }, { NODE_OPTIONS: '--preserve_symlinks_main' },
    { NODE_OPTIONS: '--title="x --preserve-symlinks y"' }, { NODE_OPTIONS: '--title="x --preserve_symlinks y"' },
    { NODE_PRESERVE_SYMLINKS: 'true' },
  ]) {
    const obs = evaluateInIsolation(root, cardDir, ['--import', pathToFileURL(hook).href], env);
    assert.equal(obs.code, 'EACCES', JSON.stringify({ env, obs }));
    assert.equal(obs.message, 'physical-entry');
  }
});

test('P1-2：Forma 模块内部的错误原样抛出，不被「包缺失才回退」吞掉', async (t) => {
  // 已安装的包这一组故意留着完好的随源码副本：一旦回退吞错，就会悄悄改走副本并求值成功。
  const cases = [
    ['随源码入口求值时抛错', false, { 'lib/index.mjs': 'throw new Error("forma-internal-boom");' }, { message: /forma-internal-boom/ }],
    ['随源码入口缺内部文件', false, { 'lib/index.mjs': 'import "./missing-relative.mjs";' }, { code: 'ERR_MODULE_NOT_FOUND' }],
    ['已安装的包求值时抛错', true, { 'lib/index.mjs': 'throw new Error("installed-forma-boom");' }, { message: /installed-forma-boom/ }],
    ['已安装的包缺内部文件', true, { 'lib/index.mjs': 'import "./missing-relative.mjs";' }, { code: 'ERR_MODULE_NOT_FOUND' }],
    ['已安装的包 package.json 损坏', true, { 'package.json': '{ not json' }, { code: 'ERR_INVALID_PACKAGE_CONFIG' }],
    ['已安装的旧式包 main 指向缺失文件', true, { 'package.json': '{"name":"beiming-forma-3d","main":"./lib/missing.mjs"}' }, { code: 'ERR_MODULE_NOT_FOUND' }],
    ['已安装的旧式包无 exports 且缺默认入口', true, { 'package.json': '{"name":"beiming-forma-3d"}' }, { code: 'ERR_MODULE_NOT_FOUND' }],
  ];
  assert.equal(cases.length, 7, '样本数不足时判失败');
  for (const [label, installed, files, expected] of cases) {
    const root = await mkdtemp(join(tmpdir(), 'forma-broken-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { cardDir, pkgDir } = await materializeOmitDev(root);
    const target = installed ? join(root, INSTALLED_PKG) : pkgDir;
    await mkdir(join(target, 'lib'), { recursive: true });
    if (installed) await writeFile(join(target, 'package.json'), '{"name":"beiming-forma-3d","type":"module","exports":"./lib/index.mjs"}', 'utf8');
    for (const [file, content] of Object.entries(files)) await writeFile(join(target, file), content, 'utf8');
    const obs = evaluateInIsolation(root, cardDir);
    assert.equal(obs.ok, false, `${label}：必须报错，实得 ${JSON.stringify(obs)}`);
    if (expected.code) assert.equal(obs.code, expected.code, `${label}：错误码应原样透出，实得 ${JSON.stringify(obs)}`);
    else assert.match(obs.message, expected.message, `${label}：错误信息应原样透出，实得 ${JSON.stringify(obs)}`);
  }
  t.diagnostic(`P1-2 不吞错样本 ${cases.length} 例：随源码入口 / 已安装的包的求值抛错、缺内部文件、package.json 损坏，全部原样抛出`);
});
