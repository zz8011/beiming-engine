// 页面与 Node 之间的本机二进制帧通道：浏览器把 TypedArray 原样 POST，Node 按 Content-Length 一次分配并接收。
import { randomUUID } from 'node:crypto';

const ROUTE = '/__beiming/frame/';
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
// 热路径不做 URL 解析：帧路径只认 <id>/<name> 两段纯字符，查询串、锚点、百分号编码与回退段一律 400
const ILLEGAL = /[?#%\\]|\.\./;

function reject(res, status, message) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(message) }).end(message);
}

/**
 * 建一个只接收本机页面二进制帧的通道。take(id) 在对应 POST 完整到达后交回 Buffer。
 * 通道不把帧写进 JSON，也不做 Base64；Content-Length 必须有且与实收字节数一致。
 */
export function createBinaryFrameChannel({ maxBytes = DEFAULT_MAX_BYTES, onFrame } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes 必须是正整数');
  if (onFrame !== undefined && typeof onFrame !== 'function') throw new TypeError('onFrame 必须是函数');
  const frames = new Map();
  const pool = [];

  async function handle(req, res) {
    const raw = req.url;
    if (typeof raw !== 'string' || !raw.startsWith(ROUTE)) return false;
    if (req.method !== 'POST') { reject(res, 405, 'frame channel only accepts POST'); return true; }
    const rest = raw.slice(ROUTE.length);
    const slash = rest.indexOf('/');
    const id = slash > 0 ? rest.slice(0, slash) : '';
    const name = slash > 0 ? rest.slice(slash + 1) : '';
    if (!id || !name || name.includes('/') || ILLEGAL.test(rest) || !NAME.test(name)) { reject(res, 400, 'bad frame channel path'); return true; }
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 0 || length > maxBytes) { reject(res, 413, 'bad or excessive content-length'); return true; }
    if (frames.has(`${id}/${name}`)) { reject(res, 409, 'frame already received'); return true; }

    const pooled = pool.pop();
    const bytes = pooled?.length === length ? pooled : Buffer.allocUnsafe(length);
    let offset = 0;
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (chunk) => {
          if (offset + chunk.length > length) { reject(new Error('frame exceeded content-length')); return; }
          chunk.copy(bytes, offset);
          offset += chunk.length;
        });
        req.on('end', resolve);
        req.on('error', reject);
        req.on('aborted', () => reject(new Error('frame upload was aborted')));
      });
      if (offset !== length) throw new Error(`frame is short: expected ${length}, received ${offset}`);
    } catch (error) {
      if (pool.length < 2) pool.push(bytes);
      reject(res, 400, error.message);
      return true;
    }
    frames.set(`${id}/${name}`, bytes);
    onFrame?.({ id, name, bytes: length });
    res.writeHead(204, { 'content-length': '0' }).end();
    return true;
  }

  return {
    handle,
    newId: () => randomUUID(),
    url: (origin, id, name) => {
      if (!NAME.test(name)) throw new TypeError(`非法帧名 ${name}`);
      return `${origin}${ROUTE}${id}/${name}`;
    },
    take(id, name) {
      const key = `${id}/${name}`;
      const bytes = frames.get(key);
      if (!bytes) throw new Error(`二进制帧 ${key} 没有到达`);
      frames.delete(key);
      return bytes;
    },
    release(bytes) {
      if (pool.length < 2 && !pool.includes(bytes)) pool.push(bytes);
    },
    pending: () => frames.size,
    clear() {
      frames.clear();
      pool.length = 0;
    },
  };
}

/** 浏览器一侧的发送函数：TypedArray 作为 application/octet-stream 原样发出。 */
export async function postBinaryFrame(url, data) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: data,
  });
  if (!response.ok) throw new Error(`二进制帧发送失败（HTTP ${response.status}）：${await response.text()}`);
}
