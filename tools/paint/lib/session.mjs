// 绘制会话以输入摘要标识，逐张保存视角图，最后更新会话记录。
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../../engine/production/io.js';
import { acquireLock } from '../../../engine/render/lib/lock.mjs';
import { CliError, sha256 } from '../../../core/foundation/cli.mjs';
import { decodePng } from '../../../core/foundation/png.mjs';

export const SESSION_SCHEMA = 'beiming-paint-session/v1';
export const RUN_FILE = 'paint-run.json';
const LOCK_FILE = RUN_FILE + '.lock';

function compareKeys(a, b) {
  // 同一非基本平面码点占两个 UTF-16 码元，不能用默认的码元排序。
  for (let i = 0; i < Math.min(a.length, b.length);) {
    const x = a.codePointAt(i), y = b.codePointAt(i);
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

export function stableJson(v) {
  const ancestors = new Set();
  function encode(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) {
      return JSON.stringify(value);
    }
    const array = Array.isArray(value);
    if (!array && (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype)) {
      throw new TypeError('会话输入只接受普通 JSON 值与有限数');
    }
    if (ancestors.has(value)) throw new TypeError('会话输入含循环引用');
    ancestors.add(value);
    let json;
    if (array) {
      json = '[' + Array.from(value, encode).join(',') + ']';
    } else {
      const fields = [];
      for (const key of Object.keys(value).sort(compareKeys)) {
        const item = value[key];
        if (item !== undefined) fields.push(JSON.stringify(key) + ':' + encode(item));
      }
      json = '{' + fields.join(',') + '}';
    }
    ancestors.delete(value);
    return json;
  }
  return encode(v);
}

export const sessionKey = inputs => sha256(stableJson(inputs)).slice(0, 16);

function recordError(message) {
  return new CliError('contract.paint-session', message, { hint: '删掉这个输出目录重跑' });
}

// 空段、. 和 .. 都不收：同一个文件只有一种写法，保留名和登记名才能按字面比。
const relative = rel => typeof rel === 'string' && !path.win32.parse(rel).root && !rel.includes('\\') &&
  rel.split('/').every(part => part && part !== '.' && part !== '..');

// 从输出根目录往下逐段检查，任一段是符号链接就拒绝，读写不会被引到目录外；不存在的段不算错。
function inside(root, rel) {
  const seen = [];
  for (const part of rel.split('/')) {
    if (!part || part === '.') continue;
    seen.push(part);
    let stat;
    try { stat = fs.lstatSync(path.join(root, ...seen)); } catch { break; }
    if (stat.isSymbolicLink()) {
      throw new CliError('contract.paint-session', `输出目录里的 ${seen.join('/')} 是符号链接，不能跟着它读写目录外的文件`, {
        hint: '把它换成普通目录或文件',
      });
    }
  }
  return path.join(root, rel);
}

function outputPath(dir, rel) {
  if (!relative(rel)) throw new CliError('contract.paint-session', '产物路径必须相对输出目录', { hint: '用正斜杠分隔目录' });
  return inside(dir, rel);
}

function viewFile(id) {
  if (!Number.isSafeInteger(Number(id)) || !/^(0|[1-9]\d*)$/.test(id)) throw recordError('会话中的视角号必须是非负整数');
  return `views/${id}.png`;
}

function writeFile(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, data);
  } catch (error) {
    throw new CliError('failure.paint-write', `写入 ${path.basename(file)} 失败：${error.message}`, { hint: '检查输出目录和可用空间' });
  }
}

function save(s, changes) {
  writeFile(inside(s.dir, RUN_FILE), JSON.stringify({ ...s.data, ...changes }, null, 1) + '\n');
  Object.assign(s.data, changes);
}

function matches(dir, rel, digest) {
  if (!relative(rel)) return false;
  const file = inside(dir, rel);
  try { return sha256(fs.readFileSync(file)) === digest; } catch { return false; }
}

function loadRecord(file, inputs, mesh, createdAt) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { schema: SESSION_SCHEMA, id: sessionKey(inputs), inputs, mesh, createdAt, plan: null, views: {}, calls: 0, partial: true, outputs: [] };
    }
    throw recordError(`会话记录读不出来：${error.message}`);
  }
  if (data?.schema !== SESSION_SCHEMA) throw recordError(`会话记录的 schema 不是 ${SESSION_SCHEMA}`);
  if (data.inputs === undefined || !data.views || typeof data.views !== 'object' || Array.isArray(data.views)) {
    throw recordError('会话记录读不出来：缺少输入或视角表');
  }
  if (stableJson(data.inputs) !== stableJson(inputs)) {
    throw new CliError('usage.paint-session-mismatch', '这个输出目录里是另一次绘制（输入不同）', { hint: '换一个 --out，或删掉旧目录' });
  }
  if (data.retry !== undefined && data.retry !== null) {
    const r = data.retry;
    const validIds = list => Array.isArray(list) && list.every(v => Number.isSafeInteger(v) && v >= 0);
    if (!r || typeof r !== 'object' || Array.isArray(r) || !Number.isSafeInteger(r.attempt) || r.attempt < 0
      || !validIds(r.targets) || !validIds(r.done)) {
      throw recordError('会话记录里的重试状态格式不对');
    }
  }
  return data;
}

export function openSession(dir, { inputs, mesh, createdAt }) {
  if (typeof createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(createdAt)) throw new TypeError('createdAt 必须是日期时间字符串');
  const mkdir = target => {
    try { fs.mkdirSync(target, { recursive: true }); } catch (error) {
      throw new CliError('failure.paint-write', `建立输出目录失败：${error.message}`, { hint: '检查输出目录权限' });
    }
  };
  mkdir(dir);
  const root = fs.realpathSync(dir);
  const file = inside(root, RUN_FILE);
  inside(root, LOCK_FILE);
  const release = acquireLock(file);
  try {
    if (!fs.existsSync(file)) {
      const [other] = fs.readdirSync(root).filter(name => name !== LOCK_FILE).sort();
      if (other !== undefined) {
        throw new CliError('contract.paint-session', `输出目录里已有 ${other}，但没有会话记录，开新会话会盖掉它`, {
          hint: '换一个不存在或空的输出目录',
        });
      }
    }
    const data = loadRecord(file, inputs, mesh, createdAt);
    const warnings = [];
    let dropped = false;
    for (const id of Object.keys(data.views).sort((a, b) => Number(a) - Number(b))) {
      if (matches(root, viewFile(id), data.views[id]?.sha256)) continue;
      delete data.views[id];
      data.partial = true;
      dropped = true;
      warnings.push({ code: 'paint.view-dropped', message: `视角 ${id} 的图缺失或校验不符，会重画`, hint: null });
    }
    if (dropped && data.retry !== undefined) delete data.retry;
    const session = { dir: root, data, warnings, release };
    save(session, {});
    mkdir(inside(root, 'views'));
    return session;
  } catch (error) {
    release();
    throw error;
  }
}

export function setPlan(s, plan) {
  if (s.data.plan !== null) return s.data.plan;
  const stored = {
    views: plan.views.map(({ id, position, dir, tanHalf, aspect, near, far }) => ({
      id, position: Array.from(position), dir: Array.from(dir), tanHalf, aspect, near, far,
    })),
    waves: Array.from(plan.waves, wave => Array.from(wave)),
    parent: Array.from(plan.chain.parent),
  };
  save(s, { plan: stored });
  return stored;
}

export const viewOrder = s => s.data.plan.waves.flat();
export const pendingViews = s => viewOrder(s).filter(id => !Object.hasOwn(s.data.views, id));

const callCount = record => (Number.isSafeInteger(record?.calls) && record.calls >= 0 ? record.calls : 0);

/** 出图前先记一次：出图服务按次计费，失败、被取消、图没存下来的那次也算。返回累计次数。 */
export function countCall(s) {
  const calls = callCount(s.data) + 1;
  save(s, { calls });
  return calls;
}

/** 只读：记录里图还在、摘要对得上的视角数（开会话时其余的会被丢掉重画）。 */
export function intactViews(dir, record) {
  let n = 0;
  for (const [id, view] of Object.entries(record?.views ?? {})) {
    try { if (matches(dir, viewFile(id), view?.sha256)) n++; } catch { /* 视角号不对或路径上有符号链接：当作要重画 */ }
  }
  return n;
}

export function recordView(s, id, png, { requestId, backend, retry } = {}) {
  const file = viewFile(id);
  // 视角图是会话自定的固定名：没登记的同名图只会是上次写完图、没来得及记账的残留，允许替换；产物不享受这个例外。
  const output = put(s, file, png, true);
  const view = { file, sha256: output.sha256, requestId, backend };
  const changes = { views: { ...s.data.views, [id]: view }, partial: true };
  if (retry !== undefined) changes.retry = retry;
  save(s, changes);
}

export function readView(s, id) {
  const file = viewFile(id);
  let png;
  const full = inside(s.dir, file);
  try { png = fs.readFileSync(full); } catch { /* 缺失与摘要不符都需要续跑。 */ }
  if (!png || sha256(png) !== s.data.views[id]?.sha256) {
    throw new CliError('contract.paint-session', `视角 ${id} 的图在本次运行中被改动`, { hint: '重跑同一命令' });
  }
  try { return decodePng(png); } catch (error) {
    throw new CliError('contract.paint-session', `视角 ${id} 的图无法解码：${error.message}`, { hint: '检查视角图的 PNG 格式' });
  }
}

function put(s, rel, data, replaceable, claim) {
  const file = outputPath(s.dir, rel);
  if ([RUN_FILE, LOCK_FILE].includes(rel)) {
    throw new CliError('contract.paint-session', `产物不能叫 ${rel}：这个名字留给会话自己`, { hint: '换一个产物名' });
  }
  if (!replaceable) {
    if (fs.existsSync(file)) {
      throw new CliError('contract.paint-session', `输出目录里已有 ${rel}，它不是这次会话登记过的产物，不覆盖`, {
        hint: '挪走这个文件，或换一个空的输出目录',
      });
    }
    claim?.();
  }
  writeFile(file, data);
  return { path: rel, sha256: sha256(data) };
}

export function writeOutput(s, rel, data) {
  const outputs = Array.isArray(s.data.outputs) ? s.data.outputs : [];
  // 先记账再写：写完产物、没来得及收尾就中断时，续跑认得这是会话自己的文件。
  return put(s, rel, data, outputs.some(output => output?.path === rel),
    () => save(s, { outputs: [...outputs, { path: rel, sha256: sha256(data) }], partial: true }));
}

export function finishSession(s, outputs) {
  save(s, { outputs, partial: false });
}

export function sessionDone(s) {
  const { partial, outputs } = s.data;
  return partial === false && Array.isArray(outputs) && outputs.length > 0 &&
    outputs.every(output => matches(s.dir, output?.path, output?.sha256));
}
