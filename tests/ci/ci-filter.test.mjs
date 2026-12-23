// tests/ci/ci-filter.mjs 的单元测试：
// 1) 纯文档 / 作品站 PR 跳过重型 unit-node24 / render / env-smoke-matrix（run_render=false）；
// 2) 非跨平台文档 / 许可 / 作品站静态资源 / 样式元数据 / 案例说明 PR 跳过 windows-paths-matrix（run_windows=false）；
// 3) 其余任何代码、脚本、构建、依赖、契约、规则、工作流、测试或空差异一律 fail-closed（run_render=true / run_windows=true）；
// 3b) rust 门控（run_rust）：零触及 Rust 内核 / 工具链 / 工作流 / 过滤门脚本的 PR（含普通 JS / 核心代码 / 测试 PR）输出 run_rust=false，其余一律 Fail-Closed true。
// 4) plan（三个矩阵各跑哪几路）的核对在 ci-plan.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { parse as parseYaml } from '../../core/foundation/yaml.mjs';
import {
  classifyCiPaths,
  findCaseCollisions,
  isEnvSmokeMacosSensitivePath,
  isEnvSmokeSensitivePath,
  isPureBackendNodePath,
  isPureDocOrSitePath,
  isRustSkippablePath,
  isWindowsSkippablePath,
  planEnvSmokeMacos,
} from './ci-filter.mjs';
import { makeRepo, REPO } from './helpers.mjs';

const CLI = path.join(REPO, 'tests/ci/ci-filter.mjs');

test('纯文档与作品站白名单路径判 docs_or_site_only=true（run_render=false, run_windows=false）', () => {
  const safe = [
    'AGENTS.md',
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'CODE_OF_CONDUCT.md',
    'SECURITY.md',
    'docs/CLI.md',
    'docs/ENVIRONMENT.md',
    'docs/DECISIONS.md',
    'docs/offscreen/README.md',
    'changelog.d/feat-example.added.md',
    'changelog.d/README.md',
    '.github/pull_request_template.md',
    '.github/ISSUE_TEMPLATE/bug.yml',
    'site/index.html',
    'site/assets/app.js',
    'site/styles/main.css',
  ];
  for (const p of safe) {
    assert.equal(isPureDocOrSitePath(p, { gitNull: true }), true, `应判纯文档/作品站：${p}`);
    assert.equal(isWindowsSkippablePath(p, { gitNull: true }), true, `应允许跳过 Windows CI：${p}`);
  }
  const r = classifyCiPaths(safe, { gitNull: true });
  assert.equal(r.docs_or_site_only, true);
  assert.equal(r.pure_backend_only, false);
  assert.equal(r.run_render, false);
  assert.equal(r.run_windows, false);
  assert.equal(r.run_env_smoke, false);
  assert.equal(r.run_rust, false);
  assert.deepEqual(r.blocking, []);
  assert.deepEqual(r.windows_blocking, []);

  // 专项验证：根目录 AGENTS.md + README.md + changelog.d/*.md 组合纯文档 PR 跳过 10 路 render 与 9 路 Windows
  const rAgentsDoc = classifyCiPaths(['AGENTS.md', 'README.md', 'changelog.d/ci-hybrid-runner-and-filter.changed.md'], { gitNull: true });
  assert.equal(rAgentsDoc.docs_or_site_only, true);
  assert.equal(rAgentsDoc.run_render, false);
  assert.equal(rAgentsDoc.run_windows, false);
  assert.equal(rAgentsDoc.run_env_smoke, false);
  assert.equal(rAgentsDoc.run_rust, false);
});

test('任何代码、测试、契约、工作流、基线或敏感文档变更一律 fail-closed（run_render=true）', () => {
  const mustRun = [
    'engine/render/video.mjs',
    'beiming/jobs/remote.mjs',
    'beiming/observe/README.md',                   // M7 组件文档单测会校验 token 上限
    'beiming/kernel/contracts/source/0.2.0-draft.md',
    'docs/style-baselines/POLICY.md',              // 基线政策与参照目录保守跑全套渲染 CI
    'docs/style-baselines/beiming-original@v1/darwin-metal.json',
    'docs/Style-Baselines/POLICY.md',              // macOS/Windows 大小写不敏感，必须拦截
    'docs/rights/register.json',
    'docs/rights/register.md',
    'docs/Rights/register.md',                     // 大小写绕过拦截
    'docs/notes.json',                             // docs/ 下非 .md 文件不放行渲染 CI
    'routes/c-style/STYLES.md',                    // 风格索引单测读取
    'CLAUDE.md',
    'REUSE.toml',
    'package.json',
    'requirements.txt',
    '.gitattributes',
    '.github/workflows/ci.yml',
    '.github/dependabot.yml',
    '.github/ISSUE_TEMPLATE/sub/evil.mjs',         // ISSUE_TEMPLATE 限单层 md/yml/yaml
    '.github/ISSUE_TEMPLATE/run.sh',
    'site/js/a.test.js',                           // site/ 下若出现测试文件被 run-tests 发现，必须跑全套
    'site/.test.mjs',                              // 点开头 .test.mjs 同样被 run-tests 发现
    'site/js/.test.js',
    'site/py/test_site.py',
    'site/test_.py',                               // test_.py 同样被 run-tests 发现
    'changelog.d/sub/nested.md',                   // 非单层片段不放行
    'changelog.d/script.mjs',
    ' docs/CLI.md',                                // 前导空格目录不是 docs/
    'docs/../engine/a.md',                         // 含 .. 路径段拒放行
    'docs\\CLI.md',                                // git --null 下反斜杠是字面字符，不是目录分隔符
  ];
  for (const p of mustRun) {
    assert.equal(isPureDocOrSitePath(p, { gitNull: true }), false, `不得跳过重型 CI：${p}`);
    const r = classifyCiPaths(['README.md', p], { gitNull: true });
    assert.equal(r.docs_or_site_only, false, `混入 ${p} 时必须跑全套渲染 CI`);
    assert.equal(r.run_render, true);
    assert.deepEqual(r.blocking, [p]);
  }
});

test('Windows CI 安全跳过白名单：纯文档、许可文本、REUSE、作品站静态资源、导演规范与案例说明判 run_windows=false', () => {
  const winSafe = [
    'AGENTS.md',
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'CODE_OF_CONDUCT.md',
    'SECURITY.md',
    'THIRD-PARTY.md',
    'LICENSE',
    'REUSE.toml',
    'LICENSES/MIT.txt',
    'LICENSES/Apache-2.0.txt',
    'cases/licenses/OFL-1.1.txt',
    'cases/NOTICES.md',
    'cases/README.md',
    'cases/INDEX.md',
    'changelog.d/ci-opt.changed.md',
    'changelog.d/README.md',
    '.github/pull_request_template.md',
    '.github/ISSUE_TEMPLATE/bug.yml',
    'docs/CLI.md',
    'docs/DECISIONS.md',
    'docs/style-baselines/POLICY.md',
    'docs/style-baselines/beiming-original@v1/darwin-metal.json',
    'docs/rights/register.json',
    'docs/quality/known-issues.json',
    'docs/r3d/media/experiment-contact.jpg',
    'routes/directing/DIRECTING.md',
    'routes/directing/craft/animation.md',
    'routes/directing/craft/styles/catalog.json',
    'routes/directing/templates/style-lock.json',
    'site/index.html',
    'site/css/base.css',
    'site/js/main.js',
    'site/data/works-meta.json',
    'site/assets/og.jpg',
    'site/DESIGN.md',
  ];
  for (const p of winSafe) {
    assert.equal(isWindowsSkippablePath(p, { gitNull: true }), true, `应允许跳过 Windows CI：${p}`);
  }
  const r = classifyCiPaths(winSafe, { gitNull: true });
  assert.equal(r.run_windows, false);
  assert.deepEqual(r.windows_blocking, []);
  // 其中包含 REUSE.toml / LICENSES / routes/directing / cases/NOTICES.md，因此 Linux 渲染与全量检查仍保守运行
  assert.equal(r.docs_or_site_only, false);
  assert.equal(r.run_render, true);
});

test('Windows CI 必跑场景（fail-closed）：跨平台代码、脚本、构建、测试、工作流与 routes/films 入口一律判 run_windows=true', () => {
  const mustRunWin = [
    'beiming/jobs/remote.mjs',
    'beiming/kernel/guard.mjs',
    'beiming/observe/README.md',
    'beiming/sources/core/path/Cargo.toml',
    'beiming/sources/core/path/src/lib.rs',
    'engine/render/video.mjs',
    'tools/env/doctor.mjs',
    'tools/casebook.py',
    'tests/ci/ci-filter.mjs',
    'scripts/setup.ps1',
    'scripts/build.cmd',
    'scripts/run.bat',
    'package.json',
    'package-lock.json',
    'Cargo.toml',
    'Cargo.lock',
    'requirements.txt',
    'requirements.lock',
    '.gitattributes',
    '.github/workflows/ci.yml',
    '.github/dependabot.yml',
    'eslint.config.js',
    'ruff.toml',
    'build.sh',
    // routes/（非 directing）与 films/ 的跨平台敏感入口一律保守跑 Windows
    'routes/routes.json',
    'routes/a-webgl/template/film.json',
    'routes/a-webgl/template/main.js',
    'routes/a-webgl/template/sound.py',
    'routes/c-style/styles.json',
    'routes/c-style/template/mix.py',
    'routes/d-pathtrace/template/scene.ts',
    'films/wonderx/film.json',
    'films/wonderx/main.js',
    'films/wonderx/sound.py',
    'cases/catalog.json',
    'cases/entries/c1.json',
    'cases/source/c1/index.js',
    // 即便落在 docs/、routes/directing/、site/ 下的代码/脚本/测试扩展名也必须拦截
    'docs/helper.py',
    'docs/script.mjs',
    'docs/tool.js',
    'docs/mod.cjs',
    'docs/mod.ts',
    'docs/lib.rs',
    'docs/run.ps1',
    'docs/build.cmd',
    'docs/run.bat',
    'docs/Cargo.toml',
    'routes/directing/helper.js',
    'routes/directing/tool.mjs',
    'routes/directing/check.py',
    'routes/directing/run.ps1',
    'site/dev/stage/probe.mjs',
    'site/dev/stage/encode_assets.py',
    'site/dev/stage/index.html',
    'site/js/a.test.js',
    'site/.test.mjs',
    'site/tool.mjs',
    'site/tool.py',
    'site/run.ps1',
    'site/mod.cjs',
    'site/mod.ts',
    'site/lib.rs',
    // 非法路径、越界路径与反斜杠字面量
    'LICENSES/sub/MIT.txt',
    'changelog.d/sub/nested.md',
    'changelog.d/script.mjs',
    ' docs/CLI.md',
    'docs/../engine/a.md',
    'docs\\CLI.md',
  ];
  for (const p of mustRunWin) {
    assert.equal(isWindowsSkippablePath(p, { gitNull: true }), false, `不得跳过 Windows CI：${p}`);
    const r = classifyCiPaths(['README.md', 'REUSE.toml', p], { gitNull: true });
    assert.equal(r.run_windows, true, `混入 ${p} 时必须触发 Windows CI`);
    assert.deepEqual(r.windows_blocking, [p]);
  }
});

test('Windows 保留设备名、非法路径字符、段末空格/点前置拦截：同时强制 run_windows=true 且 run_render=true', () => {
  const winIncompatible = [
    'docs/CON.md',
    'docs/CONIN$.md',
    'docs/CONOUT$.txt',
    'docs/conin$.json',
    'docs/con.tar.gz',
    'docs/CON/readme.md',
    'docs/aux.txt',
    'docs/PRN.md',
    'site/nul.css',
    'site/lpt0.png',
    'docs/LPT0.md',
    'docs/COM0.md',
    'docs/COM\u00b9.md',
    'docs/COM\u00b2.md',
    'docs/COM\u00b3.md',
    'docs/LPT\u00b9.md',
    'docs/LPT\u00b2.md',
    'docs/LPT\u00b3.md',
    'docs/com\u00b9/readme.md',
    'site/lpt1.png',
    'docs/com9.json',
    'routes/directing/COM1.md',
    'docs/CON .md',
    'docs/a:b.md',
    'docs/what?.md',
    'site/a*b.css',
    'docs/a<b.md',
    'docs/a>b.md',
    'docs/a"b.md',
    'docs/a|b.md',
    'docs/a\tb.md',
    'docs/readme.md ',
    'docs/readme.',
    'docs/sub /readme.md',
    'docs/sub./readme.md',
    'site/index.html ',
  ];
  for (const p of winIncompatible) {
    assert.equal(isPureDocOrSitePath(p, { gitNull: true }), false, `Windows 不兼容路径不得跳过渲染 CI：${p}`);
    assert.equal(isWindowsSkippablePath(p, { gitNull: true }), false, `Windows 不兼容路径不得跳过 Windows CI：${p}`);
    const r = classifyCiPaths(['README.md', p], { gitNull: true });
    assert.equal(r.docs_or_site_only, false, `混入 ${p} 时 docs_or_site_only 必为 false`);
    assert.equal(r.run_render, true, `混入 ${p} 时必触发 run_render=true`);
    assert.equal(r.run_windows, true, `混入 ${p} 时必触发 run_windows=true`);
  }
  // 正对照：普通前缀相近名称与合法隐藏目录不得误拦
  const compatible = [
    'docs/CONSOLE.md',
    'docs/context.md',
    'docs/commit.md',
    'site/assets/nullish.png',
    '.github/ISSUE_TEMPLATE/bug.yml',
  ];
  for (const p of compatible) {
    assert.equal(isPureDocOrSitePath(p, { gitNull: true }), true, `合法路径应允许跳过渲染 CI：${p}`);
    assert.equal(isWindowsSkippablePath(p, { gitNull: true }), true, `合法路径应允许跳过 Windows CI：${p}`);
  }
});

test('大小写不敏感文件/目录冲突检查：文件撞目录、文件重名、目录大小写不一致与树读取失败均 fail-closed', () => {
  // 1) 仓库已有 docs/CLI.md，PR 新增 docs/cli.md/readme.md → 文件/目录大小写冲突
  const rFileDir = classifyCiPaths(['docs/cli.md/readme.md'], {
    gitNull: true,
    treePaths: ['README.md', 'docs/CLI.md', 'docs/cli.md/readme.md'],
  });
  assert.equal(rFileDir.docs_or_site_only, false);
  assert.equal(rFileDir.run_render, true);
  assert.equal(rFileDir.run_windows, true);
  assert.ok(rFileDir.case_collisions.length >= 1);

  // 2) 仓库已有 docs/CLI.md，PR 新增 docs/cli.md → 文件大小写重名
  const rFileFile = classifyCiPaths(['docs/cli.md'], {
    gitNull: true,
    treePaths: ['README.md', 'docs/CLI.md', 'docs/cli.md'],
  });
  assert.equal(rFileFile.docs_or_site_only, false);
  assert.equal(rFileFile.run_render, true);
  assert.equal(rFileFile.run_windows, true);
  assert.ok(rFileFile.case_collisions.length >= 1);

  // 3) 仓库已有 docs/sub/guide.md，PR 新增 docs/Sub/other.md → 父目录大小写不一致
  const rDirDir = classifyCiPaths(['docs/Sub/other.md'], {
    gitNull: true,
    treePaths: ['docs/sub/guide.md', 'docs/Sub/other.md'],
  });
  assert.equal(rDirDir.docs_or_site_only, false);
  assert.equal(rDirDir.run_render, true);
  assert.equal(rDirDir.run_windows, true);
  assert.ok(rDirDir.case_collisions.length >= 1);

  // 4) 仅变更列表内部冲突（未传 treePaths 时也能兜底拦截）
  assert.ok(findCaseCollisions(['docs/CLI.md', 'docs/cli.md/readme.md'], null, { gitNull: true }).length >= 1);

  // 5) 正常编辑 docs/CLI.md，无大小写冲突 → 正常放行跳过
  const rOk = classifyCiPaths(['docs/CLI.md'], {
    gitNull: true,
    treePaths: ['README.md', 'docs/CLI.md', 'docs/ENVIRONMENT.md'],
  });
  assert.equal(rOk.docs_or_site_only, true);
  assert.equal(rOk.run_render, false);
  assert.equal(rOk.run_windows, false);
  assert.deepEqual(rOk.case_collisions, []);

  // 6) 无法读取树清单（treeError=true）→ fail-closed 不跳过
  const rTreeErr = classifyCiPaths(['docs/CLI.md'], { gitNull: true, treeError: true });
  assert.equal(rTreeErr.docs_or_site_only, false);
  assert.equal(rTreeErr.run_render, true);
  assert.equal(rTreeErr.run_windows, true);
});

test('任意目录下的构建与依赖配置文件按文件名优先拦截：强制 run_windows=true 与 run_render=true', () => {
  const buildOrDepInAnyDir = [
    'docs/package.json',
    'docs/package-lock.json',
    'site/package.json',
    'site/package-lock.json',
    'site/npm-shrinkwrap.json',
    'docs/npm-shrinkwrap.json',
    'site/pnpm-lock.yaml',
    'docs/pnpm-lock.yml',
    'site/yarn.lock',
    'site/tsconfig.json',
    'docs/tsconfig.build.json',
    'site/jsconfig.json',
    'docs/jsconfig.app.json',
    'site/CMakePresets.json',
    'docs/CMakeUserPresets.json',
    'docs/CMakeLists.txt',
    'routes/directing/package.json',
    'docs/Cargo.toml',
    'site/Cargo.lock',
    'docs/pyproject.toml',
    'docs/requirements.txt',
    'docs/requirements-lint.txt',
    'site/requirements-dev.txt',
    'docs/Dockerfile',
    'site/Dockerfile.prod',
    'docs/.gitattributes',
    'site/.gitattributes',
  ];
  for (const p of buildOrDepInAnyDir) {
    assert.equal(isWindowsSkippablePath(p, { gitNull: true }), false, `构建/依赖文件不得跳过 Windows CI：${p}`);
    assert.equal(isPureDocOrSitePath(p, { gitNull: true }), false, `构建/依赖文件不得跳过渲染 CI：${p}`);
    const r = classifyCiPaths(['README.md', p], { gitNull: true });
    assert.equal(r.run_windows, true, `混入 ${p} 时必触发 run_windows=true`);
    assert.equal(r.run_render, true, `混入 ${p} 时必触发 run_render=true`);
  }
});

test('空变更列表 fail-closed：输出 run_render=true 与 run_windows=true，绝不因空输入跳过 CI', () => {
  const r = classifyCiPaths([], { gitNull: true });
  assert.equal(r.docs_or_site_only, false);
  assert.equal(r.run_render, true);
  assert.equal(r.run_windows, true);
  const r2 = classifyCiPaths(['', ''], { gitNull: true });
  assert.equal(r2.docs_or_site_only, false);
  assert.equal(r2.run_render, true);
  assert.equal(r2.run_windows, true);
});

test('env-smoke 门控（run_env_smoke）：仅纯文档/作品站或未触及环境/依赖/工作流/根配置/随包文件的可分流/仅测试 PR 为 false，其余一律 Fail-Closed true', () => {
  for (const paths of [
    ['README.md', 'docs/CLI.md', 'site/index.html'],
    ['beiming/api/x.mjs'],
    ['tools/offscreen/x.mjs'],
    ['audio/x.py'],
    ['routes/a-webgl/template/x.js'],
    ['.claude/skills/demo/SKILL.md'],
    ['tools/repo-check/rules/agent/x.mjs'],
    ['beiming/jobs/x.test.mjs'],
    ['tests/ci/x.test.mjs'],
  ]) {
    const r = classifyCiPaths(paths, { gitNull: true });
    assert.equal(r.run_env_smoke, false, `应跳过 env-smoke-matrix：${paths.join(', ')}`);
  }
  const mustRunEnv = [
    'tools/env/doctor.mjs', 'tools/env/setup.mjs', 'tools/env/foo.test.mjs',
    'package.json', 'package-lock.json', 'requirements.txt', 'requirements.in', 'requirements.lock',
    'tests/ci/requirements-lint.txt', 'pyproject.toml', 'fonts/fonts.lock.json',
    '.github/workflows/ci.yml', '.github/workflows/release.yml', '.gitattributes', '.nvmrc',
    // 随 npm 包发给使用者的文件：平时可分流的区域也要真装一遍、真做一支片
    'core/jobs/local-executor.mjs', 'core/kernel/errors.mjs', 'routes/a-webgl/template/film.json', 'engine/audio/cuecheck.py',
  ];
  for (const p of mustRunEnv) {
    assert.equal(isEnvSmokeSensitivePath(p, { gitNull: true }), true, `应判 env-smoke 敏感：${p}`);
    assert.equal(classifyCiPaths([p], { gitNull: true }).run_env_smoke, true, `单独变更须 run_env_smoke=true：${p}`);
    assert.equal(classifyCiPaths(['beiming/infer/x.mjs', p], { gitNull: true }).run_env_smoke, true, `混入可分流路径仍须 run_env_smoke=true：${p}`);
  }
  for (const r of [
    classifyCiPaths([], { gitNull: true }),
    classifyCiPaths(['docs/CLI.md'], { gitNull: true, treeError: true }),
    classifyCiPaths(['docs/cli.md'], { gitNull: true, treePaths: ['docs/CLI.md', 'docs/cli.md'] }),
    classifyCiPaths(['engine/render/video.mjs'], { gitNull: true }),
    classifyCiPaths(['REUSE.toml'], { gitNull: true }),
  ]) assert.equal(r.run_env_smoke, true);
  const full = spawnSync(process.execPath, [CLI, '--full'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /^run_env_smoke=true$/m);
});

test('rust 门控（run_rust）：仅零触及内核/工具链/工作流/过滤门脚本的 PR 为 false（普通 JS / 核心代码 / 测试 PR 也要省掉冷编译），其余一律 Fail-Closed true', () => {
  // 纯文档/许可/作品站 PR：照旧跳过
  for (const paths of [
    ['README.md', 'docs/CLI.md', 'site/index.html'],
    ['CHANGELOG.md'],
    ['changelog.d/foo.fixed.md'],
    ['LICENSES/MIT.txt'],
    ['cases/NOTICES.md'],
    ['routes/directing/DIRECTING.md'],
    ['REUSE.toml'],
    ['site/assets/logo.svg'],
  ]) {
    const r = classifyCiPaths(paths, { gitNull: true });
    assert.equal(r.run_rust, false, `应跳过 rust (core-render)：${paths.join(', ')}`);
  }
  // 普通非 Rust 代码 / 测试 PR：必须跳过 rust (core-render) 的冷编译（阶段一 P0 提速的核心口径），但渲染与 Windows 门照旧不放松
  for (const paths of [
    ['beiming/renderer/frame.mjs'],
    ['core/foundation/config.mjs', 'tests/core/config.test.mjs'],
    ['engine/look/look.mjs'],
    ['tests/ci/shards.test.mjs'],
    ['tools/run-tests.mjs', 'package.json'],
    ['routes/a-webgl/page.js', 'site/index.html'],
  ]) {
    const r = classifyCiPaths(paths, { gitNull: true });
    assert.equal(r.run_rust, false, `普通非 Rust PR 应跳过 rust (core-render)：${paths.join(', ')}`);
    assert.equal(r.run_windows, true, `普通代码 PR 仍须跑 Windows 矩阵：${paths.join(', ')}`);
    assert.equal(r.run_render, true, `普通代码 PR 仍须跑渲染：${paths.join(', ')}`);
  }
  // 逐路径单测 isRustSkippablePath 的正反两面（不区分大小写）
  for (const p of [
    'beiming/renderer/foo.mjs',
    'core/foundation/config.mjs',
    'tests/foo.test.mjs',
    'engine/look/look.mjs',
    'docs/CLI.md',
    'tools/run-tests.mjs',
    'package.json',
  ]) {
    assert.equal(isRustSkippablePath(p, { gitNull: true }), true, `非 Rust 路径应可跳过：${p}`);
    assert.equal(isRustSkippablePath(p.toUpperCase(), { gitNull: true }), true, `大小写不敏感：${p}`);
  }
  const mustRunRust = [
    'beiming/sources/core/path/src/lib.rs',
    'beiming/sources/core/path/tests/render.rs',
    'beiming/sources/core/path/Cargo.toml',
    'beiming/sources/core/path/Cargo.lock',
    'beiming/sources/core/path/Cargo-oidn23.lock',
    'beiming/sources/core/path/rust-toolchain.toml',
    'beiming/sources/core/path/README.md',      // 内核目录整目录 fail-closed，哪怕是 md
    'beiming/sources/core/shaders/foo.wgsl',    // 核心着色器资产变更须触发 Rust CI
    'beiming/sources/core/node-caps.json',      // 节点能力清单变更须触发 Rust CI
    'beiming/sources/core/.cargo/config.toml',  // 任意层级的 .cargo/ 配置
    'tools/other/x.rs',                          // 任何 .rs
    'foo.rs',
    'elsewhere/Cargo.toml',                      // 任何 Cargo.toml
    'elsewhere/Cargo.lock',
    'elsewhere/Cargo-oidn23.lock',               // 任何 Cargo-*.lock
    'elsewhere/rust-toolchain.toml',             // 任何 rust-toolchain
    'elsewhere/rust-toolchain',
    '.cargo/config.toml',                        // .cargo/ 配置
    '.github/workflows/ci.yml',                  // 工作流（rust job 定义可能被改）
    '.github/workflows/release.yml',
    'tests/ci/ci-filter.mjs',                    // 判定口径本身
    'tests/ci/gate-legs.mjs',                    // 汇总门脚本
    'tests/ci/CI-FILTER.MJS',                    // 大小写不敏感
  ];
  for (const p of mustRunRust) {
    assert.equal(isRustSkippablePath(p, { gitNull: true }), false, `应判 Rust 敏感：${p}`);
    assert.equal(classifyCiPaths([p], { gitNull: true }).run_rust, true, `单独变更须 run_rust=true：${p}`);
    assert.equal(classifyCiPaths(['docs/CLI.md', p], { gitNull: true }).run_rust, true, `混入纯文档仍须 run_rust=true：${p}`);
  }
  // 非法 / 空路径一律 Fail-Closed（不得跳过）
  for (const bad of ['', '/', 'a//b', '../x.mjs', 'a/b/', 'con/x.mjs', 'a\\b.mjs']) {
    assert.equal(isRustSkippablePath(bad, { gitNull: true }), false, `非法路径须 fail-closed：${JSON.stringify(bad)}`);
  }
  for (const r of [
    classifyCiPaths([], { gitNull: true }),
    classifyCiPaths(['docs/CLI.md'], { gitNull: true, treeError: true }),
    classifyCiPaths(['docs/cli.md'], { gitNull: true, treePaths: ['docs/CLI.md', 'docs/cli.md'] }),
    classifyCiPaths(['beiming/api/x.mjs'], { gitNull: true, treePaths: ['beiming/api/X.mjs', 'beiming/api/x.mjs'] }),
  ]) assert.equal(r.run_rust, true);
  const full = spawnSync(process.execPath, [CLI, '--full'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /^run_rust=true$/m);
});

test('新架构稳定目录路由正反例：登记目录分流且 run_rust=false，未知目录与非受控文件 Fail-Closed 全量', () => {
  for (const area of ['core/backends/', 'core/comp/', 'core/foundation/', 'core/kernel/', 'core/media/', 'packages/audio/']) {
    const r = classifyCiPaths([`${area}x.mjs`], { gitNull: true });
    assert.ok(r.route && !r.plan.full, `${area} 应命中 ROUTABLE`);
    const expectGolden = new Set(['core/foundation/', 'core/backends/', 'core/kernel/']).has(area);
    assert.equal(r.route.needGolden, expectGolden, `${area} needGolden 应为 ${expectGolden}`);
    assert.equal(r.run_rust, false, `${area} 普通 JS 改动不得触发 Rust`);
    assert.equal(r.run_env_smoke, false, `${area} 不触及环境或共享脚本`);
  }
  for (const p of ['core/unknown/x.mjs', 'core/foundation/README.md', 'core/backends/x.ts', 'packages/audio/data.json']) {
    const r = classifyCiPaths([p], { gitNull: true });
    assert.equal(r.route, null, `${p} 不得因父目录已登记而放行`);
    assert.equal(r.plan.full, true, `${p} 必须退回全量`);
    assert.equal(r.run_rust, false, `${p} 仍不是 Rust 路径`);
  }
});

test('include_str!/include_bytes!/include! 传递 Rust 输入守卫与 .cargo/config.toml 均触发 run_rust', () => {
  const coreDir = path.join(REPO, 'beiming/sources/core/path');
  const rsFiles = [];
  for (const sub of ['src', 'tests']) {
    const dir = path.join(coreDir, sub);
    if (!fs.existsSync(dir)) continue;
    rsFiles.push(...fs.readdirSync(dir, { recursive: true })
      .filter(f => typeof f === 'string' && f.endsWith('.rs'))
      .map(f => path.join(dir, f)));
  }
  const buildRs = path.join(coreDir, 'build.rs');
  if (fs.existsSync(buildRs)) rsFiles.push(buildRs);
  const includeRe = /\b(include_str!|include_bytes!|include!)\s*\(\s*"([^"]+)"\s*\)/g;
  const seen = new Set();
  for (const file of rsFiles) {
    const text = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = includeRe.exec(text)) !== null) {
      const rel = m[2];
      const resolved = path.posix.normalize(path.relative(REPO, path.resolve(path.dirname(file), rel)).replace(/\\/g, '/'));
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      assert.equal(isRustSkippablePath(resolved, { gitNull: true }), false, `include 目标 ${resolved}（来自 ${file}）必须触发 Rust CI`);
      assert.equal(classifyCiPaths([resolved], { gitNull: true }).run_rust, true, `include 目标 ${resolved}（来自 ${file}）必须让 classifyCiPaths 输出 run_rust=true`);
    }
  }
  assert.ok(seen.size > 0, '必须从 Rust 源码扫描到实际 include 目标');
  assert.equal(classifyCiPaths(['beiming/sources/core/.cargo/config.toml'], { gitNull: true }).run_rust, true, '任意层级的 .cargo/ 配置必须触发 Rust CI');
});

test('纯 Node 非渲染后端逻辑分流：tests/chaos、tests/invariants 跳 12 路 render 并保 check/unit/unit-node24/windows；触及渲染/共享/构建路径一律 fail-closed', () => {
  // 1) core/api/ 承载 FFmpeg 媒体链路（mux-codec 等），已从纯 Node 非渲染后端白名单移出：必须跑含 FFmpeg 的 render (tests-rest-b)，不得跳过
  for (const p of ['core/api/mux-codec.mjs', 'core/api/sample-r3.test.mjs']) {
    const r = classifyCiPaths([p], { gitNull: true });
    assert.equal(r.docs_or_site_only, false, p);
    assert.equal(r.pure_backend_only, false, `${p} 不是纯 Node 非渲染后端路径`);
    assert.equal(r.run_render, true, `${p} 必须保留 render`);
    assert.equal(r.run_windows, true, p);
    assert.ok(r.plan.render.some(l => l.part === 'tests-rest-b'), `${p} 必须跑含 FFmpeg 的 render (tests-rest-b)`);
  }
  // 只改 core/api/ 源码：精准分流到受影响的分片，不跑 golden / smoke，且 halves=['b'] 不占用 tests-beiming-a
  const rApiCode = classifyCiPaths(['core/api/mux-codec.mjs'], { gitNull: true, renderRunner: 'hybrid' });
  assert.equal(rApiCode.route.testOnly, false);
  assert.ok(!rApiCode.plan.render.some(l => l.part === 'golden' || l.part === 'smoke'), 'core/api/ 源码不触及 pixelPaths/smokePaths，不应跑 render (golden/smoke)');
  assert.ok(!rApiCode.plan.render.some(l => Array.isArray(l.runs_on)), 'core/api/ 源码 hybrid 模式下应 0 占用自托管槽位');
  // 只改 core/api/ 普通测试文件（未被其他域引用）：按 testOnly 仅跑 core 域受影响分片
  const rApiTest = classifyCiPaths(['core/api/sample-r3.test.mjs'], { gitNull: true });
  assert.equal(rApiTest.route.testOnly, true);
  assert.equal(rApiTest.plan.full, false);
  assert.deepEqual(rApiTest.plan.render.map(l => l.part), ['tests-rest-b']);

  // 被其他域读取的测试文件（已登记进 TESTS_READ_BY_OTHERS）：改它一律 fail-closed 全量
  const rSharedTest = classifyCiPaths(['beiming/jobs/safety.test.mjs'], { gitNull: true });
  assert.equal(rSharedTest.route, null);
  assert.equal(rSharedTest.plan.full, true);
  assert.equal(rSharedTest.pure_backend_only, false);
  assert.equal(rSharedTest.run_render, true);

  // 2) core/jobs/ 被 core/api/ 与 render (tests-render-env) 域测试直接导入，已从纯 Node 非渲染后端白名单移出：必须跑受影响的 render 分片
  for (const paths of [
    ['core/jobs/x.mjs', 'AGENTS.md', 'changelog.d/fix-jobs.fixed.md'],
    ['core/jobs/local-executor.mjs'],
  ]) {
    const rJobs = classifyCiPaths(paths, { gitNull: true });
    assert.equal(rJobs.docs_or_site_only, false, paths.join(', '));
    assert.equal(rJobs.pure_backend_only, false, `${paths.join(', ')} 不是纯 Node 非渲染后端路径`);
    assert.equal(rJobs.run_render, true, `${paths.join(', ')} 必须保留 render`);
    assert.equal(rJobs.run_windows, true, paths.join(', '));
    assert.equal(rJobs.run_env_smoke, paths[0] === 'core/jobs/local-executor.mjs', `${paths.join(', ')}：随包发的文件才要真装一遍`);
    assert.equal(rJobs.run_rust, false, paths.join(', '));
    assert.ok(rJobs.plan.render.some(l => l.part === 'tests-rest-b'), `${paths.join(', ')} 必须跑含 FFmpeg 的 render (tests-rest-b)`);
    assert.ok(rJobs.plan.render.some(l => l.part === 'tests-render-env'), `${paths.join(', ')} 必须跑受影响的 render (tests-render-env)`);
  }

  // 3) 纯 tests/chaos/ 与 tests/invariants/：跳过 render，精准命中对应 unit / windows 分片
  const rChaos = classifyCiPaths(['tests/chaos/chaos-01.test.mjs'], { gitNull: true });
  assert.equal(rChaos.docs_or_site_only, false);
  assert.equal(rChaos.pure_backend_only, true);
  assert.equal(rChaos.run_render, false);
  assert.equal(rChaos.run_windows, true);
  assert.deepEqual(rChaos.plan.unit.map(l => l.part), ['tests-rest-b']);
  assert.deepEqual(rChaos.plan.windows.map(l => l.part), ['core', 'tests-other']);

  const rInv = classifyCiPaths(['tests/invariants/inv-x.test.mjs'], { gitNull: true });
  assert.equal(rInv.docs_or_site_only, false);
  assert.equal(rInv.pure_backend_only, true);
  assert.equal(rInv.run_render, false);
  assert.equal(rInv.run_windows, true);
  assert.deepEqual(rInv.plan.unit.map(l => l.part), ['tests-rest-b']);
  assert.deepEqual(rInv.plan.windows.map(l => l.part), ['core', 'tests-api-prod']);

  // 4) 任意越界路径（单独或与验证通过白名单的 PURE_BASE 混改）一律 fail-closed 强制 run_render=true（EXP-PR26-P2-5）
  const PURE_BASE = 'tests/chaos/chaos-01.test.mjs';
  assert.equal(isPureBackendNodePath(PURE_BASE, { gitNull: true }), true, `${PURE_BASE} 必须命中纯 Node 非渲染后端白名单，防止后续 Fail-Closed 断言空转`);
  const rPureBase = classifyCiPaths([PURE_BASE], { gitNull: true });
  assert.equal(rPureBase.pure_backend_only, true, `${PURE_BASE} 基线必须 pure_backend_only=true`);
  assert.equal(rPureBase.run_render, false, `${PURE_BASE} 基线必须 run_render=false`);
  assert.equal(rPureBase.run_windows, true, `${PURE_BASE} 基线必须 run_windows=true`);
  const mustRunRender = [
    'engine/render/video.mjs',
    'engine/look/look.mjs',
    'beiming/api/server.mjs',
    'beiming/jobs/remote.mjs',
    'packages/audio/bs1770.mjs',
    'tools/baseline/sets.json',
    'public/index.html',
    'docs/style-baselines/POLICY.md',
    '.github/workflows/ci.yml',
    'package.json',
    'package-lock.json',
    'core/foundation/config.mjs',
    'core/kernel/time.mjs',
    'core/comp/alpha-over.mjs',
    'core/backends/frame-packet.mjs',
    'core/unknown/x.mjs',
    'core/api/package.json',
    'core/api/requirements.lock',
    'core/api/foo.py',
    'core/api/shader.wgsl',
    'core/api/page.html',
    'core/jobs/index.mjs',
    'core/jobs/x.rs',
    'tests/chaos/suite.json',
    'tests/invariants/selftest.test.mjs',
    'Core/api/index.mjs',
    'core/api/../engine/a.mjs',
    // 命中当前活跃白名单前缀（tests/chaos/、tests/invariants/）的 9 条子守卫负测向量，确保不因前缀短路而空转
    'tests/chaos/package.json',
    'tests/invariants/requirements.lock',
    'tests/chaos/foo.py',
    'tests/chaos/shader.wgsl',
    'tests/chaos/page.html',
    'tests/chaos/x.rs',
    'tests/chaos/.cargo/config.json',
    'Tests/chaos/chaos-01.test.mjs',
    'tests/chaos/../engine/a.mjs',
  ];
  for (const p of mustRunRender) {
    assert.equal(isPureBackendNodePath(p, { gitNull: true }), false, `不得判为纯 Node 非渲染后端路径：${p}`);
    const r = classifyCiPaths([PURE_BASE, p], { gitNull: true });
    assert.equal(r.pure_backend_only, false, `混入 ${p} 时 pure_backend_only 必须为 false`);
    assert.equal(r.run_render, true, `混入 ${p} 时必须 fail-closed 输出 run_render=true`);
  }

  // 5) 大小写冲突、treeError、空变更与 --full 一律 fail-closed（run_render=true）
  for (const r of [
    classifyCiPaths([PURE_BASE], { gitNull: true, treeError: true }),
    classifyCiPaths([PURE_BASE], { gitNull: true, treePaths: ['tests/chaos/Chaos-01.test.mjs', PURE_BASE] }),
    classifyCiPaths([], { gitNull: true }),
  ]) {
    assert.equal(r.pure_backend_only, false);
    assert.equal(r.run_render, true);
    assert.equal(r.run_windows, true);
  }
  const fullHybrid = spawnSync(process.execPath, [CLI, '--full', '--render-runner', 'hybrid'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(fullHybrid.status, 0, fullHybrid.stderr);
  assert.match(fullHybrid.stdout, /^docs_or_site_only=false$/m);
  assert.match(fullHybrid.stdout, /^run_render=true$/m);
  assert.match(fullHybrid.stdout, /^run_windows=true$/m);
  const fullPlan = JSON.parse(/^plan=(.+)$/m.exec(fullHybrid.stdout)[1]);
  assert.equal(fullPlan.full, true);
  assert.equal(fullPlan.render.length, 12);
  const isolatedParts = fullPlan.render.filter(l => Array.isArray(l.runs_on)).map(l => l.part).sort();
  assert.deepEqual(isolatedParts, ['golden', 'smoke', 'tests-audio-a', 'tests-beiming-a']);
  for (const l of fullPlan.render) {
    if (isolatedParts.includes(l.part)) assert.deepEqual(l.runs_on, ['self-hosted', 'linux', 'x64', 'ci-isolated-cpu']);
    else assert.equal(l.runs_on, 'ubuntu-24.04');
  }
  // 确认拆分后的 render (tests-rest-a) / (tests-rest-b) 均留在托管 ubuntu-24.04，且全量 plan 绝不含 ci-light-cpu
  assert.equal(fullPlan.render.find(l => l.part === 'tests-rest-a')?.runs_on, 'ubuntu-24.04');
  assert.equal(fullPlan.render.find(l => l.part === 'tests-rest-b')?.runs_on, 'ubuntu-24.04');
  assert.doesNotMatch(JSON.stringify(fullPlan), /ci-light-cpu/, '矩阵计划（unit/render/windows）绝不得路由到 ci-light-cpu');
});

// 前八行是 GITHUB_OUTPUT 键值（含 run_env_smoke_macos 与 env_smoke_macos_reason），第九行 plan=<JSON>（分片计划，由 ci-plan.test.mjs 核对）
const kvLines = r => r.stdout.replace(/^plan=.*\n/m, '').replace(/^env_smoke_macos_reason=.+\n/m, 'env_smoke_macos_reason=<non-empty>\n');

test('Draft PR 快检门控（is_draft）：仅非空直接 PR 且未树出错时为 true，--full / 空变更 / treeError 一律 Fail-Closed 为 false', () => {
  const dCode = classifyCiPaths(['engine/render/video.mjs'], { gitNull: true, draft: true });
  assert.equal(dCode.is_draft, true);
  assert.equal(dCode.run_render, true, 'Draft 保留真实路径需求 run_render=true，供汇总门显式拒绿而非伪造跳过');
  assert.equal(dCode.run_windows, true);
  assert.equal(dCode.run_env_smoke, true);

  const dDocs = classifyCiPaths(['README.md'], { gitNull: true, draft: true });
  assert.equal(dDocs.is_draft, true);
  assert.equal(dDocs.docs_or_site_only, true);
  assert.equal(dDocs.run_render, false);
  assert.equal(dDocs.run_windows, false);

  for (const r of [
    classifyCiPaths([], { gitNull: true, draft: true }),
    classifyCiPaths(['engine/render/video.mjs'], { gitNull: true, draft: true, treeError: true }),
    classifyCiPaths(['engine/render/video.mjs'], { gitNull: true, draft: false }),
  ]) {
    assert.equal(r.is_draft, false);
  }

  // CLI：--full --draft（等价 CI_FULL_ONLY=true / push main / workflow_call）必须输出 is_draft=false
  const fullDraft = spawnSync(process.execPath, [CLI, '--full', '--draft', '--render-runner', 'hybrid'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(fullDraft.status, 0, fullDraft.stderr);
  assert.match(fullDraft.stdout, /^is_draft=false$/m);
  assert.match(fullDraft.stdout, /^run_render=true$/m);

  // CLI：真实仓库下 --tia 精准收窄 core/backends/webgpu/host.mjs（作为统一离屏宿主被 engine/offscreen 与 tools/baseline 引用，
  // 因此保留 golden / smoke / tests-beiming-a 三个自托管槽位 + 四个托管 ubuntu 槽位，不跑无关的 engine / audio / beiming-b）
  const tiaRun = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'HEAD', '--tia', '--render-runner', 'hybrid'], {
    cwd: REPO,
    input: Buffer.from('core/backends/webgpu/host.mjs\0'),
    encoding: 'utf8',
  });
  assert.equal(tiaRun.status, 0, tiaRun.stderr);
  assert.match(tiaRun.stdout, /^is_draft=false$/m);
  const tiaPlan = JSON.parse(/^plan=(.+)$/m.exec(tiaRun.stdout)[1]);
  assert.deepEqual(tiaPlan.render.map(l => l.part), ['golden', 'smoke', 'tests-beiming-a', 'tests-render-env', 'tests-beiming-c', 'tests-rest-a', 'tests-rest-b']);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(tiaPlan.render[i].runs_on, ['self-hosted', 'linux', 'x64', 'ci-isolated-cpu']);
  }
  for (let i = 3; i < tiaPlan.render.length; i++) {
    assert.equal(tiaPlan.render[i].runs_on, 'ubuntu-24.04');
  }
});

test('CLI：--null 与真实 git diff -z 管道兼容中文路径并输出八行 GITHUB_OUTPUT 键值与一行 plan=', t => {
  const { root, cleanup } = makeRepo({
    'README.md': '初版\n',
    'docs/中文说明.md': '初版\n',
    'site/index.html': '<h1>ok</h1>\n',
  }, { git: true });
  t.after(cleanup);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'doc-pr');
  fs.writeFileSync(path.join(root, 'docs/中文说明.md'), '二版\n');
  fs.writeFileSync(path.join(root, 'site/index.html'), '<h1>v2</h1>\n');
  git('add', '.');
  git('commit', '-q', '-m', 'docs update');
  const head = git('rev-parse', 'HEAD');

  const diffBuf = execFileSync('git', ['-C', root, 'diff', '-z', '--name-only', '--no-renames', `${base}...${head}`]);
  const r1 = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'HEAD'], { cwd: root, input: diffBuf, encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(kvLines(r1), 'docs_or_site_only=true\nrun_render=false\nrun_windows=false\nrun_env_smoke=false\nrun_env_smoke_macos=false\nenv_smoke_macos_reason=<non-empty>\nrun_rust=false\nis_draft=false\n');

  // --tree-ref 指向不存在引用时 fail-closed（不得跳过，is_draft=false）
  const rBadRef = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'refs/heads/does-not-exist', '--draft'], { cwd: root, input: diffBuf, encoding: 'utf8' });
  assert.equal(rBadRef.status, 0, rBadRef.stderr);
  assert.equal(kvLines(rBadRef), 'docs_or_site_only=false\nrun_render=true\nrun_windows=true\nrun_env_smoke=true\nrun_env_smoke_macos=true\nenv_smoke_macos_reason=<non-empty>\nrun_rust=true\nis_draft=false\n');

  // 真实 git 树中同时存在 docs/CLI.md 与 docs/cli.md/readme.md（经索引构树，兼容大小写不敏感宿主文件系统）→ --tree-ref 必须拦截
  const blobCli = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '# CLI\n', encoding: 'utf8' }).trim();
  const blobSub = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '# nested\n', encoding: 'utf8' }).trim();
  const baseIdx = path.join(root, '.git/index.collision-base');
  const headIdx = path.join(root, '.git/index.collision-head');
  const gitWithIdx = (idx, ...args) => execFileSync('git', ['-C', root, ...args], {
    env: { ...process.env, GIT_INDEX_FILE: idx },
    encoding: 'utf8',
  }).trim();
  gitWithIdx(baseIdx, 'read-tree', head);
  gitWithIdx(baseIdx, 'update-index', '--add', '--cacheinfo', `100644,${blobCli},docs/CLI.md`);
  const baseTree = gitWithIdx(baseIdx, 'write-tree');
  const baseColCommit = git('commit-tree', baseTree, '-p', head, '-m', 'add docs/CLI.md');
  gitWithIdx(headIdx, 'read-tree', baseColCommit);
  gitWithIdx(headIdx, 'update-index', '--add', '--cacheinfo', `100644,${blobSub},docs/cli.md/readme.md`);
  const headTree = gitWithIdx(headIdx, 'write-tree');
  const headColCommit = git('commit-tree', headTree, '-p', baseColCommit, '-m', 'add docs/cli.md/readme.md');
  const diffCol = execFileSync('git', ['-C', root, 'diff', '-z', '--name-only', '--no-renames', `${baseColCommit}...${headColCommit}`]);
  const rCol = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', headColCommit], { cwd: root, input: diffCol, encoding: 'utf8' });
  assert.equal(rCol.status, 0, rCol.stderr);
  assert.equal(kvLines(rCol), 'docs_or_site_only=false\nrun_render=true\nrun_windows=true\nrun_env_smoke=true\nrun_env_smoke_macos=true\nenv_smoke_macos_reason=<non-empty>\nrun_rust=true\nis_draft=false\n');
  assert.match(rCol.stderr, /大小写/);

  // 混入许可/导演文档/案例说明 → 触发渲染与全量检查，但仍安全跳过 Windows CI 与 macOS env-smoke
  fs.mkdirSync(path.join(root, 'routes/directing'), { recursive: true });
  fs.mkdirSync(path.join(root, 'cases'), { recursive: true });
  fs.writeFileSync(path.join(root, 'REUSE.toml'), 'version = 1\n');
  fs.writeFileSync(path.join(root, 'routes/directing/DIRECTING.md'), '# directing\n');
  fs.writeFileSync(path.join(root, 'cases/NOTICES.md'), '# notices\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add license and directing docs');
  const head2 = git('rev-parse', 'HEAD');
  const diffBuf2 = execFileSync('git', ['-C', root, 'diff', '-z', '--name-only', '--no-renames', `${base}...${head2}`]);
  const r2 = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'HEAD'], { cwd: root, input: diffBuf2, encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(kvLines(r2), 'docs_or_site_only=false\nrun_render=true\nrun_windows=false\nrun_env_smoke=true\nrun_env_smoke_macos=false\nenv_smoke_macos_reason=<non-empty>\nrun_rust=false\nis_draft=false\n');

  // 再混入一个普通 JS 工具代码文件 → 必须切回 run_render=true 且 run_windows=true；非 Rust、非 macOS 环境敏感，run_rust 与 run_env_smoke_macos 均为 false
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools/x.mjs'), 'export const x = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add code');
  const head3 = git('rev-parse', 'HEAD');
  const diffBuf3 = execFileSync('git', ['-C', root, 'diff', '-z', '--name-only', '--no-renames', `${base}...${head3}`]);
  const r3 = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'HEAD'], { cwd: root, input: diffBuf3, encoding: 'utf8' });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(kvLines(r3), 'docs_or_site_only=false\nrun_render=true\nrun_windows=true\nrun_env_smoke=true\nrun_env_smoke_macos=false\nenv_smoke_macos_reason=<non-empty>\nrun_rust=false\nis_draft=false\n');

  // 同一代码提交传 --draft → 输出 is_draft=true 且保留 run_render=true / run_windows=true / run_env_smoke=true
  const r3Draft = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'HEAD', '--draft'], { cwd: root, input: diffBuf3, encoding: 'utf8' });
  assert.equal(r3Draft.status, 0, r3Draft.stderr);
  assert.equal(kvLines(r3Draft), 'docs_or_site_only=false\nrun_render=true\nrun_windows=true\nrun_env_smoke=true\nrun_env_smoke_macos=false\nenv_smoke_macos_reason=<non-empty>\nrun_rust=false\nis_draft=true\n');

  // 纯后端 tests/chaos + AGENTS.md + changelog.d 片段通过 CLI --null 管道输出 run_render=false, run_windows=true
  git('checkout', '-q', '-b', 'pure-backend-pr', base);
  fs.mkdirSync(path.join(root, 'tests/chaos'), { recursive: true });
  fs.mkdirSync(path.join(root, 'changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/chaos/chaos-01.test.mjs'), 'export const chaos = 1;\n');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# agents\n');
  fs.writeFileSync(path.join(root, 'changelog.d/api.added.md'), '- api\n');
  git('add', '.');
  git('commit', '-q', '-m', 'pure backend');
  const head4 = git('rev-parse', 'HEAD');
  const diffBuf4 = execFileSync('git', ['-C', root, 'diff', '-z', '--name-only', '--no-renames', `${base}...${head4}`]);
  const r4 = spawnSync(process.execPath, [CLI, '--null', '--tree-ref', 'HEAD', '--render-runner', 'hybrid'], { cwd: root, input: diffBuf4, encoding: 'utf8' });
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(kvLines(r4), 'docs_or_site_only=false\nrun_render=false\nrun_windows=true\nrun_env_smoke=false\nrun_env_smoke_macos=false\nenv_smoke_macos_reason=<non-empty>\nrun_rust=false\nis_draft=false\n');
});

test('ENABLE_LIGHT_CI_RUNNER fail-closed 回归：fork PR / 变量未开 / 变量非精确 true 一律回落 ["ubuntu-24.04"]，仅可信来源且精确 true 才路由至 ci-light-cpu', () => {
  const ci = parseYaml(fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8'), { strict: true, uniqueKeys: true });
  const runnerStep = ci.jobs.filter.steps.find(s => s.id === 'runner');
  assert.ok(runnerStep, 'filter 缺少 id: runner 零检出判定步骤');
  assert.equal(runnerStep.env?.ENABLE_LIGHT_CI_RUNNER, '${{ vars.ENABLE_LIGHT_CI_RUNNER }}');
  assert.equal(ci.jobs.filter.outputs?.light_runs_on, '${{ steps.runner.outputs.light_runs_on }}');

  // ci-filter.mjs 的计划绝不给任何 render / unit / windows 矩阵注入 ci-light-cpu
  for (const mode of ['false', 'true', 'hybrid']) {
    const res = classifyCiPaths(['engine/render/video.mjs'], { gitNull: true, renderRunner: mode });
    assert.doesNotMatch(JSON.stringify(res.plan), /ci-light-cpu/, `renderRunner=${mode} 不得把重型矩阵路由到 ci-light-cpu`);
  }

  if (process.platform === 'win32') return;
  const HOSTED = '["ubuntu-24.04"]';
  const LIGHT = '["self-hosted","linux","x64","ci-light-cpu"]';
  const baseEnv = {
    ENABLE_ISOLATED_CI_RUNNERS: 'false',
    ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false',
    ENABLE_ISOLATED_MACOS_CI_RUNNER: 'false',
    ENABLE_LIGHT_CI_RUNNER: 'true',
    EVENT_NAME: 'pull_request',
    FROM_CALL: '',
    REPO_FULL_NAME: 'zz8011/beiming-engine',
    GIT_REF: 'refs/pull/99/merge',
    PR_HEAD_REPO: 'zz8011/beiming-engine',
    PR_AUTHOR_ASSOC: 'OWNER',
    PR_USER_TYPE: 'User',
  };
  const cases = [
    ['变量未设', { ENABLE_LIGHT_CI_RUNNER: '' }, HOSTED],
    ['变量为 false', { ENABLE_LIGHT_CI_RUNNER: 'false' }, HOSTED],
    ['变量非精确 true（TRUE）', { ENABLE_LIGHT_CI_RUNNER: 'TRUE' }, HOSTED],
    ['变量非精确 true（True）', { ENABLE_LIGHT_CI_RUNNER: 'True' }, HOSTED],
    ['变量非精确 true（1）', { ENABLE_LIGHT_CI_RUNNER: '1' }, HOSTED],
    ['变量带空白（" true"）', { ENABLE_LIGHT_CI_RUNNER: ' true' }, HOSTED],
    ['变量为其他字符串（light）', { ENABLE_LIGHT_CI_RUNNER: 'light' }, HOSTED],
    ['fork PR + OWNER', { PR_HEAD_REPO: 'external/beiming-engine', PR_AUTHOR_ASSOC: 'OWNER' }, HOSTED],
    ['fork PR + CONTRIBUTOR', { PR_HEAD_REPO: 'external/beiming-engine', PR_AUTHOR_ASSOC: 'CONTRIBUTOR' }, HOSTED],
    ['Bot PR + OWNER', { PR_USER_TYPE: 'Bot', PR_AUTHOR_ASSOC: 'OWNER' }, HOSTED],
    ['同仓 PR + CONTRIBUTOR', { PR_AUTHOR_ASSOC: 'CONTRIBUTOR' }, HOSTED],
    ['workflow_call 复用（FROM_CALL=true）', { FROM_CALL: 'true' }, HOSTED],
    ['workflow_call 复用（FROM_CALL=false）', { FROM_CALL: 'false' }, HOSTED],
    ['push 非 main 分支', { EVENT_NAME: 'push', GIT_REF: 'refs/heads/feat/x' }, HOSTED],
    ['同仓 OWNER PR + 精确 true', {}, LIGHT],
    ['同仓 MEMBER PR + 精确 true', { PR_AUTHOR_ASSOC: 'MEMBER' }, LIGHT],
    ['同仓 COLLABORATOR PR + 精确 true', { PR_AUTHOR_ASSOC: 'COLLABORATOR' }, LIGHT],
    ['push main + 精确 true', { EVENT_NAME: 'push', GIT_REF: 'refs/heads/main' }, LIGHT],
    ['workflow_dispatch + 精确 true', { EVENT_NAME: 'workflow_dispatch', GIT_REF: 'refs/heads/main' }, LIGHT],
  ];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-light-filter-'));
  try {
    const outFile = path.join(tmp, 'github_output.txt');
    for (const [label, overrides, want] of cases) {
      fs.writeFileSync(outFile, '');
      const env = { GITHUB_OUTPUT: outFile, ...baseEnv, ...overrides };
      const r = spawnSync('bash', ['-c', runnerStep.run], { cwd: tmp, env, encoding: 'utf8' });
      assert.equal(r.status, 0, `[${label}] 执行失败：${r.stderr}`);
      const m = /^light_runs_on=(.+)$/m.exec(fs.readFileSync(outFile, 'utf8'));
      assert.ok(m, `[${label}] 缺少 light_runs_on 输出`);
      assert.equal(m[1], want, `[${label}] light_runs_on 应为 ${want}，实际为 ${m[1]}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ENABLE_ISOLATED_MACOS_CI_RUNNER 与 HOSTED_MACOS_RUNNER fail-closed 回归：默认路由 ["macos-15"]、仅允许白名单 macos-15/macos-26 覆写且非法值报错拒绝，仅可信来源且精确 true 才路由至 ci-isolated-macos，且保持 env-smoke (macos-26) 兼容', () => {
  const ci = parseYaml(fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8'), { strict: true, uniqueKeys: true });
  const runnerStep = ci.jobs.filter.steps.find(s => s.id === 'runner');
  assert.ok(runnerStep, 'filter 缺少 id: runner 零检出判定步骤');
  assert.equal(runnerStep.env?.ENABLE_ISOLATED_MACOS_CI_RUNNER, '${{ vars.ENABLE_ISOLATED_MACOS_CI_RUNNER }}');
  assert.equal(runnerStep.env?.HOSTED_MACOS_RUNNER, '${{ vars.HOSTED_MACOS_RUNNER }}');
  assert.equal(ci.jobs.filter.outputs?.macos_runs_on, '${{ steps.runner.outputs.macos_runs_on }}');

  const envSmokeMatrix = ci.jobs['env-smoke-matrix'];
  assert.equal(envSmokeMatrix.name, 'env-smoke (${{ matrix.os }})');
  assert.equal(
    envSmokeMatrix['runs-on'],
    "${{ matrix.os == 'macos-26' && fromJSON(needs.filter.outputs.macos_runs_on || '[\"macos-15\"]') || (matrix.os == 'windows-2025' && fromJSON('[\"windows-2025\"]') || fromJSON('[\"ubuntu-24.04\"]')) }}",
  );
  assert.equal(
    envSmokeMatrix.strategy.matrix.include,
    "${{ github.event_name == 'pull_request' && toJSON(inputs.from_call) == 'null' && vars.CI_FULL_ONLY != 'true' && needs.filter.outputs.run_env_smoke_macos == 'false' && fromJSON('[{\"os\":\"ubuntu-24.04\"},{\"os\":\"windows-2025\"}]') || fromJSON('[{\"os\":\"ubuntu-24.04\"},{\"os\":\"macos-26\"},{\"os\":\"windows-2025\"}]') }}",
  );
  const envSmokeGate = ci.jobs['env-smoke'];
  const expectedLegsStep = envSmokeGate.steps.find(s => s.env?.EXPECTED_LEGS);
  assert.ok(expectedLegsStep, 'env-smoke 缺少 EXPECTED_LEGS');
  assert.deepEqual(expectedLegsStep.env.EXPECTED_LEGS.trim().split(/\r?\n/).map(s => s.trim()), [
    'env-smoke (ubuntu-24.04)',
    'env-smoke (macos-26)',
    'env-smoke (windows-2025)',
  ]);

  if (process.platform === 'win32') return;
  const HOSTED = '["macos-15"]';
  const HOSTED_26 = '["macos-26"]';
  const ISOLATED = '["self-hosted","macOS","ARM64","ci-isolated-macos"]';
  const baseEnv = {
    ENABLE_ISOLATED_CI_RUNNERS: 'false',
    ENABLE_ISOLATED_WIN_CI_RUNNERS: 'false',
    ENABLE_ISOLATED_MACOS_CI_RUNNER: 'true',
    HOSTED_MACOS_RUNNER: '',
    ENABLE_LIGHT_CI_RUNNER: 'false',
    EVENT_NAME: 'pull_request',
    FROM_CALL: '',
    REPO_FULL_NAME: 'zz8011/beiming-engine',
    GIT_REF: 'refs/pull/99/merge',
    PR_HEAD_REPO: 'zz8011/beiming-engine',
    PR_AUTHOR_ASSOC: 'OWNER',
    PR_USER_TYPE: 'User',
  };
  const cases = [
    ['变量未设', { ENABLE_ISOLATED_MACOS_CI_RUNNER: '' }, HOSTED],
    ['变量为 false', { ENABLE_ISOLATED_MACOS_CI_RUNNER: 'false' }, HOSTED],
    ['变量非精确 true（TRUE）', { ENABLE_ISOLATED_MACOS_CI_RUNNER: 'TRUE' }, HOSTED],
    ['变量非精确 true（True）', { ENABLE_ISOLATED_MACOS_CI_RUNNER: 'True' }, HOSTED],
    ['变量非精确 true（1）', { ENABLE_ISOLATED_MACOS_CI_RUNNER: '1' }, HOSTED],
    ['变量带空白（" true"）', { ENABLE_ISOLATED_MACOS_CI_RUNNER: ' true' }, HOSTED],
    ['HOSTED_MACOS_RUNNER=macos-15', { ENABLE_ISOLATED_MACOS_CI_RUNNER: 'false', HOSTED_MACOS_RUNNER: 'macos-15' }, HOSTED],
    ['HOSTED_MACOS_RUNNER=macos-26 零代码回切', { ENABLE_ISOLATED_MACOS_CI_RUNNER: 'false', HOSTED_MACOS_RUNNER: 'macos-26' }, HOSTED_26],
    ['HOSTED_MACOS_RUNNER=macos-26 但隔离开启且来源可信仍走自托管', { ENABLE_ISOLATED_MACOS_CI_RUNNER: 'true', HOSTED_MACOS_RUNNER: 'macos-26' }, ISOLATED],
    ['fork PR + OWNER', { PR_HEAD_REPO: 'external/beiming-engine', PR_AUTHOR_ASSOC: 'OWNER' }, HOSTED],
    ['Bot PR + OWNER', { PR_USER_TYPE: 'Bot', PR_AUTHOR_ASSOC: 'OWNER' }, HOSTED],
    ['同仓 PR + NONE', { PR_AUTHOR_ASSOC: 'NONE' }, HOSTED],
    ['同仓 PR + FIRST_TIME_CONTRIBUTOR', { PR_AUTHOR_ASSOC: 'FIRST_TIME_CONTRIBUTOR' }, HOSTED],
    ['同仓 PR + CONTRIBUTOR', { PR_AUTHOR_ASSOC: 'CONTRIBUTOR' }, HOSTED],
    ['workflow_call 复用（FROM_CALL=true）', { FROM_CALL: 'true' }, HOSTED],
    ['workflow_call 复用（FROM_CALL=false）', { FROM_CALL: 'false' }, HOSTED],
    ['push 非 main 分支', { EVENT_NAME: 'push', GIT_REF: 'refs/heads/feat/x' }, HOSTED],
    ['同仓 OWNER PR + 精确 true', {}, ISOLATED],
    ['同仓 MEMBER PR + 精确 true', { PR_AUTHOR_ASSOC: 'MEMBER' }, ISOLATED],
    ['同仓 COLLABORATOR PR + 精确 true', { PR_AUTHOR_ASSOC: 'COLLABORATOR' }, ISOLATED],
    ['push main + 精确 true', { EVENT_NAME: 'push', GIT_REF: 'refs/heads/main' }, ISOLATED],
    ['workflow_dispatch + 精确 true', { EVENT_NAME: 'workflow_dispatch', GIT_REF: 'refs/heads/main' }, ISOLATED],
  ];
  const badHostedCases = ['macos-latest', 'macos-14', 'macos-15-large', 'ubuntu-24.04', '["macos-15"]', ' macos-15', 'macos-15 ', 'MACOS-26', '   '];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-macos-filter-'));
  try {
    const outFile = path.join(tmp, 'github_output.txt');
    for (const [label, overrides, want] of cases) {
      fs.writeFileSync(outFile, '');
      const env = { GITHUB_OUTPUT: outFile, ...baseEnv, ...overrides };
      const r = spawnSync('bash', ['-c', runnerStep.run], { cwd: tmp, env, encoding: 'utf8' });
      assert.equal(r.status, 0, `[${label}] 执行失败：${r.stderr}`);
      const m = /^macos_runs_on=(.+)$/m.exec(fs.readFileSync(outFile, 'utf8'));
      assert.ok(m, `[${label}] 缺少 macos_runs_on 输出`);
      assert.equal(m[1], want, `[${label}] macos_runs_on 应为 ${want}，实际为 ${m[1]}`);
    }
    for (const bad of badHostedCases) {
      for (const iso of ['false', 'true']) {
        fs.writeFileSync(outFile, '');
        const env = { GITHUB_OUTPUT: outFile, ...baseEnv, ENABLE_ISOLATED_MACOS_CI_RUNNER: iso, HOSTED_MACOS_RUNNER: bad };
        const r = spawnSync('bash', ['-c', runnerStep.run], { cwd: tmp, env, encoding: 'utf8' });
        assert.notEqual(r.status, 0, `[HOSTED_MACOS_RUNNER=${JSON.stringify(bad)}, iso=${iso}] 必须 fail-closed 退出非 0`);
        assert.match(r.stdout, /::error::HOSTED_MACOS_RUNNER 非法值/);
        assert.equal(fs.readFileSync(outFile, 'utf8'), '', `[HOSTED_MACOS_RUNNER=${JSON.stringify(bad)}, iso=${iso}] 失败时不得写入 GITHUB_OUTPUT`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('env-smoke macOS 腿 fail-closed 精准路径分流（run_env_smoke_macos）：覆盖全部必跑触发、4 个挂起 PR / item:2576 精准跳过、scripts/ 完整清单与跨平台路径边界', () => {
  const j = (...segs) => segs.join('/');
  let mustRunCount = 0;
  let skipCount = 0;

  // 1) 非 PR 事件与 CI_FULL_ONLY / full 一律 100% 必跑 macOS（哪怕只改纯业务包或 README）
  for (const [label, opts] of [
    ['push main + aesthetic-gates', { eventName: 'push' }],
    ['push main + README', { eventName: 'push' }],
    ['schedule', { eventName: 'schedule' }],
    ['workflow_dispatch', { eventName: 'workflow_dispatch' }],
    ['workflow_call (release.yml)', { eventName: 'workflow_call' }],
    ['未知事件', { eventName: 'merge_group' }],
    ['空事件名', { eventName: '' }],
    ['CI_FULL_ONLY=true (boolean)', { eventName: 'pull_request', ciFullOnly: true }],
    ['CI_FULL_ONLY=true (string)', { eventName: 'pull_request', ciFullOnly: 'true' }],
    ['full=true', { eventName: 'pull_request', full: true }],
  ]) {
    const sample = label.includes('README') ? ['README.md'] : [j('packages', 'aesthetic-gates', 'index.mjs')];
    const r = planEnvSmokeMacos(sample, opts);
    assert.equal(r.run_env_smoke_macos, true, `[${label}] 必须强制运行 macOS`);
    assert.ok(r.env_smoke_macos_reason && !/[\r\n]/.test(r.env_smoke_macos_reason), `[${label}] 须带单行非空 reason`);
    const c = classifyCiPaths(sample, opts);
    assert.equal(c.run_env_smoke_macos, true, `[${label}] classifyCiPaths 必须同步输出 run_env_smoke_macos=true`);
    mustRunCount++;
  }

  // 2) Fail-Closed 兜底：空变更 / null / undefined / 非数组 / 非字符串 / treeError / 大小写冲突 / 非法路径
  for (const [label, paths, opts] of [
    ['空数组', [], {}],
    ['全空字符串', ['', ''], {}],
    ['null 输入', null, {}],
    ['undefined 输入', undefined, {}],
    ['非数组输入', 'README.md', {}],
    ['非字符串元素', [j('packages', 'aesthetic-gates', 'index.mjs'), 123], {}],
    ['treeError=true', [j('packages', 'aesthetic-gates', 'index.mjs')], { treeError: true }],
    ['大小写冲突', ['docs/cli.md'], { caseCollisions: [{ path: 'docs/cli.md', detail: 'collision' }] }],
    ['路径穿越', ['../package.json'], {}],
    ['空段双斜杠', ['packages//aesthetic-gates/index.mjs'], {}],
    ['Windows 保留设备名', ['packages/aesthetic-gates/CON.mjs'], {}],
    ['gitNull 反斜杠字面量', ['packages\\aesthetic-gates\\index.mjs'], { gitNull: true }],
  ]) {
    const r = planEnvSmokeMacos(paths, opts);
    assert.equal(r.run_env_smoke_macos, true, `fail-closed [${label}] 必须强制运行 macOS`);
    assert.ok(r.env_smoke_macos_reason.length > 0, `fail-closed [${label}] 须带非空 reason`);
    mustRunCount++;
  }

  // 3) 直接 PR 命中装机/环境/原生运行时/工作流/根配置/未知 scripts/ 必跑 macOS（含大小写与 Windows 反斜杠边界）
  const mustRunPaths = [
    'tools/env/doctor.mjs',
    'tools/env/setup.mjs',
    'tools/env/spec.json',
    'tools/env/lib/browser.mjs',
    'tools/casebook.py',
    'tools/ci/clean-microsoft-apt-sources.mjs',
    'package.json',
    'package-lock.json',
    '.nvmrc',
    '.node-version',
    '.npmrc',
    '.python-version',
    'requirements.lock',
    'requirements.in',
    'requirements.txt',
    '.gitattributes',
    'build.sh',
    'engine/native/install.mjs',
    'engine/native/runtime.mjs',
    'engine/pathtrace/runtime.mjs',
    'engine/render/lib/gpu.mjs',
    'engine/render/page.mjs',
    'core/backends/r3d/metal.mjs',
    'core/backends/r3d.mjs',
    'core/backends/r3d-worker.mjs',
    'core/backends/r3d-foo/probe.mjs', // 前缀边界防误放行：r3d* 家族均须命中
    'native/addon.cc',
    'native/index.mjs',
    'packages/r3d/package.json',
    'packages/for3d/package.json',
    'packages/for3d/Cargo.toml',
    'packages/beiming-lookdev-loop/package-lock.json',
    'packages/beiming-lookdev-loop/sub/package.json',
    'docs/package.json',
    'beiming/sources/core/path/src/lib.rs',
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    '.github/actions/setup/action.yml',
    '.githooks/pre-commit',
    'tests/ci/shards.mjs',
    'tests/ci/ci-filter.mjs',
    'tests/ci/workflows.test.mjs',
    'fonts/fonts.lock.json',
    'scripts/setup.sh',
    'scripts/install-macos.mjs',
    'scripts/ci-bootstrap.py',
    'scripts/sbom/install.sh',
    'scripts/sbom/package.json',
    'core/foundation/python.mjs',
    'core/foundation/cli.mjs',
    'core/foundation/workspace.mjs',
    'tools/smoke-packed-packages.mjs',
    'cases/catalog.json',
    // 大小写与 Windows 反斜杠边界（gitNull=false 规范化后不得绕过）
    'TOOLS/ENV/DOCTOR.MJS',
    'PACKAGE.JSON',
    'CORE/BACKENDS/R3D/METAL.MJS',
    'CORE/BACKENDS/R3D-FOO/X.MJS',
    '.GITHUB/WORKFLOWS/CI.YML',
    'TESTS/CI/SHARDS.MJS',
    'tools\\env\\setup.mjs',
    'engine\\native\\install.mjs',
    'core\\backends\\r3d\\metal.mjs',
    'core\\backends\\r3d-foo\\x.mjs',
    '.github\\workflows\\ci.yml',
    'tests\\ci\\shards.mjs',
    'scripts\\setup.sh',
  ];
  for (const p of mustRunPaths) {
    assert.equal(isEnvSmokeMacosSensitivePath(p), true, `应判 macOS env-smoke 敏感：${p}`);
    const r = classifyCiPaths([j('packages', 'aesthetic-gates', 'index.mjs'), p]);
    assert.equal(r.run_env_smoke_macos, true, `混入 ${p} 必须触发 macOS env-smoke`);
    assert.ok(r.env_smoke_macos_reason && !/[\r\n]/.test(r.env_smoke_macos_reason), `${p} 须给出单行非空 reason`);
    // core/backends/r3d*、engine/native/、native/、.github/actions/ 也必须保证外层 run_env_smoke=true，避免整矩阵被跳过
    if (/^(?:core[\\/]+backends[\\/]+r3d|engine[\\/]+native[\\/]+|native[\\/]+|\.github[\\/]+actions[\\/]+|tools[\\/]+env[\\/]+)/i.test(p)) {
      assert.equal(r.run_env_smoke, true, `${p} 必须同时保持 run_env_smoke=true 以防外层跳过 env-smoke-matrix`);
    }
    mustRunCount++;
  }

  // CLI --full 与 --ci-full-only / --event push 一律输出 run_env_smoke_macos=true
  for (const cliArgs of [
    ['--full', '--event', 'push'],
    ['--full', '--ci-full-only', '--event', 'pull_request'],
    ['--full', '--event', 'schedule'],
    ['--full', '--event', 'workflow_call'],
    ['--null', '--event', 'push'],
  ]) {
    const out = spawnSync(process.execPath, [CLI, ...cliArgs], {
      cwd: REPO,
      input: Buffer.from(`${j('packages', 'aesthetic-gates', 'index.mjs')}\0`),
      encoding: 'utf8',
    });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /^run_env_smoke_macos=true$/m, `CLI ${cliArgs.join(' ')} 必须输出 run_env_smoke_macos=true`);
    assert.match(out.stdout, /^env_smoke_macos_reason=.+$/m, `CLI ${cliArgs.join(' ')} 必须输出非空 reason`);
    mustRunCount++;
  }

  // 4) 精准跳过场景：4 个挂起 PR（#328/#329/#334/#335）+ item:2576（未改根 package.json）+ scripts/ 全量已跟踪合规脚本
  const skipScenarios = [
    ['PR #328 (aesthetic-gates)', [
      j('packages', 'aesthetic-gates', 'index.mjs'),
      j('packages', 'aesthetic-gates', 'visual-diff-gate.mjs'),
      j('packages', 'aesthetic-gates', 'visual-diff-gate.test.mjs'),
    ]],
    ['PR #329 (beiming-lookdev-loop + mcp-entries)', [
      j('packages', 'beiming-lookdev-loop', 'contact-sheet.mjs'),
      j('packages', 'beiming-lookdev-loop', 'drivers-mcp.test.mjs'),
      j('packages', 'beiming-lookdev-loop', 'drivers.mjs'),
      j('packages', 'beiming-lookdev-loop', 'index.mjs'),
      j('packages', 'beiming-lookdev-loop', 'lookdev-loop.test.mjs'),
      j('packages', 'beiming-lookdev-loop', 'mcp-server.mjs'),
      j('packages', 'beiming-lookdev-loop', 'metrics.mjs'),
      j('packages', 'beiming-lookdev-loop', 'package.json'),
      j('packages', 'beiming-lookdev-loop', 'png-codec.mjs'),
      j('tools', 'repo-check', 'rules', 'agent', 'mcp-entries.mjs'),
    ]],
    ['PR #334 (beiming-3d-gate + mcp-entries)', [
      j('packages', 'beiming-3d-gate', 'index.mjs'),
      j('packages', 'beiming-3d-gate', 'inspect-glb.mjs'),
      j('packages', 'beiming-3d-gate', 'inspect-glb.test.mjs'),
      j('packages', 'beiming-3d-gate', 'mcp-server.mjs'),
      j('packages', 'beiming-3d-gate', 'package.json'),
      j('packages', 'beiming-3d-gate', 'schemas', 'beiming-3d-gate.mcp.schema.json'),
      j('packages', 'beiming-3d-gate', 'webgpu-gate.mjs'),
      j('packages', 'beiming-3d-gate', 'webgpu-mcp.test.mjs'),
      j('tools', 'repo-check', 'rules', 'agent', 'mcp-entries.mjs'),
    ]],
    ['PR #335 (scene-dsl + core/kernel/schema + scripts/sbom)', [
      j('core', 'kernel', 'schema.mjs'),
      j('packages', 'beiming-scene-dsl', 'ir-validator.mjs'),
      j('packages', 'beiming-scene-dsl', 'scene-dsl.test.mjs'),
      j('packages', 'beiming-scene-dsl', 'schemas', 'beiming-scene-dsl.ir.schema.json'),
      j('packages', 'beiming-scene-dsl', 'tsl-compiler.mjs'),
      j('scripts', 'license-sbom-guard.mjs'),
      j('scripts', 'sbom', 'fs-walk.mjs'),
      j('tests', 'comp', 'license-sbom-guard.test.mjs'),
    ]],
    ['item:2576 (纯 JS 渲染入口与 beiming-page 宿主注入，未改 r3d* / 根 package.json)', [
      j('core', 'backends', 'index.mjs'),
      j('core', 'backends', 'page', 'binary-channel.mjs'),
      j('beiming', 'api', 'render-cli.mjs'),
      j('beiming', 'host', 'page', 'measure.js'),
      j('beiming', 'kernel', 'cli.mjs'),
    ]],
    ['Windows 反斜杠格式的非敏感路径（gitNull=false）', [
      'packages\\aesthetic-gates\\index.mjs',
      'scripts\\sbom\\fs-walk.mjs',
    ]],
  ];
  for (const [label, files] of skipScenarios) {
    const r = classifyCiPaths(files, { gitNull: !label.includes('反斜杠') });
    assert.equal(r.run_env_smoke_macos, false, `[${label}] 应精准跳过 macOS，却命中：${r.macos_blocking.join(', ')}`);
    assert.ok(r.env_smoke_macos_reason && !/[\r\n]/.test(r.env_smoke_macos_reason), `[${label}] 跳过时必须给出单行非空 reason`);
    assert.deepEqual(r.macos_blocking, [], `[${label}] macos_blocking 应为空`);
    skipCount++;
  }
  // item:2576 若同步修改根 package.json，则按规则必跑 macOS
  const item2576WithRootPkg = classifyCiPaths([
    j('core', 'backends', 'index.mjs'),
    j('beiming', 'host', 'page', 'measure.js'),
    'package.json',
  ], { gitNull: true });
  assert.equal(item2576WithRootPkg.run_env_smoke_macos, true, 'item:2576 若改动根 package.json 必须触发 macOS');
  mustRunCount++;

  // 实查仓库当前 scripts/ 全部已跟踪文件：确认非空（0 样本判 FAIL）且全部属于已审计纯合规白名单
  const trackedScripts = execFileSync('git', ['ls-files', '-z', '--', 'scripts'], { cwd: REPO, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  assert.ok(trackedScripts.length >= 11, `scripts/ 真实已跟踪文件数异常偏少：${trackedScripts.length}`);
  const scriptsPlan = planEnvSmokeMacos(trackedScripts, { gitNull: true });
  assert.equal(scriptsPlan.run_env_smoke_macos, false, `现有纯合规 scripts/ 清单不应误触发 macOS：${scriptsPlan.macos_blocking.join(', ')}`);
  skipCount += trackedScripts.length;

  assert.ok(mustRunCount >= 80 && skipCount >= 17, `样本分母不足：mustRun=${mustRunCount}, skip=${skipCount}`);
  console.log(`ENV_SMOKE_MACOS_FILTER must_run=${mustRunCount} precise_skip=${skipCount} tracked_scripts=${trackedScripts.length}`);
});
