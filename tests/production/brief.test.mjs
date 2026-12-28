// 需求文件和镜头说明写清楚了没有（engine/production/brief.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRIEF_SECTIONS, PURPOSE_PLACEHOLDER, briefProblems, briefTemplate, purposeProblems, styleOf, writtenProblems } from '../../engine/production/brief.js';
import { minimalFilm, tempFilm } from './helpers.mjs';

const filled = () => BRIEF_SECTIONS.map(s => `## ${s.title}\n\n这一节写了具体内容。\n`).join('\n');

test('空白稿六节都算没写；写好就没有问题；缺一节、写空话各报出是哪一节', () => {
  assert.deepEqual(briefProblems(briefTemplate({ title: '片名', route: 'C' })).map(x => x.section), BRIEF_SECTIONS.map(s => s.title));
  assert.deepEqual(briefProblems(filled()), []);
  assert.deepEqual(briefProblems(filled().replace('## 画风\n\n这一节写了具体内容。\n', '')), [{ section: '画风', why: '缺这一节' }]);
  for (const s of ['高级、大气', '很有质感', '非常好看、更加高级', '高级大气有质感的电影感画面', 'Cinematic, premium']) assert.deepEqual(briefProblems(filled().replace('## 画风\n\n这一节写了具体内容。', `## 画风\n\n${s}`)), [{ section: '画风', why: '全是空话' }], s);
});

test('标题带序号、文件头标记、Windows 换行、节里另有小标题都认', () => {
  const text = `\uFEFF${BRIEF_SECTIONS.map((s, i) => `# ${i + 1}. ${s.title}\r\n\r\n### 细目\r\n\r\n写了具体内容\r\n`).join('\r\n')}`;
  assert.deepEqual(briefProblems(text), []);
});

test('镜头说明：空着、占位话、空话、两镜一样、太短都点名；剩 9 个字不够，10 个字够', () => {
  const why = purposeProblems([
    { id: 'S1' }, { id: 'S2', purpose: PURPOSE_PLACEHOLDER }, { id: 'S3', purpose: '高级质感' }, { id: 'S4', purpose: '高级大气有质感的电影感画面' },
    { id: 'S5', purpose: '一二三四五六七八九' }, { id: 'S6', purpose: '一二三四五六七八九十' }, { id: 'S7', purpose: '高级、一二三四五六七八九十。' },
  ]);
  assert.deepEqual(why.map(x => x.shot), ['S1', 'S2', 'S3', 'S4', 'S5', 'S7']);
  assert.match(why.at(-1).why, /和 S6 写得一样/);
  for (const purpose of ['整体呈现出一种国际一线大厂广告片级别的极致美学体验', '让观众感受到品牌的温度与力量，引发情感共鸣']) assert.match(purposeProblems([{ id: 'S1', purpose }])[0]?.why ?? '', /太短：去掉空话只剩/, purpose);
  assert.deepEqual(purposeProblems([{ id: 'S1', purpose: '太阳照在超市最高处' }, { id: 'S2', purpose: '太阳照在超市最高处的招牌' }]), [{ shot: 'S1', why: '太短：去掉空话只剩 9 个字，至少要 10 个' }], '太、超、最不是跟着空话的，不去掉');
});

test('作品目录里一起查；画风一节写了图片路径的，图在才带上', () => {
  const t = tempFilm(minimalFilm({ flow: 1 }));
  try {
    assert.equal(writtenProblems(t.dir, minimalFilm())[0].why, '没有这个文件');
    writeFileSync(join(t.dir, 'ref.png'), 'x');
    writeFileSync(join(t.dir, 'brief.md'), filled().replace('## 画风\n\n这一节写了具体内容。', '## 画风\n\n新画风。参考 ref.png，还有 `missing.jpg`。'));
    assert.deepEqual(writtenProblems(t.dir, minimalFilm()).map(x => x.where), ['镜头 S1 的说明', '镜头 S2 的说明']);
    assert.deepEqual(styleOf(t.dir, minimalFilm()).images, [join(t.dir, 'ref.png')]);
  } finally { t.cleanup(); }
});
