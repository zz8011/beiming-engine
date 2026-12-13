// core.decisions 规则单元测试：覆盖缺项、空值、「没有检查，靠评审」放行以及本仓库真实 docs/DECISIONS.md。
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

function makeTempDecisions(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-decisions-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","private":true}\n');
  if (content !== null) fs.writeFileSync(path.join(dir, 'docs/DECISIONS.md'), content);
  return dir;
}

function runRule(dir) {
  const args = [CHECK, '--only', 'core.decisions', '--json', ...(dir ? ['--root', dir] : [])];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
}

test('core.decisions：本仓库真实 docs/DECISIONS.md 通过检查', () => {
  const r = runRule(null);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings, null, 2));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.summary.errors, 0);
});

test('core.decisions：写明「没有检查，靠评审」且有「何时重审」时通过', () => {
  const dir = makeTempDecisions([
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
  ].join('\n'));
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
