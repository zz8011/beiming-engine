// core.architecture-pages 规则单元测试：覆盖缺节、「由哪个检查守着」为空、两类规则节标题、
// 「没有检查，靠评审」放行、代码块内假标题、README.md 豁免以及本仓库真实 docs/architecture/。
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

function makePage({
  ruleHeading = '谁可以引用谁',
  guardBody = '没有检查，靠评审',
  omit = [],
} = {}) {
  const sections = [
    ['分开了什么', '把模块 A 与模块 B 分开。'],
    [ruleHeading, '- 模块 A 可以引用模块 B。'],
    ['由哪个检查守着', guardBody],
    ['改之前先看', '- `README.md`'],
    ['已知的缺口', '无。'],
  ];
  const parts = ['# 示例边界', ''];
  for (const [title, body] of sections) {
    if (omit.includes(title)) continue;
    parts.push(`## ${title}`, '');
    if (body !== null) parts.push(body, '');
  }
  return parts.join('\n');
}

function makeTempArch(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-arch-'));
  made.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","private":true}\n');
  if (files !== null) {
    fs.mkdirSync(path.join(dir, 'docs/architecture'), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const abs = path.join(dir, 'docs/architecture', ...name.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
  }
  return dir;
}

function runRule(dir) {
  const args = [CHECK, '--only', 'core.architecture-pages', '--json', ...(dir ? ['--root', dir] : [])];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
}

test('core.architecture-pages：本仓库真实 docs/architecture/ 全部通过检查', () => {
  const r = runRule(null);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings, null, 2));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.summary.errors, 0);
});

test('core.architecture-pages：README.md 豁免，支持「谁可以引用谁」与「谁可以写哪里」及「没有检查，靠评审」', () => {
  const dir = makeTempArch({
    'README.md': '# 架构边界索引\n\n仅索引表，不需要五节。\n',
    'deps.md': makePage({ ruleHeading: '谁可以引用谁', guardBody: '- `guard.mjs`' }),
    'writes.md': makePage({ ruleHeading: '谁可以写哪里', guardBody: '没有检查，靠评审' }),
  });
  const r = runRule(dir);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings, null, 2));
});

test('core.architecture-pages：缺五节中任意一节即报错并给出补法提示', () => {
  for (const title of ['分开了什么', '谁可以引用谁', '由哪个检查守着', '改之前先看', '已知的缺口']) {
    const dir = makeTempArch({
      'README.md': '# 索引\n',
      'broken.md': makePage({ omit: [title] }),
    });
    const r = runRule(dir);
    assert.equal(r.code, 4, `缺「${title}」应退出 4`);
    const errs = r.json.data.findings.filter(f => f.rule === 'core.architecture-pages' && f.level === 'error');
    assert.equal(errs.length, 1, JSON.stringify(errs, null, 2));
    assert.ok(errs[0].message.includes(title), `报错应包含缺失节名：${errs[0].message}`);
    assert.ok(errs[0].hint && errs[0].hint.includes('补上'), `应给出补法提示：${errs[0].hint}`);
  }
});

test('core.architecture-pages：「由哪个检查守着」为空、纯空白、仅注释或空列表项时报错', () => {
  for (const guardBody of ['', '   \n\t  ', '<!-- 待补 -->', '- \n*   ']) {
    const dir = makeTempArch({
      'README.md': '# 索引\n',
      'empty-guard.md': makePage({ guardBody }),
    });
    const r = runRule(dir);
    assert.equal(r.code, 4, `guardBody=${JSON.stringify(guardBody)} 应退出 4`);
    const errs = r.json.data.findings.filter(f => f.rule === 'core.architecture-pages' && f.level === 'error');
    assert.equal(errs.length, 1, JSON.stringify(errs, null, 2));
    assert.ok(errs[0].message.includes('一节为空'));
    assert.ok(errs[0].hint.includes('没有检查，靠评审'));
  }
});

test('core.architecture-pages：代码块里的二级标题不算真实章节', () => {
  const dir = makeTempArch({
    'README.md': '# 索引\n',
    'fenced.md': [
      '# 假章节示例',
      '',
      '## 分开了什么',
      '',
      '示例说明。',
      '',
      '## 谁可以引用谁',
      '',
      '```md',
      '## 由哪个检查守着',
      '这是代码块里的示例，不是真章节。',
      '```',
      '',
      '## 改之前先看',
      '',
      '- `README.md`',
      '',
      '## 已知的缺口',
      '',
      '无。',
      '',
    ].join('\n'),
  });
  const r = runRule(dir);
  assert.equal(r.code, 4);
  const errs = r.json.data.findings.filter(f => f.rule === 'core.architecture-pages' && f.level === 'error');
  assert.ok(errs.some(f => f.message.includes('由哪个检查守着')));
});

test('core.architecture-pages：缺少目录或只有 README.md 时报错', () => {
  assert.equal(runRule(makeTempArch(null)).code, 4);
  const onlyReadme = runRule(makeTempArch({ 'README.md': '# 索引\n' }));
  assert.equal(onlyReadme.code, 4);
  assert.ok(onlyReadme.json.data.findings.some(f => f.message.includes('没有架构边界说明页')));
});
