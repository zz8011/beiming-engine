// Minimal zero-dependency TOML document parser for Cargo.toml, pyproject.toml, and deny.toml.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

export function parseTomlDocument(sourceText) {
  const text = String(sourceText || '').replace(/^\uFEFF/, '');
  const len = text.length;
  let i = 0;

  const root = Object.create(null);
  let current = root;
  const declaredTables = []; // { segments: string[], isArray: boolean }

  function isWs(ch) {
    return ch === ' ' || ch === '\t';
  }

  function isNewline(ch) {
    return ch === '\n' || ch === '\r';
  }

  function skipInlineWs() {
    while (i < len && isWs(text[i])) i++;
  }

  function skipComment() {
    if (text[i] === '#') {
      while (i < len && !isNewline(text[i])) i++;
    }
  }

  function skipWsAndComments() {
    while (i < len) {
      if (isWs(text[i]) || isNewline(text[i])) {
        i++;
      } else if (text[i] === '#') {
        skipComment();
      } else {
        break;
      }
    }
  }

  function consumeNewlineOrEof() {
    skipInlineWs();
    skipComment();
    if (i >= len) return;
    if (text[i] === '\r') {
      i++;
      if (text[i] === '\n') i++;
      return;
    }
    if (text[i] === '\n') {
      i++;
      return;
    }
    throw new Error(`unexpected character "${text[i]}" at offset ${i}`);
  }

  function parseBasicEscape() {
    if (i >= len) throw new Error('unterminated escape sequence in TOML basic string');
    const esc = text[i++];
    if (esc === 'b') return '\b';
    if (esc === 't') return '\t';
    if (esc === 'n') return '\n';
    if (esc === 'f') return '\f';
    if (esc === 'r') return '\r';
    if (esc === '"') return '"';
    if (esc === '\\') return '\\';
    if (esc === 'u' || esc === 'U') {
      const hexLen = esc === 'u' ? 4 : 8;
      const hex = text.slice(i, i + hexLen);
      if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) {
        throw new Error(`invalid unicode escape "\\${esc}${hex}" at offset ${i}`);
      }
      i += hexLen;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    throw new Error(`invalid escape "\\${esc}" at offset ${i}`);
  }

  function parseBasicString() {
    i++; // opening "
    let out = '';
    while (i < len) {
      const ch = text[i++];
      if (ch === '"') return out;
      if (ch === '\\') {
        out += parseBasicEscape();
      } else if (isNewline(ch)) {
        throw new Error(`unterminated basic string at offset ${i}`);
      } else {
        out += ch;
      }
    }
    throw new Error('unterminated basic string at EOF');
  }

  function parseMultilineBasicString() {
    i += 3; // opening """
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    let out = '';
    while (i < len) {
      if (text.startsWith('"""', i)) {
        i += 3;
        let extra = 0;
        while (text[i] === '"' && extra < 2) {
          out += '"';
          i++;
          extra++;
        }
        return out;
      }
      const ch = text[i++];
      if (ch === '\\') {
        const save = i;
        while (i < len && isWs(text[i])) i++;
        if (i < len && isNewline(text[i])) {
          while (i < len && (isWs(text[i]) || isNewline(text[i]))) i++;
          continue;
        }
        i = save;
        out += parseBasicEscape();
      } else {
        out += ch;
      }
    }
    throw new Error('unterminated multiline basic string at EOF');
  }

  function parseLiteralString() {
    i++; // opening '
    const start = i;
    while (i < len) {
      const ch = text[i];
      if (ch === '\'') {
        const out = text.slice(start, i);
        i++;
        return out;
      }
      if (isNewline(ch)) {
        throw new Error(`unterminated literal string at offset ${i}`);
      }
      i++;
    }
    throw new Error('unterminated literal string at EOF');
  }

  function parseMultilineLiteralString() {
    i += 3; // opening '''
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    let out = '';
    while (i < len) {
      if (text.startsWith('\'\'\'', i)) {
        i += 3;
        let extra = 0;
        while (text[i] === '\'' && extra < 2) {
          out += '\'';
          i++;
          extra++;
        }
        return out;
      }
      out += text[i++];
    }
    throw new Error('unterminated multiline literal string at EOF');
  }

  function parseString() {
    if (text.startsWith('"""', i)) return parseMultilineBasicString();
    if (text[i] === '"') return parseBasicString();
    if (text.startsWith('\'\'\'', i)) return parseMultilineLiteralString();
    if (text[i] === '\'') return parseLiteralString();
    throw new Error(`expected string at offset ${i}`);
  }

  function parseKeySegment() {
    skipInlineWs();
    if (text[i] === '"' || text[i] === '\'') {
      if (text.startsWith('"""', i) || text.startsWith('\'\'\'', i)) {
        throw new Error(`multiline strings are not valid TOML keys at offset ${i}`);
      }
      return parseString();
    }
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(text[i])) i++;
    if (i === start) {
      throw new Error(`expected TOML key at offset ${i}`);
    }
    return text.slice(start, i);
  }

  function parseDottedKey() {
    const segs = [parseKeySegment()];
    while (i < len) {
      skipInlineWs();
      if (text[i] === '.') {
        i++;
        segs.push(parseKeySegment());
      } else {
        break;
      }
    }
    return segs;
  }

  function ensureTable(base, segs, { isArray = false } = {}) {
    let node = base;
    for (let idx = 0; idx < segs.length; idx++) {
      const seg = segs[idx];
      const isLast = idx === segs.length - 1;
      if (isLast && isArray) {
        if (!Array.isArray(node[seg])) {
          node[seg] = [];
        }
        const entry = Object.create(null);
        node[seg].push(entry);
        return entry;
      }
      if (node[seg] === undefined) {
        node[seg] = Object.create(null);
      } else if (Array.isArray(node[seg])) {
        node = node[seg][node[seg].length - 1];
        continue;
      } else if (typeof node[seg] !== 'object' || node[seg] === null) {
        throw new Error(`TOML key conflict at "${segs.join('.')}"`);
      }
      node = node[seg];
    }
    return node;
  }

  function assignKeyValue(target, segs, value) {
    let node = target;
    for (let idx = 0; idx < segs.length - 1; idx++) {
      const seg = segs[idx];
      if (node[seg] === undefined) {
        node[seg] = Object.create(null);
      } else if (typeof node[seg] !== 'object' || node[seg] === null || Array.isArray(node[seg])) {
        throw new Error(`TOML key conflict assigning "${segs.join('.')}"`);
      }
      node = node[seg];
    }
    node[segs[segs.length - 1]] = value;
  }

  function parseArray() {
    i++; // opening [
    const arr = [];
    while (true) {
      skipWsAndComments();
      if (i >= len) throw new Error('unterminated TOML array');
      if (text[i] === ']') {
        i++;
        return arr;
      }
      arr.push(parseValue());
      skipWsAndComments();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === ']') {
        i++;
        return arr;
      }
      throw new Error(`expected "," or "]" in TOML array at offset ${i}`);
    }
  }

  function parseInlineTable() {
    i++; // opening {
    const obj = Object.create(null);
    while (true) {
      skipWsAndComments();
      if (i >= len) throw new Error('unterminated TOML inline table');
      if (text[i] === '}') {
        i++;
        return obj;
      }
      const keySegs = parseDottedKey();
      skipInlineWs();
      if (text[i] !== '=') {
        throw new Error(`expected "=" in TOML inline table at offset ${i}`);
      }
      i++;
      skipInlineWs();
      const val = parseValue();
      assignKeyValue(obj, keySegs, val);
      skipWsAndComments();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === '}') {
        i++;
        return obj;
      }
      throw new Error(`expected "," or "}" in TOML inline table at offset ${i}`);
    }
  }

  function parseScalarToken() {
    const start = i;
    while (i < len && !isWs(text[i]) && !isNewline(text[i]) && text[i] !== ',' && text[i] !== ']' && text[i] !== '}' && text[i] !== '#') {
      i++;
    }
    const tok = text.slice(start, i);
    if (!tok) throw new Error(`expected TOML value at offset ${i}`);
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    return tok;
  }

  function parseValue() {
    skipInlineWs();
    if (i >= len) throw new Error('unexpected EOF expecting TOML value');
    const ch = text[i];
    if (ch === '"' || ch === '\'') return parseString();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();
    return parseScalarToken();
  }

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (text[i] === '[') {
      const isArray = text[i + 1] === '[';
      i += isArray ? 2 : 1;
      const segs = parseDottedKey();
      skipInlineWs();
      if (isArray) {
        if (!text.startsWith(']]', i)) {
          throw new Error(`expected "]]" closing array table header at offset ${i}`);
        }
        i += 2;
      } else {
        if (text[i] !== ']') {
          throw new Error(`expected "]" closing table header at offset ${i}`);
        }
        i += 1;
      }
      consumeNewlineOrEof();
      declaredTables.push({ segments: segs, isArray });
      current = ensureTable(root, segs, { isArray });
      continue;
    }
    const keySegs = parseDottedKey();
    skipInlineWs();
    if (text[i] !== '=') {
      throw new Error(`expected "=" after TOML key "${keySegs.join('.')}" at offset ${i}`);
    }
    i++;
    skipInlineWs();
    const val = parseValue();
    consumeNewlineOrEof();
    assignKeyValue(current, keySegs, val);
  }

  return { data: root, declaredTables };
}
