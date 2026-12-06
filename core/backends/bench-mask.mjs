import { randomFillSync } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { copyMasked } from './page/mask.mjs';

const { ready } = workerData;
const chunks = workerData.chunks.map(({ wire, source, maskAt }) => ({
  wire: Buffer.from(wire.buffer, wire.byteOffset, wire.byteLength),
  source, maskAt,
}));
parentPort.on('message', () => {
  for (const [index, { wire, source, maskAt }] of chunks.entries()) {
    const key = randomFillSync(wire, maskAt, 4).readUInt32LE(maskAt);
    copyMasked(wire, maskAt + 4, source, key);
    Atomics.store(ready, 0, index + 1);
    Atomics.notify(ready, 0);
  }
});
parentPort.postMessage('ready');
