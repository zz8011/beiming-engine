#!/usr/bin/env node
// 北冥引擎 · 作品描述 film.json v2 公共入口（库导出 + 命令行分发；纯库实现在 ./film-core.js，避免 film.js ↔ cli.js ↔ state.js 循环依赖）。
//   node engine/production/film.js check <作品目录|film.json> [--template] [--strict] [--no-files] [--json]
//   node engine/production/film.js --help          其余子命令（status / gate / review / retime / expect / export / upgrade / validate-result / profiles）
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export * from './film-core.js';

const invokedDirectly = (() => {
  if (!process.argv?.[1]) return false;
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  try { return pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url; } catch { return false; }
})();

if (invokedDirectly) {
  import('./cli.js').then(({ main }) => main(process.argv.slice(2))).then(code => { process.exitCode = code; }, error => {
    console.error(`film.js 内部错误：${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
