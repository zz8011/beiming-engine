// tools/styles-33 外置风格卡目录回归（EXP-PR16-P2-1 / P1-1 / P2-1 / P3-1）。
// PR #16 把仓内 beiming/cards/*/craft-style-* 剥离后，discoverStyleCards() 仍硬编码遍历该目录，
// 导致 --batch all 与 --style <slug> 100% 失败。这里锁定：
//   (a) 未给 --cards-dir / BEIMING_STYLE_CARDS_DIR 时报错必须可操作（点名 --cards-dir），而不是模糊的
//       「No executable style cards matched the selection」；
//   (b) 指向外置目录时能按 <kind>/craft-style-<slug>/card.json 与 <slug>/card.json 两种布局发现风格卡，
//       且 --style <slug> 精准命中、--batch all 只挑 livesIn 含 comp 的卡；
//   (c) P1-1：外置 cardsRoot 真正挂在静态 HTTP 路由上——两层布局、单层布局与 _style-lib 相对导入
//       全部 HTTP 200，路径穿越与符号链接逃逸一律 403/404，绝不泄漏外部内容；
//   (d) P2-1：discoverStyleCards Fail-Closed——只有 ENOENT 才返回空表，ENOTDIR / 损坏的 card.json
//       一律带路径与原错误显式抛出；扫描顺序按字典序 100% 确定性。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CARDS_DIR_ENV,
  DEFAULT_CARDS_ROOT,
  discoverStyleCards,
  parseCliFlags,
  resolveCardsRoot,
  resolveImplUrl,
  resolveStyleSelection,
  startStaticAndWsServer,
} from './render-style-film.mjs';

const cardJson = (id, livesIn = ['data', 'comp'], entryPrefix = `cards/${id}`) => JSON.stringify({
  format: 'card/0.1',
  id,
  version: '1.0.0',
  title: id,
  livesIn,
  impl: [
    { livesIn: 'data', entry: `${entryPrefix}/evaluate.mjs`, shape: 'evaluate' },
    { livesIn: 'comp', entry: `${entryPrefix}/comp.mjs`, shape: 'create' },
  ],
  params: {},
}, null, 2);

const MODULE_SRC = (tag) => `// ${tag}\nexport const tag = ${JSON.stringify(tag)};\n`;

function makeExternalCardsRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-style-cards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const writeCard = (dir, id, livesIn, entryPrefix) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'card.json'), cardJson(id, livesIn, entryPrefix));
    fs.writeFileSync(path.join(dir, 'evaluate.mjs'), MODULE_SRC(`${id}/evaluate`));
    fs.writeFileSync(path.join(dir, 'comp.mjs'), MODULE_SRC(`${id}/comp`));
  };

  // 两层布局：<kind>/craft-style-<slug>/card.json，impl.entry 用历史两层写法
  writeCard(
    path.join(root, 'shading', 'craft-style-colored-pencil-cutaway'),
    'shading.craft-style-colored-pencil-cutaway',
    ['data', 'comp'],
    'cards/shading/craft-style-colored-pencil-cutaway',
  );
  // 单层布局：<slug>/card.json（不带 craft-style- 前缀），entry 干净相对 cardsRoot
  writeCard(path.join(root, 'dotgrid-sketchnote'), 'dotgrid-sketchnote', ['data', 'comp'], 'cards/dotgrid-sketchnote');
  // 单层布局 + craft-style- 前缀：entry 指向 slug 名，磁盘目录却是带前缀的，只能靠 basename 兜底
  writeCard(path.join(root, 'craft-style-tri-ink-marker'), 'tri-ink-marker', ['data', 'comp'], 'cards/tri-ink-marker');
  // 不可执行的卡（livesIn 不含 comp）：--batch all 不应选中
  writeCard(path.join(root, 'curve-stick-figure'), 'curve-stick-figure', ['data'], 'cards/curve-stick-figure');
  // 噪声：没有 card.json 的目录不应被发现
  fs.mkdirSync(path.join(root, 'shading', 'craft-style-no-card-json'), { recursive: true });
  // 外置共享原语库（卡片用 ../../_style-lib 或 ../_style-lib 相对导入）
  fs.mkdirSync(path.join(root, '_style-lib'), { recursive: true });
  fs.writeFileSync(path.join(root, '_style-lib', 'card-kit.mjs'), MODULE_SRC('external-style-lib'));
  return root;
}

/** 越界哨兵：外置目录之外的真实文件 + 一个指向它的符号链接。 */
function makeEscapeFixture(t, cardsRoot) {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-style-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'TOP-SECRET-OUTSIDE-CARDS-ROOT');
  fs.symlinkSync(secret, path.join(cardsRoot, '_style-lib', 'escape.mjs'));
  return { outside, secret };
}

const captureThrow = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new assert.AssertionError({ message: '预期抛出错误，但没有抛' });
};

/** 用原始 path 发请求（fetch / URL 会先把 ../ 归一化掉，测不出路径穿越）。 */
function httpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: rawPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withServer(t, cardsRoot, run) {
  const { server, port } = await startStaticAndWsServer(new Map(), { cardsRoot });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return run(port);
}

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

test('EXP-PR16-P2-1：外置目录按两种布局发现风格卡', (t) => {
  const root = makeExternalCardsRoot(t);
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

test('P1-1：单层布局的 kind 不得是外置目录名，dirRel 必须是干净相对 cardsRoot 的 <slug>', (t) => {
  const root = makeExternalCardsRoot(t);
  const cards = discoverStyleCards(root);
  const rootName = path.basename(root);
  for (const slug of ['dotgrid-sketchnote', 'tri-ink-marker']) {
    const info = cards.get(slug);
    assert.equal(info.kind, '', `${slug} 的 kind 必须是空串，不能把外置目录名 ${rootName} 当成 kind`);
    assert.notEqual(info.kind, rootName);
    // dirRel 相对 cardsRoot 必须是干净的目录名：要么等于 slug，要么等于带 craft-style- 前缀的目录名，
    // 绝不能是 <外置目录名>/<slug> 这种两层路径。
    assert.equal(info.dirRel, path.basename(info.dir));
    assert.equal(path.relative(root, info.dir), info.dirRel);
    assert.ok(!info.dirRel.includes('/'), `${slug} 的 dirRel 不应含路径分隔符：${info.dirRel}`);
  }
  // 无前缀的单层布局：dirRel === slug
  assert.equal(cards.get('dotgrid-sketchnote').dirRel, 'dotgrid-sketchnote');
});

test('EXP-PR16-P2-1：--style 精准命中外置风格卡，--batch all 只挑 livesIn 含 comp 的卡', (t) => {
  const root = makeExternalCardsRoot(t);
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

test('EXP-PR16-P2-1：外置目录不存在 / slug 不存在时报可操作的错', (t) => {
  // 随机唯一路径：不存在目录不再写死同名，避免上一次残留干扰。
  const missing = path.join(os.tmpdir(), `bm-style-cards-missing-${randomUUID()}`);
  const notExist = captureThrow(() => resolveStyleSelection({ style: 'x', cardsDir: missing, env: {} }));
  assert.match(notExist.message, /风格卡目录不存在/);
  assert.match(notExist.message, /--cards-dir/);

  const root = makeExternalCardsRoot(t);
  const unknown = captureThrow(() => resolveStyleSelection({ style: 'no-such-slug', cardsDir: root, env: {} }));
  assert.match(unknown.message, /Style card directory not found for slug: no-such-slug/);
  assert.match(unknown.message, /--cards-dir/);
});

// ───────────────────────── P2-1：Fail-Closed 与确定性 ─────────────────────────

test('P2-1：cardsRoot 是普通文件（ENOTDIR）必须显式抛错，不得伪装成「没有发现任何风格卡」', (t) => {
  const root = makeExternalCardsRoot(t);
  const plainFile = path.join(root, 'not-a-directory.txt');
  fs.writeFileSync(plainFile, 'x');

  const fromDiscover = captureThrow(() => discoverStyleCards(plainFile));
  assert.match(fromDiscover.message, /读取风格卡目录失败/);
  assert.ok(fromDiscover.message.includes(plainFile), '错误必须带出坏路径');
  assert.match(fromDiscover.message, /ENOTDIR/);
  assert.equal(fromDiscover.cause?.code, 'ENOTDIR');

  const fromSelection = captureThrow(() => resolveStyleSelection({ style: 'x', cardsDir: plainFile, env: {} }));
  assert.match(fromSelection.message, /ENOTDIR/);
  assert.ok(fromSelection.message.includes(plainFile));
  assert.doesNotMatch(fromSelection.message, /没有发现任何风格卡/);
});

test('P2-1：损坏的 card.json 必须带路径显式抛错，不得静默吞掉', (t) => {
  const root = makeExternalCardsRoot(t);
  const brokenDir = path.join(root, 'broken-json-card');
  fs.mkdirSync(brokenDir, { recursive: true });
  const brokenPath = path.join(brokenDir, 'card.json');
  fs.writeFileSync(brokenPath, '{broken json');

  const fromDiscover = captureThrow(() => discoverStyleCards(root));
  assert.match(fromDiscover.message, /解析风格卡 card\.json 失败/);
  assert.ok(fromDiscover.message.includes(brokenPath), '错误必须带出坏 card.json 路径');
  assert.ok(fromDiscover.cause instanceof SyntaxError);

  const fromSelection = captureThrow(() => resolveStyleSelection({ style: 'x', cardsDir: root, env: {} }));
  assert.ok(fromSelection.message.includes(brokenPath));
  // 不得被当成「没有发现任何风格卡」或「slug 未找到」
  assert.doesNotMatch(fromSelection.message, /没有发现任何风格卡/);
  assert.doesNotMatch(fromSelection.message, /Style card directory not found for slug/);
});

test('P2-1：readdirSync 条目按字典序排序，扫描与解析顺序确定性', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-style-cards-sort-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 故意按非字典序创建
  for (const [kind, slug] of [['zeta', 'craft-style-z-one'], ['alpha', 'craft-style-a-one'], ['mid', 'craft-style-m-one']]) {
    const dir = path.join(root, kind, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'card.json'), cardJson(`${kind}.${slug}`));
  }
  for (const name of ['y-single', 'b-single', 'm-single']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'card.json'), cardJson(name));
  }
  const first = [...discoverStyleCards(root).keys()];
  const second = [...discoverStyleCards(root).keys()];
  assert.deepEqual(first, second, '两次扫描顺序必须一致');
  // 根目录条目与 kind 子目录条目都按字典序：alpha, b-single, m-single, mid, y-single, zeta
  assert.deepEqual(first, ['a-one', 'b-single', 'm-single', 'm-one', 'y-single', 'z-one']);
  const expected = [];
  for (const name of fs.readdirSync(root).sort()) {
    const dir = path.join(root, name);
    if (fs.existsSync(path.join(dir, 'card.json'))) {
      expected.push(name.startsWith('craft-style-') ? name.slice('craft-style-'.length) : name);
    } else {
      for (const sub of fs.readdirSync(dir).sort()) {
        expected.push(sub.startsWith('craft-style-') ? sub.slice('craft-style-'.length) : sub);
      }
    }
  }
  assert.deepEqual(first, expected);
});

// ───────────────────────── P1-1：静态 HTTP 路由 ─────────────────────────

test('P1-1：外置 cardsRoot 的两层 / 单层 / _style-lib 全部 HTTP 200', async (t) => {
  const root = makeExternalCardsRoot(t);
  const cards = discoverStyleCards(root);

  await withServer(t, root, async (port) => {
    for (const slug of ['colored-pencil-cutaway', 'dotgrid-sketchnote', 'tri-ink-marker']) {
      const info = cards.get(slug);
      for (const impl of info.card.impl) {
        const url = resolveImplUrl(info, impl, root);
        const res = await httpGet(port, url);
        assert.equal(res.status, 200, `${slug} ${impl.livesIn} -> ${url} 应 200，实际 ${res.status}`);
        assert.ok(res.body.includes(impl.livesIn === 'data' ? 'evaluate' : 'comp'), `${url} 响应体不对`);
      }
      // /beiming/cards/... 同样优先命中外置 cardsRoot
      const legacy = `/beiming/cards/${info.dirRel}/evaluate.mjs`;
      const viaLegacy = await httpGet(port, legacy);
      assert.equal(viaLegacy.status, 200, `${legacy} 应 200，实际 ${viaLegacy.status}`);
    }
    const lib = await httpGet(port, '/cards/_style-lib/card-kit.mjs');
    assert.equal(lib.status, 200, '外置 _style-lib/card-kit.mjs 应 200');
    assert.ok(lib.body.includes('external-style-lib'));
  });
});

test('P1-1：路径穿越与符号链接逃逸一律 403/404，绝不泄漏外部内容', async (t) => {
  const root = makeExternalCardsRoot(t);
  makeEscapeFixture(t, root);

  await withServer(t, root, async (port) => {
    const traversals = [
      '/beiming/cards/../../etc/passwd',
      '/beiming/cards/../../../etc/passwd',
      '/beiming/cards/%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/cards/../outside.txt',
      '/cards/../../etc/passwd',
      '/cards/%2e%2e%2foutside.txt',
      '/beiming/../../etc/passwd',
      '/fonts/../../etc/passwd',
    ];
    for (const raw of traversals) {
      const res = await httpGet(port, raw);
      assert.ok(res.status === 403 || res.status === 404, `${raw} 必须 403/404，实际 ${res.status}`);
      assert.doesNotMatch(res.body, /root:x:/, `${raw} 泄漏了 /etc/passwd`);
    }

    // 指向外置目录之外的符号链接：词法上在 cardsRoot 内，realpath 后越界 -> 403
    for (const raw of ['/cards/_style-lib/escape.mjs', '/beiming/cards/_style-lib/escape.mjs']) {
      const res = await httpGet(port, raw);
      assert.equal(res.status, 403, `${raw} 应 403，实际 ${res.status}`);
      assert.doesNotMatch(res.body, /TOP-SECRET-OUTSIDE-CARDS-ROOT/, `${raw} 泄漏了外置目录之外的内容`);
    }
  });
});

test('P1-1：/beiming/cards/... 在外置 cardsRoot 找不到时回落仓内 beiming/cards', async (t) => {
  const root = makeExternalCardsRoot(t);
  await withServer(t, root, async (port) => {
    // 外置目录没有这个文件，仓内 beiming/cards/cards.test.mjs 存在 -> 回落命中
    const res = await httpGet(port, '/beiming/cards/cards.test.mjs');
    assert.equal(res.status, 200, `应回落到仓内，实际 ${res.status}`);
    assert.match(res.body, /card/i);
    // 两边都没有 -> 404
    const miss = await httpGet(port, '/beiming/cards/no-such-file-xyz.mjs');
    assert.equal(miss.status, 404);
  });
});
