// AI 生成内容标识：无。
// 24 组独立盲调：修复器只消费 5 要素信封中的 RFC 6902 fix，不知道 FilmIR 字段。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, applyJsonPatchFix } from './verbs.mjs';
import { repairError } from './repair.mjs';
import { CoreError } from '../kernel/errors.mjs';

const valid = () => ({
  irVersion: '1.0',
  seed: 7,
  output: { size: [32, 32], fps: '24/1', frames: 8 },
  shots: [{ id: 'intro', in: 0, out: 8, backend: 'page', module: 'memory.mjs', colorRef: 'srgb' }],
  events: [{ id: 'beat', at: 2, audio: { sfx: 'tick' } }],
  audio: { mode: 'none', loudness: -14 },
  delivery: { web: false },
});

const twoShotValid = () => ({
  ...valid(),
  output: { size: [32, 32], fps: '24/1', frames: 12 },
  shots: [
    { id: 'intro', in: 0, out: 4, backend: 'page', module: 'a.mjs', colorRef: 'srgb' },
    { id: 'main', in: 4, out: 12, backend: 'page', module: 'b.mjs', colorRef: 'srgb' },
  ],
});

// 独立未硬编码变体：覆盖语义同义词、通用 Damerau-Levenshtein<=2 拼写错误、字符串数字强转与多镜头上下文修复。
const cases = [
  ['输出分辨率同义词 output.resolution', () => valid(), (v) => { v.output.resolution = v.output.size; Reflect.deleteProperty(v.output, 'size'); }],
  ['输出总帧数同义词 output.totalFrames', () => valid(), (v) => { v.output.totalFrames = 8; Reflect.deleteProperty(v.output, 'frames'); }],
  ['镜头后端同义词 shots[0].renderer', () => valid(), (v) => { v.shots[0].renderer = 'page'; Reflect.deleteProperty(v.shots[0], 'backend'); }],
  ['双镜头缺首镜终点 shots[0].out', () => twoShotValid(), (v) => Reflect.deleteProperty(v.shots[0], 'out')],
  ['双镜头缺次镜起点 shots[1].in', () => twoShotValid(), (v) => Reflect.deleteProperty(v.shots[1], 'in')],
  ['帧率同义词带字符串数字 framerate:"24"', () => valid(), (v) => { v.output.framerate = '24'; Reflect.deleteProperty(v.output, 'fps'); }],
  ['全新拼写错误 bckend', () => valid(), (v) => { v.shots[0].bckend = 'page'; Reflect.deleteProperty(v.shots[0], 'backend'); }],
  ['全新拼写错误 framrate', () => valid(), (v) => { v.output.framrate = 24; Reflect.deleteProperty(v.output, 'fps'); }],
  ['全新拼写错误 resoluton（经 resolution 距离 1 归一）', () => valid(), (v) => { v.output.resoluton = [32, 32]; Reflect.deleteProperty(v.output, 'size'); }],
  ['全新拼写错误 colrRef', () => valid(), (v) => { v.shots[0].colrRef = 'srgb'; Reflect.deleteProperty(v.shots[0], 'colorRef'); }],
  ['全新拼写错误 moduel（相邻换位距离 1）', () => valid(), (v) => { v.shots[0].moduel = 'memory.mjs'; Reflect.deleteProperty(v.shots[0], 'module'); }],
  ['缺 IR 版本', () => valid(), (v) => Reflect.deleteProperty(v, 'irVersion')],
  ['种子为负', () => valid(), (v) => { v.seed = -1; }],
  ['奇数宽度', () => valid(), (v) => { v.output.size[0] = 31; }],
  ['帧率非有理数', () => valid(), (v) => { v.output.fps = '24'; }],
  ['缺总帧数', () => valid(), (v) => Reflect.deleteProperty(v.output, 'frames')],
  ['缺镜头 ID', () => valid(), (v) => Reflect.deleteProperty(v.shots[0], 'id')],
  ['镜头起点不连续', () => valid(), (v) => { v.shots[0].in = 1; }],
  ['单镜头缺终点', () => valid(), (v) => Reflect.deleteProperty(v.shots[0], 'out')],
  ['未知后端近似拼写 pager', () => valid(), (v) => { v.shots[0].backend = 'pager'; }],
  ['缺镜头模块', () => valid(), (v) => Reflect.deleteProperty(v.shots[0], 'module')],
  ['色彩引用类型错误', () => valid(), (v) => { v.shots[0].colorRef = 'rgb'; }],
  ['事件音频字段拼写 audioo', () => valid(), (v) => { v.events[0].audioo = v.events[0].audio; Reflect.deleteProperty(v.events[0], 'audio'); }],
  ['音频模式错误', () => valid(), (v) => { v.audio.mode = 'silence'; }],
  ['交付开关字符串布尔强转', () => valid(), (v) => { v.delivery.web = 'yes'; }],
  ['响度类型错误', () => valid(), (v) => { v.audio.loudness = 'quiet'; }],
];

// 盲调代理边界：只允许 compile -> envelope.errors[].fix -> applyJsonPatchFix -> compile。
function blindRepairAgent(input) {
  let error;
  try { compile(input); } catch (caught) { error = caught; }
  assert.ok(error, '非法输入必须先编译失败');
  const envelope = error.toEnvelope('blind');
  assert.equal(envelope.ok, false);
  assert.equal(envelope.errors.length, 1);
  assert.ok(Array.isArray(envelope.errors[0].fix) && envelope.errors[0].fix.length > 0, '报错必须携带机械修复补丁');
  const repaired = applyJsonPatchFix(input, envelope.errors[0].fix);
  return compile(repaired);
}

test('>=20/20 独立未硬编码非法 FilmIR 均 1 轮盲调自修（100%）', () => {
  assert.ok(cases.length >= 20, `用例数=${cases.length}`);
  let passed = 0;
  for (const [name, base, mutate] of cases) {
    const input = base();
    mutate(input);
    const result = blindRepairAgent(input);
    assert.equal(result.ok, true, name);
    assert.match(result.lockHash, /^sha256:[0-9a-f]{64}$/, name);
    passed++;
  }
  assert.equal(passed, cases.length, `盲调自修率 ${passed}/${cases.length}`);
});

test('P3-3 repairError 精确路径校验：非 /shots/<n>/(in|out) 不误用镜头区间逻辑', () => {
  const err = new CoreError({ code: 'INVALID_VALUE', path: '/events/0/out', received: 'x', expected: '对象' });
  const repaired = repairError(err, valid());
  assert.deepEqual(repaired.fix, []);
});
