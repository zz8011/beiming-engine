// 北冥引擎 · 媒体文件轻量只读工具（仅 Node 标准库，0 外部依赖）：流式 SHA-256 与 MP4 顶层 box 头解析。
//   sha256File(file)              → Promise<string>  流式计算文件 SHA-256 十六进制摘要
//   topLevelBoxes(file, limit=64) → [{ type, offset, size }]  只读 MP4 顶层 box 头，不整读大视频
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import crypto from 'node:crypto';
import fs from 'node:fs';

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

export function topLevelBoxes(file, limit = 64) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const out = [];
    const head = Buffer.alloc(16);
    let off = 0;
    while (off + 8 <= size && out.length < limit) {
      fs.readSync(fd, head, 0, 16, off);
      let len = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (!/^[\x20-\x7e]{4}$/.test(type)) break;
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      else if (len === 0) len = size - off;
      if (len < 8) break;
      out.push({ type, offset: off, size: len });
      off += len;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}
