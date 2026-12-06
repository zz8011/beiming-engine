import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { MAX_MESSAGE } from './binary-channel.mjs';
import { installUpgrade } from './ws-upgrade.mjs';

const require = createRequire(import.meta.url);
let native;
try { native = require('uWebSockets.js'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND' && !error.message.startsWith('This version of uWS.js')) throw error;
}

export async function startFrameHttpServer(channel, staticResponse, { useNative = true } = {}) {
  const path = `/__ws?token=${randomUUID()}`;
  let origin, close, transport;
  const allowed = (url, source) => url === path && (source === undefined || source === origin);
  const lookup = (method, url) => ['GET', 'HEAD'].includes(method) && staticResponse?.(url);
  if (!native || !useNative) {
    const server = createServer({ highWaterMark: 1024 * 1024, noDelay: true }, async (req, res) => {
      try {
        const file = await lookup(req.method, req.url);
        res.writeHead(file ? 200 : 404, file?.headers).end(req.method === 'HEAD' ? undefined : file?.body);
      } catch { res.writeHead(500).end(); }
    });
    const disconnect = installUpgrade(server, allowed, channel);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
    transport = 'node:http';
    close = () => new Promise((resolve) => {
      disconnect();
      server.close(resolve);
      server.closeAllConnections();
    });
  } else {
    const app = native.App();
    app.ws('/*', {
      compression: 0, maxPayloadLength: MAX_MESSAGE, maxBackpressure: MAX_MESSAGE, idleTimeout: 0,
      upgrade(out, req, context) {
        const key = req.getHeader('sec-websocket-key');
        if (!allowed(`${req.getUrl()}?${req.getQuery()}`, req.getHeader('origin') || undefined) ||
            req.getHeader('sec-websocket-version') !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
          out.writeStatus('403 Forbidden').end();
          return;
        }
        out.upgrade({ frames: channel.connection() }, key, '', '', context);
      },
      message(socket, message, binary) {
        if (!binary) { socket.end(1003); return; }
        const ack = socket.getUserData().frames.receive(new Uint8Array(message));
        if (ack) socket.send(ack, true);
      },
      close(socket) { socket.getUserData().frames.cancel(); },
    });
    app.any('/*', async (out, req) => {
      // uWebSockets.js 的 C++ 侧在 Sec-WebSocket-Version != 13 或 Sec-WebSocket-Key 长度 != 24 时
      // 不会进入上面的 upgrade 回调，而是直接落到这里；必须与 node:http 口径一致地返回 403。
      if (req.getUrl() === '/__ws') { out.cork(() => out.writeStatus('403 Forbidden').end()); return; }
      let aborted = false;
      out.onAborted(() => { aborted = true; });
      const method = req.getCaseSensitiveMethod();
      try {
        const file = await lookup(method, req.getUrl());
        if (aborted) return;
        out.cork(() => {
          out.writeStatus(file ? '200 OK' : '404 Not Found');
          for (const [name, value] of Object.entries(file?.headers ?? {})) out.writeHeader(name, value);
          out.end(method === 'HEAD' ? undefined : file?.body);
        });
      } catch { if (!aborted) out.cork(() => out.writeStatus('500 Internal Server Error').end()); }
    });
    const port = await new Promise((resolve, reject) => app.listen('127.0.0.1', 0, (socket) => {
      if (socket) resolve(native.us_socket_local_port(socket));
      else reject(new Error('本机帧服务器监听失败'));
    }));
    origin = `http://127.0.0.1:${port}`;
    transport = 'uWebSockets.js';
    close = () => app.close();
  }
  const closeTransport = close;
  let closing;
  close = () => closing ??= Promise.resolve().then(closeTransport);
  return { origin, transport, wsUrl: origin.replace('http:', 'ws:') + path, close };
}
