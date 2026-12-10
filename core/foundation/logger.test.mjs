// AI 生成内容标识：无。
// core/foundation/logger.mjs 的单元测试：NDJSON 固定字段、慢帧阈值、内外分离脱敏。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Writable } from 'node:stream';
import { LOG_FIELDS, SLOW_FRAME_MS, STDERR_TAIL_BYTES, createLogger, redactForExternal, redactSecrets, redactedStderrTail, tailBytes } from './logger.mjs';
import { SECRET_TEXT } from './redact-json.mjs';

function hasNestedQuantifier(source) {
  const isQuantifier = (ch) => ch === '+' || ch === '*' || ch === '{';
  const groupHasQuantifier = [];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { groupHasQuantifier.push(false); continue; }
    if (ch === ')') {
      const innerHadQuantifier = groupHasQuantifier.pop() ?? false;
      const next = source[i + 1];
      if (innerHadQuantifier && isQuantifier(next)) return true;
      if ((innerHadQuantifier || isQuantifier(next)) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      continue;
    }
    if (isQuantifier(ch) && groupHasQuantifier.length > 0) {
      groupHasQuantifier[groupHasQuantifier.length - 1] = true;
    }
  }
  return false;
}

test('长串脱敏：全部规则无嵌套量词与键名中部重入（防 ReDoS），100KB 非匹配与尾部凭据均精确处理', (t) => {
  for (const [index, [re]] of SECRET_TEXT.entries()) {
    assert.ok(re instanceof RegExp && re.global, `SECRET_TEXT[${index}] 必须是带 g 标志的正则`);
    assert.equal(hasNestedQuantifier(re.source), false, `SECRET_TEXT[${index}] 不得含嵌套量词：${re.source}`);
  }
  const keyPattern = new RegExp(SECRET_TEXT[5][0]);
  keyPattern.lastIndex = 0;
  assert.equal(keyPattern.test('custom_key=value'), true, '通用后缀规则在合法键名起点必须正常匹配');
  for (const sample of ['custom_key=value', '--_key=value', 'a_b_key=value', 'a-b_key=value']) {
    for (const startIndex of [1, 2]) {
      keyPattern.lastIndex = startIndex;
      assert.equal(keyPattern.test(sample), false, `通用后缀规则不能从 ${sample} 下标 ${startIndex} 重新匹配`);
    }
  }
  for (const text of ['-'.repeat(50000), 'a_'.repeat(50000), 'a-'.repeat(50000)]) {
    for (const [redact, expected] of [[redactSecrets, text], [redactedStderrTail, text.slice(-STDERR_TAIL_BYTES)]]) {
      const start = performance.now();
      const result = redact(text);
      const elapsed = performance.now() - start;
      t.diagnostic(`${redact.name}(${text.length}B non-match) = ${elapsed.toFixed(3)} ms`);
      assert.ok(Number.isFinite(elapsed) && elapsed >= 0);
      assert.equal(result, expected);
    }
    const withTailSecret = `${text} custom_key=secret999`;
    const expectedRedacted = `${text} custom_key=[已脱敏]`;
    assert.equal(redactSecrets(withTailSecret), expectedRedacted);
    assert.equal(redactedStderrTail(withTailSecret), tailBytes(expectedRedacted));
  }
});

test('无分隔符凭据键在三个入口均脱敏', () => {
  const prefixes = [
    'apikey=', 'https://api.example.com/v1?apikey=', 'X-ApiKey: ', 'minimaxkey=',
    'openaikey=', 'anthropickey=', 'geminikey=', 'accesskey=', 'privatekey=',
  ];
  for (const prefix of prefixes) {
    for (const redact of [redactSecrets, redactForExternal, redactedStderrTail]) {
      assert.equal(redact(`${prefix}rawval123`), `${prefix}[已脱敏]`, `${redact.name} ${prefix}`);
    }
  }
});

test('三个入口均保留非凭据 key 和 monkey', () => {
  for (const text of ['key=frame01', 'monkey=zoo']) {
    for (const redact of [redactSecrets, redactForExternal, redactedStderrTail]) {
      assert.equal(redact(text), text);
    }
  }
});

function capture(opts = {}) {
  const lines = [];
  const logger = createLogger({ sink: { write: (line) => lines.push(line) }, ...opts });
  const records = () => lines.map((line) => JSON.parse(line));
  return { lines, records, logger };
}

test('每行都是 NDJSON，固定十个字段齐全，缺的填 null', () => {
  const { lines, records, logger } = capture({ runId: 'run_01', filmId: 'demo' });
  logger.boundary('shot.start', { stage: 'render', shotId: 's1', frame: 0, seed: 7, durationMs: 12.5, code: 'shot.start' });
  assert.equal(lines.length, 1);
  const [record] = records();
  for (const key of LOG_FIELDS) assert.ok(key in record, `缺字段 ${key}`);
  assert.deepEqual([record.runId, record.filmId, record.stage, record.shotId, record.frame, record.seed, record.durationMs, record.level], ['run_01', 'demo', 'render', 's1', 0, 7, 12.5, 'info']);
  assert.ok(!Number.isNaN(Date.parse(record.ts)));
  logger.boundary('run.end');
  assert.deepEqual(records()[1].shotId, null);
  for (const line of lines) assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'), '一行一条记录');
});

test('只有慢帧才打点：200ms 不写，大于 200ms 写 warn 并标 SLOW_FRAME', () => {
  const { lines, records, logger } = capture();
  assert.equal(SLOW_FRAME_MS, 200);
  assert.equal(logger.frame({ shotId: 's1', frame: 1, durationMs: 200 }), false);
  assert.equal(logger.frame({ shotId: 's1', frame: 2, durationMs: 150 }), false);
  assert.equal(lines.length, 0);
  assert.equal(logger.frame({ shotId: 's1', frame: 3, durationMs: 201 }), true);
  assert.deepEqual(records().map((r) => [r.level, r.code, r.frame, r.durationMs]), [['warn', 'SLOW_FRAME', 3, 201]]);
});

test('服务端日志完整保留堆栈、相对路径、哈希、argv、exitCode/signal 与末 4KB stderr，只脱敏凭据键', () => {
  const { records, logger } = capture({ runId: 'run_02', stage: 'comp' });
  const err = new Error('stitch failed at comp/deliver.mjs');
  logger.error(err, { code: 'VERIFY_FAILED', path: 'out/demo/master.mp4', sha256: 'a'.repeat(64), token: 'tok_should_not_log' });
  logger.subprocess({ argv: ['ffmpeg', '-i', 'in.mov', '-c:v', 'libx264'], exitCode: null, signal: 'SIGSEGV', stderr: `${'line\n'.repeat(2000)}last line` });
  const [failure, proc] = records();
  assert.equal(failure.code, 'VERIFY_FAILED');
  assert.ok(failure.stack.includes('at '), '堆栈原样保留');
  assert.ok(failure.message.includes('comp/deliver.mjs'), '相对路径原样保留');
  assert.equal(failure.sha256, 'a'.repeat(64), '哈希原样保留');
  assert.equal(failure.token, '[已脱敏]');
  assert.deepEqual(proc.argv, ['ffmpeg', '-i', 'in.mov', '-c:v', 'libx264']);
  assert.equal(proc.exitCode, null);
  assert.equal(proc.signal, 'SIGSEGV');
  assert.ok(proc.stderr.endsWith('last line') && proc.stderr.length < 4100, 'stderr 截到末尾 4KB，保留最后几行');
  assert.equal(proc.level, 'warn');
});

test('对外响应：脱敏凭据与口令模式，去掉 stack，保留 code、message、路径与哈希', () => {
  const { records, logger } = capture();
  logger.error(new Error('render failed for films/demo/out/a.mp4'), { code: 'INTERNAL_BUG', digest: 'sha256:' + 'b'.repeat(64), apiKey: 'k', nested: { password: 'p', note: 'token=abcd1234 Bearer qqq' } });
  const external = redactForExternal(records()[0]);
  assert.equal('stack' in external, false);
  assert.equal(external.code, 'INTERNAL_BUG');
  assert.ok(external.message.includes('films/demo/out/a.mp4'));
  assert.equal(external.digest, 'sha256:' + 'b'.repeat(64));
  assert.equal(external.apiKey, '[已脱敏]');
  assert.deepEqual(external.nested, { password: '[已脱敏]', note: 'token=[已脱敏] Bearer [已脱敏]' });
});

test('redactSecrets 不改入参，处理 URL 内嵌口令与自定义令牌前缀，超深嵌套安全截断', () => {
  const input = { Authorization: 'Bearer xyz', url: 'https://user:hunter2@example.invalid/x', private_key: 'k', note: 'bmw_' + '0123456789abcdef0123', keep: 42 };
  const before = JSON.stringify(input);
  const out = redactSecrets(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(out, { Authorization: '[已脱敏]', url: 'https://[已脱敏]@example.invalid/x', private_key: '[已脱敏]', note: '[令牌]', keep: 42 });
  assert.ok(Object.isFrozen(out));
  let deep = {};
  const root = deep;
  for (let i = 0; i < 14; i++) { deep.next = {}; deep = deep.next; }
  assert.equal(redactSecrets(root).next.next.next.next.next.next.next.next.next.next.next.next.next, '[已截断]');
});

test('child 合并上下文；minLevel 过滤低级别日志；非法参数直接报错', () => {
  const quiet = capture({ runId: 'run_03', filmId: 'demo', minLevel: 'warn' });
  quiet.logger.child({ shotId: 's2' }).boundary('shot.end');
  quiet.logger.child({ shotId: 's2' }).frame({ durationMs: 999 });
  quiet.logger.child({ shotId: 's3' }).error(new Error('x'));
  assert.deepEqual(quiet.records().map((r) => [r.runId, r.filmId, r.shotId, r.level]), [['run_03', 'demo', 's2', 'warn'], ['run_03', 'demo', 's3', 'error']]);
  const loud = capture({ runId: 'run_03', filmId: 'demo' });
  loud.logger.child({ shotId: 's2' }).child({ stage: 'comp' }).boundary('shot.end');
  const [record] = loud.records();
  assert.deepEqual([record.runId, record.filmId, record.shotId, record.stage, record.code], ['run_03', 'demo', 's2', 'comp', 'shot.end']);
  assert.throws(() => createLogger({ minLevel: 'verbose' }), TypeError);
  assert.throws(() => createLogger({ sink: 5 }), TypeError);
});

test('默认写到 process.stderr；自定义可结束的流在 close() 时结束', (t) => {
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  t.after(() => { process.stderr.write = originalWrite; });
  createLogger({ runId: 'run_04' }).boundary('boot');
  process.stderr.write = originalWrite;
  assert.equal(JSON.parse(chunks[0]).runId, 'run_04');
  const sink = new Writable({ write(chunk, enc, cb) { cb(); } });
  const logger = createLogger({ sink });
  logger.boundary('boot');
  return new Promise((resolve) => {
    sink.on('finish', () => resolve());
    logger.close();
  });
});

test('错误 message、stderr 与嵌套字符串同样脱敏，正常文件名不误伤', () => {
  const { lines, records, logger } = capture();
  const err = new Error('https://user:password@example.invalid/x Bearer abcdefgh sk_live_abcdefgh');
  logger.error(err, { note: 'token=abcdefgh', stderr: 'https://u:p@example.invalid' });
  logger.write('info', 'key-light-preset.mjs key_frame_001.png', { path: 'key-light-preset.mjs', other: 'key_frame_001.png' });
  const text = lines.join('');
  assert.ok(!text.includes('password') && !text.includes('Bearer abcdefgh') && !text.includes('sk_live_abcdefgh'));
  assert.ok(!text.includes('token=abcdefgh') && !text.includes('u:p@'));
  assert.equal(records()[1].message, 'key-light-preset.mjs key_frame_001.png');
  assert.equal(records()[1].path, 'key-light-preset.mjs');
  assert.equal(records()[1].other, 'key_frame_001.png');
});

test('redactForExternal 递归去掉 cause.stack 与数组里的 stack', () => {
  const external = redactForExternal({ stack: 'top', cause: { stack: 'cause', message: 'kept', deeper: [{ stack: 'array', code: 'E' }] } });
  assert.deepEqual(external, { cause: { message: 'kept', deeper: [{ code: 'E' }] } });
  assert.ok(Object.isFrozen(external.cause.deeper[0]));
});

test('循环引用、超深字段与 BigInt 可安全写入，ts/level/message 不被 fields 覆写', () => {
  const { records, logger } = capture();
  const circular = { bigint: 9007199254740993n };
  circular.self = circular;
  logger.boundary('safe', { circular, ts: 'forged', level: 'debug', message: 'forged' });
  const [record] = records();
  assert.equal(record.circular.bigint, '9007199254740993');
  assert.equal(record.circular.self, '[循环引用]');
  assert.equal(record.message, 'safe');
  assert.equal(record.level, 'info');
  assert.notEqual(record.ts, 'forged');
  assert.ok(!Number.isNaN(Date.parse(record.ts)));
});

test('tailBytes 取末尾若干字节且不切坏多字节字符', () => {
  assert.equal(tailBytes('short'), 'short');
  assert.equal(tailBytes(null), '');
  assert.equal(tailBytes('abcdef', 3), 'def');
  assert.equal(tailBytes('汉字汉字汉字', 7), '汉字');
});

test('文字中的 Basic 请求头与 JSON 凭据完整脱敏', () => {
  const data = { password: 'hunter2', token: 'synthetic', api_key: 'k123', userCredential: 'escaped"value', other: 'keep' };
  for (const redact of [redactSecrets, redactForExternal]) {
    assert.equal(redact('Authorization: Basic dXNlcjpzZWNyZXQ='), 'Authorization: [已脱敏]');
    assert.deepEqual(JSON.parse(redact(JSON.stringify(data, null, 2))), {
      password: '[已脱敏]', token: '[已脱敏]', api_key: '[已脱敏]', userCredential: '[已脱敏]', other: 'keep',
    });
  }
});

test('子进程日志在 4 KiB 边界之前脱敏，并保留完整 UTF-8 标记', () => {
  const { logger, records } = capture();
  logger.subprocess({ exitCode: 1, stderr: 'Bearer ' + 'SYNTH_SECRET_987654321' + 'x'.repeat(4096 - 22) });
  assert.equal(records()[0].stderr, 'Bearer [已脱敏]');
  const suffix = ' ' + 'x'.repeat(4091);
  logger.subprocess({ exitCode: 1, stderr: 'Bearer sample' + suffix });
  assert.equal(records()[1].stderr, suffix);
});

test('Digest 多参数、空用户名 URL 以及 Basic/Bearer 后的正文', () => {
  const { logger, records } = capture();
  logger.write('info', 'Authorization: Digest username="alice", realm="app", response="deadbeef"\nnext', {
    url: 'http://:fixture-pass@127.0.0.1:8188',
  });
  assert.equal(records()[0].message, 'Authorization: [已脱敏]\nnext');
  assert.equal(records()[0].url, 'http://[已脱敏]@127.0.0.1:8188');
  for (const scheme of ['Basic', 'Bearer']) {
    assert.equal(redactSecrets(`Authorization: ${scheme} abc 正文 continued`), 'Authorization: [已脱敏] 正文 continued');
  }
});

test('JSON 日志截断字符串、数组与数字凭据隐藏整个值', () => {
  assert.equal(redactSecrets('{"token":"cut-off'), '{"token":"[已脱敏]"');
  assert.equal(redactSecrets('prefix " with {"token":["cut-off'), 'prefix " with {"token":"[已脱敏]"');
  const input = { keep: [{ token: ['a', ['b'], { nested: ']' }], access_key: 789, other: 42 }] };
  assert.deepEqual(JSON.parse(redactSecrets(JSON.stringify(input))), {
    keep: [{ token: '[已脱敏]', access_key: '[已脱敏]', other: 42 }],
  });
});

test('纯文本口令键与 Cookie 头整段脱敏，正常文件名与无值键名不误伤', () => {
  const cases = [
    ['passwd=hunter2', 'passwd=[已脱敏]'],
    ['private_key: pk-value', 'private_key: [已脱敏]'],
    ['access_key=ak-value', 'access_key=[已脱敏]'],
    ['openai_key=ok-value', 'openai_key=[已脱敏]'],
    ['anthropic_key=ank-value', 'anthropic_key=[已脱敏]'],
    ['gemini_key=gk-value', 'gemini_key=[已脱敏]'],
    ['credential=cred-value', 'credential=[已脱敏]'],
    ['my-api-key=xyz-value', 'my-api-key=[已脱敏]'],
  ];
  for (const [text, expected] of cases) {
    for (const redact of [redactSecrets, redactForExternal]) assert.equal(redact(text), expected);
    assert.equal(redactedStderrTail(text), expected);
  }
  assert.equal(redactSecrets('Cookie: session=abc; other=def'), 'Cookie: [已脱敏]');
  assert.equal(redactForExternal('Cookie: session=abc; other=def'), 'Cookie: [已脱敏]');
  assert.equal(redactedStderrTail('Cookie: session=abc; other=def'), 'Cookie: [已脱敏]');
  assert.equal(redactSecrets('key-light-preset.mjs key_frame_001.png'), 'key-light-preset.mjs key_frame_001.png');
});

test('logger.mjs 不超过 120 行', () => {
  const lines = fs.readFileSync(new URL('./logger.mjs', import.meta.url), 'utf8').split('\n');
  assert.ok(lines.length <= 121 && lines.filter((l, i, a) => i < a.length - 1 || l !== '').length <= 120, `实际 ${lines.length} 行`);
});
