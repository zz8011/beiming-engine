#!/usr/bin/env node
// 清理托管 Ubuntu 镜像预装的无关 packages.microsoft.com APT 源（防 403 打断 apt-get update）。
// 仅处理活跃后缀 .list / .sources；对混合文件按行或 deb822 stanza 精准剔除，缺失目录或不可读无关文件安全跳过。
// 用法：node tools/ci/clean-microsoft-apt-sources.mjs [--dir <目录>] [--sudo]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_APT_SOURCES_DIR = '/etc/apt/sources.list.d';
export const ACTIVE_SOURCE_RE = /\.(list|sources)$/i;
const MICROSOFT_HOST_RE = /(?:^|[\s/@:])packages\.microsoft\.com(?=$|[\s/:])/i;
const PERM_ERROR_CODES = new Set(['EACCES', 'EPERM']);

const isPermError = err => Boolean(err && typeof err === 'object' && PERM_ERROR_CODES.has(err.code));

export function pruneListContent(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let removed = 0;
  let remainingActive = 0;
  for (const line of lines) {
    const active = line.replace(/#.*$/, '').trim();
    if (!active) { kept.push(line); continue; }
    if (MICROSOFT_HOST_RE.test(active)) { removed += 1; continue; }
    remainingActive += 1;
    kept.push(line);
  }
  if (removed === 0) return { action: 'keep', removed: 0, remainingActive };
  if (remainingActive === 0) return { action: 'delete', removed, remainingActive: 0 };
  const joined = kept.join('\n');
  return { action: 'rewrite', content: joined.endsWith('\n') ? joined : `${joined}\n`, removed, remainingActive };
}

function inspectDeb822Stanza(stanza) {
  let inUris = false;
  let hasActiveField = false;
  let hasMicrosoftUri = false;
  for (const line of stanza.split('\n')) {
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    if (/^[ \t]+/.test(line)) {
      if (inUris && MICROSOFT_HOST_RE.test(line)) hasMicrosoftUri = true;
      continue;
    }
    const field = /^([A-Za-z0-9-]+)\s*:(.*)$/.exec(line);
    hasActiveField = true;
    if (field) {
      inUris = field[1].toLowerCase() === 'uris';
      if (inUris && MICROSOFT_HOST_RE.test(field[2])) hasMicrosoftUri = true;
    } else {
      inUris = false;
    }
  }
  return { hasActiveField, hasMicrosoftUri };
}

export function pruneSourcesContent(content) {
  const trimmed = content.replace(/\r\n/g, '\n').trim();
  if (!trimmed) return { action: 'keep', removed: 0, remainingActive: 0 };
  const kept = [];
  let removed = 0;
  let remainingActive = 0;
  for (const stanza of trimmed.split(/\n[ \t]*\n+/)) {
    const info = inspectDeb822Stanza(stanza);
    if (info.hasMicrosoftUri) { removed += 1; continue; }
    kept.push(stanza);
    if (info.hasActiveField) remainingActive += 1;
  }
  if (removed === 0) return { action: 'keep', removed: 0, remainingActive };
  if (remainingActive === 0) return { action: 'delete', removed, remainingActive: 0 };
  return { action: 'rewrite', content: `${kept.join('\n\n')}\n`, removed, remainingActive };
}

function removeFile(filePath, useSudo, log) {
  if (useSudo) {
    execFileSync('sudo', ['rm', '-vf', '--', filePath], { stdio: 'inherit' });
  } else {
    fs.unlinkSync(filePath);
    log(`removed '${filePath}'`);
  }
}

function rewriteFile(filePath, content, useSudo, log) {
  if (useSudo) {
    execFileSync('sudo', ['tee', '--', filePath], { input: content, stdio: ['pipe', 'ignore', 'inherit'] });
  } else {
    fs.writeFileSync(filePath, content, 'utf8');
  }
  log(`pruned '${filePath}'`);
}

function readActiveSourceFile(filePath, warn, skipped) {
  let stat;
  try {
    stat = fs.statSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    if (isPermError(err)) { warn(`skipping unreadable apt source '${filePath}': ${err.code}`); skipped.push(filePath); return null; }
    throw err;
  }
  if (!stat?.isFile()) return null;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (isPermError(err)) { warn(`skipping unreadable apt source '${filePath}': ${err.code}`); skipped.push(filePath); return null; }
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function cleanMicrosoftAptSources({
  dir = DEFAULT_APT_SOURCES_DIR,
  useSudo = false,
  log = msg => console.log(msg),
  warn = msg => console.warn(msg),
} = {}) {
  const removed = [];
  const updated = [];
  const skipped = [];
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { removed, updated, skipped };
    throw err;
  }
  for (const name of entries.sort()) {
    if (!ACTIVE_SOURCE_RE.test(name)) continue;
    const filePath = path.join(dir, name);
    const content = readActiveSourceFile(filePath, warn, skipped);
    if (content === null) continue;
    const result = name.toLowerCase().endsWith('.sources') ? pruneSourcesContent(content) : pruneListContent(content);
    if (result.action === 'delete') { removeFile(filePath, useSudo, log); removed.push(filePath); }
    else if (result.action === 'rewrite') { rewriteFile(filePath, result.content, useSudo, log); updated.push(filePath); }
  }
  return { removed, updated, skipped };
}

export function parseArgs(argv) {
  let dir = DEFAULT_APT_SOURCES_DIR;
  let useSudo = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--sudo') useSudo = true;
    else if (arg === '--dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--dir requires a directory path');
      dir = next;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      const value = arg.slice('--dir='.length);
      if (!value) throw new Error('--dir requires a non-empty directory path');
      dir = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { dir, useSudo, help };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node tools/ci/clean-microsoft-apt-sources.mjs [--dir <path>] [--sudo]');
      process.exit(0);
    }
    cleanMicrosoftAptSources(opts);
  } catch (err) {
    console.error(`clean-microsoft-apt-sources: ${err?.message ?? String(err)}`);
    process.exit(2);
  }
}
