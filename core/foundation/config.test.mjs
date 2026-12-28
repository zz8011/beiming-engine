// AI 生成内容标识：无。
// core/foundation/config.mjs 的单元测试：类型解析、深度冻结、未知键与坏值报错、表与仓库里实际用到的键不漂移。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, ENV_KEYS, ENV_SCHEMA, buildChildEnv, loadConfig, nearestEnvKey, readRegisteredEnv, readSystemPathEnv } from './config.mjs';
import { redactForExternal, redactSecrets, redactedStderrTail } from './logger.mjs';
import { writeReproBundle } from './repro.mjs';

test('ffmpegPath 使用 FFMPEG 指定的路径，未设或全空格时回退 ffmpeg', () => {
  const configUrl = new URL('./config.mjs', import.meta.url).href;
  const script = `import { ffmpegPath } from ${JSON.stringify(configUrl)}; process.stdout.write(ffmpegPath);`;
  for (const [setting, expected] of [[undefined, 'ffmpeg'], ['/custom/bin/ffmpeg', '/custom/bin/ffmpeg'], ['   ', 'ffmpeg']]) {
    const env = { ...process.env };
    delete env.FFMPEG;
    if (setting !== undefined) env.FFMPEG = setting;
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' }), expected);
  }
});

test('全部登记凭据在日志、对外响应和复现包中逐键脱敏', async (t) => {
  const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bm-config-'));
  t.after(() => fs.promises.rm(parent, { recursive: true, force: true }));
  const keys = ENV_SCHEMA.filter((row) => row.secret).map((row) => row.key);
  const env = Object.fromEntries(keys.map((key) => [key, 'synthetic-raw-value']));
  env.COMFY_URL = 'http://:fixture-pass@127.0.0.1:8188';
  const raw = Object.fromEntries(ENV_KEYS.map((key) => [key, env[key] ?? 'public-value']));
  const { dir } = await writeReproBundle(parent, { env: raw, ir: {}, lock: {}, argv: ['node'] });
  const disk = await fs.promises.readFile(path.join(dir, 'env.json'), 'utf8');
  assert.doesNotMatch(disk, /synthetic-raw-value|fixture-pass/);
  for (const view of [redactSecrets(raw), redactForExternal(raw), loadConfig(env).snapshot(), JSON.parse(disk).env]) {
    assert.deepEqual(ENV_KEYS.filter((key) => view[key] === '[已脱敏]'), keys);
    assert.equal(view.COMFY_URL, 'http://[已脱敏]@127.0.0.1:8188');
  }
});

test('纯文本 KEY=VALUE / KEY: VALUE 的全部登记凭据在三个脱敏入口都不透传', () => {
  const keys = ENV_SCHEMA.filter((row) => row.secret).map((row) => row.key);
  assert.equal(keys.length, 4, '登记表里的凭据键数量变了，这组回归要跟着扩');
  for (const key of keys) {
    for (const text of [`${key}=synthetic-raw-value`, `${key}: synthetic-raw-value`, `prefix ${key} = synthetic-raw-value suffix`]) {
      for (const redact of [redactSecrets, redactForExternal]) {
        assert.doesNotMatch(redact(text), /synthetic-raw-value/, `${key} 在 ${redact.name} 明文透传`);
      }
      assert.doesNotMatch(redactedStderrTail(text), /synthetic-raw-value/, `${key} 在 redactedStderrTail 明文透传`);
    }
  }
});

test('有上限的整数接受边界并拒绝 999', () => {
  for (const [key, max] of [['BEIMING_CORE_BATCH', 64]]) {
    assert.equal(loadConfig({ [key]: String(max) }).get(key), max);
    for (const value of [0, max + 1, 999]) assert.throws(() => loadConfig({ [key]: String(value) }), ConfigError);
  }
});

test('一次解析出全部键：类型正确、未设置的取默认值、结果深度冻结', () => {
  const config = loadConfig({
    FFMPEG: '/usr/bin/ffmpeg', BEIMING_FRAME_TIMEOUT: '1500', BEIMING_DEBUG: 'TRUE', BEIMING_GPU: 'software-ok', RENDER_SLOTS: '4',
    BEIMING_MINIMAX_KEY: 'tok_live_secret', BEIMING_DENY_READ_DIRS: [' a ', 'b', ' '].join(path.delimiter), PATH: '/usr/bin', HOME: '/home/someone',
  });
  assert.equal(config.get('FFMPEG'), '/usr/bin/ffmpeg');
  assert.equal(config.get('BEIMING_FRAME_TIMEOUT'), 1500);
  assert.equal(config.get('BEIMING_DEBUG'), true);
  assert.equal(config.get('BEIMING_R3D_AUDIO_MUTE'), true);
  assert.equal(loadConfig({ BEIMING_R3D_AUDIO_MUTE: '0' }).get('BEIMING_R3D_AUDIO_MUTE'), false);
  assert.equal(config.get('BEIMING_GPU'), 'software-ok');
  assert.equal(config.get('RENDER_SLOTS'), 4);
  assert.deepEqual(config.get('BEIMING_DENY_READ_DIRS'), [' a ', 'b']);
  assert.equal(config.get('BEIMING_CHROME'), null, '未设置的字串键为 null');
  assert.equal(config.get('BEIMING_CHASSIS_E2E'), false, '未设置的布尔键为 false');
  assert.equal(config.describe('BEIMING_MINIMAX_KEY').secret, true);
  assert.equal(config.snapshot().BEIMING_MINIMAX_KEY, '[已脱敏]');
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
  assert.throws(() => loadConfig({ BEIMING_MINIMAX_KEY: 42 }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.ok(!JSON.stringify(err.errors).includes('42'), '非字符串凭据也不回显');
    return true;
  });
});

test('环境变量表自身合法：键名唯一、类型合法、默认值与类型一致', () => {
  assert.equal(new Set(ENV_KEYS).size, ENV_KEYS.length);
  for (const r of ENV_SCHEMA) {
    assert.ok(/^[A-Z][A-Z0-9_]*$/.test(r.key), r.key);
    assert.ok(['string', 'number', 'int', 'bool', 'list'].includes(r.type), r.key);
    assert.ok(Object.isFrozen(r));
    if (r.type === 'bool') assert.equal(typeof r.default, 'boolean', r.key);
    if (r.type === 'list') assert.ok(Array.isArray(r.default) && r.default.length === 0, r.key);
    if (r.type === 'string' && !r.enum) assert.equal(r.default, null, r.key);
    if (r.enum) assert.ok(Object.isFrozen(r.enum), `${r.key} 的 enum 必须深冻结`);
    if (Array.isArray(r.default)) assert.ok(Object.isFrozen(r.default), `${r.key} 的 default 必须深冻结`);
  }
});

test('公开的环境键与 spec.json 双向一致，内部运行时与测试夹具单独登记', () => {
  const spec = JSON.parse(fs.readFileSync(new URL('../../tools/env/spec.json', import.meta.url), 'utf8'));
  const internal = new Set(`
    BEIMING_WORKSPACE BM_A13_HOST_TOKEN BEIMING_DSTACK_HOST BEIMING_DSTACK_FILM BEIMING_DSTACK_GPU BEIMING_DUAL_HOST
    BEIMING_SANDBOX_OCI_RUNTIME BEIMING_SANDBOX_OCI_IMAGE BEIMING_CHROMIUM_NO_SANDBOX BEIMING_RASTER_GATE_STRICT BEIMING_SKIP_CLAUDE_DOCTOR BEIMING_REQUIRE BEIMING_STUDY_CONTROL
    BM_LOG_DIR BM_PIDFILE BM_SEEN_ENV BM_TEST_FAIL_APPEND BM_TEST_FAIL_RENAME BM_TEST_FAIL_RENAME_TARGET
    BM_TEST_LOCK_JSON BM_TEST_LOCK_TARGET BM_TEST_PARTIAL_ENOSPC BM_TEST_NODE_EXTRA BEIMING_IPC_TEST_BLOCKED
    BEIMING_IPC_TEST_PASSTHROUGH BEIMING_FNCHECK_E2E BEIMING_UNREGISTERED_JS_VAR BEIMING_UNREGISTERED_SNAPSHOT_X
    BEIMING_STUB_MODE BEIMING_X8_REQUIRE_RENDER BEIMING_OWN_DIR BEIMING_FS_SPY_LOG BEIMING_B20_TRACE
    BEIMING_C13_SOURCE BEIMING_CORE_PACK_ONLY_BIN BEIMING_L15_TRUTH_DIR BEIMING_L16_TRUTH_DIR BEIMING_L17_TRUTH_DIR
    BEIMING_03B_EVENTS BEIMING_03B_SOUND_SCRIPT`.trim().split(/\s+/));
  const ours = /^(BEIMING_|BM_)/;
  assert.ok(!ENV_KEYS.includes(['R3D', 'BIN'].join('_')));
  assert.deepEqual(ENV_KEYS.filter((key) => ours.test(key) && !internal.has(key)).sort(),
    spec.envVars.map(({ name }) => name).filter((key) => ours.test(key)).sort());
  for (const angle of ['default', 'gl', 'gles', 'd3d9', ' METAL ']) {
    assert.equal(loadConfig({ BEIMING_ANGLE: angle }).get('BEIMING_ANGLE'), angle.trim().toLowerCase());
  }
  assert.equal(loadConfig({ BEIMING_GPU_BUSY_UTIL: '10' }).get('BEIMING_GPU_BUSY_UTIL'), 10);
});

test('路径首尾空格原样保留，快照脱敏非凭据字段中的口令', () => {
  const url = 'http://user:example@127.0.0.1:8188';
  const config = loadConfig({ BEIMING_DENY_READ_DIRS: '/tmp/secret ', COMFY_URL: url, BM_TEST_NODE_EXTRA: 'Bearer sample' });
  assert.deepEqual(config.get('BEIMING_DENY_READ_DIRS'), ['/tmp/secret ']);
  assert.equal(config.get('COMFY_URL'), url);
  assert.equal(config.snapshot().COMFY_URL, 'http://[已脱敏]@127.0.0.1:8188');
  assert.deepEqual(config.snapshot().BM_TEST_NODE_EXTRA, ['Bearer [已脱敏]']);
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

test('buildChildEnv：POSIX 精确键合并保留仅大小写不同的宿主变量，Windows 折叠 base 与 overrides 自身重复键', () => {
  const posix = buildChildEnv(
    { PYTHON: 'upper', PYTHONIOENCODING: 'utf-8', DROP_EXACT: undefined },
    { python: 'lower', PYTHON: 'old-upper', LD_LIBRARY_PATH: '/opt/lib', pythonioencoding: 'gbk', DROP_EXACT: 'gone', drop_exact: 'kept' },
    { caseInsensitive: false },
  );
  assert.deepEqual(posix, {
    python: 'lower',
    PYTHON: 'upper',
    LD_LIBRARY_PATH: '/opt/lib',
    pythonioencoding: 'gbk',
    PYTHONIOENCODING: 'utf-8',
    drop_exact: 'kept',
  });

  const win = buildChildEnv(
    { Path: 'first', PATH: 'second', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
    { path: 'base', LD_LIBRARY_PATH: '/opt/lib', HOME: '/home/demo', pythonioencoding: 'gbk' },
    { caseInsensitive: true },
  );
  assert.deepEqual(win, {
    LD_LIBRARY_PATH: '/opt/lib',
    HOME: '/home/demo',
    PATH: 'second',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  assert.deepEqual(
    Object.keys(win).filter((k) => k.toLowerCase() === 'path'),
    ['PATH'],
  );
});

test('buildChildEnv 保留自有 __proto__ 字符串键，按平台规则折叠大小写', () => {
  const base = { __PROTO__: 'upper', ['__proto__']: 'base' };
  for (const caseInsensitive of [false, true]) {
    for (const overrides of [{}, { ['__proto__']: 'override' }]) {
      const env = buildChildEnv(overrides, base, { caseInsensitive });
      assert.equal(Object.getPrototypeOf(env), Object.prototype);
      assert.ok(Object.prototype.hasOwnProperty.call(env, '__proto__'));
      assert.deepEqual(Object.entries(env), [
        ...(caseInsensitive ? [] : [['__PROTO__', 'upper']]),
        ['__proto__', Object.hasOwn(overrides, '__proto__') ? 'override' : 'base'],
      ]);
    }
  }
});

test('readSystemPathEnv 仅提取大小写无关的 PATH/Path 键，不泄漏其它环境变量', () => {
  assert.deepEqual(readSystemPathEnv({ PATH: '/usr/bin', SHELL: '/bin/sh', BEIMING_BLENDER: '/x' }), { PATH: '/usr/bin' });
  assert.deepEqual(readSystemPathEnv({ Path: 'blender-bin', path: 'extra-bin', TEMP: 'temp-dir' }), { Path: 'blender-bin', path: 'extra-bin' });
  assert.deepEqual(readSystemPathEnv(null), {});
});

test('readRegisteredEnv 只写入表内有值的键且不抛错：未登记键与坏值都不连带清空其它键，也不覆写 PATH / Path', () => {
  const env = {
    BEIMING_PYTHON: '/opt/venv/bin/python3', BLENDER_BIN: '', BEIMING_R3D_BIN: '/nonexistent/r3d', BEIMING_FRAME_TIMEOUT: 'soon',
    PATH: '/usr/bin', Path: 'win-bin', path: 'extra-bin', HOME: '/home/someone',
  };
  const raw = readRegisteredEnv(env);
  assert.deepEqual(raw, { BEIMING_PYTHON: '/opt/venv/bin/python3', BEIMING_FRAME_TIMEOUT: 'soon' }, '只出现已设置且非空的表内键，坏值原样给、不校验');
  assert.equal(raw.BEIMING_PYTHON, '/opt/venv/bin/python3', '未登记键与坏值共存时，显式配置的键原样保留');
  for (const key of ['BLENDER_BIN', 'BEIMING_R3D_BIN', 'PATH', 'Path', 'path', 'HOME']) {
    assert.equal(Object.hasOwn(raw, key), false, `${key} 不得作为键出现`);
  }
  assert.ok(Object.isFrozen(raw));
  for (const key of ['BEIMING_PYTHON', 'BLENDER_BIN', 'BEIMING_BLENDER']) assert.ok(ENV_KEYS.includes(key), `${key} 必须已登记`);
  assert.deepEqual(readRegisteredEnv({ BEIMING_BLENDER: '/opt/blender', BLENDER_BIN: '/opt/blender-legacy' }),
    { BEIMING_BLENDER: '/opt/blender', BLENDER_BIN: '/opt/blender-legacy' });
  assert.throws(() => loadConfig(env), (err) => err.errors.map((e) => `${e.code} ${e.key}`).join() ===
    'ENV_BAD_VALUE BEIMING_FRAME_TIMEOUT,ENV_UNKNOWN_KEY BEIMING_R3D_BIN', '整表校验仍由 loadConfig 报全');
  const valid = { BEIMING_PYTHON: '/opt/venv/bin/python3', BEIMING_DEBUG: '1', RENDER_SLOTS: '4', BM_TEST_NODE_EXTRA: 'Bearer sample' };
  const { raw: strict } = loadConfig(valid);
  assert.deepEqual(readRegisteredEnv(valid), Object.fromEntries(Object.entries(strict).filter(([, value]) => value !== null)), '有值键与 loadConfig().raw 逐键相等');
  assert.deepEqual(readRegisteredEnv(null), {});
});

test('BEIMING_CHROMIUM_NO_SANDBOX 已登记为布尔键：接受 1/0/true/false/空并拒绝非法值', () => {
  for (const [val, expected] of [['1', true], ['true', true], ['TRUE', true], ['0', false], ['false', false], ['FALSE', false], ['', false]]) {
    assert.equal(loadConfig({ BEIMING_CHROMIUM_NO_SANDBOX: val }).get('BEIMING_CHROMIUM_NO_SANDBOX'), expected, `value=${val}`);
  }
  assert.equal(loadConfig({}).get('BEIMING_CHROMIUM_NO_SANDBOX'), false);
  assert.throws(() => loadConfig({ BEIMING_CHROMIUM_NO_SANDBOX: 'maybe' }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.errors[0].code, 'ENV_BAD_VALUE');
    assert.equal(err.errors[0].key, 'BEIMING_CHROMIUM_NO_SANDBOX');
    return true;
  });
});

test('BEIMING_STUDY_CONTROL 已登记为受控消融枚举：合法值通过，非法值 Fail-Closed', () => {
  for (const val of ['0', '1', 'true', 'false', 'on', 'off', 'treatment', 'control', 'CONTROL', 'baseline', 'no-ranking', 'no-extract', '']) {
    assert.equal(loadConfig({ BEIMING_STUDY_CONTROL: val }).get('BEIMING_STUDY_CONTROL'), val.toLowerCase(), `value=${val}`);
  }
  assert.equal(loadConfig({}).get('BEIMING_STUDY_CONTROL'), null);
  for (const bad of ['maybe', '2', ' 1 ', 'invalid-arm']) {
    assert.throws(() => loadConfig({ BEIMING_STUDY_CONTROL: bad }), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.errors[0].code, 'ENV_BAD_VALUE');
      assert.equal(err.errors[0].key, 'BEIMING_STUDY_CONTROL');
      return true;
    });
  }
});
