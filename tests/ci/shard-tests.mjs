#!/usr/bin/env node
// 域内文件级分片的执行器：Windows 使用 splitWindows，render 使用 splitBeiming、splitEngine、splitAudioPy（分片表见 tests/ci/shards.mjs）。
// --extra-only <域,…> 在同一片里额外全量跑别的 node 域（如 render tests-beiming-a 捎带 qa:node），结果并入同一份报告，不另起矩阵路。
// 参数（--timeout / --require / --skip-grep / --parallel / --py-workers / --report）、串行名单、每个阶段一份完整的整组时限、TAP / unittest 解析
// 与报告信封都沿用 run-tests 的导出，不另起一套语义。
//   node tests/ci/shard-tests.mjs --domain beiming --part a --extra-only qa --timeout 900 --require browser,ffmpeg,python --report out/ci/render-tests-beiming-a.json
//   node tests/ci/shard-tests.mjs --domain engine --part a --timeout 900 --require browser,ffmpeg,python --report out/ci/render-tests-engine-a.json
//   node tests/ci/shard-tests.mjs --domain audio --kind python --part a --parallel --report out/ci/windows-unit-tests-audio-py-a.json
// 退出码同 run-tests：0 通过；1 有失败；2 用法错误；3 环境缺失；4 这一片没有测试文件；124 超时；130 / 143 被中断（已清理子进程）
import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT, ROOT, NODE_TEST_V8_FLAGS, CliError, parseArgs, envelope, writeReport, run, parseTap, discover, probeCapability, resolvePython,
  pythonEnv, pyWorkersFor, isSerialTest, escapeRegExp, declaredDeps, missingDependency, onSignals, table, isMain,
} from '../../tools/run-tests.mjs';
import { audioWeight, splitWindows, splitBeiming, splitAudioPy, splitEngine, splitCi } from './shards.mjs';

const SPEC = {
  windows: { type: 'bool' }, domain: { type: 'string' }, kind: { type: 'string' }, part: { type: 'string' }, require: { type: 'list' },
  'extra-only': { type: 'list' }, 'with-node': { type: 'bool' },
  'skip-grep': { type: 'multi' }, parallel: { type: 'bool' }, 'py-workers': { type: 'int' },
  timeout: { type: 'int' }, report: { type: 'string' }, root: { type: 'string' }, help: { type: 'bool', short: 'h' },
};
const HELP = `用法：node tests/ci/shard-tests.mjs [--windows] --domain <beiming|engine|audio|ci|offscreen> [--kind <node|python>] --part <a|b|c> [--extra-only <域,…>] [--with-node] [--parallel] [--py-workers <N>] [--timeout <秒>] [--require <能力,…>] [--skip-grep <测试名片段>]… [--report <文件>] [--root <仓库根目录>]
Windows 按 splitWindows 分片，其余只跑域内二分（beiming:node 按 BEIMING_SPLIT，engine:node 按 splitEngine，audio:python 按 splitAudioPy）里的一片：串行名单里的文件留到最后单独跑，其余文件并发跑。
--extra-only 额外全量跑列出的 node 域（不分片），结果并入同一份报告；只支持 node 类型，且不能与 --domain 相同。
--with-node 仅支持 --domain audio --kind python：在同一片里捎带全量 audio:node 套件，结果并入同一份报告。`;

const BLAS_ENV_KEYS = ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS'];
const PY_DRIVER = String.raw`
import hashlib, importlib, importlib.util, json, os, sys, traceback, unittest
files = json.loads(os.environ['BEIMING_TEST_FILES'])
root = os.path.abspath(os.environ['BEIMING_TEST_ROOT'])
skips = json.loads(os.environ.get('BEIMING_TEST_SKIP') or '[]')
loader, suite, broken, used = unittest.TestLoader(), unittest.TestSuite(), [], set()
if root not in sys.path and '' not in sys.path: sys.path.insert(0, root)
def prune(s):
    out = unittest.TestSuite()
    for t in s:
        if isinstance(t, unittest.TestSuite):
            sub = prune(t)
            if sub.countTestCases(): out.addTest(sub)
        elif not any(k in t.id() for k in skips): out.addTest(t)
    return out
def missing_module(exc):
    while exc is not None:
        if isinstance(exc, ModuleNotFoundError) and exc.name: return exc.name
        exc = exc.__cause__ or exc.__context__
    return None
def module_name(f):
    d, stem = os.path.dirname(os.path.abspath(f)), os.path.splitext(os.path.basename(f))[0]
    if not os.path.isfile(os.path.join(d, '__init__.py')): return stem, d
    parts = os.path.relpath(os.path.abspath(f), root)[:-3].replace(os.sep, '/').split('/')
    if not parts[0].startswith('..') and all(p.isidentifier() for p in parts): return '.'.join(parts), root
    dotted = [stem]
    while os.path.isfile(os.path.join(d, '__init__.py')) and os.path.dirname(d) != d:
        dotted.insert(0, os.path.basename(d)); d = os.path.dirname(d)
    return '.'.join(dotted), d
for f in files:
    name, base = module_name(f)
    if base not in sys.path and not (base == root and '' in sys.path): sys.path.insert(0, base)
    stem = name.rsplit('.', 1)[-1]
    try:
        if name in used or (name in sys.modules and '.' not in name):
            name = 'bmtest_' + hashlib.sha1(f.encode('utf-8')).hexdigest()[:10] + '_' + stem
            spec = importlib.util.spec_from_file_location(name, f)
            mod = importlib.util.module_from_spec(spec); sys.modules[name] = mod; spec.loader.exec_module(mod)
        else: mod = importlib.import_module(name)
        used.add(name)
        loaded = loader.loadTestsFromModule(mod)
        suite.addTests(prune(loaded) if skips else loaded)
    except Exception as e:
        tb = traceback.format_exc()
        broken.append({'name': f, 'location': f, 'message': tb.strip().splitlines()[-1], 'missingModule': missing_module(e)})
        sys.stderr.write('无法加载 %s：\n%s\n' % (f, tb))
r = unittest.TextTestRunner(stream=sys.stderr, verbosity=2).run(suite)
def entry(pair):
    t, tb = pair
    lines = [x for x in tb.strip().splitlines() if x.strip()]
    last = lines[-1] if lines else ''
    miss = last.split("'")[1] if last.startswith('ModuleNotFoundError:') and "'" in last else None
    return {'name': t.id(), 'location': None, 'message': last, 'missingModule': miss}
failed = [entry(p) for p in r.failures] + [entry(p) for p in r.errors] + [
    {'name': t.id(), 'location': None, 'message': 'unexpected success', 'missingModule': None} for t in r.unexpectedSuccesses
]
sys.stdout.write('\n@@BEIMING-UNITTEST@@' + json.dumps({'tests': r.testsRun, 'failed': len(failed), 'skipped': len(r.skipped), 'broken': len(broken), 'failures': failed + broken}, ensure_ascii=False) + '\n')
sys.stdout.flush()
ok = r.wasSuccessful() and not broken
sys.exit(0 if ok and r.testsRun else (5 if ok else 1))
`;

// 同一组的并发部分与串行阶段的结果合成一份（同 run-tests 的 mergeResults）：计数、失败相加；任一超时算超时；
// 已过滤的空批（noTests: true 且 exit 5）不记为失败，但整片 0 测试时仍保留退出码 5 与 noTests 标记供主流程拒收
export function mergeResults(list) {
  const counts = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 };
  for (const r of list) for (const k in counts) counts[k] += r.counts[k] || 0;
  const timedOut = list.some(r => r.timedOut);
  const leaked = list.some(r => r.leaked);
  const drainFailed = list.some(r => r.drainFailed);
  const remainingPids = [...new Set(list.flatMap(r => r.remainingPids ?? []))];
  const spawnError = list.find(r => r.spawnError)?.spawnError;
  const noTests = !timedOut && !spawnError && list.length > 0 && counts.tests === 0 && list.every(r => r.noTests);
  const bad = list.find(r => r.code !== 0 && !r.noTests);
  return {
    code: timedOut || spawnError ? null : bad ? (bad.code ?? 1) : noTests ? 5 : 0,
    timedOut,
    leaked,
    drainFailed,
    remainingPids,
    durationMs: list.reduce((a, r) => a + r.durationMs, 0),
    failures: list.flatMap(r => r.failures),
    spawnError,
    noTests,
    counts,
  };
}

function resolveShardPython(root) {
  const py = resolvePython(root);
  if (!py) return null;
  return (py.cmd.includes('/') || py.cmd.includes('\\')) ? { ...py, cmd: path.resolve(py.cmd) } : py;
}

async function runPythonBatch(files, py, { root, skipGrep, timeoutMs, stderrMode, sharded, label, runFn = run }) {
  const payload = { BEIMING_TEST_FILES: JSON.stringify(files.map(f => path.join(root, f))), BEIMING_TEST_ROOT: root, BEIMING_TEST_SKIP: JSON.stringify(skipGrep) };
  const blas = sharded ? Object.fromEntries(BLAS_ENV_KEYS.filter(k => !process.env[k]).map(k => [k, '1'])) : {};
  const env = pythonEnv({ ...blas, ...payload }, { root });
  const r = await runFn(py.cmd, [...py.pre, '-c', PY_DRIVER], { cwd: root, env, timeoutMs, stdout: 'capture', stderr: stderrMode });
  const MARK = '@@BEIMING-UNITTEST@@', mark = r.stdout.lastIndexOf(MARK);
  let res = null;
  if (mark >= 0) { try { res = JSON.parse(r.stdout.slice(mark + MARK.length).split('\n')[0]); } catch { /* 输出被截断 */ } }
  const pre = mark >= 0 ? r.stdout.slice(0, mark) : r.stdout;
  const tests = res?.tests ?? 0, failed = res?.failed ?? 0, skipped = res?.skipped ?? 0, broken = res?.broken ?? 0;
  const failures = [...(res?.failures || [])];
  let failCount = failed + broken, code = r.code;
  const noTests = r.code === 5 && res !== null && tests === 0 && failCount === 0;
  if (!r.timedOut && !r.error && !noTests && (res === null || (code !== 0 && failCount === 0))) {
    const target = files.length === 1 ? files[0] : label;
    const msg = r.signal ? `Python 测试进程被信号 ${r.signal} 终止` : res === null && code === 0 ? 'Python 测试进程未输出测试结果即退出（退出码 0）' : `Python 测试进程异常退出（退出码 ${code}）`;
    failures.push({ name: target, location: files.length === 1 ? files[0] : null, message: msg, missingModule: null });
    failCount = Math.max(1, failCount);
    if (code === 0 || code === null) code = 1;
  }
  return { code, timedOut: r.timedOut, leaked: r.leaked, drainFailed: Boolean(r.drainFailed), remainingPids: r.remainingPids ?? [], durationMs: r.durationMs, failures, spawnError: r.error, noTests, stderr: r.stderr, pre, counts: { tests, pass: Math.max(0, tests - failed - skipped), fail: failCount, skipped, todo: 0 } };
}

async function runPythonPhase(files, py, suite, { root, skipGrep, timeoutMs, alone, parallel, pyWorkers, isInterrupted, runFn = run }) {
  const workers = alone ? 1 : pyWorkersFor({ ...suite, files }, { parallel, pyWorkers });
  if (workers <= 1) {
    const r = await runPythonBatch(files, py, { root, skipGrep, timeoutMs, stderrMode: 'inherit', sharded: false, label: suite.id, runFn });
    if (isInterrupted()) return r;
    if (r.pre.trim()) process.stderr.write(r.pre);
    return r;
  }
  const t0 = Date.now(), deadline = t0 + timeoutMs;
  const queue = files.map((f, idx) => ({ f, idx, size: (() => { try { return fs.statSync(path.join(root, f)).size; } catch { return 0; } })() }))
    .sort((a, b) => audioWeight(b.f) - audioWeight(a.f) || (b.size - a.size) || (a.idx - b.idx));
  const results = new Array(files.length);
  let cursor = 0, timedOut = false;
  const worker = async () => {
    while (cursor < queue.length && !isInterrupted() && !timedOut) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { timedOut = true; return; }
      const item = queue[cursor++];
      const res = await runPythonBatch([item.f], py, { root, skipGrep, timeoutMs: remaining, stderrMode: 'capture', sharded: true, label: item.f, runFn });
      results[item.idx] = res;
      if (res.timedOut) { timedOut = true; return; }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (isInterrupted()) {
    return { code: null, timedOut: false, leaked: false, drainFailed: false, remainingPids: [], durationMs: Date.now() - t0, failures: [], spawnError: null, noTests: false, counts: { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 } };
  }
  const completed = results.filter(Boolean);
  for (const r of completed) { if (r.stderr) process.stderr.write(r.stderr); if (r.pre?.trim()) process.stderr.write(r.pre); }
  const allTimedOut = timedOut || completed.some(r => r.timedOut);
  const merged = mergeResults(completed);
  const coveredAll = completed.length === files.length;
  const noTests = !allTimedOut && !merged.spawnError && coveredAll && merged.noTests;
  const code = allTimedOut || merged.spawnError ? null : merged.code === 5 && !noTests ? 1 : merged.code;
  return { ...merged, code, timedOut: allTimedOut, noTests, durationMs: Date.now() - t0 };
}

// Node 组的一个阶段（并发或串行）：参数、TAP 解析与 run-tests 的 node 执行语义一致
async function runNodePhase(files, suite, { root, skipGrep, timeoutMs, alone, env, isInterrupted, runFn = run }) {
  const config = suite.config;
  const args = [
    '--test', ...NODE_TEST_V8_FLAGS, '--test-reporter=spec', '--test-reporter-destination=stderr', '--test-reporter=tap', '--test-reporter-destination=stdout',
    ...skipGrep.map(k => `--test-skip-pattern=${escapeRegExp(k)}`),
    alone || config.concurrency ? `--test-concurrency=${alone ? 1 : config.concurrency}` : null,
    !alone && config.testTimeoutSec ? `--test-timeout=${config.testTimeoutSec * 1000}` : null,
    ...files.map(f => f.split('/').join(path.sep)),
  ].filter(Boolean);
  const r = await runFn(process.execPath, args, { cwd: root, env, timeoutMs, stdout: 'capture', stderr: 'inherit' });
  if (isInterrupted()) return null;
  const { counts, failures } = parseTap(r.stdout);
  return { code: r.code, timedOut: r.timedOut, leaked: r.leaked, drainFailed: Boolean(r.drainFailed), remainingPids: r.remainingPids ?? [], durationMs: r.durationMs, spawnError: r.error, failures,
    counts: { tests: counts.tests ?? 0, pass: counts.pass ?? 0, fail: (counts.fail ?? 0) + (counts.cancelled ?? 0), skipped: counts.skipped ?? 0, todo: counts.todo ?? 0 } };
}

// 一个 node 域的全量执行（--extra-only 捎带的域）：串行名单留到最后单独跑，其余并发；每阶段一份完整时限
async function runNodeSuite(suite, { root, skipGrep, timeoutMs, env, isInterrupted, runFn = run }) {
  const serial = suite.files.filter(f => isSerialTest(fs.readFileSync(path.join(root, f), 'utf8'), 'node'));
  const results = [];
  for (const [files, alone] of [[suite.files.filter(f => !serial.includes(f)), false], [serial, true]].filter(([files]) => files.length)) {
    if (isInterrupted()) break;
    process.stderr.write(`\n▶ ${suite.domain} 全量（捎带）${alone ? ' 串行阶段' : ''}（Node，${files.length} 个文件${alone ? '，不与其他测试同时跑' : ''}）\n`);
    const res = await runNodePhase(files, suite, { root, skipGrep, timeoutMs, alone, env, isInterrupted, runFn });
    if (isInterrupted()) break;
    results.push(res);
  }
  return results;
}

export function evaluateShardResults(r, kind, deps, py, timeoutMs) {
  let status;
  let skipReason = null;
  if (r.timedOut) {
    status = 'timeout';
    skipReason = `超过 ${timeoutMs / 1000} 秒没有结束，已结束整棵进程树（可能有没关闭的服务器、子进程或定时器）`;
  } else if (r.drainFailed) {
    status = 'fail';
    const pids = (r.remainingPids ?? []).join(', ') || 'unknown';
    skipReason = `进程组清理未完成，仍有残留进程未退出（PID: ${pids}）`;
  } else if (r.spawnError) {
    status = 'fail';
    skipReason = `启动失败：${r.spawnError.message}`;
  } else if (r.code !== 0) {
    status = 'fail';
    if (!r.counts.tests && r.failures.length === 0) skipReason = '有测试文件，但一个测试也没加载到';
  } else if (!r.counts.tests) {
    status = 'fail';
    skipReason = '有测试文件，但一个测试也没加载到';
  } else {
    status = 'pass';
  }
  const missing = (status === 'fail' || r.noTests) && !r.spawnError && !r.drainFailed && r.failures.length
    ? [...new Set(r.failures.map(f => missingDependency(f, kind, deps)).filter(Boolean))]
    : [];
  if (status === 'fail' && missing.length && r.failures.every(f => missingDependency(f, kind, deps))) {
    status = 'env';
    skipReason = kind === 'node'
      ? `缺 npm 依赖 ${missing.join('、')}：在仓库根目录运行 npm ci（按 package-lock.json 安装）`
      : `Python 解释器 ${py?.label}（${py?.version}）缺 ${missing.join('、')}：运行 beiming setup，或 <python> -m pip install -r requirements.txt；也可以用 BEIMING_PYTHON / BEIMING_PY / PYTHON 指向已经装好 requirements 的解释器`;
  }
  return { status, skipReason, missing };
}

export async function main(argv = process.argv.slice(2), { runFn = run } = {}) {
  let opts;
  const started = Date.now();
  const warnings = [];
  const finish = (exitCode, extra = {}, error = null) => { writeReport(opts?.report, envelope({ exitCode, command: 'test', error, warnings, ...extra })); return exitCode; };
  try { opts = parseArgs(argv, SPEC); } catch (e) { process.stderr.write(`${e.message}\n${e.hint}\n`); return finish(e.exitCode, {}, e); }
  if (opts.help) { process.stdout.write(`${HELP}\n`); return EXIT.OK; }
  const bail = (exitCode, code, message) => { const e = new CliError(exitCode, code, message, ''); process.stderr.write(`${e.message}\n`); return finish(e.exitCode, {}, e); };
  const root = opts.root ? fs.realpathSync(path.resolve(opts.root)) : ROOT;
  const kind = opts.kind || (opts.windows && opts.domain === 'audio' ? 'python' : 'node');
  const isAudioPy = opts.domain === 'audio' && kind === 'python';
  const nodeDomains = opts.windows ? ['beiming', 'ci', 'offscreen'] : ['beiming', 'engine', 'ci'];
  const validNode = kind === 'node' && nodeDomains.includes(opts.domain);
  const parts = (opts.windows && isAudioPy) || (!opts.windows && opts.domain === 'beiming') ? ['a', 'b', 'c'] : ['a', 'b'];
  if ((!validNode && !isAudioPy) || !parts.includes(opts.part)) {
    return bail(EXIT.USAGE, 'shard.bad-args', `不支持的分片：--domain ${opts.domain} --kind ${kind} --part ${opts.part}`);
  }
  if (opts['with-node'] && !isAudioPy) {
    return bail(EXIT.USAGE, 'shard.bad-args', `--with-node 仅支持 --domain audio --kind python；现在是 --domain ${opts.domain ?? '（空）'} --kind ${kind ?? '（空）'}`);
  }
  const suiteId = `${opts.domain}:${kind}`;
  const allSuites = discover(root);
  const extras = opts['extra-only'];
  if (extras.length) {
    if (kind !== 'node') return bail(EXIT.USAGE, 'shard.bad-args', `--extra-only 只支持 node 类型；现在是 --kind ${kind} --extra-only ${extras.join(',')}`);
    if (extras.includes(opts.domain)) return bail(EXIT.USAGE, 'shard.bad-args', `--extra-only 不能与 --domain 相同；现在是 --domain ${opts.domain} --extra-only ${extras.join(',')}`);
    // 对称 Fail-Closed：--extra-only 的域必须只含 node 套件，否则直接拒绝，不静默跳过
    for (const d of extras) {
      const domainExtraSuites = allSuites.filter(s => s.domain === d);
      if (!domainExtraSuites.length) return bail(EXIT.CONTRACT, 'shard.extra-no-tests', `--extra-only 的域 ${d} 不存在测试套件`);
      const nonNode = domainExtraSuites.find(s => s.id !== `${d}:node`);
      if (nonNode) return bail(EXIT.CONTRACT, 'shard.unsupported-suite', `发现未受 --extra-only 支持的 ${d} 套件 ${nonNode.id}（${nonNode.files.length} 个文件）：--extra-only 只支持 node 类型；请先扩展分片执行器再合入`);
      const nodeExtra = domainExtraSuites.find(s => s.id === `${d}:node`);
      if (!nodeExtra?.files.length) return bail(EXIT.CONTRACT, 'shard.extra-no-tests', `--extra-only 的域 ${d} 没有 node 测试文件`);
    }
  }
  const domainSuites = allSuites.filter(s => s.domain === opts.domain);
  if (validNode) {
    const unsupported = domainSuites.find(s => s.id !== suiteId);
    if (unsupported) return bail(EXIT.CONTRACT, 'shard.unsupported-suite', `发现未受分片支持的 ${opts.domain} 套件 ${unsupported.id}（${unsupported.files.length} 个文件）：shard-tests.mjs 目前只分片 ${suiteId}，请先扩展分片执行器再合入`);
  }
  let audioNodeSuite = null;
  if (opts['with-node']) {
    audioNodeSuite = domainSuites.find(s => s.id === 'audio:node') || null;
    if (!audioNodeSuite?.files.length) return bail(EXIT.CONTRACT, 'shard.extra-no-tests', '--with-node 要求 audio 域存在 audio:node 测试文件');
  }
  const suite = domainSuites.find(s => s.id === suiteId);
  const split = opts.windows ? files => splitWindows(opts.domain, files)
    : { beiming: splitBeiming, engine: splitEngine, audio: splitAudioPy, ci: splitCi }[opts.domain];
  const mine = suite && split(suite.files)[opts.part];
  if (!mine?.length) return bail(EXIT.CONTRACT, 'shard.no-tests', `${suiteId} 套件的 ${opts.part} 片没有测试文件`);
  let pyMemo;
  const getPy = () => (pyMemo === undefined ? (pyMemo = resolveShardPython(root)) : pyMemo);
  const ctx = { root, python: getPy };
  for (const cap of opts.require) {
    const r = probeCapability(cap, ctx);
    if (!r.ok) return bail(r.unknown ? EXIT.USAGE : EXIT.ENV, r.unknown ? 'usage.bad-value' : 'env.missing', r.unknown ? r.detail : `要求的能力「${cap}」不具备：${r.detail}`);
  }
  const suiteRequires = [...(suite.config.requires || [])];
  const extraSuites = [...extras.map(d => allSuites.find(s => s.id === `${d}:node`)), ...(audioNodeSuite ? [audioNodeSuite] : [])];
  // 整组预检失败或跳过时，报告保留每个计划套件与停跑原因。
  const stopBeforeRun = (target, status, reason, error = null) => {
    const suites = [suite, ...extraSuites].map(s => ({
      id: s === suite ? `${suiteId}[${opts.part}]` : s.id, domain: s.domain, kind: s.kind,
      files: s === suite ? mine : s.files, requires: s.config.requires || [],
      status: s === target || !error ? status : 'not-run', skipReason: s === target ? reason : `整组未运行：${target.id} ${reason}`,
      exitCode: null, durationMs: 0, counts: null, failures: [], missingDeps: [],
    }));
    if (error) process.stderr.write(`${error.message}\n${error.hint}\n`);
    return finish(error?.exitCode ?? EXIT.OK, { suites, summary: { suites: suites.length, ran: 0, skippedSuites: suites.filter(s => s.status === 'skip').length, tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, durationMs: Date.now() - started } }, error);
  };
  if (suite.configError) return stopBeforeRun(suite, 'fail', suite.configError, new CliError(EXIT.FAIL, 'TESTS_FAILED', `${opts.domain} ${opts.part} 片：${suite.configError}`, `修正 tests/${opts.domain}/suite.json 后重跑`));
  for (const extra of extraSuites) {
    if (extra.configError) return stopBeforeRun(extra, 'fail', extra.configError, new CliError(EXIT.FAIL, 'shard.extra-config', `捎带域 ${extra.domain}：${extra.configError}`, ''));
    for (const cap of extra.config.requires || []) {
      const r = probeCapability(cap, ctx);
      if (!r.ok) {
        const e = new CliError(r.unknown ? EXIT.USAGE : EXIT.ENV, r.unknown ? 'usage.bad-value' : 'env.missing', `捎带域 ${extra.domain} 要求的能力「${cap}」不具备：${r.detail}`, '');
        return stopBeforeRun(extra, 'skip', e.message, e);
      }
    }
  }
  const needs = [...suiteRequires];
  if (kind === 'python' && !needs.includes('python')) needs.unshift('python');
  const missingCaps = [];
  for (const cap of needs) {
    const r = probeCapability(cap, ctx);
    if (r.unknown) warnings.push(`tests/${suite.domain}/suite.json：${r.detail}`);
    if (!r.ok) missingCaps.push(`${cap}（${r.detail}）`);
  }
  if (isAudioPy && !getPy()) {
    const detail = resolvePython.lastError ? `：${resolvePython.lastError}` : `（试过：${(resolvePython.tried || []).join('、')}）`;
    const e = new CliError(EXIT.ENV, 'PYTHON_MISSING', `找不到可用的 Python 解释器${detail}`,
      resolvePython.lastHint || '装 Python 3.12，或用 BEIMING_PYTHON / BEIMING_PY / PYTHON 指向解释器');
    return stopBeforeRun(suite, 'skip', `缺少 ${missingCaps.join('；')}`, e);
  }
  if (missingCaps.length) {
    const skipReason = `缺少 ${missingCaps.join('；')}`;
    warnings.push(`${suiteId}[${opts.part}] 已跳过：${skipReason}`);
    process.stderr.write(`↷ ${suiteId}[${opts.part}] 已跳过：${skipReason}\n`);
    return stopBeforeRun(suite, 'skip', skipReason);
  }
  const py = isAudioPy ? getPy() : null;

  let interrupted = false;
  let interruptCode = EXIT.SIGINT;
  const isInterrupted = () => interrupted;
  onSignals(code => {
    interrupted = true;
    interruptCode = code;
    process.stderr.write(`\n收到 ${code === EXIT.SIGINT ? 'SIGINT' : 'SIGTERM'}，已结束全部测试进程\n`);
    finish(code, { suites: [{ id: `${suiteId}[${opts.part}]`, domain: opts.domain, kind, files: mine, requires: suiteRequires, status: 'not-run' }] }, new CliError(code, 'signal.interrupted', '收到信号，已结束全部测试进程', ''));
  });
  const timeoutMs = 1000 * (opts.timeout || suite.config.timeoutSec || 600);
  const serial = mine.filter(f => isSerialTest(fs.readFileSync(path.join(root, f), 'utf8'), kind));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const results = [];
  for (const [files, alone] of [[mine.filter(f => !serial.includes(f)), false], [serial, true]].filter(([files]) => files.length)) {
    if (isInterrupted()) break;
    const kindLabel = kind === 'python' ? 'Python' : 'Node';
    process.stderr.write(`\n▶ ${opts.domain} ${opts.part} 片${alone ? ' 串行阶段' : ''}（${kindLabel}，${files.length} 个文件${alone ? '，不与其他测试同时跑' : ''}）\n`);
    if (isAudioPy) {
      const res = await runPythonPhase(files, py, suite, { root, skipGrep: opts['skip-grep'], timeoutMs, alone, parallel: Boolean(opts.parallel), pyWorkers: opts['py-workers'] || null, isInterrupted, runFn });
      if (isInterrupted()) break;
      results.push(res);
    } else {
      const res = await runNodePhase(files, suite, { root, skipGrep: opts['skip-grep'], timeoutMs, alone, env, isInterrupted, runFn });
      if (isInterrupted()) break;
      results.push(res);
    }
  }
  if (isInterrupted()) return interruptCode;
  const deps = declaredDeps(root);
  // --extra-only 捎带的域：全量跑（不分片），每个域独立时限、独立判零、独立缺依赖；能力缺失按 Fail-Closed 直接红灯，不静默跳过
  const extraViews = [];
  const extraResults = [];
  const extraEvaluations = [];
  for (const extraSuite of extraSuites) {
    if (isInterrupted()) break;
    const d = extraSuite.domain;
    const extraTimeoutMs = 1000 * (opts.timeout || extraSuite.config.timeoutSec || 600);
    const rs = await runNodeSuite(extraSuite, { root, skipGrep: opts['skip-grep'], timeoutMs: extraTimeoutMs, env, isInterrupted, runFn });
    if (isInterrupted()) break;
    extraResults.push(...rs);
    const er = mergeResults(rs);
    const ev = evaluateShardResults(er, 'node', deps, null, extraTimeoutMs);
    extraEvaluations.push(ev);
    extraViews.push({ id: `${d}:node`, domain: d, kind: 'node', files: extraSuite.files, requires: [...(extraSuite.config.requires || [])], status: ev.status, skipReason: ev.status === 'pass' ? null : ev.skipReason, exitCode: er.code, durationMs: er.durationMs, counts: er.counts, failures: er.failures, missingDeps: ev.missing });
  }
  if (isInterrupted()) return interruptCode;
  const rMain = mergeResults(results);
  const mainEval = evaluateShardResults(rMain, kind, deps, py, timeoutMs);
  const r = mergeResults([...results, ...extraResults]);
  if (r.drainFailed) {
    const pids = (r.remainingPids ?? []).join(', ') || 'unknown';
    const msg = `${suiteId}[${opts.part}] 结束后进程组清理未完成，仍有残留进程未退出（PID: ${pids}）`;
    warnings.push(msg);
    process.stderr.write(`⚠ ${msg}\n`);
  } else if (r.leaked) {
    const msg = `${suiteId}[${opts.part}] 结束后进程组里还有残留进程（已强制结束）：检查测试里启动的浏览器、服务器、子进程有没有关闭`;
    warnings.push(msg);
    process.stderr.write(`⚠ ${msg}\n`);
  }
  const worstOrder = { timeout: 4, env: 3, fail: 2, pass: 1 };
  const worst = [mainEval, ...extraEvaluations].reduce((a, b) => (worstOrder[a.status] > worstOrder[b.status] ? a : b));
  const status = worst.status;
  const skipReason = worst.skipReason;
  const missing = [...new Set([mainEval, ...extraEvaluations].flatMap(s => s.missing))];
  const exitCode = { pass: EXIT.OK, fail: EXIT.FAIL, env: EXIT.ENV, timeout: EXIT.TIMEOUT }[status];
  for (const f of r.failures) process.stderr.write(`✖ ${f.name}\n`);
  const kindLabel = kind === 'python' ? 'Python' : 'Node';
  const totalFiles = mine.length + extraViews.reduce((a, v) => a + v.files.length, 0);
  process.stdout.write(`${table(['域', '类型', '文件', '测试', '通过', '失败', '跳过', '耗时'], [[extras.length ? `${opts.domain}+${extras.join('+')}` : opts.domain, `${kindLabel}（${opts.part} 片${opts['with-node'] ? '+Node' : extras.length ? '，含捎带域' : ''}）`, String(totalFiles), r.counts.tests, r.counts.pass, r.counts.fail, r.counts.skipped, `${(r.durationMs / 1000).toFixed(1)}s`]])}\n`);
  const winFlag = opts.windows ? ' --windows' : '';
  const rerun = isAudioPy
    ? `node tests/ci/shard-tests.mjs${winFlag} --domain audio --kind python --part ${opts.part}${opts['with-node'] ? ' --with-node' : ''}`
    : `node tests/ci/shard-tests.mjs${winFlag} --domain ${opts.domain} --part ${opts.part}${extras.length ? ` --extra-only ${extras.join(',')}` : ''}`;
  const error = exitCode === EXIT.OK ? null : new CliError(
    exitCode,
    status === 'env' ? 'DEPS_MISSING' : status === 'timeout' ? 'TIMEOUT' : 'TESTS_FAILED',
    status === 'env' ? `${opts.domain} ${opts.part} 片缺依赖 ${missing.join('、')}` : `${opts.domain} ${opts.part} 片：${skipReason || `${r.counts.fail} 项失败`}`,
    status === 'env' ? skipReason : `看上面 stderr 里 ✖ 开头的测试；单独重跑：${rerun}`,
  );
  const view = { id: `${suiteId}[${opts.part}]`, domain: opts.domain, kind, files: mine, requires: suiteRequires, status: mainEval.status, skipReason: mainEval.status === 'pass' ? null : mainEval.skipReason, exitCode: rMain.code, durationMs: rMain.durationMs, counts: rMain.counts, failures: rMain.failures, missingDeps: mainEval.missing };
  if (isInterrupted()) return interruptCode;
  return finish(exitCode, { summary: { suites: 1 + extraViews.length, ran: 1 + extraViews.length, skippedSuites: 0, ...r.counts, durationMs: Date.now() - started }, suites: [view, ...extraViews] }, error);
}

if (isMain(import.meta.url)) process.exitCode = await main();
