// 仓库规范检查（tools/repo-check.mjs）的治理测试：
//   1. 按真实的 routes/routes.json 在临时目录里搭一个全部合格的小仓库，core 全部规则 exit 0；
//   2. tests/governance/fixtures/violations.json 里的每种违规：--only <规则> 报出该规则 id 的错误，exit 4，--json 信封可解析；
//   3. 本仓库：每条 core 规则都至少有一个违规夹具；--list 列出全部 core 规则；用法错误 exit 2；限期豁免与 --strict 的行为。
// 小仓库里的 AGENTS.md、CLAUDE.md 只在测试时生成（不入库：入库的嵌套指令文件会被 agent 当成真指令）。
//   node --test tests/governance
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHECK = path.join(ROOT, 'tools/repo-check.mjs');
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/governance/fixtures/violations.json'), 'utf8')).cases;
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const SECTIONS = ['这条路线是什么', '最快上手', '一部作品的目录', '能力清单', '契约', '验收', '边界与常见坑', '参考作品'];

/** 一个 core 规则全部合格的小仓库：注册表照抄真实的，手册、模版、渲染器入口按注册表补齐。 */
function cleanRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gov-'));
  made.push(dir);
  const w = (rel, text) => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/routes.json'), 'utf8'));
  w('routes/routes.json', `${JSON.stringify(reg, null, 2)}\n`);
  w('package.json', `${JSON.stringify({ name: 'fixture', private: true, type: 'module', scripts: { cli: 'node tools/cli.mjs', 'check:repo': 'node tools/repo-check.mjs' } }, null, 2)}\n`);
  w(['tools', 'cli.mjs'].join('/'), "// 夹具占位：统一入口的子命令表\nexport const COMMANDS = { doctor: { file: 'x.mjs', doc: '体检' }, new: { file: 'n.mjs', doc: '新建' }, audio: { doc: '声音', group: { sfx: { file: 'y.mjs', doc: '音效' } } }, check: { where: 'checkout', file: 'z.mjs', doc: '自检' } };\n");
  w('docs/CLI.md', '# 命令\n\n## 9. 命令清单\n\n### 9.1 `beiming` 子命令\n\n| 子命令 | 入口 |\n|---|---|\n| `beiming doctor` | `x.mjs` |\n| `beiming new` | `n.mjs` |\n| `beiming audio sfx` | `y.mjs` |\n| `beiming check` | `z.mjs` |\n\n### 9.2 npm 脚本\n\n`package.json` 的 2 个脚本：\n\n| 分组 | 数量 | 常用入口 |\n|---|---|---|\n| 1. 全部 | 2 | `cli` |\n');
  w('tools/repo-check.mjs', '// 夹具占位：仓库规范检查\n');
  // 写明了只在引擎仓库里能用的放行；已发布的段落是历史，不查
  w('CHANGELOG.md', '# 更新日志\n\n## [Unreleased]\n\n### Added\n\n- `beiming check` 更快了（只在引擎仓库里能用）。\n\n## [1.0.0] - 2026-11-04\n\n### Added\n\n- `beiming gone` 首次发布。\n');
  for (const r of Object.values(reg.renderers)) {
    if (/\.(mjs|js)$/.test(r.entry)) w(r.entry, `// 夹具占位：${r.title}\nexport {};\n`);
    else w(`${r.entry}/page.mjs`, `// 夹具占位：${r.title}\nexport {};\n`);
  }
  for (const r of reg.routes) {
    const body = SECTIONS.map(s => (s === '最快上手' ? `## ${s}\n\n\`\`\`sh\nbeiming new ${r.id} my-film --title 试映\n\`\`\`\n` : `## ${s}\n\n夹具内容。\n`)).join('\n');
    w(r.manual, `# ${r.label}\n\n${body}`);
    w(`${r.template}/film.json`, `${JSON.stringify({ route: r.id, title: '{{TITLE}}', dur: 3, fps: 24, size: [1920, 1080] }, null, 2)}\n`);
    w(`${r.template}/README.md`, `# {{TITLE}}\n\n夹具模版：${r.label}，复制到 films/{{NAME}}/。\n`);
  }
  w('routes/README.md', `# 三条路线 · 总指引\n\n## 选路线\n\n| 需求 | 路线 |\n|---|---|\n${reg.routes.map(r => `| ${r.chooseWhen} | [${r.label}](${r.slug}/README.md) |`).join('\n')}\n`);
  w('docs/DECISIONS.md', '# 决定记录\n\n## 愿景\n\n夹具愿景。\n\n## 交给模型自己定的事\n\n- 局部实现。\n\n## 架构规矩\n\n<a id="D01"></a>\n### D01 · 夹具规矩\n\n- **决定**：夹具决定。\n- **原因**：夹具原因。\n- **由哪个检查守着**：`core.decisions`（`node tools/repo-check.mjs --only core.decisions`）。\n- **何时重审**：夹具需求变化时。\n\n## 已废止的\n\n- 无。\n');
  w('docs/architecture/README.md', '# 架构边界索引\n\n| 边界 | 一句话 | 由哪个检查守着 |\n|---|---|---|\n| [示例边界](sample-boundary.md) | 夹具示例边界 | `core.architecture-pages` |\n');
  w('docs/architecture/sample-boundary.md', '# 示例边界\n\n## 分开了什么\n\n夹具隔离示例。\n\n## 谁可以引用谁\n\n- A 可引用 B。\n\n## 由哪个检查守着\n\n- `core.architecture-pages`（`node tools/repo-check.mjs --only core.architecture-pages`）。\n\n## 改之前先看\n\n- [docs/DECISIONS.md](../DECISIONS.md)\n\n## 已知的缺口\n\n无。\n');
  w('AGENTS.md', '# 夹具仓库入口\n\n先读[三条路线总指引](routes/README.md)。\n');
  w('CLAUDE.md', '@AGENTS.md\n');
  w('tests/governance/timing-fs-baseline.json', `${JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: {} }, null, 2)}\n`);
  return dir;
}

function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[/^\d+$/.test(k) ? Number(k) : k];
  o[keys.at(-1)] = value;
}

/** 按夹具描述改小仓库。 */
function mutate(dir, c) {
  const f = rel => path.join(dir, ...rel.split('/'));
  for (const [rel, text] of Object.entries(c.write ?? {})) { fs.mkdirSync(path.dirname(f(rel)), { recursive: true }); fs.writeFileSync(f(rel), text); }
  for (const [rel, text] of Object.entries(c.append ?? {})) fs.appendFileSync(f(rel), text);
  for (const [rel, [text, n]] of Object.entries(c.appendRepeat ?? {})) fs.appendFileSync(f(rel), text.repeat(n));
  for (const [rel, pairs] of Object.entries(c.replace ?? {})) {
    let s = fs.readFileSync(f(rel), 'utf8');
    for (const [from, to] of pairs) { assert.ok(s.includes(from), `夹具 ${c.title}：${rel} 里找不到「${from}」`); s = s.replace(from, to); }
    fs.writeFileSync(f(rel), s);
  }
  for (const rel of c.remove ?? []) fs.rmSync(f(rel), { recursive: true, force: true });
  for (const [rel, pairs] of Object.entries(c.patch ?? {})) {
    const j = JSON.parse(fs.readFileSync(f(rel), 'utf8'));
    for (const [dotted, value] of pairs) setPath(j, dotted, value);
    fs.writeFileSync(f(rel), `${JSON.stringify(j, null, 2)}\n`);
  }
  if (c.git) {
    const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(git('init', '-q').status, 0, '夹具要 git');
    git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture'); git('config', 'commit.gpgsign', 'false');
    git('add', '-A'); git('commit', '-qm', 'fixture');
  }
}

function check(args) {
  const r = spawnSync(process.execPath, [CHECK, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
  let json = null;
  if (args.includes('--json')) json = JSON.parse(r.stdout);
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}

const hasGit = spawnSync('git', ['--version']).status === 0;

test('合格的小仓库：core 全部规则通过（exit 0）', () => {
  const dir = cleanRepo();
  const r = check(['--root', dir, '--only', 'core', '--json']);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings?.filter(f => f.level === 'error'), null, 2));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.summary.errors, 0);
});

for (const c of CASES) {
  test(`${c.rule}：${c.title}`, { skip: c.git && !hasGit ? '没有 git' : false }, () => {
    const dir = cleanRepo();
    mutate(dir, c);
    const r = check(['--root', dir, '--only', c.only ?? c.rule, '--json']);
    assert.equal(r.code, 4, `应以 4（契约不通过）退出：${r.err}`);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error.code, 'contract.repo-check');
    const errs = r.json.data.findings.filter(f => f.rule === c.rule && f.level === 'error');
    assert.ok(errs.length, `应报出 ${c.rule} 的错误，实际：${JSON.stringify(r.json.data.findings, null, 2)}`);
    assert.ok(errs.some(f => `${f.message}\n${f.excerpt ?? ''}`.includes(c.expect)), `${c.rule} 的错误里应有「${c.expect}」：${errs.map(f => f.message).join(' / ')}`);
    for (const f of errs) {
      assert.ok(f.message && typeof f.message === 'string');
      assert.ok(f.file === null || !path.isAbsolute(f.file), '报告里的路径是仓库相对路径');
    }
  });
}

test('每条 core 规则都至少有一个违规夹具；--list 列出它们', () => {
  const r = check(['--list', '--json']);
  assert.equal(r.code, 0);
  const core = r.json.data.rules.filter(x => x.domain === 'core').map(x => x.id);
  const covered = new Set(CASES.map(c => c.rule));
  assert.deepEqual(core.filter(id => !covered.has(id)), [], '新加的 core 规则要在 tests/governance/fixtures/violations.json 里补一个违规夹具');
  assert.ok(core.length >= 17);
});

test('用法错误 exit 2：未知的域或规则给出建议；--root 不是目录', () => {
  const r = check(['--only', 'core.link', '--json']);
  assert.equal(r.code, 2);
  assert.equal(r.json.error.code, 'usage.unknown-rule');
  assert.match(r.json.error.hint, /core\.links/);
  assert.equal(check(['--root', path.join(os.tmpdir(), 'no-such-dir-beiming'), '--json']).code, 2);
  assert.equal(check(['--no-such-flag']).code, 2);
});

test('限期豁免：命中的错误降为提示并标出属主，--strict 不降；不再命中的豁免要提示删掉', () => {
  const dir = cleanRepo();
  mutate(dir, { append: { 'AGENTS.md': '\n本仓库有两条路线。\n' } });
  const w = rel => path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(w('tools/repo-check/core/waivers.json')), { recursive: true });
  fs.writeFileSync(w('tools/repo-check/core/waivers.json'), JSON.stringify({ waivers: [
    { rule: 'core.terms', file: 'AGENTS.md', match: '两条路线', owner: 'PZ', reason: '根文档整合时改' },
    { rule: 'core.terms', file: 'ROUTES.md', owner: 'PZ', reason: '已经修好的旧问题' },
  ] }));
  const loose = check(['--root', dir, '--only', 'core.terms', '--json']);
  assert.equal(loose.code, 0, loose.err);
  const waived = loose.json.data.findings.find(f => f.rule === 'core.terms');
  assert.equal(waived.level, 'warn');
  assert.deepEqual(waived.waived, { owner: 'PZ', reason: '根文档整合时改' });
  assert.ok(loose.json.data.findings.some(f => f.rule === 'core.waivers' && /豁免不再命中/.test(f.message)), '过期豁免要提示');
  const strict = check(['--root', dir, '--only', 'core.terms', '--strict', '--json']);
  assert.equal(strict.code, 4);
});

test('规则文件加载问题：全量检查照报（exit 1）；--only 只报选中的域，选中坏掉的域也照报', () => {
  // 把执行器与 core 规则拷到临时目录，再放一个坏掉的域：别的包正在改的规则文件坏了，不该让 --only core 跟着失败
  const tool = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gov-tool-'));
  made.push(tool);
  for (const rel of ['tools/repo-check.mjs', 'tools/repo-check/core', 'tools/repo-check/rules/core', 'tools/lib', 'core/foundation', 'engine/production/route-registry.mjs']) fs.cpSync(path.join(ROOT, rel), path.join(tool, rel), { recursive: true });
  fs.mkdirSync(path.join(tool, 'tools/repo-check/rules/broken'), { recursive: true });
  fs.writeFileSync(path.join(tool, 'tools/repo-check/rules/broken/oops.mjs'), "export const rules = [{ id: 'broken.oops', title: '缺 run' }];\n");
  const dir = cleanRepo();
  const run = args => {
    const r = spawnSync(process.execPath, [path.join(tool, 'tools/repo-check.mjs'), '--root', dir, ...args, '--json'], { encoding: 'utf8', timeout: 120_000 });
    return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
  };
  const loaderErrors = j => j.data.findings.filter(f => f.rule === 'core.loader');
  const all = run([]);
  assert.equal(all.code, 1, all.err);
  assert.equal(all.json.error.code, 'failure.rule-crash');
  assert.deepEqual(loaderErrors(all.json).map(f => f.file), ['tools/repo-check/rules/broken/oops.mjs']);
  const core = run(['--only', 'core']);
  assert.equal(core.code, 0, JSON.stringify(core.json.data.findings.filter(f => f.level === 'error'), null, 2));
  assert.deepEqual(loaderErrors(core.json), []);
  const broken = run(['--only', 'broken']);
  assert.equal(broken.code, 1, '选中加载失败的域：报加载问题，而不是「没有这个域」的用法错误');
  assert.equal(loaderErrors(broken.json).length, 1);
});

test('规则拿到的 ctx 带上 --strict（规则自己的待修豁免也要跟着失效，如 comp 的允许清单）', () => {
  const tool = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gov-tool-'));
  made.push(tool);
  for (const rel of ['tools/repo-check.mjs', 'tools/repo-check/core', 'tools/repo-check/rules/core', 'tools/lib', 'core/foundation', 'engine/production/route-registry.mjs']) fs.cpSync(path.join(ROOT, rel), path.join(tool, rel), { recursive: true });
  fs.mkdirSync(path.join(tool, 'tools/repo-check/rules/probe'), { recursive: true });
  fs.writeFileSync(path.join(tool, 'tools/repo-check/rules/probe/ctx.mjs'),
    "export default { id: 'probe.ctx', title: '探针', run: ctx => [{ level: 'info', message: `strict=${ctx.strict} staged=${ctx.staged === null ? 'null' : 'set'}` }] };\n");
  const dir = cleanRepo();
  const probe = args => {
    const r = spawnSync(process.execPath, [path.join(tool, 'tools/repo-check.mjs'), '--root', dir, '--only', 'probe', ...args, '--json'], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).data.findings.find(f => f.rule === 'probe.ctx').message;
  };
  assert.equal(probe([]), 'strict=false staged=null');
  assert.equal(probe(['--strict']), 'strict=true staged=null');
});

test('本仓库：core 规则全部通过（存量问题有限期豁免）', () => {
  const r = check(['--only', 'core', '--json']);
  const dMerged = fs.existsSync(path.join(ROOT, 'routes/d-pathtrace/README.md')) && fs.existsSync(path.join(ROOT, 'engine/pathtrace/runtime.mjs'));
  if (dMerged) {
    assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings?.filter(f => f.level === 'error'), null, 2));
  } else {
    const unexpected = (r.json?.data?.findings ?? []).filter(
      f => f.level === 'error' && !/d-pathtrace|pathtrace\/runtime\.mjs/.test(`${f.file ?? ''} ${f.message}`),
    );
    assert.deepEqual(unexpected, []);
  }
});
