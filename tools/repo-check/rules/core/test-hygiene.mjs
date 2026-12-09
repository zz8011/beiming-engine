// core.test-hygiene（T-001）：禁止新增审轮/审计命名测试文件（只减不增基线）。
// 既有存量登记在 tools/repo-check/rules/core/test-hygiene-baseline.json；
// 新增匹配文件或基线存在已删除的过期条目均报错。
import { isArchive } from './_shared.mjs';

export const BASELINE_FILE = 'tools/repo-check/rules/core/test-hygiene-baseline.json';
export const AUDIT_TEST_NAME_RE = /(?:^|\/)(?:[abmtvo]\d+[-_a-z0-9]*\.test\.|.*-audit[^/]*\.test\.)/;
const SKIP_PREFIXES = ['node_modules/', 'out/', '.venv/', '.git/', 'target/'];

function loadBaseline(ctx) {
  if (!ctx.exists(BASELINE_FILE)) return { ok: true, files: new Set() };
  let parsed;
  try {
    parsed = ctx.readJson(BASELINE_FILE);
  } catch (err) {
    return { ok: false, error: `无法解析 ${BASELINE_FILE}：${err.message}` };
  }
  if (!Array.isArray(parsed?.files) || parsed.files.some(item => typeof item !== 'string' || !item)) {
    return { ok: false, error: `${BASELINE_FILE} 缺少合法的 files 字符串数组` };
  }
  return { ok: true, files: new Set(parsed.files) };
}

export default {
  id: 'core.test-hygiene',
  title: 'T-001 测试命名卫生：禁止新增审轮/审计命名测试且冻结基线只减不增',
  run(ctx) {
    const baseline = loadBaseline(ctx);
    if (!baseline.ok) {
      return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: '修正 test-hygiene-baseline.json 格式' }];
    }

    const allFiles = ctx.memo('test-hygiene:all-files', () => ctx.walk('.'));
    const matched = new Set();
    for (const rel of allFiles) {
      if (isArchive(rel) || SKIP_PREFIXES.some(pre => rel.startsWith(pre))) continue;
      if (AUDIT_TEST_NAME_RE.test(rel)) matched.add(rel);
    }

    const out = [];
    for (const rel of [...matched].sort()) {
      if (!baseline.files.has(rel)) {
        out.push({
          level: 'error',
          file: rel,
          message: `违反 T-001 测试命名规范：新增审轮或审计命名测试 ${rel}`,
          hint: '请改用能力语义命名（如 capability-name.test.mjs），不要沿用审轮/审计前缀或后缀',
          excerpt: rel,
        });
      }
    }

    for (const rel of [...baseline.files].sort()) {
      if (!matched.has(rel)) {
        out.push({
          level: 'error',
          file: BASELINE_FILE,
          message: `T-001 冻结基线包含过期条目 ${rel}（仓库中已不存在）`,
          hint: `从 ${BASELINE_FILE} 中删除 ${rel} 以落实只减不增`,
          excerpt: rel,
        });
      }
    }

    if (!out.length) {
      out.push({
        level: 'info',
        message: `T-001 基线锁定 ${baseline.files.size} 个存量审轮/审计测试文件，0 新增，0 过期`,
      });
    }
    return out;
  },
};
