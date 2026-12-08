// AI 生成内容标识：无。
// P4-S2 film-verified 标杆短片与乱序分片 SHA-256 验收 CLI 入口。
// 遵循架构守卫 no-reverse-import：tools/ 不直接 import core/、packages/ 或 beiming/，
// 通过子进程委托 tests/invariants/phase4-film-verified.mjs 执行完整内核与音频验收链路。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const entryFile = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(entryFile), '../..');
const RUNNER_PATH = path.resolve(repoRoot, 'tests/invariants/phase4-film-verified.mjs');

export const SAMPLE_RATE = 48000;

export const FILM_SPEC = Object.freeze({
  irVersion: '1.0',
  id: 'p4-film-verified',
  seed: 0x12345678,
  output: { size: [64, 36], fps: '24/1', frames: 24 },
  shots: [
    { id: 'beat', in: 0, out: 12, backend: 'p4-verify', module: './verify-shot.mjs', colorRef: 'srgb', seed: 0x11111111 },
    { id: 'tone', in: 12, out: 24, backend: 'p4-verify', module: './verify-shot.mjs', colorRef: 'srgb', seed: 0x22222222 },
  ],
  events: [
    { id: 'b0', at: 0, audio: { sfx: 'beep', file: 'sine-1k', sync: 'onset', gainDb: 0 } },
    { id: 'b1', at: 6, audio: { sfx: 'beep', file: 'sine-1k', sync: 'onset', gainDb: 0 } },
    { id: 'b2', at: 12, audio: { sfx: 'beep', file: 'sine-1k', sync: 'onset', gainDb: 0 } },
    { id: 'b3', at: 18, audio: { sfx: 'beep', file: 'sine-1k', sync: 'onset', gainDb: 0 } },
  ],
  audio: { mode: 'script', loudness: -14, truePeak: -1 },
  delivery: { master: true },
});

export const TARGET = Object.freeze({
  loudness: -14,
  loudnessTolerance: 1,
  truePeak: -1.0,
  beatErrorSamples: 1,
  sampleRate: SAMPLE_RATE,
});

const NON_FINITE_TAG = '__nonFinite';

function reviveNonFinite(_key, value) {
  if (value && typeof value === 'object' && Object.hasOwn(value, NON_FINITE_TAG)) {
    if (value[NON_FINITE_TAG] === '-Infinity') return -Infinity;
    if (value[NON_FINITE_TAG] === 'Infinity') return Infinity;
    if (value[NON_FINITE_TAG] === 'NaN') return Number.NaN;
  }
  return value;
}

function spawnRunner(args, { stdinPayload = null, inheritStdio = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER_PATH, ...args], {
      cwd: repoRoot,
      stdio: inheritStdio ? 'inherit' : ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    if (!inheritStdio) {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      if (stdinPayload !== null) {
        child.stdin.end(stdinPayload);
      } else {
        child.stdin.end();
      }
    }
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function buildReport(options = {}) {
  // 相对 outDir 必须基于调用方 cwd 解析为绝对路径：--rpc 子进程以仓库根为 cwd 运行，
  // 若直接透传相对路径会被错误地写到仓库根下（与 runCli 的 --out-dir 同一口径）。
  let payload = options;
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    const outDir = options.outDir;
    if (typeof outDir === 'string' && outDir !== '' && !path.isAbsolute(outDir)) {
      payload = { ...options, outDir: path.resolve(process.cwd(), outDir) };
    }
  }
  const { code, stdout, stderr } = await spawnRunner(['--rpc'], { stdinPayload: JSON.stringify(payload) });
  if (stderr && options.verbose) {
    process.stderr.write(stderr);
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(`phase4-film-verified runner 无输出（exit=${code}）：${stderr.trim()}`);
  }
  return JSON.parse(trimmed, reviveNonFinite);
}

export async function runCli(argv = process.argv.slice(2)) {
  // 相对 --out-dir 必须基于调用方 cwd 解析为绝对路径：子进程以仓库根为 cwd 运行，
  // 若直接透传相对路径会被错误地写到仓库根下。
  const forwarded = [...argv];
  const outDirIdx = forwarded.indexOf('--out-dir');
  if (outDirIdx >= 0) {
    const value = forwarded[outDirIdx + 1];
    if (value !== undefined && value !== '' && !value.startsWith('-') && !path.isAbsolute(value)) {
      forwarded[outDirIdx + 1] = path.resolve(process.cwd(), value);
    }
  }
  const { code } = await spawnRunner(forwarded, { inheritStdio: true });
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(entryFile)) {
  runCli().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
