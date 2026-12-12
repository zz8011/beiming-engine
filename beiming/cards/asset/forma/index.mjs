// 卡 asset.forma：把 packages/forma（beiming-forma 几何内核）接进北冥的资产层。
//
// 定位：glb-bridge 负责「已有一份 GLB 时怎么校验并装进 three 场景」；本卡负责
// 「从 Forma-Pipe 源码生成那份 GLB」。两者串起来就是：源码 -> 几何 -> 场景。
//
// 走的是 forma 的 WASM 通道（依赖包 beiming-forma-3d，即 packages/forma：lib/index.mjs -> wasm/beiming-forma.wasm），
// 因此不需要 Rust 工具链、不需要子进程、毫秒级返回。依据见 docs/rights/forma-merge.md。
//
// 这个文件只做「参数校验 + 调 forma + 形状归一」，几何正确性由 forma 自己保证
// （它出的是水密、无流形的多边形实体）。不对 GLB 做二次解析——那是 glb-bridge 的事。
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** forma 支持的导出格式（与 packages/forma/lib/edge.mjs 的 exportMesh 对齐）。 */
export const FORMA_FORMATS = Object.freeze(['glb', 'step', '3mf', 'stl', 'obj']);

/** 逐项校验允许的键，多一个少一个都报错——与本仓库其它卡的口径一致。 */
function checkAllowedKeys(what, obj, allowed) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      throw new Error(`${what} 不认识字段 ${JSON.stringify(k)}；可用的是 ${allowed.join(' / ')}`);
    }
  }
}

function fail(message) {
  throw new Error(`asset.forma：${message}`);
}

const FORMA_PKG_REL = join('node_modules', 'beiming-forma-3d');

function hasPackageEntry(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * Node 的模块符号链接模式（last-flag-wins）。env 缺省或传 null/undefined 时回退 process.env，显式传 {} 则不受全局影响。
 * 初态由 NODE_PRESERVE_SYMLINKS === '1' 决定；随后按序扫描 NODE_OPTIONS 词法 token 与 execArgv 独立
 * token（后者覆盖前者），遇 --preserve-symlinks / --preserve_symlinks 置开启、遇 --no- 变体置关闭；
 * 遇独立的 -- token 停止（其后是脚本参数）；双引号内的文本属于同一个 token，不算开关。
 * NODE_OPTIONS 按 Node 的 ParseNodeOptionsEnvVar 规则仅以 ASCII 空格 0x20 拆词，TAB/LF 属于值内字符。
 */
export function preservesModuleSymlinks(execArgv, env = process.env) {
  const effectiveEnv = env ?? process.env;
  let on = effectiveEnv.NODE_PRESERVE_SYMLINKS === '1';
  const tokens = [
    ...((effectiveEnv.NODE_OPTIONS ?? '').match(/(?:[^ "]|"(?:\\.|[^"\\])*")+/gu) ?? []),
    ...(execArgv ?? []),
  ];
  for (const raw of tokens) {
    const token = raw.replaceAll('"', '');
    if (token === '--') break;
    if (token === '--preserve-symlinks' || token === '--preserve_symlinks') on = true;
    else if (token === '--no-preserve-symlinks' || token === '--no_preserve_symlinks') on = false;
  }
  return on;
}

const preserveSymlinksAtStartup = preservesModuleSymlinks(process.execArgv, process.env);

const FORMA_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * 导入期快照：本卡目录在导入那一刻是否处于符号链接路径（异常安全按 false）。
 * 只有导入期已走符号链接布局（如 EXP-PR184-P2-5：启动开启但导入期临时清空 env、求值前恢复）
 * 才允许求值期回退重读 process.env；关闭启动、导入后目录迁址再改 env 的场景不得据此静默回退。
 */
let symlinkedAtImport = false;
try {
  symlinkedAtImport = realpathSync(FORMA_DIR) !== FORMA_DIR;
} catch {
  symlinkedAtImport = false;
}

/**
 * 无参默认路径是否按保留符号链接解析：启动期快照，或导入期处于符号链接布局且求值时 process.env 开启。
 * 启动期已开启但随后被删改仍按开启（快照兜底）；导入期被临时清空但求值前已恢复则按当前 env 解析。
 */
function preservesSymlinksNow() {
  return preserveSymlinksAtStartup || (symlinkedAtImport && preservesModuleSymlinks(process.execArgv, process.env));
}

/** 沿当前模块所在目录的祖先链检查 node_modules/beiming-forma-3d 是否存在已安装条目。 */
function hasInstalledFormaPackage() {
  const start = FORMA_DIR;
  const walk = (dir) => {
    for (let cur = dir; ; cur = dirname(cur)) {
      if (hasPackageEntry(join(cur, FORMA_PKG_REL))) return true;
      if (dirname(cur) === cur) return false;
    }
  };
  if (walk(start)) return true;
  if (preservesSymlinksNow()) return false;
  let real;
  try {
    real = realpathSync(start);
  } catch {
    return false;
  }
  return real !== start && walk(real);
}

/**
 * 懒加载 forma 的 WASM：一张片子里只用一次几何卡时，不该为主进程付加载代价。
 *
 * 优先按 package.json 声明的依赖包名引用（file:packages/forma），仅当祖先 node_modules 中
 * 未安装 beiming-forma-3d 时退回随源码交付的 packages/forma 入口；已安装包（含无 exports 且
 * main 指向缺失文件的旧式包）以及模块内部错误一律原样抛出，绝不静默回退。
 */
function loadForma() {
  try {
    import.meta.resolve('beiming-forma-3d');
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || hasInstalledFormaPackage()) throw error;
    return import(new URL('../../../../packages/forma/lib/index.mjs', import.meta.url).href);
  }
  return import('beiming-forma-3d');
}

let formaPromise = null;
function forma() {
  formaPromise ??= loadForma();
  return formaPromise;
}

/**
 * 求值一段 Forma-Pipe 源码，交出几何观测（水密、流形、零件表）。
 * @param {string} code Forma-Pipe 源码
 * @returns {Promise<{ok: boolean, text: string}>}
 */
export async function evaluate(code) {
  if (typeof code !== 'string' || !code.trim()) fail('code 必须是非空字符串（Forma-Pipe 源码）');
  const { evalPipe } = await forma();
  const obs = await evalPipe(code, { strict: true });
  if (!obs || obs.ok !== true) {
    fail(`Forma-Pipe 求值失败：${String(obs?.text ?? '没有回包').slice(0, 400)}`);
  }
  return { ok: true, text: String(obs.text ?? '') };
}

/**
 * 把 Forma-Pipe 源码导出成指定格式的字节。
 * @param {string} code Forma-Pipe 源码
 * @param {string} format 见 FORMA_FORMATS
 * @returns {Promise<Uint8Array>}
 */
export async function exportBytes(code, format = 'glb') {
  if (typeof code !== 'string' || !code.trim()) fail('code 必须是非空字符串（Forma-Pipe 源码）');
  if (!FORMA_FORMATS.includes(format)) {
    fail(`不支持的导出格式 ${JSON.stringify(format)}；可用的是 ${FORMA_FORMATS.join(' / ')}`);
  }
  const { exportMesh } = await forma();
  const bytes = await exportMesh(code, format, { strict: true });
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) fail(`导出 ${format} 拿到空结果`);
  return bytes;
}

/**
 * 出 PNG 四视图预览。
 * @param {string} code Forma-Pipe 源码
 * @param {number} size 边长像素
 * @returns {Promise<Uint8Array>}
 */
export async function renderPreview(code, size = 512) {
  if (typeof code !== 'string' || !code.trim()) fail('code 必须是非空字符串（Forma-Pipe 源码）');
  if (!Number.isInteger(size) || size < 64 || size > 4096) fail(`size 必须是 [64, 4096] 内的整数，给的是 ${size}`);
  const { renderPng } = await forma();
  return renderPng(code, size, { strict: true });
}

/**
 * 出 SVG 工程蓝图（带尺寸标注）。
 * @param {string} code Forma-Pipe 源码
 * @returns {Promise<string>}
 */
export async function renderBlueprint(code) {
  if (typeof code !== 'string' || !code.trim()) fail('code 必须是非空字符串（Forma-Pipe 源码）');
  const { drawSvg } = await forma();
  return String(await drawSvg(code, { strict: true }));
}

/**
 * 取 Forma-Pipe 的语法规格（可给 agent 当提示词用）。
 * @param {{topic?: string, gbnf?: boolean}} [opts]
 * @returns {Promise<string>}
 */
export async function describe(opts = {}) {
  checkAllowedKeys('opts', opts, ['topic', 'gbnf']);
  const { getSpec, getSpecTopic } = await forma();
  if (opts.topic !== undefined) {
    if (typeof opts.topic !== 'string' || !opts.topic.trim()) fail('opts.topic 必须是非空字符串');
    return String(await getSpecTopic(opts.topic));
  }
  return String(await getSpec(opts.gbnf ? { gbnf: true } : {}));
}

/**
 * 卡入口（shape = create）：从 Forma-Pipe 源码产出 GLB，交给下游的 glb-bridge 装进场景。
 *
 * params：
 *   code   string  必填，Forma-Pipe 源码
 *   format string  默认 'glb'，见 FORMA_FORMATS
 *   withPreview boolean 默认 false，true 时同时出 512px PNG 预览
 *
 * @returns {Promise<{ok: true, format: string, bytes: Uint8Array, size: number, preview?: Uint8Array}>}
 */
export async function create(rawParams = {}) {
  if (rawParams === null || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
    fail('params 必须是普通对象');
  }
  checkAllowedKeys('params', rawParams, ['code', 'format', 'withPreview']);
  const format = rawParams.format ?? 'glb';
  const withPreview = rawParams.withPreview ?? false;
  if (typeof withPreview !== 'boolean') fail('params.withPreview 必须是布尔值');

  const bytes = await exportBytes(rawParams.code, format);
  const out = { ok: true, format, bytes, size: bytes.length };
  if (withPreview) out.preview = await renderPreview(rawParams.code, 512);
  return out;
}
