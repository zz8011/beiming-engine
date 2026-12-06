import { frameHeader } from '../../../core/backends/page/frame-wire.mjs';

let connection, sequence = 0, packet = new Uint8Array(0);
function connect(url) {
  if (connection) return connection;
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'ws:' || endpoint.host !== self.location.host || endpoint.pathname !== '/__ws') throw new Error('非法二进制帧地址');
  const socket = new WebSocket(endpoint);
  socket.binaryType = 'arraybuffer';
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onclose = socket.onerror = () => {
      if (connection?.socket === socket) connection = undefined;
      const error = new Error('二进制帧连接已断开');
      reject(error);
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    };
  });
  socket.onmessage = ({ data }) => {
    if (!(data instanceof ArrayBuffer) || data.byteLength !== 8) { socket.close(); return; }
    const ack = new DataView(data), seq = ack.getUint32(0), status = ack.getUint32(4);
    const request = pending.get(seq);
    if (!request) { socket.close(); return; }
    pending.delete(seq);
    if (status === 204) request.resolve();
    else request.reject(new Error(`二进制帧被拒收（${status}）`));
  };
  connection = { socket, ready, pending };
  return connection;
}

self.onmessage = async ({ data: { wsUrl, id, name, pixels }, ports: [reply] }) => {
  try {
    const { ready, socket, pending } = connect(wsUrl);
    await ready;
    const seq = sequence++ >>> 0;
    const header = frameHeader(seq, id, name, pixels.byteLength);
    const size = header.length + pixels.byteLength;
    if (size > 128 * 1024 * 1024) throw new Error('二进制帧超过连接上限');
    if (packet.length < size) packet = new Uint8Array(size);
    packet.set(header);
    packet.set(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength), header.length);
    if (socket.readyState !== WebSocket.OPEN) throw new Error('二进制帧连接已断开');
    socket.send(packet.subarray(0, size));
    await new Promise((resolve, reject) => pending.set(seq, { resolve, reject }));
    reply.postMessage(null);
  } catch (error) {
    reply.postMessage(error.message);
  } finally {
    reply.close();
  }
};
self.postMessage('ready');
