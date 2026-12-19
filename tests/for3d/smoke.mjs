// packages/for3d 与 beiming-engine 的集成冒烟测试：证明 engine 侧能加载 for3d 的 WASM 并出几何成品。
//
// 这测的是「两个子系统接得上」这一件事，不是 for3d 自己的完备性：
//   - for3d 自己的测试在 packages/for3d/tests/（npm run for3d:test，需要 Rust / 原生二进制）。
//   - 这里只走 WASM 通道（packages/for3d/lib/index.mjs → wasm/beiming-for3d.wasm），
//     因为 WASM 是 engine 侧唯一不依赖 Rust 工具链的接入方式（见 docs/rights/for3d-merge.md）。
//
// 跑法：node tests/for3d/smoke.mjs  或  npm run for3d:smoke
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const FOR3D = new URL('../../packages/for3d/lib/index.mjs', import.meta.url).href;
const FOR3D_DIR = fileURLToPath(new URL('../../packages/for3d', import.meta.url));
const FOR3D_CLI = path.join(FOR3D_DIR, 'bin', 'beiming-for3d.mjs');

// 一个最小但完整的零件：带倒角的底板、中心孔、四角孔、材质与截面核对。
// 语法照 packages/for3d/tests/npm_smoke.mjs 里的 flange 例子（for3D-Pipe 用函数调用形式，不是空格分隔）。
const PART = `
flange = box(4, 2, 0.4)
  | mat("brushed_steel", color=(0.55, 0.68, 0.85), metallic=0.9, roughness=0.25)
  | cut(cyl(0.5, 1.0))
  | cut(cyl(0.25, 1.0), at=[(-1.4,-0.5,0), (-1.4,0.5,0), (1.4,-0.5,0), (1.4,0.5,0)])
section(flange, 0.0)
`;

test('engine 能加载 packages/for3d 的 WASM 并取到 for3D-Pipe 规格', async () => {
  const for3d = await import(FOR3D);
  // 一、模块面：engine 侧只依赖这几个导出，多一个少一个都要在这里看见。
  for (const name of ['loadFor3d', 'evalPipe', 'exportMesh', 'renderPng', 'drawSvg', 'getSpec']) {
    assert.equal(typeof for3d[name], 'function', `for3d 应导出 ${name}`);
  }
  // 二、规格可取：证明 wasm 真的实例化了，不是只 import 了 JS 外壳。
  const spec = await for3d.getSpec();
  assert.ok(String(spec).includes('for3D-Pipe'), '规格文本应包含 for3D-Pipe');
});

test('engine 侧经 WASM 求值零件：水密、无流形错误', async () => {
  const { evalPipe } = await import(FOR3D);
  const obs = await evalPipe(PART, { strict: true });
  assert.equal(obs.ok, true, `求值应成功：${obs.text?.slice(0, 200) ?? ''}`);
  // for3d 的求值回包里带水密与流形计数：WT=ok 表示水密，NM=0 表示没有非流形边。
  assert.match(String(obs.text), /WT=ok/, '零件应水密');
  assert.match(String(obs.text), /NM=0/, '零件不应有非流形边');
});

test('engine 侧经 WASM 导出 GLB 与 STL：字节可读、大小合理', async () => {
  const { exportMesh } = await import(FOR3D);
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
  const { renderPng, drawSvg } = await import(FOR3D);
  const png = await renderPng(PART, 256, { strict: true });
  assert.ok(png instanceof Uint8Array);
  assert.equal(png[0], 0x89, 'PNG 魔数高字节');
  assert.equal(png[1], 0x50, 'PNG 魔数低字节（P）');
  const svg = String(await drawSvg(PART, { strict: true }));
  assert.ok(svg.includes('<svg'), 'SVG 应是合法文档');
});

test('CLI 的 mcp 子命令可直连 4 工具 stdio MCP 服务（eval / inspect / tx / export）', () => {
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';
  const r = spawnSync(process.execPath, [FOR3D_CLI, 'mcp'], { input, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, `beiming-for3d.mjs mcp 启动失败：${r.stderr}`);
  const replies = r.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.ok(replies[0].result?.serverInfo?.version, 'initialize 应回传版本号');
  assert.deepEqual(
    replies[1].result?.tools?.map((t) => t.name),
    ['eval', 'inspect', 'tx', 'export'],
  );
});

test('缺失 packages/for3d/package.json（装包态仅带 bin/lib/wasm）时 CLI 与 MCP 均正常启动', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'beiming-for3d-nopkg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ['bin', 'lib', 'wasm']) {
    cpSync(path.join(FOR3D_DIR, sub), path.join(dir, sub), { recursive: true });
  }
  const ver = execFileSync(process.execPath, [path.join(dir, 'bin', 'beiming-for3d.mjs'), '--version'], {
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
  assert.match(ver, /^beiming-for3d \d+\.\d+\.\d+$/);

  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';
  const mcp = spawnSync(process.execPath, [path.join(dir, 'bin', 'beiming-for3d-mcp.mjs')], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(mcp.status, 0, `无 package.json 时 MCP 崩溃：${mcp.stderr}`);
  const init = JSON.parse(mcp.stdout.trim());
  assert.match(String(init.result?.serverInfo?.version ?? ''), /^\d+\.\d+\.\d+$/);
});
