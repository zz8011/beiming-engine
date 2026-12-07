// 北冥引擎 · 原生层 · 资产桥：将字节按独立的 128 KiB 块编码为 Zstandard 帧。
//   zstdCompress(bytes: Uint8Array) → Uint8Array；参数为原始字节，返回含内容长度的完整帧。
import { isUint8Array } from 'node:util/types';

const BLOCK_SIZE = 1 << 17;

// RFC 8878 的长度码按附加位数分段，每个码的取值紧接前一码的区间。
function lengthTable(firstBase, bits) {
  let nextBase = firstBase;
  const bases = bits.map(width => {
    const base = nextBase;
    nextBase += 1 << width;
    return base;
  });
  return { bases, bits };
}

const LL = lengthTable(0, [
  ...Array(16).fill(0), 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);
const ML = lengthTable(3, [
  ...Array(32).fill(0), 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);

// 按 RFC 8878 展开预定义分布，再把解码状态的后继区间反填成编码用的查找表。
function entropyTable(log, counts) {
  const size = 1 << log;
  const symbols = new Uint8Array(size);
  let high = size - 1;
  const next = counts.map((count, symbol) => {
    if (count !== -1) return count;
    symbols[high--] = symbol;
    return 1;
  });
  const step = (size >> 1) + (size >> 3) + 3;
  let pos = 0;
  for (let symbol = 0; symbol < counts.length; symbol++) {
    for (let k = 0; k < counts[symbol]; k++) {
      symbols[pos] = symbol;
      do {
        pos = (pos + step) & (size - 1);
      } while (pos > high);
    }
  }
  const bits = new Uint8Array(size);
  const base = new Uint8Array(size);
  const previous = counts.map(() => new Uint8Array(size));
  for (let state = 0; state < size; state++) {
    const symbol = symbols[state];
    const x = next[symbol]++;
    bits[state] = log - (31 - Math.clz32(x));
    base[state] = (x << bits[state]) - size;
    previous[symbol].fill(state, base[state], base[state] + (1 << bits[state]));
  }
  const first = counts.map((_, symbol) => symbols.indexOf(symbol));
  return { first, bits, base, previous };
}

const LL_STATES = entropyTable(6, [
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1,
]);
const ML_STATES = entropyTable(6, [
  1, 4, 3, 2, 2, 2, 2, 2, 2, ...Array(37).fill(1), ...Array(7).fill(-1),
]);
const OF_STATES = entropyTable(5, [
  1, 1, 1, 1, 1, 1, 2, 2, 2, ...Array(15).fill(1), ...Array(5).fill(-1),
]);

function lengthCode(length, bases) {
  let code = 0;
  while (code + 1 < bases.length && bases[code + 1] <= length) code++;
  return code;
}

function sequenceSection(sequences) {
  const n = sequences.length;
  const out = [];
  if (n < 128) out.push(n);
  else if (n < 0x7f00) out.push((n >> 8) + 128, n & 255);
  else out.push(255, (n - 0x7f00) & 255, (n - 0x7f00) >> 8);
  out.push(0); // 三种符号均使用预定义分布。

  let pending = 0;
  let used = 0;
  function writeBits(value, width) {
    // 每次只留下不足一字节，接上最多 17 位的偏移附加值仍能完整装入整数。
    pending |= value << used;
    used += width;
    while (used >= 8) {
      out.push(pending & 255);
      pending >>>= 8;
      used -= 8;
    }
  }
  function transition(table, code, target) {
    const state = table.previous[code][target];
    writeBits(target - table.base[state], table.bits[state]);
    return state;
  }
  let sLL, sML, sOF;
  for (let i = n - 1; i >= 0; i--) {
    const { literals, match, offset } = sequences[i];
    const lc = lengthCode(literals, LL.bases);
    const mc = lengthCode(match, ML.bases);
    const oc = 31 - Math.clz32(offset);
    if (i === n - 1) {
      sLL = LL_STATES.first[lc];
      sML = ML_STATES.first[mc];
      sOF = OF_STATES.first[oc];
    } else {
      sOF = transition(OF_STATES, oc, sOF);
      sML = transition(ML_STATES, mc, sML);
      sLL = transition(LL_STATES, lc, sLL);
    }
    writeBits(literals - LL.bases[lc], LL.bits[lc]);
    writeBits(match - ML.bases[mc], ML.bits[mc]);
    writeBits(offset - (1 << oc), oc);
  }
  writeBits(sML, 6);
  writeBits(sOF, 5);
  writeBits(sLL, 6);
  writeBits(1, 1);
  if (used) out.push(pending);
  return out;
}

function read4(s, i) {
  return (s[i] | (s[i + 1] << 8) | (s[i + 2] << 16) | (s[i + 3] << 24)) >>> 0;
}

function hash(word) {
  return Math.imul(word, 0x9e3779b1) >>> 16;
}

function compressedBody(s) {
  const table = new Int32Array(1 << 16).fill(-1);
  const literals = new Uint8Array(s.length);
  const sequences = [];
  let literalCount = 0;
  let anchor = 0;
  let ip = 0;
  while (ip + 4 <= s.length) {
    const word = read4(s, ip);
    const slot = hash(word);
    const ref = table[slot];
    table[slot] = ip;
    if (ref < 0 || read4(s, ref) !== word) {
      ip++;
      continue;
    }
    let match = 4;
    while (ip + match < s.length && s[ref + match] === s[ip + match]) match++;
    const count = ip - anchor;
    sequences.push({ literals: count, match, offset: ip - ref + 3 });
    if (count) literals.set(s.subarray(anchor, ip), literalCount);
    literalCount += count;
    const end = ip + match;
    for (let k = ip + 1; k < end && k + 4 <= s.length; k++) table[hash(read4(s, k))] = k;
    ip = end;
    anchor = end;
  }
  if (!sequences.length) return null;
  literals.set(s.subarray(anchor), literalCount);
  literalCount += s.length - anchor;

  let header;
  if (literalCount < 32) header = [literalCount << 3];
  else if (literalCount < 4096) header = [(literalCount << 4) | 4, literalCount >> 4];
  else header = [(literalCount << 4) | 12, literalCount >> 4, literalCount >> 12];
  const tail = sequenceSection(sequences);
  const size = header.length + literalCount + tail.length;
  if (size >= s.length) return null;
  const body = new Uint8Array(size);
  body.set(header);
  body.set(literals.subarray(0, literalCount), header.length);
  body.set(tail, header.length + literalCount);
  return body;
}

export function zstdCompress(bytes) {
  if (!isUint8Array(bytes)) throw new TypeError('Zstandard 压缩需要字节数组（Uint8Array）');
  if (bytes.length > 0xffffffff) throw new RangeError('Zstandard 输入超过 4 GiB');
  const header = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x80, 0x38, 0, 0, 0, 0);
  new DataView(header.buffer).setUint32(6, bytes.length, true);
  const parts = [header];
  let total = header.length;
  let start = 0;
  do {
    const segment = bytes.subarray(start, start + BLOCK_SIZE);
    let type = 0;
    let body = segment;
    if (segment.length && segment.every(byte => byte === segment[0])) {
      type = 1;
      body = segment.subarray(0, 1);
    } else if (segment.length >= 4) {
      const compressed = compressedBody(segment);
      if (compressed) {
        type = 2;
        body = compressed;
      }
    }
    start += segment.length;
    const size = type === 1 ? segment.length : body.length;
    const h = (size << 3) | (type << 1) | Number(start === bytes.length);
    parts.push(Uint8Array.of(h, h >>> 8, h >>> 16), body);
    total += 3 + body.length;
  } while (start < bytes.length);

  const frame = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    frame.set(part, at);
    at += part.length;
  }
  return frame;
}
