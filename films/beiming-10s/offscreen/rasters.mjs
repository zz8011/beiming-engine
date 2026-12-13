import { IS_NODE } from '../../../engine/offscreen/io.mjs';

export function rasterCache(maxBytes) {
  const codec = IS_NODE && globalThis.process.getBuiltinModule?.('node:zlib');
  if (!codec?.zstdCompressSync) return null;
  const options = { params: { [codec.constants.ZSTD_c_compressionLevel]: 1 } };
  const frames = new Map();
  let remaining = maxBytes;
  let lastKey, lastLayers;
  return {
    get(key) {
      if (key !== lastKey) {
        lastKey = key;
        lastLayers = frames.get(key)?.map(({ bytes, size }) => codec.zstdDecompressSync(bytes, { chunkSize: Math.max(64, size + 1) }));
      }
      return lastLayers;
    },
    set(key, layers) {
      lastKey = key;
      lastLayers = layers;
      if (remaining <= 0 || frames.has(key)) return;
      const packed = layers.map(layer => ({ bytes: codec.zstdCompressSync(layer, options), size: layer.byteLength }));
      const total = packed.reduce((sum, layer) => sum + layer.bytes.byteLength, 0);
      if (total <= remaining) frames.set(key, packed);
      remaining -= total;
    },
    clear() {
      frames.clear();
      lastKey = lastLayers = undefined;
      remaining = maxBytes;
    },
  };
}
