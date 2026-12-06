// AI 生成内容标识：无。
// core/foundation/config.mjs 的单元测试：类型解析、深度冻结、未知键与坏值报错、表与仓库里实际用到的键不漂移。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, ENV_KEYS, ENV_SCHEMA, loadConfig, nearestEnvKey } from './config.mjs';

test('一次解析出全部键：类型正确、未设置的取默认值、结果深度冻结', () => {
  const config = loadConfig({
    FFMPEG: '/usr/bin/ffmpeg', BEIMING_FRAME_TIMEOUT: '1500', BEIMING_DEBUG: 'TRUE', BEIMING_GPU: 'software-ok', RENDER_SLOTS: '4',
    BEIMING_API_TOKEN: 'tok_live_secret', BEIMING_DENY_READ_DIRS: path.delimiter === ';' ? 'a;b' : ' a :b: ', PATH: '/usr/bin', HOME: '/home/someone',
  });
  assert.equal(config.get('FFMPEG'), '/usr/bin/ffmpeg');
  assert.equal(config.get('BEIMING_FRAME_TIMEOUT'), 1500);
  assert.equal(config.get('BEIMING_DEBUG'), true);
  assert.equal(config.get('BEIMING_GPU'), 'software-ok');
  assert.equal(config.get('RENDER_SLOTS'), 4);
  assert.deepEqual(config.get('BEIMING_DENY_READ_DIRS'), ['a', 'b']);
  assert.equal(config.get('BEIMING_CHROME'), null, '未设置的字串键为 null');
  assert.equal(config.get('BEIMING_CHASSIS_E2E'), false, '未设置的布尔键为 false');
  assert.equal(config.describe('BEIMING_API_TOKEN').secret, true);
  assert.equal(config.snapshot().BEIMING_API_TOKEN, '[已脱敏]');
  assert.equal(config.snapshot().BEIMING_FRAME_TIMEOUT, 1500);
  assert.equal('PATH' in config.raw, false, '操作系统变量不属于本仓，不收进配置');
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.raw) && Object.isFrozen(config.snapshot()));
  const frozenList = loadConfig({ BEIMING_DENY_READ_DIRS: 'a' }).get('BEIMING_DENY_READ_DIRS');
  assert.ok(Object.isFrozen(frozenList));
  assert.throws(() => config.get('PATH'), ConfigError, '没登记的键不能通过 get() 读取');
  assert.throws(() => config.describe('PATH'), ConfigError);
});

test('以 BEIMING_ / BM_ 开头却没登记的键让启动失败，并给出最相近的已登记键', () => {
  assert.throws(() => loadConfig({ BEIMING_BLENDR: '/x' }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.errors[0].code, 'ENV_UNKNOWN_KEY');
    assert.equal(err.errors[0].key, 'BEIMING_BLENDR');
    assert.equal(err.errors[0].didYouMean, 'BEIMING_BLENDER');
    assert.equal('received' in err.errors[0] && err.errors[0].received, '[已脱敏]', '不回显未知键的值');
    return true;
  });
  assert.throws(() => loadConfig({ BM_TYPO_KEY: '1' }), ConfigError);
  assert.equal(nearestEnvKey('BEIMING_CHROM'), 'BEIMING_CHROME');
  assert.equal(nearestEnvKey('BEIMING_ZZZZZZZZZZZZZZZZ'), null);
});

test('坏值一次报全：非整数、越界整数、不在枚举里的值；凭据键的值不回显', () => {
  assert.throws(() => loadConfig({ BEIMING_FRAME_TIMEOUT: 'soon', RENDER_SLOTS: '0', BEIMING_GPU: 'maybe', BEIMING_ANGLE: 'metal' }), (err) => {
    const problems = err.errors.map((e) => [e.code, e.key, e.received]);
    assert.deepEqual(problems, [
      ['ENV_BAD_VALUE', 'BEIMING_FRAME_TIMEOUT', 'soon'],
      ['ENV_BAD_VALUE', 'BEIMING_GPU', 'maybe'],
      ['ENV_BAD_VALUE', 'RENDER_SLOTS', '0'],
    ]);
      assert.ok(err.errors.every((e) => Array.isArray(e.fix) && e.fix.length > 0), '每条问题都带修法');
    return true;
  });
});

test('整数必须是安全整数，登记键的非字符串环境值统一抛 ConfigError', () => {
  assert.throws(() => loadConfig({ BEIMING_FRAME_TIMEOUT: '9007199254740992' }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.errors[0].code, 'ENV_BAD_VALUE');
    return true;
  });
  assert.equal(loadConfig({ BEIMING_FRAME_TIMEOUT: '9007199254740991' }).get('BEIMING_FRAME_TIMEOUT'), 9007199254740991);
  for (const value of [1, true, {}, ['1']]) {
    assert.throws(() => loadConfig({ BEIMING_FRAME_TIMEOUT: value }), ConfigError);
  }
  assert.throws(() => loadConfig({ BEIMING_API_TOKEN: 42 }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.ok(!JSON.stringify(err.errors).includes('42'), '非字符串凭据也不回显');
    return true;
  });
});

test('环境变量表自身合法：键名唯一、类型合法、默认值与类型一致', () => {
  assert.equal(new Set(ENV_KEYS).size, ENV_KEYS.length);
  for (const r of ENV_SCHEMA) {
    assert.ok(/^[A-Z][A-Z0-9_]*$/.test(r.key), r.key);
    assert.ok(['string', 'int', 'bool', 'list'].includes(r.type), r.key);
    assert.ok(Object.isFrozen(r));
    if (r.type === 'bool') assert.equal(typeof r.default, 'boolean', r.key);
    if (r.type === 'list') assert.ok(Array.isArray(r.default) && r.default.length === 0, r.key);
    if (r.type === 'string' && !r.enum) assert.equal(r.default, null, r.key);
    if (r.enum) assert.ok(Object.isFrozen(r.enum), `${r.key} 的 enum 必须深冻结`);
    if (Array.isArray(r.default)) assert.ok(Object.isFrozen(r.default), `${r.key} 的 default 必须深冻结`);
  }
});

test('仓库里实际用到的 BEIMING_ / BM_ 变量都已登记（新增变量必须先登记到 ENV_SCHEMA）', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const known = new Set(ENV_KEYS);
  const missing = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full === path.join(root, 'engine', 'native')) continue; // 外部 B 路线运行时边界，不属于开源 core 配置
        if (!['node_modules', 'out', '.git', 'fixtures'].includes(entry.name)) walk(full);
      } else if (full === path.join(root, 'beiming', 'kernel', 'guard.test.mjs')) {
        // guard 自身的反例夹具：BM_MODE 只出现在 put() 写进临时沙箱的正文字符串里，
        // 用来验证 no-direct-env 会报错，不是真实的环境变量读取，不得登记进 ENV_SCHEMA。
        continue;
      } else if (/\.(js|mjs|cjs|ts)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        for (const match of text.matchAll(/process\.env\.((?:BEIMING|BM)_[A-Za-z0-9_]+)/g)) {
          if (!known.has(match[1])) missing.add(`${match[1]} (${path.relative(root, full)})`);
        }
      }
    }
  };
  for (const dir of ['beiming', 'engine', 'tools', 'core']) if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
  assert.deepEqual([...missing].sort(), []);
});
