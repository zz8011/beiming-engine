#!/usr/bin/env node
// 北冥引擎 · 发行包清单生成：从 tools/cli.mjs 子命令表里随安装包发的命令（where 不是 'checkout'）出发，
// 沿静态 import（复用 tools/check-editor-boundaries.mjs 的解析）算引用闭包，加上 pack-files.extra.json 的名单，
// 写进 package.json 的 files。改了子命令的 where 标记、或入口链路多 import 了文件，重跑一次即可。
//   node tools/pack-files.mjs           算出清单写进 package.json
//   node tools/pack-files.mjs --check   只比对，不一致退出 4（推送前检查跑这一条）
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeModuleAst, resolveLocalModule } from './check-editor-boundaries.mjs';
import { commandEntries } from './cli.mjs';
import { CliError, EXIT, defineCommand, isMain, runCli } from '../core/foundation/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTRA_FILE = 'tools/pack-files.extra.json';
const JS_RE = /\.(?:mjs|cjs|js)$/;
const TEST_RE = /(?:[._-](?:test|spec))\.[^/]+$/;
// 代码里常见的「按自己所在位置读一个文件」写法：new URL('./相对路径', import.meta.url)。指到文件的算进闭包（指到目录的仍靠名单）。
const URL_REF_RE = /new URL\(\s*(['"`])(\.{1,2}\/[^'"`$\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;

// 模版里的 ../../engine/ 是按复制到 films/<名字>/ 之后写的，在模版目录里找不到就按那个位置再找一次
const TEMPLATE_RE = /^routes\/[^/]+\/template\//;

/** 随安装包发的命令的入口：tools/cli.mjs 本身、每条命令的入口脚本、前置参数里指向仓内文件的脚本。 */
export function packagedRoots(root = DEFAULT_ROOT, entries = commandEntries()) {
  const roots = ['tools/cli.mjs'];
  for (const [, c] of entries.filter(([, e]) => e.where !== 'checkout')) {
    roots.push(c.file, ...(c.args ?? []).filter((a) => fs.existsSync(path.join(root, a)) && fs.statSync(path.join(root, a)).isFile()));
  }
  return roots;
}

/** 名单里一条路径写法对应的仓内已跟踪文件（去掉测试文件和 except 列的）；一个都对不上算错，免得名单悄悄失效。 */
function expandExtra(root, { path: pattern, except = [] }) {
  const r = spawnSync('git', ['ls-files', '-z', '--', pattern, ...except.map((p) => `:(exclude)${p}`)], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) throw new CliError('contract.git-unavailable', `git ls-files 失败：${(r.stderr || r.error?.message || '').trim()}`);
  const files = r.stdout.split('\0').filter((f) => f && !TEST_RE.test(f));
  if (!files.length) throw new CliError('contract.pack-extra-missing', `${EXTRA_FILE} 里的「${pattern}」对不上任何已跟踪文件`, { hint: '文件挪了就改名单，不再需要就删掉这一条' });
  return files;
}

/** 算发行包清单：入口闭包 + 名单。返回排好序的文件列表与闭包用到的第三方包名。 */
export function computePackFiles({ root: given = DEFAULT_ROOT, roots = packagedRoots(given), extra = null } = {}) {
  // 解析器按真实路径算相对位置：根目录本身在符号链接下（macOS 的临时目录）时先取真实路径
  const root = fs.realpathSync(given);
  const list = extra ?? JSON.parse(fs.readFileSync(path.join(root, EXTRA_FILE), 'utf8')).extra;
  const files = new Set();
  const packages = new Set();
  const queue = [...roots];
  for (const item of list) queue.push(...expandExtra(root, item));
  while (queue.length) {
    const rel = queue.shift();
    if (files.has(rel)) continue;
    if (!fs.existsSync(path.join(root, rel))) throw new CliError('contract.pack-entry-missing', `发行包入口不存在：${rel}`);
    if (/[^\x20-\x7e]/.test(rel)) {
      throw new CliError('contract.pack-non-ascii-name', `随包文件名里有英文以外的字符：${rel}`, { hint: '英文版 Windows 自带的 tar 解不开这样的包；改成英文名，或者不随包发、在手册里写成网址' });
    }
    files.add(rel);
    if (!JS_RE.test(rel)) continue;
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const [, , ref] of source.matchAll(URL_REF_RE)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), ref));
      if (target.startsWith('../')) continue;
      const stat = fs.statSync(path.join(root, target), { throwIfNoEntry: false });
      if (stat?.isFile()) queue.push(target);
    }
    const { specifiers, bypasses } = analyzeModuleAst(source, rel);
    const broken = bypasses.find((b) => b.kind === 'parse-error');
    if (broken) throw new CliError('contract.pack-parse-error', `${rel}:${broken.line} ${broken.message}`);
    for (const { specifier, line } of specifiers) {
      if (isBuiltin(specifier)) continue;
      // 浏览器页面里以 / 开头的引用从仓库根算（本地网页服务器就是这么给的）
      if (specifier.startsWith('/')) queue.push(specifier.slice(1));
      else if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const resolved = [rel, rel.replace(TEMPLATE_RE, 'films/_/')].map((from) => resolveLocalModule(root, from, specifier)).find((r) => r?.rel && !r.outsideRepo);
        if (!resolved) throw new CliError('contract.pack-unresolved', `${rel}:${line} 的 import「${specifier}」找不到仓内文件`);
        queue.push(resolved.rel);
      } else {
        packages.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]);
      }
    }
  }
  return { files: [...files].sort(), packages: [...packages].sort() };
}

/** 闭包里 import 的第三方包都要在 dependencies / optionalDependencies 里，否则装出来缺包。 */
export function undeclaredPackages(pkg, packages) {
  const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]);
  return packages.filter((p) => !declared.has(p) && !p.startsWith('node:'));
}

/** 读取 pack-files.extra.json 中显式登记的可选探测依赖（仅限 try/catch 探测且带兜底回退的包）。 */
export function loadOptionalPackages(root = DEFAULT_ROOT) {
  const extraPath = path.join(root, EXTRA_FILE);
  if (!fs.existsSync(extraPath)) return new Set();
  const doc = JSON.parse(fs.readFileSync(extraPath, 'utf8'));
  const entries = Array.isArray(doc.optionalPackages) ? doc.optionalPackages : [];
  return new Set(entries.map((e) => (typeof e === 'string' ? e : e?.name)).filter((n) => typeof n === 'string' && n));
}

export const command = defineCommand({
  name: 'pack-files',
  summary: '从随安装包发的命令算发行包的引用闭包，写进 package.json 的 files（--check 只比对）',
  usage: ['node tools/pack-files.mjs [--check] [--root <目录>] [--json]'],
  options: {
    check: { type: 'boolean', describe: '只比对 package.json 的 files 与算出的清单，不一致退出 4' },
    root: { type: 'string', arg: '<目录>', describe: '仓库根目录（默认本仓库）' },
  },
  exitCodes: { 0: '清单一致或已写入', 2: '用法错误', 4: '清单与引用闭包不一致，或闭包里有没声明的第三方包' },
  examples: ['node tools/pack-files.mjs', 'node tools/pack-files.mjs --check'],
  run(ctx) {
    const root = ctx.opts.root ? path.resolve(ctx.opts.root) : DEFAULT_ROOT;
    const pkgPath = path.join(root, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const { files, packages } = computePackFiles({ root });
    const optionalNames = loadOptionalPackages(root);
    const missingDeps = undeclaredPackages(pkg, packages).filter((p) => !optionalNames.has(p));
    if (missingDeps.length) {
      throw new CliError('contract.pack-undeclared-dependency', `发行包代码 import 了没在 dependencies / optionalDependencies 里声明的包：${missingDeps.join('、')}`, {
        exitCode: EXIT.CONTRACT, hint: '运行时要用的包声明进 dependencies（可缺的进 optionalDependencies），或者别让随安装包发的命令引到它',
      });
    }
    const current = Array.isArray(pkg.files) ? pkg.files : [];
    const added = files.filter((f) => !current.includes(f));
    const removed = current.filter((f) => !files.includes(f));
    const data = { fileCount: files.length, packages, added, removed };
    if (ctx.opts.check) {
      if (added.length || removed.length) {
        throw new CliError('contract.pack-files-drift', `package.json 的 files 和引用闭包不一致：多出 ${added.length} 个（${added.slice(0, 8).join('、')}），该删 ${removed.length} 个（${removed.slice(0, 8).join('、')}）`, {
          exitCode: EXIT.CONTRACT, hint: '运行 node tools/pack-files.mjs 更新 package.json 的 files 后一起提交', data,
        });
      }
      if (!ctx.opts.json) ctx.out(`OK pack-files：package.json 的 files 与引用闭包一致（${files.length} 个文件）`);
      return { data };
    }
    if (added.length || removed.length) {
      pkg.files = files;
      fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    }
    if (!ctx.opts.json) ctx.out(`已写入 package.json 的 files：${files.length} 个文件（新增 ${added.length}，移除 ${removed.length}）`);
    return { data };
  },
});

if (isMain(import.meta.url)) runCli(command);
