// B 路线命令约定（docs/CLI.md、附录 C1/C2）：每个入口都用 core/foundation/cli.mjs——--help 退出 0、输出到 stdout、不产生任何文件；
// 未知参数 exit 2；--json 时 stdout 只有一个 C2 信封；缺原生运行时的预检 exit 3，stderr 一行原因 + 一行下一步（验收 B1）。不启动 GPU。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FS_SPY_URL = pathToFileURL(join(ROOT, 'tests/film/fixtures/fs-write-spy.mjs')).href;
const ENTRIES = [
  'engine/render/native.mjs', 'engine/native/prepare.mjs', 'engine/native/sequence.mjs', 'engine/native/runtime.mjs',
  'engine/native/bridge/export.mjs', 'engine/native/bridge/validate.mjs', 'engine/native/bridge/batch.mjs',
  'examples/r3d/tools/prepare.mjs', 'examples/r3d/tools/render.mjs', 'examples/r3d/tools/export-kun.mjs', 'examples/r3d/tools/export-kun-validate.mjs',
];
const run = (args, env = process.env) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env, timeout: 60000 });
const EMPTY_CACHE = join(tmpdir(), `bm-contract-empty-cache-${process.pid}`);
const noRuntime = () => {
  const env = { ...process.env, XDG_CACHE_HOME: EMPTY_CACHE, LOCALAPPDATA: EMPTY_CACHE };
  delete env.R3D_BIN;
  return env;
};
// 只核对本次 --help 调用自己做了什么：预加载钩子记录每一次文件系统写操作与每一次起子进程，
// 不看整仓 git status 前后差（并发跑别的测试时会在 films/、out/ 建临时目录，会被误算成这里产生的副作用）
function withWriteSpy(t, baseEnv = noRuntime()) {
  const spyDir = mkdtempSync(join(tmpdir(), 'bm-native-help-spy-'));
  t.after(() => rmSync(spyDir, { recursive: true, force: true }));
  const spyLog = join(spyDir, 'writes.log');
  const env = {
    ...baseEnv,
    NODE_OPTIONS: `${baseEnv.NODE_OPTIONS || ''} --import ${FS_SPY_URL}`.trim(),
    BEIMING_FS_SPY_LOG: spyLog,
  };
  const writes = () => (existsSync(spyLog) ? readFileSync(spyLog, 'utf8').split('\n').filter(Boolean) : []);
  const clear = () => { if (existsSync(spyLog)) rmSync(spyLog); };
  return { spyDir, env, writes, clear };
}

test('副作用记录钩子负对照：能抓到本进程写文件与经子进程写文件', t => {
  const { spyDir, env, writes, clear } = withWriteSpy(t);
  const probeDir = join(spyDir, 'probe');
  const p = run(['--input-type=module', '-e', `import { mkdirSync } from 'node:fs'; mkdirSync(${JSON.stringify(probeDir)});`], env);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(writes(), [`mkdirSync\t${probeDir}`], '写操作记录钩子没有接上');
  clear();
  const childDir = join(spyDir, 'by-child');
  const [prog, ...progArgs] = process.platform === 'win32' ? ['cmd', '/d', '/c', 'mkdir', childDir] : ['mkdir', childDir];
  const c = run(['--input-type=module', '-e', `import { spawnSync } from 'node:child_process'; process.exit(spawnSync(${JSON.stringify(prog)}, ${JSON.stringify(progArgs)}).status);`], env);
  assert.equal(c.status, 0, c.stderr);
  assert.ok(existsSync(childDir), '负对照子进程未建出目录');
  assert.deepEqual(writes(), [`spawnSync\t${prog}`], '起子进程记录钩子没有接上');
});

for (const entry of ENTRIES) {
  test(`${entry}：用命令约定库；--help 退出 0、写 stdout、不产生文件`, t => {
    const src = readFileSync(new URL(`../../${entry}`, import.meta.url), 'utf8');
    assert.match(src, /core\/foundation\/cli\.mjs['"]/, '入口直接 import core/foundation/cli.mjs（P02 契约测试按这个认）');
    assert.match(src, /\brunCli\(/);
    const { env, writes } = withWriteSpy(t);
    const r = run([entry, '--help'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /用法/);
    assert.match(r.stdout, /退出码/);
    assert.deepEqual(writes(), [], '--help 不能有副作用（不得写文件系统或起子进程）');
  });
  test(`${entry}：未知参数 exit 2；--json 时 stdout 只有一个 C2 信封`, () => {
    const r = run([entry, '--no-such-flag', '--json'], noRuntime());
    assert.equal(r.status, 2, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.schemaVersion, 1);
    assert.equal(j.ok, false);
    assert.equal(j.exitCode, 2);
    assert.equal(j.error.code, 'usage.unknown-option');
    for (const k of ['command', 'outputs', 'runJson', 'warnings', 'data']) assert.ok(k in j, k);
  });
}

test('验收 B1：不设 R3D_BIN 时预检 exit 3，stderr 是一行原因加一行下一步（不打堆栈）', () => {
  const r = run(['engine/render/native.mjs', 'routes/b-native/template', '--check-only'], noRuntime());
  assert.equal(r.status, 3, r.stderr);
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, 2, r.stderr);
  assert.match(lines[0], /^错误\[env\.no-runtime\]：.*R3D_BIN/);
  assert.match(lines[1], /^提示：.*runtime\.mjs build.*R3D_BIN/);
  const j = JSON.parse(run(['engine/render/native.mjs', 'routes/b-native/template', '--check-only', '--json'], noRuntime()).stdout);
  assert.equal(j.exitCode, 3);
  assert.equal(j.error.code, 'env.no-runtime');
  assert.ok(j.error.hint.includes('runtime.mjs build'));
});

test('参数自相矛盾、越界、已停用的写法都是用法错误（exit 2），在启动任何东西之前', () => {
  for (const args of [['--at', '0', '--frame', '1'], ['--quality', 'ultra'], ['--at', '9999'], ['--at', '1,x'], ['--timeout', '-1'], ['--out', 'x.mp4'], ['--mux', 'mux.sh'], ['--profile', 'nope']]) {
    const r = run(['engine/render/native.mjs', 'routes/b-native/template', ...args], { ...noRuntime(), R3D_BIN: '/no/such/r3d' });
    assert.equal(r.status, 2, `${args.join(' ')} → ${r.status}：${r.stderr}`);
  }
});

test('给的不是 B 路线作品目录：exit 2', () => {
  assert.equal(run(['engine/render/native.mjs', 'routes/a-webgl/template', '--check-only'], noRuntime()).status, 2);
  assert.equal(run(['engine/render/native.mjs', 'no/such/film', '--check-only'], noRuntime()).status, 2);
});

test('native.mjs 登记的 VALIDATED 与 runtime.lock.json 的版本一致（tools/env/spec.json 读这一行）', async () => {
  const { VALIDATED } = await import('../../engine/render/native.mjs');
  const lock = JSON.parse(readFileSync(new URL('../../engine/native/runtime.lock.json', import.meta.url), 'utf8'));
  assert.equal(VALIDATED, lock.version);
  const spec = JSON.parse(readFileSync(new URL('../../tools/env/spec.json', import.meta.url), 'utf8')).r3d;
  const src = readFileSync(new URL(`../../${spec.versionSource}`, import.meta.url), 'utf8');
  assert.equal(new RegExp(spec.versionPattern).exec(src)?.[1], lock.version, 'env:doctor 按 spec.json 的正则读到的版本要等于锁里的版本');
});
