import { postBinaryFrame } from '../../../core/backends/page/post-frame.mjs';

self.onmessage = async ({ data: { id, name, pixels }, ports: [reply] }) => {
  try {
    if (!/^[a-f0-9-]{36}$/.test(id) || !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(name)) throw new Error('非法二进制帧地址');
    await postBinaryFrame(`${self.location.origin}/__beiming/frame/${id}/${name}`, pixels);
    reply.postMessage(null);
  } catch (error) {
    reply.postMessage(error.message);
  } finally {
    reply.close();
  }
};
self.postMessage('ready');
