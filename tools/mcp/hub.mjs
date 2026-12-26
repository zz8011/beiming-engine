// 北冥引擎 · MCP 离线工具面的唯一分派入口：docs / spec / edits / fold_copies / preview 都从这里进，别处不再各拼一套。
// 约束：工具声明（名称、入参 schema）的唯一真源是 core/api/contract.mjs，这里只做分派；接进 beiming mcp connect 要在契约层加动词，不能绕过它。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { invalid } from '../../core/api/errors-helper.mjs';
import { fitSliceToTokens } from '../../core/api/index/index.mjs';
import { catDoc, findDocs, lookupSpec } from '../offline-docs/index.mjs';
import { fitPreview, foldCopies } from './compact.mjs';
import { applyEditsToFile } from './edits.mjs';

export const OFFLINE_TOOL_NAMES = Object.freeze(['docs', 'spec', 'edits', 'fold_copies', 'preview']);
// 回包硬预算：与 docs 索引同口径（<= 1,200 tokens）。
export const OFFLINE_TOKEN_BUDGET = 1200;
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * 分派一次离线工具调用。opts.sandboxRoot 是 edits / preview 唯一许可的读写根（缺省即 Fail-Closed 拒绝）。
 * 校验失败抛 CoreError（带 didYouMean 近似候选），由传输层统一包成错误信封。
 */
export async function callOfflineTool(name, args, opts = {}) {
  if (!OFFLINE_TOOL_NAMES.includes(name)) throw invalid(`离线工具名（${OFFLINE_TOOL_NAMES.join(' / ')}）`, '/name', name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('参数对象', '/arguments', args);
  if (name === 'docs') {
    if (args.op !== undefined && args.op !== 'find' && args.op !== 'cat') throw invalid('find 或 cat', '/arguments/op', args.op);
    return args.op === 'cat' ? catDoc(args.id) : findDocs(args.q ?? args.query);
  }
  if (name === 'spec') return lookupSpec(args.symbol);
  if (name === 'edits') return applyEditsToFile(args.file, args.edits, opts);
  if (name === 'fold_copies') {
    const items = foldCopies(args.items);
    // 折叠前后的字节数一并回给调用方：缩减多少是实测出来的，不是估的。
    return { total: args.items.length, groups: items.length, bytes: [bytesOf(args.items), bytesOf(items)], items: fitSliceToTokens(items, OFFLINE_TOKEN_BUDGET - 80) };
  }
  return fitPreview(args.file, { ...opts, show: args.show });
}
