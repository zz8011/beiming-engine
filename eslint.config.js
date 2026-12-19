// 北冥仓库 · JavaScript 静态检查（ESLint 扁平配置；按 eslint 10.13.0 实测，9.x 也能用）。
// 改动文件强阻断入口：node tools/repo-check/lint-changed.mjs（缺 node_modules / eslint 时显式退出码 3，绝不静默返回 0）。
// 规则：@eslint/js 的 recommended + no-empty 强阻断（含禁止空 catch {}），未使用变量为警告。
// 运行环境按目录区分：
//   浏览器端  engine/ 各层、src/、lab/、routes/*/template/、site/ 的页面脚本、films/、examples/r3d/title/
//   Node 端   core/、packages/、beiming/、tools/、tests/、.claude/hooks/、.githooks/、各处的 *.test.*、engine/render/、engine/native/ 与 engine/offscreen/ 的 .mjs 入口脚本、examples/r3d/tools/、site/dev/ 的脚本、*.config.*、
//             作品目录里的 tools/*.mjs（离屏对拍之类）
//   两种都给  会把回调交给 page.evaluate 在页面里执行的 Node 脚本：engine/render、engine/native/bridge、tools/site-qa.mjs、tools/rtx、tools/offscreen/compare.mjs、tests/offscreen/glsl-reference.mjs、
//             site/dev、examples/r3d/tools、作品目录里的 tools/*.mjs、beiming/host/page、core/backends/page，以及在测试里搭页面的 *.test.*
//   for3d 包  packages/for3d/ 下的 .mjs 按 Node 端检查；lib/index.mjs 另认 Deno、Bun（它自己判断运行时）；lib/edge.mjs 给边缘与浏览器用，只给浏览器端全局
// 不检查：cases/（第三方快照与历史归档，只读）、packages/r3d/（仓内源码运行时子树，走自身工具链，见 2026-12-07 决定 D21）、各类产物目录、测试夹具（里面有故意写坏的文件）、TypeScript（.ts / .tsx 由 B 路线的原生运行时自己校验）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import globals from 'globals';
import beimingV4ArchPlugin from './tools/eslint-rules/beiming-v4-arch.mjs';

const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));

const BROWSER = [
  'engine/**/*.{js,mjs}', 'src/**/*.js', 'lab/**/*.js', 'routes/**/template/**/*.js', 'site/**/*.js', 'films/**/*.js',
  'examples/r3d/title/*.js', 'beiming/sources/three/**/*.js',
];
// 纯浏览器脚本：虽然落在 beiming/** 下，但只在页面里跑，绝不能拿到 Node 全局（process / Buffer / require）。
// NODE 块必须显式忽略它们，否则后面的 NODE 覆盖会盖掉 BROWSER 的浏览器全局。
const BROWSER_ONLY = [
  'beiming/sources/three/**/*.js',
];
const NODE = [
  'core/**/*.{js,mjs,cjs}', 'packages/**/*.{js,mjs,cjs}', 'beiming/**/*.{js,mjs,cjs}',
  'tools/**/*.{js,mjs,cjs}', 'tests/**/*.{js,mjs,cjs}', '**/*.test.{js,mjs,cjs}', 'engine/render/**/*.mjs', 'engine/native/**/*.mjs', 'engine/offscreen/*.mjs',
  'examples/r3d/tools/*.mjs', 'site/dev/**/*.mjs', '*.config.{js,mjs,cjs}', 'films/*/tools/*.mjs', '.claude/hooks/**/*.mjs', '.githooks/*.mjs',
  'beiming/**/*.mjs', // 北冥的服务端与工具代码：Node 自带的全局名（process、Buffer、fetch、AbortSignal）直接可用；在浏览器里跑的文件都是 .js，不在这里
];
const DRIVES_BROWSER = [
  'engine/render/**/*.mjs', 'engine/native/bridge/*.mjs', 'tools/site-qa.mjs', 'tools/rtx/*.mjs', 'tools/offscreen/compare.mjs', 'tests/offscreen/glsl-reference.mjs', 'site/dev/**/*.mjs',
  'examples/r3d/tools/*.mjs', '**/*.test.{js,mjs,cjs}', 'films/*/tools/*.mjs', 'beiming/host/page/**/*.{js,mjs}', 'core/backends/page/**/*.{js,mjs}',
];

export default [
  {
    ignores: [
      'cases/**', 'packages/r3d/**', 'out/**', 'films/*/out/**', '_site/**', '_previews/**', '.venv/**', 'node_modules/**',
      'examples/r3d/media/**', 'examples/r3d/delivery/**', '**/*.min.js', '**/fixtures/**', '**/__fixtures__/**',
    ],
  },
  js.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: 'warn' },
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: {
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
      'no-empty': ['error', { allowEmptyCatch: false }],
    },
  },
  { files: BROWSER, languageOptions: { globals: { ...globals.browser } } },
  { files: NODE, ignores: BROWSER_ONLY, languageOptions: { globals: { ...globals.node } } },
  { files: DRIVES_BROWSER, languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  { files: ['**/*.cjs'], languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } } },
  { files: ['packages/for3d/**/*.mjs'], ignores: ['packages/for3d/lib/edge.mjs'], languageOptions: { globals: { ...globals.node } } },
  { files: ['packages/for3d/lib/index.mjs'], languageOptions: { globals: { Deno: 'readonly', Bun: 'readonly' } } },
  { files: ['packages/for3d/lib/edge.mjs'], languageOptions: { globals: { ...globals.browser } } },
  {
    files: ['core/**/*.{js,mjs,cjs}'],
    ignores: ['**/*.test.{js,mjs,cjs}'],
    plugins: { beiming: beimingV4ArchPlugin },
    rules: {
      'beiming/no-source-kind-switch': 'error',
    },
  },
  {
    files: ['beiming/**/*.{js,mjs,cjs}'],
    ignores: ['**/*.test.{js,mjs,cjs}'],
    plugins: { beiming: beimingV4ArchPlugin },
    rules: {
      'beiming/no-source-kind-switch': [
        'error',
        {
          baselineFile: 'tools/eslint-rules/no-source-kind-switch-baseline.json',
          repoRoot: REPO_ROOT,
        },
      ],
    },
  },
];
