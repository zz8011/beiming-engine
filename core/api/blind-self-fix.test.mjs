// AI 生成内容标识：无。
// 20 组盲调：修复器只消费 5 要素信封中的 RFC 6902 fix，不知道 FilmIR 字段。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, applyJsonPatchFix } from './verbs.mjs';

const valid = () => ({ irVersion: '1.0', seed: 7, output: { size: [32, 32], fps: '24/1', frames: 8 },
  shots: [{ id: 'intro', in: 0, out: 8, backend: 'page', module: 'memory.mjs', colorRef: 'srgb' }],
  events: [{ id: 'beat', at: 2, audio: { sfx: 'tick' } }], audio: { mode: 'none', loudness: -14 }, delivery: { web: false } });
const cases = [
  ['顶层输出帧率拼写', value => { value.output.framerate = 24; Reflect.deleteProperty(value.output, 'fps'); }],
  ['输出分辨率拼写', value => { value.output.resoluton = value.output.size; Reflect.deleteProperty(value.output, 'size'); }],
  ['输出总帧数拼写', value => { value.output.frameCount = 8; Reflect.deleteProperty(value.output, 'frames'); }],
  ['镜头后端拼写', value => { value.shots[0].renderBackend = 'page'; Reflect.deleteProperty(value.shots[0], 'backend'); }],
  ['缺 IR 版本', value => Reflect.deleteProperty(value, 'irVersion')],
  ['种子为负', value => { value.seed = -1; }],
  ['奇数宽度', value => { value.output.size[0] = 31; }],
  ['帧率非有理数', value => { value.output.fps = '24'; }],
  ['缺总帧数', value => Reflect.deleteProperty(value.output, 'frames')],
  ['缺镜头 ID', value => Reflect.deleteProperty(value.shots[0], 'id')],
  ['镜头起点不连续', value => { value.shots[0].in = 1; }],
  ['缺镜头终点', value => Reflect.deleteProperty(value.shots[0], 'out')],
  ['未知后端近似拼写', value => { value.shots[0].backend = 'pager'; }],
  ['缺镜头模块', value => Reflect.deleteProperty(value.shots[0], 'module')],
  ['色彩引用类型错误', value => { value.shots[0].colorRef = 'rgb'; }],
  ['事件音频字段拼写', value => { value.events[0].audioo = value.events[0].audio; Reflect.deleteProperty(value.events[0], 'audio'); }],
  ['缺事件 ID', value => Reflect.deleteProperty(value.events[0], 'id')],
  ['音频模式错误', value => { value.audio.mode = 'silence'; }],
  ['交付开关类型错误', value => { value.delivery.web = 'yes'; }],
  ['响度类型错误', value => { value.audio.loudness = 'quiet'; }],
];

// 盲调代理边界：只允许 compile → envelope.errors[].fix → applyJsonPatchFix → compile。
function blindRepairAgent(input) {
  let error;
  try { compile(input); } catch (caught) { error = caught; }
  assert.ok(error, '非法输入必须先编译失败');
  const envelope = error.toEnvelope('blind');
  assert.equal(envelope.ok, false); assert.equal(envelope.errors.length, 1);
  assert.ok(Array.isArray(envelope.errors[0].fix) && envelope.errors[0].fix.length > 0, '报错必须携带机械修复补丁');
  const repaired = applyJsonPatchFix(input, envelope.errors[0].fix);
  return compile(repaired);
}

test('20/20 完全不同非法 FilmIR 均 1 轮盲调自修（100%）', () => {
  assert.equal(cases.length, 20);
  let passed = 0; const details = [];
  for (const [name, mutate] of cases) {
    const input = valid(); mutate(input);
    const result = blindRepairAgent(input);
    assert.equal(result.ok, true, name); assert.match(result.lockHash, /^sha256:/); passed++;
    details.push(`${name}:1/1`);
  }
  assert.equal(passed, 20, `盲调自修率 ${passed}/${cases.length}`);
  assert.equal(details.length, 20);
});
