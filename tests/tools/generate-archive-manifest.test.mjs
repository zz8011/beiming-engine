// 归档清单生成器与 --check 漂移校验单测（Stage 4 / T4.2c）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ARCHIVE_MANIFEST_FORMAT,
  buildArchiveManifest,
  checkArchiveManifest,
  DEFAULT_MANIFEST_REL,
  findScannedDirForOutPath,
  serializeManifest,
} from '../../tools/generate-archive-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/generate-archive-manifest.mjs');
const IS_WIN = process.platform === 'win32';
// 清单路径一律正斜杠：Windows 上 path.sep / path.relative 给的是反斜杠，不得漏进清单。
const NO_BACKSLASH = /\\/;

function runTool(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
}

/** 往 root 下落一个文件；rel 一律写正斜杠，跨平台由 path.join 归一。 */
function put(root, rel, text) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

test('CLI 契约：--help 退出 0；未知选项退出 2 并返回合法 C2 JSON 信封', () => {
  const help = runTool(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);

  const bad = runTool(['--no-such-flag', '--json']);
  assert.equal(bad.status, 2, bad.stderr);
  const env = JSON.parse(bad.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, false);
  assert.equal(env.exitCode, 2);
  assert.equal(env.error.code, 'usage.unknown-option');
});

test('隔离夹具：生成确定性清单、忽略 films/*/out、并在字节变化后 --check 精准报漂移（退出码 4）', (t) => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'bm-archive-manifest-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  put(fixture, 'cases/a.txt', 'case-a\n');
  put(fixture, 'site/index.html', '<html></html>\n');
  put(fixture, 'audio/click.wav', 'RIFF');
  put(fixture, 'films/beiming-10s/film.json', '{"id":"beiming-10s"}\n');
  put(fixture, 'films/calibration-ring/film.json', '{"id":"calibration-ring"}\n');
  put(fixture, 'films/demo-archive/film.json', '{"id":"demo"}\n');
  put(fixture, 'films/demo-archive/out/ignored.mp4', 'ephemeral-build');

  const first = serializeManifest(buildArchiveManifest(fixture));
  const second = serializeManifest(buildArchiveManifest(fixture));
  assert.equal(first, second, '连续两次生成必须逐字节确定性一致');
  for (const entry of JSON.parse(first).entries) {
    assert.ok(!NO_BACKSLASH.test(entry.path), `清单路径必须一律正斜杠，实际 ${entry.path}`);
  }

  const outFile = path.join(fixture, DEFAULT_MANIFEST_REL);
  const writeRun = runTool(['--root', fixture, '--out', outFile, '--json']);
  assert.equal(writeRun.status, 0, writeRun.stderr);
  assert.ok(existsSync(outFile));

  const checkOk = runTool(['--check', '--root', fixture, '--out', outFile, '--json']);
  assert.equal(checkOk.status, 0, checkOk.stderr);
  const okEnv = JSON.parse(checkOk.stdout);
  assert.equal(okEnv.ok, true);
  assert.equal(okEnv.data.matched, true);
  assert.equal(okEnv.data.summary.archiveCandidates.entryCount, 3);
  assert.equal(okEnv.data.summary.retainedInMain.entryCount, 3);

  // 写入被忽略的 films/*/out/ 不应导致漂移
  put(fixture, 'films/demo-archive/out/another.mp4', 'ignored-2');
  assert.equal(checkArchiveManifest({ root: fixture, outPath: outFile }).ok, true);

  // 改动真实归档候选字节 -> 必须判漂移退出 4
  put(fixture, 'films/demo-archive/film.json', '{"id":"demo","v":2}\n');
  const driftRun = runTool(['--check', '--root', fixture, '--out', outFile, '--json']);
  assert.equal(driftRun.status, 4, driftRun.stdout);
  const driftEnv = JSON.parse(driftRun.stdout);
  assert.equal(driftEnv.ok, false);
  assert.equal(driftEnv.error.code, 'contract.manifest-drift');
  assert.match(driftEnv.error.message, /films\/demo-archive/);
});

test('越界链接 Fail-Closed：指向根目录外的目录链接（Windows 为 junction）不跟随、不计入清单，目标内容变化不影响摘要', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bm-archive-link-'));
  const repo = path.join(base, 'repo');
  const outside = path.join(base, 'outside');
  put(repo, 'cases/real.txt', 'real\n');
  put(outside, 'secret/leak.bin', 'outside-root\n');
  put(outside, 'beiming-10s/frame.bin', 'frame');
  // 嵌套一层（cases/escape）与顶层目录本身（site）各放一个通往根目录外的链接
  const links = [path.join(repo, 'cases', 'escape'), path.join(repo, 'site'), path.join(repo, 'films')];
  for (const link of links) symlinkSync(outside, link, IS_WIN ? 'junction' : 'dir');
  t.after(() => {
    for (const link of links) (IS_WIN ? rmdirSync : unlinkSync)(link);
    rmSync(base, { recursive: true, force: true });
  });

  const manifest = buildArchiveManifest(repo);
  const byPath = new Map(manifest.entries.map((e) => [e.path, e]));
  assert.equal(byPath.get('cases').exists, true);
  assert.equal(byPath.get('cases').fileCount, 1, '指向根目录外的目录链接不得被跟随或计入');
  assert.equal(byPath.get('site').exists, false, '顶层目录本身是链接时必须按不存在处理');
  assert.equal(byPath.get('site').fileCount, 0);
  assert.equal(byPath.get('site').totalBytes, 0);
  assert.equal(byPath.has('films/secret'), false);
  assert.equal(byPath.get('films/beiming-10s').exists, false);
  assert.equal(byPath.get('films/beiming-10s').fileCount, 0);
  assert.equal(findScannedDirForOutPath(repo, path.join(repo, 'films', 'out.json')), 'films');

  const before = serializeManifest(manifest);
  put(outside, 'secret/leak.bin', 'outside-root-grown\n');
  put(outside, 'secret/more.bin', 'more\n');
  assert.equal(serializeManifest(buildArchiveManifest(repo)), before, '根目录外目标的内容变化不得影响清单摘要');
});

// 这里把真实仓库树的清单生成到仓库外的临时文件再 --check，除「清单文件来源」外断言口径与上游一致。
test('真实仓库核验：对真实工作树生成的清单 --check 零漂移、零删除、显式标记主仓保留项且零宿主机路径', (t) => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'bm-archive-manifest-real-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const manifestPath = path.join(outDir, 'archive-manifest.json');

  const writeRun = runTool(['--root', ROOT, '--out', manifestPath, '--json']);
  assert.equal(writeRun.status, 0, `${writeRun.stderr}\n${writeRun.stdout}`);
  assert.ok(existsSync(manifestPath), '对真实仓库树的生成必须落盘');
  const raw = readFileSync(manifestPath, 'utf8');
  assert.doesNotMatch(raw, /\/(?:Users|home)\/[A-Za-z0-9._-]+\//, '清单不得含宿主机路径');

  const checkRun = runTool(['--check', '--root', ROOT, '--out', manifestPath, '--json']);
  assert.equal(checkRun.status, 0, `${checkRun.stderr}\n${checkRun.stdout}`);
  const env = JSON.parse(checkRun.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.data.matched, true);

  const manifest = JSON.parse(raw);
  assert.equal(manifest.format, ARCHIVE_MANIFEST_FORMAT);
  assert.equal(manifest.policy.destructiveDeleteApplied, false);

  const byPath = new Map(manifest.entries.map((e) => [e.path, e]));
  for (const retainedPath of ['audio', 'films/beiming-10s', 'films/calibration-ring']) {
    const entry = byPath.get(retainedPath);
    assert.ok(entry, `缺少保留目录 ${retainedPath}`);
    assert.equal(entry.retainedInMain, true);
    assert.equal(entry.exists, true);
    assert.ok(entry.fileCount > 0);
  }
  const archiveFilms = manifest.entries.filter((e) => e.category === 'film-archive');
  assert.equal(archiveFilms.length, 9, `应精确登记 9 个非基线 films/ 目录，实际 ${archiveFilms.length}`);
  for (const entry of [byPath.get('cases'), byPath.get('site'), ...archiveFilms]) {
    assert.ok(entry);
    assert.equal(entry.retainedInMain, false);
    assert.equal(entry.exists, true, `归档候选目录 ${entry.path} 在主仓中必须保持存在（未删除）`);
    assert.ok(entry.fileCount > 0 && entry.totalBytes > 0);
    assert.match(entry.treeSha256, /^sha256:[a-f0-9]{64}$/);
    assert.ok(!NO_BACKSLASH.test(entry.path), `清单路径必须一律正斜杠，实际 ${entry.path}`);
  }
  const overall = manifest.summary.overall;
  console.log(`ARCHIVE_MANIFEST_REAL entries=${manifest.entries.length} files=${overall.fileCount} bytes=${overall.totalBytes} archive_films=${archiveFilms.length} retained=${manifest.summary.retainedInMain.entryCount}`);
});

test('自指防护：--out 指向被扫描目录内时拒绝写入并返回退出码 2（绝不污染目录）', (t) => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'bm-archive-selfref-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  put(fixture, 'site/index.html', '<html></html>\n');
  put(fixture, 'cases/a.txt', 'a\n');
  put(fixture, 'audio/a.wav', 'RIFF');
  put(fixture, 'films/demo/film.json', '{}\n');

  for (const rel of ['site/archive-manifest.json', 'cases/m.json', 'audio/m.json', 'films/demo/m.json']) {
    const target = path.join(fixture, rel);
    assert.ok(findScannedDirForOutPath(fixture, target), `应识别 ${rel} 位于被扫描目录内`);
    const writeRun = runTool(['--root', fixture, '--out', target, '--json']);
    assert.equal(writeRun.status, 2, `${rel} 应返回用法错误退出码 2：${writeRun.stdout}`);
    const env = JSON.parse(writeRun.stdout);
    assert.equal(env.error.code, 'usage.out-inside-scanned-dir');
    assert.equal(existsSync(target), false, `${rel} 被拒绝后不得在被扫描目录内落盘`);
    const checkVerdict = checkArchiveManifest({ root: fixture, outPath: target });
    assert.equal(checkVerdict.ok, false);
    assert.equal(checkVerdict.reason, 'invalid-out');
  }
  assert.equal(findScannedDirForOutPath(fixture, path.join(fixture, DEFAULT_MANIFEST_REL)), null);
});

test('自指防护：扫描目录内符号链接指向外部文件执行 --out 必拒（exit 2）且不替换链接', (t) => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'bm-archive-selfref-link-'));
  const outsideFile = path.join(fixture, 'docs', 'outside.json');
  const linkPath = path.join(fixture, 'site', 'manifest.json');
  const toSiteLink = path.join(fixture, 'docs', 'to-site');
  const createdLinks = [];
  t.after(() => {
    for (const [p, kind] of createdLinks) {
      try {
        (IS_WIN && kind === 'junction' ? rmdirSync : unlinkSync)(p);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
    rmSync(fixture, { recursive: true, force: true });
  });
  put(fixture, 'site/index.html', '<html></html>\n');
  put(fixture, 'docs/outside.json', '{"keep":true}\n');
  try {
    symlinkSync(outsideFile, linkPath);
    createdLinks.push([linkPath, 'file']);
  } catch (err) {
    if (IS_WIN && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      symlinkSync(path.dirname(outsideFile), linkPath, 'junction');
      createdLinks.push([linkPath, 'junction']);
    } else {
      throw err;
    }
  }
  symlinkSync(path.join(fixture, 'site'), toSiteLink, IS_WIN ? 'junction' : 'dir');
  createdLinks.push([toSiteLink, IS_WIN ? 'junction' : 'dir']);

  assert.equal(findScannedDirForOutPath(fixture, linkPath), 'site');
  const writeRun = runTool(['--root', fixture, '--out', linkPath, '--json']);
  assert.equal(writeRun.status, 2, `${writeRun.stdout}\n${writeRun.stderr}`);
  const env = JSON.parse(writeRun.stdout);
  assert.equal(env.error.code, 'usage.out-inside-scanned-dir');
  assert.equal(lstatSync(linkPath).isSymbolicLink(), true, '被拒后符号链接必须保持原样，不得替换成普通文件');
  assert.equal(readFileSync(outsideFile, 'utf8'), '{"keep":true}\n', '被拒后外部目标文件不得被修改');

  const readThroughLink = path.join(toSiteLink, 'index.html');
  assert.equal(findScannedDirForOutPath(fixture, readThroughLink), 'site');
  assert.equal(checkArchiveManifest({ root: fixture, outPath: readThroughLink }).reason, 'invalid-out');
});

test('悬空目录链接指向扫描目录的未建子目录，写入与校验均返回用法错误', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'bm-archive-dangling-'));
  const link = path.join(root, 'alias');
  const target = path.join(root, 'films', 'missing');
  mkdirSync(path.dirname(target));
  symlinkSync(target, link, IS_WIN ? 'junction' : 'dir');
  t.after(() => {
    (IS_WIN ? rmdirSync : unlinkSync)(link);
    rmSync(root, { recursive: true, force: true });
  });
  const out = path.join(link, 'nested', 'out.json');
  for (const mode of [[], ['--check']]) {
    const run = runTool([...mode, '--root', root, '--out', out, '--json']);
    assert.equal(run.status, 2, run.stdout);
    assert.equal(JSON.parse(run.stdout).error.code, 'usage.out-inside-scanned-dir');
  }
  assert.equal(existsSync(target), false);
  assert.ok(lstatSync(link).isSymbolicLink());
});

test('归档路径守卫沿真实父目录解析链接并识别同一链接的别名', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'bm-archive-chain-'));
  const links = [];
  t.after(() => {
    for (const link of links.reverse()) (IS_WIN ? rmdirSync : unlinkSync)(link);
    rmSync(root, { recursive: true, force: true });
  });
  const linkDir = (rel, target) => {
    const link = path.join(root, rel);
    symlinkSync(IS_WIN ? path.resolve(path.dirname(link), target) : target, link, IS_WIN ? 'junction' : 'dir');
    links.push(link);
  };
  mkdirSync(path.join(root, 'x/y'), { recursive: true });
  mkdirSync(path.join(root, 'films/existing'), { recursive: true });
  linkDir('a', 'x/y');
  linkDir('x/y/b', '../../films/existing');
  assert.equal(findScannedDirForOutPath(root, path.join(root, 'a/b/newdir/out.json')), 'films');
  linkDir('sub', '.');
  linkDir('loop', 'sub/loop');
  const out = path.join(root, 'loop/newdir/out.json');
  const result = runTool(['--check', '--root', root, '--out', out, '--json']);
  assert.equal(result.status, 2, result.stdout);
  assert.equal(JSON.parse(result.stdout).error.code, 'usage.invalid-path');
});

test('归档输出按链接目标分量识别扫描根，允许普通目录下的同名 films', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'bm-archive-segments-'));
  const links = [];
  t.after(() => {
    for (const link of links.reverse()) (IS_WIN ? rmdirSync : unlinkSync)(link);
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of ['escape', 'films/existing', 'ordinary/existing', 'ordinary/films']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  function linkDir(name, relative, windowsTarget) {
    const link = path.join(root, 'escape', name);
    symlinkSync(IS_WIN ? path.join(root, windowsTarget) : relative, link, IS_WIN ? 'junction' : 'dir');
    links.push(link);
    return link;
  }
  const insideHop = linkDir('d2', '../films/existing', 'films/existing');
  const outsideHop = linkDir('ordinary-hop', '../ordinary/existing', 'ordinary/existing');
  linkDir('films', '../films', 'films');
  // Node 创建 junction 时会折叠目标中的 ..，另将原始分量直接交给守卫检查。
  for (const [hop, child, expected] of [[insideHop, 'sub', 'films'], [outsideHop, 'films', null]]) {
    const raw = [hop, '..', child, 'out.json'].join(path.sep);
    assert.equal(findScannedDirForOutPath(root, raw), expected);
  }
  const inside = linkDir('link', 'd2/../sub', 'films/sub');
  const insideOut = path.join(inside, 'out.json');
  const rejected = runTool(['--check', '--root', root, '--out', insideOut, '--json']);
  assert.equal(rejected.status, 2, rejected.stdout);
  assert.equal(JSON.parse(rejected.stdout).error.code, 'usage.out-inside-scanned-dir');
  assert.equal(existsSync(path.join(root, 'films/sub')), false);
  const outside = linkDir('allowed', 'ordinary-hop/../films', 'ordinary/films');
  const accepted = runTool(['--root', root, '--out', path.join(outside, 'out.json'), '--json']);
  assert.equal(accepted.status, 0, accepted.stdout);
  assert.ok(existsSync(path.join(root, 'ordinary/films/out.json')));
});
