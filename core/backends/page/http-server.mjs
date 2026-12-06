import { EventEmitter } from 'node:events';
import { createServer, STATUS_CODES } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let native;
try { native = require('uWebSockets.js'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND' && !error.message.startsWith('This version of uWS.js')) throw error;
}

export async function startFrameHttpServer(handle, staticResponse) {
  async function serve(req, res) {
    try {
      if (await handle(req, res)) return;
      if ((req.method === 'GET' || req.method === 'HEAD') && staticResponse) {
        const file = await staticResponse(req.url);
        if (file) {
          res.writeHead(200, file.headers).end(req.method === 'HEAD' ? undefined : file.body);
          return;
        }
      }
      res.writeHead(404).end();
    } catch (error) {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(500).end('host request failed');
    }
  }
  if (!native) {
    const server = createServer({ highWaterMark: 1024 * 1024, noDelay: true }, serve);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    return {
      origin, transport: 'node:http',
      close: () => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
    };
  }

  const app = native.App();
  app.any('/*', (out, incoming) => {
    const req = new EventEmitter();
    const query = incoming.getQuery();
    req.url = incoming.getUrl() + (query ? `?${query}` : '');
    req.method = incoming.getCaseSensitiveMethod();
    req.headers = { 'content-length': incoming.getHeader('content-length') };
    let finished = false;
    out.onAborted(() => {
      finished = true;
      req.emit('aborted');
    });
    const res = {
      headersSent: false,
      writeHead(status, headers = {}) {
        this.status = status;
        this.headers = headers;
        return this;
      },
      end(body) {
        if (finished) return;
        finished = true;
        this.headersSent = true;
        out.cork(() => {
          out.writeStatus(`${this.status} ${STATUS_CODES[this.status]}`);
          for (const [name, value] of Object.entries(this.headers)) {
            if (name !== 'content-length') out.writeHeader(name, value);
          }
          out.end(body);
        });
      },
      destroy() { if (!finished) out.close(); },
    };
    void serve(req, res);
    if (!finished && req.listenerCount('data')) {
      out.onData((chunk, last) => {
        req.emit('data', new Uint8Array(chunk));
        if (last) req.emit('end');
      });
    }
  });
  const port = await new Promise((resolve, reject) => app.listen('127.0.0.1', 0, (socket) => {
    if (socket) resolve(native.us_socket_local_port(socket));
    else reject(new Error('本机帧服务器监听失败'));
  }));
  const origin = `http://127.0.0.1:${port}`;
  return { origin, transport: 'uWebSockets.js', close: () => { app.close(); } };
}
