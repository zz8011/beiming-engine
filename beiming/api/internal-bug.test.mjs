import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { issueAccountToken } from './auth.mjs';
import { createErrorReporter, fail } from './envelope.mjs';
import { startServer } from './server.mjs';
import { createStore } from './store.mjs';

test('未登记的路由异常响应 500，记录可关联的脱敏日志和复现包', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'api-internal-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const token = issueAccountToken(dataDir);
  store.nextFilmId = () => { throw Object.assign(new Error(`raw ${token}\n    at fake (${token})`, { cause: new Error(`cause ${token}`) }), { code: 'unexpected', status: 418 }); };
  const lines = [];
  const server = await startServer({ store, logStream: { write: line => lines.push(line) } });
  t.after(() => server.close());
  const request = async () => {
    const response = await fetch(`${server.url}/v1/films`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"template":"title"}' });
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.equal(text.includes(token), false);
    assert.equal(JSON.parse(text).error.code, 'INTERNAL_BUG');
  };
  await request();
  const log = JSON.parse(lines[0]);
  assert.equal(log.level, 'error');
  assert.equal(log.code, 'INTERNAL_BUG');
  assert.equal(log.stage, 'films-create');
  assert.equal(log.filmId, null);
  assert.match(log.stack, /nextFilmId/);
  assert.doesNotMatch(log.stack, /at fake/);
  assert.match(log.message, /^raw /);
  assert.match(log.cause, /^cause /);
  assert.ok(Number.isFinite(Date.parse(log.ts)));
  const dir = join(dataDir, 'errors', log.runId, 'repro');
  assert.equal(readdirSync(dir).length, 6);
  const trace = JSON.parse(readFileSync(join(dir, 'trace.ndjson'), 'utf8'));
  assert.equal(trace.runId, log.runId);
  for (const name of readdirSync(dir)) assert.equal(readFileSync(join(dir, name), 'utf8').includes(token), false);
  rmSync(join(dataDir, 'errors'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'errors'), 'unavailable');
  await request();
  assert.equal(JSON.parse(lines.at(-1)).code, 'REPRO_WRITE_FAILED');
  assert.equal(lines.join('').includes(token), false);
});

test('原生 TypeError 关联 HTTP 500、NDJSON 和 repro，响应隐藏属性名', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'api-type-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.nextFilmId = () => { const record = null; return record.secretProp; };
  const token = issueAccountToken(dir);
  const lines = [];
  const server = await startServer({ store, logStream: { write: line => lines.push(line) } });
  t.after(() => server.close());
  const res = await fetch(`${server.url}/v1/films`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"template":"title"}' });
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.doesNotMatch(text, /secretProp/);
  const { error, data } = JSON.parse(text);
  assert.equal(error.code, 'INTERNAL_BUG');
  const log = JSON.parse(lines[0]);
  assert.ok(data.runId);
  assert.equal(log.runId, data.runId);
  assert.equal(log.code, error.code);
  assert.match(log.stack, /nextFilmId/);
  const trace = JSON.parse(readFileSync(join(dir, 'errors', data.runId, 'repro', 'trace.ndjson'), 'utf8'));
  assert.equal(trace.runId, data.runId);
});

test('空消息及改名异常保留栈，作业复现路径保留作业参数', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'api-stack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = [];
  const report = createErrorReporter(dir, { onLog: line => lines.push(line) });
  const renamed = new Error('previous name');
  assert.match(renamed.stack, /^Error:/);
  renamed.name = 'RenamedError';
  for (const error of [new Error(), renamed]) {
    const runId = await report(error, { id: 'job-get', path: '/v1/jobs/{id}' }, 'film-with_2');
    assert.match(lines.at(-1).stack, /internal-bug\.test\.mjs/);
    assert.equal(lines.at(-1).filmId, 'film-with_2');
    const script = readFileSync(join(dir, 'errors', runId, 'repro', 'repro.sh'), 'utf8');
    assert.match(script, /\/v1\/jobs\/\{id\}/);
  }
  const env = fail('CONFLICT_LEASE_STALE', 'stale', { data: { epoch: 2 } });
  assert.equal(env.error.code, 'CONFLICT_LEASE_STALE');
  assert.deepEqual(env.data, { epoch: 2, legacyCode: 'busy.lease-fenced' });
});
