// core.decisions 规则单元测试：覆盖缺项、空值、「没有检查，靠评审」放行、旧决定路径拦截（含例外名单与限期豁免）以及本仓库真实 docs/DECISIONS.md。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHECK = path.join(ROOT, 'tools/repo-check.mjs');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const VALID_DECISIONS = [
  '# 决定记录',
  '',
  '## 架构规矩',
  '',
  '### D99 · 评审兜底示例',
  '- **决定**：由评审兜底。',
  '- **原因**：无机器信号。',
  '- **由哪个检查守着**：没有检查，靠评审',
  '- **何时重审**：引入自动化工具时。',
  '',
  '## 已废止的',
  '- 无。',
  '',
].join('\n');

function makeTempDecisions(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-decisions-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","private":true}\n');
  if (content !== null) fs.writeFileSync(path.join(dir, 'docs/DECISIONS.md'), content);
  return dir;
}

function makeTempGitRepo(files) {
  const dir = makeTempDecisions(VALID_DECISIONS);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0, '测试需要 git');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  git('config', 'commit.gpgsign', 'false');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-qm', 'fixture').status, 0);
  return dir;
}

function runRule(dir, extraArgs = []) {
  const args = [CHECK, '--only', 'core.decisions', '--json', ...(dir ? ['--root', dir] : []), ...extraArgs];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
}

test('core.decisions：本仓库真实 docs/DECISIONS.md 与跟踪文件通过检查', () => {
  const r = runRule(null);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings, null, 2));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.summary.errors, 0);
});

test('core.decisions：写明「没有检查，靠评审」且有「何时重审」时通过', () => {
  const dir = makeTempDecisions(VALID_DECISIONS);
  const r = runRule(dir);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings, null, 2));
});

test('core.decisions：缺「由哪个检查守着」或留空时报错并给出补法提示', () => {
  const dir = makeTempDecisions([
    '# 决定记录',
    '',
    '## 架构规矩',
    '',
    '### D01 · 缺检查项',
    '- **决定**：示例决定。',
    '- **原因**：示例原因。',
    '- **何时重审**：条件变化时。',
    '',
    '### D02 · 检查项留空',
    '- **决定**：示例决定二。',
    '- **原因**：示例原因二。',
    '- **由哪个检查守着**：   ',
    '- **何时重审**：   ',
    '',
  ].join('\n'));
  const r = runRule(dir);
  assert.equal(r.code, 4);
  const errs = r.json.data.findings.filter(f => f.rule === 'core.decisions' && f.level === 'error');
  assert.equal(errs.length, 3, JSON.stringify(errs, null, 2));
  assert.ok(errs.some(f => f.message.includes('D01') && f.message.includes('由哪个检查守着') && f.hint.includes('没有检查，靠评审')));
  assert.ok(errs.some(f => f.message.includes('D02') && f.message.includes('由哪个检查守着') && f.message.includes('为空')));
  assert.ok(errs.some(f => f.message.includes('D02') && f.message.includes('何时重审') && f.message.includes('为空')));
});

test('core.decisions：缺少 docs/DECISIONS.md 或缺「## 架构规矩」时报错', () => {
  const missing = makeTempDecisions(null);
  assert.equal(runRule(missing).code, 4);

  const noSection = makeTempDecisions('# 决定记录\n\n## 愿景\n\n只有愿景。\n');
  const r = runRule(noSection);
  assert.equal(r.code, 4);
  assert.ok(r.json.data.findings.some(f => f.message.includes('架构规矩')));
});

test('core.decisions：被 git 跟踪的文本文件残留 docs/decisions/ 旧路径时报错并指明改为 docs/DECISIONS.md#D编号', () => {
  const dir = makeTempGitRepo({
    'docs/sample.md': '依据：docs/decisions/2026-11-10-industrial-baseline.md D10。\n',
    'tools/note.mjs': '// 参见 docs/decisions/2026-12-07-b-route-own-runtime.md\nexport const ok = true;\n',
  });
  const r = runRule(dir);
  assert.equal(r.code, 4);
  const errs = r.json.data.findings.filter(f => f.rule === 'core.decisions' && f.level === 'error');
  assert.equal(errs.length, 2, JSON.stringify(errs, null, 2));
  assert.ok(errs.some(f => f.file === 'docs/sample.md' && f.line === 1 && f.message.includes('docs/DECISIONS.md#D编号')));
  assert.ok(errs.some(f => f.file === 'tools/note.mjs' && f.line === 1 && f.message.includes('docs/DECISIONS.md#D编号')));
});

test('core.decisions：明确例外名单与二进制文件跳过；名单外走 waivers.json 豁免且 --strict 不放行', () => {
  // 临时夹具的跨目录路径按段拼接，避免 tests/ci/tia-graph.mjs 把夹具键名误判为对真实仓库文件的读取边。
  const signoffsFixture = ['beiming', 'verify', 'signoffs.json'].join('/');
  const guardTestFixture = ['beiming', 'kernel', 'guard.test.mjs'].join('/');
  const dir = makeTempGitRepo({
    'CHANGELOG.md': '- 历史记录提到 docs/decisions/2026-11-10-industrial-baseline.md\n',
    'changelog.d/note.changed.md': '- 历史片段提到 docs/decisions/2026-11-10-industrial-baseline.md\n',
    [signoffsFixture]: '{"review":"见 docs/decisions/2026-12-03-architecture-and-boundaries.md"}\n',
    [guardTestFixture]: "put('docs/decisions/example.md', 'x');\n",
    'assets/sample.bin': Buffer.from([0x00, 0x01, ...Buffer.from('docs/decisions/fake.md')]),
    'README.md': '见 [D21](docs/decisions/2026-12-07-b-route-own-runtime.md)\n',
    'tools/repo-check/core/waivers.json': JSON.stringify({
      schemaVersion: 1,
      waivers: [{
        rule: 'core.decisions',
        file: 'README.md',
        match: 'docs/decisions/',
        owner: '根文档线',
        reason: '并行分支修改中',
      }],
    }, null, 2) + '\n',
  });
  const waived = runRule(dir);
  assert.equal(waived.code, 0, JSON.stringify(waived.json?.data?.findings, null, 2));
  assert.ok(waived.json.data.findings.some(f => f.rule === 'core.decisions' && f.file === 'README.md' && f.level === 'warn' && f.waived?.owner === '根文档线'));

  const strict = runRule(dir, ['--strict']);
  assert.equal(strict.code, 4);
  assert.ok(strict.json.data.findings.some(f => f.rule === 'core.decisions' && f.file === 'README.md' && f.level === 'error'));
});
