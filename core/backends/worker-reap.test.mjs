// 北冥引擎 · IPC worker 进程树回收器单测：幂等复用在途回收、组级升级清剿免疫 SIGTERM 的孙进程与 reapAll 排空。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createChildReaper, processGroupAlive } from './worker-reap.mjs';

const IS_WIN = process.platform === 'win32';

function spawnLineReady(script) {
  const child = spawn(
    process.execPath,
    ['-e', script],
    IS_WIN ? { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true } : { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  const ready = new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const nl = buf.indexOf('\n');
      if (nl >= 0) resolve(buf.slice(0, nl).trim());
    });
    child.once('error', reject);
    child.once('exit', (code, sig) => reject(new Error(`提前退出 code=${code} sig=${sig}`)));
  });
  return { child, ready };
}

test('createChildReaper: 并发 killAndReap 复用同一在途 Promise 且落定后幂等', async () => {
  const reaper = createChildReaper({ graceMs: 60 });
  const { child, ready } = spawnLineReady('console.log("READY"); setInterval(() => {}, 1000);');
  reaper.track(child);
  assert.equal(await ready, 'READY');
  assert.equal(reaper.activeChildren.has(child), true);
  const p1 = reaper.killAndReap(child);
  const p2 = reaper.killAndReap(child);
  assert.equal(p1, p2);
  await p1;
  assert.equal(reaper.activeChildren.has(child), false);
  // 已落定再次回收直接返回，不再误杀复用 pid
  await reaper.killAndReap(child);
  await reaper.reapAll();
});

test('createChildReaper: POSIX leader 先退出时保留组级升级定时器清剿免疫 SIGTERM 的孙进程', { skip: IS_WIN }, async () => {
  const reaper = createChildReaper({ graceMs: 80 });
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); console.log('GC=' + process.pid); setInterval(() => {}, 1000);\"], { stdio: ['ignore', 'pipe', 'ignore'] });",
    "g.stdout.on('data', (d) => { const m = /GC=(\\d+)/.exec(String(d)); if (m) { console.log(m[1]); } });",
    "process.on('SIGTERM', () => process.exit(0));",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const { child, ready } = spawnLineReady(script);
  reaper.track(child);
  const gcPid = Number(await ready);
  assert.ok(Number.isInteger(gcPid) && gcPid > 0, `应拿到孙进程 PID，实际 ${gcPid}`);

  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(gcPid), true);

  // 触发一次后台回收，再立即调用 reapAll 验证其会等待在途组级升级定时器落定
  void reaper.killAndReap(child);
  await reaper.reapAll();

  // 短暂轮询等待内核释放已收到 SIGKILL 的孙进程
  let gone = false;
  for (let i = 0; i < 40; i++) {
    if (!alive(gcPid) && !processGroupAlive(child.pid)) { gone = true; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(gone, true, `免疫 SIGTERM 的孙进程 ${gcPid} 应在组级升级 SIGKILL 后退出`);
});

test('createChildReaper: null / 未追踪子进程安全忽略', async () => {
  const reaper = createChildReaper();
  reaper.track(null);
  reaper.untrack(null);
  await reaper.killAndReap(null);
  await reaper.reapAll();
});
