// 北冥引擎 · 只读归档清单生成器（Stage 4 / T4.2c）。
// 确定性扫描 cases/、site/ 与非基线 films/*（并显式登记保留在主仓的 films/beiming-10s/、
// films/calibration-ring/ 与根 audio/ 为 retainedInMain: true），输出精确文件数、总字节数与
// SHA-256 树摘要至 docs/archive-manifest.json。绝不删除任何仓库文件；支持 --check 漂移校验。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, EXIT, isMain, runCli } from '../core/foundation/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_MANIFEST_REL = 'docs/archive-manifest.json';
export const ARCHIVE_MANIFEST_FORMAT = 'beiming-archive-manifest/1.0';

export const RETAINED_FILM_NAMES = Object.freeze(new Set([
  'beiming-10s',
  'calibration-ring',
]));

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '__pycache__', '.cache']);
const SKIP_FILE_NAMES = new Set(['.DS_Store']);
const SCANNED_TOP_DIRS = Object.freeze(['cases', 'site', 'audio', 'films']);

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const toPosix = (rel) => String(rel).split(path.sep).join('/');
const sha256Bytes = (buf) => createHash('sha256').update(buf).digest('hex');

function canonicalizePath(target, parent = process.cwd(), links = new Set()) {
  const root = path.parse(target).root;
  let current = root ? realpathSync(root) : parent;
  const segments = target.slice(root.length).split(process.platform === 'win32' ? /[\\/]/ : '/');
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      const dir = lstatSync(current, { throwIfNoEntry: false });
      if (dir && !dir.isDirectory()) throw new CliError('usage.invalid-path', `路径分量不是目录：${current}`);
      current = path.dirname(current);
      continue;
    }
    const entry = path.join(current, segment);
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
      if (links.has(key)) throw new CliError('usage.invalid-path', `输出路径包含循环链接：${entry}`);
      links.add(key);
      // 先展开链接，再处理目标中依赖真实父目录的 .. 分量。
      current = canonicalizePath(readlinkSync(entry), current, links);
      links.delete(key);
    } else {
      current = stat ? realpathSync(entry) : entry;
    }
  }
  return current;
}

function canonicalizeEntryPath(targetAbs) {
  const parent = path.dirname(targetAbs);
  if (parent === targetAbs) return canonicalizePath(parent);
  return path.join(canonicalizePath(parent), path.basename(targetAbs));
}

function matchScannedTopDir(canonRoot, candidateAbs) {
  const rel = toPosix(path.relative(canonRoot, candidateAbs));
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  const firstSeg = rel.split('/')[0];
  const compare = process.platform === 'win32' ? firstSeg.toLowerCase() : firstSeg;
  return SCANNED_TOP_DIRS.find((dir) => dir === compare) ?? null;
}

/** 校验清单输出路径不得落入任何被扫描的归档/基线根目录内，防止自指漂移。 */
export function findScannedDirForOutPath(rootAbs, outAbs) {
  const canonRoot = canonicalizePath(rootAbs);
  return matchScannedTopDir(path.resolve(rootAbs), path.resolve(outAbs))
    ?? matchScannedTopDir(canonRoot, canonicalizeEntryPath(outAbs))
    ?? matchScannedTopDir(canonRoot, canonicalizePath(outAbs));
}

function collectTreeFiles(dirAbs, baseRel = '', { skipTopLevelDirs = new Set() } = {}) {
  const out = [];
  if (!existsSync(dirAbs)) return out;
  const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
  for (const entry of entries) {
    const abs = path.join(dirAbs, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      if (!baseRel && skipTopLevelDirs.has(entry.name)) continue;
      out.push(...collectTreeFiles(abs, rel));
    } else if (stat.isFile()) {
      if (SKIP_FILE_NAMES.has(entry.name)) continue;
      out.push({ rel: toPosix(rel), abs, size: stat.size });
    }
  }
  return out;
}

function summarizeDirectory(rootAbs, relPath, { category, retainedInMain, reason, parentExists = true, skipTopLevelDirs = new Set() }) {
  const dirAbs = path.join(rootAbs, relPath);
  const exists = parentExists && Boolean(lstatSync(dirAbs, { throwIfNoEntry: false })?.isDirectory());
  const files = exists ? collectTreeFiles(dirAbs, '', { skipTopLevelDirs }) : [];
  files.sort((a, b) => byCodePoint(a.rel, b.rel));

  const treeHash = createHash('sha256');
  treeHash.update(`archive-tree/1\0dir:${relPath}\0`);
  let totalBytes = 0;
  for (const file of files) {
    const buf = readFileSync(file.abs);
    totalBytes += buf.length;
    treeHash.update(`file:${file.rel}\0${buf.length}\0${sha256Bytes(buf)}\n`);
  }

  return {
    path: relPath,
    category,
    retainedInMain,
    action: retainedInMain ? 'retain-in-main' : 'archive-candidate',
    reason,
    exists,
    fileCount: files.length,
    totalBytes,
    treeSha256: `sha256:${treeHash.digest('hex')}`,
  };
}

function discoverFilmEntries(rootAbs) {
  const filmsRoot = path.join(rootAbs, 'films');
  const parentExists = Boolean(lstatSync(filmsRoot, { throwIfNoEntry: false })?.isDirectory());
  const names = parentExists
    ? readdirSync(filmsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP_DIR_NAMES.has(e.name) && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort(byCodePoint)
    : [];

  const seen = new Set(names);
  for (const required of RETAINED_FILM_NAMES) {
    if (!seen.has(required)) names.push(required);
  }
  names.sort(byCodePoint);

  return names.map((name) => {
    const retained = RETAINED_FILM_NAMES.has(name);
    return summarizeDirectory(rootAbs, `films/${name}`, {
      category: retained ? 'film-baseline' : 'film-archive',
      retainedInMain: retained,
      parentExists,
      skipTopLevelDirs: new Set(['out', 'audio_cache', 'frames', 'stills']),
      reason: retained
        ? (name === 'beiming-10s'
          ? '冻结的 10s《北冥》只读基准样片，永久保留在主仓'
          : '冻结的渲染校准环基准片，永久保留在主仓')
        : '非基线示例/对比作品，登记为后续独立仓拆分归档候选（当前主仓未删除）',
    });
  });
}

/** 扫描仓库根并构建 100% 确定性的归档与保留目录清单对象（不含墙钟时间戳与宿主机路径）。 */
export function buildArchiveManifest(root = DEFAULT_ROOT) {
  const rootAbs = path.resolve(root);
  const entries = [
    summarizeDirectory(rootAbs, 'cases', {
      category: 'cases',
      retainedInMain: false,
      reason: '参考案例与第三方视觉快照目录，登记为后续独立仓拆分归档候选（当前主仓未删除）',
    }),
    summarizeDirectory(rootAbs, 'site', {
      category: 'site',
      retainedInMain: false,
      reason: '作品展示静态站源码目录，登记为后续独立仓拆分归档候选（当前主仓未删除）',
    }),
    summarizeDirectory(rootAbs, 'audio', {
      category: 'audio-baseline',
      retainedInMain: true,
      reason: '冻结的主仓根音频基线素材目录，永久保留在主仓',
    }),
    ...discoverFilmEntries(rootAbs),
  ];

  const sumGroup = (items) => ({
    entryCount: items.length,
    fileCount: items.reduce((acc, item) => acc + item.fileCount, 0),
    totalBytes: items.reduce((acc, item) => acc + item.totalBytes, 0),
  });

  const archiveItems = entries.filter((e) => !e.retainedInMain);
  const retainedItems = entries.filter((e) => e.retainedInMain);
  const manifestHasher = createHash('sha256');
  manifestHasher.update(`${ARCHIVE_MANIFEST_FORMAT}\0`);
  for (const entry of entries) {
    manifestHasher.update(`${entry.path}\0${entry.retainedInMain}\0${entry.fileCount}\0${entry.totalBytes}\0${entry.treeSha256}\n`);
  }

  return {
    format: ARCHIVE_MANIFEST_FORMAT,
    policy: {
      destructiveDeleteApplied: false,
      excludedDirNames: [...SKIP_DIR_NAMES].sort(byCodePoint),
      retainedInMainPaths: ['audio', ...[...RETAINED_FILM_NAMES].sort(byCodePoint).map((n) => `films/${n}`)],
    },
    summary: {
      archiveCandidates: sumGroup(archiveItems),
      retainedInMain: sumGroup(retainedItems),
      overall: {
        ...sumGroup(entries),
        manifestDigest: `sha256:${manifestHasher.digest('hex')}`,
      },
    },
    entries,
  };
}

export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function writeFileAtomic(destAbs, content) {
  mkdirSync(path.dirname(destAbs), { recursive: true });
  const tmpPath = `${destAbs}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, destAbs);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/** 核对磁盘上的 archive-manifest.json 是否与实时工作树逐字节一致。 */
export function checkArchiveManifest({ root = DEFAULT_ROOT, outPath = null } = {}) {
  const rootAbs = path.resolve(root);
  const manifestAbs = outPath ? path.resolve(outPath) : path.join(rootAbs, DEFAULT_MANIFEST_REL);
  const scannedDir = findScannedDirForOutPath(rootAbs, manifestAbs);
  if (scannedDir) {
    return {
      ok: false,
      reason: 'invalid-out',
      manifestPath: toPosix(path.relative(rootAbs, manifestAbs)),
      drifts: [`manifest output path falls inside scanned directory ${scannedDir}/`],
    };
  }
  const expected = buildArchiveManifest(rootAbs);
  const expectedText = serializeManifest(expected);
  if (!existsSync(manifestAbs)) {
    return {
      ok: false,
      reason: 'missing',
      manifestPath: toPosix(path.relative(rootAbs, manifestAbs)),
      expected,
      drifts: ['manifest file does not exist'],
    };
  }
  const actualText = readFileSync(manifestAbs, 'utf8');
  if (actualText === expectedText) {
    return {
      ok: true,
      reason: 'matched',
      manifestPath: toPosix(path.relative(rootAbs, manifestAbs)),
      manifest: expected,
      drifts: [],
    };
  }
  const drifts = [];
  try {
    const actual = JSON.parse(actualText);
    const actualByPath = new Map((actual.entries ?? []).map((e) => [e.path, e]));
    for (const exp of expected.entries) {
      const got = actualByPath.get(exp.path);
      if (!got) {
        drifts.push(`missing entry: ${exp.path}`);
      } else if (got.treeSha256 !== exp.treeSha256 || got.fileCount !== exp.fileCount || got.totalBytes !== exp.totalBytes || got.retainedInMain !== exp.retainedInMain) {
        drifts.push(`changed entry: ${exp.path} (files ${got.fileCount}->${exp.fileCount}, bytes ${got.totalBytes}->${exp.totalBytes})`);
      }
    }
    const expPaths = new Set(expected.entries.map((e) => e.path));
    for (const got of actual.entries ?? []) {
      if (!expPaths.has(got.path)) drifts.push(`extra entry: ${got.path}`);
    }
    if (drifts.length === 0) drifts.push('formatting or summary metadata mismatch');
  } catch {
    drifts.push('manifest JSON is malformed');
  }
  return {
    ok: false,
    reason: 'drift',
    manifestPath: toPosix(path.relative(rootAbs, manifestAbs)),
    expected,
    drifts,
  };
}

const command = defineCommand({
  name: 'generate-archive-manifest',
  summary: '只读生成或校验 docs/archive-manifest.json（登记归档候选与主仓保留基线目录的精确文件数、字节数与 SHA-256 树摘要）',
  usage: ['node tools/generate-archive-manifest.mjs [--check] [--root <目录>] [--out <文件>] [--json]'],
  options: {
    check: { type: 'boolean', describe: '仅校验既有清单是否与当前工作树逐字节一致（漂移时退出码 4，不写盘）' },
    root: { type: 'string', arg: '<目录>', describe: '待扫描的仓库根目录（默认当前仓库根）' },
    out: { type: 'string', arg: '<文件>', describe: '清单输出/校验路径（默认 <root>/docs/archive-manifest.json）' },
  },
  examples: [
    'node tools/generate-archive-manifest.mjs',
    'node tools/generate-archive-manifest.mjs --check --json',
  ],
  run: async (ctx) => {
    const rootAbs = path.resolve(ctx.opts.root ?? DEFAULT_ROOT);
    const outAbs = ctx.opts.out ? path.resolve(ctx.opts.out) : path.join(rootAbs, DEFAULT_MANIFEST_REL);
    const scannedDir = findScannedDirForOutPath(rootAbs, outAbs);
    if (scannedDir) {
      throw new CliError(
        'usage.out-inside-scanned-dir',
        `清单输出路径不得位于被扫描目录 ${scannedDir}/ 内（会导致自指漂移）：${toPosix(path.relative(rootAbs, outAbs))}`,
        { hint: `请将 --out 指向被扫描目录之外（默认 ${DEFAULT_MANIFEST_REL}）` },
      );
    }

    if (ctx.opts.check) {
      const verdict = checkArchiveManifest({ root: rootAbs, outPath: outAbs });
      if (!verdict.ok) {
        throw new CliError(
          'contract.manifest-drift',
          `归档清单与当前工作树不一致（${verdict.drifts.slice(0, 5).join('；')}）`,
          { hint: '运行 node tools/generate-archive-manifest.mjs 重新生成 docs/archive-manifest.json', data: { drifts: verdict.drifts } },
        );
      }
      const s = verdict.manifest.summary;
      ctx.log.info(
        `OK archive-manifest matched (${s.archiveCandidates.entryCount} archive candidates: ${s.archiveCandidates.fileCount} files / ${s.archiveCandidates.totalBytes}B; `
        + `${s.retainedInMain.entryCount} retained in main: ${s.retainedInMain.fileCount} files / ${s.retainedInMain.totalBytes}B)`,
      );
      return { exitCode: EXIT.OK, data: { mode: 'check', matched: true, summary: s, manifestPath: verdict.manifestPath } };
    }

    const manifest = buildArchiveManifest(rootAbs);
    const text = serializeManifest(manifest);
    writeFileAtomic(outAbs, text);
    const relOut = toPosix(path.relative(rootAbs, outAbs));
    ctx.log.info(`Wrote ${relOut}: ${manifest.summary.overall.entryCount} entries, ${manifest.summary.overall.fileCount} files, ${manifest.summary.overall.totalBytes} bytes`);
    return {
      exitCode: EXIT.OK,
      data: { mode: 'write', manifestPath: relOut, summary: manifest.summary },
      outputs: [{ path: relOut, sha256: `sha256:${sha256Bytes(Buffer.from(text, 'utf8'))}`, kind: 'manifest' }],
    };
  },
});

if (isMain(import.meta.url)) runCli(command);
