// tools/styles-33 外置风格卡目录回归（EXP-PR16-P2-1）。
// PR #16 把仓内 beiming/cards/*/craft-style-* 剥离后，discoverStyleCards() 仍硬编码遍历该目录，
// 导致 --batch all 与 --style <slug> 100% 失败。这里锁定：
//   (a) 未给 --cards-dir / BEIMING_STYLE_CARDS_DIR 时报错必须可操作（点名 --cards-dir），而不是模糊的
//       「No executable style cards matched the selection」；
//   (b) 指向外置目录时能按 <kind>/craft-style-<slug>/card.json 与 <slug>/card.json 两种布局发现风格卡，
//       且 --style <slug> 精准命中、--batch all 只挑 livesIn 含 comp 的卡。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CARDS_DIR_ENV,
  DEFAULT_CARDS_ROOT,
  discoverStyleCards,
  parseCliFlags,
  resolveCardsRoot,
  resolveStyleSelection,
} from './render-style-film.mjs';

const cardJson = (id, livesIn = ['data', 'comp']) => JSON.stringify({
  format: 'card/0.1',
  id,
  version: '1.0.0',
  title: id,
  livesIn,
  impl: [
    { livesIn: 'data', entry: `cards/${id}/evaluate.mjs`, shape: 'evaluate' },
    { livesIn: 'comp', entry: `cards/${id}/comp.mjs`, shape: 'create' },
  ],
  params: {},
}, null, 2);

function makeExternalCardsRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-style-cards-'));
  // 两层布局：<kind>/craft-style-<slug>/card.json
  const twoLevel = path.join(root, 'shading', 'craft-style-colored-pencil-cutaway');
  fs.mkdirSync(twoLevel, { recursive: true });
  fs.writeFileSync(path.join(twoLevel, 'card.json'), cardJson('shading.craft-style-colored-pencil-cutaway'));
  // 单层布局：<slug>/card.json（不带 craft-style- 前缀）
  const oneLevel = path.join(root, 'dotgrid-sketchnote');
  fs.mkdirSync(oneLevel, { recursive: true });
  fs.writeFileSync(path.join(oneLevel, 'card.json'), cardJson('dotgrid-sketchnote'));
  // 单层布局 + craft-style- 前缀
  const oneLevelPrefixed = path.join(root, 'craft-style-tri-ink-marker');
  fs.mkdirSync(oneLevelPrefixed, { recursive: true });
  fs.writeFileSync(path.join(oneLevelPrefixed, 'card.json'), cardJson('tri-ink-marker'));
  // 不可执行的卡（livesIn 不含 comp）：--batch all 不应选中
  const dataOnly = path.join(root, 'curve-stick-figure');
  fs.mkdirSync(dataOnly, { recursive: true });
  fs.writeFileSync(path.join(dataOnly, 'card.json'), cardJson('curve-stick-figure', ['data']));
  // 噪声：没有 card.json 的目录不应被发现
  fs.mkdirSync(path.join(root, 'shading', 'craft-style-no-card-json'), { recursive: true });
  return root;
}

const captureThrow = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new assert.AssertionError({ message: '预期抛出错误，但没有抛' });
};

test('EXP-PR16-P2-1：无 --cards-dir 时报可操作的错并点名 --cards-dir', () => {
  // env 传空对象，隔离本机环境变量，保证走仓内默认目录。
  const err = captureThrow(() => resolveStyleSelection({ style: 'colored-pencil-cutaway', env: {} }));
  assert.match(err.message, /--cards-dir/);
  assert.match(err.message, new RegExp(CARDS_DIR_ENV));
  assert.match(err.message, /没有发现任何风格卡/);
  // 不再是模糊的失败提示
  assert.doesNotMatch(err.message, /^No executable style cards matched the selection$/);
});

test('EXP-PR16-P2-1：--cards-dir / 环境变量的解析优先级', () => {
  assert.equal(resolveCardsRoot({ cardsDir: undefined, env: {} }), DEFAULT_CARDS_ROOT);
  const fromEnv = resolveCardsRoot({ env: { [CARDS_DIR_ENV]: '/tmp/env-cards' } });
  assert.equal(fromEnv, path.resolve('/tmp/env-cards'));
  const fromFlag = resolveCardsRoot({ cardsDir: '/tmp/flag-cards', env: { [CARDS_DIR_ENV]: '/tmp/env-cards' } });
  assert.equal(fromFlag, path.resolve('/tmp/flag-cards'));
  assert.equal(parseCliFlags(['--style', 'x', '--cards-dir', '/tmp/c'])['cards-dir'], '/tmp/c');
  assert.equal(parseCliFlags(['--cards-dir=/tmp/c2'])['cards-dir'], '/tmp/c2');
});

test('EXP-PR16-P2-1：外置目录按两种布局发现风格卡', () => {
  const root = makeExternalCardsRoot();
  const cards = discoverStyleCards(root);
  assert.deepEqual([...cards.keys()].sort(), [
    'colored-pencil-cutaway', 'curve-stick-figure', 'dotgrid-sketchnote', 'tri-ink-marker',
  ]);
  assert.equal(cards.get('colored-pencil-cutaway').kind, 'shading');
  assert.equal(cards.get('colored-pencil-cutaway').dirRel, 'shading/craft-style-colored-pencil-cutaway');
  assert.equal(cards.get('dotgrid-sketchnote').card.id, 'dotgrid-sketchnote');
  // 目录不存在不抛底层 ENOENT，返回空表由调用方给可操作提示
  assert.equal(discoverStyleCards(path.join(root, 'does-not-exist')).size, 0);
});

test('EXP-PR16-P2-1：--style 精准命中外置风格卡，--batch all 只挑 livesIn 含 comp 的卡', () => {
  const root = makeExternalCardsRoot();
  const one = resolveStyleSelection({ style: 'bm/colored-pencil-cutaway', cardsDir: root, env: {} });
  assert.deepEqual(one.slugs, ['colored-pencil-cutaway']);
  assert.equal(one.cardsRoot, path.resolve(root));
  assert.ok(one.cards.has('colored-pencil-cutaway'));

  const viaEnv = resolveStyleSelection({ style: 'tri-ink-marker', env: { [CARDS_DIR_ENV]: root } });
  assert.deepEqual(viaEnv.slugs, ['tri-ink-marker']);

  const all = resolveStyleSelection({ batch: 'all', cardsDir: root, env: {} });
  assert.deepEqual([...all.slugs].sort(), ['colored-pencil-cutaway', 'dotgrid-sketchnote', 'tri-ink-marker']);

  const batch = resolveStyleSelection({ batch: 'dotgrid-sketchnote, tri-ink-marker', cardsDir: root, env: {} });
  assert.deepEqual(batch.slugs, ['dotgrid-sketchnote', 'tri-ink-marker']);
});

test('EXP-PR16-P2-1：外置目录不存在 / slug 不存在时报可操作的错', () => {
  const missing = path.join(os.tmpdir(), 'bm-style-cards-missing-dir');
  const notExist = captureThrow(() => resolveStyleSelection({ style: 'x', cardsDir: missing, env: {} }));
  assert.match(notExist.message, /风格卡目录不存在/);
  assert.match(notExist.message, /--cards-dir/);

  const root = makeExternalCardsRoot();
  const unknown = captureThrow(() => resolveStyleSelection({ style: 'no-such-slug', cardsDir: root, env: {} }));
  assert.match(unknown.message, /Style card directory not found for slug: no-such-slug/);
  assert.match(unknown.message, /--cards-dir/);
});
