// 用仓库源码和变异样本验证审批文件读取、filmId 对账和 URL 鉴权守卫。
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
  assert.deepEqual(checkSecurityBoundaries(), [], '真实 gateway.mjs / 工作台 image-loader.mjs 必须已满足 A/B 全部不变量');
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

test('反例 P1-1：必查函数缺失/改名时三个 analyzer 均 Fail-Closed 报 missing-guard-function', () => {
  assert.deepEqual(analyzeApprovalRead(parse('async function other() {}')), [{ rule: 'missing-guard-function', target: 'verifyApprovalFile', line: 1 }]);
  assert.deepEqual(analyzeFilmIdReconcile(parse('async function other() {}')), [{ rule: 'missing-guard-function', target: 'infer', line: 1 }]);
  assert.deepEqual(analyzeUrlBinding(parse('function other() {}')), [
    { rule: 'missing-guard-function', target: 'resolveProtectedUrl', line: 1 },
    { rule: 'missing-guard-function', target: 'bindImage', line: 1 },
  ]);
});

test('反例 P1-1：verifyApprovalFile 改为箭头函数并注入 readFile 分裂必须检出 A1', () => {
  const src = `const verifyApprovalFile = async (approvalsDir, approval, expectedFilmId, fsImpl) => {
  const resolvedDir = path.resolve(approvalsDir);
  const dirStat = await fsImpl.lstat(resolvedDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
  const filePath = path.join(resolvedDir, 'spend-x.json');
  const raw = await fsImpl.readFile(filePath, 'utf8');
  return JSON.parse(raw);
};`;
  const issues = analyzeApprovalRead(parse(src));
  assert.ok(issues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(issues));
});

test('反例 P1-1：infer 改为箭头函数并删 filmId 对账必须检出 B1', () => {
  const src = `const infer = async (request, opts = {}) => {
  const optFilmId = normalizeOptionalFilmId(opts.filmId);
  const reqFilmId = normalizeOptionalFilmId(request.filmId);
  return { ok: true };
};`;
  const issues = analyzeFilmIdReconcile(parse(src));
  assert.ok(issues.some(i => i.rule === 'B1-filmId-identity-split'), JSON.stringify(issues));
});

test('反例 P1-1：resolveProtectedUrl/bindImage 改为箭头函数并 fetchImpl(rawUrl) 必须检出 B2', () => {
  const src = `const resolveProtectedUrl = (rawUrl) => {
  const parsed = new URL(rawUrl, base);
  return parsed.origin === apiOrigin ? parsed.href : null;
};
const bindImage = (img, rawUrl) => {
  const targetUrl = resolveProtectedUrl(rawUrl);
  fetchImpl(rawUrl, {});
  return targetUrl;
};`;
  const issues = analyzeUrlBinding(parse(src));
  assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
});

test('反例 P1-2：父目录校验从 lstat 改成 stat 必须报 A3（来源追踪拒绝 *.stat）', () => {
  const src = APPROVAL_OK.replace('const dirStat = await fsImpl.lstat(resolvedDir);', 'const dirStat = await fsImpl.stat(resolvedDir);');
  const issues = analyzeApprovalRead(parse(src));
  assert.ok(issues.some(i => i.rule === 'A3-missing-parent-symlink-check'), JSON.stringify(issues));
});

test('反例 P1-2：fetchImpl(rawUrl.trim(), {}) 必须报 B2-url-source-split（白名单拒绝表达式）', () => {
  const src = URL_OK.replace('fetchImpl(targetUrl, {});', 'fetchImpl(rawUrl.trim(), {});');
  const issues = analyzeUrlBinding(parse(src));
  assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
});

test('反例 A2-来源：flags 声明含 O_NOFOLLOW 但未传入 open 必须报红（参数来源一致性）', () => {
  const src = APPROVAL_OK.replace(
    'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
    'const flags = O_RDONLY | O_NOFOLLOW;\n  const fh = await fsImpl.open(filePath, O_RDONLY);',
  );
  const issues = analyzeApprovalRead(parse(src));
  assert.ok(issues.some(i => i.rule === 'A2-missing-O_NOFOLLOW'), JSON.stringify(issues));
});

test('反例 B1-来源：reqFilmId 源自 opts.filmId 必须报 B1-filmId-source-mismatch（参数来源一致性）', () => {
  const src = INFER_OK.replace(
    'const reqFilmId = normalizeOptionalFilmId(request.filmId);',
    'const reqFilmId = normalizeOptionalFilmId(opts.filmId);',
  );
  const issues = analyzeFilmIdReconcile(parse(src));
  assert.ok(issues.some(i => i.rule === 'B1-filmId-source-mismatch'), JSON.stringify(issues));
});

// ── EXP-PR200-P2-1：A2 flags 绑定与 A1 fs.promises/解构 readFile 拦截 ──────────
test('正例 P2-1：fsConstants.O_NOFOLLOW 兜底表达式与 fs.promises.open 绑定通过规则 A', () => {
  const src = `
    import { constants as fsConstants } from 'node:fs';
    async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const resolvedDir = path.resolve(approvalsDir);
      const dirStat = await fsImpl.lstat(resolvedDir);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      const filePath = path.join(resolvedDir, 'spend-x.json');
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
      const fh = await fsImpl.promises.open(filePath, flags);
      const raw = await fh.readFile({ encoding: 'utf8' });
      return JSON.parse(raw);
    }`;
  assert.deepEqual(analyzeApprovalRead(parse(src)), []);
});

test('反例 P2-1(A2)：悬空 O_NOFOLLOW、注释或重赋值覆盖后未绑定至 open() flags 必须报 A2', () => {
  const variants = [
    // 1. 他处声明无关 O_NOFOLLOW + 注释，open 实际传 O_RDONLY
    `const O_NOFOLLOW = 0x20000;\n${APPROVAL_OK.replace(
      'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
      'const unused = O_NOFOLLOW; // O_NOFOLLOW\n  const fh = await fsImpl.open(filePath, O_RDONLY);',
    )}`,
    // 2. 先赋 O_NOFOLLOW，open 前被重赋值为 O_RDONLY
    APPROVAL_OK.replace(
      'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
      'let flags = O_RDONLY | O_NOFOLLOW;\n  flags = O_RDONLY;\n  const fh = await fsImpl.open(filePath, flags);',
    ),
    // 3. open 时为 O_RDONLY，open 之后才补赋值 O_NOFOLLOW
    APPROVAL_OK.replace(
      'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
      'let flags = O_RDONLY;\n  const fh = await fsImpl.open(filePath, flags);\n  flags = O_NOFOLLOW;',
    ),
    // 4. 多次 open 中第二次遗漏 O_NOFOLLOW
    APPROVAL_OK.replace(
      'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
      'const fh0 = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);\n  const fh = await fsImpl.open(filePath, O_RDONLY);',
    ),
  ];
  for (const src of variants) {
    const issues = analyzeApprovalRead(parse(src));
    assert.ok(issues.some(i => i.rule === 'A2-missing-O_NOFOLLOW'), JSON.stringify(issues));
  }
});

test('反例 P2-1(A1)：fs.promises.readFile 与解构导入/赋值 readFile 必须报 A1', () => {
  const variants = [
    // 1. fs.promises.readFile
    `import fs from 'node:fs';\n${APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'const raw = await fs.promises.readFile(filePath, \'utf8\');',
    )}`,
    // 2. const { readFile } = fs
    APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'const { readFile } = fsImpl;\n  const raw = await readFile(filePath, \'utf8\');',
    ),
    // 3. const { readFile } = fs.promises 与嵌套解构
    `import fs from 'node:fs';\n${APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'const { readFile } = fs.promises;\n  const raw = await readFile(filePath, \'utf8\');',
    )}`,
    // 4. import { readFile } from 'node:fs/promises'
    `import { readFile } from 'node:fs/promises';\n${APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'const raw = await readFile(filePath, \'utf8\');',
    )}`,
    // 5. import { readFile as rf } from 'fs/promises'
    `import { readFile as rf } from 'fs/promises';\n${APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'const raw = await rf(filePath, \'utf8\');',
    )}`,
  ];
  for (const src of variants) {
    const issues = analyzeApprovalRead(parse(src));
    assert.ok(issues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(issues));
  }
});

// ── EXP-PR200-P2-5：B1 伪来源校验与 B2 resolvedVars 重赋值覆写 ─────────────────
test('反例 P2-5(B1)：伪来源、错字段、内层同名遮蔽与检查后补赋必须报 B1-filmId-source-mismatch', () => {
  const variants = [
    INFER_OK.replace('opts.filmId', 'other.filmId'),
    INFER_OK.replace('opts.filmId', 'opts.otherField'),
    // 内层函数存在合法同名绑定，外层实为错误来源
    `async function infer(request, opts = {}) {
      const inner = () => { const optFilmId = opts.filmId; return optFilmId; };
      const optFilmId = other.filmId;
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId && reqFilmId && optFilmId !== reqFilmId) throw new Error('identity split');
      return { inner };
    }`,
    // 校验时还是错来源，校验完才重赋成 opts.filmId
    `async function infer(request, opts = {}) {
      let optFilmId = other.filmId;
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId && reqFilmId && optFilmId !== reqFilmId) throw new Error('identity split');
      optFilmId = normalizeOptionalFilmId(opts.filmId);
      return { ok: true };
    }`,
  ];
  for (const src of variants) {
    const issues = analyzeFilmIdReconcile(parse(src));
    assert.ok(issues.some(i => i.rule === 'B1-filmId-source-mismatch'), JSON.stringify(issues));
  }
});

test('反例 P2-5(B2)：resolvedVars 变量后续被重赋值为未校验值再使用必须报 B2-url-source-split', () => {
  const variants = [
    // 1. 顺序直接覆写
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      targetUrl = rawUrl;
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`,
    // 2. 分支条件覆写
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl, cond) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      if (cond) { targetUrl = rawUrl; }
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`,
    // 3. 异步回调捕获后被后续未校验赋值覆盖
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      Promise.resolve().then(() => fetchImpl(targetUrl, {}));
      targetUrl = rawUrl;
      return targetUrl;
    }`,
  ];
  for (const src of variants) {
    const issues = analyzeUrlBinding(parse(src));
    assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
  }
});

test('正例 P2-5(B2)：先未校验后重赋为 resolveProtectedUrl 返回值再同步调用 fetchImpl 通过', () => {
  const src = `
    function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = rawUrl;
      targetUrl = resolveProtectedUrl(rawUrl);
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`;
  assert.deepEqual(analyzeUrlBinding(parse(src)), []);
});

// ── EXP-PR200-P2-6：A3 父目录 lstat 目标与 open() 文件父目录绑定 ───────────────
test('正例 P2-6(A3)：lstat(path.dirname(filePath)) 绑定实际 open 文件父目录通过', () => {
  const src = `
    async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const filePath = path.join(path.resolve(approvalsDir), 'spend-x.json');
      const dirStat = await fsImpl.lstat(path.dirname(filePath));
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
      const raw = await fh.readFile({ encoding: 'utf8' });
      return JSON.parse(raw);
    }`;
  assert.deepEqual(analyzeApprovalRead(parse(src)), []);
});

test('反例 P2-6(A3)：lstat 查询无关 otherDir 或重赋值篡改父目录必须报 A3-missing-parent-symlink-check', () => {
  const variants = [
    // 1. lstat 目标改为无关 otherDir
    APPROVAL_OK.replace('const dirStat = await fsImpl.lstat(resolvedDir);', 'const dirStat = await fsImpl.lstat(otherDir);'),
    // 2. lstat 后重赋值 resolvedDir 再拼接 open
    APPROVAL_OK.replace(
      'const filePath = path.join(resolvedDir, \'spend-x.json\');',
      'let openDir = resolvedDir;\n  openDir = otherDir;\n  const filePath = path.join(openDir, \'spend-x.json\');',
    ),
    // 3. open 打开无关 otherFilePath
    APPROVAL_OK.replace('const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);', 'const fh = await fsImpl.open(otherFilePath, O_RDONLY | O_NOFOLLOW);'),
    // 4. 先 open 再 lstat
    `async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const resolvedDir = path.resolve(approvalsDir);
      const filePath = path.join(resolvedDir, 'spend-x.json');
      const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
      const dirStat = await fsImpl.lstat(resolvedDir);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      return await fh.readFile({ encoding: 'utf8' });
    }`,
  ];
  for (const src of variants) {
    const issues = analyzeApprovalRead(parse(src));
    assert.ok(issues.some(i => i.rule === 'A3-missing-parent-symlink-check'), JSON.stringify(issues));
  }
});

// ── EXP-PR200-P2-7：B1 差异比较必须控制拒绝分支且反向条件 === 极性正确 ──────────
test('正例 P2-7(B1)：布尔变量驱动拒绝、!(===) 与 === 反向 else/早退拒绝均通过', () => {
  const variants = [
    // 1. mismatch 变量控制 throw
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      const mismatch = optFilmId && reqFilmId && optFilmId !== reqFilmId;
      if (mismatch) throw new Error('identity split');
      return { ok: true };
    }`,
    // 2. !(optFilmId === reqFilmId) 拒绝
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId && reqFilmId && !(optFilmId === reqFilmId)) return { ok: false };
      return { ok: true };
    }`,
    // 3. === 反向条件在 else 拒绝
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (!optFilmId || !reqFilmId || optFilmId === reqFilmId) {
        return { ok: true };
      } else {
        throw new Error('identity split');
      }
    }`,
    // 4. === 早退 + 后续拒绝
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (!optFilmId || !reqFilmId || optFilmId === reqFilmId) return { ok: true };
      throw new Error('identity split');
    }`,
  ];
  for (const src of variants) {
    assert.deepEqual(analyzeFilmIdReconcile(parse(src)), [], src);
  }
});

test('反例 P2-7(B1)：仅存不等式不拒绝或 === 极性颠倒放行不一致必须报 B1-filmId-identity-split', () => {
  const variants = [
    // 1. 仅保存比较结果，无任何拒绝分支
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      const mismatch = optFilmId !== reqFilmId;
      return { ok: true, mismatch };
    }`,
    // 2. 分支内仅打日志或返回成功，未拒绝
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId && reqFilmId && optFilmId !== reqFilmId) { console.log('mismatch'); }
      return { ok: true };
    }`,
    // 3. 反向条件 === 极性颠倒（相等才报错、不等放行）
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId && reqFilmId && optFilmId === reqFilmId) { throw new Error('wrong polarity'); }
      return { ok: true };
    }`,
    // 4. !== 后置 else 报错（相等报错、不等放行）
    `async function infer(request, opts = {}) {
      const optFilmId = normalizeOptionalFilmId(opts.filmId);
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId !== reqFilmId) { return { ok: true }; } else { throw new Error('wrong polarity'); }
    }`,
  ];
  for (const src of variants) {
    const issues = analyzeFilmIdReconcile(parse(src));
    assert.ok(issues.some(i => i.rule === 'B1-filmId-identity-split'), JSON.stringify(issues));
  }
});

// ── PR #223 Codex 首轮 4 条审查意见定向回归 ───────────────────────────────────
test('Codex #4902909927：块内 const 遮蔽 fsImpl 不影响块外 A1 检测，且块内安全遮蔽不误报', () => {
  // 负例 1：块内 { const fsImpl = {}; } 退出块后恢复外层 fsImpl，外层 readFile 必报 A1
  const leakOuter = APPROVAL_OK.replace(
    'const raw = await fh.readFile({ encoding: \'utf8\' });',
    '{ const fsImpl = {}; }\n  const raw = await fsImpl.readFile(filePath, \'utf8\');',
  );
  const leakIssues = analyzeApprovalRead(parse(leakOuter));
  assert.ok(leakIssues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(leakIssues));

  // 负例 2：块内 var 声明仍遵循函数作用域，出块后别名 readFile 仍报 A1
  const varHoist = APPROVAL_OK.replace(
    'const raw = await fh.readFile({ encoding: \'utf8\' });',
    '{ var aliasFs = fsImpl; }\n  const raw = await aliasFs.readFile(filePath, \'utf8\');',
  );
  const varIssues = analyzeApprovalRead(parse(varHoist));
  assert.ok(varIssues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(varIssues));

  // 正例：块内安全遮蔽 { const fsImpl = {}; fsImpl.readFile(...); } 且块外走单句柄读取，0 误报
  const safeShadow = APPROVAL_OK.replace(
    'const resolvedDir = path.resolve(approvalsDir);',
    '{ const fsImpl = {}; fsImpl.readFile(filePath, \'utf8\'); }\n  const resolvedDir = path.resolve(approvalsDir);',
  );
  assert.deepEqual(analyzeApprovalRead(parse(safeShadow)), []);
});

test('Codex #4902909930：switch 局部 break 汇入续流而非函数终止，后续未校验 fetch 必报 B2', () => {
  const variants = [
    // 1. default: break; 后紧跟未校验 fetchImpl(rawUrl, {})
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      const targetUrl = resolveProtectedUrl(rawUrl);
      fetchImpl(targetUrl, {});
      switch (rawUrl) { default: break; }
      fetchImpl(rawUrl, {});
      return targetUrl;
    }`,
    // 2. 分支之一 break 前覆写 targetUrl，出 switch 后 fetchImpl(targetUrl, {}) 必报 B2
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl, mode) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      switch (mode) {
        case 'raw':
          targetUrl = rawUrl;
          break;
        default:
          break;
      }
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`,
    // 3. 分支内条件 if (cond) break; 仍可到达 switch 后续语句
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl, cond) {
      const targetUrl = resolveProtectedUrl(rawUrl);
      switch (rawUrl) {
        case 'a':
          if (cond) break;
          return targetUrl;
        default:
          throw new Error('bad');
      }
      fetchImpl(rawUrl, {});
      return targetUrl;
    }`,
  ];
  for (const src of variants) {
    const issues = analyzeUrlBinding(parse(src));
    assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
  }

  // 正例：所有可达分支真正 return / throw（无 break）时才视为函数终止，死代码不误报
  const allExitSrc = `
    function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      const targetUrl = resolveProtectedUrl(rawUrl);
      switch (rawUrl) {
        case 'ok':
          fetchImpl(targetUrl, {});
          return targetUrl;
        default:
          throw new Error('rejected');
      }
      fetchImpl(rawUrl, {});
    }`;
  assert.deepEqual(analyzeUrlBinding(parse(allExitSrc)), []);
});

test('Codex #4902909933：模块顶层绑定拥有独立版本 ID，提升 resolvedDir/filePath 至模块作用域 0 误报', () => {
  const hoistedSrc = `
    const resolvedDir = path.resolve(approvalsDir);
    const filePath = path.join(resolvedDir, 'spend-x.json');
    async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const dirStat = await fsImpl.lstat(resolvedDir);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      const stat = await fsImpl.lstat(filePath);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return { ok: false };
      const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
      const fdStat = await fh.stat();
      if (!fdStat.isFile()) return { ok: false };
      const raw = await fh.readFile({ encoding: 'utf8' });
      return { ok: true };
    }`;
  assert.deepEqual(analyzeApprovalRead(parse(hoistedSrc)), []);
});

test('Codex #4902909935：await Promise 链在后续赋值前完成时 0 误报，未 await 或先赋值后 await 仍报 B2', () => {
  // 正例：await 保证回调执行完毕后才执行 targetUrl = rawUrl
  const awaitedSafe = `
    function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    async function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      await Promise.resolve().then(() => fetchImpl(targetUrl, {}));
      targetUrl = rawUrl;
      return targetUrl;
    }`;
  assert.deepEqual(analyzeUrlBinding(parse(awaitedSafe)), []);

  // 负例：未 await 的 .then(...) 与先写后 await p 均必报 B2-url-source-split
  const unsafeVariants = [
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    async function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      Promise.resolve().then(() => fetchImpl(targetUrl, {}));
      targetUrl = rawUrl;
      return targetUrl;
    }`,
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    async function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      const p = Promise.resolve().then(() => fetchImpl(targetUrl, {}));
      targetUrl = rawUrl;
      await p;
      return targetUrl;
    }`,
  ];
  for (const src of unsafeVariants) {
    const issues = analyzeUrlBinding(parse(src));
    assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
  }
});

// ── PR #223 R1 5 条阻塞 P1 定向回归 ────────────────────────────────────────────
test('R1 P1-1：switch 无 break 的 case fallthrough 覆写穿透到后续 case/出 switch 必报 B2，块内 break 不污染外层', () => {
  const fallthroughVariants = [
    // 1. case 'a' 无 break 覆写 targetUrl = rawUrl 后穿透到 case 'b' 执行 fetchImpl
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl, mode) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      switch (mode) {
        case 'a':
          targetUrl = rawUrl;
        case 'b':
          fetchImpl(targetUrl, {});
          break;
      }
      return targetUrl;
    }`,
    // 2. case 'a' 无 break 覆写并穿透空 default 落出 switch 后执行 fetchImpl
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl, mode) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      switch (mode) {
        case 'a':
          targetUrl = rawUrl;
        default:
          break;
      }
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`,
  ];
  for (const src of fallthroughVariants) {
    const issues = analyzeUrlBinding(parse(src));
    assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
  }

  // 正例：case 内块级 const 遮蔽并 break，不污染外层已校验 targetUrl
  const safeShadowBreak = `
    function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl, mode) {
      const targetUrl = resolveProtectedUrl(rawUrl);
      switch (mode) {
        case 'a': {
          const targetUrl = rawUrl;
          break;
        }
        default:
          break;
      }
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`;
  assert.deepEqual(analyzeUrlBinding(parse(safeShadowBreak)), []);
});

test('R1 P1-2：fsImpl 自赋值不脱管，且 if/else 双分支不共享串扰状态', () => {
  // 1. fsImpl = fsImpl 与 readFile = readFile 自赋值后调用 readFile 必报 A1
  const selfAssignVariants = [
    APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'fsImpl = fsImpl;\n  const raw = await fsImpl.readFile(filePath, \'utf8\');',
    ),
    APPROVAL_OK.replace(
      'const raw = await fh.readFile({ encoding: \'utf8\' });',
      'let { readFile } = fsImpl;\n  readFile = readFile;\n  const raw = await readFile(filePath, \'utf8\');',
    ),
  ];
  for (const src of selfAssignVariants) {
    const issues = analyzeApprovalRead(parse(src));
    assert.ok(issues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(issues));
  }

  // 2. if 分支清空 fsImpl 不得串扰 else 分支导致 else 内 open 漏检 A2 或 readFile 漏检 A1
  const ifElseOpenLeak = APPROVAL_OK.replace(
    'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
    'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);\n  if (expectedFilmId) { fsImpl = {}; } else { await fsImpl.open(filePath, O_RDONLY); }',
  );
  const a2Issues = analyzeApprovalRead(parse(ifElseOpenLeak));
  assert.ok(a2Issues.some(i => i.rule === 'A2-missing-O_NOFOLLOW'), JSON.stringify(a2Issues));

  const ifElseReadLeak = APPROVAL_OK.replace(
    'const raw = await fh.readFile({ encoding: \'utf8\' });',
    'let raw;\n  if (expectedFilmId) { fsImpl = {}; } else { raw = await fsImpl.readFile(filePath, \'utf8\'); }',
  );
  const a1Issues = analyzeApprovalRead(parse(ifElseReadLeak));
  assert.ok(a1Issues.some(i => i.rule === 'A1-lstat-readFile-split'), JSON.stringify(a1Issues));
});

test('R1 P1-3：canonicalDirKey 对含不可解析子参的 path.resolve / path.dirname 返回 null，杜绝假碰撞通过 A3', () => {
  const variants = [
    // 1. path.resolve(unknownVar, 'sub') vs path.resolve(otherVar, 'sub')
    `async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const dirStat = await fsImpl.lstat(path.resolve(unknownVar, 'sub'));
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      const filePath = path.join(path.resolve(otherVar, 'sub'), 'spend-x.json');
      const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
      return await fh.readFile({ encoding: 'utf8' });
    }`,
    // 2. path.resolve(getDirA()) vs path.resolve(getDirB())
    `async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const dirStat = await fsImpl.lstat(path.resolve(getDirA()));
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      const filePath = path.join(path.resolve(getDirB()), 'spend-x.json');
      const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
      return await fh.readFile({ encoding: 'utf8' });
    }`,
    // 3. path.dirname(getDirA()) vs path.dirname(getDirB())
    `async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl) {
      const dirStat = await fsImpl.lstat(path.dirname(getDirA()));
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false };
      const filePath = path.join(path.dirname(getDirB()), 'spend-x.json');
      const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);
      return await fh.readFile({ encoding: 'utf8' });
    }`,
  ];
  for (const src of variants) {
    const issues = analyzeApprovalRead(parse(src));
    assert.ok(issues.some(i => i.rule === 'A3-missing-parent-symlink-check'), JSON.stringify(issues));
  }
});

test('R1 P1-4：复合赋值（operator !== "="）清除安全绑定，仅 A2 允许 flags |= O_NOFOLLOW', () => {
  // 1. B2：targetUrl ||= rawUrl 与 rawUrl 后 ||= resolveProtectedUrl 均必报 B2-url-source-split
  const b2Variants = [
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      targetUrl ||= rawUrl;
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`,
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = rawUrl;
      targetUrl ||= resolveProtectedUrl(rawUrl);
      fetchImpl(targetUrl, {});
      return targetUrl;
    }`,
  ];
  for (const src of b2Variants) {
    const issues = analyzeUrlBinding(parse(src));
    assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
  }

  // 2. A2：flags &= ~O_NOFOLLOW 与 flags ||= O_NOFOLLOW 必报 A2，而 flags |= O_NOFOLLOW 合法通过
  const a2BadVariants = [
    APPROVAL_OK.replace(
      'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
      'let flags = O_RDONLY | O_NOFOLLOW;\n  flags &= ~O_NOFOLLOW;\n  const fh = await fsImpl.open(filePath, flags);',
    ),
    APPROVAL_OK.replace(
      'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
      'let flags = O_RDONLY;\n  flags ||= O_NOFOLLOW;\n  const fh = await fsImpl.open(filePath, flags);',
    ),
  ];
  for (const src of a2BadVariants) {
    const issues = analyzeApprovalRead(parse(src));
    assert.ok(issues.some(i => i.rule === 'A2-missing-O_NOFOLLOW'), JSON.stringify(issues));
  }

  const a2BitwiseOrOk = APPROVAL_OK.replace(
    'const fh = await fsImpl.open(filePath, O_RDONLY | O_NOFOLLOW);',
    'let flags = O_RDONLY;\n  flags |= O_NOFOLLOW;\n  const fh = await fsImpl.open(filePath, flags);',
  );
  assert.deepEqual(analyzeApprovalRead(parse(a2BitwiseOrOk)), []);

  // 3. B1：optFilmId ||= other 必报 B1
  const b1CompoundSrc = `
    async function infer(request, opts = {}) {
      let optFilmId = normalizeOptionalFilmId(opts.filmId);
      optFilmId ||= other;
      const reqFilmId = normalizeOptionalFilmId(request.filmId);
      if (optFilmId && reqFilmId && optFilmId !== reqFilmId) { throw new Error('identity split'); }
      return { ok: true };
    }`;
  const b1Issues = analyzeFilmIdReconcile(parse(b1CompoundSrc));
  assert.ok(b1Issues.some(i => i.rule === 'B1-filmId-identity-split'), JSON.stringify(b1Issues));
});

test('R1 P1-5：try 块内赋值在进入 catch / finally 前失效，绝不沿用 try 前安全绑定漏报 B2', () => {
  const tryVariants = [
    // 1. try 中改写 targetUrl 后抛异常进入 catch，catch 内 fetchImpl 必报 B2
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      try {
        targetUrl = rawUrl;
        mayThrow();
      } catch {
        fetchImpl(targetUrl, {});
      }
      return targetUrl;
    }`,
    // 2. try 中改写 targetUrl 进入 finally，finally 内 fetchImpl 必报 B2
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      try {
        targetUrl = rawUrl;
      } finally {
        fetchImpl(targetUrl, {});
      }
      return targetUrl;
    }`,
    // 3. try 中改写并提前 return，finally 内 fetchImpl 仍必报 B2
    `function resolveProtectedUrl(rawUrl) {
      const parsed = new URL(rawUrl, base);
      return parsed.origin === apiOrigin ? parsed.href : null;
    }
    function bindImage(img, rawUrl) {
      let targetUrl = resolveProtectedUrl(rawUrl);
      try {
        targetUrl = rawUrl;
        return targetUrl;
      } finally {
        fetchImpl(targetUrl, {});
      }
    }`,
  ];
  for (const src of tryVariants) {
    const issues = analyzeUrlBinding(parse(src));
    assert.ok(issues.some(i => i.rule === 'B2-url-source-split'), JSON.stringify(issues));
  }
});
