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

/**
 * 懒加载 forma 的 WASM：一张片子里只用一次几何卡时，不该为主进程付加载代价。
 *
 * 优先按 package.json 里声明的依赖包名引用（file:packages/forma），不按路径伸出 beiming/ 目录。
 * 它登记在 devDependencies：`npm ci --omit=dev` 之后 node_modules 里可能没有这个包（实测 npm 11 省掉、npm 10 仍建软链），
 * 此时才退回随源码交付的 packages/forma 入口。只探「包在不在」，不捕获 Forma 模块内部的任何错误。
 */
function loadForma() {
  try {
    import.meta.resolve('beiming-forma-3d');
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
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
