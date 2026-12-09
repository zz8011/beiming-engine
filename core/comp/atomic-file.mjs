import { randomBytes } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';

export function publishBytes(path, bytes) {
  const tmp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx');
  try {
    try {
      for (let offset = 0; offset < bytes.length;) {
        const count = writeSync(fd, bytes, offset, bytes.length - offset);
        if (count <= 0) throw new Error('写入临时文件没有进展');
        offset += count;
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
