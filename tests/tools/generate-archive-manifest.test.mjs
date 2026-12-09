// 归档清单生成器与 --check 漂移校验单测（Stage 4 / T4.2c）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  serializeManifest,
} from '../../tools/generate-archive-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools/generate-archive-manifest.mjs');

function runTool(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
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

  const put = (rel, text) => {
    const abs = path.join(fixture, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text, 'utf8');
  };
  put('cases/a.txt', 'case-a\n');
  put('site/index.html', '<html></html>\n');
  put('audio/click.wav', 'RIFF');
  put('films/beiming-10s/film.json', '{"id":"beiming-10s"}\n');
  put('films/calibration-ring/film.json', '{"id":"calibration-ring"}\n');
  put('films/demo-archive/film.json', '{"id":"demo"}\n');
  put('films/demo-archive/out/ignored.mp4', 'ephemeral-build');

  const first = serializeManifest(buildArchiveManifest(fixture));
  const second = serializeManifest(buildArchiveManifest(fixture));
  assert.equal(first, second, '连续两次生成必须逐字节确定性一致');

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
  put('films/demo-archive/out/another.mp4', 'ignored-2');
  assert.equal(checkArchiveManifest({ root: fixture, outPath: outFile }).ok, true);

  // 改动真实归档候选字节 -> 必须判漂移退出 4
  put('films/demo-archive/film.json', '{"id":"demo","v":2}\n');
  const driftRun = runTool(['--check', '--root', fixture, '--out', outFile, '--json']);
  assert.equal(driftRun.status, 4, driftRun.stdout);
  const driftEnv = JSON.parse(driftRun.stdout);
  assert.equal(driftEnv.ok, false);
  assert.equal(driftEnv.error.code, 'contract.manifest-drift');
  assert.match(driftEnv.error.message, /films\/demo-archive/);
});

test('真实仓库核验：docs/archive-manifest.json 零漂移、零删除、显式标记主仓保留项且零宿主机路径', () => {
  const manifestPath = path.join(ROOT, DEFAULT_MANIFEST_REL);
  assert.ok(existsSync(manifestPath), 'docs/archive-manifest.json 必须存在');
  const raw = readFileSync(manifestPath, 'utf8');
  assert.doesNotMatch(raw, new RegExp(`(?:${'/'}Users|${'/'}home)${'/'}[A-Za-z0-9._-]+${'/'}`), '清单不得含宿主机路径');

  const checkRun = runTool(['--check', '--json']);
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
  }
});
