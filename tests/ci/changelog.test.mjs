// tests/ci/changelog.mjs：Keep a Changelog 结构校验、版本号规范化与比较、按标签取 Release 说明、与 package.json 核对版本，
// 以及命令行的退出码（附录 C1）与 --json 信封（C2）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseChangelog, releaseNotes, normalizeVersion, compareVersions, TYPES, readFragments, mergeFragments, cutRelease } from './changelog.mjs';
import { CliError, EXIT } from '../../tools/run-tests.mjs';
import { makeRepo, runNode, REPO } from './helpers.mjs';

const TOOL = path.join(REPO, 'tests/ci/changelog.mjs');
const GOOD = `# 更新日志

说明文字。

## [Unreleased]

### Added

- 新东西

## [2.0.0] - 2026-11-20

### Changed

- 引擎九层

### Removed

- 不兼容：旧接口

## [1.0.0] - 2026-11-04

### Added

- 首次发布

[Unreleased]: https://example.com/compare/v2.0.0...HEAD
[2.0.0]: https://example.com/compare/v1.0...v2.0.0
[1.0.0]: https://example.com/releases/tag/v1.0
`;

test('合规的更新日志：没有错误，统计版本与条目', () => {
  const p = parseChangelog(GOOD);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.title, '更新日志');
  assert.deepEqual(p.sections.map(s => [s.label, s.version, s.date, s.entries]), [
    ['Unreleased', null, null, 1], ['2.0.0', '2.0.0', '2026-11-20', 2], ['1.0.0', '1.0.0', '2026-11-04', 1],
  ]);
  assert.deepEqual(p.sections[1].types, { Changed: 1, Removed: 1 });
});

test('结构问题逐条报出行号', () => {
  const cases = [
    [GOOD.replace('## [Unreleased]\n\n### Added\n\n- 新东西\n\n', ''), /第一个二级标题必须是 ## \[Unreleased\]/],
    [GOOD.replace('### Changed', '### 改动'), /分类只能是/],
    [GOOD.replace('## [2.0.0] - 2026-11-20', '## [2.0.0]'), /缺日期/],
    [GOOD.replace('2026-11-20', '2026-02-30'), /不是合法的 YYYY-MM-DD/],
    [GOOD.replace('## [2.0.0]', '## [0.9.0]'), /版本要从新到旧排列/],
    [GOOD.replace('## [2.0.0]', '## [1.0.0]'), /重复/],
    [GOOD.replace('## [2.0.0] - 2026-11-20', '## 2.0.0 - 2026-11-20'), /二级标题要写成/],
    [GOOD.replace('### Added\n\n- 首次发布', '- 首次发布'), /条目要放在 ### 分类下面/],
    [GOOD.replace('### Added\n\n- 首次发布', '### Added'), /没有任何条目/],
    [GOOD.replace('# 更新日志', '# 更新日志\n\n# 又一个'), /只能有一个一级标题/],
    [GOOD.replace('## [Unreleased]', '## [Unreleased] - 2026-11-21'), /\[Unreleased\] 不写日期/],
  ];
  for (const [text, re] of cases) {
    const { errors } = parseChangelog(text);
    assert.ok(errors.some(e => re.test(e)), `应报 ${re}，实际：${errors.join(' | ') || '无'}`);
  }
});

test('代码块里的 ## 与 ### 不当标题；CRLF 与 BOM 都能读', () => {
  const text = '﻿' + GOOD.replace('- 新东西', '- 新东西\n\n```md\n## [9.9.9] - 2099-01-01\n### 随便\n```').replace(/\n/g, '\r\n');
  const p = parseChangelog(text);
  assert.deepEqual(p.errors, []);
  assert.equal(p.sections.length, 3);
});

test('版本号：v1.0 与 1.0.0 等价，预发布号低于正式版', () => {
  assert.equal(normalizeVersion('v1.0'), '1.0.0');
  assert.equal(normalizeVersion('2.1.0-rc.1'), '2.1.0-rc.1');
  assert.equal(normalizeVersion('v2'), null);
  assert.equal(normalizeVersion('latest'), null);
  assert.ok(compareVersions('2.0.0', '1.9.9') > 0);
  assert.ok(compareVersions('2.0.0-rc.1', '2.0.0') < 0);
  assert.ok(compareVersions('2.0.0-rc.2', '2.0.0-rc.10') < 0);
  assert.ok(compareVersions('2.0.0-alpha', '2.0.0-alpha.1') < 0);
  assert.equal(compareVersions('v1.0', '1.0.0'), 0);
  assert.deepEqual(TYPES, ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security']);
});

test('按标签取 Release 说明：带比较链接与署名区块；找不到对应段落是契约错误（4）', () => {
  const p = parseChangelog(GOOD);
  const { text, section } = releaseNotes(p, { tag: 'v2.0.0', footer: '—— 署名区块 ——\n' });
  assert.equal(section.version, '2.0.0');
  assert.match(text, /^### Changed\n\n- 引擎九层/);
  assert.match(text, /完整变更：https:\/\/example\.com\/compare\/v1\.0\.\.\.v2\.0\.0/);
  assert.ok(text.trimEnd().endsWith('—— 署名区块 ——'));
  assert.equal(releaseNotes(p, { tag: 'v1.0' }).section.version, '1.0.0');
  assert.throws(() => releaseNotes(p, { tag: 'v3.0.0' }), e => e instanceof CliError && e.exitCode === EXIT.CONTRACT && /2\.0\.0、1\.0\.0/.test(e.message));
  assert.throws(() => releaseNotes(p, { tag: 'nightly' }), e => e instanceof CliError && e.exitCode === EXIT.USAGE);
  assert.match(releaseNotes(p, { unreleased: true }).text, /新东西/);
});

test('仓库自己的 CHANGELOG.md 合规，且有 [Unreleased] 与 [1.0.0]（对应标签 v1.0）', async () => {
  const r = await runNode(TOOL, ['check', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  // 刚发完一版时 [Unreleased] 是空的：发版提交推上主干后这条也要过（发版流水线会在切段之后跑它）
  assert.ok(Number.isInteger(r.json.unreleasedEntries) && r.json.unreleasedEntries >= 0);
  assert.ok(r.json.versions.some(v => v.version === '1.0.0'));
  const n = await runNode(TOOL, ['notes', 'v1.0', '--json']);
  assert.equal(n.code, 0, n.stderr);
  assert.match(n.json.notes, /首次公开发布/);
});

test('命令行：--help 无副作用；子命令与参数错误 exit 2；版本号与 package.json 不一致 exit 4；--out 写文件并记哈希', async t => {
  const { root, cleanup } = makeRepo({ 'CHANGELOG.md': GOOD, 'package.json': JSON.stringify({ version: '2.0.0' }), 'footer.md': '署名\n' });
  t.after(cleanup);
  const help = await runNode(TOOL, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /用法：node tests\/ci\/changelog\.mjs check/);
  for (const bad of [[], ['publish'], ['check', 'v1'], ['notes'], ['notes', 'v1.0', '--unreleased'], ['check', '--nope']]) {
    const r = await runNode(TOOL, [...bad, '--file', path.join(root, 'CHANGELOG.md'), '--json']);
    assert.equal(r.code, 2, `${bad.join(' ')}：${r.stderr}`);
    assert.match(r.json.error.code, /^usage\./);
  }
  const mismatch = await runNode(TOOL, ['notes', 'v1.0', '--file', path.join(root, 'CHANGELOG.md'), '--package', path.join(root, 'package.json'), '--json']);
  assert.equal(mismatch.code, 4);
  assert.equal(mismatch.json.error.code, 'VERSION_MISMATCH');
  const out = path.join(root, 'out', 'notes.md');
  const ok = await runNode(TOOL, ['notes', 'v2.0.0', '--file', path.join(root, 'CHANGELOG.md'), '--package', path.join(root, 'package.json'),
    '--footer', path.join(root, 'footer.md'), '--out', out, '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.outputs.length, 1);
  assert.equal(ok.json.outputs[0].kind, 'release-notes');
  assert.match(fs.readFileSync(out, 'utf8'), /引擎九层[\s\S]*署名/);
  const missing = await runNode(TOOL, ['check', '--file', path.join(root, 'nope.md'), '--json']);
  assert.equal(missing.code, 4);
  assert.equal(missing.json.error.code, 'CHANGELOG_MISSING');
  const broken = makeRepo({ 'CHANGELOG.md': GOOD.replace('### Changed', '### 改动') });
  t.after(broken.cleanup);
  const b = await runNode(TOOL, ['check', '--file', path.join(broken.root, 'CHANGELOG.md'), '--json']);
  assert.equal(b.code, 4);
  assert.equal(b.json.error.code, 'CHANGELOG_INVALID');
  assert.match(b.stderr, /第 \d+ 行：分类只能是/);
});

// 片段文件：每个 PR 在 changelog.d/ 放一个 <名字>.<分类>.md，发版时 collect 并进 [Unreleased]，避免并行 PR 都改同一处
const frag = (file, text) => ({ file, type: TYPES.find(t => t.toLowerCase() === file.split('.').at(-2)), text });

test('片段：按文件名认分类，README 不算片段；文件名、分类、标题与空片段逐条报错', () => {
  const { root, cleanup } = makeRepo({
    'changelog.d/README.md': '# 说明\n',
    'changelog.d/b-thing.fixed.md': '- 修好了 B\n',
    'changelog.d/a-thing.added.md': '- 加了 A\n  续行\n- 又加了 A2\n',
  });
  try {
    const ok = readFragments(path.join(root, 'changelog.d'));
    assert.deepEqual(ok.errors, []);
    assert.deepEqual(ok.fragments.map(f => [f.file, f.type, f.entries]), [['a-thing.added.md', 'Added', 2], ['b-thing.fixed.md', 'Fixed', 1]]);
    assert.deepEqual(readFragments(path.join(root, 'nope')), { fragments: [], errors: [] });
  } finally { cleanup(); }
  const bad = makeRepo({
    'changelog.d/x.md': '- 没分类\n',
    'changelog.d/x.improved.md': '- 分类不对\n',
    'changelog.d/中文.added.md': '- 名字不是 ASCII\n',
    'changelog.d/h.added.md': '### Added\n\n- 带了标题\n',
    'changelog.d/e.changed.md': '\n\n',
    'changelog.d/p.removed.md': '只是一段话\n',
    'changelog.d/sub/y.added.md': '- 子目录\n',
  });
  try {
    const { errors, fragments } = readFragments(path.join(bad.root, 'changelog.d'));
    assert.equal(fragments.length, 0);
    for (const re of [/x\.md：文件名要写成/, /x\.improved\.md：文件名要写成/, /中文\.added\.md：文件名要写成/, /h\.added\.md 第 1 行：片段里不写标题/,
      /e\.changed\.md：没有条目/, /p\.removed\.md 第 1 行：片段要以「- 」开头/, /sub：changelog\.d 下不放子目录/]) {
      assert.ok(errors.some(e => re.test(e)), `应报 ${re}，实际：${errors.join(' | ')}`);
    }
  } finally { bad.cleanup(); }
});

test('片段并进 [Unreleased]：追加到已有分类末尾，缺的分类按规范顺序新建，已发布版本不动', () => {
  const merged = mergeFragments(GOOD, [frag('a.added.md', '- 片段 A\n'), frag('b.fixed.md', '- 修了 B\n  续行\n'), frag('c.changed.md', '- 改了 C\n')]);
  const p = parseChangelog(merged);
  assert.deepEqual(p.errors, []);
  const u = p.sections[0];
  assert.deepEqual(u.types, { Added: 2, Changed: 1, Fixed: 1 });
  assert.match(u.body, /^### Added\n\n- 新东西\n- 片段 A\n\n### Changed\n\n- 改了 C\n\n### Fixed\n\n- 修了 B\n {2}续行$/);
  assert.equal(merged.slice(merged.indexOf('## [2.0.0]')), GOOD.slice(GOOD.indexOf('## [2.0.0]')));
  assert.equal(mergeFragments(GOOD, []), GOOD);
});

test('命令行：check 同时校验片段并计数；notes --unreleased 带上片段；collect 写回并删掉片段，--dry-run 不动文件', async t => {
  const { root, cleanup } = makeRepo({ 'CHANGELOG.md': GOOD, 'changelog.d/README.md': '说明\n', 'changelog.d/pr-1.fixed.md': '- 修了一处\n' });
  t.after(cleanup);
  const file = path.join(root, 'CHANGELOG.md');
  const c = await runNode(TOOL, ['check', '--file', file, '--json']);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.json.unreleasedEntries, 2);
  assert.equal(c.json.fragments, 1);
  const n = await runNode(TOOL, ['notes', '--unreleased', '--file', file, '--json']);
  assert.equal(n.code, 0, n.stderr);
  assert.match(n.json.notes, /新东西[\s\S]*### Fixed\n\n- 修了一处/);
  const dry = await runNode(TOOL, ['collect', '--dry-run', '--file', file, '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.json.changelog, /### Fixed\n\n- 修了一处/);
  assert.equal(fs.readFileSync(file, 'utf8'), GOOD);
  assert.ok(fs.existsSync(path.join(root, 'changelog.d/pr-1.fixed.md')));
  const col = await runNode(TOOL, ['collect', '--file', file, '--json']);
  assert.equal(col.code, 0, col.stderr);
  assert.deepEqual(col.json.collected, ['pr-1.fixed.md']);
  assert.match(fs.readFileSync(file, 'utf8'), /### Fixed\n\n- 修了一处\n\n## \[2\.0\.0\]/);
  assert.ok(!fs.existsSync(path.join(root, 'changelog.d/pr-1.fixed.md')));
  assert.ok(fs.existsSync(path.join(root, 'changelog.d/README.md')));
  fs.writeFileSync(path.join(root, 'changelog.d/bad.md'), '- x\n');
  for (const cmd of ['check', 'collect']) {
    const b = await runNode(TOOL, [cmd, '--file', file, '--json']);
    assert.equal(b.code, 4, `${cmd}：${b.stderr}`);
    assert.equal(b.json.error.code, 'CHANGELOG_FRAGMENT_INVALID');
  }
  assert.ok(fs.readFileSync(file, 'utf8').indexOf('bad') < 0);
});

test('仓库自己的 changelog.d/ 有说明文件，现存片段都合规', () => {
  assert.ok(fs.existsSync(path.join(REPO, 'changelog.d/README.md')));
  assert.deepEqual(readFragments(path.join(REPO, 'changelog.d')).errors, []);
});

test('评审补洞：没闭合的代码块与片段里的链接定义报错；[Unreleased] 中间的链接定义不截断；文末链接前留空行', () => {
  const { errors } = parseChangelog(GOOD.replace('- 新东西', '- 新东西\n\n```\n没收尾'));
  assert.ok(errors.some(e => /代码块没有闭合/.test(e)), errors.join(' | '));
  const bad = makeRepo({ 'changelog.d/f.added.md': '- A\n```\ncode\n', 'changelog.d/l.added.md': '- B\n[x]: https://example.com\n' });
  try {
    const r = readFragments(path.join(bad.root, 'changelog.d'));
    assert.ok(r.errors.some(e => /f\.added\.md：代码块没有闭合/.test(e)), r.errors.join(' | '));
    assert.ok(r.errors.some(e => /l\.added\.md 第 2 行：片段里不写链接定义/.test(e)), r.errors.join(' | '));
  } finally { bad.cleanup(); }
  const mid = GOOD.replace('- 新东西\n', '- 新东西\n\n[1]: https://doc\n\n### Fixed\n\n- 旧修复\n');
  const m = parseChangelog(mergeFragments(mid, [frag('z.fixed.md', '- 新修复\n')]));
  assert.deepEqual(m.errors, []);
  assert.deepEqual(m.sections[0].types, { Added: 1, Fixed: 2 });
  const only = '# 更新日志\n\n## [Unreleased]\n\n### Added\n\n- 旧\n[Unreleased]: https://example.com/compare\n';
  const o = mergeFragments(only, [frag('a.added.md', '- 新\n')]);
  assert.match(o, /- 旧\n- 新\n\n\[Unreleased\]: https:/);
  assert.equal(parseChangelog(o).links.unreleased, 'https://example.com/compare');
});

test('cut：[Unreleased] 的内容挪到新版本标题下，[Unreleased] 留空，文末比较链接跟着改；版本要比已发布的新', () => {
  const text = ['# 更新日志', '', '## [Unreleased]', '', '### Added', '- 新东西', '', '## [1.0.0] - 2026-01-01', '', '### Added', '- 旧东西', '',
    '[Unreleased]: https://example.com/r/compare/v1.0.0...HEAD', '[1.0.0]: https://example.com/r/releases/tag/v1.0.0', ''].join('\n');
  const cut = cutRelease(text, '1.1.0-alpha.1', '2026-12-14');
  const parsed = parseChangelog(cut);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.sections.map(s => [s.label, s.entries]), [['Unreleased', 0], ['1.1.0-alpha.1', 1], ['1.0.0', 1]]);
  assert.match(cut, /^\[Unreleased\]: https:\/\/example\.com\/r\/compare\/v1\.1\.0-alpha\.1\.\.\.HEAD$/m);
  assert.match(cut, /^\[1\.1\.0-alpha\.1\]: https:\/\/example\.com\/r\/compare\/v1\.0\.0\.\.\.v1\.1\.0-alpha\.1$/m);
  assert.ok(parseChangelog(cutRelease(text, '1.0.0-alpha.2', '2026-12-14')).errors.some(e => /从新到旧/.test(e)), '比已发布的 1.0.0 旧的预发布号过不了结构检查');
});
