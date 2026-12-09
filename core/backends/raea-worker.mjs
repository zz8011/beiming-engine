#!/usr/bin/env node
// 北冥引擎 · beiming-raea IPC-JSONL 桥接 worker：把 caps/open/query/probe/render/close NDJSON 请求翻译到真实 D21 beiming-raea CLI 子命令。
// 绝不向 stdout 打印裸文本（否则破坏 JSONL 帧），诊断信息一律走 stderr；open 不空参 spawn beiming-raea（空参会打印 help 直接退出）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const RAW = process.argv.slice(2);
function flagValue(name) {
  const i = RAW.indexOf(name);
  return i >= 0 && i + 1 < RAW.length ? RAW[i + 1] : null;
}
const RAEA_BIN = flagValue('--raea-bin');

const CAPS = Object.freeze({
  format: 'caps/1.0',
  backendId: 'beiming-raea',
  renderMode: 'realtime-native',
  deviceClass: 'gpu',
  transport: 'ipc-jsonl',
  formats: Object.freeze(['rgba8', 'rgba16f']),
  aov: Object.freeze(['depth', 'normal', 'objectId']),
  sceneQuery: Object.freeze(['bbox3d', 'anchor']),
  determinism: 'hash-same-machine',
  maxResolution: Object.freeze([3840, 2160]),
  supportsProbe: true,
});

let tmpDirs = [];

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function failResult(id, code, message) {
  send({ id, ok: false, error: { code, message } });
}

/** 运行时环境：防 BEIMING_RAEA_HOME 污染（对标 runtimeExecEnv），并显式标记无源码树校验。 */
function runtimeEnv() {
  const env = { ...process.env, BEIMING_RAEA_NO_TREE: '1' };
  delete env.BEIMING_RAEA_HOME;
  return env;
}

/** 有界调用真实 beiming-raea 二进制（Windows 的 .cmd/.bat 经 shell 执行，其余直接 spawn）。 */
function execRaea(args, { timeoutMs = 30_000 } = {}) {
  const base = { env: runtimeEnv(), timeout: timeoutMs, windowsHide: true, encoding: 'utf8' };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(RAEA_BIN ?? '')) {
    return spawnSync(RAEA_BIN, args, { ...base, shell: true });
  }
  return spawnSync(RAEA_BIN, args, base);
}

function sha256FileSync(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 有界探针：读 --version 首行作为运行时版本元数据。 */
function probeVersion() {
  const r = execRaea(['--version'], { timeoutMs: 5000 });
  const first = String(r.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
  if (r.error) return { ok: false, reason: r.error.message };
  if (r.status !== 0 || !first) return { ok: false, reason: `--version 失败（code=${String(r.status)}）` };
  return { ok: true, version: first };
}

function cleanupTmp() {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
  tmpDirs = [];
}

function handle(req) {
  const { id, op, params } = req;
  try {
    if (op === 'caps') {
      send({ id, ok: true, result: CAPS });
      return;
    }
    if (op === 'open') {
      if (!RAEA_BIN) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', '缺少 --raea-bin 参数'); return; }
      if (!isExecutableFile(RAEA_BIN)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'beiming-raea 可执行文件不存在或不可执行'); return; }
      send({ id, ok: true, result: { opened: true, sessionId: `raea-${process.pid}-${Date.now().toString(36)}`, binarySha256: sha256FileSync(RAEA_BIN) } });
      return;
    }
    if (op === 'probe') {
      const v = probeVersion();
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `probe 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { ok: true, version: v.version, executable: RAEA_BIN, frame: params?.frame ?? 0 } });
      return;
    }
    if (op === 'query') {
      const v = probeVersion();
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `query 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { version: v.version } });
      return;
    }
    if (op === 'render') {
      const entry = params?.entry ?? params?.scenePath ?? params?.opts?.entry ?? params?.opts?.scenePath;
      if (typeof entry !== 'string' || !entry.trim()) {
        failResult(id, 'CAPABILITY_UNSUPPORTED', 'RAEA render 需要场景输入（entry/scenePath），本桥接不支持无场景渲染');
        return;
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-raea-render-'));
      tmpDirs.push(tmpDir);
      const outFile = path.join(tmpDir, 'frame.json');
      const r = execRaea(['render', entry.trim(), '-o', outFile], { timeoutMs: 120_000 });
      if (r.error || r.status !== 0) {
        failResult(id, 'ENV_BACKEND_UNAVAILABLE', `beiming-raea render 失败（code=${String(r.status ?? r.error?.code ?? 'spawn')}）：${String(r.stderr ?? r.error?.message ?? '').trim().slice(0, 300)}`);
        return;
      }
      let data;
      try {
        data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      } catch (err) {
        failResult(id, 'INVALID_JSON', `render 输出不是可解析的像素 JSON：${err.message}`);
        return;
      }
      const wire = {
        frame: params?.frame ?? params?.opts?.frame ?? 0,
        width: data.width,
        height: data.height,
        colorSpace: data.colorSpace ?? (data.format === 'rgba8' ? 'srgb' : 'linear-rec709'),
        format: data.format,
        pixels: data.pixels,
      };
      if (data.aux !== undefined) wire.aux = data.aux;
      send({ id, ok: true, result: wire });
      return;
    }
    if (op === 'close') {
      cleanupTmp();
      send({ id, ok: true, result: { closed: true } });
      rl.close();
      process.exit(0);
      return;
    }
    failResult(id, 'INVALID_ARGUMENT', `未知 op：${String(op)}`);
  } catch (err) {
    failResult(id, 'INTERNAL_BUG', err?.message ?? String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    send({ id: null, ok: false, error: { code: 'INVALID_JSON', message: '请求行不是合法 JSON' } });
    return;
  }
  if (!req || typeof req !== 'object' || Array.isArray(req) || !Number.isFinite(req.id)) {
    send({ id: null, ok: false, error: { code: 'INVALID_VALUE', message: '请求必须是带数字 id 的对象' } });
    return;
  }
  handle(req);
});

// 宿主关闭 stdin（EPIPE/abort）时干净退出，绝不抛未捕获错误。
process.stdin.on('error', () => { cleanupTmp(); process.exit(0); });
process.on('SIGTERM', () => { cleanupTmp(); process.exit(0); });
process.on('SIGINT', () => { cleanupTmp(); process.exit(0); });
