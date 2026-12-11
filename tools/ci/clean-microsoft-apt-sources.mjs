#!/usr/bin/env node
// 清理托管 Ubuntu 镜像预装的无关 packages.microsoft.com APT 源（防 403 打断 apt-get update）。
// 仅处理活跃后缀 .list / .sources；对混合文件按行或 deb822 stanza 精准剔除，缺失目录或不可读无关文件安全跳过。
// 用法：node tools/ci/clean-microsoft-apt-sources.mjs [--dir <目录>] [--sudo]
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { isMain } from '../lib/cli.mjs';

export const DEFAULT_APT_SOURCES_DIR = '/etc/apt/sources.list.d';
export const ACTIVE_SOURCE_RE = /^[A-Za-z0-9_.-]+\.(?:list|sources)$/;
const PERM_ERROR_CODES = new Set(['EACCES', 'EPERM']);

const isPermError = err => Boolean(err && typeof err === 'object' && PERM_ERROR_CODES.has(err.code));

export function isMicrosoftUri(token) {
  if (typeof token !== 'string' || !token) return false;
  try {
    return new URL(token).hostname.toLowerCase() === 'packages.microsoft.com';
  } catch {
    return false;
  }
}

function extractListLineUri(activeLine) {
  const typeMatch = /^(\S+)\s+(.+)$/.exec(activeLine);
  if (!typeMatch) return null;
  if (typeMatch[1] !== 'deb' && typeMatch[1] !== 'deb-src') return null;
  let rest = typeMatch[2].trimStart();
  if (rest.startsWith('[')) {
    const closeIdx = rest.indexOf(']');
    if (closeIdx === -1) return null;
    const after = rest.slice(closeIdx + 1);
    if (!after || !/^\s/.test(after)) return null;
    rest = after.trimStart();
  }
  const uriMatch = /^(\S+)/.exec(rest);
  return uriMatch ? uriMatch[1] : null;
}

export function pruneListContent(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let removed = 0;
  let remainingActive = 0;
  for (const line of lines) {
    const active = line.replace(/#.*$/, '').trim();
    if (!active) { kept.push(line); continue; }
    const uri = extractListLineUri(active);
    if (uri && isMicrosoftUri(uri)) { removed += 1; continue; }
    remainingActive += 1;
    kept.push(line);
  }
  if (removed === 0) return { action: 'keep', removed: 0, remainingActive };
  if (remainingActive === 0) return { action: 'delete', removed, remainingActive: 0 };
  const joined = kept.join('\n');
  return { action: 'rewrite', content: joined.endsWith('\n') ? joined : `${joined}\n`, removed, remainingActive };
}

function pruneDeb822Stanza(stanza) {
  const lines = stanza.split('\n');
  const out = [];
  let hasActiveField = false;
  let totalRemovedUris = 0;
  let totalKeptUris = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) {
      out.push(line);
      continue;
    }
    const field = /^([A-Za-z0-9-]+)\s*:(.*)$/.exec(line);
    hasActiveField = true;
    if (!field || field[1].toLowerCase() !== 'uris') {
      out.push(line);
      continue;
    }

    const fieldName = field[1];
    const rawLines = [line];
    const inlineComments = [];
    const tokens = [];
    const pushTokens = text => {
      const trimmed = text.trim();
      if (!trimmed) return;
      for (const tok of trimmed.split(/\s+/)) {
        if (tok) tokens.push(tok);
      }
    };
    pushTokens(field[2]);

    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (/^\s*#/.test(next)) {
        rawLines.push(next);
        inlineComments.push(next);
        j += 1;
        continue;
      }
      if (/^[ \t]+/.test(next) && !/^\s*$/.test(next)) {
        rawLines.push(next);
        pushTokens(next);
        j += 1;
        continue;
      }
      break;
    }
    i = j - 1;

    const keptTokens = [];
    let removedInField = 0;
    for (const tok of tokens) {
      if (isMicrosoftUri(tok)) removedInField += 1;
      else keptTokens.push(tok);
    }
    totalRemovedUris += removedInField;
    totalKeptUris += keptTokens.length;

    if (removedInField === 0) {
      out.push(...rawLines);
    } else if (keptTokens.length > 0) {
      out.push(`${fieldName}: ${keptTokens.join(' ')}`);
      out.push(...inlineComments);
    }
  }

  if (totalRemovedUris === 0) {
    return { hasActiveField, changed: false, dropped: false, removedUris: 0, text: stanza };
  }
  if (totalKeptUris === 0) {
    return { hasActiveField, changed: true, dropped: true, removedUris: totalRemovedUris, text: '' };
  }
  return { hasActiveField, changed: true, dropped: false, removedUris: totalRemovedUris, text: out.join('\n') };
}

export function pruneSourcesContent(content) {
  const trimmed = content.replace(/\r\n/g, '\n').trim();
  if (!trimmed) return { action: 'keep', changed: false, removed: 0, remainingActive: 0 };
  const kept = [];
  let removed = 0;
  let changed = false;
  let remainingActive = 0;
  for (const stanza of trimmed.split(/\n[ \t]*\n+/)) {
    const info = pruneDeb822Stanza(stanza);
    if (info.changed) changed = true;
    removed += info.removedUris;
    if (info.dropped) continue;
    kept.push(info.text);
    if (info.hasActiveField) remainingActive += 1;
  }
  if (!changed) return { action: 'keep', changed: false, removed: 0, remainingActive };
  if (remainingActive === 0) return { action: 'delete', changed: true, removed, remainingActive: 0 };
  return { action: 'rewrite', changed: true, content: `${kept.join('\n\n')}\n`, removed, remainingActive };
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
  const dir = path.dirname(filePath);
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${suffix}.tmp`);
  if (useSudo) {
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-apt-stage-'));
    const stagePath = path.join(stageDir, 'source.tmp');
    let cleanSameDirTmp = false;
    try {
      fs.writeFileSync(stagePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      cleanSameDirTmp = true;
      execFileSync('sudo', ['install', '-m', '0644', '--', stagePath, tmpPath], { stdio: 'inherit' });
      execFileSync('sudo', ['mv', '-f', '--', tmpPath, filePath], { stdio: 'inherit' });
      cleanSameDirTmp = false;
    } catch (err) {
      if (cleanSameDirTmp) {
        try {
          execFileSync('sudo', ['rm', '-f', '--', tmpPath], { stdio: 'ignore' });
        } catch {
          // 清理临时文件失败不覆盖原始错误
        }
      }
      throw err;
    } finally {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // 清理阶段临时目录失败不覆盖原始错误
      }
    }
  } else {
    try {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // 清理临时文件失败不覆盖原始错误
        }
      }
      throw err;
    }
  }
  log(`pruned '${filePath}'`);
}

function readActiveSourceFile(filePath, warn, skipped) {
  let stat;
  try {
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    if (isPermError(err)) { warn(`skipping unreadable apt source '${filePath}': ${err.code}`); skipped.push(filePath); return null; }
    throw err;
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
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
    const result = name.endsWith('.sources') ? pruneSourcesContent(content) : pruneListContent(content);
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

if (isMain(import.meta.url)) {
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
