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
import { isMain } from '../../core/foundation/cli.mjs';

export const DEFAULT_APT_SOURCES_DIR = '/etc/apt/sources.list.d';
export const ACTIVE_SOURCE_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:list|sources)$/;
const PERM_ERROR_CODES = new Set(['EACCES', 'EPERM']);
const SYMLINK_OPEN_ERROR_CODES = new Set(['ELOOP', 'EMLINK']);
// 仅忽略底层文件系统不支持 chown 的错误；EPERM/EACCES 属于属主恢复失败，必须抛错回滚并保持原文件不变
const CHOWN_IGNORABLE_CODES = new Set(['ENOSYS', 'ENOTSUP']);
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

const isPermError = err => Boolean(err && typeof err === 'object' && PERM_ERROR_CODES.has(err.code));

export function isMicrosoftUri(token) {
  if (typeof token !== 'string' || !token) return false;
  try {
    const hostname = new URL(token).hostname.toLowerCase().replace(/\.$/, '');
    return hostname === 'packages.microsoft.com';
  } catch {
    return false;
  }
}

function stripListComment(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '#' && !inQuotes) return line.slice(0, i);
  }
  return line;
}

function findOptionBlockEnd(rest) {
  let inQuotes = false;
  for (let i = 1; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ']' && !inQuotes && i + 1 < rest.length && /\s/.test(rest[i + 1])) {
      return i;
    }
  }
  return -1;
}

export function extractListLineUri(activeLine) {
  const typeMatch = /^(\S+)\s+(.+)$/.exec(activeLine);
  if (!typeMatch) return null;
  if (typeMatch[1] !== 'deb' && typeMatch[1] !== 'deb-src') return null;
  let rest = typeMatch[2].trimStart();
  if (rest.startsWith('[')) {
    const closeIdx = findOptionBlockEnd(rest);
    if (closeIdx === -1) return null;
    rest = rest.slice(closeIdx + 1).trimStart();
  }
  if (!rest) return null;
  if (rest.startsWith('"')) {
    const endQuote = rest.indexOf('"', 1);
    if (endQuote === -1) return null;
    const after = rest.slice(endQuote + 1);
    if (after && !/^\s/.test(after)) return null;
    return rest.slice(1, endQuote) || null;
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
    const active = stripListComment(line).trim();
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

function getFileMeta(stat) {
  const mode = stat && typeof stat.mode === 'number' ? (stat.mode & 0o7777) : 0o644;
  const uid = stat && Number.isInteger(stat.uid) && stat.uid >= 0 ? stat.uid : null;
  const gid = stat && Number.isInteger(stat.gid) && stat.gid >= 0 ? stat.gid : null;
  return { mode, uid, gid };
}

function removeFile(filePath, useSudo, log, execFile) {
  if (useSudo) {
    execFile('sudo', ['rm', '-vf', '--', filePath], { stdio: 'inherit' });
  } else {
    fs.unlinkSync(filePath);
    log(`removed '${filePath}'`);
  }
}

function rewriteFile(filePath, content, stat, useSudo, log, execFile, fsOps = fs) {
  const { mode, uid, gid } = getFileMeta(stat);
  const dir = path.dirname(filePath);
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${suffix}.tmp`);
  if (useSudo) {
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-apt-stage-'));
    const stagePath = path.join(stageDir, 'source.tmp');
    const modeOctal = mode.toString(8).padStart(4, '0');
    const installArgs = ['install', '-m', modeOctal];
    if (process.platform !== 'win32' && uid !== null && gid !== null) {
      installArgs.push('-o', String(uid), '-g', String(gid));
    }
    installArgs.push('--', stagePath, tmpPath);
    let cleanSameDirTmp = false;
    try {
      fs.writeFileSync(stagePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      cleanSameDirTmp = true;
      execFile('sudo', installArgs, { stdio: 'inherit' });
      execFile('sudo', ['mv', '-f', '--', tmpPath, filePath], { stdio: 'inherit' });
      cleanSameDirTmp = false;
    } catch (err) {
      if (cleanSameDirTmp) {
        try {
          execFile('sudo', ['rm', '-f', '--', tmpPath], { stdio: 'ignore' });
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
    const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
    const createMode = process.platform === 'win32' ? mode : (mode & 0o600);
    const fstatSync = fsOps.fstatSync ?? fs.fstatSync;
    const fchownSync = fsOps.fchownSync ?? fs.fchownSync;
    let createdTmp = false;
    try {
      const fd = fs.openSync(tmpPath, openFlags, createMode);
      createdTmp = true;
      try {
        fs.writeFileSync(fd, content, 'utf8');
        if (process.platform !== 'win32') {
          if (uid !== null && gid !== null) {
            const tmpStat = fstatSync(fd);
            if (tmpStat.uid !== uid || tmpStat.gid !== gid) {
              try {
                fchownSync(fd, uid, gid);
              } catch (chownErr) {
                if (!CHOWN_IGNORABLE_CODES.has(chownErr?.code)) throw chownErr;
              }
            }
          }
          fs.fchmodSync(fd, mode);
        }
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      if (createdTmp) {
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

function readFileWithSudo(filePath, execFile) {
  const raw = execFile('sudo', ['cat', '--', filePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 10 * 1024 * 1024,
  });
  return typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
}

// sudo cat 按路径读（会跟随符号链接），读完必须复核仍是同一实体文件：期间被换成符号链接或别的 inode
// 就丢弃，杜绝拿被替换的内容去 unlink/rename。比对 dev+ino 收窄 lstat→cat 与 cat→unlink/rename 两个窗口。
function readWithSudoRevalidated(filePath, before, execFile) {
  const content = readFileWithSudo(filePath, execFile);
  let after;
  try { after = fs.lstatSync(filePath, { throwIfNoEntry: false }); }
  catch { return null; }
  if (!after || after.isSymbolicLink() || !after.isFile()) return null;
  if (before && (after.ino !== before.ino || after.dev !== before.dev)) return null;
  return { content, stat: after };
}

export function readActiveSourceFile(filePath, {
  useSudo = false,
  warn = msg => console.warn(msg),
  skipped = [],
  execFile = execFileSync,
  fsOps = fs,
} = {}) {
  const fstatSync = fsOps.fstatSync ?? fs.fstatSync;
  const openSync = fsOps.openSync ?? fs.openSync;
  if (!O_NOFOLLOW) {
    let lstat;
    try {
      lstat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    } catch (err) {
      if (isPermError(err)) {
        warn(`skipping unreadable apt source '${filePath}': ${err.code}`);
        skipped.push(filePath);
        return null;
      }
      throw err;
    }
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return null;
  }

  let fd;
  try {
    fd = openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'EISDIR' || SYMLINK_OPEN_ERROR_CODES.has(err?.code)) {
      return null;
    }
    if (isPermError(err)) {
      if (!useSudo) {
        warn(`skipping unreadable apt source '${filePath}': ${err.code}`);
        skipped.push(filePath);
        return null;
      }
      let stat;
      try {
        stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      } catch (statErr) {
        if (isPermError(statErr)) {
          warn(`skipping unreadable apt source '${filePath}': ${statErr.code}`);
          skipped.push(filePath);
          return null;
        }
        throw statErr;
      }
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
      return readWithSudoRevalidated(filePath, stat, execFile);
    }
    throw err;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(fd, 'utf8');
    return { content, stat };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'EISDIR') return null;
    if (isPermError(err)) {
      if (!useSudo) {
        warn(`skipping unreadable apt source '${filePath}': ${err.code}`);
        skipped.push(filePath);
        return null;
      }
      let stat;
      try {
        stat = fs.fstatSync(fd);
      } catch {
        stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      }
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
      return readWithSudoRevalidated(filePath, stat, execFile);
    }
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

export function cleanMicrosoftAptSources({
  dir = DEFAULT_APT_SOURCES_DIR,
  useSudo = false,
  log = msg => console.log(msg),
  warn = msg => console.warn(msg),
  execFile = execFileSync,
  fsOps = fs,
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
    const loaded = readActiveSourceFile(filePath, { useSudo, warn, skipped, execFile, fsOps });
    if (loaded === null) continue;
    const { content, stat } = loaded;
    const result = name.endsWith('.sources') ? pruneSourcesContent(content) : pruneListContent(content);
    if (result.action === 'delete') { removeFile(filePath, useSudo, log, execFile); removed.push(filePath); }
    else if (result.action === 'rewrite') { rewriteFile(filePath, result.content, stat, useSudo, log, execFile, fsOps); updated.push(filePath); }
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
