// 北冥仓库 · 出片编排 · 仓库与环境信息：仓库根、路径换算、git 提交与改动、工具版本指纹、内容哈希。
//   ROOT                       仓库根（由本文件位置推出，不依赖当前目录）
//   rel(p) / abs(r)            绝对路径 ↔ 仓库相对路径（一律用 / 分隔，跨平台可比）
//   gitInfo()                  { commit, short, dirty }；做片目录里是装进来的引擎版本；两者都不是时三者都是 null（run-id 用 nogit）
//   toolVersions(opts)         { node, playwright, browser, ffmpeg, python?, r3d? }，写进 run.json 的 tools
//   sha256File(p) / hashTree(dir, { exclude, film }) / hashJson(v)   内容哈希；hashTree 按相对路径排序，跨机器稳定；算作品的画面缓存用 film: true
//   findPython(env)            选 Python：统一走 tools/env/py.mjs 的查找顺序（BEIMING_PYTHON → BEIMING_PY → PYTHON → .venv → python3 → python → py -3.12）
//                              → { ok, cmd, args, executable, versionString, source, error, hint }；Windows 上没有 python3 也找得到
//   ffmpegBins()               { ffmpeg, ffprobe }：认 FFMPEG / FFPROBE（tools/env/lib/ffmpeg.mjs，全仓库同一口径）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { filmForPicture, tryReadFilmDocument } from '../../../core/foundation/film-json.mjs';
import { resolvePython } from '../../../core/foundation/python.mjs';
import { packagedEngine } from '../../../core/foundation/workspace.mjs';
import { ffmpegBins as envFfmpegBins } from '../../env/lib/ffmpeg.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const rel = p => path.relative(ROOT, p).split(path.sep).join('/') || '.';
export const abs = r => path.resolve(ROOT, r);
export const posix = p => p.split(path.sep).join('/');

let gitCache = null;
export function gitInfo() {
  gitCache ??= packagedEngine(ROOT);
  if (gitCache) return gitCache;
  const git = a => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const commit = git(['rev-parse', 'HEAD']);
    const dirty = git(['status', '--porcelain', '--untracked-files=no']).length > 0;
    gitCache = { commit, short: commit.slice(0, 8), dirty };
  } catch {
    gitCache = { commit: null, short: null, dirty: null };
  }
  return gitCache;
}

export function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

export const hashJson = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

// 同一进程内按 (路径, 大小, 修改时间) 记忆文件哈希，避免一次构建里反复读大文件
const memo = new Map();
export function fileHash(p) {
  const st = fs.statSync(p);
  const k = `${p}|${st.size}|${st.mtimeMs}`;
  if (!memo.has(k)) memo.set(k, sha256File(p));
  return memo.get(k);
}

const DEFAULT_SKIP = new Set(['node_modules', '.git', '__pycache__', '.DS_Store']);
// 目录树的内容哈希：列出全部文件（相对路径排序）与各自的 sha256；exclude 是相对 dir 的顶层名或路径前缀。
// film: true（dir 是作品目录）：最外层的 .md 不算，film.json 去掉只给人看的字段再算，改一句说明不用整片重渲
export function hashTree(dir, { exclude = [], film = false } = {}) {
  const h = crypto.createHash('sha256');
  if (!fs.existsSync(dir)) { h.update('missing'); return h.digest('hex'); }
  const skip = new Set(exclude.map(e => e.replace(/\/+$/, '')));
  const files = [];
  const walk = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (DEFAULT_SKIP.has(e.name)) continue;
      const r = prefix ? `${prefix}/${e.name}` : e.name;
      if (skip.has(r) || skip.has(e.name) && !prefix) continue;
      if (film && !prefix && e.name.endsWith('.md')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) files.push([r, p]);
    }
  };
  walk(dir, '');
  const doc = film && tryReadFilmDocument(path.join(dir, 'film.json'))?.value;
  for (const [r, p] of files) h.update(`${r}\0${doc && r === 'film.json' ? hashJson(filmForPicture(doc)) : fileHash(p)}\n`);
  return h.digest('hex');
}

let versionsCache = null;
const firstLine = s => String(s || '').split('\n').map(l => l.trim()).find(Boolean) || null;
export function toolVersions({ python = null, r3d = null } = {}) {   // python：findPython 的结果
  if (!versionsCache) {
    const v = { node: process.version, playwright: null, browser: null, ffmpeg: null };
    try { v.playwright = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/playwright-core/package.json'), 'utf8')).version; } catch { /* 未安装 */ }
    try {
      const b = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/playwright-core/browsers.json'), 'utf8')).browsers.find(x => x.name === 'chromium-headless-shell');
      v.browser = process.env.BEIMING_CHROME ? `BEIMING_CHROME=${path.basename(process.env.BEIMING_CHROME)}` : b ? `chromium-headless-shell ${b.browserVersion} (r${b.revision})` : null;
    } catch { /* 未安装 */ }
    try { v.ffmpeg = firstLine(execFileSync(ffmpegBins().ffmpeg, ['-hide_banner', '-version'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { /* 缺 ffmpeg 由预检报 */ }
    versionsCache = v;
  }
  const out = { ...versionsCache };
  if (python?.ok) out.python = `Python ${python.versionString}`;
  if (r3d) out.r3d = r3d;
  return out;
}

export const ffmpegBins = (env = process.env) => envFfmpegBins(env);

export async function findPython(env = process.env) {
  const py = await resolvePython({ env, root: ROOT, want: '3.12' });
  return py.ok ? { ok: true, cmd: py.cmd, args: py.args || [], executable: py.executable || py.cmd, versionString: py.versionString, source: py.source }
    : { ok: false, cmd: null, args: [], executable: null, versionString: null, source: py.source || null, error: py.error, hint: py.hint };
}
