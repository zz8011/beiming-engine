// 后台任务测试用的可暂停计数器、失败任务和取消等待。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { exec } from '../../../tools/film/lib/proc.mjs';

export async function count({ args, attempt, signal, jobDir, emit, checkpoint }) {
  for (let step = (checkpoint.get()?.step ?? 0) + 1; step <= args.n; step++) {
    checkpoint.set({ step });
    emit('step', { step });
    if (attempt === 1 && step === args.pauseAt) {
      while (!fs.existsSync(path.join(jobDir, 'continue'))) await sleep(25, undefined, { signal });
    }
    if (attempt === 1 && step === args.failAt) throw new Error('计数中断');
  }
  return { count: args.n };
}

export function fail() { throw new Error('任务主动报错'); }

export async function waitForCancel({ signal, emit }) {
  emit('ready', null);
  await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  return null;
}

export async function ignoreCancel({ emit }) {
  emit('ready', null);
  await new Promise(() => {});
}

export function flood({ args, emit }) {
  for (let i = 0; i < args.n; i++) emit('item', args.data ?? i);
  return args.n;
}

// 第一次同步占住事件循环：心跳停了、进程还在。续跑的那一次直接返回。
export function hang({ attempt, emit }) {
  if (attempt > 1) return { resumed: true };
  emit('ready', null);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
}

// 一个把自己的进程号写进文件、之后不会自己退出的进程。
const STAY = 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)';
async function pidFrom(file) {
  for (;;) {
    try { return Number(fs.readFileSync(file, 'utf8')) || await sleep(25); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    await sleep(25);
  }
}

// 起一个不会自己退出的子进程，报出它的进程号，然后失败。
export async function orphan({ jobDir, emit }) {
  const file = path.join(jobDir, 'child.pid');
  exec(process.execPath, ['-e', STAY, file], { quiet: true }).catch(() => {});
  emit('child', { pid: await pidFrom(file) });
  throw new Error('留下子进程后失败');
}

// 同上，但这个子进程不理会结束信号：收尾要等宽限期过了才能强行结束它。
export async function stubborn({ jobDir, emit }) {
  const file = path.join(jobDir, 'child.pid');
  spawn(process.execPath, ['-e', `process.on("SIGTERM", () => {}); ${STAY}`, file], { stdio: 'ignore' });
  emit('child', { pid: await pidFrom(file) });
  throw new Error('留下子进程后失败');
}

// 起一个中间进程，它再起一个不会自己退出的进程后立刻退出：留下的那个已经没有父进程可循，只剩同一个进程组。
export async function adopted({ jobDir }) {
  const file = path.join(jobDir, 'child.pid');
  const middle = 'require("child_process").spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "ignore" }).unref()';
  await new Promise((resolve, reject) => spawn(process.execPath, ['-e', middle, STAY, file], { stdio: 'ignore' }).once('error', reject).once('exit', resolve));
  return { pid: await pidFrom(file) };
}

// 每步之间停一下，等用例放行：用例趁停着的时候动任务目录里的文件。
export async function stepped({ args, jobDir, signal, emit, checkpoint }) {
  for (let step = 1; step <= args.n; step++) {
    emit('step', { step });
    checkpoint.set({ step });
    while (!fs.existsSync(path.join(jobDir, `go${step}`))) await sleep(25, undefined, { signal });
  }
  return { count: args.n };
}
