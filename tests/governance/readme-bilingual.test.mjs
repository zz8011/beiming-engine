// 首页的英文默认版（README.md）与简体中文版（README.zh-CN.md）不能各说各的，且须兼容 GitHub 与 npmjs.com：
//   1. README.md 为英文默认并给出指向 README.zh-CN.md 的 GitHub 绝对链接，README.zh-CN.md 给出指向 README.md 的 GitHub 绝对链接，旧 README.en.md 已删除；
//   2. 代码块里的命令逐行相同（注释可以各用各的语言）；
//   3. 链接与图片指向同一组目标，且中英文 README 不含在 npmjs.com 404/破图的相对链接或相对图片路径；
//   4. 正文里出现的数字相同（131 部、96 条这类数量最容易只改一边）；
//   5. README.md、README.zh-CN.md 与 package.json 不含公司实体街道地址（保留 WonderX / 万有戏品牌、官网与联系邮箱）。
// 改了其中一版，另一版照着改；本测试报出的就是两边不一致或门禁违规的那几项。
//   node --test tests/governance/readme-bilingual.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = name => fs.readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const exists = name => fs.existsSync(new URL(`../../${name}`, import.meta.url));

const en = read('README.md');
const zh = read('README.zh-CN.md');
const pkgText = read('package.json');

const FENCE = /^```(\w*)\n([\s\S]*?)^```$/gm;
const EN_SWITCHER = 'English · [简体中文](https://github.com/zz8011/beiming-engine/blob/main/README.zh-CN.md)';
const ZH_SWITCHER = '[English](https://github.com/zz8011/beiming-engine/blob/main/README.md) · 简体中文';

// sh 块去掉 # 注释，js 块去掉 // 注释；其余语言的块（仓库地图）是说明文字，不比。
function commands(md) {
  const out = [];
  for (const [, lang, body] of md.matchAll(FENCE)) {
    const comment = lang === 'sh' ? /\s+#.*$/ : lang === 'js' ? /\s+\/\/.*$/ : null;
    if (!comment) continue;
    for (const line of body.split('\n')) {
      const code = line.replace(comment, '').trimEnd();
      if (code) out.push(code);
    }
  }
  return out;
}

// 两版互相指向对方的那个链接不算。
const SWITCHER_URLS = new Set([
  'https://github.com/zz8011/beiming-engine/blob/main/README.md',
  'https://github.com/zz8011/beiming-engine/blob/main/README.zh-CN.md',
]);
function targets(md) {
  const found = [...md.matchAll(/\]\(([^)\s]+)\)/g), ...md.matchAll(/(?:href|src|srcset)="([^"]+)"/g)].map(m => m[1]);
  return [...new Set(found)].filter(t => !SWITCHER_URLS.has(t)).sort();
}

// 2D、3D 是词不是数量，英文版会多写几处；紧跟汉字的数字是英文版里引用的中文原名（「86 式」），译名里已有一份。都先去掉再比。
const numbers = md => (md.replace(FENCE, '').replace(/\b\dD\b/g, '').match(/\d+(?:\.\d+)?/g) ?? []).sort();
const numbersEn = md => numbers(md.replace(/\d+\s*(?=[\u4e00-\u9fff])/g, ''));

const onlyIn = (a, b) => { const rest = [...b]; return a.filter(x => { const i = rest.indexOf(x); if (i < 0) return true; rest.splice(i, 1); return false; }); };
const diff = (a, b) => ({ 只在中文版: onlyIn(a, b), 只在英文版: onlyIn(b, a) });

const STREET_ADDRESS_RE = /车嘉路|179号|上影昊浦|车墩|松江|179\s+Chejia|Chejia\s+Road|Haopu|Chedun|Songjiang|Building\s+D,\s+Shanghai\s+Film/i;

function assertEnglishDefaultReadme(md) {
  assert.ok(md.includes(EN_SWITCHER), `README.md 顶部必须包含绝对中文切换栏：${EN_SWITCHER}`);
  assert.match(md, /^## What It Is$/m, 'README.md 必须为英文默认正文（含 ## What It Is）');
  assert.doesNotMatch(md, /^## 这是什么$/m, 'README.md 不得回退为中文默认正文');
}

function assertChineseMirrorReadme(md) {
  assert.ok(md.includes(ZH_SWITCHER), `README.zh-CN.md 顶部必须包含绝对英文切换栏：${ZH_SWITCHER}`);
  assert.match(md, /^## 这是什么$/m, 'README.zh-CN.md 必须为简体中文正文（含 ## 这是什么）');
}

function assertAbsoluteNpmUrls(md, label) {
  const withoutFences = md.replace(FENCE, '');
  const urls = [
    ...[...withoutFences.matchAll(/\]\(([^)\s]+)\)/g)].map(m => m[1]),
    ...[...withoutFences.matchAll(/(?:href|src|srcset)="([^"]+)"/g)].map(m => m[1]),
  ];
  const relative = urls.filter(u => !/^(?:https?:\/\/|mailto:|#)/i.test(u));
  assert.deepEqual(relative, [], `${label} 包含在 npmjs.com 会 404/破图的相对链接或图片路径：${relative.join(', ')}`);
}

function assertNoStreetAddress(text, label) {
  assert.doesNotMatch(text, STREET_ADDRESS_RE, `${label} 不得包含公司实体街道地址`);
}

test('首页为英文默认并保留 GitHub 绝对双语切换链接，旧 README.en.md 已删除', () => {
  assert.equal(exists('README.en.md'), false, '旧 README.en.md 必须删除');
  assertEnglishDefaultReadme(en);
  assertChineseMirrorReadme(zh);
});

test('中英文首页的所有图片与链接均为绝对地址（兼容 GitHub 与 npmjs.com）', () => {
  assertAbsoluteNpmUrls(en, 'README.md');
  assertAbsoluteNpmUrls(zh, 'README.zh-CN.md');
});

test('README.md、README.zh-CN.md 与 package.json 不含公司街道地址，且保留 WonderX 品牌与联系方式', () => {
  assertNoStreetAddress(en, 'README.md');
  assertNoStreetAddress(zh, 'README.zh-CN.md');
  assertNoStreetAddress(pkgText, 'package.json');
  for (const [label, md] of [['README.md', en], ['README.zh-CN.md', zh]]) {
    assert.match(md, /WonderX/, `${label} 底部应保留 WonderX 品牌名`);
    assert.match(md, /https:\/\/wonderx\.video/, `${label} 底部应保留官网链接`);
    assert.match(md, /mailto:hi@wonderx\.video/, `${label} 底部应保留联系邮箱`);
  }
});

test('负测：回退中文默认、缺绝对链接、出现相对图片/链接或残留街道地址时门禁必红', () => {
  assert.throws(() => assertEnglishDefaultReadme(zh), /英文默认|绝对中文切换栏/);
  assert.throws(() => assertEnglishDefaultReadme('English · [简体中文](README.zh-CN.md)\n## What It Is\n'), /绝对中文切换栏/);
  assert.throws(() => assertAbsoluteNpmUrls('<img src="docs/brand/kun-emblem-dark.svg" />', 'bad-img'), /相对链接或图片路径/);
  assert.throws(() => assertAbsoluteNpmUrls('[MIT](LICENSE)', 'bad-link'), /相对链接或图片路径/);
  assert.throws(() => assertNoStreetAddress('上海市松江区车墩镇车嘉路179号上影昊浦智慧产业社区D栋', 'bad-zh-addr'), /公司实体街道地址/);
  assert.throws(() => assertNoStreetAddress('Building D, Shanghai Film Haopu Smart Industry Community, 179 Chejia Road', 'bad-en-addr'), /公司实体街道地址/);
});

test('两版首页代码块里的命令逐行相同', () => {
  assert.deepEqual(diff(commands(zh), commands(en)), { 只在中文版: [], 只在英文版: [] });
});

test('两版首页的链接与图片指向同一组目标', () => {
  assert.deepEqual(diff(targets(zh), targets(en)), { 只在中文版: [], 只在英文版: [] });
});

test('两版首页正文里的数字相同', () => {
  assert.deepEqual(diff(numbers(zh), numbersEn(en)), { 只在中文版: [], 只在英文版: [] });
});
