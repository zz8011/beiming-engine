// asset.forma 的离线自测：正反例覆盖求值、五种格式导出、魔数校验、语法面与参数校验。
//
// 跑的是 forma 的 WASM 通道，不需要 Rust 工具链，也不起子进程。
//   node --test beiming/cards/asset/forma/selftest.test.mjs
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { create, describe, evaluate, exportBytes, FORMA_FORMATS, renderBlueprint, renderPreview } from './index.mjs';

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
