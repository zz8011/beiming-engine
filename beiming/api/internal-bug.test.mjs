import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { issueAccountToken } from './auth.mjs';
import { startServer } from './server.mjs';
import { createStore } from './store.mjs';

test('未登记的路由异常响应 500，记录可关联的脱敏日志和复现包', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'api-internal-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const token = issueAccountToken(dataDir);
  store.nextFilmId = () => { throw Object.assign(new Error(`raw ${token}\n    at fake (${token})`), { code: 'unexpected', status: 418 }); };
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
