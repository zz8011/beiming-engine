// 离屏出片 · 参数解析与路径校验（engine/offscreen/args.mjs）边界单测，不依赖 GPU 与 FFmpeg。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as argsMod from '../../engine/offscreen/args.mjs';
import * as batchMod from '../../engine/offscreen/batch.mjs';
import * as cliMod from '../../engine/offscreen/cli.mjs';

const { parseFrameList, parseSize, resolveWork } = argsMod;
const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const INK = fs.realpathSync(path.join(ROOT, 'tests/offscreen/fixtures/demo-ink.mjs'));

const throwsUsage = (fn, code, msg) => {
  assert.throws(fn, e => e && e.exitCode === 2 && e.code === code, msg);
};

test('模块边界：cli.mjs 原样重导出三函数，batch.mjs 不再依赖 cli.mjs，args.mjs 不反向依赖', () => {
  assert.strictEqual(cliMod.parseFrameList, parseFrameList);
  assert.strictEqual(cliMod.parseSize, parseSize);
  assert.strictEqual(cliMod.resolveWork, resolveWork);

  const batchSrc = fs.readFileSync(path.join(ROOT, 'engine/offscreen/batch.mjs'), 'utf8');
  const argsSrc = fs.readFileSync(path.join(ROOT, 'engine/offscreen/args.mjs'), 'utf8');
  assert.doesNotMatch(batchSrc, /from\s+['"]\.\/cli\.mjs['"]/, 'batch.mjs 不得再从 cli.mjs 导入');
  assert.match(batchSrc, /from\s+['"]\.\/args\.mjs['"]/, 'batch.mjs 应从 args.mjs 导入');
  assert.doesNotMatch(argsSrc, /from\s+['"]\.\/(?:cli|batch)\.mjs['"]/, 'args.mjs 不得反向导入 cli.mjs 或 batch.mjs');
});

test('parseFrameList：空串、空白、null、undefined 报 usage.missing-frames', () => {
  for (const empty of ['', '   ', '\t\n', null, undefined]) {
    throwsUsage(() => parseFrameList(empty), 'usage.missing-frames', `期望 ${JSON.stringify(empty)} 报 missing-frames`);
  }
});

test('parseFrameList：非法帧段、负数、步长非法、空项均报 usage.bad-value', () => {
  for (const bad of [
    '5-3', 'a-b', 'a:b', '0-10',
    '-1', '-1:5', '0:-5', '0:5:-1',
    '5:3', '5:5', '0:0',
    '0:5:0', '0:5:00',
    '0:5:', ':5', '0:', '1:2:3:4',
    ',', '0,,4', ',0', '0,', '0, ',
    '1.5', '0:2.5', 'abc', Symbol('frames'),
  ]) {
    throwsUsage(() => parseFrameList(bad), 'usage.bad-value', `期望「${String(bad)}」报 bad-value`);
  }
});

test('parseFrameList：超出安全整数范围的帧号或区间报 usage.bad-value（防止静默舍入或死循环）', () => {
  for (const unsafe of [
    '9007199254740993',
    `1${'0'.repeat(400)}`,
    '9007199254740992:9007199254740994',
    '9007199254740992:9007199254740994:2',
    '0:10:9007199254740993',
  ]) {
    throwsUsage(() => parseFrameList(unsafe), 'usage.bad-value', `期望「${unsafe}」报 bad-value`);
  }
});

test('parseFrameList：重复帧与重叠区间按首次出现顺序去重，合法写法正常展开', () => {
  assert.deepEqual(parseFrameList('0'), [0]);
  assert.deepEqual(parseFrameList('0,0,4,0'), [0, 4]);
  assert.deepEqual(parseFrameList('4, 0, 4, 2:6, 3'), [4, 0, 2, 3, 5]);
  assert.deepEqual(parseFrameList('0:4,2:6'), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(parseFrameList('0:10:3,6,9,0'), [0, 3, 6, 9]);
  assert.deepEqual(parseFrameList(' 0 , 8:14:2 , 10 '), [0, 8, 10, 12]);
});

test('parseSize：空串、非字符串、写法错误、奇数或小于 16 均报 usage.bad-value', () => {
  for (const bad of [
    '', '   ', null, undefined, 1920, {}, Symbol('size'),
    '1920X1080', '1920*1080', '1920,1080', '1920', '1920x', 'x1080', '1920x1080x2',
    '-1920x1080', '1920x-1080', '1920.5x1080', ' 1920x1080 ', '1920 x 1080',
    '0x0', '14x16', '16x14', '15x16', '16x15', '321x180', '320x181',
  ]) {
    throwsUsage(() => parseSize(bad), 'usage.bad-value', `期望 ${String(bad)} 报 bad-value`);
  }
});

test('parseSize：超出安全整数或溢出 Infinity 的画幅报 usage.bad-value', () => {
  for (const unsafe of [
    `1${'0'.repeat(400)}x1080`,
    `1080x1${'0'.repeat(400)}`,
    '9007199254740993x1080',
    '1080x9007199254740993',
  ]) {
    throwsUsage(() => parseSize(unsafe), 'usage.bad-value', `期望「${unsafe}」报 bad-value`);
  }
});

test('parseSize：合法画幅返回 [width, height]', () => {
  assert.deepEqual(parseSize('16x16'), [16, 16]);
  assert.deepEqual(parseSize('320x180'), [320, 180]);
  assert.deepEqual(parseSize('1920x1080'), [1920, 1080]);
  assert.deepEqual(parseSize('3840x2160'), [3840, 2160]);
});

test('resolveWork：空串、空白、非字符串报 usage.missing-work', () => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-args-empty-'));
  try {
    for (const empty of ['', '   ', '\t', null, undefined]) {
      throwsUsage(() => resolveWork(empty, ROOT), 'usage.missing-work', `cwd=ROOT 时 ${JSON.stringify(empty)} 应报 missing-work`);
      throwsUsage(() => resolveWork(empty, outsideDir), 'usage.missing-work', `cwd=仓库外时 ${JSON.stringify(empty)} 应报 missing-work`);
    }
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('resolveWork：传入仓库内目录而非文件时报 usage.bad-value', () => {
  throwsUsage(() => resolveWork('.', ROOT), 'usage.bad-value');
  throwsUsage(() => resolveWork('tests/offscreen/fixtures', ROOT), 'usage.bad-value');
  throwsUsage(() => resolveWork(ROOT, ROOT), 'usage.bad-value');
});

test('resolveWork：相对路径与绝对路径解析、仓库外拦截与不存在报错', t => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-args-work-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, 'outside.mjs');
  fs.writeFileSync(outsideFile, 'export function build() {}\n');

  // 1) 相对仓库根目录
  assert.equal(resolveWork('tests/offscreen/fixtures/demo-ink.mjs', ROOT), INK);
  // 2) 相对子目录 cwd 及带 .. 仍在仓库内
  const subDir = path.join(ROOT, 'tests/offscreen/fixtures');
  assert.equal(resolveWork('demo-ink.mjs', subDir), INK);
  assert.equal(resolveWork('../fixtures/demo-ink.mjs', subDir), INK);
  // 3) 仓库内绝对路径（即使 cwd 在仓库外也应正常解析）
  assert.equal(resolveWork(INK, outsideDir), INK);
  // 4) 仓库外绝对路径与相对路径越界
  throwsUsage(() => resolveWork(outsideFile, ROOT), 'usage.work-outside-repo');
  const relOutside = path.relative(ROOT, outsideFile);
  throwsUsage(() => resolveWork(relOutside, ROOT), 'usage.work-outside-repo');
  // 5) 不存在的文件
  throwsUsage(() => resolveWork('tests/offscreen/fixtures/no-such-work.mjs', ROOT), 'usage.work-not-found');
  throwsUsage(() => resolveWork(path.join(outsideDir, 'missing.mjs'), ROOT), 'usage.work-not-found');
});

test('resolveWork：符号链接解析（指向仓库内放行，指向仓库外拦截）', { skip: process.platform === 'win32' && '需要符号链接' }, t => {
  fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
  const inRepoTmp = fs.mkdtempSync(path.join(ROOT, 'out/bm-args-link-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-args-outlink-'));
  t.after(() => {
    fs.rmSync(inRepoTmp, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const outsideFile = path.join(outsideDir, 'evil.mjs');
  fs.writeFileSync(outsideFile, 'export function build() {}\n');

  const linkToInside = path.join(inRepoTmp, 'inside-link.mjs');
  const linkToOutside = path.join(inRepoTmp, 'outside-link.mjs');
  fs.symlinkSync(INK, linkToInside);
  fs.symlinkSync(outsideFile, linkToOutside);

  assert.equal(resolveWork(linkToInside, ROOT), INK);
  throwsUsage(() => resolveWork(linkToOutside, ROOT), 'usage.work-outside-repo');
});

test('render --frames a:b：cli.resolveArgs 拒绝超出安全整数或溢出 Infinity 的起止帧', () => {
  const unsafeRanges = [
    `0:1${'0'.repeat(400)}`,
    '0:9007199254740992',
    '0:9007199254740993',
    '9007199254740991:9007199254740992',
    '9007199254740992:9007199254740994',
    `9007199254740992:1${'0'.repeat(400)}`,
  ];

  for (const frames of unsafeRanges) {
    assert.throws(
      () => cliMod.resolveArgs(
        { sub: 'render', work: 'tests/offscreen/fixtures/demo-ink.mjs' },
        { size: '320x180', fps: 24, inflight: 3, out: 'out/range-check.mp4', frames },
        ROOT,
      ),
      e => e && e.exitCode === 2 && e.code === 'usage.bad-value' && /安全整数/.test(e.message),
      `cli.resolveArgs 应拒绝超出安全整数范围的 --frames「${frames}」`,
    );
  }

  // 安全整数边界内的合法区间仍正常解析
  const cliOk = cliMod.resolveArgs(
    { sub: 'render', work: 'tests/offscreen/fixtures/demo-ink.mjs' },
    { size: '320x180', fps: 24, inflight: 3, out: 'out/range-ok.mp4', frames: '9007199254740990:9007199254740991' },
    ROOT,
  );
  assert.equal(cliOk.from, 9007199254740990);
  assert.equal(cliOk.to, 9007199254740991);
});

test('render --frames a:b：batch.parseBatchJobs 拒绝超出安全整数或溢出 Infinity 的起止帧', () => {
  const unsafeRanges = [
    `0:1${'0'.repeat(400)}`,
    '0:9007199254740992',
    '0:9007199254740993',
    '9007199254740991:9007199254740992',
    '9007199254740992:9007199254740994',
    `9007199254740992:1${'0'.repeat(400)}`,
  ];

  for (const frames of unsafeRanges) {
    assert.throws(
      () => batchMod.parseBatchJobs(
        [{ id: 'r1', mode: 'render', work: 'tests/offscreen/fixtures/demo-ink.mjs', out: 'out/batch-range-check.mp4', frames, size: '320x180' }],
        { cwd: ROOT },
      ),
      e => e && e.exitCode === 2 && e.code === 'usage.bad-value' && /安全整数/.test(e.message),
      `batch.parseBatchJobs 应拒绝超出安全整数范围的 frames「${frames}」`,
    );
  }

  // 安全整数边界内的合法区间仍正常解析
  const [batchOk] = batchMod.parseBatchJobs(
    [{ id: 'r-ok', mode: 'render', work: 'tests/offscreen/fixtures/demo-ink.mjs', out: 'out/batch-range-ok.mp4', frames: '9007199254740990:9007199254740991', size: '320x180' }],
    { cwd: ROOT },
  );
  assert.equal(batchOk.from, 9007199254740990);
  assert.equal(batchOk.to, 9007199254740991);
});
