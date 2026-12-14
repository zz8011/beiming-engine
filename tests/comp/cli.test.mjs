// 合规命令行的契约（附录 C1 退出码、C2 --json 信封、--help 无副作用）与端到端行为（临时 git 仓库）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanRepository } from '../../tools/compliance/lib/scan.mjs';
import { readEntry } from '../../tools/compliance/lib/repo.mjs';
import { REPO, j, hasGit, mkRepo, git, rm, runCli, parseEnvelope, worktreeState } from './helpers.mjs';

const CLIS = ['tools/compliance/scan.mjs', 'tools/compliance/rights-inventory.mjs', 'tools/compliance/signed-urls.mjs', 'tools/compliance/aigc.mjs'];

test('每个命令：--help 退出码 0、写到 stdout、不改任何文件', { skip: !hasGit }, () => {
  const before = worktreeState(REPO);
  for (const cli of CLIS) {
    for (const flag of ['--help', '-h']) {
      const r = runCli(cli, [flag]);
      assert.equal(r.code, 0, `${cli} ${flag}：${r.stderr}`);
      assert.match(r.stdout, /用法/, `${cli} 的帮助要写用法`);
      assert.equal(r.stderr, '');
    }
    // --help 混在别的参数里也只打印帮助（scan --write 之类的副作用不会发生）
    assert.equal(runCli(cli, ['--help', '--json', '--write']).code, 0);
  }
  assert.equal(worktreeState(REPO), before, '--help 改动了工作区');
});

test('每个命令：未知参数退出码 2；加 --json 时 stdout 只有一个信封对象', () => {
  for (const cli of CLIS) {
    const r = runCli(cli, ['--no-such-flag']);
    assert.equal(r.code, 2, `${cli}：${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /下一步/, '用法错误要说清下一步');
    const k = runCli(cli, ['--json', '--no-such-flag']);
    assert.equal(k.code, 2);
    const env = parseEnvelope(k.stdout);
    for (const key of ['ok', 'exitCode', 'command', 'error', 'outputs', 'runJson', 'warnings']) assert.ok(key in env, `${cli} 的信封缺 ${key}`);
    assert.equal(env.schemaVersion, 1);
    assert.equal(env.ok, false);
    assert.equal(env.exitCode, 2);
    assert.equal(env.error.code, 'usage.unknown-option', '与 core/foundation/cli.mjs 同一套用法错误码');
    assert.match(env.error.message, /不认识的选项 --no-such-flag/);
  }
});

test('scan：干净仓库退出码 0；植入令牌、本机路径、内网地址、签名链接、.env 后退出码 4，且不泄露原文', { skip: !hasGit }, () => {
  const only = ['--only', 'secrets,local-paths,private-network,signed-urls,sensitive-files,fsl-boundary', '--allowlist', 'none'];
  const clean = mkRepo({ 'src/a.js': 'export const x = 1;\n', 'README.md': '# 示例\n' });
  try {
    const r = runCli('tools/compliance/scan.mjs', ['--root', clean, '--json', ...only]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(parseEnvelope(r.stdout).result.findings.length, 0);
  } finally { rm(clean); }

  const token = j('gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5');
  const dirty = mkRepo({
    'src/a.js': `const t = "${token}";\nconst p = "${j('/Us', 'ers/alice/proj/x')}";\n`,
    'docs/net.md': `工作站：${['192', '168', '3', '7'].join('.')}\n`,
    'cases/source/old/tts.json': `{"url":"${j('https://b.oss.aliyuncs.com/a.mp3?Expires=1762300000&OSS', 'AccessKeyId=', 'abc', '&Signature=xyz')}"}\n`,
    '.env': 'KEY=1\n',
  });
  try {
    const r = runCli('tools/compliance/scan.mjs', ['--root', dirty, '--json', ...only]);
    assert.equal(r.code, 4, r.stdout);
    const env = parseEnvelope(r.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'compliance');
    const byRule = rule => env.result.findings.filter(f => f.rule === rule);
    assert.equal(byRule('comp.secrets').length, 1);
    assert.equal(byRule('comp.local-paths').length, 1);
    assert.equal(byRule('comp.private-network').length, 1);
    assert.equal(byRule('comp.sensitive-files').length, 1);
    const signed = byRule('comp.signed-urls');
    assert.equal(signed.length, 1);
    assert.equal(signed[0].zone, 'archive');
    assert.equal(signed[0].blocking, false, '历史归档区只报告不阻塞');
    assert.ok(!r.stdout.includes(token), 'JSON 输出里不能有令牌原文');
    // 人读报告同样不泄露，且给出下一步
    const h = runCli('tools/compliance/scan.mjs', ['--root', dirty, ...only]);
    assert.equal(h.code, 4);
    assert.ok(!h.stdout.includes(token));
    assert.match(h.stdout, /下一步/);
    // --staged：只看暂存区的新改动
    fs.writeFileSync(path.join(dirty, 'src/b.js'), `const k = "${token}";\n`);
    git(dirty, ['add', '--', 'src/b.js']);
    const st = runCli('tools/compliance/scan.mjs', ['--root', dirty, '--staged', '--json', '--only', 'secrets', '--allowlist', 'none']);
    assert.equal(st.code, 4);
    assert.deepEqual(parseEnvelope(st.stdout).result.findings.map(f => f.file), ['src/b.js']);
  } finally { rm(dirty); }
});

test('scan：不是目录退出码 3，规则名拼错退出码 2', () => {
  assert.equal(runCli('tools/compliance/scan.mjs', ['--root', path.join(REPO, 'no-such-dir')]).code, 3);
  const r = runCli('tools/compliance/scan.mjs', ['--only', 'secretz']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /可选/);
});

test('scan：仓库自己的合规工具、测试与文档不会扫到自己', () => {
  const r = runCli('tools/compliance/scan.mjs', ['--json', '--scope', 'tree', '--allowlist', 'none', '--only', 'secrets,local-paths,private-network,signed-urls,personal-email,fsl-boundary,sensitive-files,aigc']);
  const env = parseEnvelope(r.stdout);
  const own = env.result.findings.filter(f => /^(tools\/compliance\/|tools\/repo-check\/rules\/comp\/|tests\/comp\/|docs\/rights\/|SECURITY\.md|REUSE\.toml|LICENSES\/)/.test(f.file));
  assert.deepEqual(own.map(f => `${f.rule} ${f.file}:${f.line}`), []);
});

test('signed-urls strip：默认只演练；--write 只删查询串、JSON 仍合法、重复执行无副作用；有未提交改动时拒绝', { skip: !hasGit }, () => {
  const url = j('https://b.oss.aliyuncs.com/a.mp3?Expires=1762300000&OSS', 'AccessKeyId=', 'abc', '&Signature=x%2By');
  const body = `{\r\n  "data": {"audio": "${url}"},\r\n  "n": 1\r\n}\r\n`;
  const dir = mkRepo({ 'cases/source/c1/tts.json': body, 'cases/source/c1/keep.txt': 'no urls\n' });
  try {
    const file = path.join(dir, 'cases/source/c1/tts.json');
    const dry = runCli('tools/compliance/signed-urls.mjs', ['strip', '--root', dir, '--json']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), body, '演练不能写文件');
    assert.equal(parseEnvelope(dry.stdout).result.files[0].removed, 1);
    fs.appendFileSync(file, ' ');
    assert.equal(runCli('tools/compliance/signed-urls.mjs', ['strip', '--root', dir, '--write']).code, 2, '目标文件有未提交改动时拒绝');
    git(dir, ['checkout', '--', 'cases/source/c1/tts.json']);
    const patch = path.join(dir, 'patch.json');
    const w = runCli('tools/compliance/signed-urls.mjs', ['strip', '--root', dir, '--write', '--patch-out', patch, '--json']);
    assert.equal(w.code, 0, w.stderr);
    const after = fs.readFileSync(file, 'utf8');
    assert.equal(after, body.replace(url, url.slice(0, url.indexOf('?'))), '只删掉查询串，其余字节（含 CRLF）不变');
    JSON.parse(after);
    const p = JSON.parse(fs.readFileSync(patch, 'utf8'));
    assert.equal(p.files[0].source, 'source/c1/tts.json');
    assert.notEqual(p.files[0].oldSha256, p.files[0].newSha256);
    git(dir, ['add', '--', 'cases/source/c1/tts.json']);
    git(dir, ['commit', '-q', '-m', 'strip']);
    const again = runCli('tools/compliance/signed-urls.mjs', ['strip', '--root', dir, '--write', '--json']);
    assert.equal(parseEnvelope(again.stdout).result.files.length, 0, '重复执行没有可改的');
    const list = runCli('tools/compliance/signed-urls.mjs', ['list', '--root', dir, '--json']);
    assert.equal(parseEnvelope(list.stdout).result.count, 0);
  } finally { rm(dir); }
});

test('signed-urls list：子命令拼错退出码 2，--check 发现清单过期退出码 4', { skip: !hasGit }, () => {
  assert.equal(runCli('tools/compliance/signed-urls.mjs', ['lst']).code, 2);
  const dir = mkRepo({ 'cases/source/c1/t.json': `{"u":"${j('https://b.example.com/a?X-Amz-', 'Signature=abc')}"}\n`, 'docs/list.md': '旧清单\n' });
  try {
    const r = runCli('tools/compliance/signed-urls.mjs', ['list', '--md', '--check', 'docs/list.md', '--root', dir]);
    assert.equal(r.code, 4);
    assert.equal(runCli('tools/compliance/signed-urls.mjs', ['list', '--md', '--out', 'docs/list.md', '--root', dir]).code, 0);
    assert.equal(runCli('tools/compliance/signed-urls.mjs', ['list', '--md', '--check', 'docs/list.md', '--root', dir]).code, 0);
  } finally { rm(dir); }
});

test('rights-inventory：登记册与案例目录一致；--check 与 --write 不能同用', () => {
  const r = runCli('tools/compliance/rights-inventory.mjs', ['--check', '--json']);
  assert.equal(r.code, 0, r.stdout);
  const env = parseEnvelope(r.stdout);
  assert.equal(env.ok, true);
  const ids = env.result.inventory.categories.map(c => c.id);
  assert.ok(ids.includes('R01') && ids.includes('R02') && ids.includes('R03'), '上美影、乐奇、参考图三类必须在册');
  assert.equal(runCli('tools/compliance/rights-inventory.mjs', ['--check', '--write']).code, 2);
  assert.equal(runCli('tools/compliance/rights-inventory.mjs', ['--root', path.join(REPO, 'no-such-dir')]).code, 3);
});

test('rights-inventory：结果与语言环境无关（中文、英文、C 环境下 --check 都通过）', () => {
  for (const loc of ['zh_CN.UTF-8', 'en_US.UTF-8', 'C.UTF-8']) {
    const r = runCli('tools/compliance/rights-inventory.mjs', ['--check'], { env: { LANG: loc, LC_ALL: loc } });
    assert.equal(r.code, 0, `${loc} 下登记册核对失败：${r.stdout}${r.stderr}`);
  }
});

test('scan personal-email：D02 之后用个人邮箱的提交，没推送时阻断，已在远端（公开历史）时只报告', { skip: !hasGit }, () => {
  const personal = j('someone', '@', 'gmail', '.com');   // 拼出来：源码里不出现完整地址
  const repo = mkRepo({ 'a.txt': '1\n' });
  const bare = fs.mkdtempSync(path.join(path.dirname(repo), 'beiming-comp-remote-'));
  try {
    fs.writeFileSync(path.join(repo, 'b.txt'), '2\n');
    git(repo, ['add', '--', 'b.txt']);
    const env = { GIT_AUTHOR_DATE: '2026-11-11T12:00:00+08:00', GIT_COMMITTER_DATE: '2026-11-11T12:00:00+08:00' };
    const r0 = spawnSync('git', ['-C', repo, '-c', `user.email=${personal}`, '-c', 'user.name=x', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'late'], { env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.equal(r0.status, 0, r0.stderr);
    const scan = () => runCli('tools/compliance/scan.mjs', ['--root', repo, '--json', '--only', 'personal-email', '--allowlist', 'none']);
    const before = scan();
    assert.equal(before.code, 4, '没推送的个人邮箱提交是阻断级');
    git(bare, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    git(repo, ['fetch', '-q', 'origin']);
    const after = scan();
    assert.equal(after.code, 0, `推到远端之后只报告：${after.stdout}`);
    assert.ok(parseEnvelope(after.stdout).result.findings.some(f => f.rule === 'comp.personal-email' && f.blocking === false), '仍然报告（不阻断）');
  } finally { rm(repo); rm(bare); }
});

test('scanRepository：缓存键包含 now，同进程不同时间点不复用过期豁免与签名链接判定', { skip: !hasGit }, () => {
  const token = j('gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5');
  // 2026-11-15T12:00:00Z = 1794744000
  const url = j('https://b.oss.aliyuncs.com/a.mp3?Expires=1794744000&OSS', 'AccessKeyId=', 'abc', '&Signature=xyz');
  const allow = JSON.stringify({
    schemaVersion: 1,
    entries: [{
      rule: 'comp.secrets',
      path: 'src/a.js',
      kind: 'pending',
      reason: '测试定时豁免在过期前后重新计算',
      owner: 'test',
      added: '2026-11-01',
      expires: '2026-12-31',
      ref: 'test-ref',
    }],
  }, null, 2);
  const dir = mkRepo({
    'src/a.js': `const t = "${token}";\n`,
    'docs/link.txt': `${url}\n`,
    'allow.json': allow,
  });
  try {
    const beforeExp = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'allow.json', now: Date.parse('2026-12-01T00:00:00Z') });
    assert.equal(beforeExp.findings.filter(f => f.blocking).length, 0, '过期前应豁免');
    assert.equal(beforeExp.suppressed.length, 1);

    const afterExp = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'allow.json', now: Date.parse('2027-01-15T00:00:00Z') });
    assert.ok(afterExp.findings.some(f => f.rule === 'comp.secrets' && f.blocking), '过期后同进程重扫不能复用旧豁免结果');
    assert.ok(afterExp.findings.some(f => f.rule === 'comp.allowlist' && f.blocking), '过期后应报告允许清单条目过期');
    assert.equal(afterExp.suppressed.length, 0);

    const urlBefore = scanRepository({ root: dir, only: ['comp.signed-urls'], allowlistPath: null, now: Date.parse('2026-11-15T11:00:00Z') });
    const urlAfter = scanRepository({ root: dir, only: ['comp.signed-urls'], allowlistPath: null, now: Date.parse('2026-11-15T13:00:00Z') });
    assert.equal(urlBefore.findings[0].meta.expired, false, '签名链接过期前 expired 应为 false');
    assert.equal(urlAfter.findings[0].meta.expired, true, '同一天内签名链接过期后 expired 应为 true');

    // 不显式传 now 时仍共用同一天缓存，保证规范检查多规则复用一次扫描
    const def1 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: null });
    const def2 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: null });
    assert.strictEqual(def1, def2, '默认调用应复用同进程缓存');
  } finally { rm(dir); }
});

test('readEntry(staged)：分批读取多个暂存文件时按需补载，不误报 missing', { skip: !hasGit }, () => {
  const dir = mkRepo({ 'a.txt': 'init\n' });
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'beta\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'gamma\n');
    git(dir, ['add', '--', 'a.txt', 'b.txt', 'c.txt']);

    const first = readEntry(dir, 'a.txt', { staged: true });
    assert.equal(first.text, 'alpha\n');
    assert.equal(first.skipped, undefined);

    const second = readEntry(dir, 'b.txt', { staged: true });
    assert.equal(second.text, 'beta\n', '第二次按需读另一暂存文件不应误报 missing');
    assert.equal(second.skipped, undefined);

    const third = readEntry(dir, 'c.txt', { staged: true, stagedList: ['a.txt', 'c.txt'] });
    assert.equal(third.text, 'gamma\n', '带不同 stagedList 分批读取不应误报 missing');

    const outsideList = readEntry(dir, 'b.txt', { staged: true, stagedList: ['a.txt'] });
    assert.equal(outsideList.text, 'beta\n');

    const absent = readEntry(dir, 'nope.txt', { staged: true });
    assert.equal(absent.text, null);
    assert.equal(absent.skipped, 'missing');

    // 同一进程内更新暂存区内容后应读到新版本
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha-v2\n');
    git(dir, ['add', '--', 'a.txt']);
    const updated = readEntry(dir, 'a.txt', { staged: true });
    assert.equal(updated.text, 'alpha-v2\n');
  } finally { rm(dir); }
});

test('scan：显式传入不存在或非法的 --allowlist 时报错，默认无参和 none 不受影响', { skip: !hasGit }, () => {
  const dir = mkRepo({ 'src/a.js': 'export const ok = 1;\n' });
  try {
    // 默认无参调用在缺少默认允许清单文件的临时仓库里仍照常通过
    const def = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--json']);
    assert.equal(def.code, 0, def.stdout + def.stderr);

    // 显式 none 仍照常通过
    const none = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--allowlist', 'none', '--json']);
    assert.equal(none.code, 0, none.stdout + none.stderr);

    // 显式传不存在的 --allowlist：报错退出 3，不能静默当空清单
    const missing = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--allowlist', 'no-such-allowlist.json']);
    assert.equal(missing.code, 3, `stdout=${missing.stdout} stderr=${missing.stderr}`);
    assert.match(missing.stderr, /允许清单/);
    assert.match(missing.stderr, /下一步/);

    const missingJson = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--allowlist', 'no-such-allowlist.json', '--json']);
    assert.equal(missingJson.code, 3, missingJson.stdout);
    const env = parseEnvelope(missingJson.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.exitCode, 3);
    assert.equal(env.error.code, 'env');
    assert.match(env.error.message, /no-such-allowlist\.json/);

    // 显式传默认路径但目标仓库没有该文件：同样报错退出 3
    const missingDefault = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--allowlist', 'tools/compliance/allowlist.json']);
    assert.equal(missingDefault.code, 3);

    // 显式传目录而非文件：报错退出 3
    const isDir = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--allowlist', 'src']);
    assert.equal(isDir.code, 3);

    // 显式传空字符串：用法错误退出 2
    const empty = runCli('tools/compliance/scan.mjs', ['--root', dir, '--only', 'secrets', '--allowlist', '']);
    assert.equal(empty.code, 2);

    // 直接调用 scanRepository 传不存在的自定义 allowlistPath 也报错
    assert.throws(() => scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'no-such-allowlist.json' }), err => err.exitCode === 3);
  } finally { rm(dir); }
});

test('scanRepository：同进程当天重新暂存、提交或修改允许清单后缓存失效，未变化时仍复用缓存', { skip: !hasGit }, () => {
  const token = j('gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5');
  const cleanSameLen = 'x'.repeat(token.length);
  const dir = mkRepo({ 'src/a.js': 'export const ok = 1;\n' });
  try {
    // 1) staged 模式：重新暂存同长度修复、新增暂存文件、提交清空暂存区都会让缓存失效
    fs.writeFileSync(path.join(dir, 'src/a.js'), `const t = "${token}";\n`);
    git(dir, ['add', '--', 'src/a.js']);

    const s1 = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: null });
    assert.deepEqual(s1.findings.map(f => f.file), ['src/a.js'], '首次暂存违规文件应命中');
    const s1Again = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: null });
    assert.strictEqual(s1, s1Again, '暂存区与允许清单未变化时应继续复用缓存');

    fs.writeFileSync(path.join(dir, 'src/a.js'), `const t = "${cleanSameLen}";\n`);
    git(dir, ['add', '--', 'src/a.js']);
    const s2 = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: null });
    assert.equal(s2.findings.length, 0, '重新暂存修复后的同长度内容后不能返回旧报告');

    fs.writeFileSync(path.join(dir, 'src/b.js'), `const k = "${token}";\n`);
    git(dir, ['add', '--', 'src/b.js']);
    const s3 = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: null });
    assert.deepEqual(s3.findings.map(f => f.file), ['src/b.js'], '新增暂存违规文件后应重新扫描');

    git(dir, ['commit', '-q', '-m', 'commit staged files']);
    const s4 = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: null });
    assert.equal(s4.findings.length, 0, '提交后暂存区为空，不能继续返回旧暂存报告');

    // 2) 允许清单修改（含同长度原地改写）、删除与默认清单新建都会让缓存失效
    const allowFile = path.join(dir, 'allow.json');
    const makeAllow = targetPath => JSON.stringify({
      schemaVersion: 1,
      entries: targetPath ? [{
        rule: 'comp.secrets',
        path: targetPath,
        kind: 'false-positive',
        reason: '测试同进程修改允许清单后刷新扫描结果',
        owner: 'test',
        added: '2026-11-01',
      }] : [],
    }, null, 2);

    fs.writeFileSync(allowFile, makeAllow(null));
    const a1 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'allow.json' });
    assert.deepEqual(a1.findings.filter(f => f.blocking).map(f => f.file), ['src/b.js']);
    assert.equal(a1.suppressed.length, 0);

    fs.writeFileSync(allowFile, makeAllow('src/b.js'));
    const a2 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'allow.json' });
    assert.equal(a2.findings.filter(f => f.blocking).length, 0, '修改允许清单新增豁免后不能返回旧报告');
    assert.equal(a2.suppressed.length, 1);

    // 同长度原地改写（src/b.js -> src/c.js），不依赖 mtime 精度也能失效
    fs.writeFileSync(allowFile, makeAllow('src/c.js'));
    const a3 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'allow.json' });
    assert.deepEqual(a3.findings.filter(f => f.blocking).map(f => f.file), ['src/b.js'], '同长度改写允许清单后缓存必须失效');
    assert.equal(a3.suppressed.length, 0);

    // 删除自定义允许清单后不能返回旧报告，应按不存在报错
    fs.unlinkSync(allowFile);
    assert.throws(
      () => scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: 'allow.json' }),
      err => err.exitCode === 3,
      '删除自定义允许清单后不能继续返回旧缓存',
    );

    // staged 模式下仅改允许清单（暂存区不动）也必须失效
    fs.writeFileSync(path.join(dir, 'src/a.js'), `const t = "${token}";\n`);
    git(dir, ['add', '--', 'src/a.js']);
    fs.writeFileSync(allowFile, makeAllow(null));
    const sa1 = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: 'allow.json' });
    assert.deepEqual(sa1.findings.filter(f => f.blocking).map(f => f.file), ['src/a.js']);
    fs.writeFileSync(allowFile, makeAllow('src/a.js'));
    const sa2 = scanRepository({ root: dir, staged: true, only: ['comp.secrets'], allowlistPath: 'allow.json' });
    assert.equal(sa2.findings.filter(f => f.blocking).length, 0, '暂存区不变但允许清单变化时不能返回旧报告');
    assert.equal(sa2.suppressed.length, 1);

    // 默认允许清单从无到有创建后也必须失效
    const d1 = scanRepository({ root: dir, only: ['comp.secrets'] });
    assert.equal(d1.findings.filter(f => f.blocking).length, 2);
    const defaultAllow = path.join(dir, 'tools/compliance/allowlist.json');
    fs.mkdirSync(path.dirname(defaultAllow), { recursive: true });
    fs.writeFileSync(defaultAllow, makeAllow('src/*.js'));
    const d2 = scanRepository({ root: dir, only: ['comp.secrets'] });
    assert.equal(d2.findings.filter(f => f.blocking).length, 0, '新建默认允许清单后不能返回旧报告');
    assert.equal(d2.suppressed.length, 2);

    // 3) 非 staged 模式：工作区原地同长度修改已跟踪文件后缓存也应失效
    const w1 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: null });
    assert.deepEqual(w1.findings.map(f => f.file).sort(), ['src/a.js', 'src/b.js']);
    fs.writeFileSync(path.join(dir, 'src/b.js'), `const k = "${cleanSameLen}";\n`);
    const w2 = scanRepository({ root: dir, only: ['comp.secrets'], allowlistPath: null });
    assert.deepEqual(w2.findings.map(f => f.file), ['src/a.js'], '修改工作区已跟踪文件后不能返回旧报告');
  } finally { rm(dir); }
});

test('scan --only aigc：已跟踪的 film.json 在工作区被目录替代或不可读时跳过而不中止扫描', { skip: !hasGit }, () => {
  const dir = mkRepo({
    'films/bad/film.json': '{"aigc":{"contains":false}}\n',
    'films/good/film.json': '{"title":"missing-aigc"}\n',
  });
  try {
    // 用同名目录替换已跟踪的 film.json，模拟读取抛 EISDIR
    const badPath = path.join(dir, 'films/bad/film.json');
    fs.unlinkSync(badPath);
    fs.mkdirSync(badPath);

    const res = scanRepository({ root: dir, only: ['comp.aigc'], allowlistPath: null });
    assert.ok(
      res.findings.some(f => f.file === 'films/good/film.json' && /aigc\.contains/.test(f.message)),
      '应跳过不可读的 films/bad/film.json 并继续扫描其余作品',
    );
  } finally { rm(dir); }
});
