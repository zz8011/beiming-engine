// GPU 分段计时（engine/offscreen/gputimer.mjs）与 offscreen profile：
// 纯函数的分段换算、没挂计时器时标记什么都不做、开计时不改画面、能分出 look 的各遍、命令行输出各遍耗时。
// 缺可选依赖或拿不到 GPU 适配器时，GPU 用例跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spansFrom, markGpu, markGpuZero, attachGpuTimer, detachGpuTimer, createGpuTimer } from '../../engine/offscreen/gputimer.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILM = `${ROOT}films/chendu/offscreen.mjs`;
const ms = n => BigInt(Math.round(n * 1e6));   // 毫秒 → 纳秒刻度

test('spansFrom：相邻时间戳之差是前一个标记那一段；同名段相加、按首次出现排序；末尾必须是 end()', () => {
  const r = spansFrom(['pre', 'scene', 'ink:ids', 'scene', null], [ms(0), ms(1), ms(3), ms(4), ms(9)]);
  assert.deepEqual(r.spans.map(s => s.label), ['pre', 'scene', 'ink:ids']);
  assert.deepEqual(r.spans.map(s => s.ms), [1, 7, 1]);
  assert.equal(r.totalMs, 9);
  assert.equal(r.clamped, 0);
  // 时间戳倒退（部分实现跨提交不保证单调）：该段记 0，计数出来，不出负数
  const back = spansFrom(['a', 'b', null], [ms(0), ms(5), ms(4)]);
  assert.deepEqual(back.spans.map(s => s.ms), [5, 0]);
  assert.equal(back.clamped, 1);
  assert.throws(() => spansFrom(['a', 'b'], [ms(0), ms(1)]), /end/);
  assert.throws(() => spansFrom(['a', null], [ms(0)]), RangeError);
});

test('markGpu：渲染器没挂计时器时什么也不做；挂上后按顺序转给计时器，摘掉后又不做', () => {
  const renderer = {}, seen = [];
  markGpu(renderer, 'scene');
  attachGpuTimer(renderer, { mark: l => seen.push(l) });
  markGpu(renderer, 'scene'); markGpu(renderer, 'kuwahara');
  detachGpuTimer(renderer);
  markGpu(renderer, 'compose');
  assert.deepEqual(seen, ['scene', 'kuwahara']);
});

test('markGpuZero：未挂计时器或自定义计时器未实现 zero 时静默兼容；实现 zero 时正确转调', () => {
  const renderer = {}, zeros = [];
  markGpuZero(renderer, 'scene');
  attachGpuTimer(renderer, { mark() {} });   // 只实现 mark 的自定义计时器
  assert.doesNotThrow(() => markGpuZero(renderer, 'ink:ids'));
  attachGpuTimer(renderer, { mark() {}, zero: l => zeros.push(l) });
  markGpuZero(renderer, 'scene'); markGpuZero(renderer, 'ink:ids');
  detachGpuTimer(renderer);
  markGpuZero(renderer, 'compose');
  assert.deepEqual(zeros, ['scene', 'ink:ids']);
});

test('createGpuTimer：设备没有 timestamp-query 时返回 null（调用方据此报环境错误）', () => {
  assert.equal(createGpuTimer({ features: new Set() }), null);
});

test('createGpuTimer：read() 在 mapAsync 前清空已读标记且失败/异常后仍释放映射并不污染后续帧', async () => {
  const hadUsage = Object.prototype.hasOwnProperty.call(globalThis, 'GPUBufferUsage');
  const hadMap = Object.prototype.hasOwnProperty.call(globalThis, 'GPUMapMode');
  const prevUsage = globalThis.GPUBufferUsage;
  const prevMap = globalThis.GPUMapMode;
  globalThis.GPUBufferUsage ??= { STORAGE: 1, QUERY_RESOLVE: 2, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 16 };
  globalThis.GPUMapMode ??= { READ: 1 };
  try {
    let mapImpl = () => Promise.resolve();
    let getRangeImpl = (_off, len) => {
      const ab = new ArrayBuffer(len);
      const view = new BigUint64Array(ab);
      for (let i = 0; i < view.length; i++) view[i] = BigInt(i) * 1_000_000n;
      return ab;
    };
    let unmapCount = 0;
    const readBuf = {
      mapAsync: (...a) => mapImpl(...a),
      getMappedRange: (...a) => getRangeImpl(...a),
      unmap: () => { unmapCount++; },
      destroy() {},
    };
    const mockDevice = {
      features: new Set(['timestamp-query']),
      createShaderModule: () => ({}),
      createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBuffer: ({ usage }) => ((usage & globalThis.GPUBufferUsage.MAP_READ) ? readBuf : { destroy() {} }),
      createBindGroup: () => ({}),
      createQuerySet: () => ({ destroy() {} }),
      createCommandEncoder: () => ({
        beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
        resolveQuerySet() {},
        copyBufferToBuffer() {},
        finish: () => ({}),
      }),
      queue: { submit() {} },
    };

    const timer = createGpuTimer(mockDevice, { capacity: 16 });
    // 1. mapAsync 挂起期间写入下一帧标记，不能导致第一帧 read() 长度不匹配
    let resolveMap;
    mapImpl = () => new Promise(r => { resolveMap = r; });
    timer.mark('a');
    timer.end();
    const p1 = timer.read();
    timer.mark('b');
    timer.end();
    resolveMap();
    const r1 = await p1;
    assert.deepEqual(r1.spans.map(s => s.label), ['a']);

    // 2. 下一帧正常读出 'b'
    mapImpl = () => Promise.resolve();
    const r2 = await timer.read();
    assert.deepEqual(r2.spans.map(s => s.label), ['b']);

    // 3. mapAsync 失败后 labels 必须已清空，不残留污染后续帧
    mapImpl = () => Promise.reject(new Error('map failed'));
    timer.mark('stale');
    timer.end();
    await assert.rejects(() => timer.read(), /map failed/);
    mapImpl = () => Promise.resolve();
    timer.mark('fresh');
    timer.end();
    const r3 = await timer.read();
    assert.deepEqual(r3.spans.map(s => s.label), ['fresh']);

    // 4. getMappedRange 抛错时仍须调用 unmap()
    unmapCount = 0;
    getRangeImpl = () => { throw new Error('range boom'); };
    timer.mark('x');
    timer.end();
    await assert.rejects(() => timer.read(), /range boom/);
    assert.equal(unmapCount, 1, 'getMappedRange 抛错时必须调用 readBuf.unmap()');
    timer.dispose();
  } finally {
    if (!hadUsage) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage;
    if (!hadMap) delete globalThis.GPUMapMode; else globalThis.GPUMapMode = prevMap;
  }
});

async function gpuHost(t, opts) {
  try {
    const { loadGpu } = await import('../../engine/offscreen/load.mjs');
    const { createHost } = await import('../../core/backends/webgpu/host.mjs');
    const gpu = await loadGpu();
    const host = await createHost({ gpu, ...opts });
    if (!host.device.features.has('timestamp-query')) { host.dispose(); t.skip('适配器不支持 timestamp-query'); return null; }
    return host;
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) { t.skip(`离屏不可用：${e.message}`); return null; } throw e; }
}

test('真实作品《晨渡》：开计时画面逐字节不变；分得出主场景、墨线三遍、调色、Kuwahara、合成，各段非负且相加等于整帧', { timeout: 120000 }, async t => {
  const host = await gpuHost(t, { width: 320, height: 180, fps: 24, query: 'msaa=0' });
  if (!host) return;
  try {
    const work = await host.load(FILM);
    const plain = await host.renderFrame(work, 48);
    const timer = createGpuTimer(host.device);
    attachGpuTimer(host.renderer, timer);
    timer.mark('pre');
    const timed = await host.renderFrame(work, 48);
    timer.end();
    const r = await timer.read();
    detachGpuTimer(host.renderer);
    assert.deepEqual(timed, plain, '开计时不得改变画面');
    const labels = r.spans.map(s => s.label);
    for (const l of ['scene', 'ink:ids', 'ink:edge', 'ink:stroke', 'grade', 'kuwahara', 'compose']) assert.ok(labels.includes(l), `缺「${l}」段：${labels.join('、')}`);
    assert.ok(r.spans.every(s => s.ms >= 0));
    assert.ok(Math.abs(r.spans.reduce((a, s) => a + s.ms, 0) - r.totalMs) < 1e-6);
    assert.ok(r.totalMs > 0);
    // read() 之后清空，可以接着计下一帧
    timer.mark('pre'); timer.end();
    assert.deepEqual((await timer.read()).spans.map(s => s.label), ['pre']);
  } finally { host.dispose(); }
});

const cli = args => spawnSync(process.execPath, [`${ROOT}engine/offscreen/cli.mjs`, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });

test('offscreen profile：缺作品或帧号写错是用法错误（退出 2），不需要 GPU', () => {
  for (const args of [['profile', '--json'], ['profile', 'films/chendu/offscreen.mjs', '--frames', 'x', '--json']]) {
    const r = cli(args);
    assert.equal(r.status, 2, `${args.join(' ')}\n${r.stderr}`);
    assert.match(JSON.parse(r.stdout).error.code, /^usage\./);
  }
});

test('offscreen profile：按帧输出各段 GPU 毫秒与中位数，第一帧之前先预热、不写任何文件', { timeout: 180000 }, async t => {
  const host = await gpuHost(t, { width: 64, height: 64 });
  if (!host) return;
  host.dispose();
  const r = cli(['profile', 'films/chendu/offscreen.mjs', '--frames', '0,48,90', '--size', '320x180', '--query', 'msaa=0', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const d = JSON.parse(r.stdout).data;
  assert.deepEqual(d.frames.map(f => f.frame), [0, 48, 90]);
  assert.ok(d.passes.length >= 7);
  const k = d.passes.find(p => p.label === 'kuwahara');
  assert.ok(k && k.medianMs >= 0 && k.share >= 0 && k.share <= 1);
  assert.ok(Math.abs(d.passes.reduce((a, p) => a + p.share, 0) - 1) < 0.02, '各段占比相加约为 1');
  assert.ok(d.medianFrameMs > 0);
  assert.equal(JSON.parse(r.stdout).outputs.length, 0);
  // 出片链分段：默认 pro 档，渲染 / 读回 / 管道写入加收帧 / 编码四段，门槛合计 = 读回 + 管道
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {   // 没有 FFmpeg：分段跳过并给出提示，显卡分段照常
    assert.equal(d.chain, null);
    assert.ok(JSON.parse(r.stdout).warnings.some(w => w.code === 'profile.chain-skipped'));
    return;
  }
  assert.equal(d.chain.frames, 3);
  assert.equal(d.chain.encoder, 'x264');
  assert.deepEqual(d.chain.segments.map(s => s.label), ['render', 'readback', 'pipe', 'encode']);
  const seg = Object.fromEntries(d.chain.segments.map(s => [s.label, s.ms]));
  assert.ok(seg.render > 0 && seg.readback > 0, JSON.stringify(seg));
  assert.ok(Math.abs(d.chain.thresholdMs - (seg.readback + seg.pipe)) < 0.01);
  assert.ok(Math.abs(d.chain.segments.reduce((a, s) => a + s.share, 0) - 1) < 0.01);
});
