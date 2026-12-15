// 首页的中文版（README.md，权威）与英文版（README.en.md）不能各说各的：
//   1. 代码块里的命令逐行相同（注释可以各用各的语言）；
//   2. 链接与图片指向同一组目标；
//   3. 正文里出现的数字相同（97 部、96 条这类数量最容易只改一边）。
// 改了其中一版，另一版照着改；本测试报出的就是两边不一致的那几项。
//   node --test tests/governance/readme-bilingual.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = name => fs.readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const zh = read('README.md');
const en = read('README.en.md');

const FENCE = /^```(\w*)\n([\s\S]*?)^```$/gm;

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
  'README.md',
  'README.en.md',
  'https://github.com/zz8011/beiming-engine/blob/main/README.md',
  'https://github.com/zz8011/beiming-engine/blob/main/README.en.md',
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

test('两版首页互相给出语言切换链接', () => {
  assert.match(zh, /\[English\]\((?:https:\/\/github\.com\/zz8011\/beiming-engine\/blob\/main\/)?README\.en\.md\)/, 'README.md 顶部要有指向 README.en.md 的链接');
  assert.match(en, /\[简体中文\]\((?:https:\/\/github\.com\/zz8011\/beiming-engine\/blob\/main\/)?README\.md\)/, 'README.en.md 顶部要有指向 README.md 的链接');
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
