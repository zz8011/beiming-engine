// packages/forma 与 beiming-engine 的集成冒烟测试：证明 engine 侧能加载 forma 的 WASM 并出几何成品。
//
// 这测的是「两个子系统接得上」这一件事，不是 forma 自己的完备性：
//   - forma 自己的测试在 packages/forma/tests/（npm run forma:test，需要 Rust / 原生二进制）。
//   - 这里只走 WASM 通道（packages/forma/lib/index.mjs → wasm/beiming-forma.wasm），
//     因为 WASM 是 engine 侧唯一不依赖 Rust 工具链的接入方式（见 docs/rights/forma-merge.md）。
//
// 跑法：node tests/forma/smoke.mjs  或  npm run forma:smoke
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { test } from 'node:test';

const FORMA = new URL('../../packages/forma/lib/index.mjs', import.meta.url).href;

// 一个最小但完整的零件：带倒角的底板、中心孔、四角孔、材质与截面核对。
// 语法照 packages/forma/tests/npm_smoke.mjs 里的 flange 例子（Forma-Pipe 用函数调用形式，不是空格分隔）。
const PART = `
flange = box(4, 2, 0.4)
  | mat("brushed_steel", color=(0.55, 0.68, 0.85), metallic=0.9, roughness=0.25)
  | cut(cyl(0.5, 1.0))
  | cut(cyl(0.25, 1.0), at=[(-1.4,-0.5,0), (-1.4,0.5,0), (1.4,-0.5,0), (1.4,0.5,0)])
section(flange, 0.0)
`;

test('engine 能加载 packages/forma 的 WASM 并取到 Forma-Pipe 规格', async () => {
  const forma = await import(FORMA);
  // 一、模块面：engine 侧只依赖这几个导出，多一个少一个都要在这里看见。
  for (const name of ['loadForma', 'evalPipe', 'exportMesh', 'renderPng', 'drawSvg', 'getSpec']) {
    assert.equal(typeof forma[name], 'function', `forma 应导出 ${name}`);
  }
  // 二、规格可取：证明 wasm 真的实例化了，不是只 import 了 JS 外壳。
  const spec = await forma.getSpec();
  assert.ok(String(spec).includes('Forma-Pipe'), '规格文本应包含 Forma-Pipe');
});

test('engine 侧经 WASM 求值零件：水密、无流形错误', async () => {
  const { evalPipe } = await import(FORMA);
  const obs = await evalPipe(PART, { strict: true });
  assert.equal(obs.ok, true, `求值应成功：${obs.text?.slice(0, 200) ?? ''}`);
  // forma 的求值回包里带水密与流形计数：WT=ok 表示水密，NM=0 表示没有非流形边。
  assert.match(String(obs.text), /WT=ok/, '零件应水密');
  assert.match(String(obs.text), /NM=0/, '零件不应有非流形边');
});

test('engine 侧经 WASM 导出 GLB 与 STL：字节可读、大小合理', async () => {
  const { exportMesh } = await import(FORMA);
  for (const fmt of ['glb', 'stl']) {
    const bytes = await exportMesh(PART, fmt, { strict: true });
    assert.ok(bytes instanceof Uint8Array, `${fmt} 应返回 Uint8Array`);
    assert.ok(bytes.length > 1000, `${fmt} 应有实质内容（实得 ${bytes.length} 字节）`);
  }
  // GLB 的前 4 字节是 'glTF' 魔数；对上它才说明拿到的是真 GLB 而不是错误页。
  const glb = await exportMesh(PART, 'glb', { strict: true });
  const magic = new TextDecoder().decode(glb.subarray(0, 4));
  assert.equal(magic, 'glTF', 'GLB 应有 glTF 魔数');
});

test('engine 侧经 WASM 出 PNG 预览与 SVG 蓝图', async () => {
  const { renderPng, drawSvg } = await import(FORMA);
  const png = await renderPng(PART, 256, { strict: true });
  assert.ok(png instanceof Uint8Array);
  assert.equal(png[0], 0x89, 'PNG 魔数高字节');
  assert.equal(png[1], 0x50, 'PNG 魔数低字节（P）');
  const svg = String(await drawSvg(PART, { strict: true }));
  assert.ok(svg.includes('<svg'), 'SVG 应是合法文档');
});
