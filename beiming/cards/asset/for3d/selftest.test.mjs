// asset.for3d 的离线自测：正反例覆盖求值、五种格式导出、魔数校验、语法面与参数校验。
//
// 跑的是随包内置的 for3d WASM 通道（packages/for3d/lib/index.mjs），不需要 Rust 工具链，也不依赖 node_modules/beiming-for3d。
//   node --test beiming/cards/asset/for3d/selftest.test.mjs
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as for3dCard from './index.mjs';

const { create, describe, evaluate, exportBytes, FOR3D_FORMATS, renderBlueprint, renderPreview } = for3dCard;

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
  assert.deepEqual([...FOR3D_FORMATS], ['glb', 'step', '3mf', 'stl', 'obj']);
  for (const fmt of FOR3D_FORMATS) {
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
  assert.ok(spec.includes('for3D-Pipe'), '总规格应含 for3D-Pipe');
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

const FOR3D_SRC = new URL('../../../../packages/for3d/', import.meta.url);

/** 铺出装包态最小目录：只有资产卡与随包内置的 packages/for3d/{lib,wasm}，无 node_modules、无 packages/for3d/package.json。 */
async function materializeBundledLayout(root) {
  const cardDir = join(root, 'beiming', 'cards', 'asset', 'for3d');
  const pkgDir = join(root, 'packages', 'for3d');
  await mkdir(cardDir, { recursive: true });
  await mkdir(pkgDir, { recursive: true });
  await copyFile(fileURLToPath(new URL('./index.mjs', import.meta.url)), join(cardDir, 'index.mjs'));
  await cp(new URL('lib/', FOR3D_SRC), join(pkgDir, 'lib'), { recursive: true });
  await cp(new URL('wasm/', FOR3D_SRC), join(pkgDir, 'wasm'), { recursive: true });
  return { cardDir, pkgDir };
}

function evaluateInIsolation(root, cardDir) {
  const script = `
    const { evaluate } = await import(process.argv[1]);
    try {
      process.stdout.write(JSON.stringify(await evaluate(process.argv[2])));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message).slice(0, 300) }));
    }`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(join(cardDir, 'index.mjs')).href, PART], { cwd: root, encoding: 'utf8' }));
}

test('直接引用随包内置 packages/for3d/lib/index.mjs，不再导出旧 devDependencies 符号链接探测函数', () => {
  assert.equal('preservesModuleSymlinks' in for3dCard, false);
});

test('零 node_modules 且无 packages/for3d/package.json 时仍直接加载内置 for3D 并求值水密零件', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'for3d-bundled-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { cardDir } = await materializeBundledLayout(root);
  const obs = evaluateInIsolation(root, cardDir);
  assert.equal(obs.ok, true, JSON.stringify(obs));
  assert.match(obs.text, /WT=ok/, `零件应水密：${obs.text}`);
  assert.match(obs.text, /NM=0/, `不应有非流形边：${obs.text}`);
});

test('内置 for3D 模块内部的错误原样抛出，不被吞掉', async (t) => {
  const cases = [
    ['入口求值时抛错', { 'lib/index.mjs': 'throw new Error("for3d-internal-boom");' }, { message: /for3d-internal-boom/ }],
    ['入口缺内部文件', { 'lib/index.mjs': 'import "./missing-relative.mjs";' }, { code: 'ERR_MODULE_NOT_FOUND' }],
  ];
  for (const [label, files, expected] of cases) {
    const root = await mkdtemp(join(tmpdir(), 'for3d-broken-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { cardDir, pkgDir } = await materializeBundledLayout(root);
    for (const [file, content] of Object.entries(files)) await writeFile(join(pkgDir, file), content, 'utf8');
    const obs = evaluateInIsolation(root, cardDir);
    assert.equal(obs.ok, false, `${label}：必须报错，实得 ${JSON.stringify(obs)}`);
    if (expected.code) assert.equal(obs.code, expected.code, `${label}：错误码应原样透出`);
    else assert.match(obs.message, expected.message, `${label}：错误信息应原样透出`);
  }
});
