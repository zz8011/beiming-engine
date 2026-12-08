// checkNpm（tools/env/lib/checks.mjs）对仓库内本地包（file: 依赖）的核对：锁文件只记链接、不记版本，链接在就算一致，不在就报缺。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkNpm } from '../../tools/env/lib/checks.mjs';

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-npm-lock-'));
  const deps = { local: 'file:pkgs/local', remote: '1.0.0' };
  const put = (rel, value) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), JSON.stringify(value));
  };
  put('package.json', { name: 'x', private: true, dependencies: deps });
  put('package-lock.json', { lockfileVersion: 3, packages: {
    '': { dependencies: deps },
    'node_modules/local': { resolved: 'pkgs/local', link: true },
    'node_modules/remote': { version: '1.0.0' },
    'pkgs/local': { name: 'local', version: '0.4.5' },
  } });
  put('pkgs/local/package.json', { name: 'local', version: '0.4.5' });
  put('node_modules/remote/package.json', { name: 'remote', version: '1.0.0' });
  put('node_modules/local/package.json', { name: 'local', version: '0.4.5' });
  return root;
}

test('本地链接包：链接在就算与锁文件一致（不拿它的版本号去比锁文件里不存在的版本）', t => {
  const root = repo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const r = checkNpm(root);
  assert.equal(r.status, 'pass', r.found);
});

test('本地链接包：链接不在就报缺，并写明应链接到哪里', t => {
  const root = repo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, 'node_modules/local'), { recursive: true });
  const r = checkNpm(root);
  assert.equal(r.status, 'fail');
  assert.match(r.found, /local 缺失（应链接到 pkgs\/local）/);
});
