#!/usr/bin/env node
// 北冥仓库 · 更新日志工具：校验 CHANGELOG.md 的结构，按标签取出某一版的段落做 Release 说明。只读，除 --out 指定的文件外不写任何东西。
//   node tests/ci/changelog.mjs check [--file CHANGELOG.md] [--json]
//   node tests/ci/changelog.mjs notes <标签> [--file CHANGELOG.md] [--package package.json] [--footer 文件] [--out 文件] [--json]
//   node tests/ci/changelog.mjs notes --unreleased [--out 文件]          预览还没发布的部分（含 changelog.d/ 的片段）
//   node tests/ci/changelog.mjs collect [--dry-run]                    发版前把 changelog.d/ 的片段并进 [Unreleased] 并删掉片段
//
// 片段（changelog.d/，与 CHANGELOG.md 同级）：每个 PR 新建一个 <名字>.<分类>.md，内容是一条或几条「- 」开头的条目，分类由文件名决定
//   （added / changed / deprecated / removed / fixed / security）。并行 PR 各写各的文件，不再都改 CHANGELOG.md 的同一处而互相冲突。
//   README.md 与点开头的文件不算片段。check 一并校验片段；collect 按分类追加到 [Unreleased] 对应分类的末尾（缺的分类按规范顺序新建），
//   同一分类内按文件名排序。
//
// 结构（Keep a Changelog 1.1.0 + 语义化版本 2.0.0）：
//   一个一级标题；第一个二级标题是 ## [Unreleased]；之后每一版 ## [X.Y.Z] - YYYY-MM-DD（可带 -rc.1 这类预发布号，可在末尾标 [YANKED]），
//   版本严格从新到旧；版本下的三级标题只能是 Added / Changed / Deprecated / Removed / Fixed / Security（规范的分类关键字，正文用中文）；
//   已发布的版本至少有一条条目；文末用 [版本]: 链接 给每个标题配比较或发布页链接（缺了只提示）。
// 标签与版本：v2.0.0 ↔ [2.0.0]；历史标签 v1.0 ↔ [1.0.0]（缺的位补 0）。--package 再核对 package.json 的 version 与标签一致。
// 退出码（附录 C1）：0 通过；2 用法错误；4 结构不合规、找不到对应版本、版本号与 package.json 不一致、文件不存在。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ROOT, EXIT, CliError, parseArgs, envelope, isMain, writeReport } from '../../tools/run-tests.mjs';

export const TYPES = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security'];
export const FRAGMENT_DIR = 'changelog.d';
const FRAGMENT_NAME = new RegExp(`^[0-9A-Za-z][0-9A-Za-z._-]*\\.(${TYPES.map(t => t.toLowerCase()).join('|')})\\.md$`);
const SEMVER = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
// PR 片段门禁显式豁免规则（公开可审计，其余路径一律视为运行时/代码改动并要求新增合规片段）
export const FRAGMENT_EXEMPT_BRANCH_RE = /^release\/v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const FRAGMENT_EXEMPT_ROOT_DOCS = Object.freeze([
  'AGENTS.md', 'CLAUDE.md', 'README.md', 'README.zh-CN.md', 'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md', 'SECURITY.md', 'DESIGN.md', 'CHANGELOG.md',
  'LICENSE', 'THIRD-PARTY.md', 'REUSE.toml',
]);
const EXEMPT_ROOT_SET = new Set(FRAGMENT_EXEMPT_ROOT_DOCS);
const EXEMPT_DOC_EXT_RE = /\.(?:md|txt|json|ya?ml|svg|png|jpe?g|webp|gif|pdf)$/i;
const EXEMPT_TEST_RE = /^tests\/|\.test\.(?:mjs|cjs|js|ts|tsx)$|(?:^|\/)test_[^/]+\.py$/;
const RELEASE_COMMIT_RE = /^release(?:\([^)]*\))?:/i;
const PR_NUM_RE = /\(#(\d+)\)/g;
const GIT_OPTS = { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 };

const toPosix = p => String(p).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim();
const isFragmentPath = p => p.startsWith(`${FRAGMENT_DIR}/`) && FRAGMENT_NAME.test(p.slice(FRAGMENT_DIR.length + 1));

export function isFragmentExemptPath(raw) {
  const p = toPosix(raw);
  if (!p) return false;
  if (EXEMPT_ROOT_SET.has(p)) return true;
  if (p.startsWith(`${FRAGMENT_DIR}/`)) return true;
  if (p === '.github/pull_request_template.md' || /^\.github\/ISSUE_TEMPLATE\/[^/]+\.(?:md|ya?ml)$/.test(p)) return true;
  if (p.startsWith('LICENSES/')) return true;
  if (p.startsWith('docs/')) return EXEMPT_DOC_EXT_RE.test(p);
  return EXEMPT_TEST_RE.test(p);
}

// Deterministic Changelog Fragment Gate（纯函数，便于单测）
export function checkPrFragments({ branch = '', changedFiles = [], addedFiles = null, hasEntry = null } = {}) {
  const normalizedBranch = String(branch || '').trim();
  if (FRAGMENT_EXEMPT_BRANCH_RE.test(normalizedBranch)) {
    return { ok: true, exempt: true, reason: 'release-branch', requiring: [], fragments: [], invalidAdded: [] };
  }
  const changed = [...new Set(changedFiles.map(toPosix).filter(Boolean))];
  const requiring = changed.filter(p => !isFragmentExemptPath(p));
  if (!requiring.length) {
    return { ok: true, exempt: true, reason: changed.length ? 'exempt-paths-only' : 'no-changes', requiring: [], fragments: [], invalidAdded: [] };
  }
  const added = [...new Set((addedFiles ?? changedFiles).map(toPosix).filter(Boolean))];
  const candidateFragments = added.filter(isFragmentPath);
  const invalidAdded = [];
  const fragments = [];
  for (const f of candidateFragments) {
    if (typeof hasEntry === 'function' && !hasEntry(f)) invalidAdded.push(f);
    else fragments.push(f);
  }
  if (!fragments.length) {
    return { ok: false, exempt: false, reason: 'missing-fragment', requiring, fragments: [], invalidAdded };
  }
  return { ok: true, exempt: false, reason: 'has-fragment', requiring, fragments, invalidAdded };
}

// 提取 squash 提交标题中的 PR 号（如 fix(x): y (#352) → ['352']）
export function extractPrNumbers(subject) {
  const nums = [];
  for (const m of String(subject || '').matchAll(PR_NUM_RE)) nums.push(m[1]);
  return nums;
}

// 判定发版覆盖检查中的单个提交是否豁免（复用 check-pr 的同一份 isFragmentExemptPath 单一权威；文件缺失/为空/含非白名单项均 fail-closed 不豁免）
function releaseCommitExemptReason(commit) {
  if (RELEASE_COMMIT_RE.test(commit.subject)) return 'release-commit';
  if (!Array.isArray(commit.files) || commit.files.some(f => typeof f !== 'string')) return null;
  const files = commit.files.map(toPosix).filter(Boolean);
  if (files.length > 0 && files.every(isFragmentExemptPath)) return 'exempt-paths-only';
  return null;
}

// Automated Git-History PR-Number Coverage Check（纯函数，严格弱序数字排序）
export function checkReleasePrCoverage(sectionBody, commits) {
  const body = String(sectionBody || '');
  const exemptCommits = [];
  const required = new Map();
  for (const c of commits) {
    const reason = releaseCommitExemptReason(c);
    if (reason) { exemptCommits.push({ sha: c.sha, subject: c.subject, reason }); continue; }
    for (const pr of extractPrNumbers(c.subject)) {
      if (!required.has(pr)) required.set(pr, { pr, sha: c.sha, subject: c.subject });
    }
  }
  const prList = [...required.keys()].sort((a, b) => (a === b ? 0 : Number(a) - Number(b)));
  const missing = prList
    .filter(pr => !new RegExp(`(?<!\\d)#${pr}(?!\\d)`).test(body))
    .map(pr => required.get(pr));
  return { ok: missing.length === 0, requiredPrs: prList, exemptCommits, missing, totalCommits: commits.length };
}

function commitChangedFiles(repo, sha) {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.quotepath=off', 'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '--root', '-z', sha], GIT_OPTS);
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean);
}

function runGit(repo, args) {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], GIT_OPTS);
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || `exit ${r.status}`).trim();
    throw new CliError(EXIT.CONTRACT, 'GIT_ERROR', `git ${args.join(' ')} 失败：${detail}`);
  }
  return r.stdout;
}

function fragmentHasEntryInRef(repo, headRef, posixPath) {
  const text = runGit(repo, ['show', `${headRef}:${posixPath}`]).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let inFence = false;
  for (const l of text.split('\n')) {
    if (/^```/.test(l)) { inFence = !inFence; continue; }
    if (!inFence && /^[-*] \S/.test(l)) return true;
  }
  return false;
}

function resolvePrevTag(repo, headRef, targetVersion) {
  const findTag = ref => {
    const r = spawnSync('git', ['-C', repo, 'describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', ref], GIT_OPTS);
    return !r.error && r.status === 0 ? r.stdout.trim() : null;
  };
  const first = findTag(headRef);
  if (!first) return null;
  if (targetVersion && normalizeVersion(first) === targetVersion) return findTag(`${first}^`);
  return first;
}

// '1.0' → '1.0.0'；'v2.1.0-rc.1' → '2.1.0-rc.1'；不合法 → null
export function normalizeVersion(v) {
  const m = SEMVER.exec(String(v).replace(/^v/, ''));
  if (!m) return null;
  return `${+m[1]}.${+m[2]}.${+(m[3] ?? 0)}${m[4] ? `-${m[4]}` : ''}`;
}
// 语义化版本比较（预发布号低于正式版，按点分段比较）
export function compareVersions(a, b) {
  const pa = SEMVER.exec(normalizeVersion(a)), pb = SEMVER.exec(normalizeVersion(b));
  for (let i = 1; i <= 3; i++) if (+pa[i] !== +pb[i]) return +pa[i] - +pb[i];
  if (!pa[4] || !pb[4]) return pa[4] ? -1 : pb[4] ? 1 : 0;
  const x = pa[4].split('.'), y = pb[4].split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i]);
    if (nx && ny && +x[i] !== +y[i]) return +x[i] - +y[i];
    if (nx !== ny) return nx ? -1 : 1;
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

const validDate = d => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) return false;
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return t.getUTCFullYear() === +m[1] && t.getUTCMonth() === +m[2] - 1 && t.getUTCDate() === +m[3];
};

// 解析 → { title, sections: [{label, version, date, yanked, line, body, types: {Added: n…}, entries}], links: {label: url}, errors, warnings }
export function parseChangelog(text) {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  const errors = [], warnings = [], sections = [], links = {};
  let title = null, cur = null, inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], n = i + 1;
    if (/^```/.test(l)) { inFence = !inFence; if (cur) cur.bodyLines.push(l); continue; }
    if (inFence) { if (cur) cur.bodyLines.push(l); continue; }
    let m;
    if ((m = /^\[([^\]]+)\]:\s*(\S+)\s*$/.exec(l))) { links[m[1].toLowerCase()] = m[2]; continue; }
    if (/^# /.test(l)) { if (title) errors.push(`第 ${n} 行：只能有一个一级标题`); else title = l.slice(2).trim(); continue; }
    if ((m = /^## (.*)$/.exec(l))) {
      const h = /^\[([^\]]+)\](?:\s+-\s+(\S+))?(\s+\[YANKED\])?\s*$/.exec(m[1].trim());
      if (!h) { errors.push(`第 ${n} 行：二级标题要写成「## [Unreleased]」或「## [X.Y.Z] - YYYY-MM-DD」，现在是「${m[1]}」`); cur = null; continue; }
      cur = { label: h[1], version: null, date: h[2] || null, yanked: !!h[3], line: n, bodyLines: [], types: {}, entries: 0, curType: null };
      if (/^unreleased$/i.test(h[1])) {
        if (sections.length) errors.push(`第 ${n} 行：[Unreleased] 必须是第一个二级标题`);
        if (h[2]) errors.push(`第 ${n} 行：[Unreleased] 不写日期`);
      } else {
        cur.version = normalizeVersion(h[1]);
        if (!cur.version) errors.push(`第 ${n} 行：「${h[1]}」不是语义化版本号（X.Y.Z）`);
        if (!h[2]) errors.push(`第 ${n} 行：版本 ${h[1]} 缺日期（写成 ## [${h[1]}] - YYYY-MM-DD）`);
        else if (!validDate(h[2])) errors.push(`第 ${n} 行：日期「${h[2]}」不是合法的 YYYY-MM-DD`);
      }
      sections.push(cur);
      continue;
    }
    if (!cur) continue;
    cur.bodyLines.push(l);
    if ((m = /^### (.*)$/.exec(l))) {
      const t = m[1].trim();
      if (!TYPES.includes(t)) errors.push(`第 ${n} 行：分类只能是 ${TYPES.join(' / ')}，现在是「${t}」`);
      else if (cur.types[t] !== undefined) errors.push(`第 ${n} 行：[${cur.label}] 里「${t}」出现了两次`);
      cur.curType = t; cur.types[t] = cur.types[t] ?? 0;
      continue;
    }
    if (/^[-*] \S/.test(l)) {
      if (!cur.curType) errors.push(`第 ${n} 行：条目要放在 ### 分类下面`);
      else { cur.types[cur.curType]++; cur.entries++; }
    }
  }
  if (inFence) errors.push('代码块没有闭合：缺收尾的 ```，后面的标题会被当成代码');
  if (!title) errors.push('缺一级标题（# 更新日志）');
  if (!sections.length || !/^unreleased$/i.test(sections[0].label)) errors.push('第一个二级标题必须是 ## [Unreleased]');
  const released = sections.filter(s => s.version);
  const seen = new Set();
  for (const s of released) {
    if (seen.has(s.version)) errors.push(`第 ${s.line} 行：版本 ${s.label} 重复`);
    seen.add(s.version);
    if (!s.entries) errors.push(`第 ${s.line} 行：已发布的版本 ${s.label} 没有任何条目`);
    for (const [t, c] of Object.entries(s.types)) if (!c) warnings.push(`第 ${s.line} 行：[${s.label}] 的「${t}」下没有条目`);
  }
  for (let i = 1; i < released.length; i++) {
    if (compareVersions(released[i - 1].version, released[i].version) <= 0) errors.push(`第 ${released[i].line} 行：版本要从新到旧排列（${released[i - 1].label} 应新于 ${released[i].label}）`);
    else if (released[i - 1].date && released[i].date && released[i - 1].date < released[i].date) warnings.push(`第 ${released[i].line} 行：${released[i - 1].label} 的日期早于更旧的 ${released[i].label}`);
  }
  for (const s of sections) if (!links[s.label.toLowerCase()]) warnings.push(`[${s.label}] 没有链接定义（文末写 [${s.label}]: <比较或发布页地址>）`);
  for (const s of sections) { s.body = s.bodyLines.join('\n').trim(); delete s.bodyLines; delete s.curType; }
  return { title, sections, links, errors, warnings };
}

// 读 changelog.d/ 的片段 → { fragments: [{file, type, text, entries}]（按文件名排序）, errors }；目录不存在算没有片段
export function readFragments(dir) {
  const fragments = [], errors = [];
  if (!fs.existsSync(dir)) return { fragments, errors };
  const kinds = TYPES.map(t => t.toLowerCase()).join(' / ');
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = ent.name;
    if (name.startsWith('.') || name === 'README.md') continue;
    if (ent.isDirectory()) { errors.push(`${name}：${FRAGMENT_DIR} 下不放子目录`); continue; }
    const m = FRAGMENT_NAME.exec(name);
    if (!m) { errors.push(`${name}：文件名要写成 <名字>.<分类>.md，分类是 ${kinds}，名字只用字母、数字、点、横线、下划线`); continue; }
    const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const own = [];
    let entries = 0, started = false, inFence = false;
    text.split('\n').forEach((l, i) => {
      if (/^```/.test(l)) { inFence = !inFence; return; }
      if (inFence) return;
      if (/^\[[^\]]+\]:\s*\S+\s*$/.test(l)) { own.push(`${name} 第 ${i + 1} 行：片段里不写链接定义，链接直接写在条目里`); started = true; return; }
      if (/^#{1,6} /.test(l)) { own.push(`${name} 第 ${i + 1} 行：片段里不写标题，分类由文件名决定`); started = true; return; }
      if (/^[-*] \S/.test(l)) entries++;
      else if (!started && l.trim()) own.push(`${name} 第 ${i + 1} 行：片段要以「- 」开头（一条条目）`);
      if (l.trim()) started = true;
    });
    if (inFence) own.push(`${name}：代码块没有闭合，缺收尾的 \`\`\``);
    if (!entries) own.push(`${name}：没有条目，写一行「- 改了什么，对作品或 agent 有什么影响」`);
    if (own.length) { errors.push(...own); continue; }
    fragments.push({ file: name, type: TYPES.find(t => t.toLowerCase() === m[1]), text: text.trim() + '\n', entries });
  }
  return { fragments, errors };
}

// 把片段并进 [Unreleased]：追加到对应分类末尾，缺的分类按 TYPES 顺序新建；只动 [Unreleased] 一段
export function mergeFragments(text, fragments) {
  if (!fragments.length) return text;
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const scan = () => {
    let u = -1, e = lines.length, inFence = false;
    const heads = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^```/.test(l)) { inFence = !inFence; continue; }
      if (inFence) continue;
      if (/^## /.test(l)) { if (u < 0 && /^## \[unreleased\]/i.test(l)) { u = i; continue; } if (u >= 0) { e = i; break; } }
      if (u < 0) continue;
      const m = /^### (.*)$/.exec(l);
      if (m) heads.push({ i, type: m[1].trim() });
    }
    if (u < 0) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_INVALID', '没有 ## [Unreleased]，片段无处可并');
    if (e === lines.length) {   // [Unreleased] 是最后一段：文末的链接定义不属于它
      let k = e;
      while (k - 1 > u && (!lines[k - 1].trim() || /^\[[^\]]+\]:\s*\S+\s*$/.test(lines[k - 1]))) k--;
      while (k < e && !lines[k].trim()) k++;
      e = k;
    }
    return { u, e, heads };
  };
  const put = (k, block) => {
    lines.splice(k, 0, ...block);
    const next = k + block.length;
    if (next < lines.length && lines[next].trim()) lines.splice(next, 0, '');
  };
  for (const type of TYPES) {
    const body = fragments.filter(f => f.type === type).flatMap(f => f.text.trimEnd().split('\n'));
    if (!body.length) continue;
    const { u, e, heads } = scan();
    const at = heads.findIndex(h => h.type === type);
    if (at >= 0) {
      let k = at + 1 < heads.length ? heads[at + 1].i : e;
      while (k - 1 > heads[at].i && !lines[k - 1].trim()) k--;
      put(k, body);
      continue;
    }
    const later = heads.find(h => TYPES.indexOf(h.type) > TYPES.indexOf(type));
    if (later) { put(later.i, [`### ${type}`, '', ...body, '']); continue; }
    let k = e;
    while (k - 1 > u && !lines[k - 1].trim()) k--;
    put(k, ['', `### ${type}`, '', ...body]);
  }
  return lines.join('\n');
}

// 发版：把 [Unreleased] 的全部内容挪到新的 ## [版本] - 日期 下（[Unreleased] 留空），文末比较链接跟着改
export function cutRelease(text, version, date) {
  const v = normalizeVersion(version);
  if (!v) throw new CliError(EXIT.USAGE, 'usage.bad-value', `版本「${version}」不是 X.Y.Z 或 X.Y.Z-预发布号`);
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const u = lines.findIndex(l => /^## \[unreleased\]/i.test(l));
  if (u < 0) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_INVALID', '没有 ## [Unreleased]，无从发版');
  lines.splice(u + 1, 0, '', `## [${v}] - ${date}`);
  const link = lines.findIndex(l => /^\[unreleased\]:\s*\S+\/compare\/\S+\.\.\.HEAD\s*$/i.test(l));
  if (link >= 0) {
    const [, base, prev] = /^\[[^\]]+\]:\s*(\S+)\/compare\/(\S+)\.\.\.HEAD/.exec(lines[link]);
    lines.splice(link, 1, `[Unreleased]: ${base}/compare/v${v}...HEAD`, `[${v}]: ${base}/compare/${prev}...v${v}`);
  }
  return lines.join('\n');
}

// 取某一版的 Release 说明正文
export function releaseNotes(parsed, { tag = null, unreleased = false, footer = '' } = {}) {
  let sec;
  if (unreleased) sec = parsed.sections.find(s => /^unreleased$/i.test(s.label));
  else {
    const v = normalizeVersion(tag);
    if (!v) throw new CliError(EXIT.USAGE, 'usage.bad-value', `标签「${tag}」不是 v<主>.<次>.<修订> 形式`, '例如 v2.0.0、v2.1.0-rc.1');
    sec = parsed.sections.find(s => s.version === v);
    if (!sec) {
      const have = parsed.sections.filter(s => s.version).map(s => s.label).join('、') || '无';
      throw new CliError(EXIT.CONTRACT, 'CHANGELOG_SECTION_MISSING', `CHANGELOG.md 里没有 ${tag} 对应的段落「## [${v}] - YYYY-MM-DD」（现有：${have}）`,
        '先把 [Unreleased] 里的条目移到新版本标题下、写上日期并提交，再打标签');
    }
  }
  if (!sec.body.trim()) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_EMPTY', `[${sec.label}] 段落是空的`, '写上本版的变更条目');
  const link = parsed.links[sec.label.toLowerCase()];
  const parts = [sec.body];
  if (link) parts.push(`完整变更：${link}`);
  if (footer.trim()) parts.push(footer.trim());
  return { section: sec, text: parts.join('\n\n') + '\n' };
}

const SPEC = {
  file: { type: 'string' }, package: { type: 'string' }, footer: { type: 'string' }, out: { type: 'string' },
  base: { type: 'string' }, head: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' },
  'prev-tag': { type: 'string' },
  unreleased: { type: 'bool' }, 'dry-run': { type: 'bool' }, json: { type: 'bool' }, report: { type: 'string' }, help: { type: 'bool', short: 'h' },
};
export const HELP = `北冥仓库 · 更新日志工具

用法：node tests/ci/changelog.mjs check [--file CHANGELOG.md] [--json]
      node tests/ci/changelog.mjs check-pr --base <ref> [--head <ref>] [--branch <name>] [--repo <dir>] [--json]
      node tests/ci/changelog.mjs check-release <版本或标签> [--prev-tag <tag>] [--head <ref>] [--file CHANGELOG.md] [--repo <dir>] [--json]
      node tests/ci/changelog.mjs notes <标签> [--file CHANGELOG.md] [--package package.json] [--footer 文件] [--out 文件] [--json]
      node tests/ci/changelog.mjs notes --unreleased [--out 文件]
      node tests/ci/changelog.mjs collect [--dry-run] [--file CHANGELOG.md] [--json]
      node tests/ci/changelog.mjs cut <版本> [--file CHANGELOG.md] [--json]

  check              校验结构（Keep a Changelog 1.1.0、语义化版本、从新到旧、分类关键字）与 changelog.d/ 的片段
  check-pr           PR 片段必红门禁：改动运行时/代码却未新增合规 changelog.d/<name>.<type>.md 片段时退出 4（放行 release/v* 分支与纯文档/纯测试/纯 changelog 白名单）
  check-release      发版 PR 号全覆盖门禁：核对 <prev-tag>..<head> 每个非豁免提交标题中的 (#NNN) 均出现在对应版本段落中（复用 check-pr 同一份白名单）
  collect            发版前把 changelog.d/ 的片段并进 [Unreleased] 对应分类并删掉片段；--dry-run 只打印合并结果
  notes <标签>       取出该版本的段落作为 Release 说明；v1.0 这类短标签按 1.0.0 匹配
  cut <版本>         发版：把 [Unreleased] 的内容挪到 ## [版本] - 今天 下，改文末比较链接（先 collect）
  --package <文件>   同时核对 package.json 的 version 与标签一致（发布时用）
  --footer <文件>    在说明末尾附加一段（例如上游署名区块）；文件不存在就报错
  --out <文件>       写到文件（默认打印到 stdout）
  --dry-run          collect 只预览，不写 CHANGELOG.md、不删片段
  --json             stdout 只输出一个 JSON 对象（附录 C2 信封）
  -h, --help         显示本说明

日常改动不直接改 CHANGELOG.md：在 changelog.d/ 新建 <名字>.<分类>.md（例如 changelog.d/feat-foo.added.md），写一条「- 」条目。

退出码：0 通过；2 用法错误；4 结构或片段不合规 / 缺片段 / 漏记 PR 号 / 找不到版本 / 与 package.json 不一致 / 文件不存在`;

export function main(argv = process.argv.slice(2)) {
  let opts;
  const warnings = [];
  const finish = (exitCode, extra = {}, error = null) => {
    const env = envelope({ exitCode, command: 'changelog', error, warnings, ...extra });
    if (opts?.json) process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    writeReport(opts?.report, env);
    if (error) process.stderr.write(`${error.message}${error.hint ? `\n${error.hint}` : ''}\n`);
    return exitCode;
  };
  try {
    opts = parseArgs(argv, SPEC, { positional: 2 });
    if (opts.help) { process.stdout.write(HELP + '\n'); return EXIT.OK; }
    const [cmd, tag] = opts._;
    if (!['check', 'check-pr', 'check-release', 'notes', 'collect', 'cut'].includes(cmd)) throw new CliError(EXIT.USAGE, cmd ? 'usage.unknown-command' : 'usage.missing-argument', cmd ? `不认识的子命令「${cmd}」` : '缺子命令', '用 check、check-pr、check-release、notes、collect 或 cut；--help 查看用法');
    if (cmd === 'cut' && !tag) throw new CliError(EXIT.USAGE, 'usage.missing-argument', 'cut 要给版本号，例如 cut 1.0.0-alpha.2');
    if (cmd === 'check-release' && !tag) throw new CliError(EXIT.USAGE, 'usage.missing-argument', 'check-release 要给版本号或标签，例如 check-release v2.2.2');
    if (cmd === 'check-pr' && tag) throw new CliError(EXIT.USAGE, 'usage.bad-value', `check-pr 不带位置参数（多了「${tag}」）`);
    if (cmd === 'check-pr' && !opts.base) throw new CliError(EXIT.USAGE, 'usage.missing-argument', 'check-pr 必须指定 --base <ref>');
    if (!['notes', 'cut', 'check-release'].includes(cmd) && tag) throw new CliError(EXIT.USAGE, 'usage.bad-value', `${cmd} 不带位置参数（多了「${tag}」）`);
    if (cmd !== 'collect' && opts['dry-run']) throw new CliError(EXIT.USAGE, 'usage.bad-value', '--dry-run 只用于 collect');
    if (cmd === 'notes' && !tag === !opts.unreleased) throw new CliError(EXIT.USAGE, 'usage.bad-value', 'notes 要给一个标签，或者 --unreleased（二选一）');
    const repo = path.resolve(opts.repo || ROOT);
    if (cmd === 'check-pr') {
      const head = opts.head || 'HEAD';
      const branch = opts.branch ?? (process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim());
      const changedFiles = runGit(repo, ['diff', '--name-only', '--no-renames', '-z', `${opts.base}...${head}`]).split('\0').filter(Boolean);
      const addedFiles = runGit(repo, ['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${opts.base}...${head}`]).split('\0').filter(Boolean);
      const res = checkPrFragments({ branch, changedFiles, addedFiles, hasEntry: f => fragmentHasEntryInRef(repo, head, f) });
      if (!res.ok) {
        const sample = res.requiring.slice(0, 8).join('、') + (res.requiring.length > 8 ? ` 等 ${res.requiring.length} 个文件` : '');
        const invalidNote = res.invalidAdded.length ? `；空或无条目的新增片段：${res.invalidAdded.join('、')}` : '';
        throw new CliError(EXIT.CONTRACT, 'CHANGELOG_FRAGMENT_MISSING', `PR 改动了运行时/代码（${sample}），但未新增合规的 ${FRAGMENT_DIR}/<name>.<type>.md 片段${invalidNote}`, `在 ${FRAGMENT_DIR}/ 新建 <名字>.<分类>.md 并写入「- 」条目（写法见 ${FRAGMENT_DIR}/README.md）`);
      }
      process.stderr.write(`  ✓ PR 片段门禁通过（${res.reason}${res.fragments.length ? `：${res.fragments.join('、')}` : ''}）\n`);
      return finish(EXIT.OK, { ...res, branch, base: opts.base, head });
    }
    const file = path.resolve(opts.file || path.join(repo, 'CHANGELOG.md'));
    const releaseRepo = opts.repo ? path.resolve(opts.repo) : (opts.file ? path.dirname(file) : ROOT);
    if (!fs.existsSync(file)) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_MISSING', `找不到 ${file}`, '仓库根目录应有 CHANGELOG.md（Keep a Changelog 格式）');
    const source = fs.readFileSync(file, 'utf8');
    let parsed = parseChangelog(source);
    warnings.push(...parsed.warnings);
    const versions = parsed.sections.filter(s => s.version).map(s => ({ version: s.version, date: s.date, entries: s.entries }));
    const unreleasedEntries = parsed.sections.find(s => /^unreleased$/i.test(s.label))?.entries ?? 0;
    if (parsed.errors.length) {
      for (const e of parsed.errors) process.stderr.write(`  ✗ ${e}\n`);
      throw new CliError(EXIT.CONTRACT, 'CHANGELOG_INVALID', `${path.basename(file)} 有 ${parsed.errors.length} 处结构问题`, '按上面列出的行号修改；格式见 https://keepachangelog.com/zh-CN/1.1.0/');
    }
    if (cmd === 'check-release') {
      const version = normalizeVersion(tag);
      if (!version) throw new CliError(EXIT.USAGE, 'usage.bad-value', `版本或标签「${tag}」不是合法语义化版本`);
      const section = parsed.sections.find(s => s.version === version);
      if (!section) {
        const have = parsed.sections.filter(s => s.version).map(s => s.label).join('、') || '无';
        throw new CliError(EXIT.CONTRACT, 'CHANGELOG_SECTION_MISSING', `${path.basename(file)} 里没有 ${tag} 对应的段落「## [${version}] - YYYY-MM-DD」（现有：${have}）`);
      }
      const head = opts.head || 'HEAD';
      const prevTag = opts['prev-tag'] || resolvePrevTag(releaseRepo, head, version);
      if (!prevTag) throw new CliError(EXIT.CONTRACT, 'PREV_TAG_MISSING', `找不到 ${head} 之前的版本标签（v*），无法校验 PR 号覆盖`, '确认已拉取完整标签（fetch-depth: 0）或显式传 --prev-tag <tag>');
      if (opts['prev-tag']) runGit(releaseRepo, ['rev-parse', '--verify', '--quiet', `refs/tags/${prevTag}`]);
      const rawLog = runGit(releaseRepo, ['log', '--no-merges', '--format=%H%x09%s', `${prevTag}..${head}`]);
      const commits = rawLog.split('\n').filter(Boolean).map(line => {
        const idx = line.indexOf('\t');
        const sha = line.slice(0, idx);
        const subject = line.slice(idx + 1);
        // 仅对含 (#NNN) 且非 release: 的提交查询变更文件列表；查询失败返回 null → fail-closed 要求登记 (#NNN)
        const files = !RELEASE_COMMIT_RE.test(subject) && extractPrNumbers(subject).length > 0
          ? commitChangedFiles(releaseRepo, sha)
          : undefined;
        if (files === null) warnings.push(`git diff-tree 查询提交 ${sha.slice(0, 9)} 变更文件失败，按 fail-closed 要求补记其 PR 号`);
        return { sha, subject, ...(files !== undefined ? { files } : {}) };
      });
      const cov = checkReleasePrCoverage(section.body, commits);
      if (!cov.ok) {
        for (const m of cov.missing) process.stderr.write(`  ✗ 漏记 #${m.pr}（${m.sha.slice(0, 9)} ${m.subject}）\n`);
        throw new CliError(EXIT.CONTRACT, 'CHANGELOG_PR_COVERAGE_MISSING', `## [${version}] 相对 ${prevTag} 漏记了 ${cov.missing.length}/${cov.requiredPrs.length} 个 PR：${cov.missing.map(m => `#${m.pr}`).join('、')}`, `在 ${path.basename(file)} 的 ## [${version}] 段落中补齐上述 (#NNN) / PR #NNN 条目`);
      }
      process.stderr.write(`  ✓ 发版 PR 覆盖门禁通过：${prevTag}..${head} 共 ${cov.totalCommits} 个提交、${cov.requiredPrs.length} 个 PR 全部出现在 [${version}]（豁免 ${cov.exemptCommits.length} 个）\n`);
      return finish(EXIT.OK, { version, prevTag, head, ...cov });
    }
    const fragDir = path.join(path.dirname(file), FRAGMENT_DIR);
    const { fragments, errors: fragErrors } = readFragments(fragDir);
    if (fragErrors.length) {
      for (const e of fragErrors) process.stderr.write(`  ✗ ${FRAGMENT_DIR}/${e}\n`);
      throw new CliError(EXIT.CONTRACT, 'CHANGELOG_FRAGMENT_INVALID', `${FRAGMENT_DIR}/ 有 ${fragErrors.length} 处问题`, `写法见 ${FRAGMENT_DIR}/README.md`);
    }
    const fragmentEntries = fragments.reduce((n, f) => n + f.entries, 0);
    if (cmd === 'check') {
      for (const w of parsed.warnings) process.stderr.write(`  ! ${w}\n`);
      process.stderr.write(`  ✓ ${path.basename(file)} 结构合规：${versions.length} 个已发布版本，[Unreleased] 有 ${unreleasedEntries + fragmentEntries} 条（其中 ${FRAGMENT_DIR}/ 的 ${fragments.length} 个片段 ${fragmentEntries} 条）\n`);
      return finish(EXIT.OK, { versions, unreleasedEntries: unreleasedEntries + fragmentEntries, fragments: fragments.length });
    }
    if (cmd === 'collect') {
      const merged = mergeFragments(source, fragments);
      const check = parseChangelog(merged);
      if (check.errors.length) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_INVALID', `并入片段后结构不合规：${check.errors[0]}`);
      const collected = fragments.map(f => f.file);
      if (opts['dry-run']) {
        if (!opts.json) process.stdout.write(merged);
        process.stderr.write(`  ✓ 预览：${collected.length} 个片段会并进 [Unreleased]，没有写文件\n`);
        return finish(EXIT.OK, { collected, dryRun: true, changelog: merged });
      }
      if (!collected.length) { process.stderr.write(`  ✓ ${FRAGMENT_DIR}/ 没有片段，不用合并\n`); return finish(EXIT.OK, { collected }); }
      fs.writeFileSync(file, merged);
      // shortcut: 先写 CHANGELOG 再删片段，删到一半失败时重跑会重复并入剩下的片段（不去重）；出现时手工删掉重复条目
      for (const f of collected) fs.rmSync(path.join(fragDir, f));
      process.stderr.write(`  ✓ ${collected.length} 个片段已并进 ${path.basename(file)} 的 [Unreleased] 并删除\n`);
      return finish(EXIT.OK, { collected, outputs: [{ path: file, sha256: crypto.createHash('sha256').update(merged).digest('hex'), kind: 'changelog' }] });
    }
    if (cmd === 'cut') {
      if (fragments.length) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_FRAGMENTS_LEFT', `${FRAGMENT_DIR}/ 还有 ${fragments.length} 个片段没并入`, '先跑 node tests/ci/changelog.mjs collect');
      const cut = cutRelease(source, tag, new Date().toISOString().slice(0, 10));
      const check = parseChangelog(cut);
      if (check.errors.length) throw new CliError(EXIT.CONTRACT, 'CHANGELOG_INVALID', `发版后结构不合规：${check.errors[0]}`);
      fs.writeFileSync(file, cut);
      process.stderr.write(`  ✓ [Unreleased] 已挪到 [${normalizeVersion(tag)}] 下\n`);
      return finish(EXIT.OK, { version: normalizeVersion(tag) });
    }
    if (opts.unreleased && fragments.length) parsed = parseChangelog(mergeFragments(source, fragments));
    // notes
    if (opts.package) {
      const pj = JSON.parse(fs.readFileSync(path.resolve(opts.package), 'utf8'));
      if (normalizeVersion(pj.version) !== normalizeVersion(tag)) {
        throw new CliError(EXIT.CONTRACT, 'VERSION_MISMATCH', `package.json 的 version 是 ${pj.version}，与标签 ${tag} 不一致`, `把 package.json 的 version 改成 ${normalizeVersion(tag)} 并提交，再在那个提交上打标签`);
      }
    }
    let footer = '';
    if (opts.footer) {
      if (!fs.existsSync(opts.footer)) throw new CliError(EXIT.CONTRACT, 'FOOTER_MISSING', `找不到 --footer 指定的 ${opts.footer}`);
      footer = fs.readFileSync(opts.footer, 'utf8');
    }
    const { section, text } = releaseNotes(parsed, { tag, unreleased: opts.unreleased, footer });
    const outputs = [];
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(path.resolve(opts.out), text);
      outputs.push({ path: opts.out, sha256: crypto.createHash('sha256').update(text).digest('hex'), kind: 'release-notes' });
      process.stderr.write(`  ✓ [${section.label}] 的说明已写到 ${opts.out}（${section.entries} 条）\n`);
    } else if (!opts.json) process.stdout.write(text);
    return finish(EXIT.OK, { outputs, version: section.version, date: section.date, notes: opts.json ? text : undefined });
  } catch (caught) {
    const e = caught instanceof CliError ? caught : new CliError(EXIT.FAIL, 'ERROR', caught.message);
    opts = opts || { json: argv.includes('--json') };
    return finish(e.exitCode, {}, e);
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
