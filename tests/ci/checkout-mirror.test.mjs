import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from '../../core/foundation/yaml.mjs';

const workflow = parse(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const { CI_MIRROR_PROBE, CI_MIRROR_RECORD } = workflow.env;
const linuxJobs = ['env-smoke', 'render', 'rust-gate', 'smoke-render', 'unit', 'windows-paths'];

test('all Linux self-hosted checkout jobs lend objects only to the pinned checkout, then record the alternate', () => {
  const connected = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const index = job.steps.findIndex(step => step.id === 'git_mirror');
    if (index < 0) continue;
    connected.push(name);
    const probe = job.steps[index];
    const checkout = job.steps[index + 1];
    const record = job.steps.find(step => step.run?.includes('$CI_MIRROR_RECORD'));
    assert.equal(probe.if, "runner.environment == 'self-hosted' && runner.os == 'Linux'");
    assert.equal(probe.run, 'bash -eu -o pipefail -c "$CI_MIRROR_PROBE"');
    assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
    assert.equal(checkout.if, undefined);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(checkout.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, '${{ steps.git_mirror.outputs.objects }}');
    assert.equal(record.if, "steps.git_mirror.outputs.objects != ''");
    assert.equal(record.env.MIRROR_OBJECTS, '${{ steps.git_mirror.outputs.objects }}');
    assert.ok(job.steps.indexOf(record) > index + 1);
    for (const step of [probe, record]) assert.equal(step['continue-on-error'], undefined);
  }
  assert.deepEqual(connected.sort(), linuxJobs);
  assert.doesNotMatch(CI_MIRROR_PROBE + CI_MIRROR_RECORD, /\b(retry|until|sleep)\b|\$\{\{/);
});

function snapshot(dir) {
  const entries = {};
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    entries[name] = [stat.mode, stat.mtimeMs, stat.isDirectory() ? snapshot(file) : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  }
  return entries;
}

// 真实 0 字节空配置文件：Windows 上 `os.devNull` 是 `\\.\nul`，Git for Windows 对其 stat/access
// 会报 `Invalid argument`（exit 128），必须改用全平台都能 stat 的空文件。
let emptyGitConfig;
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-gitconfig-'));
  emptyGitConfig = path.join(dir, 'empty.gitconfig');
  fs.writeFileSync(emptyGitConfig, '');
});
after(() => {
  if (emptyGitConfig) fs.rmSync(path.dirname(emptyGitConfig), { recursive: true, force: true });
});

function fixtureEnv(extra = {}) {
  // Windows 环境变量大小写不敏感，过滤继承的 GIT_* 也必须大小写不敏感，避免泄漏用户全局配置。
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'));
  return { ...Object.fromEntries(inherited), GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1', ...extra };
}

function command(bin, args, cwd, extra) {
  return execFileSync(bin, args, { cwd, env: fixtureEnv(extra), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const git = (cwd, ...args) => command('git', args, cwd);

for (const mode of ['shallow', 'full', 'sparse', 'missing', 'invalid', 'unset', 'shallow-mirror', 'promisor-mirror']) {
  test(`real Git checkout with ${mode} mirror scenario`, { skip: process.platform === 'win32' && 'Linux runner shell contract' }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-mirror-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const mirror = path.join(root, 'read only.git');
    const work = path.join(root, 'workspace');
    const output = path.join(root, 'outputs');
    fs.writeFileSync(output, '');
    git(root, 'init', '-b', 'main', source);
    git(source, 'config', 'user.name', 'CI fixture');
    git(source, 'config', 'user.email', 'fixture@example.invalid');
    git(source, 'config', 'uploadpack.allowFilter', 'true');
    fs.mkdirSync(path.join(source, 'tests/ci'), { recursive: true });
    const probeFile = 'tests/ci/gate-legs.mjs';
    fs.writeFileSync(path.join(source, probeFile), 'cached content');
    if (mode === 'shallow-mirror') git(source, 'commit', '--allow-empty', '-m', 'ancestor');
    git(source, 'add', probeFile);
    git(source, 'commit', '-m', 'base');
    git(source, 'tag', 'base');
    const cloneOptions = { 'shallow-mirror': ['--depth=1'], 'promisor-mirror': ['--filter=blob:none'] }[mode] ?? [];
    git(root, 'clone', '--bare', '--no-local', ...cloneOptions, source, mirror);
    if (mode === 'shallow-mirror') assert.equal(git(mirror, 'rev-parse', '--is-shallow-repository'), 'true');
    if (mode === 'promisor-mirror') assert.ok(fs.readdirSync(path.join(mirror, 'objects/pack')).some(name => name.endsWith('.promisor')));
    command('chmod', ['-R', 'a-w', mirror], root);
    const before = snapshot(mirror);
    try {
      fs.writeFileSync(path.join(source, 'change'), 'post-mirror change');
      git(source, 'add', 'change');
      git(source, 'commit', '-m', 'target');
      const sha = git(source, 'rev-parse', 'HEAD');
      git(source, 'update-ref', 'refs/pull/17/merge', sha);
      git(source, 'commit', '--allow-empty', '-m', 'newer upstream tip');
      git(root, 'init', work);
      git(work, 'remote', 'add', 'origin', pathToFileURL(source).href);
      const hit = ['shallow', 'full', 'sparse'].includes(mode);
      const value = { missing: path.join(root, 'absent'), invalid: work, unset: '' }[mode] ?? mirror;
      const message = command('bash', ['-eu', '-o', 'pipefail', '-c', CI_MIRROR_PROBE], work, { CI_GIT_MIRROR_DIR: value, GITHUB_OUTPUT: output });
      const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split('=')));
      assert.equal(outputs.objects, hit ? path.join(mirror, 'objects') : undefined);
      if (!hit) assert.match(message, /ordinary checkout/);
      const borrowed = { GIT_ALTERNATE_OBJECT_DIRECTORIES: outputs.objects ?? '' };
      const full = mode === 'full' || !hit;
      const refspec = '+refs/pull/17/merge:refs/remotes/pull/17/merge';
      const options = full ? ['+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*'] : ['--depth=1', '--filter=blob:none'];
      command('git', ['-c', 'protocol.version=2', 'fetch', '--no-tags', 'origin', ...options, refspec], work, borrowed);
      if (mode === 'sparse') command('git', ['sparse-checkout', 'set', '--no-cone', probeFile], work, borrowed);
      command('git', ['checkout', '--detach', sha], work, borrowed);
      if (hit) {
        const log = command('bash', ['-eu', '-o', 'pipefail', '-c', CI_MIRROR_RECORD], work, { GITHUB_SHA: sha, MIRROR_OBJECTS: outputs.objects, MIRROR_START: outputs.start });
        assert.ok(log.includes(`alternate=${outputs.objects}`));
        assert.match(log, /elapsed=\d+s/);
      }
      assert.equal(git(work, 'rev-parse', 'HEAD'), sha);
      assert.equal(git(work, 'rev-parse', '--is-shallow-repository'), String(!full));
      if (full) assert.equal(git(work, 'rev-parse', 'base'), git(source, 'rev-parse', 'base'));
      if (mode === 'shallow-mirror') assert.equal(git(work, 'rev-list', '--count', 'HEAD'), '3');
      if (mode === 'promisor-mirror') {
        assert.equal(fs.readFileSync(path.join(work, probeFile), 'utf8'), 'cached content');
        assert.equal(fs.readFileSync(path.join(work, 'change'), 'utf8'), 'post-mirror change');
      }
      assert.equal(fs.existsSync(path.join(work, 'change')), mode !== 'sparse');
      assert.equal(git(work, 'show', `HEAD:${probeFile}`), 'cached content');
      const alternates = path.join(work, '.git/objects/info/alternates');
      assert.equal(fs.existsSync(alternates), hit);
      const blob = git(source, 'rev-parse', `HEAD:${probeFile}`);
      if (hit) {
        assert.equal(fs.readFileSync(alternates, 'utf8').trim(), outputs.objects, 'record 步骤应把镜像对象目录写进 alternates');
        // alternates 文件让后续没有环境变量的 Git 进程继续复用对象（checkout 自身是否已惰性补一份副本不影响此断言）。
        const viaAlternates = spawnSync('git', ['cat-file', '-e', blob], { cwd: work, env: fixtureEnv() });
        assert.equal(viaAlternates.status, 0, 'alternates 文件应让后续 Git 进程解析镜像对象');
        // 仅完整历史 fetch 走 alternates 引用协商：镜像已有对象不应落到本地对象库（浅/稀疏的 blob:none checkout 可能按需补一份，不在此断言）。
        if (full) {
          fs.unlinkSync(alternates);
          const local = spawnSync('git', ['-c', 'protocol.allow=never', 'cat-file', '-e', blob], { cwd: work, env: fixtureEnv() });
          assert.notEqual(local.status, 0, 'full fetch 应复用镜像对象而不下载重复副本');
        }
      }
      assert.deepEqual(snapshot(mirror), before);
    } finally {
      command('chmod', ['-R', 'u+w', mirror], root);
    }
  });
}

test('fixture git add preserves an external GIT_INDEX_FILE inherited from a hook', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const external = path.join(root, 'external');
  const fixture = path.join(root, 'fixture');
  git(root, 'init', external);
  git(root, 'init', fixture);
  fs.writeFileSync(path.join(external, 'sentinel'), 'already staged');
  git(external, 'add', 'sentinel');
  for (const dir of [external, fixture]) fs.writeFileSync(path.join(dir, 'probe'), 'fixture entry');
  const gitDir = path.join(external, '.git');
  const index = path.join(gitDir, 'index');
  const digest = () => createHash('sha256').update(fs.readFileSync(index)).digest('hex');
  const before = digest();
  const original = process.env;
  try {
    process.env = { ...original, GIT_INDEX_FILE: index, GIT_DIR: gitDir, GIT_WORK_TREE: external };
    git(fixture, 'add', 'probe');
  } finally {
    process.env = original;
  }
  assert.equal(digest(), before);
  assert.equal(git(external, 'ls-files'), 'sentinel');
  assert.equal(git(fixture, 'ls-files'), 'probe');
});
