#!/usr/bin/env node
// CI 路径分类器：判定 PR 变更的路径分层触发策略。
// 1) docs_or_site_only / pure_backend_only / run_render：
//    - 仅在严格命中纯文档（含根目录 AGENTS.md / README.md / changelog.d/*.md 等）/ 作品站白名单时输出 docs_or_site_only=true、run_render=false，
//      跳过重型 unit-node24 / render / env-smoke-matrix / windows-paths-matrix；
//    - 仅在直接 PR 的全部改动均落在纯 Node 非渲染后端逻辑域（目前仅 tests/chaos/、tests/invariants/，可混入纯文档白名单，
//      零触及 engine/、beiming/、packages/、tools/baseline/、public/、docs/style-baselines/、.github/、package*.json 等）时输出
//      docs_or_site_only=false、pure_backend_only=true、run_render=false（跳过整个 render 矩阵），仍完整保留 check + unit-matrix + unit-node24 + 对应 windows-paths 分片；
//      注：core/jobs/ 被 core/api/（含 FFmpeg 媒体链路，属于 render (tests-rest-b)）直接导入，因此不纳入纯 Node 非渲染后端白名单；
//    - 空变更或任意越界代码/契约/测试/工作流/基线/权利目录一律 fail-closed（run_render=true）。
// 2) run_windows：当且仅当全部变更路径均落入非跨平台文档/许可/作品站静态资源/样式元数据/案例说明白名单，且不触及任何代码、
//    脚本、构建、依赖、测试、工作流或跨平台敏感入口时输出 run_windows=false，跳过 9 路 Windows Server 2025 矩阵（必需汇总门
//    windows-paths 仍正常执行并打印跳过原因退出 0）；其余任何路径或空变更一律 fail-closed（run_windows=true）。
// 3) run_rust：当且仅当全部变更路径都不触及 Rust 内核、工具链、工作流与过滤/汇总门脚本时输出 run_rust=false，跳过 rust (core-render) 的冷编译
//    （必需汇总门 rust-gate 仍正常执行并打印跳过原因退出 0）；命中以下任一敏感路径即 fail-closed（run_rust=true）：
//    目录前缀 beiming/sources/core/path/、beiming/sources/core/shaders/、.github/workflows/ 及任意层级的 .cargo/；
//    精确路径 beiming/sources/core/node-caps.json、tests/ci/ci-filter.mjs 与 tests/ci/gate-legs.mjs（判定口径本身）；
//    任意位置的文件名 *.rs / Cargo.toml / Cargo.lock / Cargo-*.lock / rust-toolchain / rust-toolchain.toml（均不区分大小写）。
//    其余任何合法仓内路径（JS/TS/MJS/Python/测试/样式/文档等全部非 Rust 路径）一律可跳过；空变更、读不到目标树、大小写冲突、--full 一律 fail-closed（run_rust=true）。
// 4) is_draft：仅直接 pull_request 且显式传入 --draft（且未设 CI_FULL_ONLY=true、非空变更、未读树失败）时输出 is_draft=true；
//    Draft PR 迭代期仅跑托管 check + unit (Node 22) + unit-node24，延后重型 render / windows / env-smoke / rust / blender（0 自托管槽位）；
//    且被 Draft 延后的汇总门（smoke-render / windows-paths / env-smoke / rust-gate）在 ci.yml 中显式 exit 1 绝不伪造绿灯，转为 Ready for review 后由 ready_for_review 事件自动触发完整门禁。
// 5) plan：unit-matrix、render、windows-paths-matrix 三个矩阵各跑哪几路（分片表与分流规则见 tests/ci/shards.mjs），输出成一行 plan=<JSON>：
//    只改测试文件、或只改可分流区域里的代码文件时只跑受影响的分片（传入 --tia 时对 core/* 启用静态文件级依赖图收窄，零静态引用/删文件/构建失败一律 Fail-Closed 回落目录级），
//    其余任何路径、空变更、读不到目标树一律全量（fail-closed）；--full 不读标准输入，直接给全量计划（push main、workflow_call、手动触发，或仓库变量 CI_FULL_ONLY=true）。
//   git diff -z --name-only --no-renames <base>...<head> | node tests/ci/ci-filter.mjs --null --tree-ref HEAD --tia >> "$GITHUB_OUTPUT"
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BEIMING_PARTS,
  DIR_SCAN_ALWAYS_DOMAINS,
  DISCOVERED_TEST_RE,
  ROUTABLE,
  TEST_ALWAYS_FULL_RE,
  TESTS_READ_BY_OTHERS,
  beimingHalf,
  cleanPosixPath,
  domainOf,
  hasWindowsIncompatibleSegment,
  isEnvSmokeMacosSensitivePath,
  isGoldenPixelPath,
  isSmokePath,
  normalizeRepoPath,
  planCi,
  planEnvSmokeMacos,
} from './shards.mjs';
import { buildTiaGraph } from './tia-graph.mjs';

export { DISCOVERED_TEST_RE, hasWindowsIncompatibleSegment, isEnvSmokeMacosSensitivePath, planEnvSmokeMacos };

export const ROOT_PURE_DOCS = new Set([
  'AGENTS.md',
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
]);

// Windows CI 安全跳过白名单中的根目录纯文档、许可与 REUSE 元数据文件（不含 package*.json / Cargo.* / .gitattributes / 锁文件）
export const ROOT_WINDOWS_SKIPPABLE = new Set([
  ...ROOT_PURE_DOCS,
  'README.en.md',
  'THIRD-PARTY.md',
  'LICENSE',
  'REUSE.toml',
]);

// 案例库中仅含纯说明文字的文档（不触及 catalog.json / entries / source / vendor 等数据或脚本）
export const CASES_WINDOWS_SKIPPABLE = new Set([
  'cases/README.md',
  'cases/NOTICES.md',
  'cases/INDEX.md',
]);

// docs/ 下被基线、授权合规或测试强依赖的目录：大小写不敏感排除，一律保守归入全量渲染 CI
export const DOCS_EXCLUDED_PREFIXES = [
  'docs/style-baselines/',
  'docs/rights/',
];

// 可分流区域里只有代码文件按依赖分流；同目录下的配置、数据、字体等其余文件改了一律全量。被别的域的测试当数据读的测试文件（清单在 shards.mjs）同样全量
const ROUTABLE_CODE_RE = /\.(?:mjs|js|cjs|py)$/i;
const ROUTABLE_AREAS = Object.keys(ROUTABLE).sort((a, b) => b.length - a.length);
const CHANGELOG_FRAGMENT_RE = /^changelog\.d\/[^/]+\.md$/;
const ISSUE_TEMPLATE_RE = /^\.github\/ISSUE_TEMPLATE\/[^/]+\.(?:md|ya?ml)$/;
const LICENSE_TEXT_RE = /^(?:LICENSES|cases\/licenses)\/[^/]+\.(?:txt|md)$/;

// 绝不允许跳过 Windows CI 的代码、脚本、构建与锁文件扩展名（大小写不敏感）
const WINDOWS_CODE_OR_SCRIPT_EXT_RE =
  /\.(?:ps1|psm1|psd1|cmd|bat|sh|bash|zsh|py|pyw|rs|mjs|js|cjs|ts|tsx|jsx|c|cc|cpp|h|hpp|wgsl|glsl|toml|lock)$/i;

// 作品站静态前端资源安全扩展名（允许浏览器端 .js，拒绝 .mjs/.cjs/.ts/.py/.rs/.ps1/.cmd/.bat/.sh 及 site/dev/）
const SITE_STATIC_SAFE_EXT_RE =
  /\.(?:html?|css|js|json|md|txt|svg|png|jpe?g|webp|gif|ico|woff2?)$/i;

// docs/** 与 routes/directing/** 下允许跳过 Windows CI 的纯文档、样式元数据与静态图扩展名
const DOC_OR_META_SAFE_EXT_RE =
  /\.(?:md|txt|json|ya?ml|svg|png|jpe?g|webp|gif|pdf)$/i;

// 任意目录下均不得跳过 CI 的构建、依赖与换行配置文件名（大小写不敏感）
const BUILD_OR_DEP_BASENAME_RE =
  /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|yarn\.lock|tsconfig[^/]*\.json|jsconfig[^/]*\.json|cargo\.(?:toml|lock)|pyproject\.toml|requirements[^/]*\.txt|cmake(?:user)?presets\.json|cmakelists\.txt|dockerfile(?:\.[^/]+)?|\.gitattributes)$/i;

export function findCaseCollisions(changedPaths, treePaths = null, { gitNull = false } = {}) {
  const filesByLower = new Map();
  const dirsByLower = new Map();
  const addToIndex = (raw, opts) => {
    const parsed = cleanPosixPath(raw, opts);
    if (!parsed) return null;
    const { p, segs } = parsed;
    const lp = p.toLowerCase();
    if (!filesByLower.has(lp)) filesByLower.set(lp, new Set());
    filesByLower.get(lp).add(p);
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      const ld = dir.toLowerCase();
      if (!dirsByLower.has(ld)) dirsByLower.set(ld, new Set());
      dirsByLower.get(ld).add(dir);
    }
    return parsed;
  };

  if (Array.isArray(treePaths)) {
    for (const raw of treePaths) addToIndex(raw, { gitNull });
  }
  const parsedChanged = [];
  for (const raw of changedPaths) {
    const parsed = cleanPosixPath(raw, { gitNull });
    if (parsed) parsedChanged.push({ raw, ...parsed });
  }
  if (!Array.isArray(treePaths)) {
    for (const item of parsedChanged) addToIndex(item.p, { gitNull: true });
  }

  const collisions = [];
  const seen = new Set();
  const record = (changed, detail) => {
    const key = `${changed}\0${detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    collisions.push({ path: changed, detail });
  };

  for (const { raw, p, segs } of parsedChanged) {
    const lp = p.toLowerCase();
    const sameFiles = filesByLower.get(lp);
    if (sameFiles) {
      for (const other of sameFiles) {
        if (other !== p) record(raw, `${p} 与 ${other} 大小写折叠后重名`);
      }
    }
    const sameDirs = dirsByLower.get(lp);
    if (sameDirs) {
      for (const dir of sameDirs) {
        record(raw, `文件 ${p} 与目录 ${dir}/ 大小写折叠冲突`);
      }
    }
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      const ld = dir.toLowerCase();
      const hitFiles = filesByLower.get(ld);
      if (hitFiles) {
        for (const f of hitFiles) {
          record(raw, `父目录 ${dir}/ 与文件 ${f} 大小写折叠冲突`);
        }
      }
      const hitDirs = dirsByLower.get(ld);
      if (hitDirs) {
        for (const otherDir of hitDirs) {
          if (otherDir !== dir) record(raw, `父目录 ${dir}/ 与目录 ${otherDir}/ 大小写不一致`);
        }
      }
    }
  }
  return collisions;
}

export function isPureDocOrSitePath(raw, { gitNull = false } = {}) {
  const p = normalizeRepoPath(raw, { gitNull });
  if (!p) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (BUILD_OR_DEP_BASENAME_RE.test(base)) return false;

  if (ROOT_PURE_DOCS.has(p)) return true;
  if (CHANGELOG_FRAGMENT_RE.test(p)) return true;
  if (p === '.github/pull_request_template.md') return true;
  if (ISSUE_TEMPLATE_RE.test(p)) return true;
  if (p.startsWith('site/')) return !DISCOVERED_TEST_RE.test(p);
  if (p.startsWith('docs/') && p.endsWith('.md')) {
    const lower = p.toLowerCase();
    return !DOCS_EXCLUDED_PREFIXES.some(pre => lower.startsWith(pre));
  }
  return false;
}

export function isWindowsSkippablePath(raw, { gitNull = false } = {}) {
  const p = normalizeRepoPath(raw, { gitNull });
  if (!p) return false;
  if (DISCOVERED_TEST_RE.test(p)) return false;

  const base = p.slice(p.lastIndexOf('/') + 1);
  if (BUILD_OR_DEP_BASENAME_RE.test(base)) return false;

  if (ROOT_WINDOWS_SKIPPABLE.has(p)) return true;
  if (CHANGELOG_FRAGMENT_RE.test(p)) return true;
  if (p === '.github/pull_request_template.md') return true;
  if (ISSUE_TEMPLATE_RE.test(p)) return true;
  if (LICENSE_TEXT_RE.test(p)) return true;
  if (CASES_WINDOWS_SKIPPABLE.has(p)) return true;

  if (p.startsWith('site/')) {
    if (p.toLowerCase().startsWith('site/dev/')) return false;
    return SITE_STATIC_SAFE_EXT_RE.test(p);
  }

  if (WINDOWS_CODE_OR_SCRIPT_EXT_RE.test(p)) return false;

  if (p.startsWith('docs/')) return DOC_OR_META_SAFE_EXT_RE.test(p);
  if (p.startsWith('routes/directing/')) return DOC_OR_META_SAFE_EXT_RE.test(p);

  return false;
}

// 触及 Rust 内核编译的路径（命中任一条即强制 run_rust=true，Fail-Closed）：内核目录整目录、任何 .rs / Cargo.toml / Cargo.lock / Cargo-*.lock /
// rust-toolchain、任意层级的 .cargo/ 配置（含 Cargo 向上查找目录）、核心着色器资产与节点能力清单、全部工作流（rust job 的定义可能在任何工作流里被改动），
// 以及过滤与汇总门脚本自身（改了它们就等于改了判定口径）
const RUST_SENSITIVE_BASENAME_RE = /(?:^|\/)(?:[^/]*\.rs|cargo\.toml|cargo(?:-[^/]*)?\.lock|rust-toolchain(?:\.toml)?)$/i;
const RUST_SENSITIVE_CARGO_RE = /(?:^|\/)\.cargo\//i;
const RUST_SENSITIVE_PREFIXES = ['beiming/sources/core/path/', 'beiming/sources/core/shaders/', '.github/workflows/'];
const RUST_SENSITIVE_EXACT = ['tests/ci/ci-filter.mjs', 'tests/ci/gate-legs.mjs', 'beiming/sources/core/node-caps.json'];
// 其余任何合法仓内路径（JS/TS/MJS/Python/测试/样式/文档等非 Rust 路径）都返回 true：直接 PR 只改这些路径时输出 run_rust=false，
// 跳过 rust (core-render) 的冷编译，由 rust-gate 汇总门按路径过滤放行；空/非法路径一律 false（Fail-Closed）。
export function isRustSkippablePath(raw, { gitNull = false } = {}) {
  const p = normalizeRepoPath(raw, { gitNull });
  if (!p) return false;
  const lower = p.toLowerCase();
  if (RUST_SENSITIVE_PREFIXES.some(pre => lower.startsWith(pre))) return false;
  if (RUST_SENSITIVE_CARGO_RE.test(p)) return false;
  if (RUST_SENSITIVE_EXACT.includes(lower)) return false;
  if (RUST_SENSITIVE_BASENAME_RE.test(p)) return false;
  return true;
}

// 触及三平台环境装机、自检与「装好的包真做一支片」的路径（命中任一条即强制 run_env_smoke=true，Fail-Closed）：
// 装机脚本、依赖与根配置、工作流，以及随 npm 包发给使用者的文件（package.json 的 files；说明文档除外）
const PACKED_FILES = new Set(JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).files.filter(f => !f.endsWith('.md')));
const ENV_SMOKE_REQUIREMENTS_RE = /^requirements[^/]*\.(?:in|lock|txt)$/i;
export function isEnvSmokeSensitivePath(raw, { gitNull = false } = {}) {
  const p = normalizeRepoPath(raw, { gitNull });
  if (!p) return true;
  const lower = p.toLowerCase();
  if (
    lower.startsWith('tools/env/')
    || lower.startsWith('.github/workflows/')
    || lower.startsWith('.github/actions/')
    || lower.startsWith('engine/native/')
    || lower.startsWith('native/')
    || /^core\/backends\/r3d/i.test(lower)
    || lower === 'fonts/fonts.lock.json'
  ) return true;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (BUILD_OR_DEP_BASENAME_RE.test(base) || ENV_SMOKE_REQUIREMENTS_RE.test(base)) return true;
  if (!p.includes('/') && !ROOT_PURE_DOCS.has(p)) return true;
  return PACKED_FILES.has(p);
}

// 纯 Node 非渲染后端逻辑域白名单：目前仅纳入 tests/chaos/、tests/invariants/。
// core/jobs/ 被 core/api/（含 FFmpeg 媒体链路，属于 render (tests-rest-b)）直接导入，因此不纳入本白名单。
// 仅当直接 PR 的全部非纯文档改动均落在此白名单内时，允许跳过整个 render 矩阵（run_render=false），
// 仍完整保留 check + unit-matrix + unit-node24 + 对应 windows-paths 分片；任意构建/依赖/套件配置/Rust/非 Node 代码或越界目录均 Fail-Closed。
export const PURE_BACKEND_NODE_PREFIXES = Object.freeze([
  'tests/chaos/',
  'tests/invariants/',
]);
const PURE_BACKEND_SAFE_EXT_RE = /\.(?:mjs|js|cjs|json|md)$/i;

export function isPureBackendNodePath(raw, { gitNull = false } = {}) {
  const p = normalizeRepoPath(raw, { gitNull });
  if (!p) return false;
  if (!PURE_BACKEND_NODE_PREFIXES.some(pre => p.startsWith(pre))) return false;
  if (!PURE_BACKEND_SAFE_EXT_RE.test(p)) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (BUILD_OR_DEP_BASENAME_RE.test(base) || ENV_SMOKE_REQUIREMENTS_RE.test(base)) return false;
  if (base.toLowerCase() === 'suite.json') return false;
  if (!isRustSkippablePath(p, { gitNull })) return false;
  if (TEST_ALWAYS_FULL_RE.test(p) || TESTS_READ_BY_OTHERS.includes(p)) return false;
  return true;
}

// 触发渲染的改动（blocking）→ 分流结果；返回 null 表示不可分流，一律全量。
// 全是测试文件：只跑这些测试所在的域与分片（testOnly，冒烟出片与金标准均不跑；被别的域的测试读的测试文件除外，它们一律全量）。
// 受控文件落在 ROUTABLE 区域里：按最长前缀匹配跑该区域受影响的域与分片（开启 fileTia 且传入 tiaGraph 时，对存在真实静态反向测试的文件收窄到文件级受影响域，
// 缺失/删除/0 静态引用文件一律 Fail-Closed 回落目录级上界）；仅当区域标明 golden:false / smoke:false 且零直达/传递触及对应闭包时允许跳过 render (golden) / render (smoke)。
// 其余任何一条路径（根配置、工作流、共享脚本、未知目录、tests/ 下的非测试文件、区域里的非受控文件、读不出规范路径的条目）都返回 null
export function routeChanges(blocking, { gitNull = false, tiaGraph = null } = {}) {
  if (!blocking.length) return null;
  const domains = new Set(), halves = new Set();
  let testOnly = true;
  let needGolden = false;
  let needSmoke = false;
  let usedFileTia = false;
  for (const raw of blocking) {
    const p = normalizeRepoPath(raw, { gitNull });
    const area = p && ROUTABLE_AREAS.find(a => p.startsWith(a));
    if (p && DISCOVERED_TEST_RE.test(p)) {
      if (TEST_ALWAYS_FULL_RE.test(p) || TESTS_READ_BY_OTHERS.includes(p)) return null;
      domains.add(domainOf(p));
      if (domainOf(p) === 'beiming') halves.add(beimingHalf(p));
    } else if (p && area && (ROUTABLE[area].fileRe ?? ROUTABLE_CODE_RE).test(p)) {
      testOnly = false;
      const spec = ROUTABLE[area];
      const exactNeedGolden = isGoldenPixelPath(p) || Boolean(tiaGraph?.pixelClosure?.has(p));
      const exactNeedSmoke = isSmokePath(p) || Boolean(tiaGraph?.smokeClosure?.has(p));
      const dirNeedGolden = spec.golden !== false || exactNeedGolden;
      const dirNeedSmoke = spec.smoke !== false || exactNeedSmoke;
      let narrowed = false;
      if (spec.fileTia && tiaGraph && tiaGraph.code?.has(p)) {
        const affected = tiaGraph.affectedTests?.(p);
        if (affected && affected.size > 0) {
          const fDomains = new Set(), fHalves = new Set();
          for (const t of affected) {
            const d = domainOf(t);
            fDomains.add(d);
            if (d === 'beiming') fHalves.add(beimingHalf(t));
          }
          // 只有收窄后的域集合仍能产出非空 render 计划（例如不只被纯单测域 tests/ci/*.test.mjs 的字符串字面量引用）时才采用文件级收窄，
          // 否则 Fail-Closed 回落到所属区域的目录级保守上界（防止 planCi 因 render 为空而误反弹成 12 路全量）。
          const probe = planCi({
            domains: [...fDomains],
            halves: fHalves.size > 0 && fHalves.size < BEIMING_PARTS.length ? [...fHalves].sort() : null,
            testOnly: false,
            needGolden: exactNeedGolden,
            needSmoke: exactNeedSmoke,
          });
          if (!probe.full) {
            narrowed = true;
            usedFileTia = true;
            fDomains.forEach(d => domains.add(d));
            fHalves.forEach(h => halves.add(h));
            if (exactNeedGolden) needGolden = true;
            if (exactNeedSmoke) needSmoke = true;
          }
        }
      }
      if (!narrowed) {
        spec.domains.forEach(d => domains.add(d));
        if (spec.domains.includes('beiming')) (spec.halves ?? BEIMING_PARTS).forEach(h => halves.add(h));
        if (dirNeedGolden) needGolden = true;
        if (dirNeedSmoke) needSmoke = true;
      }
      // 目录扫描根（shards.mjs 的 DIR_SCAN_ALWAYS_DOMAINS）：按目录读它的测试不在静态图里，收窄与否都强制保留 alwaysDomains 的域与 beiming 全部分片
      for (const [root, always] of Object.entries(DIR_SCAN_ALWAYS_DOMAINS)) {
        if (!p.startsWith(root)) continue;
        always.forEach(d => domains.add(d));
        if (always.includes('beiming')) BEIMING_PARTS.forEach(h => halves.add(h));
      }
    } else return null;
  }
  return { domains: [...domains].sort(), halves: halves.size > 0 && halves.size < BEIMING_PARTS.length ? [...halves].sort() : null, testOnly, needGolden, needSmoke, fileTia: usedFileTia };
}

const FULL_PLAN = planCi({ full: true });

// classify 的结果之外附带 run_env_smoke（env-smoke-matrix 门控）、run_env_smoke_macos（env-smoke macOS 腿精准分流门控）与 env_smoke_macos_reason、
// run_rust（rust job 门控，均默认 Fail-Closed true）、is_draft（Draft PR 快检门控）、route（分流结果，不可分流时为 null）与 plan（四个矩阵各跑哪几路）
export function classifyCiPaths(paths, opts = {}) {
  const isArr = Array.isArray(paths);
  const cleaned = [];
  if (isArr) {
    for (const raw of paths) {
      if (typeof raw !== 'string') continue;
      if (raw.length > 0) cleaned.push(raw);
    }
  }
  const renderRunner = opts.renderRunner === 'true' || opts.renderRunner === 'hybrid' ? opts.renderRunner : 'false';
  const fullPlan = renderRunner === 'false' ? FULL_PLAN : planCi({ full: true, renderRunner });
  const r = classify(cleaned, opts);
  const route = r.blocking.length && !r.tree_error && !r.case_collisions.length ? routeChanges(r.blocking, opts) : null;
  let plan = route ? planCi({ ...route, renderRunner, skipRender: !r.run_render }) : fullPlan;
  if (route) {
    const blockingSet = new Set(r.blocking);
    if (r.windows_blocking.some(p => !blockingSet.has(p))) {
      plan = { ...plan, windows: fullPlan.windows, windows_gate: fullPlan.windows_gate };
    }
  }
  const envSensitive = !isArr || r.total === 0 || !!r.tree_error || r.case_collisions.length > 0
    || cleaned.some(p => isEnvSmokeSensitivePath(p, opts));
  const runEnvSmoke = envSensitive || (!r.docs_or_site_only && !r.pure_backend_only && !route);
  const macos = planEnvSmokeMacos(isArr ? paths : null, {
    eventName: opts.eventName ?? 'pull_request',
    ciFullOnly: opts.ciFullOnly ?? false,
    full: opts.full ?? false,
    treeError: !!r.tree_error,
    caseCollisions: r.case_collisions,
    gitNull: !!opts.gitNull,
  });
  const runRust = !isArr || r.total === 0 || !!r.tree_error || r.case_collisions.length > 0
    || cleaned.some(p => !isRustSkippablePath(p, opts));
  const isDraft = Boolean(opts.draft) && r.total > 0 && !r.tree_error;
  return {
    ...r,
    run_env_smoke: runEnvSmoke,
    run_env_smoke_macos: macos.run_env_smoke_macos,
    env_smoke_macos_reason: macos.env_smoke_macos_reason,
    macos_blocking: macos.macos_blocking,
    run_rust: runRust,
    is_draft: isDraft,
    route,
    plan,
  };
}

function classify(paths, { gitNull = false, treePaths = null, treeError = false } = {}) {
  const cleaned = [];
  for (const raw of paths) {
    const s = String(raw);
    if (s.length === 0) continue;
    cleaned.push(s);
  }
  if (!cleaned.length) {
    return {
      docs_or_site_only: false,
      pure_backend_only: false,
      run_render: true,
      run_windows: true,
      blocking: [],
      render_blocking: [],
      windows_blocking: [],
      case_collisions: [],
      total: 0,
    };
  }
  if (treeError) {
    return {
      docs_or_site_only: false,
      pure_backend_only: false,
      run_render: true,
      run_windows: true,
      blocking: [...cleaned],
      render_blocking: [...cleaned],
      windows_blocking: [...cleaned],
      case_collisions: [],
      tree_error: true,
      total: cleaned.length,
    };
  }
  const caseCollisions = findCaseCollisions(cleaned, treePaths, { gitNull });
  const collisionPaths = new Set(caseCollisions.map(c => c.path));
  const blocking = cleaned.filter(p => collisionPaths.has(p) || !isPureDocOrSitePath(p, { gitNull }));
  const renderBlocking = blocking.filter(p => collisionPaths.has(p) || !isPureBackendNodePath(p, { gitNull }));
  const windowsBlocking = cleaned.filter(p => collisionPaths.has(p) || !isWindowsSkippablePath(p, { gitNull }));
  const docsOnly = blocking.length === 0 && caseCollisions.length === 0;
  const pureBackendOnly = !docsOnly && renderBlocking.length === 0 && caseCollisions.length === 0;
  const runRender = !docsOnly && !pureBackendOnly;
  const runWindows = windowsBlocking.length > 0 || caseCollisions.length > 0;
  return {
    docs_or_site_only: docsOnly,
    pure_backend_only: pureBackendOnly,
    run_render: runRender,
    run_windows: runWindows,
    blocking,
    render_blocking: renderBlocking,
    windows_blocking: windowsBlocking,
    case_collisions: caseCollisions,
    total: cleaned.length,
  };
}

function loadGitTreePaths(treeRef) {
  if (!treeRef || treeRef.startsWith('-')) return { ok: false, error: `非法 --tree-ref 参数：${treeRef}` };
  const res = spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', treeRef], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    return { ok: false, error: (res.stderr || res.error?.message || `git ls-tree 退出 ${res.status}`).trim() };
  }
  const paths = res.stdout.split('\0').filter(Boolean);
  if (!paths.length) return { ok: false, error: `git ls-tree ${treeRef} 返回空树` };
  return { ok: true, paths };
}

function isEntry() {
  if (!process.argv[1]) return false;
  const real = p => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const a = real(process.argv[1]), b = real(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isEntry()) {
  const args = process.argv.slice(2);
  const gitNull = args.includes('--null');
  let treePaths = null;
  let treeError = false;
  let treeErrMsg = '';
  let treeRef = '';
  const treeIdx = args.indexOf('--tree-ref');
  if (treeIdx !== -1) {
    treeRef = args[treeIdx + 1] ?? '';
    const loaded = loadGitTreePaths(treeRef);
    if (loaded.ok) treePaths = loaded.paths;
    else { treeError = true; treeErrMsg = loaded.error; }
  }
  const full = args.includes('--full');
  const draft = !full && args.includes('--draft');
  const useTia = !full && args.includes('--tia');
  const eventIdx = args.indexOf('--event');
  const eventName = eventIdx !== -1 ? (args[eventIdx + 1] ?? '') : 'pull_request';
  const ciFullOnly = args.includes('--ci-full-only');
  const runnerIdx = args.indexOf('--render-runner');
  const renderRunner = runnerIdx !== -1 ? (args[runnerIdx + 1] ?? 'false') : 'false';
  const raw = full ? '' : fs.readFileSync(0, 'utf8');
  const items = full ? [] : gitNull ? raw.split('\0') : raw.split(/\r?\n/);
  let tiaGraph = null;
  if (useTia && treeRef === 'HEAD' && !treeError && items.some(Boolean)) {
    try {
      tiaGraph = buildTiaGraph(process.cwd(), { trackedFiles: treePaths });
    } catch (e) {
      process.stderr.write(`静态依赖图构建失败（fail-closed 回退目录级分流）：${e.message}\n`);
      tiaGraph = null;
    }
  }
  const r = classifyCiPaths(items, { gitNull, treePaths, treeError, renderRunner, tiaGraph, draft, full, eventName, ciFullOnly });
  if (!r.total) {
    process.stderr.write(`${full ? '非直接 PR 或仓库变量 CI_FULL_ONLY=true：' : '未收到变更路径（fail-closed）：'}三个矩阵一律全量\n`);
  } else if (treeError) {
    process.stderr.write(`无法读取目标树清单（fail-closed，${treeErrMsg}）：执行全套 CI（含 Windows 矩阵）\n`);
  } else {
    for (const c of r.case_collisions.slice(0, 20)) {
      process.stderr.write(`检测到大小写不敏感路径冲突（强制全量 CI）：${c.detail}\n`);
    }
    if (r.docs_or_site_only) {
      process.stderr.write(`纯文档/作品站 PR（共 ${r.total} 个路径）：跳过 unit-node24 / render / env-smoke-matrix，保留 check 与 unit\n`);
    } else if (r.pure_backend_only) {
      const names = m => r.plan[m].map(l => l.part).join(' ');
      process.stderr.write(`纯 Node 非渲染后端逻辑 PR（共 ${r.total} 个路径）：跳过 12 路 render 矩阵，保留 check / unit-node24 / unit-matrix [${names('unit')}] / windows [${names('windows')}]\n`);
    } else if (r.route) {
      const names = m => r.plan[m].map(l => l.part).join(' ');
      const modeLabel = r.route.testOnly ? '只改了测试文件' : (r.route.fileTia ? '可分流区域（文件级 TIA）' : '可分流区域');
      process.stderr.write(`分流（${modeLabel}，受影响的测试域：${r.route.domains.join(', ') || '无'}）：unit-matrix [${names('unit')}]；render [${names('render')}]；windows [${names('windows')}]\n`);
    } else {
      for (const p of r.render_blocking.slice(0, 20)) process.stderr.write(`触发渲染与全量检查：${p}\n`);
      if (r.render_blocking.length > 20) process.stderr.write(`… 另有 ${r.render_blocking.length - 20} 个渲染触发路径\n`);
    }
    if (!r.run_windows) {
      process.stderr.write(`未触及跨平台代码/路径/CI/测试（共 ${r.total} 个路径）：跳过 windows-paths-matrix，汇总门 windows-paths 按路径过滤放行\n`);
    } else {
      for (const p of r.windows_blocking.slice(0, 20)) process.stderr.write(`触发 Windows CI：${p}\n`);
      if (r.windows_blocking.length > 20) process.stderr.write(`… 另有 ${r.windows_blocking.length - 20} 个 Windows 触发路径\n`);
    }
    if (!r.run_env_smoke) {
      process.stderr.write(`未触及环境/依赖/工作流/根配置（共 ${r.total} 个路径）：跳过 env-smoke-matrix，汇总门 env-smoke 按路径过滤放行\n`);
    } else if (!r.run_env_smoke_macos) {
      process.stderr.write(`精准跳过 env-smoke (macos-26)（${r.env_smoke_macos_reason}），保留 Linux 与 Windows 两腿\n`);
    }
    if (!r.run_rust) {
      process.stderr.write(`未触及 Rust 内核/工具链/工作流/过滤门脚本（共 ${r.total} 个路径）：跳过 rust (core-render)，汇总门 rust-gate 按路径过滤放行\n`);
    }
    if (r.is_draft) {
      process.stderr.write('Draft PR 快检模式（is_draft=true）：仅跑托管 check / unit (Node 22) / unit-node24，延后重型矩阵（不占用自托管槽位），被延后的汇总门显式拒绿直至 Ready for review\n');
    }
  }
  process.stdout.write(`docs_or_site_only=${r.docs_or_site_only}\nrun_render=${r.run_render}\nrun_windows=${r.run_windows}\nrun_env_smoke=${r.run_env_smoke}\nrun_env_smoke_macos=${r.run_env_smoke_macos}\nenv_smoke_macos_reason=${r.env_smoke_macos_reason}\nrun_rust=${r.run_rust}\nis_draft=${r.is_draft}\nplan=${JSON.stringify(r.plan)}\n`);
}
