// 需求文件和镜头说明写清楚了没有（engine/production/brief.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
    assert.match(writtenProblems(t.dir, minimalFilm())[0].why, /没有这个文件/);
    writeFileSync(join(t.dir, 'ref.png'), 'x');
    writeFileSync(join(t.dir, 'brief.md'), filled().replace('## 画风\n\n这一节写了具体内容。', '## 画风\n\n新画风。参考 ref.png，还有 `missing.jpg`。'));
    assert.deepEqual(writtenProblems(t.dir, minimalFilm()).map(x => x.where), ['镜头 S1 的说明', '镜头 S2 的说明']);
    assert.deepEqual(styleOf(t.dir, minimalFilm()).images, [join(t.dir, 'ref.png')]);
  } finally { t.cleanup(); }
});

test('参考图照平常的写法都认得出：冒号、逗号后面的，引号、书名号、加粗里的，紧跟在中文后面的；文件名自己带空格、书名号的照样认', () => {
  const t = tempFilm(minimalFilm({ flow: 1 })), names = ['a.png', 'b.jpg', 'c.webp', '图/d.jpeg', '《北冥》主视觉.jpg', '参考《北冥》.png', 'e.png', 'f.png', 'g.png', 'B 图.png', '夜 景 2.PNG', 'h.png'];
  const text = '新画风。参考图：a.png；颜色照「b.jpg」，线条照《c.webp》，构图照【图/d.jpeg】。封面照 《北冥》主视觉.jpg 和 参考《北冥》.png 来，字体照：缺的.png。\n参考:e.png,f.png，主色 **g.png**；构图看 B 图.png 和 夜 景 2.PNG，雪的颗粒像h.png那样，别照 my-a.png、https://example.com/x/a.png。';
  try {
    mkdirSync(join(t.dir, '图'));
    for (const n of names) writeFileSync(join(t.dir, n), 'x');
    writeFileSync(join(t.dir, 'brief.md'), filled().replace('## 画风\n\n这一节写了具体内容。', `## 画风\n\n${text}`));
    assert.deepEqual(styleOf(t.dir, minimalFilm()), { text, images: names.map(n => join(t.dir, n)), unusable: ['缺的.png', 'my-a.png', 'https://example.com/x/a.png'] });
    // 「图.png」「B 图.png」都在：写的是哪张就给哪张；同一张写两遍、同一个缺的写两遍，各算一次
    writeFileSync(join(t.dir, '图.png'), 'x');
    writeFileSync(join(t.dir, 'brief.md'), filled().replace('## 画风\n\n这一节写了具体内容。', '## 画风\n\n新画风。构图看 B 图.png，再看一遍 B 图.png，别照 缺.png 和 缺.png。'));
    const { images, unusable } = styleOf(t.dir, minimalFilm());
    assert.deepEqual([images, unusable], [[join(t.dir, 'B 图.png')], ['缺.png']]);
  } finally { t.cleanup(); }
});

test('参考图和需求文件只收作品目录里的普通文件：绝对路径、../、指到外面的软链不用，点名是哪几张', () => {
  const t = tempFilm(minimalFilm({ flow: 1 })), brief = text => filled().replace('## 画风\n\n这一节写了具体内容。', `## 画风\n\n新画风。参考 ${text}`);
  try {
    const out = join(t.root, 'secret.png');
    for (const f of [out, join(t.dir, 'ref.png')]) writeFileSync(f, 'x');
    mkdirSync(join(t.dir, 'dir.png'));
    const links = [['inner.png', join(t.dir, 'ref.png')], ['leak.png', out]].filter(([name, to]) => { try { symlinkSync(to, join(t.dir, name)); return true; } catch { return false; } }).map(([name]) => name);   // Windows 没开权限时建不了软链
    writeFileSync(join(t.dir, 'brief.md'), brief(['ref.png', '../secret.png', out, 'dir.png', 'missing.jpg', ...links].join('、')));
    const { images, unusable } = styleOf(t.dir, minimalFilm());
    assert.deepEqual(images, ['ref.png', ...links.filter(n => n === 'inner.png')].map(n => join(t.dir, n)));
    assert.deepEqual(unusable, ['../secret.png', out, 'dir.png', 'missing.jpg', ...links.filter(n => n === 'leak.png')]);

    assert.deepEqual(writtenProblems(t.dir, minimalFilm()).filter(x => !x.shot), []);
    writeFileSync(join(t.root, 'brief.md'), readFileSync(join(t.dir, 'brief.md')));
    const why = film => writtenProblems(t.dir, film)[0];
    for (const brief of ['../brief.md', join(t.root, 'brief.md')]) assert.match(why(minimalFilm({ docs: { brief } })).why, /没有这个文件（只认作品目录里的）/, brief);
    assert.equal(styleOf(t.dir, minimalFilm({ docs: { brief: '../brief.md' } })).text, '');
    if (links.length) {
      symlinkSync(join(t.root, 'brief.md'), join(t.dir, 'link.md'));
      assert.match(why(minimalFilm({ docs: { brief: 'link.md' } })).why, /没有这个文件（只认作品目录里的）/);
    }
  } finally { t.cleanup(); }
});
