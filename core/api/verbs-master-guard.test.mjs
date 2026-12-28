// core/api/verbs render() 的终渲入口守卫：codecMode='fast' 与 BEIMING_AUDIO_STEMS 必须 Fail-Closed 抛 CoreError，且不误杀。
// 守卫排在解析计划之前，所以拿 null 当计划：被守卫拒掉的用例报守卫的错误码，没被拒的用例报的是计划的参数错。
// 不起 ffmpeg、不写文件；分轨环境变量只在 withStems 里改动，每条用例结束都在 finally 里恢复。
import assert from 'node:assert/strict';
import test from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { render } from './verbs.mjs';

const STEM_ENV = 'BEIMING_AUDIO_STEMS';
const FAST_ERROR = { code: 'INVALID_ARGUMENT', path: '/codecMode' };
const STEMS_ERROR = { code: 'ENV_AUDIO_STEMS_SET', path: '/env/BEIMING_AUDIO_STEMS' };
const PLAN_ERROR = { code: 'INVALID_ARGUMENT', path: '' };
const ENV_BEFORE = { ...process.env };

// 改分轨变量只在这里发生：value 为 undefined 表示删掉它；记下原值，finally 里原样恢复（原本没设就仍删掉）。
async function withStems(value, fn) {
  const had = Object.hasOwn(process.env, STEM_ENV);
  const previous = process.env[STEM_ENV];
  if (value === undefined) delete process.env[STEM_ENV];
  else process.env[STEM_ENV] = value;
  try { return await fn(); } finally {
    if (had) process.env[STEM_ENV] = previous;
    else delete process.env[STEM_ENV];
  }
}

// 守卫的错误：必须是 CoreError、码与路径都对，并且能写出错误信封（与 ENV_AUDIO_UNRENDERED 同一口径）；
// 与 render() 的其他参数错同形：不写复现包（reproDir 为 null）。
const guardError = ({ code, path }) => (error) => {
  assert.ok(error instanceof CoreError, `应是 CoreError，收到 ${error?.constructor?.name}`);
  assert.equal(error.code, code);
  assert.equal(error.path, path);
  assert.equal(error.reproDir, null, '守卫的错误不写复现包');
  assert.equal(typeof error.toEnvelope, 'function');
  assert.equal(error.toEnvelope('run_guard').ok, false);
  return true;
};

const tally = { pos: 0, neg: 0 };
const CASES = { pos: [], neg: [] };
const add = (kind, name, fn) => CASES[kind].push({ name, fn });

// ── 正样本：必须被守卫拒掉 ──
for (const [label, codecMode] of [['fast', 'fast'], ['全大写 FAST', 'FAST'], ['首字母大写 Fast', 'Fast'], ['首尾空白', '  fast \t\n'], ['数组 [ fast ]', [' fast ']], ['String 对象', new String('FAST')]]) {
  add('pos', `render() 收到 codecMode ${label} 必红`, () => withStems(undefined, () =>
    assert.rejects(render(null, { codecMode }), guardError(FAST_ERROR))));
}
for (const [label, value] of [['1', '1'], ['true', 'true'], ['vo,music', 'vo,music'], ['目录路径', '/srv/private/run/audio/stems']]) {
  add('pos', `render() 在 BEIMING_AUDIO_STEMS=${label} 时必红，且报错不回显原值`, () => withStems(value, () =>
    assert.rejects(render(null, {}), (error) => {
      guardError(STEMS_ERROR)(error);
      // 只对非空值查回显：空串是任何字符串的子串，拿它查出来的「没回显」是句空话。
      assert.equal(JSON.stringify(error.toJSON()).includes(value), false, '报错里不得出现分轨变量的原值');
      return true;
    })));
}
add('pos', 'render() 在 BEIMING_AUDIO_STEMS 只有空白字符时也必红（只有未设置与空字符串算没开）', () => withStems('   ', () =>
  assert.rejects(render(null, {}), guardError(STEMS_ERROR))));
add('pos', '分轨变量与 fast 同时出现也必红，且值经 options 透传同样被拒', () => withStems('1', () =>
  assert.rejects(render(null, { codecMode: 'FAST', runId: 'run_guard' }), guardError(FAST_ERROR))));

// ── 负样本：不得误杀，调用要走到解析计划那一步 ──
for (const [label, codecMode] of [['undefined', undefined], ['master', 'master'], ['slow', 'slow'], ['software', 'software'], ['形近词 faster', 'faster'], ['形近词 fastest', 'fastest'], ['形近词 fas', 'fas'], ['空字符串', ''], ['false', false], ['数字 0', 0], ['null', null], ['数组 [master]', ['master']], ['普通对象', { mode: 'fast' }]]) {
  add('neg', `render() 收到非 fast 的 codecMode（${label}）不被守卫拦`, () => withStems(undefined, () =>
    assert.rejects(render(null, { codecMode }), guardError(PLAN_ERROR))));
}
add('neg', 'BEIMING_AUDIO_STEMS 未设置时不被守卫拦', () => withStems(undefined, () =>
  assert.rejects(render(null, {}), guardError(PLAN_ERROR))));
add('neg', 'BEIMING_AUDIO_STEMS 为空字符串时不被守卫拦', () => withStems('', () =>
  assert.rejects(render(null, {}), guardError(PLAN_ERROR))));
add('neg', '带着 runId 等其他 options 时不被守卫拦', () => withStems(undefined, () =>
  assert.rejects(render(null, { runId: 'run_guard' }), guardError(PLAN_ERROR))));

for (const kind of ['pos', 'neg']) {
  for (const { name, fn } of CASES[kind]) test(`[${kind}] ${name}`, () => { tally[kind] += 1; return fn(); });
}

test('样本分母与环境恢复：正负样本够数且每条都实际执行（pos >= 4，neg >= 8；0 样本判 FAIL），分轨变量回到原样', (t) => {
  const line = `PR-E3 render 守卫样本分母 pos=${tally.pos}/${CASES.pos.length} neg=${tally.neg}/${CASES.neg.length}`;
  t.diagnostic(line);
  assert.deepEqual(tally, { pos: CASES.pos.length, neg: CASES.neg.length }, line);
  assert.ok(CASES.pos.length >= 4, `pos 不足 4：${line}`);
  assert.ok(CASES.neg.length >= 8, `neg 不足 8：${line}`);
  assert.equal(Object.hasOwn(process.env, STEM_ENV), Object.hasOwn(ENV_BEFORE, STEM_ENV), '分轨变量恢复后：是否设置要与开跑前一致');
  assert.equal(process.env[STEM_ENV], ENV_BEFORE[STEM_ENV], '分轨变量恢复后：取值要与开跑前一致');
});
