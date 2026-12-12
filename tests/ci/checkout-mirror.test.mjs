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
    assert.equal(probe.shell, 'bash');
    assert.equal(probe.run, 'bash -eu -o pipefail -c "$CI_MIRROR_PROBE"');
    assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
    assert.equal(checkout.if, undefined);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(checkout.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, '${{ steps.git_mirror.outputs.objects }}');
    assert.equal(record.if, "steps.git_mirror.outputs.objects != ''");
    assert.equal(record.shell, 'bash');
    assert.equal(record.run, 'bash -eu -o pipefail -c "$CI_MIRROR_RECORD"');
    assert.equal(record.env.MIRROR_OBJECTS, '${{ steps.git_mirror.outputs.objects }}');
    assert.equal(record.env.MIRROR_START, '${{ steps.git_mirror.outputs.start }}');
    assert.ok(job.steps.indexOf(record) > index + 1);
    for (const step of [probe, record]) assert.equal(step['continue-on-error'], undefined);
  }
  assert.deepEqual(connected.sort(), linuxJobs);
  const renderCheckout = workflow.jobs.render.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(renderCheckout.with.filter, "${{ steps.git_mirror.outputs.objects && matrix.part != 'golden' && matrix.part != 'tests-rest-b' && 'blob:none' || '' }}", 'render 的 blob:none 过滤器只能挂在走镜像的浅拉取分片上');
  assert.doesNotMatch(CI_MIRROR_PROBE + CI_MIRROR_RECORD, /\b(retry|until|sleep)\b|\$\{\{/);
});

// 输出行按首个 = 切分：TMPDIR 含 = 时 objects 的值里还有 =。
function parseOutputs(text) {
  return Object.fromEntries(text.split('\n').filter(Boolean).map(line => {
    const cut = line.indexOf('=');
    return [line.slice(0, cut), line.slice(cut + 1)];
  }));
}

function snapshot(dir) {
  const entries = {};
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    const content = stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isDirectory() ? snapshot(file) : createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    entries[name] = [stat.mode, stat.mtimeMs, content];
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

const mirrorHits = ['shallow', 'full', 'sparse', 'equals', 'blank-alternates', 'missing-info'];
const infoModes = { 'locked-info': 0o000, 'unsearchable-info': 0o400, 'unreadable-info': 0o100 };

function infoProbeShell(info, mode, spawn = spawnSync) {
  if (mode === undefined) return ['bash'];
  const read = mode & 0o400 ? '-r' : '! -r';
  const search = mode & 0o100 ? '-x' : '! -x';
  const check = ['-c', `[ -d "$1" ] && [ ${read} "$1" ] && [ ${search} "$1" ]`, 'bash', info];
  const options = { env: fixtureEnv(), encoding: 'utf8' };
  const direct = spawn('bash', check, options);
  if (direct.status === 0) return ['bash'];
  assert.equal(direct.status, 1, direct.error?.message ?? direct.stderr);
  const restricted = ['--bounding-set=-dac_override,-dac_read_search', 'bash'];
  const result = spawn('setpriv', [...restricted, ...check], options);
  const reason = result.error?.message || result.stderr?.trim() || `exit ${result.status}`;
  assert.equal(result.status, 0, `bash 未遵守 objects/info 权限且 setpriv 无法降权：${reason}`);
  return ['setpriv', ...restricted];
}

test('UID 0 without DAC overrides runs bash directly even when setpriv is missing', t => {
  if (process.getuid) t.mock.method(process, 'getuid', () => 0);
  const shell = infoProbeShell('objects/info', 0o000, (bin, args) => {
    assert.equal(bin, 'bash', '目录已拒访时不得调用 setpriv');
    assert.match(args[1], /! -r .* && .* ! -x /);
    return { status: 0 };
  });
  assert.deepEqual(shell, ['bash']);
});

test('objects/info permission checks require a working setpriv only when bash bypasses the mode', () => {
  const select = result => infoProbeShell('objects/info', 0o000, bin => bin === 'bash' ? { status: 1 } : result);
  assert.deepEqual(select({ status: 0 }), ['setpriv', '--bounding-set=-dac_override,-dac_read_search', 'bash']);
  assert.throws(() => select({ status: null, error: new Error('ENOENT') }), /setpriv 无法降权：ENOENT/);
  assert.throws(() => select({ status: 127, stderr: 'apply bounding set' }), /setpriv 无法降权：apply bounding set/);
});

const brokenQueries = {
  'broken-partialclone': '--get extensions.partialclone',
  'broken-promisor': String.raw`--get-regexp '^remote\..*\.promisor$'`,
  'broken-config': String.raw`--get-regexp '^remote\..*\.partialclonefilter$'`,
};
for (const mode of [...mirrorHits, 'missing', 'invalid', 'unset', 'relative', 'colon', 'control', 'shallow-mirror', 'promisor-mirror', 'alternates-mirror', 'partialclonefilter-mirror', 'included-partialclonefilter', 'unreadable-alternates',
  'dangling-info', 'dangling-alternates', 'partialclone-key', 'promisor-key', ...Object.keys(infoModes), ...Object.keys(brokenQueries)]) {
  test(`real Git checkout with ${mode} mirror scenario`, { skip: process.platform === 'win32' && 'Linux runner shell contract' }, t => {
    // equals 模拟 TMPDIR 含 = 的 runner；colon / control 模拟非法镜像路径，三者与 relative 一样都指向真实可用的镜像。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), mode === 'equals' ? 'checkout-mirror=tmp=' : 'checkout-mirror-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const mirror = path.join(root, { colon: 'read:only.git', control: 'read\nonly.git' }[mode] ?? 'read only.git');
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
    const info = path.join(mirror, 'objects/info');
    if (mode === 'missing-info' || mode === 'dangling-info') fs.rmdirSync(info);
    if (mode === 'dangling-info') fs.symlinkSync('absent', info);
    if (mode === 'dangling-alternates') fs.symlinkSync('absent', path.join(info, 'alternates'));
    if (mode === 'partialclone-key') git(mirror, 'config', 'extensions.partialclone', 'origin');
    if (mode === 'promisor-key') git(mirror, 'config', 'remote.origin.promisor', 'true');
    if (mode === 'shallow-mirror') assert.equal(git(mirror, 'rev-parse', '--is-shallow-repository'), 'true');
    if (mode === 'promisor-mirror') assert.ok(fs.readdirSync(path.join(mirror, 'objects/pack')).some(name => name.endsWith('.promisor')));
    if (mode === 'alternates-mirror') fs.writeFileSync(path.join(mirror, 'objects/info/alternates'), `${path.join(source, '.git/objects')}\n`);
    if (mode === 'blank-alternates') fs.writeFileSync(path.join(mirror, 'objects/info/alternates'), '\n\n');
    if (mode === 'unreadable-alternates') fs.mkdirSync(path.join(mirror, 'objects/info/alternates'));
    if (mode === 'partialclonefilter-mirror') git(mirror, 'config', 'remote.origin.partialclonefilter', 'blob:none');
    if (mode === 'included-partialclonefilter') {
      git(mirror, 'config', '--file', 'included.config', 'remote.origin.partialclonefilter', 'blob:none');
      git(mirror, 'config', 'include.path', 'included.config');
    }
    let probe = CI_MIRROR_PROBE;
    if (mode in brokenQueries) {
      const broken = path.join(mirror, 'broken.config');
      fs.writeFileSync(broken, '[broken\n');
      assert.throws(() => git(mirror, '-c', `include.path=${broken}`, 'config', '--get-regexp', '.'), { status: 128 });
      const query = `config ${brokenQueries[mode]}`;
      probe = probe.replace(`mirror_git ${query}`, () => `mirror_git -c include.path="$mirror/broken.config" ${query}`);
    }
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
      const hit = mirrorHits.includes(mode);
      const value = { missing: path.join(root, 'absent'), invalid: work, unset: '', relative: path.relative(work, mirror) }[mode] ?? mirror;
      const originalMode = mode in infoModes ? fs.statSync(info).mode : null;
      let message;
      try {
        if (originalMode !== null) fs.chmodSync(info, infoModes[mode]);
        const [shell, ...args] = infoProbeShell(info, infoModes[mode]);
        message = command(shell, [...args, '-eu', '-o', 'pipefail', '-c', probe], work, { CI_GIT_MIRROR_DIR: value, GITHUB_OUTPUT: output });
      } finally {
        if (originalMode !== null) fs.chmodSync(info, originalMode);
      }
      const outputs = parseOutputs(fs.readFileSync(output, 'utf8'));
      assert.equal(outputs.objects, hit ? path.join(mirror, 'objects') : undefined);
      if (hit) assert.match(outputs.start, /^\d+$/, '探测须输出 epoch 秒的 start');
      if (!hit) assert.match(message, /ordinary checkout/);
      const borrowed = { GIT_ALTERNATE_OBJECT_DIRECTORIES: outputs.objects ?? '' };
      const full = mode === 'full' || !hit;
      const refspec = '+refs/pull/17/merge:refs/remotes/pull/17/merge';
      const options = full ? ['+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*'] : ['--depth=1', '--filter=blob:none'];
      command('git', ['-c', 'protocol.version=2', 'fetch', '--no-tags', 'origin', ...options, refspec], work, borrowed);
      if (mode === 'sparse') command('git', ['sparse-checkout', 'set', '--no-cone', probeFile], work, borrowed);
      command('git', ['checkout', '--detach', sha], work, borrowed);
      if (hit) {
        // date 换成固定输出：elapsed 是 date - MIRROR_START 的算术差，固定 date 才能精确核对，且与机器快慢无关。
        const bin = path.join(root, 'bin');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'date'), '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "+%s" ] || { echo "expected date +%s" >&2; exit 2; }\necho "$FIXED_NOW"\n', { mode: 0o755 });
        const recordEnv = fixtureEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}`, MIRROR_OBJECTS: outputs.objects, MIRROR_START: outputs.start });
        const record = (cwd, githubSha, delta) => spawnSync('bash', ['-eu', '-o', 'pipefail', '-c', CI_MIRROR_RECORD], { cwd, env: { ...recordEnv, FIXED_NOW: Number(outputs.start) + delta, GITHUB_SHA: githubSha }, encoding: 'utf8' });
        const mismatchWork = path.join(root, 'mismatch');
        fs.cpSync(work, mismatchWork, { recursive: true });
        const mismatch = record(mismatchWork, git(source, 'rev-parse', 'base'), 7);
        assert.notEqual(mismatch.status, 0, 'record 须拒绝 HEAD 与 GITHUB_SHA 不一致的检出');
        assert.doesNotMatch(mismatch.stdout, /mirror checkout sha=/);
        assert.equal(fs.existsSync(path.join(work, '.git/objects/info/alternates')), false, '反例不得污染正例工作区');
        for (const delta of [7, 19]) {
          const recorded = record(work, sha, delta);
          assert.equal(recorded.status, 0, recorded.stderr);
          assert.ok(recorded.stdout.includes(`alternate=${outputs.objects}`));
          assert.ok(recorded.stdout.includes(`elapsed=${delta}s`), 'elapsed 须等于 date 与 MIRROR_START 的算术差');
        }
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
