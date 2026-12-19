// 命令约定的契约测试（docs/CLI.md、附录 C1–C3）：遍历 package.json 的每个脚本与统一入口 beiming 的每个子命令（tools/cli.mjs 转去的入口）——
//   已接入命令约定库（目标文件用下面 CLI_KITS 里登记的库：core/foundation/cli.mjs 的 runCli，或各包合入前自带、已与它对齐的外壳；
//   Python 用 tools/lib/cli.py 的 run）的：
//     · 加 --help：退出 0，帮助打到 stdout（含「用法」与「退出码」），不产生任何文件改动；
//     · 加 --no-such-flag：退出 2；
//     · 加 --no-such-flag --json：stdout 只有一个可解析的 JSON 对象（附录 C2 信封：ok=false、exitCode=2、error.code=usage.unknown-option）；
//   还没接入的：必须登记在下面的 KNOWN_EXCEPTIONS 里（写明属主包与原因），不执行（它们的 --help 可能直接渲染或改文件）。
// 新脚本既没接入也没登记，测试失败。--help 与未知参数在一个沙盒副本里跑（复制 tools、routes、docs、engine、被测脚本所在的顶层目录与 package.json），
// 前后逐文件比对；不碰真实仓库，也不受并行测试写 out/ 的干扰。另用 npm run 真跑一次 new -- --help，确认参数照样传到。
//   node --test tests/cli/contract.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../../tools/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const SCRIPTS = PKG.scripts ?? {};

/** 还没接入命令约定库的脚本：属主包与原因（改造完成后从这里删掉，测试会自动开始验证它）。 */
export const KNOWN_EXCEPTIONS = Object.freeze({
  'test:env': ['P10 环境', '设计上不适用：node --test 的 glob，参数由 Node 的测试运行器解释（总入口 npm test 已接入）'],
  'test:parity': ['P09 测试与 CI', '同 test:env：node --test 直接运行测试文件，参数由 Node 的测试运行器解释（总入口 npm test 已接入）'],
  'test:qa': ['P07 机器 QA', '同 test:env'],
  'test:comp': ['P01 合规', '同 test:env'],
  'test:eval': ['P17 评测', '同 test:env'],
  'env:py': ['P10 环境', '设计上不适用：Python 启动器，除 --help 外的参数原样交给 Python 解释器（未知参数由 Python 报错、退出 2），没有 --json 信封；真正的命令是后面的 .py'],
  'cases:check': ['P16 案例库', 'tools/casebook.py：argparse 已拒绝未知参数（退出 2），--json 信封未接入'],
  'cases:list': ['P16 案例库', '同 cases:check'],
  'cases:restore': ['P16 案例库', '经 tools/env/py.mjs 启动，契约测试认不出这种包装；tools/casebook.py 本身已接入 cli.py（--help、未知参数退出 2、--json 信封）'],
  'cases:index': ['P16 案例库', '同 cases:restore'],
  'cases:rights': ['P16 案例库', '同 cases:restore'],
  'beiming capabilities': ['接口（beiming/api）', 'beiming/api/render-cli.mjs 自带参数解析（--help 退出 0、--json），没接 core/foundation/cli.mjs：未知参数退出 2，但提示文字与 --json 信封和本页约定不同'],
  'beiming content': ['工具（tools）', '转发器：除 --help 外参数原样交给主仓的 npm 内容包 beiming-engine，命令信封、未知参数与退出码由内容包自己的命令约定库给出'],
  'beiming mcp connect': ['接口（beiming/api）', '同 beiming capabilities；mcp connect 是 stdio 长连接，stdout 只走 JSON-RPC，不套命令信封'],
  'beiming audio sfx': ['声音（商用音效库）', '经 tools/env/py.mjs 启动，契约测试认不出这种包装；tools/sfx_library.py 已用 engine/audio/_cli 的 run（未知参数退出 2、--json 信封），帮助页还没有「用法」「退出码」两段'],
  'site:build': ['作品站会话', 'tools/build-showcase.py：会重建 out/site（作品站维护）'],
  'site:deps': ['作品站会话', 'npm ci --prefix site：会重建 site/node_modules，参数由 npm 解释（作品站维护）'],
  'site:qa': ['作品站会话', 'tools/site-qa.mjs：-h / --help 合规，--json 信封未接入（作品站维护）'],
  'for3d:build': ['for3d 几何内核', '设计上不适用：直接调 cargo 构建 for3d 的原生命令行程序，参数由 cargo 解释'],
  'for3d:build:wasm': ['for3d 几何内核', '设计上不适用：转给 packages/for3d 自己的 npm 脚本（cargo 构建 WASM），参数由 cargo 解释'],
  'build:wasm': ['for3d 几何内核', '同 for3d:build:wasm；packages/for3d/CONTRIBUTING.md 里的命令在仓库根照抄可用'],
  'for3d:test': ['for3d 几何内核', '设计上不适用：转给 packages/for3d 自己的 npm test'],
  'for3d:smoke': ['for3d 几何内核', '设计上不适用：tests/for3d/smoke.mjs 是 node:test 测试文件，参数由 Node 的测试运行器解释'],
  'beiming for3d': ['for3d 几何内核', '内置 beiming-for3D WASM 独立命令行（packages/for3d/bin/beiming-for3d.mjs），沿用自身参数与 --help 约定，不套北冥命令信封'],
});

/** 脚本 → { runner, file, args }：只认「node|python <文件> [参数]」这种单条命令。 */
export function parseScript(cmd) {
  if (/&&|\|\||;|\|/.test(cmd)) return null;
  const toks = cmd.trim().split(/\s+/);
  if (!['node', 'python', 'python3'].includes(toks[0]) || !toks[1] || toks[1].startsWith('-')) return null;
  return { runner: toks[0], file: toks[1], args: toks.slice(2) };
}

/**
 * 实现了 docs/CLI.md 第 1–4 节的 Node 命令约定库 → 它的入口函数。core/foundation/cli.mjs（P02）是正式实现；其余是各包合入前自带的外壳，
 * 错误码（usage.unknown-option 等）、信封（schemaVersion 1）与它对齐，改用 core/foundation/cli.mjs 之后从这里删掉。
 * 用到这里的库的脚本一律逐个验证：库的实现走样，所有用它的脚本都会在这里失败。
 */
export const CLI_KITS = Object.freeze({
  'core/foundation/cli.mjs': 'runCli',
  'beiming/kernel/cli.mjs': 'runCli',         // beiming/ 不许引用 tools/，同一份约定库在这里（beiming plugin 用它）
  'tools/env/lib/cli.mjs': 'runCli',          // P10 环境与远程
  'tools/eval/lib/cli.mjs': 'runCli',         // P17 评测
  'tools/compliance/lib/cli.mjs': 'runMain',  // P01 合规
  'tools/qa/lib/cli-kit.mjs': 'parseArgs',    // P07 机器 QA
  'tools/run-tests.mjs': 'parseArgs',         // P09 测试与 CI（run-tests、check-all 与 tests/ci 的脚本共用）
});

/** 目标文件用了命令约定库吗：从 CLI_KITS 里的库导入（相对路径按目标文件解析）并调用它的入口，或它自己就是库的入口；Python 看 tools/lib 的 cli + run。 */
export function usesCliLib(file) {
  let src;
  try { src = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { return false; }
  if (file.endsWith('.py')) return /from\s+cli\s+import/.test(src) && /\brun\(/.test(src);
  const calls = fn => new RegExp(`\\b${fn}\\(`).test(src);
  if (CLI_KITS[file]) return calls(CLI_KITS[file]);
  for (const m of src.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const dep = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]));
    if (CLI_KITS[dep] && calls(CLI_KITS[dep])) return true;
  }
  return false;
}

/** 统一入口的子命令 → 'node <入口> [固定参数]'（组展开成「组 动作」）。 */
const SUBCOMMANDS = Object.entries(COMMANDS).flatMap(([name, c]) => (c.group ? Object.entries(c.group).map(([a, e]) => [`${name} ${a}`, e]) : [[name, c]]))
  .map(([name, e]) => [`beiming ${name}`, ['node', e.file, ...(e.args ?? [])].join(' ')]);

const plan = [...Object.entries(SCRIPTS), ...SUBCOMMANDS].map(([name, cmd]) => {
  const parsed = parseScript(cmd);
  const compliant = !!parsed && usesCliLib(parsed.file);
  return { name, cmd, parsed, compliant, exception: KNOWN_EXCEPTIONS[name] ?? null };
});

// ───── 沙盒：脚本在副本里跑，前后逐文件比对 ─────
let sandboxDir = null;
after(() => { if (sandboxDir) fs.rmSync(sandboxDir, { recursive: true, force: true }); });
function sandbox() {
  if (sandboxDir) return sandboxDir;
  sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-contract-'));
  const tops = new Set(['tools', 'routes', 'docs', 'engine', 'core', ...plan.filter(s => s.compliant).map(s => s.parsed.file.split('/')[0])]);
  for (const d of tops) if (fs.existsSync(path.join(ROOT, d))) fs.cpSync(path.join(ROOT, d), path.join(sandboxDir, d), { recursive: true, filter: s => !/[\\/](node_modules|__pycache__|out)$/.test(s) });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(sandboxDir, 'package.json'));
  if (fs.existsSync(path.join(ROOT, 'node_modules'))) fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(sandboxDir, 'node_modules'), 'junction');
  return sandboxDir;
}
function snapshot(dir) {
  const out = new Map();
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.set(`${r}/`, 'dir'); walk(r); } else { const s = fs.statSync(path.join(dir, r)); out.set(r, `${s.size}:${s.mtimeMs}`); }
    }
  };
  walk('');
  return out;
}
function diff(a, b) {
  const changed = [];
  for (const [k, v] of b) if (a.get(k) !== v) changed.push(a.has(k) ? `改动 ${k}` : `新增 ${k}`);
  for (const k of a.keys()) if (!b.has(k)) changed.push(`删除 ${k}`);
  return changed;
}
const PY = [process.env.BEIMING_PY, process.env.PYTHON, 'python3', 'python'].filter(Boolean).find(c => spawnSync(c, ['-c', 'import sys'], { encoding: 'utf8' }).status === 0);
function runScript(s, extra) {
  const dir = sandbox();
  const exe = s.parsed.runner === 'node' ? process.execPath : PY;
  return spawnSync(exe, [s.parsed.file, ...s.parsed.args, ...extra], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, npm_lifecycle_event: s.name } });
}

test('package.json 的每个脚本与 beiming 的每个子命令：要么已接入命令约定库，要么登记为已知例外（写明属主包）', () => {
  const unclassified = plan.filter(s => !s.compliant && !s.exception).map(s => `${s.name}（${s.cmd}）`);
  assert.deepEqual(unclassified, [], '新脚本用 core/foundation/cli.mjs（或 cli.py）写；暂时做不到就在 KNOWN_EXCEPTIONS 登记属主与原因');
  for (const name of ['beiming new', 'check:repo']) assert.ok(plan.find(s => s.name === name)?.compliant, `${name} 必须已接入`);
  const stale = Object.keys(KNOWN_EXCEPTIONS).filter(n => !plan.some(s => s.name === n && !s.compliant));
  if (stale.length) console.log(`# 已知例外里这些脚本已改名、删除或接入：${stale.join('、')}（从 KNOWN_EXCEPTIONS 删掉）`);
});

for (const s of plan) {
  if (!s.compliant) {
    test(`${s.name}：已知例外，不执行`, { skip: s.exception ? `${s.exception[0]}：${s.exception[1]}` : '未登记（上一条测试会失败）' }, () => {});
    continue;
  }
  const pySkip = s.parsed.runner !== 'node' && !PY ? '没有 Python' : false;
  test(`${s.name}：--help 退出 0 且无副作用；未知参数退出 2；--json 输出单个信封对象`, { skip: pySkip }, () => {
    const dir = sandbox();
    const before = snapshot(dir);
    const help = runScript(s, ['--help']);
    assert.equal(help.status, 0, `${s.cmd} --help：${help.stderr}`);
    assert.match(help.stdout, /用法/);
    assert.match(help.stdout, /退出码/);
    assert.deepEqual(diff(before, snapshot(dir)), [], `${s.cmd} --help 不能改任何文件`);
    const bad = runScript(s, ['--no-such-flag']);
    assert.equal(bad.status, 2, `${s.cmd} --no-such-flag：${bad.stderr}`);
    assert.match(bad.stderr, /不认识的选项 --no-such-flag/);
    const json = runScript(s, ['--no-such-flag', '--json']);
    assert.equal(json.status, 2);
    let env;
    assert.doesNotThrow(() => { env = JSON.parse(json.stdout); }, `stdout 要是一个 JSON 对象：${json.stdout.slice(0, 200)}`);
    assert.ok(env && typeof env === 'object' && !Array.isArray(env));
    assert.equal(env.schemaVersion, 1);
    assert.equal(env.ok, false);
    assert.equal(env.exitCode, 2);
    assert.equal(typeof env.command, 'string');
    assert.equal(env.error.code, 'usage.unknown-option');
    assert.ok(Array.isArray(env.outputs) && Array.isArray(env.warnings));
    assert.deepEqual(diff(before, snapshot(dir)), [], `${s.cmd} 的用法错误不能改任何文件`);
  });
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const hasNpm = spawnSync(npm, ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' }).status === 0;
test('经 npm run 调用时参数照样传到：npm run cli -- new --help', { skip: hasNpm ? false : '没有 npm' }, () => {
  const r = spawnSync(npm, ['run', '--silent', 'cli', '--', 'new', '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, shell: process.platform === 'win32' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /new-film：/);
});

test('docs/CLI.md 的命令清单列出了 package.json 的每个脚本', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/CLI.md'), 'utf8');
  const missing = Object.keys(SCRIPTS).filter(n => !doc.includes(`\`${n}\``));
  assert.deepEqual(missing, [], '在 docs/CLI.md 第 9 节登记这些脚本（指向、属主、状态）');
});
