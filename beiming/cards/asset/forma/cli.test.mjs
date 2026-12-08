// forma CLI 通道的自测：子进程调用的坑（编码、退出码、临时文件、超时、格式扩展名）。
//
// 与 selftest.test.mjs（WASM 通道）互补：那边测进程内调用，这边测子进程。
// 两条通道的产物应当等价——本文件有一条断言专门核对 GLB 字节数一致。
//
//   node --test beiming/cards/asset/forma/cli.test.mjs
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as wasmChannel from './index.mjs';
import { describe as cliDescribe, evaluate, exportBytes, renderBoth, resolveCli, run } from './cli.mjs';

const PART = `
flange = box(4, 2, 0.4)
  | cut(cyl(0.5, 1.0))
  | cut(cyl(0.25, 1.0), at=[(-1.4,-0.5,0), (-1.4,0.5,0), (1.4,-0.5,0), (1.4,0.5,0)])
`;

test('CLI 能解析到可执行入口（native 或 node 包装）', () => {
  const cli = resolveCli();
  assert.ok(['native', 'node'].includes(cli.kind), `kind 应是 native 或 node，实得 ${cli.kind}`);
  assert.ok(typeof cli.cmd === 'string' && cli.cmd.length > 0);
});

test('CLI 求值经子进程交出诊断文本，中文不乱码', async () => {
  const r = await evaluate(PART);
  assert.equal(r.ok, true);
  assert.match(r.text, /WT=ok/, '应报告水密');
  assert.match(r.text, /NM=0/, '应报告无流形');
  // 控制台编码没处理好时中文会变问号；这条断言盯的就是那个坑
  assert.ok(!/\?{3,}/.test(r.text), '诊断文本不该出现连续问号（控制台编码坏掉的迹象）');
});

test('CLI 导出五种格式，扩展名与格式对应', async () => {
  for (const [fmt, magic] of [['glb', 'glTF'], ['stl', null], ['obj', 'o'], ['step', 'ISO-10303-21'], ['3mf', 'PK']]) {
    const bytes = await exportBytes(PART, fmt);
    assert.ok(bytes instanceof Uint8Array && bytes.length > 100, `${fmt} 应有实质内容（实得 ${bytes.length}）`);
    if (magic) {
      // STEP 声明的开头就在前 20 字节里；3MF 是 zip（PK）。
      const head = new TextDecoder().decode(bytes.subarray(0, 24));
      assert.ok(head.includes(magic), `${fmt} 应带魔数 ${magic}，实得 ${JSON.stringify(head.slice(0, 16))}`);
    }
  }
});

test('CLI 出 PNG 预览与 SVG 蓝图，签名正确', async () => {
  const { png, svg } = await renderBoth(PART, { size: 256 });
  assert.equal(png[0], 0x89);
  assert.equal(png[1], 0x50);
  assert.ok(svg.includes('<svg'));
});

test('CLI 取语法规格', async () => {
  const spec = await cliDescribe();
  assert.ok(spec.includes('Forma-Pipe'), '规格应含 Forma-Pipe');
  const gbnf = await cliDescribe({ gbnf: true });
  assert.match(gbnf, /root\s*::=/, 'gbnf 应有 root 规则');
});

test('两条通道的 GLB 产物等价（字节数一致）', async () => {
  const viaWasm = await wasmChannel.exportBytes(PART, 'glb');
  const viaCli = await exportBytes(PART, 'glb');
  assert.equal(viaCli.length, viaWasm.length, `CLI 与 WASM 的 GLB 字节数应一致：CLI ${viaCli.length} vs WASM ${viaWasm.length}`);
});

test('反例：坏源码、非法格式、超时都报错', async () => {
  await assert.rejects(() => evaluate('box 4 2 0.4'), /exit|退出码|失败/);
  await assert.rejects(() => exportBytes(PART, 'fbx'), /不支持的导出格式/);
  await assert.rejects(() => exportBytes('', 'glb'), /code 必须是非空字符串/);
  await assert.rejects(() => renderBoth(PART, { size: 32 }), /\[64, 4096\]/);
  await assert.rejects(() => run(['eval', 'box(1,1,1)', '-'], { timeoutMs: 1 }), /没有结束/);
});
