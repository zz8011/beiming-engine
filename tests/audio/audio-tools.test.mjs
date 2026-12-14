// 音频工具（tools/audio/qa.mjs 与 tools/audio/fetch-samples.mjs）离线单测：
//   · audio:qa 选项声明与 engine/audio/qa.py make_parser 保持一致，接受并透传 --strict-masking / --precise-window；
//   · audio:samples 修复损坏采样后退出 0 且清空 problems，--verify-only 与下载校验失败仍退出 4。
//   node --test tests/audio/audio-tools.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs, runCli } from '../../core/foundation/cli.mjs';
import { toPythonArgv } from '../../tools/audio/lib/front.mjs';
import { command as qaCommand } from '../../tools/audio/qa.mjs';
import { command as fetchCommand } from '../../tools/audio/fetch-samples.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const QA_SCRIPT = path.join(ROOT, 'tools', 'audio', 'qa.mjs');
const QA_PY = path.join(ROOT, 'engine', 'audio', 'qa.py');
const GLOBAL_OPTS = new Set(['json', 'quiet', 'help', 'version']);

function extractQaPyOptions() {
  const src = fs.readFileSync(QA_PY, 'utf8');
  const m = src.match(/def make_parser\(\):([\s\S]*?)^\s*return p\b/m);
  assert.ok(m, 'engine/audio/qa.py 应包含 make_parser()');
  const opts = [];
  for (const hit of m[1].matchAll(/p\.add_argument\(\s*['"]--([a-z0-9-]+)['"]/g)) {
    opts.push(hit[1]);
  }
  return opts.sort();
}

function makeCaptureStream() {
  let buf = '';
  return {
    stream: { write(chunk) { buf += String(chunk); return true; } },
    text: () => buf,
  };
}

function gitBlobSha1(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeSampleFixture(tmpDir) {
  const payload = Buffer.from('RIFF-mock-sample-payload-for-offline-test');
  const manifest = {
    schema: 'beiming.samples/1',
    libraries: [
      {
        id: 'mocklib',
        dir: 'mocklib',
        name: 'Mock Library',
        rawBase: 'https://raw.githubusercontent.com/example/mock/deadbeef/',
        extras: [],
      },
    ],
    instruments: {
      bell: {
        library: 'mocklib',
        dir: 'Perc/Bell',
        files: [
          {
            path: 'bell_a4.wav',
            bytes: payload.length,
            gitBlobSha1: gitBlobSha1(payload),
            sha256: sha256(payload),
          },
        ],
      },
    },
  };
  const manifestPath = path.join(tmpDir, 'samples.json');
  const destDir = path.join(tmpDir, 'samples');
  const targetFile = path.join(destDir, 'mocklib', 'Perc', 'Bell', 'bell_a4.wav');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { payload, manifestPath, destDir, targetFile };
}

async function runFetchWithMock(argv, mockFetch) {
  const out = makeCaptureStream();
  const err = makeCaptureStream();
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const code = await runCli(fetchCommand, argv, {
      stdout: out.stream,
      stderr: err.stream,
      env: process.env,
      setExitCode: false,
      signals: false,
    });
    const stdout = out.text();
    const env = stdout.trim() ? JSON.parse(stdout) : null;
    return { code, env, stdout, stderr: err.text() };
  } finally {
    globalThis.fetch = origFetch;
  }
}

test('audio:qa 选项与 engine/audio/qa.py make_parser 逐项一致', () => {
  const nodeOpts = Object.keys(qaCommand.options).filter(k => !GLOBAL_OPTS.has(k)).sort();
  const pyOpts = extractQaPyOptions();
  assert.deepEqual(nodeOpts, pyOpts);
});

test('audio:qa 声明并透传 --strict-masking 与 --precise-window', () => {
  assert.equal(qaCommand.options['strict-masking']?.type, 'boolean');
  assert.equal(qaCommand.options['precise-window']?.type, 'boolean');

  const parsed = parseArgs(qaCommand, ['--wav', 'mix.wav', '--strict-masking', '--precise-window', '--no-report']);
  assert.equal(parsed.opts['strict-masking'], true);
  assert.equal(parsed.opts['precise-window'], true);

  const forwarded = toPythonArgv(qaCommand, parsed.opts, parsed.args);
  assert.ok(forwarded.includes('--strict-masking'), `应透传 --strict-masking：${JSON.stringify(forwarded)}`);
  assert.ok(forwarded.includes('--precise-window'), `应透传 --precise-window：${JSON.stringify(forwarded)}`);

  const plain = parseArgs(qaCommand, ['--wav', 'mix.wav']);
  const plainArgv = toPythonArgv(qaCommand, plain.opts, plain.args);
  assert.ok(!plainArgv.includes('--strict-masking'));
  assert.ok(!plainArgv.includes('--precise-window'));
});

test('audio:qa 命令行接受 --strict-masking 与 --precise-window 且帮助文本可见', (t) => {
  const help = spawnSync(process.execPath, [QA_SCRIPT, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--strict-masking/);
  assert.match(help.stdout, /--precise-window/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-qa-flags-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const missingWav = path.join(tmp, 'missing.wav');
  const r = spawnSync(
    process.execPath,
    [QA_SCRIPT, '--wav', missingWav, '--strict-masking', '--precise-window', '--no-report', '--json'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(r.status, 3, `Node 与 Python 均应接受参数并进入缺混音报错退出 3：${r.stderr || r.stdout}`);
  const env = JSON.parse(r.stdout);
  assert.equal(env.error?.code, 'env.mix-missing');
});

test('audio:samples 修复损坏采样后退出 0 且不残留过期 problems', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-samples-repair-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { payload, manifestPath, destDir, targetFile } = makeSampleFixture(tmp);

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, Buffer.from('corrupted-local-sample'));

  let calls = 0;
  const res = await runFetchWithMock(
    ['--manifest', manifestPath, '--dest', destDir, '--json'],
    async () => {
      calls++;
      return { ok: true, status: 200, arrayBuffer: async () => payload };
    },
  );

  assert.equal(calls, 1, '损坏文件应触发重新下载');
  assert.equal(res.code, 0, res.stderr || res.stdout);
  assert.equal(res.env.ok, true);
  assert.equal(res.env.error, null);
  assert.equal(res.env.data.downloaded, 1);
  assert.equal(res.env.data.skipped, 0);
  assert.deepEqual(res.env.data.problems, []);
  assert.deepEqual(fs.readFileSync(targetFile), payload);
});

test('audio:samples --verify-only 遇损坏采样仍退出 4 且不触发下载', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-samples-verify-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { manifestPath, destDir, targetFile } = makeSampleFixture(tmp);

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, Buffer.from('corrupted-local-sample'));

  let calls = 0;
  const res = await runFetchWithMock(
    ['--manifest', manifestPath, '--dest', destDir, '--verify-only', '--json'],
    async () => {
      calls++;
      throw new Error('verify-only 不应发起下载');
    },
  );

  assert.equal(calls, 0);
  assert.equal(res.code, 4, res.stderr || res.stdout);
  assert.equal(res.env.ok, false);
  assert.equal(res.env.error?.code, 'contract.sample-mismatch');
  assert.equal(res.env.data.problems.length, 1);
});

test('audio:samples 重新下载内容依然不符时仍退出 4 且不留 .part 临时文件', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-samples-bad-dl-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { manifestPath, destDir, targetFile } = makeSampleFixture(tmp);

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const initialCorrupt = Buffer.from('corrupted-local-sample');
  fs.writeFileSync(targetFile, initialCorrupt);

  const res = await runFetchWithMock(
    ['--manifest', manifestPath, '--dest', destDir, '--json'],
    async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('still-corrupt-remote') }),
  );

  assert.equal(res.code, 4, res.stderr || res.stdout);
  assert.equal(res.env.ok, false);
  assert.equal(res.env.error?.code, 'contract.sample-mismatch');
  assert.equal(fs.existsSync(`${targetFile}.part`), false);
  assert.deepEqual(fs.readFileSync(targetFile), initialCorrupt);
});

test('audio:samples --dry-run 路径归一化复用 repoRel：仓库根返回 "."，仓库外清单路径不带 ".." 相对串', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-samples-rel-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { manifestPath } = makeSampleFixture(tmp);

  const res = await runFetchWithMock(
    ['--manifest', manifestPath, '--dest', ROOT, '--dry-run', '--json'],
    async () => { throw new Error('dry-run 不应联网'); },
  );
  assert.equal(res.code, 0, res.stderr || res.stdout);
  assert.equal(res.env.data.dest, '.');
  assert.equal(res.env.data.manifest, path.resolve(manifestPath).split(path.sep).join('/'));
  assert.ok(!res.env.data.manifest.startsWith('..'));
});
