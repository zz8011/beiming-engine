// 2B-3 安全边界守卫的正反变异单测（PR #136/#137 复发根因）。
// 正例：真实主干 core/api/infer/gateway.mjs 与 core/api/workbench/app.mjs 必须零问题。
// 反例：注入五类失步片段（lstat+readFile 分裂 / 缺 O_NOFOLLOW / 缺父目录软链检查 / filmId 分裂 / URL 分裂）全部精确报红。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import { analyzeApprovalRead, analyzeFilmIdReconcile, analyzeUrlBinding, checkSecurityBoundaries } from './security-boundaries.mjs';

const parse = src => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

const APPROVAL_OK = `
async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
  const resolvedDir = path.resolve(approvalsDir);
  const dirStat = await fsImpl.lstat(resolvedDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
  const filePath = path.join(resolvedDir, 'spend-x.json');
  const stat = await fsImpl.lstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return { ok: false };
  const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
  const fdStat = await fh.stat();
  if (!fdStat.isFile()) return { ok: false };
  const raw = await fh.readFile({ encoding: 'utf8' });
  return { ok: true };
}`;

test('正例：真实主干安全边界扫描零问题', () => {
  assert.deepEqual(checkSecurityBoundaries(), [], '真实 gateway.mjs / app.mjs 必须已满足 A/B 全部不变量');
});

test('正例：合成的最小安全边界读取通过规则 A', () => {
  assert.deepEqual(analyzeApprovalRead(parse(APPROVAL_OK)), []);
});

test('反例 A1：lstat 后另行 fsImpl.readFile(path) 的分裂模式必须报红', () => {
  const src = APPROVAL_OK.replace('const raw = await fh.readFile({ encoding: \'utf8\' });', 'const raw = await fsImpl.readFile(filePath, \'utf8\');');
  const issues = analyzeApprovalRead(parse(src));
  assert.ok(issues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(issues));
});

test('反例 A2：打开句柄缺 O_NOFOLLOW 必须报红', () => {
  const src = APPROVAL_OK.replace('O_RDONLY | O_NOFOLLOW', 'O_RDONLY');
  const issues = analyzeApprovalRead(parse(src));
  assert.ok(issues.some(i => i.rule === 'A2-missing-O_NOFOLLOW'), JSON.stringify(issues));
});

test('反例 A3：缺父目录软链检查必须报红', () => {
  const src = APPROVAL_OK.replace('dirStat.isSymbolicLink() || ', '');
  const issues = analyzeApprovalRead(parse(src));
  assert.ok(issues.some(i => i.rule === 'A3-missing-parent-symlink-check'), JSON.stringify(issues));
});

const INFER_OK = `
async function infer(request, opts = {}) {
  const optFilmId = normalizeOptionalFilmId(opts.filmId);
  const reqFilmId = normalizeOptionalFilmId(request.filmId);
  if (optFilmId && reqFilmId && optFilmId !== reqFilmId) { throw new Error('identity split'); }
  return { ok: true };
}`;

test('反例 B1：opts.filmId 与 request.filmId 缺对账必须报红', () => {
  const issues = analyzeFilmIdReconcile(parse(INFER_OK.replace('if (optFilmId && reqFilmId && optFilmId !== reqFilmId) { throw new Error(\'identity split\'); }\n', '')));
  assert.ok(issues.some(i => i.rule === 'B1-filmId-identity-split'), JSON.stringify(issues));
});

test('正例 B1：infer 的 filmId 对账存在时通过', () => {
  assert.deepEqual(analyzeFilmIdReconcile(parse(INFER_OK)), []);
});

const URL_OK = `
function resolveProtectedUrl(rawUrl) {
  const parsed = new URL(rawUrl, base);
  return parsed.origin === apiOrigin ? parsed.href : null;
}
function bindImage(img, rawUrl) {
  const targetUrl = resolveProtectedUrl(rawUrl);
  fetchImpl(targetUrl, {});
  return targetUrl;
}`;

test('正例 B2：校验源与 fetch 源同源绑定时通过', () => {
  assert.deepEqual(analyzeUrlBinding(parse(URL_OK)), []);
});

test('反例 B2：fetch 回退到未校验的 rawUrl 必须报红（URL 分裂）', () => {
  const src = URL_OK.replace('fetchImpl(targetUrl, {});', 'fetchImpl(rawUrl, {});');
  const issues = analyzeUrlBinding(parse(src));
  assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
});

test('反例 B2：缺同源 origin 校验必须报红', () => {
  const src = URL_OK.replace('parsed.origin === apiOrigin ? parsed.href : null', 'parsed.href');
  const issues = analyzeUrlBinding(parse(src));
  assert.ok(issues.some(i => i.rule === 'B2-missing-origin-check'), JSON.stringify(issues));
});
