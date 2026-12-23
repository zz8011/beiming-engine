// beiming-page 宿主注入契约（v2.2.0 公开契约）：外部宿主显式注入 page 宿主适配器，替代仓内硬编码的无头浏览器启动路径。
// 契约红线：pageHost 必须是带 launch(opts) 的普通对象；launch 必须交回 { newPage, close }；
// 注入对象不得携带可执行字符串钩子（禁任意 shell 命令拼接）；launch 同步/异步抛错一律 fail-closed 上抛标准错误码。
// SPDX-License-Identifier: MIT
export class PageHostError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'PageHostError';
    this.code = code;
  }
}

// pageHost 注入体只允许普通对象：validate 后会浅拷贝 + freeze，挂在原型链上的 launch 会丢失，
// 故 class 实例 / Object.create(customProto) 必须在副作用前拒绝，Object.create(null) 与字面量合法。
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
// 句柄（如 launch 返回的 browser）允许 class 实例：newPage/close 合法地挂在原型链上，只看自身可及性。
const isObjectHandle = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** pageHost 契约校验（fail-closed）：通过返回冻结副本，失败抛 PageHostError('pagehost.invalid')。 */
export function validatePageHost(pageHost) {
  if (!isPlainObject(pageHost)) throw new PageHostError('pagehost.invalid', 'pageHost 必须是普通对象（class 实例会因浅拷贝丢失原型链上的 launch）');
  for (const [key, value] of Object.entries(pageHost)) {
    if (typeof value === 'string' && /[;&|`$()]/.test(value)) {
      throw new PageHostError('pagehost.invalid', `pageHost.${key} 不允许携带可执行字符串`);
    }
  }
  if (typeof pageHost.launch !== 'function') throw new PageHostError('pagehost.invalid', 'pageHost.launch 必须是函数');
  return Object.freeze({ ...pageHost });
}

/**
 * 经注入宿主启动浏览器句柄：入参必须已经过了 validatePageHost（startSource 入口是唯一校验点，这里不再重复）。
 * launch 抛错（同步或异步）包成 'pagehost.launch-failed'；返回值缺 newPage/close 视作契约违约。
 * opts 原样透传（含 signal / 超时），由宿主自己遵守取消。
 */
export async function launchPageHost(pageHost, opts = {}) {
  let browser;
  try {
    browser = await pageHost.launch(opts);
  } catch (e) {
    throw new PageHostError('pagehost.launch-failed', `pageHost.launch 失败：${e?.message ?? e}`, { cause: e });
  }
  if (!isObjectHandle(browser) || typeof browser.newPage !== 'function' || typeof browser.close !== 'function') {
    throw new PageHostError('pagehost.invalid', 'pageHost.launch 必须交回带 newPage 与 close 的句柄');
  }
  return browser;
}
