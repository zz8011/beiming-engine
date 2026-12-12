// tools/build-showcase.py 的站点源文件复制边界。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('site_files 永不打包 node_modules 与 package*.json', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-site-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = String.raw`
import importlib.util
import json
import sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('showcase', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
site = Path(sys.argv[2])
for rel in ['index.html', 'node_modules/gsap/dist/gsap.min.js', 'node_modules/private/canary.js', 'package.json', 'package-lock.json']:
    target = site / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text('synthetic', encoding='utf-8')
print(json.dumps([rel for rel, _ in module.site_files(site)]))
`;
  const result = spawnSync(process.execPath, [path.join(ROOT, 'tools/env/py.mjs'), '-I', '-c', script, path.join(ROOT, 'tools/build-showcase.py'), dir], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), ['index.html']);
});

test('站点 importmap 与模块图一致，three 入口及其相对依赖逐字节打包', t => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-site-three-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const script = String.raw`
import runpy
import sys
from pathlib import Path
showcase = runpy.run_path(sys.argv[1])
site = showcase['DEFAULT_SITE']
log = showcase['Log']()
graph = showcase['Graph'](Path(sys.argv[2]), site, log)
graph.scan("import * as THREE from 'three';", 'js/stage.js')
showcase['check_importmap'](showcase['scan_page'](site / 'index.html'), graph, log)
log.check('解析模块依赖')
`;
  const result = spawnSync(process.execPath, ['tools/env/py.mjs', '-I', '-c', script, 'tools/build-showcase.py', out], {
    cwd: ROOT, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  for (const file of ['three.module.js', 'three.core.js']) {
    const source = fs.readFileSync(path.join(ROOT, 'node_modules/three/build', file));
    assert.ok(source.equals(fs.readFileSync(path.join(out, 'vendor/three', file))), file);
  }
});
