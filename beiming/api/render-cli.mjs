#!/usr/bin/env node
// 带渲染的八动词入口：命令行用法与 core/api/cli.mjs 相同（mcp connect / mcp v4 / 五动词），
// 区别只是把 render-runtime.mjs 的渲染实现递了进去。
// SPDX-License-Identifier: MIT
import path from 'node:path';
import { runCli } from '../../core/api/cli.mjs';
import { createV4Runtime, filmBackends } from './render-runtime.mjs';

const argv = process.argv.slice(2);
// 五动词直接出片时，作品模块相对影片文档所在目录找（从标准输入读文档时相对当前目录）。
const at = argv.indexOf('--input');
const input = at !== -1 ? argv[at + 1] : argv.find((arg) => arg.startsWith('--input='))?.slice('--input='.length);
const runtime = createV4Runtime();
process.exitCode = await runCli(argv, {
  mcp: runtime, mcpConnect: { serverOpts: runtime },
  backendRegistry: filmBackends(input && input !== '-' ? path.dirname(path.resolve(input)) : process.cwd()),
});
