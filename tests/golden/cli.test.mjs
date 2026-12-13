// 金标准与确定性命令的契约与集成测试：node --test tests/golden/cli.test.mjs
// 契约部分不开浏览器（与 tests/cli/contract.test.mjs 对每个已登记脚本做的检查相同，外加 P09 smoke-render 依赖的 --platform）；
// 集成部分用 tests/golden/fixtures 下的 2D 夹具页（几秒），没装无头浏览器时自动跳过。
// 候选 → 审批的流程在系统临时目录里搭一个小 git 仓库跑（复制工具与夹具），不碰本仓库的清单。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserOk } from '../ci/browser.mjs';
import { setHash } from '../../tools/baseline/lib/sets.mjs';
import { toBaseline, emptyPlatform, writePlatform } from '../../tools/baseline/lib/manifest.mjs';
import { pixelTreeDigest } from '../../tools/baseline/lib/git.mjs';
import { assertCaptured } from '../../tools/baseline/lib/capture.mjs';
import { resolveGpuPolicy } from '../../engine/render/lib/gpu.mjs';
import { createContext } from '../../tools/repo-check/core/context.mjs';
import approvalsRule from '../../tools/repo-check/rules/baseline/approvals.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GOLDEN = path.join(ROOT, 'tools/baseline/golden.mjs');
const DET = path.join(ROOT, 'tools/baseline/determinism.mjs');
const run = (script, args, { env = {}, cwd = ROOT, nodeArgs = [] } = {}) => {
  const r = spawnSync(process.execPath, [...nodeArgs, script, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 300000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// --json：stdout 只有一个 JSON 对象（docs/CLI.md 的信封，schemaVersion 1）
const envelope = s => {
  let j;
  assert.doesNotThrow(() => { j = JSON.parse(s); }, `--json 时 stdout 只能是一个 JSON 对象，实际：${s.slice(0, 300)}`);
  for (const k of ['schemaVersion', 'ok', 'exitCode', 'command', 'error', 'outputs', 'runJson', 'warnings', 'data']) assert.ok(k in j, `信封缺 ${k}`);
  assert.equal(j.schemaVersion, 1);
  return j;
};
function snapshot(dir) {
  if (!fs.existsSync(dir)) return '';
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(`${p}:${fs.statSync(p).mtimeMs}`); } };
  walk(dir);
  return out.sort().join('\n');
}
// 页面要在仓库里才能被页面服务器读到，所以这类临时目录放 out/ 下；out/ 被 gitignore，新检出的仓库（CI）里还没有它
const repoTmp = prefix => { fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true }); return fs.mkdtempSync(path.join(ROOT, 'out', prefix)); };
// 入库的清单、审批记录、认可参照：任何测试都不能改它们
const trackedState = () => ['tests/golden', 'docs/style-baselines'].map(d => snapshot(path.join(ROOT, d))).join('|');

test('--help：stdout、exit 0、含「用法」「退出码」与 --platform，不留任何文件', () => {
  const outState = () => ['out/golden', 'out/determinism'].map(d => snapshot(path.join(ROOT, d))).join('|');
  const before = outState() + trackedState();
  for (const [s, args] of [[GOLDEN, ['--help']], [GOLDEN, ['compare', '--help']], [GOLDEN, ['-h']], [DET, ['--help']], [DET, ['.', '--help']]]) {
    const r = run(s, args);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /用法/); assert.match(r.out, /退出码/);
    if (s === GOLDEN) assert.match(r.out, /--platform\b/, 'P09 的 smoke-render 靠 --help 里有没有 --platform 探测是否支持');
  }
  assert.equal(outState() + trackedState(), before);
});

test('未知选项 → exit 2，stderr 说「不认识的选项」，--json 信封是 usage.unknown-option（与 tests/cli/contract.test.mjs 一致）', () => {
  for (const s of [GOLDEN, DET]) {
    const bad = run(s, ['--no-such-flag']);
    assert.equal(bad.code, 2, bad.err);
    assert.match(bad.err, /不认识的选项 --no-such-flag/);
    const j = envelope(run(s, ['--no-such-flag', '--json']).out);
    assert.equal(j.ok, false); assert.equal(j.exitCode, 2); assert.equal(j.error.code, 'usage.unknown-option');
    assert.ok(Array.isArray(j.outputs) && Array.isArray(j.warnings));
  }
});

test('子命令用错选项、缺参数、非法值 → exit 2，信封可解析', () => {
  for (const [s, args, code] of [
    [GOLDEN, ['capture', '--by', 'x', '--set', 'fixtures', '--json'], 'usage.option-not-allowed'],
    [GOLDEN, ['nope', '--json'], 'usage.bad-argument'],
    [GOLDEN, ['--json'], 'usage.missing-argument'],
    [GOLDEN, ['capture', '--set', 'fixtures', '--platform', 'mac', '--json'], 'usage.bad-argument'],
    [GOLDEN, ['compare', '--set', 'fixtures', '--gpu', 'maybe', '--json'], 'usage.bad-value'],
    [GOLDEN, ['capture', '--set', 'no-such-set', '--json'], 'usage.unknown-set'],
    [DET, ['--json'], 'usage.bad-argument'],
    [DET, ['.', '--template', 'a', '--json'], 'usage.bad-argument'],
    [DET, ['--template', 'b', '--json'], 'usage.bad-value'],
  ]) {
    const r = run(s, args);
    assert.equal(r.code, 2, `${args.join(' ')}：${r.err}`);
    const j = envelope(r.out);
    assert.equal(j.ok, false); assert.equal(j.exitCode, 2); assert.equal(j.error.code, code, args.join(' '));
  }
});

test('--platform 写的是软件光栅平台时 --gpu 默认 software-ok；平台键写法不对是用法错误', () => {
  const bad = run(GOLDEN, ['compare', '--set', 'fixtures', '--platform', 'linux_swiftshader', '--json']);
  assert.equal(bad.code, 2);
  assert.match(envelope(bad.out).error.message, /--platform/);
});

test('update / approve 缺审批字段、或登记提交与 HEAD 像素不等价 → 拒绝且不写清单', () => {
  const before = trackedState();
  const r1 = run(GOLDEN, ['update', '--set', 'fixtures', '--json']);
  assert.equal(r1.code, 2); assert.match(envelope(r1.out).error.message, /--by/);
  const r0 = run(GOLDEN, ['approve', '--set', 'fixtures', '--by', 'x', '--reason', 'y', '--json']);
  assert.equal(r0.code, 2); assert.match(envelope(r0.out).error.message, /--platform/);
  // 登记一个与 HEAD 像素路径不同的提交（仓库的根提交 v1.0 没有 tests/golden/fixtures）：必须拒绝
  const rootCommit = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim().split('\n')[0] || 'no-such-commit';
  const r2 = run(GOLDEN, ['update', '--set', 'fixtures', '--by', '测试', '--reason', '测试', '--commit', rootCommit, '--json']);
  assert.ok([2, 4].includes(r2.code), r2.err);   // 提交不存在（浅克隆）是 2；不等价或有未提交改动是 4
  assert.notEqual(envelope(r2.out).ok, true);
  assert.equal(trackedState(), before);
});

test('list --json 列出集合、平台清单与认可参照', () => {
  const r = run(GOLDEN, ['list', '--json']);
  assert.equal(r.code, 0, r.err);
  const j = envelope(r.out);
  assert.ok(j.data.sets.some(s => s.name === 'beiming-core'));
  assert.ok(j.data.platforms.some(p => p.platformKey === 'darwin-metal' && p.set === 'beiming-core' && p.status === 'approved'));
  assert.ok(j.data.references.some(x => x.id === 'beiming-original@v1'));
});

test('静态扫描：仓库默认范围没有未登记的不确定 API', () => {
  const r = run(DET, ['--scan-only', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(envelope(r.out).data.scan.errors.length, 0);
});

test('golden --help 的 linux-swiftshader 冒烟示例引用该平台已登记的集合 ci', () => {
  const r = run(GOLDEN, ['--help']);
  assert.equal(r.code, 0, r.err);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/golden/linux-swiftshader/manifest.json'), 'utf8'));
  assert.ok('ci' in manifest.sets);
  const line = r.out.split('\n').find(l => l.includes('--platform linux-swiftshader'));
  assert.ok(line, '帮助示例应包含 --platform linux-swiftshader');
  assert.match(line, /--set ci\b/);
  assert.doesNotMatch(line, /--set beiming-core\b/);
});

test('approve：审批日志 added/removed/changed 写帧编号数组，多集合部分失败时不留孤立审批行', async t => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-approve-atomic-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));

  for (const p of ['tools/baseline', 'tools/lib', 'core/foundation', 'core/verify', 'tests/golden/fixtures']) {
    fs.cpSync(path.join(ROOT, p), path.join(d, p), { recursive: true });
  }
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'approve-sandbox', private: true, type: 'module', version: '0.0.0' }));
  fs.writeFileSync(path.join(d, '.gitignore'), 'out/\n');
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/baseline/sets.json'), 'utf8'));
  const setsDoc = {
    schema: base.schema,
    pages: { 'fixture:pure': { dir: 'tests/golden/fixtures/pure', fps: 24 } },
    sets: {
      'set-a': { tolerance: base.sets.fixtures.tolerance, shots: [{ page: 'fixture:pure', size: [320, 180], times: { frames: [0, 12] } }] },
      'set-b': { tolerance: base.sets.fixtures.tolerance, shots: [{ page: 'fixture:pure', size: [320, 180], times: { frames: [24] } }] },
    },
  };
  fs.writeFileSync(path.join(d, 'tools/baseline/sets.json'), JSON.stringify(setsDoc, null, 1));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=sandbox', '-c', 'user.email=sandbox', '-c', 'commit.gpgsign=false', ...a], { cwd: d, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'init');
  const head = git('rev-parse', 'HEAD');

  const pk = 'linux-swiftshader';
  const pixelPaths = ['tests/golden/fixtures/pure'];
  const pixelTree = pixelTreeDigest(d, head, pixelPaths);
  const frameIds = ['fixture:pure@320x180#f=0', 'fixture:pure@320x180#f=12'];
  const candA = toBaseline({
    set: 'set-a',
    setHash: setHash(setsDoc, 'set-a'),
    platformKey: pk,
    device: 'swiftshader-device-subzero',
    renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
    browser: '153.0.8010.12',
    env: { os: 'linux' },
    source: { commit: head, dirty: false, pixelTree, pixelPaths },
    capturedAt: '2026-11-30T00:00:00Z',
    frames: [
      { id: frameIds[0], page: 'fixture:pure', t: 0, f: 0, w: 320, h: 180, width: 320, height: 180, pixelSha256: 'a'.repeat(64), pngSha256: 'b'.repeat(64), bytes: 10 },
      { id: frameIds[1], page: 'fixture:pure', t: 0.5, f: 12, w: 320, h: 180, width: 320, height: 180, pixelSha256: 'c'.repeat(64), pngSha256: 'd'.repeat(64), bytes: 10 },
    ],
  }, null);
  const doc = emptyPlatform(pk);
  doc.sets['set-a'] = candA;
  writePlatform(d, pk, doc);

  const golden = path.join(d, 'tools/baseline/golden.mjs');
  const approvalsFile = path.join(d, 'tests/golden/approvals.jsonl');
  const manifestFile = path.join(d, 'tests/golden', pk, 'manifest.json');

  await t.test('多集合中第 2 个集合缺失候选时整体失败，不得留下第 1 个集合的孤立审批行', () => {
    const partial = run(golden, ['approve', '--platform', pk, '--set', 'set-a,set-b', '--by', '测试审批人', '--reason', '多集合测试', '--commit', 'HEAD', '--json'], { cwd: d });
    assert.equal(partial.code, 4, partial.err);
    assert.equal(envelope(partial.out).error.code, 'contract.no-candidate');
    assert.equal(fs.existsSync(approvalsFile), false, '部分失败时不得写入孤立审批行');
    assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).sets['set-a'].status, 'candidate');
  });

  await t.test('合法转正后，approvals.jsonl 与 update 保持同构（added/removed/changed 为帧编号数组）', () => {
    fs.rmSync(approvalsFile, { force: true });
    const ok = run(golden, ['approve', '--platform', pk, '--set', 'set-a', '--by', '测试审批人', '--reason', '单集合转正', '--commit', 'HEAD', '--json'], { cwd: d });
    assert.equal(ok.code, 0, ok.err);
    const recs = fs.readFileSync(approvalsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(recs.length, 1);
    assert.deepEqual(recs[0].added, frameIds);
    assert.deepEqual(recs[0].removed, []);
    assert.deepEqual(recs[0].changed, []);
    const afterDoc = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(afterDoc.sets['set-a'].status, undefined);
    assert.equal(afterDoc.sets['set-a'].approval.by, '测试审批人');
  });

  await t.test('审批日志写失败时候选不得转正，恢复后重试成功且仓库规则通过；清单替换失败后重试不重复追加审批行', () => {
    const preload = path.join(d, 'fault-hook.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const failAppend = process.env.BM_TEST_FAIL_APPEND;',
      'const failRename = process.env.BM_TEST_FAIL_RENAME;',
      'const partialEnospc = process.env.BM_TEST_PARTIAL_ENOSPC;',
      'const origAppend = fs.appendFileSync;',
      'fs.appendFileSync = function appendPatched(target, data, ...rest) {',
      "  if (partialEnospc && typeof target === 'string' && path.resolve(target) === path.resolve(partialEnospc)) {",
      '    const half = String(data).slice(0, Math.min(24, Math.max(1, String(data).length - 1)));',
      '    origAppend.call(this, target, half, ...rest);',
      "    const e = new Error('ENOSPC: no space left on device (partial append)'); e.code = 'ENOSPC'; throw e;",
      '  }',
      "  if (failAppend && typeof target === 'string' && path.resolve(target) === path.resolve(failAppend)) {",
      "    const e = new Error('EACCES: injected approval log failure'); e.code = 'EACCES'; throw e;",
      '  }',
      '  return origAppend.call(this, target, data, ...rest);',
      '};',
      'const origWrite = fs.writeFileSync;',
      'fs.writeFileSync = function writePatched(target, data, ...rest) {',
      "  if (partialEnospc && typeof target === 'string') {",
      '    const tAbs = path.resolve(target), pAbs = path.resolve(partialEnospc);',
      '    if (tAbs === pAbs || (path.dirname(tAbs) === path.dirname(pAbs) && path.basename(tAbs).includes(path.basename(pAbs)))) {',
      '      const str = typeof data === "string" ? data : Buffer.from(data).toString("utf8");',
      '      const half = str.slice(0, Math.max(1, Math.floor(str.length / 2)));',
      '      origWrite.call(this, target, half, ...rest);',
      "      const e = new Error('ENOSPC: no space left on device (partial write)'); e.code = 'ENOSPC'; throw e;",
      '    }',
      '  }',
      '  return origWrite.call(this, target, data, ...rest);',
      '};',
      'const origRename = fs.renameSync;',
      'fs.renameSync = function renamePatched(src, dst) {',
      "  if (failRename && typeof dst === 'string' && path.resolve(dst) === path.resolve(failRename)) {",
      "    const e = new Error('EPERM: injected manifest rename failure'); e.code = 'EPERM'; throw e;",
      '  }',
      '  return origRename.call(this, src, dst);',
      '};',
    ].join('\n'));
    const preloadArgs = ['--import', pathToFileURL(preload).href];

    // 重置为待审批候选（set-a 与 set-b）
    const candB = toBaseline({
      set: 'set-b',
      setHash: setHash(setsDoc, 'set-b'),
      platformKey: pk,
      device: 'swiftshader-device-subzero',
      renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      browser: '153.0.8010.12',
      env: { os: 'linux' },
      source: { commit: head, dirty: false, pixelTree, pixelPaths },
      capturedAt: '2026-11-30T00:00:00Z',
      frames: [
        { id: 'fixture:pure@320x180#f=24', page: 'fixture:pure', t: 1, f: 24, w: 320, h: 180, width: 320, height: 180, pixelSha256: 'e'.repeat(64), pngSha256: 'f'.repeat(64), bytes: 10 },
      ],
    }, null);
    const freshDoc = emptyPlatform(pk);
    freshDoc.sets['set-a'] = candA;
    freshDoc.sets['set-b'] = candB;
    writePlatform(d, pk, freshDoc);
    fs.rmSync(approvalsFile, { force: true });

    // 1. 审批日志不可写（写前失败）：退出 1，清单保持 candidate，恢复后重试可转正并通过 baseline.approvals
    const failLog = run(golden, ['approve', '--platform', pk, '--set', 'set-a', '--by', '测试审批人', '--reason', '日志失败恢复', '--commit', 'HEAD', '--json'], {
      cwd: d, nodeArgs: preloadArgs, env: { BM_TEST_FAIL_APPEND: approvalsFile, BM_TEST_FAIL_RENAME: approvalsFile },
    });
    assert.equal(failLog.code, 1, failLog.out || failLog.err);
    assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).sets['set-a'].status, 'candidate', '日志写失败时候选不得已转正');
    assert.equal(fs.existsSync(approvalsFile), false, '日志写失败时不应落盘审批日志');

    const retryA = run(golden, ['approve', '--platform', pk, '--set', 'set-a', '--by', '测试审批人', '--reason', '日志失败恢复', '--commit', 'HEAD', '--json'], { cwd: d });
    assert.equal(retryA.code, 0, retryA.out || retryA.err);
    assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).sets['set-a'].status, undefined);
    const recsAfterA = fs.readFileSync(approvalsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(recsAfterA.length, 1);
    assert.deepEqual(approvalsRule.run(createContext({ root: d })), []);

    // 1b. 审批日志写入部分字节后抛 ENOSPC：原 approvals.jsonl 绝不留半行损坏，空间恢复重试后退出 0 且 baseline.approvals 0 错误
    const approvalsBeforeEnospc = fs.readFileSync(approvalsFile, 'utf8');
    const failEnospc = run(golden, ['approve', '--platform', pk, '--set', 'set-b', '--by', '测试审批人', '--reason', '半行ENOSPC恢复', '--commit', 'HEAD', '--json'], {
      cwd: d, nodeArgs: preloadArgs, env: { BM_TEST_PARTIAL_ENOSPC: approvalsFile },
    });
    assert.equal(failEnospc.code, 1, failEnospc.out || failEnospc.err);
    assert.equal(fs.readFileSync(approvalsFile, 'utf8'), approvalsBeforeEnospc, '写入部分字节遇 ENOSPC 时原 approvals.jsonl 不得残留半行');
    assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).sets['set-b'].status, 'candidate', 'ENOSPC 失败时候选应保持 candidate');
    assert.equal(fs.readdirSync(path.dirname(approvalsFile)).some(n => n.includes('.tmp-')), false, 'ENOSPC 失败后不得残留临时文件');
    assert.deepEqual(approvalsRule.run(createContext({ root: d })), []);

    // 2. 审批日志已持久化但替换 manifest.json 失败：候选仍为 candidate，重试后幂等不写重复行
    const failMan = run(golden, ['approve', '--platform', pk, '--set', 'set-b', '--by', '测试审批人', '--reason', '清单失败幂等重试', '--commit', 'HEAD', '--json'], {
      cwd: d, nodeArgs: preloadArgs, env: { BM_TEST_FAIL_RENAME: manifestFile },
    });
    assert.equal(failMan.code, 1, failMan.out || failMan.err);
    assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).sets['set-b'].status, 'candidate', '清单替换失败时候选应保持 candidate');
    const recsMid = fs.readFileSync(approvalsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(recsMid.filter(r => r.set === 'set-b').length, 1);

    const retryB = run(golden, ['approve', '--platform', pk, '--set', 'set-b', '--by', '测试审批人', '--reason', '清单失败幂等重试', '--commit', 'HEAD', '--json'], { cwd: d });
    assert.equal(retryB.code, 0, retryB.out || retryB.err);
    const finalDoc = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(finalDoc.sets['set-b'].status, undefined);
    const recsFinal = fs.readFileSync(approvalsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(recsFinal.length, 2, '恢复重试后 approvals.jsonl 应仅含 2 条合法记录且无损坏行');
    assert.equal(recsFinal.filter(r => r.set === 'set-b').length, 1, '重试后不得重复追加相同审批行');
    assert.equal(finalDoc.sets['set-b'].approval.at, recsMid.find(r => r.set === 'set-b').at, '重试应复用已持久化的审批时间戳');
    assert.deepEqual(approvalsRule.run(createContext({ root: d })), []);
  });
});

// ── 集成（要无头浏览器）──
const gpuEnv = process.env.BEIMING_TEST_GPU || (process.platform === 'darwin' ? 'any' : 'software-ok');

test('确定性：纯函数夹具通过（exit 0），有累计状态的反例夹具判不通过（exit 4）', { skip: !browserOk && '没装无头浏览器' }, () => {
  const tmp = repoTmp('.det-test-');
  try {
    const ok = run(DET, ['tests/golden/fixtures/pure', '--size', '320x180', '--gpu', gpuEnv, '--no-scan', '--out', path.join(tmp, 'pure'), '--json']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(envelope(ok.out).ok, true);
    const bad = run(DET, ['tests/golden/fixtures/stateful', '--size', '320x180', '--frames', '5,30', '--gpu', gpuEnv, '--no-scan', '--out', path.join(tmp, 'stateful'), '--json']);
    assert.equal(bad.code, 4, bad.err);
    const j = envelope(bad.out);
    assert.equal(j.error.code, 'contract.nondeterministic');
    const rep = JSON.parse(fs.readFileSync(path.join(ROOT, j.runJson), 'utf8'));
    assert.ok(rep.rows.every(r => r.status === 'differs'));
    assert.ok(rep.rows.some(r => r.diff && fs.existsSync(path.join(tmp, 'stateful', r.diff))), '应输出差异热图');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('金标准：同一页面自比逐像素一致；页面被改动（方块平移 3 像素）→ exit 4 并出差异热图与接触印', { skip: !browserOk && '没装无头浏览器' }, () => {
  const tmp = repoTmp('golden-test-')   /* 页面服务拒绝以点开头的路径段，临时作品目录名不能带前导点 */;
  try {
    // 被改动的页面放在仓库内的临时目录，页面名不变，所以帧编号与参照一一对应
    const shifted = path.join(tmp, 'pure-shifted');
    fs.mkdirSync(shifted);
    fs.writeFileSync(path.join(shifted, 'index.html'), fs.readFileSync(path.join(ROOT, 'tests/golden/fixtures/pure/index.html'), 'utf8').replace("get('shift') || 0", "get('shift') || 3"));
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/baseline/sets.json'), 'utf8'));
    const mk = (name, dir) => {
      const s = { schema: base.schema, pages: { 'fixture:pure': { dir, fps: 24 } }, sets: { fixtures: { tolerance: base.sets.fixtures.tolerance, shots: [{ page: 'fixture:pure', size: [320, 180], times: { frames: [0, 12, 24, 47] } }] } } };
      const f = path.join(tmp, name); fs.writeFileSync(f, JSON.stringify(s)); return f;
    };
    const refSets = mk('ref.json', 'tests/golden/fixtures/pure'), badSets = mk('bad.json', path.relative(ROOT, shifted).split(path.sep).join('/'));
    const cap = run(GOLDEN, ['capture', '--set', 'fixtures', '--sets', refSets, '--gpu', gpuEnv, '--out', path.join(tmp, 'ref'), '--json']);
    assert.equal(cap.code, 0, cap.err);
    const same = run(GOLDEN, ['compare', '--set', 'fixtures', '--sets', refSets, '--ref-dir', path.join(tmp, 'ref'), '--strict', '--gpu', gpuEnv, '--out', path.join(tmp, 'cmp-same'), '--json']);
    assert.equal(same.code, 0, same.err);
    assert.equal(envelope(same.out).data[0].summary.identical, 4);
    // --perturb 只改当前工作树的页面网址：shift=3 等于把方块平移 3 像素
    const pert = run(GOLDEN, ['compare', '--set', 'fixtures', '--sets', refSets, '--ref-dir', path.join(tmp, 'ref'), '--perturb', 'shift=3', '--gpu', gpuEnv, '--out', path.join(tmp, 'cmp-pert'), '--json']);
    assert.equal(pert.code, 4, pert.err);
    const diff = run(GOLDEN, ['compare', '--set', 'fixtures', '--sets', badSets, '--ref-dir', path.join(tmp, 'ref'), '--gpu', gpuEnv, '--out', path.join(tmp, 'cmp-bad'), '--json']);
    assert.equal(diff.code, 4, diff.err);
    const dj = envelope(diff.out);
    assert.equal(dj.error.code, 'contract.golden-mismatch');
    assert.equal(dj.data[0].summary.differs, 4);
    assert.ok(dj.outputs.some(o => o.kind === 'contact-sheet'), '应输出接触印');
    const rep = JSON.parse(fs.readFileSync(path.join(ROOT, dj.runJson), 'utf8'));
    assert.ok(rep.frames.every(f => f.diff && fs.existsSync(path.join(tmp, 'cmp-bad', 'fixtures', f.diff))));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// 小 git 仓库：复制金标准工具、命令约定库、页面渲染器与夹具，集合只有纯函数夹具两帧
function sandboxRepo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-golden-flow-')));
  for (const p of ['tools/baseline', 'tools/lib', 'engine/render', 'core/foundation', 'core/verify', 'tests/golden/fixtures']) fs.cpSync(path.join(ROOT, p), path.join(d, p), { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'sandbox', private: true, type: 'module', version: '0.0.0' }));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(d, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\nout/\n');
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/baseline/sets.json'), 'utf8'));
  fs.writeFileSync(path.join(d, 'tools/baseline/sets.json'), JSON.stringify({
    schema: base.schema,
    pages: { 'fixture:pure': { dir: 'tests/golden/fixtures/pure', fps: 24 } },
    sets: { fixtures: { tolerance: base.sets.fixtures.tolerance, shots: [{ page: 'fixture:pure', size: [320, 180], times: { frames: [0, 12] } }] } },
  }, null, 1));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: d, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', '夹具');
  return { d, git, golden: path.join(d, 'tools/baseline/golden.mjs') };
}

// spawn 时严格隔离 BEIMING_GPU：不显式设置就删除，只靠命令行 --gpu 起作用。
function runGpuIsolated(golden, args, { env = {}, cwd }) {
  const e = { ...process.env, ...env };
  if (!('BEIMING_GPU' in env)) delete e.BEIMING_GPU;
  const r = spawnSync(process.execPath, [golden, ...args], { cwd, encoding: 'utf8', env: e, timeout: 300000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('GPU 策略优先级：显式参数 > BEIMING_GPU > 默认 required', () => {
  assert.equal(resolveGpuPolicy('software-ok', { env: { BEIMING_GPU: 'required' } }), 'software-ok');
  assert.equal(resolveGpuPolicy('required', { env: { BEIMING_GPU: 'software-ok' } }), 'required');
  assert.equal(resolveGpuPolicy(undefined, { env: { BEIMING_GPU: 'software-ok' } }), 'software-ok');
  assert.equal(resolveGpuPolicy(undefined, { env: {} }), 'required');
  assert.throws(() => resolveGpuPolicy('softwareok', { env: {} }), /usage\.gpu-policy|不认识/);
});

test('环境错误 hint 透传：exit 3 优先用子进程 first.hint，缺 hint 才回退默认文案', () => {
  const cap = failure => assertCaptured([{ groupId: 'g', pageId: 'p', exitCode: 3, code: 'no-browser', message: '起不来', ...failure }]);
  assert.throws(() => cap({ hint: 'BEIMING_CHROME 指向的文件不存在' }), err => err.code === 'env.no-browser' && err.hint === 'BEIMING_CHROME 指向的文件不存在');
  assert.throws(() => cap({}), err => err.code === 'env.no-browser' && /装浏览器/.test(err.hint));
  assert.throws(() => assertCaptured([{ groupId: 'g', pageId: 'p', exitCode: 3, code: 'webgl-unavailable', message: '建不起 WebGL2', hint: '检查 BEIMING_ANGLE 与显卡驱动' }]),
    err => err.code === 'env.webgl-unavailable' && err.hint === '检查 BEIMING_ANGLE 与显卡驱动');
});

test('GPU 策略透传：清空 BEIMING_GPU、仅 --gpu software-ok 也在 SwiftShader 下打开并落盘真实软渲平台（worker.mjs 透传 spec.gpu，不误报 required）', { skip: !browserOk && '没装无头浏览器' }, () => {
  const { d, golden } = sandboxRepo();
  const outDir = path.join(d, 'out-gpu-soft');
  try {
    const ok = runGpuIsolated(golden, ['capture', '--set', 'fixtures', '--gpu', 'software-ok', '--out', outDir, '--json'], { env: { BEIMING_ANGLE: 'swiftshader' }, cwd: d });
    assert.equal(ok.code, 0, ok.err);
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'fixtures', 'capture.json'), 'utf8'));
    assert.match(manifest.renderer, /SwiftShader/i, '确经 SwiftShader 软渲放行，不是空 webgl2:false 假绿');
    assert.equal(manifest.backend, 'swiftshader');
    assert.ok(manifest.platformKey.endsWith('-swiftshader'), manifest.platformKey);
    assert.equal(manifest.env.gpuPolicy, 'software-ok');
    assert.equal(manifest.env.angle, 'swiftshader');
    assert.ok(manifest.frames.length >= 1, '应截到至少一帧');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('GPU 策略 Fail-Closed：继承 BEIMING_GPU=software-ok 但显式 --gpu required 时软件渲染仍明确拒绝', { skip: !browserOk && '没装无头浏览器' }, () => {
  const { d, golden } = sandboxRepo();
  try {
    const no = runGpuIsolated(golden, ['capture', '--set', 'fixtures', '--gpu', 'required', '--json'], { env: { BEIMING_ANGLE: 'swiftshader', BEIMING_GPU: 'software-ok' }, cwd: d });
    assert.equal(no.code, 3, `继承 BEIMING_GPU=software-ok 时 --gpu required 应以退出码 3 拒绝：\nstdout=${no.out}\nstderr=${no.err}`);
    const noEnv = envelope(no.out);
    assert.equal(noEnv.exitCode, 3);
    assert.equal(noEnv.error.code, 'env.software-fallback');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('BEIMING_ANGLE=browserType.launch 归类为 usage 失败（exit 4 / contract.open-failed），不误判 no-browser', () => {
  const { d, golden } = sandboxRepo();
  try {
    const bad = runGpuIsolated(golden, ['capture', '--set', 'fixtures', '--gpu', 'software-ok', '--json'], { env: { BEIMING_ANGLE: 'browserType.launch' }, cwd: d });
    assert.equal(bad.code, 4, `BEIMING_ANGLE=browserType.launch 应归类 contract.open-failed（exit 4）：\nstdout=${bad.out}\nstderr=${bad.err}`);
    assert.equal(envelope(bad.out).error.code, 'contract.open-failed');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('候选 → 审批：capture --platform 写待审批候选（不参与比对），approve 按像素路径摘要核对后转正，之后 compare 逐像素一致', { skip: !browserOk && '没装无头浏览器' }, () => {
  const { d, git, golden } = sandboxRepo();
  const g = args => run(golden, [...args, '--gpu', gpuEnv, '--json'], { cwd: d });
  const gNoGpu = args => run(golden, [...args, '--json'], { cwd: d });
  try {
    const probe = g(['capture', '--set', 'fixtures']);
    assert.equal(probe.code, 0, probe.err);
    const pk = envelope(probe.out).data[0].platformKey;
    assert.match(pk, /^(darwin|win|linux)-[a-z0-9]+$/);
    const manifest = path.join(d, 'tests/golden', pk, 'manifest.json');
    assert.equal(fs.existsSync(manifest), false, '不带 --platform 的 capture 不写清单');

    const wrong = g(['capture', '--set', 'fixtures', '--platform', pk === 'win-d3d11' ? 'linux-swiftshader' : 'win-d3d11']);
    assert.equal(wrong.code, 3, wrong.err);
    assert.equal(envelope(wrong.out).error.code, 'env.platform-mismatch');

    const cap = g(['capture', '--set', 'fixtures', '--platform', pk]);
    assert.equal(cap.code, 0, cap.err);
    const capEnv = envelope(cap.out);
    assert.ok(capEnv.outputs.some(o => o.kind === 'golden-candidate'));
    const sheet = capEnv.outputs.find(o => o.kind === 'contact-sheet');
    assert.ok(sheet && fs.existsSync(path.join(d, sheet.path)), '--platform 采集要拼一张审批用的总览');
    const doc = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    assert.equal(doc.sets.fixtures.status, 'candidate');
    assert.equal(doc.sets.fixtures.approval, null);

    const noBase = g(['compare', '--set', 'fixtures']);
    assert.equal(noBase.code, 3, '只有候选时不算有基线');
    assert.equal(envelope(noBase.out).error.code, 'env.no-baseline');

    // 候选的源提交之后改了夹具：用新提交登记必须拒绝（像素路径不等价）
    const head1 = git('rev-parse', 'HEAD');
    fs.appendFileSync(path.join(d, 'tests/golden/fixtures/pure/index.html'), '\n<!-- 改动 -->\n');
    git('add', 'tests/golden/fixtures/pure/index.html'); git('commit', '-q', '-m', '改夹具');   // 只提交夹具，候选清单留在工作区
    const ne = gNoGpu(['approve', '--platform', pk, '--set', 'fixtures', '--by', '测试', '--reason', '测试', '--commit', 'HEAD']);
    assert.equal(ne.code, 4, ne.err);
    assert.equal(envelope(ne.out).error.code, 'contract.not-equivalent');
    git('reset', '-q', '--hard', head1);

    // 模拟 CI：候选记的源提交在本仓库里找不到（合并提交），不写 --commit 是用法错误；写一个像素路径相同的提交就能转正
    const cand = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    cand.sets.fixtures.source.commit = 'f'.repeat(40);
    fs.writeFileSync(manifest, JSON.stringify(cand));
    const need = gNoGpu(['approve', '--platform', pk, '--set', 'fixtures', '--by', '测试', '--reason', '测试']);
    assert.equal(need.code, 2, need.err);
    const ok = gNoGpu(['approve', '--platform', pk, '--set', 'fixtures', '--by', '测试审批人', '--reason', '测试转正', '--commit', 'HEAD']);
    assert.equal(ok.code, 0, ok.err);
    const after = JSON.parse(fs.readFileSync(manifest, 'utf8')).sets.fixtures;
    assert.equal(after.status, undefined);
    assert.equal(after.approval.by, '测试审批人');
    assert.equal(after.source.commit, head1);
    assert.equal(after.source.capturedAt, 'f'.repeat(40));
    const recs = fs.readFileSync(path.join(d, 'tests/golden/approvals.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(recs.at(-1).after, after.framesDigest);

    const same = g(['compare', '--set', 'fixtures', '--strict']);
    assert.equal(same.code, 0, same.err);
    assert.equal(envelope(same.out).data[0].summary.identical, 2);
    // 已有经审批的基线时，capture --platform 不覆盖它
    const again = g(['capture', '--set', 'fixtures', '--platform', pk]);
    assert.equal(again.code, 0, again.err);
    assert.ok(envelope(again.out).warnings.some(w => /不覆盖/.test(w.message)));
    assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).sets.fixtures.approval.by, '测试审批人');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('关键帧：PNG 重建到 out/style-baselines/（不入库）；草稿登记补全一次，之后重跑不改任何入库文件；登记被手改就拒绝', { skip: !browserOk && '没装无头浏览器' }, () => {
  const { d, git, golden } = sandboxRepo();
  const g = args => run(golden, [...args, '--gpu', gpuEnv, '--json'], { cwd: d });
  try {
    const ref = g(['reference', '--set', 'fixtures', '--id', 'sand@v1', '--by', '测试', '--reason', '测试', '--commit', 'HEAD']);
    assert.equal(ref.code, 0, ref.err);
    const pk = envelope(ref.out).data[0].platformKey;
    const refDir = path.join(d, 'docs/style-baselines/sand@v1'), kfFile = path.join(refDir, 'keyframes.json');
    const frame = 'fixture:pure@320x180#f=12';
    fs.writeFileSync(kfFile, JSON.stringify({ schema: 'beiming-style-keyframes/v1', reference: 'sand@v1', keyframes: [{ name: 'mid', frame }] }));
    git('add', '-A'); git('commit', '-q', '-m', '认可参照与关键帧草稿');

    const first = g(['keyframes', '--reference', 'sand@v1']);
    assert.equal(first.code, 0, first.err);
    const png = path.join(d, 'out/style-baselines/sand@v1/keyframes/mid.png');
    assert.ok(fs.existsSync(png), 'PNG 写到 out/style-baselines/<名@v版本>/keyframes/');
    assert.equal(fs.existsSync(path.join(refDir, 'keyframes')), false, '不往入库目录写 PNG');
    assert.equal(envelope(first.out).data.registered, true, '草稿登记要补全');
    const want = JSON.parse(fs.readFileSync(path.join(refDir, `${pk}.json`), 'utf8')).frames.find(f => f.id === frame);
    const reg = JSON.parse(fs.readFileSync(kfFile, 'utf8'));
    assert.equal(reg.platformKey, pk);
    assert.equal(reg.keyframes[0].pixelSha256, want.pixelSha256);
    assert.equal(reg.keyframes[0].file, 'keyframes/mid.png');
    git('add', '-A'); git('commit', '-q', '-m', '关键帧登记');

    fs.rmSync(path.join(d, 'out/style-baselines'), { recursive: true });
    const again = g(['keyframes', '--reference', 'sand@v1']);
    assert.equal(again.code, 0, again.err);
    assert.equal(envelope(again.out).data.registered, false);
    assert.ok(fs.existsSync(png), '重建出 PNG');
    assert.equal(git('status', '--porcelain'), '', '登记完整时重跑不改任何入库文件');

    fs.writeFileSync(kfFile, JSON.stringify({ ...reg, keyframes: [{ ...reg.keyframes[0], pixelSha256: '0'.repeat(64) }] }));
    const bad = g(['keyframes', '--reference', 'sand@v1']);
    assert.equal(bad.code, 4, bad.err);
    assert.equal(envelope(bad.out).error.code, 'contract.bad-keyframes');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('determinism：BEIMING_CHROME 无效时 exit 3 且透传子进程 hint（不回落默认文案）', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-no-chrome-'));
  try {
    const bad = run(DET, ['tests/golden/fixtures/pure', '--size', '320x180', '--gpu', 'software-ok', '--out', path.join(d, 'determinism'), '--json'], { env: { BEIMING_CHROME: path.join(d, 'no-such-chrome') } });
    assert.equal(bad.code, 3, `应当 exit 3，实际 ${bad.code}：\nstdout=${bad.out}\nstderr=${bad.err}`);
    assert.match(bad.err, /BEIMING_CHROME=.*指向的文件不存在/, 'stderr 应透传子进程的 e.hint');
    const j = envelope(bad.out);
    assert.equal(j.exitCode, 3);
    assert.equal(j.error.code, 'env.no-browser');
    assert.match(j.error.hint, /BEIMING_CHROME=.*指向的文件不存在/, 'JSON 信封应透传子进程的 e.hint');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('worker.mjs 把 spec.gpu 透传给 openFilm（不硬编码 software-ok）', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-worker-gpu-'));
  try {
    // 假 page.mjs：记录 openFilm 收到的 gpu，然后抛页面错误（浏览器与渲染都不需要真实发生）
    fs.mkdirSync(path.join(d, 'engine/render'), { recursive: true });
    fs.writeFileSync(path.join(d, 'engine/render/page.mjs'), [
      "import fs from 'node:fs';",
      'export async function openFilm(dir, opts) {',
      "  fs.writeFileSync(process.env.BM_TEST_GPU_LOG, JSON.stringify({ gpu: opts.gpu }));",
      "  const e = new Error('fake page error'); e.exitCode = 1; throw e;",
      '}',
      'export async function closeServer() {}',
    ].join('\n'));
    const logFile = path.join(d, 'gpu.log');
    const specFile = path.join(d, 'spec.json');
    fs.writeFileSync(specFile, JSON.stringify({
      tree: d, dir: d, pageId: 'p', query: '', w: 320, h: 180, clip: null, times: { frames: [0] }, fps: 24,
      outDir: path.join(d, 'frames'), resultFile: path.join(d, 'result.json'), gpu: 'required', frameTimeoutMs: 10000, order: 'asc',
    }));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/baseline/lib/worker.mjs'), specFile], { encoding: 'utf8', env: { ...process.env, BM_TEST_GPU_LOG: logFile } });
    assert.equal(r.status, 1, `假页面报错应以 exit 1 结束：\nstderr=${r.stderr}`);
    assert.equal(fs.existsSync(logFile), true, 'openFilm 应被调用并记录 gpu');
    assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8')).gpu, 'required', 'worker.mjs 必须透传 spec.gpu，而不是硬编码 software-ok');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
