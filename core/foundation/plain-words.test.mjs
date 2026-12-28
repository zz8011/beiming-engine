import test from 'node:test';
import assert from 'node:assert/strict';
import { plainWords } from './plain-words.mjs';

test('空话剥完什么都不剩，写在哪个位置都一样；具体的内容留得下来', () => {
  for (const s of ['', '  ，。', '高级质感', '高级大气有质感的电影感画面', '非常漂亮、更加高级的氛围', 'Cinematic, premium']) assert.equal(plainWords(s), '', s);
  assert.equal(plainWords('高级的红鞋，鞋跟踩碎玻璃'), '红鞋鞋跟踩碎玻璃');
  assert.notEqual(plainWords('雾从左往右漫过来'), '');
});
