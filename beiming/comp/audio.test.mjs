// EXP-PR18-P2-1(c)(d)：beiming/comp/audio.mjs 的 loadAudioLock 与 readWav 独立回归。
// PR #18 删除 script-audio 时连带删掉了这组唯一覆盖；生产实现完好，这里把路径穿越、符号链接逃逸、
// SHA-256 篡改、cacheDir 伪造，以及 WAV 的 24/32 位、0xfffe 扩展格式、RIFF 外尾块、重复块与非有限值重新钉住。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CompError, loadAudioLock, mixEvents, parseWavHeader, readLockedCue, readWav, writeWav } from './index.mjs';

const isBad = (err) => err instanceof CompError && err.code === 'usage.bad-argument';
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function makeLock(overrides = {}) {
  return {
    schema: 'beiming.audio-lock/1',
    policy: 'real_first',
    entries: {
      hit: { tier: 'tier0_lock', rel_path: 'a/b.wav', sha256: 'a'.repeat(64) },
    },
    ...overrides,
  };
}

// ───────────────────────── (c) loadAudioLock ─────────────────────────

test('EXP-PR18-P2-1(c)：合法锁原样规整，rel_path 与 cache_path 归一、sha256 小写、结果冻结', () => {
  const lock = loadAudioLock(makeLock({ entries: { hit: { tier: 'tier0_lock', rel_path: 'a\\b\\c.wav', sha256: 'A'.repeat(64) } } }));
  assert.equal(lock.schema, 'beiming.audio-lock/1');
  assert.equal(lock.policy, 'real_first');
  assert.equal(lock.entries.hit.rel_path, 'a/b/c.wav');
  assert.equal(lock.entries.hit.cache_path, 'a/b/c.wav');
  assert.equal(lock.entries.hit.sha256, 'a'.repeat(64));
  assert.equal(lock.cacheDir, null);
  assert.ok(Object.isFrozen(lock));
  assert.equal(Object.getPrototypeOf(lock.entries), null, 'entries 用无原型对象，__proto__ 键写不脏原型');
});

test('EXP-PR18-P2-1(c)：路径穿越（.. / 绝对路径 / 盘符 / 空段 / NUL）一律拒收', () => {
  for (const rel of [
    '../outside.wav', 'a/../../outside.wav', '..', './../x.wav', '/abs/x.wav', 'C:' + '\\x.wav',
    'a/\0b.wav', '', '   ',
  ]) {
    assert.throws(
      () => loadAudioLock(makeLock({ entries: { hit: { tier: 'tier0_lock', rel_path: rel, sha256: 'a'.repeat(64) } } })),
      isBad, `rel_path=${JSON.stringify(rel)} 必须被拒收`,
    );
  }
});

test('EXP-PR18-P2-1(c)：schema / policy / entries / tier / sha256 格式不合一律拒收', () => {
  assert.throws(() => loadAudioLock({ ...makeLock(), schema: 'beiming.audio-lock/2' }), isBad);
  assert.throws(() => loadAudioLock(makeLock({ policy: 'whatever' })), isBad);
  assert.throws(() => loadAudioLock(makeLock({ entries: [] })), isBad);
  assert.throws(() => loadAudioLock(makeLock({ entries: null })), isBad);
  assert.throws(() => loadAudioLock(makeLock({ entries: { hit: { tier: 'tier9_unknown', rel_path: 'a.wav', sha256: 'a'.repeat(64) } } })), isBad);
  assert.throws(() => loadAudioLock(makeLock({ entries: { hit: { tier: 'tier0_lock', rel_path: 'a.wav', sha256: 'zz' } } })), isBad);
  assert.throws(() => loadAudioLock(makeLock({ entries: { hit: { tier: 'tier0_lock', rel_path: 'a.wav', sha256: 'a'.repeat(63) } } })), isBad);
  assert.throws(() => loadAudioLock(makeLock({ entries: { hit: { tier: 'tier0_lock', rel_path: 'a.wav' } } })), isBad);
  // cache_path 与 rel_path 同时给且不一致 -> 冲突拒收。
  assert.throws(() => loadAudioLock(makeLock({
    entries: { hit: { tier: 'tier0_lock', rel_path: 'a.wav', cache_path: 'b.wav', sha256: 'a'.repeat(64) } },
  })), isBad);
  // 一致则放行。
  assert.doesNotThrow(() => loadAudioLock(makeLock({
    entries: { hit: { tier: 'tier0_lock', rel_path: 'a.wav', cache_path: 'a.wav', sha256: 'a'.repeat(64) } },
  })));
});

test('EXP-PR18-P2-1(c)：cacheDir 伪造防御——磁盘锁不吃对象里的 cacheDir，非字符串 / 空串 / NUL 一律拒收', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-audio-lock-'));
  try {
    // 磁盘来源的锁：raw.cacheDir 必须被忽略，只认调用方显式传入的。
    const lockPath = join(dir, 'audio.lock.json');
    writeFileSync(lockPath, JSON.stringify(makeLock({ cacheDir: join(dir, 'evil') })));
    assert.equal(loadAudioLock(lockPath).cacheDir, join(dir, 'audio_cache'), '默认落到锁文件旁的 audio_cache');
    assert.equal(loadAudioLock(lockPath, { cacheDir: join(dir, 'real') }).cacheDir, join(dir, 'real'));
    // 显式传入的非法 cacheDir 一律拒收。
    for (const bad of ['', '   ', 'a\0b', 42, {}, []]) {
      assert.throws(() => loadAudioLock(makeLock(), { cacheDir: bad }), isBad, `cacheDir=${JSON.stringify(bad)} 必须被拒收`);
    }
    assert.throws(() => loadAudioLock('', {}), isBad);
    assert.throws(() => loadAudioLock('a\0b', {}), isBad);
    assert.throws(() => loadAudioLock(join(dir, 'missing.json')), isBad);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('EXP-PR18-P2-1(c)：命中实录时符号链接逃逸、越界与 SHA-256 篡改一律 fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-audio-cache-'));
  try {
    const cache = join(dir, 'cache');
    mkdirSync(join(cache, 'a'), { recursive: true });
    const wav = writeWav({ left: new Float32Array([0.25, -0.5]), right: new Float32Array([0.25, -0.5]) });
    const good = join(cache, 'a', 'b.wav');
    writeFileSync(good, wav);
    const outside = join(dir, 'outside.wav');
    writeFileSync(outside, wav);
    symlinkSync(outside, join(cache, 'a', 'link.wav'), 'file');

    const lockFor = (rel, digest) => loadAudioLock(makeLock({ entries: { hit: { tier: 'tier0_lock', rel_path: rel, sha256: digest } } }));

    // 1) 正常命中。
    const ok = readLockedCue(lockFor('a/b.wav', sha(wav)).entries.hit, cache, new Map());
    assert.equal(ok.left.length, 2);
    // 2) SHA-256 篡改：文件字节与锁里声明的不符。
    assert.throws(() => readLockedCue(lockFor('a/b.wav', 'b'.repeat(64)).entries.hit, cache, new Map()), isBad);
    // 3) 符号链接逃逸：rel_path 指向链接，realpath 落到缓存根之外。
    assert.throws(() => readLockedCue(lockFor('a/link.wav', sha(wav)).entries.hit, cache, new Map()), isBad);
    // 4) 缓存根不可用 / 文件缺失。
    assert.throws(() => readLockedCue(lockFor('a/b.wav', sha(wav)).entries.hit, join(dir, 'nope'), new Map()), isBad);
    assert.throws(() => readLockedCue(lockFor('a/missing.wav', sha(wav)).entries.hit, cache, new Map()), isBad);
    // 5) 命中条目但不给 cacheDir。
    assert.throws(() => readLockedCue(lockFor('a/b.wav', sha(wav)).entries.hit, null, new Map()), isBad);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────────────────────── (d) readWav ─────────────────────────

/** 手工拼一个 RIFF WAVE：fmt / data 之外可加任意附加块，RIFF 声明长度可与实际不同。 */
function buildWav({ format = 1, channels = 2, sampleRate = 48000, bits = 16, frames = [], extraChunks = [], riffSizeOverride = null, tail = null, fmtSize = null }) {
  const bytes = bits / 8;
  const sampleBytes = (format === 3 || format === 'ext-float') ? 4 : bytes;
  const data = Buffer.alloc(frames.length * channels * sampleBytes);
  frames.forEach((frame, i) => {
    for (let c = 0; c < channels; c++) {
      const v = frame[c] ?? frame[0] ?? 0;
      const o = (i * channels + c) * sampleBytes;
      if (format === 3 || format === 'ext-float') data.writeFloatLE(v, o);
      else if (sampleBytes === 1) data.writeInt8(Math.max(-128, Math.min(127, Math.round(v * 128))), o);
      else if (sampleBytes === 2) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))), o);
      else if (sampleBytes === 3) {
        const s = Math.max(-8388608, Math.min(8388607, Math.round(v * 8388608)));
        data.writeIntLE(s, o, 3);
      } else data.writeInt32LE(Math.max(-2147483648, Math.min(2147483647, Math.round(v * 2147483648))), o);
    }
  });
  const fmtBody = Buffer.alloc(fmtSize ?? (format === 0xfffe || format === 'ext-float' || format === 'ext-pcm' ? 40 : 16));
  fmtBody.writeUInt16LE(format === 'ext-float' ? 0xfffe : format === 'ext-pcm' ? 0xfffe : format, 0);
  fmtBody.writeUInt16LE(channels, 2);
  fmtBody.writeUInt32LE(sampleRate, 4);
  fmtBody.writeUInt32LE(sampleRate * channels * bytes, 8);
  fmtBody.writeUInt16LE(channels * bytes, 12);
  fmtBody.writeUInt16LE(bits, 14);
  if ((format === 0xfffe || format === 'ext-float' || format === 'ext-pcm') && fmtBody.length >= 40) {
    fmtBody.writeUInt16LE(22, 16);            // cbSize
    fmtBody.writeUInt16LE(bits, 18);          // valid bits
    fmtBody.writeUInt32LE(0, 20);             // channel mask
    // SubFormat GUID 前两字节：PCM=1，IEEE float=3；完整 GUID 为 0000000X-0000-0010-8000-00AA00389B71
    fmtBody.writeUInt16LE(format === 'ext-float' ? 3 : 1, 24);
    fmtBody.writeUInt16LE(0, 26);
  }
  const chunk = (id, body) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'latin1');
    head.writeUInt32LE(body.length, 4);
    const pad = body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
    return Buffer.concat([head, body, pad]);
  };
  const parts = [chunk('fmt ', fmtBody), ...extraChunks.map(([id, body]) => chunk(id, body)), chunk('data', data)];
  const bodyLen = parts.reduce((a, p) => a + p.length, 0);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(riffSizeOverride ?? 4 + bodyLen, 4);
  head.write('WAVE', 8, 'latin1');
  return Buffer.concat([head, ...parts, ...(tail ? [tail] : [])]);
}

test('EXP-PR18-P2-1(d)：16 / 24 / 32 位 PCM 与 32 位浮点都能读出正确样本', () => {
  const frame = [0.5, -0.25];
  for (const [format, bits, scale] of [[1, 16, 32768], [1, 24, 8388608], [1, 32, 2147483648], [3, 32, 1]]) {
    const buf = buildWav({ format, bits, frames: [frame, [0, 0]] });
    const out = readWav(buf);
    assert.equal(out.left.length, 2, `${format}/${bits} 位应读出 2 帧`);
    assert.ok(Math.abs(out.left[0] - 0.5) < 1 / scale + 1e-6, `${format}/${bits} 位左声道：${out.left[0]}`);
    assert.ok(Math.abs(out.right[0] + 0.25) < 1 / scale + 1e-6, `${format}/${bits} 位右声道：${out.right[0]}`);
    assert.equal(out.left[1], 0);
  }
  // 单声道复制成两声道。
  const mono = readWav(buildWav({ channels: 1, frames: [[0.5]] }));
  assert.equal(mono.left[0], mono.right[0]);
  // 不支持的位深 / 格式码拒收。
  assert.throws(() => readWav(buildWav({ bits: 8, frames: [[0.5]] })), isBad);
  assert.throws(() => readWav(buildWav({ format: 2, bits: 16, frames: [[0.5]] })), isBad);
  assert.throws(() => readWav(buildWav({ format: 3, bits: 16, frames: [[0.5]] })), isBad);
});

test('EXP-PR18-P2-1(d)：0xfffe WAVE_FORMAT_EXTENSIBLE 按 SubFormat 解析，fmt 段截断拒收', () => {
  const pcm = readWav(buildWav({ format: 'ext-pcm', bits: 16, frames: [[0.5, -0.5]] }));
  assert.ok(Math.abs(pcm.left[0] - 0.5) < 1e-4);
  const float = readWav(buildWav({ format: 'ext-float', bits: 32, frames: [[0.5, -0.5]] }));
  assert.ok(Math.abs(float.left[0] - 0.5) < 1e-6);
  // SubFormat 不受支持（这里把 GUID 前两字节写成 6 = A-law）拒收。
  const wrongSub = buildWav({ format: 'ext-pcm', bits: 16, frames: [[0.5]] });
  const body = wrongSub.indexOf('fmt ', 'latin1') + 8;
  wrongSub.writeUInt16LE(6, body + 24);
  assert.throws(() => readWav(wrongSub), isBad);
  // extensible fmt 段不足 40 字节拒收。
  assert.throws(() => readWav(buildWav({ format: 'ext-pcm', fmtSize: 24, bits: 16, frames: [[0.5]] })), isBad);
});

test('EXP-PR18-P2-1(d)：RIFF 声明边界之外的尾块被忽略，边界内截断一律拒收', () => {
  // RIFF 声明长度之外多挂一段 data：解析只在 riffEnd 内扫，尾块既不参与也不报错。
  const withTail = buildWav({ frames: [[0.5, -0.5]], tail: Buffer.concat([Buffer.from('JUNK', 'latin1'), Buffer.alloc(4), Buffer.from('tail')]) });
  const header = parseWavHeader(withTail);
  assert.equal(header.data.length, 4, 'data 段只取 RIFF 边界内的字节');
  assert.ok(header.riffEnd <= withTail.length);
  assert.ok(readWav(withTail).left.length === 1);

  // RIFF 声明长度超出实际字节数 -> 截断拒收。
  assert.throws(() => readWav(buildWav({ frames: [[0.5]], riffSizeOverride: 4096 })), isBad);
  // 子块声明长度超出 RIFF 边界 -> 截断拒收。
  const lying = buildWav({ frames: [[0.5, -0.5]] });
  lying.writeUInt32LE(0x7fffffff, lying.indexOf('data', 'latin1') + 4);
  assert.throws(() => readWav(lying), isBad);
  // 非 RIFF / 非 WAVE / 太短。
  assert.throws(() => readWav(Buffer.alloc(10)), isBad);
  const notWave = buildWav({ frames: [[0.5]] });
  notWave.write('AVI ', 8, 'latin1');
  assert.throws(() => readWav(notWave), isBad);
});

test('EXP-PR18-P2-1(d)：重复 fmt / data 块、data 先于 fmt 与缺块一律拒收', () => {
  const fmtBody = Buffer.alloc(16);
  fmtBody.writeUInt16LE(1, 0);
  fmtBody.writeUInt16LE(2, 2);
  fmtBody.writeUInt32LE(48000, 4);
  fmtBody.writeUInt32LE(48000 * 4, 8);
  fmtBody.writeUInt16LE(4, 12);
  fmtBody.writeUInt16LE(16, 14);
  // 重复 fmt。
  assert.throws(() => readWav(buildWav({ frames: [[0.5, -0.5]], extraChunks: [['fmt ', fmtBody]] })), isBad);
  // 重复 data。
  assert.throws(() => readWav(buildWav({ frames: [[0.5, -0.5]], extraChunks: [['data', Buffer.alloc(4)]] })), isBad);
  // data 先于 fmt：手工把 data 块挪到 fmt 之前。
  const good = buildWav({ frames: [[0.5, -0.5]] });
  const fmtAt = good.indexOf('fmt ', 'latin1');
  const dataAt = good.indexOf('data', 'latin1');
  const reordered = Buffer.concat([good.subarray(0, 12), good.subarray(dataAt, good.length), good.subarray(fmtAt, dataAt)]);
  assert.throws(() => readWav(reordered), isBad);
  // 缺 data。
  const noData = buildWav({ frames: [], extraChunks: [] });
  const stripped = Buffer.concat([noData.subarray(0, noData.indexOf('data', 'latin1'))]);
  stripped.writeUInt32LE(stripped.length - 8, 4);
  assert.throws(() => readWav(stripped), isBad);
});

test('EXP-PR18-P2-1(d)：采样率、声道数、blockAlign 与不完整采样帧一律拒收', () => {
  assert.throws(() => readWav(buildWav({ sampleRate: 44100, frames: [[0.5]] })), isBad);
  assert.throws(() => readWav(buildWav({ channels: 3, frames: [[0.5]] })), isBad);
  const misaligned = buildWav({ frames: [[0.5, -0.5]] });
  misaligned.writeUInt16LE(8, misaligned.indexOf('fmt ', 'latin1') + 8 + 12);
  assert.throws(() => parseWavHeader(misaligned, { checkBlockAlign: true }), isBad);
  // data 段不是完整采样帧的整数倍。
  const ragged = buildWav({ frames: [[0.5, -0.5]] });
  const dataAt = ragged.indexOf('data', 'latin1');
  ragged.writeUInt32LE(3, dataAt + 4);
  assert.throws(() => readWav(ragged), isBad);
  // 空 data 段：readWav 放行（allowEmpty 默认 true），显式关掉后拒收。
  const empty = buildWav({ frames: [] });
  assert.doesNotThrow(() => readWav(empty));
  assert.throws(() => parseWavHeader(empty, { allowEmpty: false }), isBad);
});

test('EXP-PR18-P2-1(d)：NaN / Infinity 样本一律拒收', () => {
  // 32 位浮点 WAV 里塞 NaN / Infinity。
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const buf = buildWav({ format: 3, bits: 32, frames: [[0, 0]] });
    buf.writeFloatLE(value, 12 + 8 + 16 + 8);
    assert.throws(() => readWav(buf), (err) => isBad(err) && /非有限值/.test(err.message));
  }
});

test('EXP-PR18-P2-1(d)：writeWav 写出的 32 位浮点 WAV 能被 readWav 原样读回', () => {
  const left = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const right = new Float32Array([1, -1, 0.25, 0, 0.125]);
  const back = readWav(writeWav({ left, right }));
  assert.equal(back.left.length, left.length);
  for (let i = 0; i < left.length; i++) {
    assert.ok(Math.abs(back.left[i] - left[i]) < 1e-6, `left[${i}]`);
    assert.ok(Math.abs(back.right[i] - right[i]) < 1e-6, `right[${i}]`);
  }
});

// ───────────────────────── (e) mixEvents 外部音轨 gainDb 边界 ─────────────────────────

test('EXP-PR18-P2-1(e)：外部音轨 gainDb 的非数字 / NaN / ±Infinity / 换算溢出一律拒收，有限增益正常接受', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-gain-'));
  try {
    const wav = join(dir, 'track.wav');
    writeFileSync(wav, writeWav({ left: new Float32Array(4800).fill(0.25), right: new Float32Array(4800).fill(-0.25) }));
    const events = { format: 'events/0.1', film: 'f', fps: '30/1', frames: 30, events: [] };
    const track = gainDb => mixEvents(events, { tracks: [{ path: wav, at: 0, gainDb }] });
    // 非数字、NaN 与 ±Infinity：必须是 usage.bad-argument，而不是静默按 0 dB 混进去。
    for (const gainDb of ['-6', null, true, {}, [], Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => track(gainDb), (err) => isBad(err) && /gainDb/.test(err.message), `gainDb=${String(gainDb)} 应拒收`);
    }
    // 有限数但换算成增益后溢出（10 ** (10000 / 20) === Infinity）同样 fail-closed。
    assert.throws(() => track(10000), (err) => isBad(err) && /溢出/.test(err.message));
    // 合法的有限负 / 正增益与缺省 0 dB 照常混音。
    const half = track(-6), unity = track(0), implicit = mixEvents(events, { tracks: [{ path: wav, at: 0 }] });
    assert.ok(Math.abs(half.left[100] - 0.25 * 10 ** (-6 / 20)) < 1e-6, `−6 dB 实测 ${half.left[100]}`);
    assert.ok(Math.abs(unity.left[100] - 0.25) < 1e-6, `0 dB 实测 ${unity.left[100]}`);
    const rms = samples => Math.sqrt(samples.reduce((sum, sample) => sum + sample ** 2, 0) / samples.length);
    const louder = track(6);
    for (const channel of ['left', 'right']) {
      const ratio = rms(louder[channel]) / rms(unity[channel]);
      assert.ok(Math.abs(ratio - 10 ** (6 / 20)) < 1e-6, `+6 dB ${channel} RMS 比值 ${ratio}`);
    }
    assert.deepEqual(Array.from(implicit.left.slice(0, 16)), Array.from(unity.left.slice(0, 16)), '缺省 gainDb 等价于 0 dB');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
