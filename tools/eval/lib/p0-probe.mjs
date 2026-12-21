// P0 题库加载校验、WebGPU 真实 probe 客户端（经 render-cli mcp connect 隔离进程）与确定性自检/外部 Agent 评测驱动。
// 遵守 beiming/kernel/guard.mjs：不静态 import beiming/* 或 core/api/*，仅引 core/backends/webgpu/host.mjs（D23 放行）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { probeOffscreenGpu } from '../../../core/backends/webgpu/host.mjs';
import { contractError, envError, usageError } from './cli.mjs';
import { readJson, readJsonIfExists, writeJson } from './files.mjs';
import { evaluateTaskDefects, summarizeTrackA } from './p0-score.mjs';
import { toPosix } from './paths.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const P0_ROOT = path.join(REPO_ROOT, 'evals/p0');
export const P0_BANK_FILE = path.join(P0_ROOT, 'tasks.json');
const RENDER_CLI = path.join(REPO_ROOT, 'beiming', 'api', 'render-cli.mjs');

const META_TOKEN_LIMIT = 400;
const META_CHAR_LIMIT = 1400;

export function estimateMetaTokens(obj) {
  const text = JSON.stringify(obj ?? {});
  return {
    chars: text.length,
    tokens: Math.ceil(Buffer.byteLength(text, 'utf8') / 3.5),
  };
}

export function loadP0Bank(bankFile = P0_BANK_FILE) {
  return readJson(bankFile, 'P0 题库配置');
}

export function validateP0Bank(bank, rootDir = P0_ROOT) {
  const errors = [];
  if (!bank || typeof bank !== 'object') return { ok: false, errors: ['tasks.json 必须是 JSON 对象'] };
  if (bank.schemaVersion !== 1) errors.push(`schemaVersion 必须为 1，收到 ${bank.schemaVersion}`);
  if (bank.styleAgnostic !== true) errors.push('P0 题库必须显式声明 styleAgnostic: true');
  if (/films\//.test(JSON.stringify(bank))) errors.push('P0 题库禁止引用 films/ 中的固定画风旧片');
  if (!Array.isArray(bank.tasks) || bank.tasks.length !== 5) {
    errors.push(`tasks 必须正好包含 5 道通用微基线题，当前为 ${bank.tasks?.length ?? 0}`);
    return { ok: false, errors };
  }
  const seen = new Set();
  for (const t of bank.tasks) {
    if (!t?.id || typeof t.id !== 'string') { errors.push('存在缺少 id 的题目'); continue; }
    if (seen.has(t.id)) errors.push(`题目 id 重复：${t.id}`);
    seen.add(t.id);
    if (!t.slug || !t.title) errors.push(`${t.id} 缺少 slug 或 title`);
    if (!Array.isArray(t.resolution) || t.resolution.length !== 2 || !t.resolution.every((n) => Number.isInteger(n) && n >= 64)) {
      errors.push(`${t.id} 的 resolution 必须是 [w, h] 正整数`);
    }
    if (!Number.isInteger(t.frames) || t.frames < 1) errors.push(`${t.id} 的 frames 必须是正整数`);
    if (!Array.isArray(t.checkFrames) || !t.checkFrames.length || !t.checkFrames.every((f) => Number.isInteger(f) && f >= 0 && f < t.frames)) {
      errors.push(`${t.id} 的 checkFrames 必须落在 [0, frames)`);
    }
    for (const key of ['promptFile', 'starterScene', 'referenceScene']) {
      if (typeof t[key] !== 'string' || !t[key]) errors.push(`${t.id} 缺少 ${key}`);
      else if (!fs.existsSync(path.join(rootDir, t[key]))) errors.push(`${t.id} 的 ${key} 不存在：${t[key]}`);
    }
    if (!Array.isArray(t.expectedInitialDefects) || !t.expectedInitialDefects.length) {
      errors.push(`${t.id} 缺少 expectedInitialDefects`);
    }
    if (!Array.isArray(t.forbiddenDefects) || !t.forbiddenDefects.length) {
      errors.push(`${t.id} 缺少 forbiddenDefects`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function selectTasks(bank, taskIds) {
  if (!taskIds || !taskIds.length) return bank.tasks;
  const byId = new Map(bank.tasks.map((t) => [t.id, t]));
  const picked = [];
  for (const id of taskIds) {
    const t = byId.get(id);
    if (!t) throw usageError(`题库中没有题目「${id}」`, `可选题号：${bank.tasks.map((x) => x.id).join('、')}`);
    picked.push(t);
  }
  return picked;
}

/** 启动独立隔离的 render-cli mcp connect 子进程，经真实 createV4Runtime 执行 compile + probe。 */
export async function createMcpProbeClient({ timeoutMs = 60_000 } = {}) {
  const gpu = await probeOffscreenGpu();
  if (!gpu.available) {
    throw envError('env.webgpu-unavailable', `离屏 WebGPU 不可用：${gpu.reason ?? '未检测到适配器'}`, '确认本机 Dawn/WebGPU 环境正常后再跑 check/run');
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-p0-mcp-'));
  try { fs.chmodSync(dataDir, 0o700); } catch { /* Windows 忽略 */ }

  const child = spawn(process.execPath, [RENDER_CLI, 'mcp', 'connect', '--data-dir', dataDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, BEIMING_HOME: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 0;
  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  let closed = false;

  const failAll = (err) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };

  child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop();
    for (const raw of lines) {
      const s = raw.trim();
      if (!s) continue;
      let msg;
      try { msg = JSON.parse(s); } catch { continue; }
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`MCP 错误 ${msg.error.code}: ${msg.error.message}`));
      else entry.resolve(msg.result);
    }
  });
  child.once('error', (err) => { closed = true; failAll(err); });
  child.once('close', (code) => {
    closed = true;
    if (pending.size) failAll(new Error(`render-cli mcp connect 提前退出（exit ${code}）：${stderrBuf.trim().slice(0, 300)}`));
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('MCP 子进程已关闭'));
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP 请求 ${method} 超时（${timeoutMs}ms）；stderr=${stderrBuf.trim().slice(0, 200)}`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const callTool = async (name, args) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const text = res?.content?.[0]?.text ?? '{}';
    const parsed = JSON.parse(text);
    if (res?.isError || parsed?.ok === false) {
      const msg = parsed?.error?.message ?? parsed?.errors?.[0]?.message ?? text.slice(0, 200);
      throw new Error(`MCP 工具 ${name} 失败：${msg}`);
    }
    return parsed;
  };

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'beiming-p0', version: '1.0.0' } });

  async function probeSceneFile({ filmId, sceneFile, task, maxWidth }) {
    const spec = {
      irVersion: '1.0',
      seed: 0,
      output: { size: task.resolution, fps: task.fps, frames: task.frames },
      shots: [{ id: 's01', in: 0, out: task.frames, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
    };
    await callTool('compile', { op: 'open', id: filmId, spec });
    const filmDir = path.join(dataDir, 'films', filmId);
    fs.copyFileSync(sceneFile, path.join(filmDir, 's01.mjs'));
    const responses = [];
    for (const frame of task.checkFrames) {
      const resp = await callTool('probe', {
        filmId,
        shotId: 's01',
        frame,
        maxWidth: maxWidth ?? task.resolution[0],
      });
      responses.push(resp);
    }
    return responses;
  }

  async function close() {
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    await new Promise((resolve) => {
      if (closed) return resolve();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 尽力 */ } resolve(); }, 5000);
      t.unref?.();
      child.once('close', () => { clearTimeout(t); resolve(); });
    });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }

  return { dataDir, callTool, probeSceneFile, close };
}

/** 零大模型成本确定性自检：实跑 WebGPU probe，验证坏场景 100% 抓出预期缺陷、好场景 100% 清零。 */
export async function runDeterministicCheck({ taskIds, maxWidth, log = () => {} } = {}) {
  const bank = loadP0Bank();
  const v = validateP0Bank(bank);
  if (!v.ok) throw contractError('bank-invalid', `P0 题库校验失败：${v.errors.join('；')}`);
  const tasks = selectTasks(bank, taskIds);

  const client = await createMcpProbeClient();
  const startedAll = performance.now();
  const results = [];
  try {
    for (const task of tasks) {
      const t0 = performance.now();
      const idSlug = task.id.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      log(`[check] ${task.id} (${task.slug}) 坏场景 vs 好场景实跑 WebGPU probe...`);

      const badProbes = await client.probeSceneFile({
        filmId: `${idSlug}_bad`,
        sceneFile: path.join(P0_ROOT, task.starterScene),
        task,
        maxWidth,
      });
      const goodProbes = await client.probeSceneFile({
        filmId: `${idSlug}_good`,
        sceneFile: path.join(P0_ROOT, task.referenceScene),
        task,
        maxWidth,
      });

      const badEval = evaluateTaskDefects(badProbes, task);
      const goodEval = evaluateTaskDefects(goodProbes, task);
      const missingInitialDefects = task.expectedInitialDefects.filter((d) => !badEval.detectedDefects.includes(d));
      const budgetIssues = [];
      for (const [label, probes] of [['bad', badProbes], ['good', goodProbes]]) {
        for (const p of probes) {
          const m = estimateMetaTokens(p.meta);
          if (m.tokens > META_TOKEN_LIMIT || m.chars > META_CHAR_LIMIT) {
            budgetIssues.push({ variant: label, frame: p.frame, tokens: m.tokens, chars: m.chars });
          }
        }
      }

      const badCaught = missingInitialDefects.length === 0;
      const goodCleared = goodEval.allCleared;
      const ok = badCaught && goodCleared && budgetIssues.length === 0;
      results.push({
        taskId: task.id,
        slug: task.slug,
        title: task.title,
        ok,
        badCaught,
        expectedInitialDefects: task.expectedInitialDefects,
        badDetectedDefects: badEval.detectedDefects,
        missingInitialDefects,
        goodCleared,
        goodRemainingDefects: goodEval.remainingDefects,
        goodThresholdViolations: goodEval.thresholdViolations,
        budgetIssues,
        wallMs: Math.round(performance.now() - t0),
      });
    }
  } finally {
    await client.close();
  }

  const allOk = results.every((r) => r.ok);
  return {
    ok: allOk,
    totalTasks: results.length,
    passedTasks: results.filter((r) => r.ok).length,
    wallMs: Math.round(performance.now() - startedAll),
    results,
  };
}

function saveDataUrlPng(dataUrl, destPath) {
  const raw = String(dataUrl ?? '');
  const idx = raw.indexOf(',');
  if (idx === -1) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, Buffer.from(raw.slice(idx + 1), 'base64'));
  return true;
}

export function parseStdoutMetrics(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return null;
  const extract = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj)) {
      for (let i = obj.length - 1; i >= 0; i--) {
        const hit = extract(obj[i]);
        if (hit) return hit;
      }
      return null;
    }
    if (obj.p0Metrics && typeof obj.p0Metrics === 'object') return obj.p0Metrics;
    // 兼容 Claude Code `--output-format json`（单对象或事件数组尾元素）
    if (obj.type === 'result' && (Number.isInteger(obj.num_turns) || obj.usage)) {
      const u = obj.usage ?? {};
      const input = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
      const output = Number(u.output_tokens) || 0;
      return {
        turns: Number.isInteger(obj.num_turns) ? obj.num_turns : null,
        tokens: input + output > 0
          ? {
            input,
            output,
            cacheCreation: Number(u.cache_creation_input_tokens) || 0,
            cacheRead: Number(u.cache_read_input_tokens) || 0,
            total: input + output,
          }
          : null,
        costUsd: typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd) ? Number(obj.total_cost_usd.toFixed(6)) : null,
        model: obj.modelUsage && typeof obj.modelUsage === 'object' ? Object.keys(obj.modelUsage)[0] ?? null : null,
      };
    }
    return null;
  };
  try {
    const whole = extract(JSON.parse(raw));
    if (whole) return whole;
  } catch { /* 非单段 JSON，按行扫描 */ }
  for (const line of raw.split(/\r?\n/).reverse()) {
    const s = line.trim();
    if (!s.startsWith('{') && !s.startsWith('[')) continue;
    try {
      const found = extract(JSON.parse(s));
      if (found) return found;
    } catch { /* 忽略非 JSON 行 */ }
  }
  return null;
}

function countProbeLog(workspace) {
  const file = path.join(workspace, '.p0-probe-log.jsonl');
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  return lines.length;
}

/** 面向被测 Agent 的单场景试渲命令：treatment 返回完整 P1 meta，baseline 退回 P1 之前无空间体检占位。 */
export async function runSingleSceneProbe({ sceneFile, taskId, arm = 'treatment', outDir = null, maxWidth } = {}) {
  if (!sceneFile) throw usageError('probe 必须提供 --scene <场景模块.mjs>');
  const absScene = path.resolve(sceneFile);
  if (!fs.existsSync(absScene)) throw usageError(`找不到场景文件：${sceneFile}`);
  const bank = loadP0Bank();
  const [task] = selectTasks(bank, taskId ? [taskId] : ['P0-1']);
  const client = await createMcpProbeClient();
  const frames = [];
  try {
    const filmId = `probe_${task.id.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const responses = await client.probeSceneFile({ filmId, sceneFile: absScene, task, maxWidth });
    for (const resp of responses) {
      let pngPath = null;
      if (outDir) {
        const dest = path.resolve(outDir, `f${String(resp.frame).padStart(4, '0')}.png`);
        if (saveDataUrlPng(resp.preview?.dataUrl, dest)) pngPath = toPosix(dest);
      }
      const preview = {
        width: resp.preview?.width ?? null,
        height: resp.preview?.height ?? null,
        flat: Boolean(resp.preview?.flat),
        ...(pngPath ? { png: pngPath } : {}),
      };
      const meta = arm === 'baseline'
        ? { format: 'meta/0.1', rev: 1, transient: true, diskWrites: 0 }
        : resp.meta;
      frames.push({ frame: resp.frame, preview, meta });
    }
  } finally {
    await client.close();
  }
  try {
    const logPath = path.join(path.dirname(absScene), '.p0-probe-log.jsonl');
    fs.appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), taskId: task.id, arm, frames: frames.length })}\n`);
  } catch { /* 只读目录时忽略 */ }
  return { taskId: task.id, arm, frames };
}

/** 回收整棵进程树；platform 与 spawn 依赖可注入，便于非 Windows 宿主覆盖 taskkill 分支。 */
export function reapProcessTree(child, { platform = process.platform, spawnSync: run = spawnSync } = {}) {
  if (!child?.pid) return;
  if (platform === 'win32') {
    try {
      const res = run('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10_000,
      });
      if (res.error || (res.status !== 0 && res.status !== 128)) {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
    } catch {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (err) {
    if (err?.code !== 'ESRCH') {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
  }
}

export function runExternalAgent(cmdTemplate, ctx, timeoutMs = 180_000) {
  const expanded = cmdTemplate
    .replaceAll('{workspace}', ctx.workspace)
    .replaceAll('{promptFile}', ctx.promptFile)
    .replaceAll('{taskId}', ctx.taskId)
    .replaceAll('{seed}', String(ctx.seed))
    .replaceAll('{arm}', ctx.arm)
    .replaceAll('{maxTurns}', String(ctx.maxTurns))
    .replaceAll('{outDir}', ctx.runDir);
  const env = {
    ...process.env,
    BEIMING_P0_WORKSPACE: ctx.workspace,
    BEIMING_P0_PROMPT: ctx.promptFile,
    BEIMING_P0_TASK: ctx.taskId,
    BEIMING_P0_SEED: String(ctx.seed),
    BEIMING_P0_ARM: ctx.arm,
    BEIMING_P0_MAX_TURNS: String(ctx.maxTurns),
    BEIMING_P0_OUT: ctx.runDir,
  };
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(expanded, {
      cwd: ctx.workspace,
      env,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: exitCode ?? 1, timedOut, wallMs: Math.round(performance.now() - t0), stdout, stderr });
    };
    const timer = setTimeout(() => { timedOut = true; reapProcessTree(child); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.once('error', (err) => { stderr += String(err?.message || err); finish(1); });
    child.once('close', finish);
  });
}

/** 运行 P0 单臂闭环评测（支持外部 --agent-cmd 或零模型成本 --mode starter|reference 冒烟）。 */
export async function runP0Benchmark({
  outDir, taskIds, seeds = 1, arm = 'treatment', agentCmd = null, mode = null, maxTurns = 8, maxWidth, timeoutSec = 180, log = () => {},
} = {}) {
  if (!outDir) throw usageError('run 需要指定 --out <目录>');
  if (!agentCmd && !mode) {
    throw usageError('请提供 --agent-cmd "<命令>"（或使用 --mode starter|reference 进行零大模型成本流水线冒烟）');
  }
  const bank = loadP0Bank();
  const v = validateP0Bank(bank);
  if (!v.ok) throw contractError('bank-invalid', `P0 题库校验失败：${v.errors.join('；')}`);
  const tasks = selectTasks(bank, taskIds);
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  const p0CliPath = path.join(REPO_ROOT, 'tools', 'eval', 'p0.mjs');

  // 无外部 Agent 时复用单个 MCP GPU 进程；有外部 Agent 时按次启停，避免与 Agent 内部调用 probe 争抢 GPU 设备
  let sharedClient = agentCmd ? null : await createMcpProbeClient();
  const runRecords = [];
  try {
    for (const task of tasks) {
      const promptBody = fs.readFileSync(path.join(P0_ROOT, task.promptFile), 'utf8');
      const probeCmd = `node ${p0CliPath} probe --scene ./s01.mjs --task ${task.id} --arm ${arm} --out-dir ./previews --json`;
      const armGuide = arm === 'baseline'
        ? `\n## 实验分组与工具约束（baseline 无空间体检对照组）\n- 只允许读取和修改当前目录内的 \`./s01.mjs\`，禁止读取或访问当前目录之外的任何源码/题库文件。\n- 运行以下命令渲染当前画面并保存到 \`./previews/\`（返回仅含基础像素尺寸与是否纯色，不含空间体检数据；可用 Read 查看 PNG）：\n  \`${probeCmd}\`\n`
        : `\n## 实验分组与工具约束（treatment P1 体检增强组）\n- 只允许读取和修改当前目录内的 \`./s01.mjs\`，禁止读取或访问当前目录之外的任何源码/题库文件。\n- 运行以下命令执行 WebGPU 试渲并获取完整 P1 像素+空间体检反馈（含 \`stats\` / \`entities\` / \`margins\` / \`visible\` / \`fgBgLumaContrast\` / \`warnings\`）与预览图：\n  \`${probeCmd}\`\n`;

      for (let seed = 1; seed <= seeds; seed++) {
        const runDir = path.join(absOut, task.id, `seed-${seed}`);
        const workspace = path.join(runDir, 'workspace');
        fs.mkdirSync(workspace, { recursive: true });
        const sceneDest = path.join(workspace, 's01.mjs');
        const starterSrc = path.join(P0_ROOT, task.starterScene);
        const refSrc = path.join(P0_ROOT, task.referenceScene);
        fs.copyFileSync(mode === 'reference' && !agentCmd ? refSrc : starterSrc, sceneDest);

        const promptPath = path.join(workspace, 'TASK.md');
        fs.writeFileSync(promptPath, `${promptBody}${armGuide}`);
        writeJson(path.join(workspace, 'film.json'), {
          irVersion: '1.0',
          seed,
          output: { size: task.resolution, fps: task.fps, frames: task.frames },
          shots: [{ id: 's01', in: 0, out: task.frames, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
        });

        let agentRes = { exitCode: 0, timedOut: false, wallMs: 0, stdout: '', stderr: '' };
        let reported = null;
        if (agentCmd) {
          log(`[run] ${arm} ${task.id} seed-${seed} 启动外部 Agent...`);
          agentRes = await runExternalAgent(
            agentCmd,
            { workspace, promptFile: promptPath, taskId: task.id, seed, arm, maxTurns, runDir },
            Math.max(10, timeoutSec) * 1000,
          );
          fs.writeFileSync(path.join(runDir, 'agent.stdout.log'), agentRes.stdout);
          fs.writeFileSync(path.join(runDir, 'agent.stderr.log'), agentRes.stderr);
          reported = readJsonIfExists(path.join(workspace, 'agent-metrics.json')) ?? parseStdoutMetrics(agentRes.stdout);
        }

        const probeStart = performance.now();
        const filmId = `p0_${task.id.toLowerCase().replace(/[^a-z0-9]/g, '')}_s${seed}`;
        const localClient = sharedClient ?? await createMcpProbeClient();
        let probes;
        try {
          probes = await localClient.probeSceneFile({ filmId, sceneFile: sceneDest, task, maxWidth });
        } finally {
          if (!sharedClient) await localClient.close();
        }
        const probeMs = Math.round(performance.now() - probeStart);
        const evaluation = evaluateTaskDefects(probes, task);

        const primaryProbe = probes[probes.length - 1] ?? probes[0];
        const frameFile = 'frame.png';
        saveDataUrlPng(primaryProbe?.preview?.dataUrl, path.join(runDir, frameFile));
        const loggedProbes = countProbeLog(workspace);

        const metrics = {
          turns: Number.isInteger(reported?.turns) ? reported.turns : 1,
          probeCalls: Number.isInteger(reported?.probeCalls)
            ? reported.probeCalls
            : (loggedProbes !== null ? loggedProbes : (agentCmd ? 0 : probes.length)),
          wallMs: agentCmd ? agentRes.wallMs : probeMs,
          tokens: reported?.tokens ?? null,
          costUsd: typeof reported?.costUsd === 'number' ? reported.costUsd : null,
          agentExitCode: agentRes.exitCode,
          timedOut: agentRes.timedOut,
        };
        const record = {
          schemaVersion: 1,
          taskId: task.id,
          taskTitle: task.title,
          slug: task.slug,
          seed,
          arm,
          mode: agentCmd ? 'agent' : mode,
          frameFile,
          machine: {
            allCleared: evaluation.allCleared,
            defectsCleared: evaluation.defectsCleared,
            remainingDefects: evaluation.remainingDefects,
            defectCount: evaluation.defectCount,
            thresholdViolations: evaluation.thresholdViolations,
            defectClearRate: evaluation.defectClearRate,
            trackAScore: evaluation.trackAScore,
          },
          metrics,
        };
        writeJson(path.join(runDir, 'result.json'), record);
        runRecords.push({ taskId: task.id, seed, evaluation, metrics });
      }
    }
  } finally {
    if (sharedClient) await sharedClient.close();
  }

  const trackA = summarizeTrackA(runRecords);
  const armSummary = {
    schemaVersion: 1,
    arm,
    mode: agentCmd ? 'agent' : mode,
    seeds,
    tasks: tasks.map((t) => t.id),
    trackA,
  };
  writeJson(path.join(absOut, 'arm.json'), armSummary);
  return { outDir: toPosix(absOut), summary: armSummary };
}
