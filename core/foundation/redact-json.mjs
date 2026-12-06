// 北冥引擎 · 凭据脱敏的纯正则与文本扫描（零依赖，不读环境、不碰磁盘）。
// 对象键、JSON 键与纯文本 `KEY=VALUE` / `KEY: VALUE` 共用同一张凭据键表，避免两处白名单漂移。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

/** 凭据键名：对象键与 JSON 键用这一条（`[_-]key$` 只在键名结尾生效）。 */
export const SECRET_KEY = /(token|secret|passw(?:or)?d|(?:api|minimax|openai|anthropic|gemini|access|private)[-_]?key|[_-]key$|authorization|cookie|credential)/i;

/**
 * 纯文本脱敏规则：`[正则, 替换]`，按顺序依次替换。
 * 第 6 条（下标 5）覆盖全部已登记凭据键与任意 `xxx_key` / `xxx-key`；最后一条把 `Cookie:` 头整段吃到行尾。
 */
export const SECRET_TEXT = [
  [/\bAuthorization:[ \t]*(?:Digest[ \t]+[^\r\n]*|(?:Bearer|Basic|Token|ApiKey)[ \t]+\S+)/gi, 'Authorization: [已脱敏]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已脱敏]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/gi, '[令牌]'],
  [/\b(?:tok|token)_[A-Za-z0-9_-]{8,}\b/gi, '[令牌]'],
  [/\bbm[aw]_[0-9a-f]{16,}\b/gi, '[令牌]'],
  [/((?:token|secret|passw(?:or)?d|credential|authorization|cookie|(?:api|minimax|openai|anthropic|gemini|access|private)[-_]?key|(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+[-_]key)\s*[=:]\s*)(['"]?)[^\s"',;&]+/gi, '$1$2[已脱敏]'],
  [/(https?|wss?):\/\/[^\s/@:]*:[^\s/@]+@/gi, '$1://[已脱敏]@'],
  [/\bCookie[ \t]*:[ \t]*[^\r\n]*/gi, 'Cookie: [已脱敏]'],
];

/** 文本脱敏：先按 JSON 键替换整值，再按纯文本规则替换。 */
export function redactText(text) {
  let out = redactJsonText(text, SECRET_KEY);
  for (const [re, rep] of SECRET_TEXT) out = out.replace(re, rep);
  return out;
}

function valueEnd(text, start) {
  const first = text[start];
  if (first !== '"' && first !== '[' && first !== '{') {
    let end = start;
    while (end < text.length && !/[\s,}\]]/.test(text[end])) end++;
    return end;
  }
  let quoted = first === '"';
  let depth = quoted ? 0 : 1;
  for (let index = start + 1; index < text.length; index++) {
    const char = text[index];
    if (quoted && char === '\\') index++;
    else if (char === '"') {
      quoted = !quoted;
      if (!quoted && !depth) return index + 1;
    } else if (!quoted && (char === '[' || char === '{')) depth++;
    else if (!quoted && (char === ']' || char === '}') && --depth === 0) return index + 1;
  }
  return text.length;
}

export function redactJsonText(text, secretKey) {
  const tokens = /("(?:[^"\\]|\\.)*")\s*:\s*/g;
  let result = '';
  let copied = 0;
  for (let token; (token = tokens.exec(text));) {
    let key;
    try { key = JSON.parse(token[1]); } catch { continue; }
    if (!secretKey.test(key)) continue;
    result += text.slice(copied, tokens.lastIndex) + '"[已脱敏]"';
    copied = tokens.lastIndex = valueEnd(text, tokens.lastIndex);
  }
  return result + text.slice(copied);
}
