// 多机远程作业派发协议（A7 → A18）：
// - planRemoteDispatch：校验机器名、完整 40 位提交号、命令参数数组与安全相对取回路径，生成无 shell 拼接的 CLI 参数数组；
// - verifyRemoteArtifacts：按清单逐件在磁盘上重算字节数与 SHA-256，经 lstat + realpathSync + O_NOFOLLOW 拦截符号链接与越界路径；
// - dispatchRemoteJob：调用注入的 runner 或显式传入的 cliPath 子进程，解析结果信封与运行记录，验签并返回适配 queue.mjs 结算与 ledger.jsonl 的结构化结果；
// - createRemoteJobHandler：生成可挂载到 loadQueue(dir, { handlers: { remote } }) 的异步执行器。
// 架构边界：本模块不导入 beiming/ 目录之外的任何仓库模块，远端 CLI 路径或 runner 由宿主显式注入。
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { isPlainObject, mergeUsage } from './ledger.mjs';
import { forgetOwnedProcess, registerOwnedProcess, signalOwnedProcess } from './workspace.mjs';

const PROTOCOL = 'remote-dispatch/0.1';
const MACHINE_LABEL = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const COMMIT_SHA = /^[a-f0-9]{40}$/;
const RUN_ID = /^\d{8}-\d{6}-[a-f0-9]{7}-[a-f0-9]{4}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const KIND_LABEL = /^[a-zA-Z0-9_.-]{1,64}$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const CONTROL = /\p{Cc}/u;
const LEDGER_TIERS = new Set(['fable', 'opus', 'sonnet', 'haiku', 'other']);
const MAX_STDOUT_CHARS = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 2 * 1024 * 1024;
const KILL_GRACE_MS = 300;
// 停下之后给执行器回报用量的时间：命令行收到中断要经 SSH 通知工作站、等运行记录写完再取回本机，要几秒到十几秒。
export const REPORT_GRACE_MS = 30_000;
// 命令行正常退出后等管道关闭的上限（重负载下读完缓冲要时间）；到点还没关就主动销毁，留下的后代不再拖住派发。
const PIPE_DRAIN_MS = 5_000;

function codedError(code, message, details = {}, ErrorCtor = Error) {
  return Object.assign(new ErrorCtor(message), { code }, details);
}

function badArgument(message) {
  return codedError('usage.bad-argument', message, {}, TypeError);
}

function badPath(message) {
  return codedError('contract.bad-path', message);
}

function checkPlainString(value, name) {
  if (typeof value !== 'string' || !value || value.includes('\0') || CONTROL.test(value)) {
    throw badArgument(`${name} 必须是不含控制字符的非空字符串。`);
  }
  return value;
}

function checkBoolean(value, name) {
  if (typeof value !== 'boolean') throw badArgument(`${name} 必须是布尔值。`);
  return value;
}

function isSafeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || CONTROL.test(value)) return false;
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return value.split('/').every(segment =>
    segment &&
    segment !== '.' &&
    segment !== '..' &&
    !/[<>:"\\|?*]/.test(segment) &&
    segment === segment.trim() &&
    !segment.endsWith('.') &&
    !RESERVED.test(segment));
}

function isValidRunIdForCommit(runId, sha) {
  return typeof runId === 'string' && RUN_ID.test(runId) && runId.split('-')[2] === sha.slice(0, 7);
}

function checkCommandArgv(command) {
  if (!Array.isArray(command) || Object.getPrototypeOf(command) !== Array.prototype || command.length === 0) {
    throw badArgument('command 必须是非空字符串数组。');
  }
  const out = [];
  for (let i = 0; i < command.length; i += 1) {
    if (!Object.hasOwn(command, i)) throw badArgument('command 不得包含空洞。');
    const arg = command[i];
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw badArgument(`command[${i}] 必须是不含 NUL 字节的字符串。`);
    }
    if (i === 0 && arg.length === 0) throw badArgument('command[0] 不能为空字符串。');
    out.push(arg);
  }
  return out;
}

function checkFetchList(fetch) {
  if (fetch === undefined) return [];
  if (!Array.isArray(fetch) || Object.getPrototypeOf(fetch) !== Array.prototype) {
    throw badArgument('fetch 必须是相对路径字符串数组。');
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < fetch.length; i += 1) {
    if (!Object.hasOwn(fetch, i)) throw badPath('fetch 不得包含空洞。');
    const rel = fetch[i];
    if (!isSafeRelativePath(rel)) {
      throw badPath(`fetch[${i}] 不是安全的相对路径：${typeof rel === 'string' ? rel : String(rel)}`);
    }
    const key = rel.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw badPath(`fetch 路径重复或大小写冲突：${rel}`);
    seen.add(key);
    out.push(rel);
  }
  return out;
}

function pushOption(args, flag, value) {
  if (value.startsWith('-')) args.push(`${flag}=${value}`);
  else args.push(flag, value);
}

/**
 * 校验远程派发规格并构建无 shell 拼接的 CLI 参数数组。
 */
export function planRemoteDispatch(spec) {
  if (!isPlainObject(spec)) throw badArgument('远程派发规格必须是普通对象。');
  const {
    machine,
    commit,
    command,
    fetch,
    dest,
    setup = true,
    wait,
    keep = false,
    allowDirty = false,
    machinesFile,
    transport,
    ssh,
    shell,
    root,
    cliPath,
  } = spec;

  if (typeof machine !== 'string' || !MACHINE_LABEL.test(machine) || machine.endsWith('.') || RESERVED.test(machine)) {
    throw badArgument('machine 必须是 1–64 字符的 ASCII 机器标识，不得以连字符开头、不得以点结尾且不得为系统保留名。');
  }
  if (typeof commit !== 'string' || !COMMIT_SHA.test(commit)) {
    throw badArgument('commit 必须是 40 位小写十六进制 Git 提交号。');
  }
  const argv = checkCommandArgv(command);
  const fetchList = checkFetchList(fetch);
  checkBoolean(setup, 'setup');
  checkBoolean(keep, 'keep');
  checkBoolean(allowDirty, 'allowDirty');

  let waitSeconds;
  if (wait !== undefined) {
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
      throw badArgument('wait 必须是不小于 0 的有限秒数。');
    }
    waitSeconds = wait;
  }

  if (dest !== undefined) checkPlainString(dest, 'dest');
  if (machinesFile !== undefined) checkPlainString(machinesFile, 'machinesFile');
  if (transport !== undefined && transport !== 'ssh' && transport !== 'local') {
    throw badArgument('transport 只能是 ssh 或 local。');
  }
  if (ssh !== undefined) {
    checkPlainString(ssh, 'ssh');
    if (ssh.startsWith('-') || /\s/.test(ssh)) {
      throw badArgument('ssh 目标不得以连字符开头或包含空白字符。');
    }
  }
  if (shell !== undefined && shell !== 'posix' && shell !== 'powershell') {
    throw badArgument('shell 只能是 posix 或 powershell。');
  }
  if (root !== undefined) checkPlainString(root, 'root');
  if (cliPath !== undefined) checkPlainString(cliPath, 'cliPath');

  const args = ['run', machine, '--commit', commit, '--json'];
  if (!setup) args.push('--no-setup');
  if (allowDirty) args.push('--allow-dirty');
  if (waitSeconds !== undefined) args.push('--wait', String(waitSeconds));
  if (keep) args.push('--keep');
  if (dest !== undefined) pushOption(args, '--dest', dest);
  if (machinesFile !== undefined) pushOption(args, '--machines', machinesFile);
  if (transport !== undefined) args.push('--transport', transport);
  if (ssh !== undefined) pushOption(args, '--ssh', ssh);
  if (shell !== undefined) args.push('--shell', shell);
  if (root !== undefined) pushOption(args, '--root', root);
  for (const rel of fetchList) pushOption(args, '--fetch', rel);
  args.push('--', ...argv);

  return Object.freeze({
    protocol: PROTOCOL,
    machine,
    commit,
    ...(spec.epoch !== undefined && { epoch: spec.epoch }),
    ...(spec.leaseEpoch !== undefined && { leaseEpoch: spec.leaseEpoch }),
    ...(spec.fencingToken !== undefined && { fencingToken: spec.fencingToken }),
    command: Object.freeze(argv),
    fetch: Object.freeze(fetchList),
    dest: dest ?? null,
    setup,
    wait: waitSeconds ?? 0,
    keep,
    allowDirty,
    cliPath: cliPath ?? null,
    args: Object.freeze(args),
  });
}

function hashRegularFileNoFollow(resolvedRoot, relative) {
  const segments = relative.split('/');
  let current = resolvedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return { error: { code: 'missing', message: `产物文件不存在：${relative}` } };
    if (stat.isSymbolicLink()) return { error: { code: 'symlink', message: `产物路径经过符号链接：${relative}` } };
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(current);
  } catch {
    return { error: { code: 'unreadable', message: `无法解析产物真实路径：${relative}` } };
  }
  if (realTarget !== current || !realTarget.startsWith(resolvedRoot + path.sep)) {
    return { error: { code: 'escape', message: `产物真实路径越出取回根目录：${relative}` } };
  }

  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(current, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ELOOP') return { error: { code: 'symlink', message: `产物是符号链接：${relative}` } };
    if (error.code === 'ENOENT') return { error: { code: 'missing', message: `产物文件不存在：${relative}` } };
    return { error: { code: 'unreadable', message: `无法打开产物文件（${error.code || error.message}）：${relative}` } };
  }
  try {
    const fstat = fs.fstatSync(fd, { bigint: true });
    if (!fstat.isFile()) return { error: { code: 'not-file', message: `产物不是普通文件：${relative}` } };
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    const after = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!after || after.isSymbolicLink() || after.dev !== fstat.dev || after.ino !== fstat.ino) {
      return { error: { code: 'changed-during-read', message: `核验期间产物路径被替换：${relative}` } };
    }
    return { size, sha256: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

function validateFetchedCrossCheck(manifest, fileFactsByPath, problems) {
  if (manifest.fetched === undefined) return;
  if (!Array.isArray(manifest.fetched) || !Array.isArray(manifest.files) || manifest.fetched.length !== manifest.files.length) {
    problems.push({ path: '.', code: 'fetched-mismatch', message: 'manifest.fetched 与 manifest.files 数量或类型不符。' });
    return;
  }
  const fetchedMap = new Map();
  let syntaxOk = true;
  for (let i = 0; i < manifest.fetched.length; i += 1) {
    const entry = Object.hasOwn(manifest.fetched, i) ? manifest.fetched[i] : null;
    if (!isPlainObject(entry) ||
        entry.kind !== 'remote-output' ||
        typeof entry.sha256 !== 'string' || !DIGEST.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        typeof entry.path !== 'string' || !entry.path ||
        entry.path.includes('\\') || CONTROL.test(entry.path) ||
        entry.path.split('/').some(part => part === '.' || part === '..') ||
        fetchedMap.has(entry.path)) {
      problems.push({ path: typeof entry?.path === 'string' ? entry.path : '.', code: 'fetched-mismatch', message: 'manifest.fetched 条目格式、路径或摘要无效。' });
      syntaxOk = false;
      continue;
    }
    fetchedMap.set(entry.path, entry);
  }
  if (!syntaxOk || fileFactsByPath.size === 0) return;
  const firstPath = fileFactsByPath.keys().next().value;
  let matchingRoots = 0;
  for (const fetchedPath of fetchedMap.keys()) {
    if (fetchedPath !== firstPath && !fetchedPath.endsWith(`/${firstPath}`)) continue;
    const prefix = fetchedPath.slice(0, -firstPath.length);
    if ([...fileFactsByPath].every(([name, facts]) => {
      const got = fetchedMap.get(prefix + name);
      return got && got.size === facts.size && got.sha256 === facts.sha256;
    })) matchingRoots += 1;
  }
  if (matchingRoots !== 1) {
    problems.push({ path: '.', code: 'fetched-mismatch', message: 'manifest.fetched 与 manifest.files 路径前缀或摘要不一致。' });
  }
}

/**
 * 按远端清单独立重算本地磁盘产物的字节数与 SHA-256，拦截符号链接、路径越界与摘要篡改。
 */
export function verifyRemoteArtifacts(manifest, artifactRoot, options = {}) {
  if (!isPlainObject(manifest)) throw badArgument('manifest 必须是普通对象。');
  checkPlainString(artifactRoot, 'artifactRoot');
  if (!isPlainObject(options)) throw badArgument('options 必须是普通对象。');
  const { throwOnError = false, requireFiles = false } = options;
  checkBoolean(throwOnError, 'throwOnError');
  checkBoolean(requireFiles, 'requireFiles');

  const verified = [];
  const problems = [];
  let resolvedRoot = null;

  const rootStat = fs.lstatSync(artifactRoot, { throwIfNoEntry: false });
  if (!rootStat) {
    problems.push({ path: '.', code: 'missing-root', message: '取回根目录不存在。' });
  } else if (rootStat.isSymbolicLink()) {
    problems.push({ path: '.', code: 'symlink-root', message: '取回根目录不得是符号链接。' });
  } else {
    try {
      resolvedRoot = fs.realpathSync(artifactRoot);
      if (!fs.statSync(resolvedRoot).isDirectory()) {
        problems.push({ path: '.', code: 'not-directory', message: '取回根目录不是目录。' });
        resolvedRoot = null;
      }
    } catch {
      problems.push({ path: '.', code: 'unreadable-root', message: '无法解析取回根目录。' });
    }
  }

  if (manifest.fetchProblems !== undefined && manifest.fetchProblems !== null) {
    if (!Array.isArray(manifest.fetchProblems)) {
      problems.push({ path: '.', code: 'invalid-fetch-problems', message: 'manifest.fetchProblems 必须是数组。' });
    } else if (manifest.fetchProblems.length > 0) {
      problems.push({ path: '.', code: 'fetch-problems', message: `远端取回记录存在 ${manifest.fetchProblems.length} 项错误。` });
    }
  }

  const declaredOutputs = new Map();
  if (manifest.envelope !== undefined && manifest.envelope !== null) {
    if (!isPlainObject(manifest.envelope)) {
      problems.push({ path: '.', code: 'invalid-envelope', message: '运行信封必须是普通对象。' });
    } else if (manifest.envelope.outputs !== undefined) {
      if (!Array.isArray(manifest.envelope.outputs)) {
        problems.push({ path: '.', code: 'invalid-envelope', message: '运行信封缺少有效的 outputs 数组。' });
      } else {
        for (let i = 0; i < manifest.envelope.outputs.length; i += 1) {
          const item = Object.hasOwn(manifest.envelope.outputs, i) ? manifest.envelope.outputs[i] : null;
          if (!isPlainObject(item) || !isSafeRelativePath(item.path)) {
            problems.push({
              path: typeof item?.path === 'string' ? item.path : '<unknown>',
              code: 'invalid-output',
              message: '运行信封 outputs 包含格式或路径无效的条目。',
            });
            continue;
          }
          const norm = item.path.normalize('NFC').toLowerCase();
          if (declaredOutputs.has(norm)) {
            problems.push({ path: item.path, code: 'duplicate-output', message: `运行信封重复或大小写冲突声明产物：${item.path}` });
            continue;
          }
          if (item.kind != null && (typeof item.kind !== 'string' || !KIND_LABEL.test(item.kind))) {
            problems.push({ path: item.path, code: 'invalid-kind', message: `产物类型标记无效：${item.path}` });
            continue;
          }
          if (item.sha256 != null && (typeof item.sha256 !== 'string' || !DIGEST.test(item.sha256))) {
            problems.push({ path: item.path, code: 'invalid-output-sha256', message: `运行信封声明的 SHA-256 格式无效：${item.path}` });
            continue;
          }
          declaredOutputs.set(norm, { path: item.path, kind: item.kind ?? null, sha256: item.sha256 ?? null });
        }
      }
    }
  }

  const fileFactsByPath = new Map();
  if (!Array.isArray(manifest.files)) {
    problems.push({ path: '.', code: 'invalid-manifest', message: '清单缺少有效的 files 数组。' });
  } else {
    if (requireFiles && manifest.files.length === 0) {
      problems.push({ path: '.', code: 'empty-manifest', message: '清单中没有任何产物文件。' });
    }
    const seenNames = new Set();
    for (let i = 0; i < manifest.files.length; i += 1) {
      const entry = Object.hasOwn(manifest.files, i) ? manifest.files[i] : null;
      if (!isPlainObject(entry) || typeof entry.path !== 'string') {
        problems.push({ path: '<unknown>', code: 'invalid-entry', message: '清单条目格式无效。' });
        continue;
      }
      if (!isSafeRelativePath(entry.path)) {
        problems.push({ path: entry.path, code: 'bad-path', message: `清单包含不安全的相对路径：${entry.path}` });
        continue;
      }
      const norm = entry.path.normalize('NFC').toLowerCase();
      if (seenNames.has(norm)) {
        problems.push({ path: entry.path, code: 'duplicate-path', message: `清单路径重复或大小写冲突：${entry.path}` });
        continue;
      }
      seenNames.add(norm);
      if (typeof entry.sha256 !== 'string' || !DIGEST.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 0) {
        problems.push({ path: entry.path, code: 'invalid-entry', message: `清单条目的 size 或 sha256 无效：${entry.path}` });
        continue;
      }
      fileFactsByPath.set(entry.path, { size: entry.size, sha256: entry.sha256 });

      const declared = declaredOutputs.get(norm);
      if (declared) {
        if (declared.path !== entry.path) {
          problems.push({
            path: entry.path,
            code: 'envelope-path-mismatch',
            message: `信封声明路径（${declared.path}）与清单路径（${entry.path}）大小写不一致`,
          });
          continue;
        }
        if (declared.sha256 != null && declared.sha256 !== entry.sha256) {
          problems.push({ path: entry.path, code: 'envelope-mismatch', message: `信封声明的 SHA-256 与清单不一致：${entry.path}` });
          continue;
        }
      }
      if (!resolvedRoot) continue;

      const got = hashRegularFileNoFollow(resolvedRoot, entry.path);
      if (got.error) {
        problems.push({ path: entry.path, ...got.error });
        continue;
      }
      if (got.size !== entry.size) {
        problems.push({
          path: entry.path,
          code: 'size-mismatch',
          message: `产物字节数不一致（清单 ${entry.size}，磁盘 ${got.size}）：${entry.path}`,
        });
        continue;
      }
      if (got.sha256 !== entry.sha256) {
        problems.push({
          path: entry.path,
          code: 'sha256-mismatch',
          message: `产物 SHA-256 校验不一致（清单 ${entry.sha256.slice(0, 12)}，磁盘 ${got.sha256.slice(0, 12)}）：${entry.path}`,
        });
        continue;
      }
      verified.push({
        path: entry.path,
        size: got.size,
        sha256: got.sha256,
        ...(declared?.kind != null && { kind: declared.kind }),
      });
    }
    for (const [norm, declared] of declaredOutputs) {
      if (!seenNames.has(norm)) {
        problems.push({
          path: declared.path,
          code: 'missing-declared-output',
          message: `运行信封声明的产物未出现在取回清单中：${declared.path}`,
        });
      }
    }
  }

  validateFetchedCrossCheck(manifest, fileFactsByPath, problems);

  const result = { ok: problems.length === 0, root: resolvedRoot, verified, problems };
  if (throwOnError && !result.ok) {
    throw codedError(
      'remote.artifact-integrity',
      `远端产物完整性校验失败：${problems.map(p => p.message).join('；')}`,
      { problems, verified },
    );
  }
  return result;
}

export function leaseFenceMatches(fence, epoch) {
  return ['epoch', 'leaseEpoch', 'fencingToken'].every(key => fence?.[key] === undefined
    || (Number.isSafeInteger(epoch) && epoch > 0 && fence[key] === epoch));
}

function parseJsonEnvelope(stdout) {
  if (typeof stdout !== 'string') return null;
  const frame = /^BEIMING_ENVELOPE_LEN:(0|[1-9]\d*)\r?\n/m.exec(stdout);
  let payload = stdout.trim();
  if (frame) {
    payload = stdout.slice(frame.index + frame[0].length);
    const length = Number(frame[1]);
    if (Buffer.byteLength(payload) !== length) payload = payload.replace(/\r?\n$/, '');
    if (Buffer.byteLength(payload) !== length) return null;
  } else if (/[\r\n]/.test(payload)) return null;
  try {
    const envelope = JSON.parse(payload);
    return isPlainObject(envelope) ? envelope : null;
  } catch {
    return null;
  }
}

// 命令行执行器的进程树：POSIX 上以独立进程组起（组号即首领进程号），按组发信号；Windows 上只在首领未退出时按进程号 taskkill /T。
// 只清理本函数亲手起的那一棵，次序与已知限制见 DETAILS.md「停止路径上的结算与待补账」。
function spawnRemoteCli(cliPath, args, { cwd, env, signal, timeoutMs, reportGraceMs, onSpawn, onRunRecord } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : codedError('remote.aborted', '远程派发已取消。'));
      return;
    }
    const posix = process.platform !== 'win32';
    let stdout = '';
    let stderr = '';
    let settled = false;
    let stopped = null;
    let exited = false;
    let groupGone = false;
    let cleanup = 'complete';
    let registerError = null;
    let ownedToken;
    const timers = new Set();
    const later = (ms, run) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      windowsHide: true,
      detached: posix,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // 首领还没被回收（exitCode 与 signalCode 都是 null）时，它的进程号被占着，组号或进程号一定是本次起的那个。
    const leaderUnreaped = () => child.exitCode === null && child.signalCode === null;

    const signalTree = sig => {
      if (child.pid === undefined) return;
      if (posix) {
        if (groupGone) return;
        if (!leaderUnreaped()) {
          // 首领已回收：组里还有成员时系统不会把这个号分给新进程；同号进程还在说明组号已被复用，不能发。
          try {
            process.kill(child.pid, 0);
            cleanup = 'unconfirmed';
            groupGone = true;
            return;
          } catch (error) {
            if (error.code !== 'ESRCH') {
              cleanup = 'unconfirmed';
              groupGone = true;
              return;
            }
          }
        }
        try {
          signalOwnedProcess(child.pid, sig, { group: true }); // 只认本函数亲手起并登记过的组，拒绝 0、1 与本进程所在的组
        } catch (error) {
          if (error.code === 'ESRCH') groupGone = true;
          else cleanup = 'unconfirmed';
        }
        return;
      }
      if (!leaderUnreaped()) {
        cleanup = 'unconfirmed';
        return;
      }
      let treeKilled = false;
      try {
        treeKilled = signalOwnedProcess(child.pid, 'SIGKILL', { group: true });
      } catch { cleanup = 'unconfirmed'; }
      if (!treeKilled) {
        cleanup = 'unconfirmed';
        try { signalOwnedProcess(child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
      }
    };
    const finish = error => {
      if (settled) return;
      settled = true;
      if (child.pid !== undefined) forgetOwnedProcess(child.pid, ownedToken); // 收尾之后不再对这个号发任何信号；只撤这一次启动的登记
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        exitCode: error ? null : child.exitCode,
        signal: error ? null : child.signalCode,
        timedOut: stopped === 'timeout',
        aborted: stopped === 'aborted',
        stdout: stdout ?? '',
        stderr,
        error: error ?? null,
        cleanup,
        registerError,
      });
    };
    // 首领退出后等管道排空；还有人拿着管道（脱离进程组的后代）就主动销毁，不让调用方一直等 close。
    const drain = ms => later(ms, () => {
      if (settled) return;
      cleanup = cleanup === 'complete' ? 'incomplete' : cleanup;
      child.stdout.destroy();
      child.stderr.destroy();
      finish();
    });
    const stop = reason => {
      if (stopped || settled) return;
      stopped = reason;
      if (exited) {
        if (posix) signalTree('SIGKILL');
        drain(KILL_GRACE_MS);
        return;
      }
      if (!posix) {
        signalTree();
        return;
      }
      signalTree('SIGINT');
      later(reportGraceMs, () => {
        if (!exited) signalTree('SIGKILL');
      });
    };
    const onAbort = () => stop('aborted');

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined) later(timeoutMs, () => stop('timeout'));

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (stdout !== null) stdout = stdout.length + chunk.length > MAX_STDOUT_CHARS ? null : stdout + chunk;
    });
    // 命令行开跑时在 stderr 单独一行告知运行编号与运行记录路径（event: remote.run-started），收到就更新找回标识
    let pendingLine = '';
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (stderr.length < MAX_STDERR_CHARS) stderr += text.slice(0, MAX_STDERR_CHARS - stderr.length);
      if (!onRunRecord) return;
      const lines = (pendingLine + text).split('\n');
      pendingLine = lines.pop().slice(-MAX_STDERR_CHARS);
      for (const line of lines) {
        if (!line.startsWith('{"event":"remote.run-started"')) continue;
        try {
          const told = JSON.parse(line);
          onRunRecord({ runId: told.remote?.runId, manifestPath: told.runJson });
          onRunRecord = null;
          return;
        } catch { /* 不是完整的告知行 */ }
      }
    });
    child.on('error', error => {
      if (child.pid === undefined) finish(error);
    });
    child.on('exit', () => {
      exited = true;
      // 停止路径上首领退出后，组里剩下的都是这次起的后代，补一次 SIGKILL，免得它们拿着管道。
      // 正常退出不补发：最常见的路径上不去碰组号复用的窗口，留下的后代拿着管道就在排空上限后销毁管道。
      if (posix && stopped) signalTree('SIGKILL');
      drain(stopped ? KILL_GRACE_MS : PIPE_DRAIN_MS);
    });
    child.on('close', () => finish());
    if (child.pid !== undefined) {
      ownedToken = registerOwnedProcess(child.pid);
      try {
        onSpawn?.(child.pid);
      } catch (error) {
        // 进程登记写不进盘：不让一个没登记的进程继续跑，按取消收尾
        registerError = error;
        stop('aborted');
      }
    }
  });
}

// 注入的执行函数：timeoutMs 与外部中止都转成它收到的中止信号，之后最多再等 reportGraceMs。
// 交回 { stopped, raw } / { stopped, error }；宽限期内没返回交回 { stopped, pending }（pending 是它最终的结局）。
async function runInjected(runner, plan, { signal, timeoutMs, reportGraceMs, onRunRecord }) {
  const inner = new AbortController();
  let stopped = null;
  let onStop;
  const stopEvent = new Promise(resolve => { onStop = resolve; });
  const stop = kind => {
    if (stopped) return;
    stopped = kind;
    inner.abort(kind === 'timeout' ? codedError('remote.timeout', '远程派发超时。') : signal.reason);
    onStop();
  };
  const onAbort = () => stop('aborted');
  const timers = [];
  const wait = ms => new Promise(resolve => timers.push(setTimeout(resolve, ms)));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) stop('aborted');
  if (timeoutMs !== undefined) timers.push(setTimeout(() => stop('timeout'), timeoutMs));
  const settledOutcome = Promise.resolve()
    .then(() => runner(plan, { signal: inner.signal, onRunRecord }))
    .then(raw => ({ raw }), error => ({ error }));
  try {
    let outcome = await Promise.race([settledOutcome, stopEvent.then(() => null)]);
    if (outcome === null) {
      outcome = await Promise.race([settledOutcome, wait(reportGraceMs).then(() => null)]);
      if (outcome === null) return { stopped, pending: settledOutcome };
    }
    return { stopped, ...outcome };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const REFETCH_MS = 20_000;   // 补账时向工作站重取运行记录的上限
const REFETCH_RETRY_MS = 60_000;   // 同一轮两次重取之间至少隔这么久
const RECOVER_KIND = 'remote-run-record';

// 读运行记录：读不到（还没取回、正写一半）交回 undefined，之后可能读得到；提交号或运行编号对不上交回 null，那不是这一轮的记录。
// 不论成功、失败还是停下，都要知道本轮登记或回报的运行编号：同一提交重跑、复用了同一个记录路径时，文件可能还是上一轮的。
// 读到的交回 { record, digest }，digest 是文件内容的 SHA-256，用来认出「还是原封未动的那一份」。
function readRunRecord(file, commit, runId) {
  let text;
  let parsed;
  try {
    text = fs.readFileSync(file, 'utf8');
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return checkRunRecord(parsed, commit, runId) ? { record: parsed, digest: createHash('sha256').update(text).digest('hex') } : null;
}

// 本轮的运行编号：执行器登记的与回报的都有却不一致，说明拿到的是别的运行的东西，冲突。
function expectedRunId(registered, reported) {
  const conflict = typeof registered === 'string' && typeof reported === 'string' && registered !== reported;
  return { conflict, expected: conflict ? undefined : registered ?? reported };
}

function checkRunRecord(record, commit, runId) {
  return isPlainObject(record) && record.sha === commit && typeof runId === 'string' && record.runId === runId &&
    isValidRunIdForCommit(runId, commit);
}

function hasWallSource(manifest) {
  return [manifest?.wallSeconds, manifest?.timing?.total, manifest?.envelope?.cost?.wallMs, manifest?.usageReceipt?.cost?.wallMs]
    .some(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

// 事后找回时从运行记录取用量：只交回记录里真有的字段，缺的由队列保留已收到的值（按字段合并）。
function costFromRecord(manifest) {
  const cost = extractRemoteCost(null, manifest, null, undefined, undefined);
  const source = isPlainObject(manifest?.usageReceipt?.cost)
    ? manifest.usageReceipt.cost
    : isPlainObject(manifest?.envelope?.cost) ? manifest.envelope.cost : {};
  if (!hasWallSource(manifest)) delete cost.wallMs;
  if (source.renderedFrames === undefined) delete cost.renderedFrames;
  if (source.deliveredFrames === undefined) delete cost.deliveredFrames;
  return cost;
}

// 提取未完整轮次中已核实的批次小计与逐批证据，随待补账 recover 一起落盘（远端清树后仍保留证据）
function partialEvidenceOf(record, envelope) {
  const sources = [record?.usageReceipt, record?.envelope, envelope?.data, envelope].filter(isPlainObject);
  let partialCost;
  for (const s of sources) {
    const p = s.partialCost;
    if (isPlainObject(p) && typeof p.gpuSeconds === 'number' && Number.isFinite(p.gpuSeconds) && p.gpuSeconds >= 0 &&
        Number.isSafeInteger(p.renderedFrames) && p.renderedFrames >= 0) {
      partialCost = { gpuSeconds: p.gpuSeconds, renderedFrames: p.renderedFrames };
      break;
    }
  }
  let usageRecords;
  for (const s of sources) {
    if (Array.isArray(s.usageRecords) && s.usageRecords.length > 0) {
      const clean = s.usageRecords.slice(0, 128).filter(isPlainObject);
      if (clean.length > 0) { usageRecords = clean; break; }
    }
  }
  return {
    ...(partialCost && { partialCost }),
    ...(usageRecords && { usageRecords }),
  };
}

const reportedRunId = (raw, envelope) =>
  [raw?.runId, raw?.remote?.runId, envelope?.runId, envelope?.remote?.runId].find(value => typeof value === 'string');

// 本轮的找回标识：开跑前交给队列落盘，落盘失败就不派发；知道了运行编号、运行记录路径再更新（更新失败留在进程内，随回报交回）。
function createRecovery(plan, onRecover) {
  let current = { kind: RECOVER_KIND, machine: plan.machine, commit: plan.commit, runId: null, manifestPath: null };
  return {
    current: () => ({ ...current }),
    start: () => onRecover?.({ ...current }),
    update({ runId, manifestPath } = {}) {
      const next = { ...current };
      if (typeof runId === 'string' && isValidRunIdForCommit(runId, plan.commit)) next.runId = runId;
      if (typeof manifestPath === 'string' && path.isAbsolute(manifestPath)) next.manifestPath = manifestPath;
      if (next.runId === current.runId && next.manifestPath === current.manifestPath) return;
      current = next;
      try {
        onRecover?.({ ...current });
      } catch { return; }
    },
  };
}

// 远程派发唯一的用量出口：派发的每个分支结束时都由它把「这一轮用量知道多少」归成 cost（最终数）或 costPending（不完整）。
// 规则：命令行没起来、或还没开跑就失败，算最终的零；运行记录的实例与运行编号对得上就用它；记录路径知道但读不到或对不上，
// 进待补账并带上已收到的成本；没有记录可等、但执行器显式报了成本，用它；其余（包括命令行自己打印的中断信封）一律待补账。
function usageOf(run) {
  const elapsedMs = Math.max(0, performance.now() - run.startedAt);
  const pending = extra => ({ costPending: { recover: run.recovery.current(), ...extra } });
  // 远端开跑后没有正常收尾（失败、停下、中断）时，用量不完整就进待补账，把已有的部分作为已收到的值带上
  // 标明了缺项的要把缺项与当时那份运行记录的摘要一起落盘：之后只有新的、标明完整的运行记录才证明补齐了
  const settled = (cost, record, envelope, digest) => {
    if (usageComplete(cost, { record, envelope, succeeded: run.succeeded })) return { cost };
    const gaps = usageGaps(record, envelope);
    const partial = partialEvidenceOf(record, envelope);
    return gaps.length === 0 && Object.keys(partial).length === 0 ? pending({ received: cost })
      : { costPending: { recover: { ...run.recovery.current(), ...(gaps.length > 0 && { usageGaps: gaps }), ...(digest && { recordDigest: digest }), ...partial }, received: cost } };
  };
  if (run.pending) {
    const lateCost = run.pending.then(outcome => asReport(usageOf({
      ...run, pending: undefined, launched: true,
      ...(outcome.error === undefined ? { raw: outcome.raw } : { runnerError: outcome.error }),
    }))).catch(() => ({ costPending: { recover: run.recovery.current() } }));
    return { ...pending({}), lateCost };
  }
  if (!run.launched || run.spawnFailed) return { cost: extractRemoteCost(null, null, null, elapsedMs, run.baseCost) };
  if (run.runnerError !== undefined) {
    const error = run.runnerError;
    if (isPlainObject(error?.cost)) return settled(error.cost);
    if (isPlainObject(error?.costPending)) {
      return {
        costPending: {
          recover: error.costPending.recover ?? run.recovery.current(),
          ...(isPlainObject(error.costPending.received) && { received: error.costPending.received }),
        },
        ...(error.lateCost !== undefined && { lateCost: error.lateCost }),
      };
    }
    return pending({});
  }
  const obj = isPlainObject(run.raw) ? run.raw : null;
  const envelope = typeof obj?.stdout === 'string' ? parseJsonEnvelope(obj.stdout) : obj;
  const registered = run.recovery.current().runId;
  const { conflict, expected } = expectedRunId(registered ?? undefined, reportedRunId(obj, envelope));
  const rawPath = obj?.manifestPath ?? obj?.runJson ?? envelope?.runJson ?? null;
  const manifestPath = typeof rawPath === 'string' && rawPath ? path.resolve(run.cwd, rawPath) : undefined;
  run.recovery.update({ runId: expected, manifestPath });
  const explicit = [obj?.cost, envelope?.cost, run.baseCost].some(isPlainObject);
  const received = explicit ? extractRemoteCost(obj, null, envelope, elapsedMs, run.baseCost) : undefined;
  // 登记的与回报的运行编号冲突：拿到的可能是别的运行的东西，什么都不采信
  if (conflict) return pending(received ? { received } : {});
  if (isPlainObject(obj?.manifest)) {
    // 内联与文件两种运行记录共用同一个编号校验；只有登记与回报都没有时，才按内联记录自己的编号核对提交号前缀
    if (checkRunRecord(obj.manifest, run.commit, expected ?? obj.manifest.runId)) {
      return settled(extractRemoteCost(obj, obj.manifest, envelope, elapsedMs, run.baseCost), obj.manifest, envelope);
    }
    return pending(received ? { received } : {});   // 记录不是本轮的：不采信，也不退回别的结算路
  } else if (manifestPath) {
    const read = readRunRecord(manifestPath, run.commit, expected);
    if (read) return settled(extractRemoteCost(obj, read.record, envelope, elapsedMs, run.baseCost), read.record, envelope, read.digest);
    return pending(received ? { received } : {});
  }
  // 没有运行记录：派发已整体核验通过的成功（注入的执行函数直接交回用量）照旧按交回的结算；
  // 其余只有本轮登记过的运行编号与作业实例都对上的「未启动」回执，才按实测耗时结算；别的一律待补账
  if (received && run.succeeded) return settled(received, undefined, envelope);
  const receipt = envelope?.remote?.receipt;
  if (isPlainObject(receipt) && receipt.status === 'not-started' && typeof registered === 'string' && receipt.runId === registered &&
      typeof run.instance === 'string' && receipt.instance === run.instance) {
    return { cost: extractRemoteCost(obj, null, envelope, elapsedMs, run.baseCost) };
  }
  return pending(received ? { received } : {});
}

// 「这一轮用量完整吗」的唯一判断。远程命令行一侧在运行记录顶层写 usage / usageGaps，在信封的 remote 上写同样两项
// （缺项：no-cost 被中断后远端命令没交回用量、cleanup-incomplete 强杀后进程组仍有成员、cleanup-unconfirmed 组号可能被复用、no-run-record 没拿到运行记录）。
// 有标记就按标记：任何一处标明不是 complete 都算不完整，不论成功与否。没有标记的旧记录兜底：正常成功收尾的按记录结算；
// 其余要有 cost 且显卡秒已知（gpuSeconds 或逐帧耗时）才算完整，只有耗时的不算。
// 运行记录与信封标明的缺项（标了不完整却没写缺项的记作 incomplete）。
function usageGaps(record, envelope) {
  const flagged = [record, envelope?.remote].filter(source => source?.usage !== undefined && source.usage !== 'complete');
  if (flagged.length === 0) return [];
  const gaps = flagged.flatMap(source => (Array.isArray(source.usageGaps) ? source.usageGaps.filter(gap => typeof gap === 'string') : []));
  return gaps.length > 0 ? [...new Set(gaps)] : ['incomplete'];
}

function usageComplete(cost, { record, envelope, succeeded = false } = {}) {
  const flags = [record?.usage, envelope?.remote?.usage].filter(flag => flag !== undefined);
  if (flags.length > 0) return flags.every(flag => flag === 'complete');
  if (succeeded) return true;
  return isPlainObject(cost) && (cost.gpuSeconds !== undefined || cost.frameMetas !== undefined);
}

// usageOf 的结果换成交给队列的晚到回报
function asReport(usage) {
  return usage.cost !== undefined ? { cost: usage.cost } : { costPending: usage.costPending, ...(usage.lateCost !== undefined && { lateCost: usage.lateCost }) };
}

function withUsage(target, usage) {
  const carrier = target !== null && typeof target === 'object' ? target : new Error(String(target));
  delete carrier.cost;
  delete carrier.costPending;
  delete carrier.lateCost;
  return Object.assign(carrier, usage);
}

function stopError(stopped, details) {
  return stopped === 'timeout'
    ? codedError('remote.timeout', '远程派发超时并已终止。', { exitCode: 124, ...details })
    : codedError('remote.aborted', '远程派发已取消。', { exitCode: 130, ...details });
}

function firstFiniteNonNeg(...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

function firstNonNegSafeInt(...values) {
  for (const v of values) {
    if (Number.isSafeInteger(v) && v >= 0) return v;
  }
  return undefined;
}

function sanitizeTokensByTier(rawTokens) {
  if (!isPlainObject(rawTokens)) return undefined;
  const clean = {};
  let total = 0;
  let kept = 0;
  for (const [tier, value] of Object.entries(rawTokens)) {
    if (!LEDGER_TIERS.has(tier)) continue;
    if (!Number.isSafeInteger(value) || value < 0) continue;
    if (!Number.isSafeInteger(total + value)) continue;
    clean[tier] = value;
    total += value;
    kept += 1;
  }
  return kept > 0 ? clean : undefined;
}

function sanitizeFrameMetas(rawMetas) {
  if (!Array.isArray(rawMetas)) return undefined;
  const clean = [];
  let totalMs = 0;
  for (let i = 0; i < rawMetas.length; i += 1) {
    if (!Object.hasOwn(rawMetas, i)) continue;
    const item = rawMetas[i];
    const ms = isPlainObject(item) && isPlainObject(item.timing) ? item.timing.renderMs : undefined;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    if (!Number.isFinite(totalMs + ms)) continue;
    totalMs += ms;
    clean.push({ timing: { renderMs: ms } });
  }
  return clean.length > 0 ? clean : undefined;
}

function extractRemoteCost(raw, manifest, envelope, elapsedMs, baseCost) {
  const sources = [raw?.cost, envelope?.cost, manifest?.usageReceipt?.cost, manifest?.envelope?.cost, baseCost].filter(isPlainObject);
  const pick = key => sources.map(s => s[key]);
  const secToMs = s => (typeof s === 'number' && Number.isFinite(s) && s >= 0 ? s * 1000 : undefined);

  const wallMs = firstFiniteNonNeg(
    ...pick('wallMs'),
    secToMs(manifest?.wallSeconds),
    secToMs(manifest?.timing?.total),
    secToMs(envelope?.remote?.timing?.total),
    elapsedMs,
    0,
  );
  const gpuSeconds = firstFiniteNonNeg(...pick('gpuSeconds'), manifest?.timing?.gpuSeconds);
  let frameMetas;
  for (const src of sources) {
    frameMetas = sanitizeFrameMetas(src.frameMetas);
    if (frameMetas !== undefined) break;
  }
  let tokensByTier;
  for (const src of sources) {
    tokensByTier = sanitizeTokensByTier(src.tokensByTier);
    if (tokensByTier !== undefined) break;
  }
  const renderedFrames = firstNonNegSafeInt(...pick('renderedFrames'), 0);
  const deliveredFrames = firstNonNegSafeInt(...pick('deliveredFrames'), 0);
  const diskBytes = firstNonNegSafeInt(...pick('diskBytes'));

  const cost = { wallMs, renderedFrames, deliveredFrames };
  if (gpuSeconds !== undefined) cost.gpuSeconds = gpuSeconds;
  if (frameMetas !== undefined) cost.frameMetas = frameMetas;
  if (tokensByTier !== undefined) cost.tokensByTier = tokensByTier;
  if (diskBytes !== undefined) cost.diskBytes = diskBytes;
  return cost;
}

function sanitizeTiming(timing) {
  if (!isPlainObject(timing)) return null;
  const out = {};
  for (const [key, value] of Object.entries(timing)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return out;
}

/**
 * 派发一次远程作业：调用注入的 runner 或显式传入的 cliPath 子进程，
 * 读回运行记录并逐件校验磁盘 SHA-256，返回可直接交给 queue.mjs 结算与记账的结果对象。
 */
export async function dispatchRemoteJob(spec, options = {}) {
  if (!isPlainObject(options)) throw badArgument('options 必须是普通对象。');
  const plan = planRemoteDispatch(spec);
  const currentEpoch = () => typeof options.currentEpoch === 'function' ? options.currentEpoch() : options.currentEpoch;
  const issued = { epoch: currentEpoch() };
  const assertFence = fence => {
    const current = currentEpoch();
    if (!leaseFenceMatches(issued, current) || !leaseFenceMatches(fence, current)) {
      throw codedError('CONFLICT_LEASE_STALE', '租约轮次已失效', { status: 409, legacyCode: 'busy.lease-fenced' });
    }
  };
  assertFence(spec);
  const {
    runner,
    cliPath: cliOverride,
    cwd = process.cwd(),
    env,
    signal,
    timeoutMs,
    verify = true,
    artifactRoot: artifactRootOverride,
    cost: baseCost,
    reportGraceMs = REPORT_GRACE_MS,
    onRecover,
    onProcess,
    instance,
  } = options;

  checkBoolean(verify, 'verify');
  if (runner !== undefined && typeof runner !== 'function') throw badArgument('runner 必须是函数。');
  if (cliOverride !== undefined) checkPlainString(cliOverride, 'cliPath');
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) {
    throw badArgument('timeoutMs 必须是正整数毫秒。');
  }
  if (baseCost !== undefined && !isPlainObject(baseCost)) throw badArgument('cost 必须是普通对象。');
  if (!Number.isSafeInteger(reportGraceMs) || reportGraceMs < 1 || reportGraceMs > 2147483647) {
    throw badArgument('reportGraceMs 必须是正整数毫秒。');
  }
  if (onRecover !== undefined && typeof onRecover !== 'function') throw badArgument('onRecover 必须是函数。');
  if (onProcess !== undefined && typeof onProcess !== 'function') throw badArgument('onProcess 必须是函数。');

  const resolvedCliPath = cliOverride ?? plan.cliPath;
  if (!runner && !resolvedCliPath) {
    throw badArgument('dispatchRemoteJob 需要提供 runner 函数或显式的 cliPath。');
  }
  signal?.throwIfAborted();

  const recovery = createRecovery(plan, onRecover);
  recovery.start(); // 写盘失败直接抛出：没登记的远程轮次不派发
  const run = { startedAt: performance.now(), recovery, commit: plan.commit, cwd, baseCost, launched: false, instance };
  try {
    const result = await dispatchOnce();
    assertFence(spec);
    run.succeeded = true;
    return withUsage(result, usageOf(run));
  } catch (error) {
    throw withUsage(error, usageOf(run));
  }

  async function dispatchOnce() {
    let raw;
    let stopped;
    const onRunRecord = record => recovery.update({
      runId: record?.runId,
      manifestPath: typeof record?.manifestPath === 'string' ? path.resolve(cwd, record.manifestPath) : undefined,
    });
    if (runner) {
      run.launched = true;
      const ran = await runInjected(runner, plan, { signal, timeoutMs, reportGraceMs, onRunRecord });
      stopped = ran.stopped;
      if (ran.pending) {
        run.pending = ran.pending; // 宽限期内没回报：晚到的结局由 usageOf 的 lateCost 补上，兑现也表示执行函数已经结束
        throw stopError(stopped, {});
      }
      if (ran.error !== undefined) {
        run.runnerError = ran.error;
        throw ran.error;
      }
      raw = ran.raw;
    } else {
      raw = await spawnRemoteCli(resolvedCliPath, plan.args, {
        // 作业实例交给命令行，「未启动」回执里带回来核对
        cwd, env: typeof instance === 'string' ? { ...(env ?? process.env), BEIMING_JOB_INSTANCE: instance } : env, signal, timeoutMs, reportGraceMs, onRunRecord,
        onSpawn: pid => {
          run.launched = true;
          onProcess?.({ pid, group: process.platform !== 'win32' });
        },
      });
      if (raw.error) run.spawnFailed = true;
      if (raw.registerError) throw raw.registerError;
      stopped = raw.timedOut ? 'timeout' : raw.aborted ? 'aborted' : null;
    }
    run.raw = raw;
    const cleanup = typeof raw?.cleanup === 'string' && raw.cleanup !== 'complete' ? { cleanup: raw.cleanup } : {};
    // 中止或超时之后的「成功」不算数：退出码 0、执行函数正常返回也判已取消或已超时，用量由 usageOf 归类。
    if (stopped) throw stopError(stopped, cleanup);

    if (!isPlainObject(raw)) {
      throw codedError('remote.bad-response', '远程执行器没有返回有效的结果对象。');
    }
    assertFence(raw);

    let envelope;
    let exitCode;
    if (typeof raw.stdout === 'string') {
      envelope = parseJsonEnvelope(raw.stdout);
      exitCode = raw.exitCode ?? raw.status ?? envelope?.exitCode ?? null;
      if (raw.error) {
        throw codedError('remote.spawn-failed', `无法启动远程 CLI：${raw.error.message || String(raw.error)}`, {
          exitCode: exitCode ?? 3,
        });
      }
      if (raw.timedOut === true) {
        throw codedError('remote.timeout', '远程派发子进程超时并已终止。', {
          exitCode: 124,
        });
      }
      if (raw.signal != null) {
        const sigCode = raw.signal === 'SIGINT' ? 130 : raw.signal === 'SIGTERM' ? 143 : 1;
        throw codedError('remote.signaled', `远程派发子进程被信号 ${raw.signal} 终止。`, {
          exitCode: sigCode,
          signal: raw.signal,
        });
      }
      if (!envelope) {
        throw codedError('remote.bad-envelope', `远程 CLI 未输出有效的 JSON 信封（退出码 ${exitCode ?? '未知'}）。`, {
          exitCode: exitCode ?? 1,
        });
      }
    } else {
      envelope = raw;
      exitCode = raw.exitCode ?? (raw.ok === true ? 0 : raw.ok === false ? 1 : null);
      if (raw.timedOut === true) {
        throw codedError('remote.timeout', '远程派发超时。', {
          exitCode: 124,
        });
      }
      if (raw.signal != null) {
        const sigCode = raw.signal === 'SIGINT' ? 130 : raw.signal === 'SIGTERM' ? 143 : 1;
        throw codedError('remote.signaled', `远程派发被信号 ${raw.signal} 终止。`, {
          exitCode: sigCode,
          signal: raw.signal,
        });
      }
    }

    const rawManifestPath = raw.manifestPath ?? raw.runJson ?? envelope?.runJson ?? null;
    assertFence(envelope);
    const resolvedManifestPath = typeof rawManifestPath === 'string' && rawManifestPath
      ? path.resolve(cwd, rawManifestPath)
      : null;

    let manifest = null;
    if (raw.manifest !== undefined) {
      if (!isPlainObject(raw.manifest)) {
        throw codedError('remote.bad-manifest', '远程运行记录必须是普通对象。', {
          exitCode: exitCode ?? 1,
        });
      }
      manifest = raw.manifest;
    } else if (resolvedManifestPath) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(resolvedManifestPath, 'utf8'));
      } catch (error) {
        throw codedError('remote.bad-manifest', `无法读取远程运行记录：${error.message}`, {
          exitCode: exitCode ?? 1,
        });
      }
      if (!isPlainObject(parsed)) {
        throw codedError('remote.bad-manifest', '远程运行记录 JSON 不是对象。', {
          exitCode: exitCode ?? 1,
        });
      }
      manifest = parsed;
    }

    assertFence(manifest);
    const runId = manifest?.runId ?? envelope?.remote?.runId ?? raw.runId ?? null;
    const effectiveSha = manifest ? manifest.sha : (raw.sha ?? plan.commit);
    const remoteMeta = {
      protocol: plan.protocol,
      machine: plan.machine,
      runId: typeof runId === 'string' ? runId : null,
      sha: typeof effectiveSha === 'string' ? effectiveSha : plan.commit,
      exitCode: Number.isInteger(exitCode) ? exitCode : (manifest?.exitCode ?? 0),
      platform: typeof (manifest?.machine?.platform ?? envelope?.remote?.machine?.platform) === 'string'
        ? (manifest?.machine?.platform ?? envelope?.remote?.machine?.platform)
        : null,
      arch: typeof (manifest?.machine?.arch ?? envelope?.remote?.machine?.arch) === 'string'
        ? (manifest?.machine?.arch ?? envelope?.remote?.machine?.arch)
        : null,
      transport: typeof manifest?.transport === 'string' ? manifest.transport : null,
      timing: sanitizeTiming(manifest?.timing ?? envelope?.remote?.timing),
      verified: verify,
      ...cleanup,
    };

    // 提交号校验：有 manifest 时必须显式存在且严格匹配；无 manifest 但带 raw.sha 时同样校验
    if (manifest) {
      if (typeof manifest.sha !== 'string' || !COMMIT_SHA.test(manifest.sha) || manifest.sha !== plan.commit) {
        throw codedError(
          'remote.commit-mismatch',
          `远端运行记录缺少提交号或与请求的提交（${plan.commit.slice(0, 12)}）不一致。`,
          { exitCode: 4, remote: remoteMeta },
        );
      }
      if (manifest.runId !== undefined && !isValidRunIdForCommit(manifest.runId, plan.commit)) {
        throw codedError(
          'remote.bad-manifest',
          '远端运行记录的 runId 格式无效或与提交号前缀不符。',
          { exitCode: 4, remote: remoteMeta },
        );
      }
      // 运行记录（内联或从路径读的）要与本轮登记或回报的运行编号一致，否则可能是同一提交上一轮留下的；登记与回报冲突也拒收。
      // 只有登记与回报都没有时，内联记录才按它自己的编号认。
      const { conflict, expected } = expectedRunId(recovery.current().runId ?? undefined, reportedRunId(raw, envelope));
      const wanted = expected ?? (raw.manifest !== undefined ? manifest.runId : undefined);
      if (conflict || typeof wanted !== 'string' || manifest.runId !== wanted) {
        throw codedError(
          'remote.run-mismatch',
          '远端运行记录的运行编号与本轮不符，产物与用量都无法核验。',
          { exitCode: 4, remote: remoteMeta },
        );
      }
    } else if (raw.sha !== undefined && raw.sha !== plan.commit) {
      throw codedError(
        'remote.commit-mismatch',
        `远端实际运行的提交（${String(raw.sha).slice(0, 12)}）与请求的提交（${plan.commit.slice(0, 12)}）不一致。`,
        { exitCode: 4, remote: remoteMeta },
      );
    }

    // 远端失败判定（含内层 manifest.error 与 manifest.envelope 失败状态）
    const innerEnvelope = manifest?.envelope;
    const innerEnvelopeFailed = innerEnvelope !== undefined && innerEnvelope !== null && (
      !isPlainObject(innerEnvelope) ||
      innerEnvelope.ok !== true ||
      innerEnvelope.exitCode !== 0 ||
      innerEnvelope.error != null
    );
    const effectiveCode = Number.isInteger(exitCode) ? exitCode : (manifest?.exitCode ?? (envelope?.ok === false ? 1 : 0));
    if (effectiveCode !== 0 ||
        envelope?.ok === false ||
        envelope?.error != null ||
        (manifest?.exitCode !== undefined && manifest.exitCode !== 0) ||
        manifest?.error != null ||
        innerEnvelopeFailed) {
      const errObj = envelope?.error ?? (isPlainObject(innerEnvelope) ? innerEnvelope.error : null) ?? null;
      const errCode = typeof errObj?.code === 'string' && errObj.code ? errObj.code : 'remote.dispatch-failed';
      const errMsg = typeof errObj?.message === 'string' && errObj.message
        ? errObj.message
        : typeof manifest?.error === 'string' && manifest.error
          ? manifest.error
          : `远端作业失败（退出码 ${effectiveCode || (isPlainObject(innerEnvelope) && Number.isInteger(innerEnvelope.exitCode) ? innerEnvelope.exitCode : 1)}）。`;
      const failExitCode = effectiveCode !== 0 ? effectiveCode : (isPlainObject(innerEnvelope) && Number.isInteger(innerEnvelope.exitCode) && innerEnvelope.exitCode !== 0 ? innerEnvelope.exitCode : 1);
      throw codedError(errCode, errMsg, { exitCode: failExitCode, remote: { ...remoteMeta, exitCode: failExitCode } });
    }

    let outputs = [];
    if (verify) {
      const declaredEnvelopeOutputs = Array.isArray(manifest?.envelope?.outputs)
        ? manifest.envelope.outputs
        : Array.isArray(envelope?.outputs)
          ? envelope.outputs
          : [];
      if (!manifest) {
        if (plan.fetch.length > 0 || declaredEnvelopeOutputs.length > 0) {
          throw codedError('remote.missing-manifest', '缺少远端运行记录，无法独立核验产物完整性。', { remote: remoteMeta });
        }
      } else {
        const candidateRoot = artifactRootOverride ?? raw.artifactRoot ?? plan.dest ??
          (resolvedManifestPath && isValidRunIdForCommit(runId, plan.commit)
            ? path.join(path.dirname(resolvedManifestPath), runId)
            : null);
        if (candidateRoot) {
          const resolvedRoot = path.resolve(cwd, candidateRoot);
          const verification = verifyRemoteArtifacts(manifest, resolvedRoot);
          if (!verification.ok) {
            throw codedError(
              'remote.artifact-integrity',
              `远端产物完整性校验失败：${verification.problems.map(p => p.message).join('；')}`,
              { problems: verification.problems, remote: { ...remoteMeta, verified: false } },
            );
          }
          const missingFetch = plan.fetch.filter(req =>
            !verification.verified.some(v => v.path === req || v.path.startsWith(`${req}/`)));
          if (missingFetch.length > 0) {
            throw codedError(
              'remote.missing-fetch',
              `远端未返回声明取回的产物：${missingFetch.join('、')}`,
              { missingFetch, remote: { ...remoteMeta, verified: false } },
            );
          }
          outputs = verification.verified;
        } else {
          // 即使没有显式取回根目录，也绝不跳过 fetchProblems / manifest.files / missingFetch 校验
          if (manifest.fetchProblems !== undefined && manifest.fetchProblems !== null &&
              (!Array.isArray(manifest.fetchProblems) || manifest.fetchProblems.length > 0)) {
            throw codedError('remote.artifact-integrity', '远端运行记录包含取回错误。', { remote: { ...remoteMeta, verified: false } });
          }
          if (!Array.isArray(manifest.files)) {
            throw codedError('remote.artifact-integrity', '远端运行记录缺少有效的 files 数组。', { remote: { ...remoteMeta, verified: false } });
          }
          if (manifest.fetched !== undefined && (!Array.isArray(manifest.fetched) || manifest.fetched.length !== manifest.files.length)) {
            throw codedError('remote.artifact-integrity', '远端运行记录的 fetched 与 files 不一致。', { remote: { ...remoteMeta, verified: false } });
          }
          if (manifest.envelope?.outputs !== undefined && !Array.isArray(manifest.envelope.outputs)) {
            throw codedError('remote.artifact-integrity', '远端运行信封缺少有效的 outputs 数组。', { remote: { ...remoteMeta, verified: false } });
          }
          if (plan.fetch.length > 0 && manifest.files.length === 0) {
            throw codedError(
              'remote.missing-fetch',
              `远端未返回声明取回的产物：${plan.fetch.join('、')}`,
              { missingFetch: [...plan.fetch], remote: { ...remoteMeta, verified: false } },
            );
          }
          if (manifest.files.length > 0 || plan.fetch.length > 0 || declaredEnvelopeOutputs.length > 0) {
            throw codedError('remote.missing-artifact-root', '无法确定本地取回目录以核验产物。', { remote: { ...remoteMeta, verified: false } });
          }
        }
      }
    } else if (Array.isArray(manifest?.files)) {
      outputs = manifest.files
        .filter(f => isPlainObject(f) && typeof f.path === 'string' && typeof f.sha256 === 'string' && Number.isSafeInteger(f.size))
        .map(f => ({ path: f.path, size: f.size, sha256: f.sha256 }));
    }

    return {
      ok: true,
      runId: remoteMeta.runId,
      sha: remoteMeta.sha,
      machine: plan.machine,
      manifestPath: typeof rawManifestPath === 'string' && rawManifestPath ? rawManifestPath : null,
      outputs,
      remote: { ...remoteMeta, exitCode: 0 },
    };
  }
}

/**
 * 构造可接入 loadQueue(dir, { handlers: { remote } }) 的异步作业执行器。
 * 宿主侧的 runner / cliPath / cwd / env / verify / timeoutMs / machinesFile / transport / ssh / shell / root / dest
 * 均严格由工厂选项钉死，作业 payload 不得覆盖或注入。
 */
export function createRemoteJobHandler(options = {}) {
  if (!isPlainObject(options)) throw badArgument('createRemoteJobHandler 选项必须是普通对象。');
  const { runner, cliPath, cwd, env, timeoutMs, verify = true, artifactRoot, defaultMachine, defaultSetup,
    defaultWait, defaultKeep, defaultAllowDirty, machinesFile, transport, ssh, shell, root, dest, reportGraceMs } = options;

  checkBoolean(verify, 'verify');
  if (runner !== undefined && typeof runner !== 'function') throw badArgument('runner 必须是函数。');
  if (cliPath !== undefined) checkPlainString(cliPath, 'cliPath');
  if (!runner && !cliPath) {
    throw badArgument('createRemoteJobHandler 需要提供 runner 函数或显式的 cliPath。');
  }

  async function remoteJobHandler({ job, signal, step, registerRecovery, registerProcess } = {}) {
    signal?.throwIfAborted();
    if (!isPlainObject(job?.payload)) {
      throw badArgument('远程作业的 payload 必须是普通对象。');
    }
    const payload = job.payload;
    const spec = {
      machine: payload.machine ?? defaultMachine,
      commit: payload.commit,
      command: payload.command,
      epoch: payload.epoch ?? job.attempt, leaseEpoch: payload.leaseEpoch, fencingToken: payload.fencingToken,
      ...(payload.fetch !== undefined && { fetch: payload.fetch }),
      ...((payload.setup ?? defaultSetup) !== undefined && { setup: payload.setup ?? defaultSetup }),
      ...((payload.wait ?? defaultWait) !== undefined && { wait: payload.wait ?? defaultWait }),
      ...((payload.keep ?? defaultKeep) !== undefined && { keep: payload.keep ?? defaultKeep }),
      ...((payload.allowDirty ?? defaultAllowDirty) !== undefined && { allowDirty: payload.allowDirty ?? defaultAllowDirty }),
      // 以下传输与落盘路径选项严格由宿主工厂参数钉死，不接受作业 payload 覆盖：
      ...(dest !== undefined && { dest }),
      ...(machinesFile !== undefined && { machinesFile }),
      ...(transport !== undefined && { transport }),
      ...(ssh !== undefined && { ssh }),
      ...(shell !== undefined && { shell }),
      ...(root !== undefined && { root }),
    };

    const run = () => dispatchRemoteJob(spec, {
      runner, cliPath, cwd, env, signal, timeoutMs, verify, artifactRoot,
      currentEpoch: () => signal?.aborted ? undefined : job.attempt,
      ...(reportGraceMs !== undefined && { reportGraceMs }),
      ...(typeof registerRecovery === 'function' && { onRecover: registerRecovery }),
      ...(typeof registerProcess === 'function' && { onProcess: registerProcess }),
      ...(typeof job.instance === 'string' && { instance: job.instance }),
    });

    return typeof step === 'function' ? step('remote-dispatch', run) : run();
  }
  const refetched = new Map();
  const machineArgs = [];
  for (const [flag, value] of [['--machines', machinesFile], ['--transport', transport], ['--ssh', ssh], ['--shell', shell], ['--root', root]]) {
    if (value !== undefined) pushOption(machineArgs, flag, value);
  }
  // 重启后补账：队列把待补账事件里落盘的找回标识与已收到的用量交回来；运行记录读得到、与已收到的按字段合并后用量完整才交回，
  // 否则交回 undefined，继续待补账。
  remoteJobHandler.recoverCost = (recover, received) => {
    if (!isPlainObject(recover) || recover.kind !== RECOVER_KIND || typeof recover.manifestPath !== 'string' ||
        !path.isAbsolute(recover.manifestPath) || typeof recover.commit !== 'string' || !COMMIT_SHA.test(recover.commit) ||
        typeof recover.runId !== 'string') {
      return undefined; // 不知道运行记录在哪、或不知道该是哪一次运行：找不回，保持待补账
    }
    let read = readRunRecord(recover.manifestPath, recover.commit, recover.runId);
    // 本机没有这份记录（断连、控制机被强杀），或那份还标着不完整（收尾时还有后代在跑）：按运行编号向工作站重取，
    // 同一轮最多每 REFETCH_RETRY_MS 取一次，取不到就保持待补账
    const last = refetched.get(recover.runId);
    if ((read === undefined || (read && read.record.usage === 'incomplete')) && cliPath && typeof recover.machine === 'string' &&
        (last === undefined || performance.now() - last >= REFETCH_RETRY_MS)) {
      refetched.set(recover.runId, performance.now());
      spawnSync(process.execPath, [cliPath, 'fetch', recover.machine, '--run', recover.runId, '--json', ...machineArgs], { cwd, env, stdio: 'ignore', timeout: REFETCH_MS, windowsHide: true });
      read = readRunRecord(recover.manifestPath, recover.commit, recover.runId);
    }
    if (!read) return undefined;
    // 落盘过缺项的：只有新的（内容变了）、标明完整的运行记录才证明补齐了
    if (Array.isArray(recover.usageGaps) && recover.usageGaps.length > 0 &&
        (read.record.usage !== 'complete' || read.digest === recover.recordDigest)) return undefined;
    const merged = mergeUsage(received, costFromRecord(read.record));
    return usageComplete(merged, { record: read.record }) ? merged : undefined;
  };
  return remoteJobHandler;
}
