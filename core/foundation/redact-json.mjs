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
