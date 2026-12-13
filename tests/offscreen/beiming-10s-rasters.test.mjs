import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { rasterCache } from '../../films/beiming-10s/offscreen/rasters.mjs';

const requiresZstd = { skip: !zlib.zstdCompressSync && 'Node 未提供 Zstandard' };

test('rasterCache 按各层压缩字节跨键计费，写满后仅保留最后一次读取的快捷路径', requiresZstd, () => {
  const layer = Buffer.alloc(1024, 42);
  const bytes = zlib.zstdCompressSync(layer, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } }).byteLength;
  const cache = rasterCache(bytes * 3);
  cache.set('first', [layer, layer]);
  cache.set('second', [layer]);
  cache.set('overflow', [layer]);
  assert.deepEqual(cache.get('overflow'), [layer]);
  assert.deepEqual(cache.get('first'), [layer, layer]);
  assert.deepEqual(cache.get('second'), [layer]);
  assert.equal(cache.get('overflow'), undefined);
});

test('rasterCache.clear 清除压缩帧和最近图层，恢复字节额度', requiresZstd, () => {
  const layers = [Buffer.alloc(1024, 7)];
  const cache = rasterCache(64);
  cache.set('saved', layers);
  cache.set('large', Array(16).fill(layers[0]));
  cache.clear();
  assert.equal(cache.get('large'), undefined);
  assert.equal(cache.get('saved'), undefined);
  cache.set('new', layers);
  assert.equal(cache.get('saved'), undefined);
  assert.deepEqual(cache.get('new'), layers);
});
