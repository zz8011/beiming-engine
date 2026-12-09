// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';
import { openSqliteWalSync } from '../../core/foundation/index.mjs';
import { authFile, authorize, identify, issueAccountToken, issueWorkspaceToken, listTokens, revokeToken, verifyToken } from './auth.mjs';

const authModuleHref = new URL('./auth.mjs', import.meta.url).href;
const digest = (token) => createHash('sha256').update(token, 'utf8').digest('hex');

const CONCURRENT_WORKER = `
import { issueAccountToken, issueWorkspaceToken, revokeToken } from ${JSON.stringify(authModuleHref)};
const [dir, mode, tag, countRaw] = process.argv.slice(1);
const count = Number(countRaw);
process.stdout.write('ready\\n');
await new Promise((resolve) => {
  process.stdin.resume();
  process.stdin.on('end', resolve);
});
const issued = [];
for (let i = 0; i < count; i++) {
  if (!revokeToken(dir, issueAccountToken(dir, { name: 'ephemeral' }))) throw Error('revoke failed');
  if (mode === 'account') {
    const name = tag + '-' + i;
    const token = issueAccountToken(dir, { name });
    issued.push({ kind: 'account', name, token });
  } else {
    const filmId = tag + '-film-' + i;
    const token = issueWorkspaceToken(dir, filmId, { account: tag });
    issued.push({ kind: 'workspace', filmId, token });
  }
}
process.stdout.write(JSON.stringify(issued) + '\\n');
`;

async function runConcurrentWriters(dir, mode, count) {
  const spawnOne = (tag) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CONCURRENT_WORKER, dir, mode, tag, String(count)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let readyResolve;
    const ready = new Promise((resolve) => { readyResolve = resolve; });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('ready\n')) readyResolve();
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (code) => {
        readyResolve();
        resolve({ tag, code, stdout, stderr: stderr.trim() });
      });
    });
    return { child, ready, done };
  };

  const w1 = spawnOne('writer-a');
  const w2 = spawnOne('writer-b');
  await Promise.all([w1.ready, w2.ready]);
  w1.child.stdin.end();
  w2.child.stdin.end();
  return Promise.all([w1.done, w2.done]);
}

test('令牌签发、识别与权限判定基础行为完整且不留临时文件', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-auth-basic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const acct = issueAccountToken(dir, { name: 'admin' });
  const ws = issueWorkspaceToken(dir, 'f_001', { account: 'admin' });

  assert.deepEqual(identify(dir, `Bearer ${acct}`), { kind: 'account', name: 'admin' });
  assert.deepEqual(identify(dir, `Bearer ${ws}`), { kind: 'workspace', filmId: 'f_001' });
  assert.equal(identify(dir, 'Bearer invalid'), null);
  assert.equal(authorize({ kind: 'account', name: 'admin' }, { auth: 'account' }), null);
  assert.equal(authorize({ kind: 'workspace', filmId: 'f_001' }, { auth: 'workspace' }, 'f_001'), null);
  assert.ok(typeof authorize({ kind: 'workspace', filmId: 'f_001' }, { auth: 'workspace' }, 'f_002') === 'string');

  assert.deepEqual(readdirSync(dir).sort(), ['auth.json', 'auth.sqlite']);
  if (process.platform !== 'win32') {
    assert.equal(statSync(authFile(dir)).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'auth.sqlite')).mode & 0o777, 0o600);
  }
});

test('两个并发子进程反复写入同一令牌文件不会撞名报错，最终文件为其中一份完整内容且无残留临时文件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-auth-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  for (const mode of ['account', 'workspace']) {
    for (let round = 0; round < 3; round++) {
      const roundDir = join(dir, `${mode}-${round}`);
      const results = await runConcurrentWriters(roundDir, mode, 40);
      for (const r of results) {
        assert.equal(r.code, 0, `${mode} round ${round} ${r.tag} 失败:\n${r.stderr}`);
        assert.equal(r.stderr, '', `${mode} round ${round} ${r.tag} stderr 非空:\n${r.stderr}`);
      }

      const files = readdirSync(roundDir);
      assert.deepEqual(files.sort(), ['auth.json', 'auth.sqlite']);
      if (process.platform !== 'win32') for (const name of files) assert.equal(statSync(join(roundDir, name)).mode & 0o777, 0o600);

      // 解析最终文件内容，确认是完整合法的令牌表且所有条目均来自两个并发写者签发的令牌
      const raw = readFileSync(authFile(roundDir), 'utf8');
      const parsed = JSON.parse(raw);
      assert.equal(parsed.format, 'api-auth/0.1');
      assert.ok(Array.isArray(parsed.accounts));
      assert.ok(parsed.workspaces !== null && typeof parsed.workspaces === 'object' && !Array.isArray(parsed.workspaces));

      const issuedByHash = new Map();
      const writerLastHashes = [];
      for (const r of results) {
        const jsonLine = r.stdout.replace(/^ready\n/, '').trim();
        const items = JSON.parse(jsonLine);
        assert.equal(items.length, 40);
        for (const item of items) issuedByHash.set(digest(item.token), item);
        writerLastHashes.push(digest(items[items.length - 1].token));
      }

      // 每一枚成功交回的令牌都必须还认得：并发签发不许互相覆盖
      for (const item of issuedByHash.values()) {
        assert.ok(identify(roundDir, `Bearer ${item.token}`), `并发签发后丢了一枚已交回的令牌（${item.name ?? item.filmId}）`);
      }

      if (mode === 'account') {
        assert.ok(parsed.accounts.length >= 1, '最终账户令牌列表不应为空');
        for (const entry of parsed.accounts) {
          const matched = issuedByHash.get(entry.sha256);
          assert.ok(matched, `auth.json 中出现未知摘要: ${entry.sha256}`);
          assert.equal(entry.name, matched.name);
        }
        // 最后落盘的完整快照必然以某一位写者最后一轮签发的令牌收尾，且可被 identify 识别
        const finalHash = parsed.accounts[parsed.accounts.length - 1].sha256;
        assert.ok(writerLastHashes.includes(finalHash), '最终文件的末尾条目应来自某位并发写者的最终提交');
        const winner = issuedByHash.get(finalHash);
        assert.deepEqual(identify(roundDir, `Bearer ${winner.token}`), { kind: 'account', name: winner.name });
      } else {
        const entries = Object.entries(parsed.workspaces);
        assert.ok(entries.length >= 1, '最终工作区令牌表不应为空');
        let matchedFinal = null;
        for (const [filmId, entry] of entries) {
          const matched = issuedByHash.get(entry.sha256);
          assert.ok(matched, `auth.json 中出现未知工作区摘要: ${entry.sha256}`);
          assert.equal(filmId, matched.filmId);
          if (writerLastHashes.includes(entry.sha256)) matchedFinal = matched;
        }
        assert.ok(matchedFinal, '最终文件应完整保留某位并发写者最后一轮签发的工作区令牌');
        assert.deepEqual(identify(roundDir, `Bearer ${matchedFinal.token}`), { kind: 'workspace', filmId: matchedFinal.filmId });
      }
    }
  }
});

test('既有 JSON 导入、管理员替换镜像与吊销即时生效', t => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = `bma_${'a'.repeat(48)}`;
  const data = { format: 'api-auth/0.1', accounts: [{ name: 'old', sha256: digest(token) }], workspaces: {} };
  writeFileSync(authFile(dir), JSON.stringify(data));
  assert.deepEqual(verifyToken(dir, token), { kind: 'account', name: 'old' });
  data.accounts[0].name = 'renamed';
  writeFileSync(authFile(dir), JSON.stringify(data));
  assert.deepEqual(listTokens(dir), [{ kind: 'account', name: 'renamed' }]);
  assert.equal(revokeToken(dir, token), true);
  assert.equal(verifyToken(dir, token), null);
  assert.equal(revokeToken(dir, token), false);
});

test('写入只读目录失败时不残留临时文件', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('仅在非 root POSIX 环境下验证只读目录权限错误');
  const dir = mkdtempSync(join(tmpdir(), 'beiming-auth-ro-'));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  chmodSync(dir, 0o500);
  assert.throws(() => issueAccountToken(dir, { name: 'readonly-test' }));
  assert.deepEqual(readdirSync(dir), []);
});

test('auth.json renameSync 失败时签发和吊销均回滚 SQLite', t => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = issueAccountToken(dir);
  const mirror = readFileSync(authFile(dir), 'utf8');
  const committed = () => {
    const { db, close } = openSqliteWalSync(join(dir, 'auth.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT snapshot, mirrorHash FROM auth WHERE id=1').get(); }
    finally { close(); }
  };
  const before = committed();
  assert.equal(before.snapshot, mirror);
  assert.equal(before.mirrorHash, digest(mirror));
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === authFile(dir)) throw Object.assign(new Error('rename failed'), { code: 'EIO' });
    return original(from, to);
  });
  for (const mutate of [() => issueAccountToken(dir, { name: 'ghost' }), () => revokeToken(dir, token)]) {
    assert.throws(mutate, { stage: 'rename', code: 'EIO' });
    assert.deepEqual(committed(), before);
    assert.equal(readFileSync(authFile(dir), 'utf8'), mirror);
    assert.deepEqual(listTokens(dir), [{ kind: 'account', name: 'account' }]);
    assert.ok(verifyToken(dir, token));
  }
});

test('令牌读取保留不存在目录和只读 JSON，写路径按需重建镜像', t => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-read-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  const missing = join(dir, 'missing');
  const token = `bma_${'a'.repeat(48)}`;
  assert.equal(verifyToken(missing, token), null);
  assert.equal(identify(missing, `Bearer ${token}`), null);
  assert.deepEqual(listTokens(missing), []);
  assert.equal(existsSync(missing), false);
  const account = { kind: 'account', name: 'legacy' };
  writeFileSync(authFile(dir), JSON.stringify({ format: 'api-auth/0.1', accounts: [{ name: account.name, sha256: digest(token) }], workspaces: {} }));
  if (process.platform !== 'win32') chmodSync(dir, 0o500);
  assert.deepEqual(verifyToken(dir, token), account);
  assert.deepEqual(readdirSync(dir), ['auth.json']);
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  issueAccountToken(dir);
  rmSync(authFile(dir));
  assert.deepEqual(verifyToken(dir, token), account);
  assert.equal(existsSync(authFile(dir)), false);
  assert.equal(revokeToken(dir, token), true);
  assert.ok(existsSync(authFile(dir)));
});

test('12 路 worker_threads 冷启动高并发签发与吊销零 SQLITE_BUSY、令牌零丢失且无残留文件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-threads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workerCount = 12;
  const workerScript = `
    import { once } from 'node:events';
    import { workerData } from 'node:worker_threads';
    import { issueAccountToken, issueWorkspaceToken, revokeToken } from ${JSON.stringify(authModuleHref)};
    const { dir, id, port } = workerData;
    port.postMessage('ready');
    await once(port, 'message');
    const kept = issueAccountToken(dir, { name: 'acct-' + id });
    const temp = issueAccountToken(dir, { name: 'ephemeral-' + id });
    if (!revokeToken(dir, temp)) throw new Error('revoke failed for worker ' + id);
    const ws = issueWorkspaceToken(dir, 'f_' + String(id).padStart(3, '0'), { account: 'acct-' + id });
    port.postMessage({ id, kept, temp, ws });
    port.close();
  `;
  const workers = Array.from({ length: workerCount }, (_, id) => {
    const { port1: port, port2 } = new MessageChannel();
    const worker = new Worker(workerScript, { eval: true, workerData: { dir, id, port: port2 }, transferList: [port2] });
    const failure = once(worker, 'error').then(([err]) => { throw err; });
    return { port, worker, receive: () => Promise.race([once(port, 'message'), failure]) };
  });
  let results;
  try {
    const ready = await Promise.all(workers.map((w) => w.receive()));
    assert.ok(ready.every(([m]) => m === 'ready'));
    const done = workers.map((w) => w.receive().then(([r]) => r));
    for (const { port } of workers) port.postMessage('go');
    results = await Promise.all(done);
  } finally {
    await Promise.all(workers.map(({ worker, port }) => { port.close(); return worker.terminate(); }));
  }

  assert.deepEqual(readdirSync(dir).sort(), ['auth.json', 'auth.sqlite']);
  for (const { id, kept, temp, ws } of results) {
    assert.deepEqual(verifyToken(dir, kept), { kind: 'account', name: `acct-${id}` });
    assert.equal(verifyToken(dir, temp), null);
    assert.deepEqual(verifyToken(dir, ws), { kind: 'workspace', filmId: `f_${String(id).padStart(3, '0')}` });
  }
  assert.equal(listTokens(dir).length, workerCount * 2);

  const mirror = readFileSync(authFile(dir), 'utf8');
  const probe = openSqliteWalSync(join(dir, 'auth.sqlite'), { readOnly: true });
  try {
    const row = probe.db.prepare('SELECT snapshot, mirrorHash FROM auth WHERE id=1').get();
    assert.equal(row.snapshot, mirror);
    assert.equal(row.mirrorHash, digest(mirror));
  } finally { probe.close(); }
});

test('外部连接短时持有 auth.sqlite 写锁时，并发签发自动退避通过且无残留 WAL 文件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-busy-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = issueAccountToken(dir, { name: 'seed' });

  const workerScript = `
    import { once } from 'node:events';
    import { workerData } from 'node:worker_threads';
    import { issueAccountToken } from ${JSON.stringify(authModuleHref)};
    const { dir, port } = workerData;
    port.postMessage('ready');
    await once(port, 'message');
    port.postMessage('engaging');
    const token = issueAccountToken(dir, { name: 'after-busy-lock' });
    port.postMessage({ token });
    port.close();
  `;
  const { port1: port, port2 } = new MessageChannel();
  const worker = new Worker(workerScript, { eval: true, workerData: { dir, port: port2 }, transferList: [port2] });
  const failure = once(worker, 'error').then(([err]) => { throw err; });
  const receive = () => Promise.race([once(port, 'message'), failure]);
  const holder = openSqliteWalSync(join(dir, 'auth.sqlite'), { busyTimeoutMs: 500 });
  let holding = false;
  let holderClosed = false;
  let issued;
  try {
    assert.equal((await receive())[0], 'ready');
    holder.db.exec('BEGIN IMMEDIATE');
    holding = true;
    port.postMessage('go');
    assert.equal((await receive())[0], 'engaging');
    const done = receive();
    await new Promise((resolve) => setTimeout(resolve, 140));
    holder.db.exec('COMMIT');
    holding = false;
    holder.close();
    holderClosed = true;
    issued = (await done)[0].token;
  } finally {
    if (holding) holder.db.exec('ROLLBACK');
    if (!holderClosed) holder.close();
    port.close();
    await worker.terminate();
  }

  assert.deepEqual(readdirSync(dir).sort(), ['auth.json', 'auth.sqlite']);
  assert.deepEqual(verifyToken(dir, seed), { kind: 'account', name: 'seed' });
  assert.deepEqual(verifyToken(dir, issued), { kind: 'account', name: 'after-busy-lock' });
});
