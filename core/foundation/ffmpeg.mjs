// 北冥引擎 · FFmpeg 纯解析与可执行文件口径（仅 Node 标准库，0 外部依赖）：
//   ffmpegBins(env?)           → { ffmpeg, ffprobe }（转自 ./config.mjs，全仓唯一解析口）
//   parseVersion(text)         → { version, major, libavcodecMajor, configuration, git }
//   parseList(text)            → Set<string>
//   missingComponents(p, spec) → { required: string[], recommended: string[] }
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export { ffmpegBins } from './config.mjs';

export const MIN_FFMPEG_MAJOR = 7;

// libavcodec 主版本 → FFmpeg 主版本（用于 N-xxxxx-g… 这类 git 构建，版本号里看不出发行号）
const LAVC_TO_FFMPEG = { 58: 4, 59: 5, 60: 6, 61: 7, 62: 8, 63: 9 };

export function parseVersion(text) {
  const first = (text || '').split('\n')[0] || '';
  const m = /version\s+(\S+)/.exec(first);
  const raw = m ? m[1] : null;
  const rel = raw && /^n?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw);
  const lavc = /libavcodec\s+(\d+)\.\s*(\d+)\.\s*(\d+)/.exec(text || '');
  const libavcodecMajor = lavc ? +lavc[1] : null;
  const git = !!raw && (/^N-/.test(raw) || /^\d{4}-\d{2}-\d{2}-git/.test(raw) || (/git/.test(raw) && !rel));
  let major = rel && !/^\d{4}-/.test(raw) ? +rel[1] : null;
  if (major !== null && major > 100) major = null; // 日期型版本号（2025-01-01-git-…）
  if (major === null && libavcodecMajor !== null) {
    major = LAVC_TO_FFMPEG[libavcodecMajor] ?? (libavcodecMajor >= 61 ? libavcodecMajor - 54 : null);
  }
  const configuration = (/configuration:\s*(.*)/.exec(text || '') || [])[1] || '';
  return { version: raw, major, libavcodecMajor, configuration, git };
}

export function parseList(text) {
  const names = new Set();
  for (const raw of (text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.includes(' = ') || /^-+$/.test(line) || /:$/.test(line)) continue;
    const tok = line.split(/\s+/);
    if (tok.length < 2 || !/^[A-Z.|]+$/.test(tok[0])) continue;
    for (const n of tok[1].split(',')) names.add(n);
  }
  return names;
}

export function missingComponents(probe, spec) {
  const miss = { required: [], recommended: [] };
  for (const level of ['required', 'recommended']) {
    for (const [kind, names] of Object.entries(spec[level] || {})) {
      const have = probe.lists[kind];
      if (!have) continue;
      for (const n of names) if (!have.has(n)) miss[level].push(`${kind}:${n}`);
    }
  }
  return miss;
}
