// TSL Node Hook 机制自测：幂等挂接、身份句柄防误删、重入保护、有序链式合成、卸载精确还原、原子回滚与 WebGPURenderer 实测。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import { float, normalLocal, positionLocal, vec3 } from 'three/tsl';
import {
  SUPPORTED_NODE_SLOTS,
  attachNodeHook,
  attachNodeHooks,
  create,
  detachAllNodeHooks,
  detachNodeHook,
  isNodeMaterial,
  isTslNode,
  listNodeHooks,
} from './raster.mjs';

let cachedGpu = null;

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function tryCreateWebGpuContext(width = 4, height = 4, timeoutMs = 5000) {
  if (!cachedGpu) {
    let webgpuMod;
    try {
      webgpuMod = await import('webgpu');
    } catch {
      return null;
    }
    Object.assign(globalThis, webgpuMod.globals);
    const gpu = webgpuMod.create([]);
    if (globalThis.navigator) {
      Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true });
    } else {
      globalThis.navigator = { gpu };
    }
    cachedGpu = gpu;
  }
  const adapter = await withTimeout(cachedGpu.requestAdapter(), timeoutMs, 'requestAdapter');
  if (!adapter) return null;

  let deviceTimedOut = false;
  const devicePromise = adapter.requestDevice();
  devicePromise.then((lateDev) => {
    if (deviceTimedOut) lateDev?.destroy();
  }).catch(() => {});
  let device;
  try {
    device = await withTimeout(devicePromise, timeoutMs, 'requestDevice');
  } catch (err) {
    deviceTimedOut = true;
    throw err;
  }

  const prevSelf = globalThis.self;
  let renderer = null;
  let initialized = false;
  try {
    globalThis.self = { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} };
    const canvas = {
      width,
      height,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      getContext() { return null; },
    };
    renderer = new THREE.WebGPURenderer({ canvas, device, antialias: false });
    await withTimeout(renderer.init(), timeoutMs, 'renderer.init');
    initialized = true;
    return {
      renderer,
      async dispose() {
        try {
          await withTimeout(renderer.dispose(), timeoutMs, 'renderer.dispose');
        } finally {
          try { device.destroy(); } finally { globalThis.self = prevSelf; }
        }
      },
    };
  } catch (err) {
    try {
      if (initialized) await withTimeout(renderer.dispose(), 1000, 'renderer.dispose');
    } finally {
      try { device.destroy(); } finally { globalThis.self = prevSelf; }
    }
    throw err;
  }
}

test('TSL Node Hook：幂等挂接、重复句柄不误删、替换后旧句柄失效且不触碰 onBeforeCompile', () => {
  const mat = new THREE.MeshStandardNodeMaterial();
  const origCompile = mat.onBeforeCompile;
  const origColor = vec3(0.2, 0.4, 0.6);
  mat.colorNode = origColor;

  let calls = 0;
  const first = attachNodeHook(mat, {
    id: 'tint',
    slot: 'colorNode',
    apply(prev) {
      calls++;
      assert.equal(prev, origColor);
      return prev.mul(vec3(1, 0.5, 1));
    },
  });
  assert.equal(first.attached, true);
  assert.equal(calls, 1);
  assert.equal(mat.onBeforeCompile, origCompile, '严禁触碰 material.onBeforeCompile');
  assert.notEqual(mat.colorNode, origColor);
  assert.equal(isTslNode(mat.colorNode), true);

  // 同 id 同槽位重复挂接必须幂等，且重复句柄调用 detach() 恒返回 false、绝不误删原钩子
  const verAfterFirst = mat.version;
  const nodeAfterFirst = mat.colorNode;
  const dup = attachNodeHook(mat, {
    id: 'tint',
    slot: 'colorNode',
    apply(prev) {
      calls++;
      return prev.mul(vec3(0, 0, 0));
    },
  });
  assert.equal(dup.attached, false);
  assert.equal(calls, 1);
  assert.equal(mat.version, verAfterFirst);
  assert.equal(mat.colorNode, nodeAfterFirst);
  assert.equal(dup.detach(), false, '重复注册返回的句柄 detach() 不得卸载原钩子');
  assert.equal(mat.colorNode, nodeAfterFirst);
  assert.deepEqual(listNodeHooks(mat, 'colorNode'), [{ id: 'tint', slot: 'colorNode', order: 0 }]);

  // 两个工厂先后注册与替换同一钩子：释放旧工厂或调用旧句柄均不得误删新钩子
  const f1 = create({ THREE });
  const f2 = create({ THREE });
  const oldFactoryHandle = f1.attachNodeHook(mat, {
    id: 'shared',
    slot: 'opacityNode',
    apply: () => float(0.4),
  });
  const newFactoryHandle = f2.attachNodeHook(mat, {
    id: 'shared',
    slot: 'opacityNode',
    replace: true,
    apply: () => float(0.8),
  });
  const replacedNode = mat.opacityNode;
  assert.equal(oldFactoryHandle.detach(), false, '替换后的旧句柄不得误删新钩子');
  f1.dispose();
  assert.equal(mat.opacityNode, replacedNode, '旧工厂 dispose() 不得误删已被替换的新钩子');
  assert.deepEqual(listNodeHooks(mat, 'opacityNode'), [{ id: 'shared', slot: 'opacityNode', order: 0 }]);

  // 新句柄或显式 detachNodeHook 仍可正常卸载并还原
  assert.equal(newFactoryHandle.detach(), true);
  assert.equal(mat.opacityNode, null);
  f2.dispose();

  // 原句柄卸载后按引用精确还原原基节点，二次卸载幂等
  assert.equal(first.detach(), true);
  assert.equal(mat.colorNode, origColor);
  assert.deepEqual(listNodeHooks(mat), []);
  assert.equal(first.detach(), false);
  assert.equal(mat.onBeforeCompile, origCompile);
  mat.dispose();
});

test('TSL Node Hook：apply 回调重入写入被拦截，不破坏链、不栈溢出且批量回滚干净', () => {
  const mat = new THREE.MeshStandardNodeMaterial();
  const baseColor = vec3(0.2, 0.3, 0.4);
  mat.colorNode = baseColor;

  // 1. 递归注册同一钩子直接抛错，不耗尽调用栈且原材质干净
  assert.throws(() => attachNodeHook(mat, {
    id: 'self-reenter',
    slot: 'colorNode',
    apply(prev) {
      attachNodeHook(mat, { id: 'self-reenter', slot: 'colorNode', replace: true, apply: (p) => p });
      return prev;
    },
  }), { code: 'usage.bad-argument' });
  assert.equal(mat.colorNode, baseColor);
  assert.deepEqual(listNodeHooks(mat), []);

  // 2. apply 内向未列出的其他槽位发起嵌套挂接被拦截，后续批次失败时不会遗留污染节点
  assert.throws(() => attachNodeHooks(mat, [
    { id: 'ok-pos', slot: 'positionNode', apply: () => positionLocal.add(vec3(0, 1, 0)) },
    {
      id: 'reenter-other-slot',
      slot: 'colorNode',
      apply(prev) {
        attachNodeHook(mat, { id: 'sneaky', slot: 'opacityNode', apply: () => float(0.5) });
        return prev;
      },
    },
  ]), { code: 'usage.bad-argument' });
  assert.equal(mat.positionNode, null);
  assert.equal(mat.opacityNode, null);
  assert.equal(mat.colorNode, baseColor);
  assert.deepEqual(listNodeHooks(mat), []);

  // 3. apply 内尝试卸载同材质已有钩子同样被拦截，原链完好
  const existing = attachNodeHook(mat, { id: 'base-hook', slot: 'colorNode', order: 0, apply: (p) => p.mul(float(2)) });
  const nodeBefore = mat.colorNode;
  assert.throws(() => attachNodeHook(mat, {
    id: 'reenter-detach',
    slot: 'colorNode',
    order: 10,
    apply(prev) {
      existing.detach();
      return prev;
    },
  }), { code: 'usage.bad-argument' });
  assert.equal(mat.colorNode, nodeBefore);
  assert.deepEqual(listNodeHooks(mat, 'colorNode'), [{ id: 'base-hook', slot: 'colorNode', order: 0 }]);

  // 显式 detachNodeHook 在回调之外仍正常工作
  assert.equal(detachNodeHook(mat, 'base-hook', 'colorNode'), true);
  assert.equal(mat.colorNode, baseColor);
  mat.dispose();
});

test('TSL Node Hook：持有过期句柄的旧工厂直接 dispose() 不得误删新工厂替换后的钩子', () => {
  const mat = new THREE.MeshStandardNodeMaterial();
  const f1 = create({ THREE });
  const f2 = create({ THREE });
  f1.attachNodeHook(mat, { id: 'shared', slot: 'colorNode', apply: () => vec3(1, 0, 0) });
  f2.attachNodeHook(mat, { id: 'shared', slot: 'colorNode', replace: true, apply: () => vec3(0, 1, 0) });
  const activeNode = mat.colorNode;

  // 不先调用旧句柄 detach()，直接调用旧工厂 dispose() 命中工厂清理路径
  f1.dispose();
  assert.equal(mat.colorNode, activeNode);
  assert.deepEqual(listNodeHooks(mat, 'colorNode'), [{ id: 'shared', slot: 'colorNode', order: 0 }]);

  f2.dispose();
  assert.equal(mat.colorNode, null);
  assert.deepEqual(listNodeHooks(mat), []);
  mat.dispose();
});

test('TSL Node Hook：重入期间调用工厂 dispose() 或包装句柄 detach() 抛错且不丢失清理记录', () => {
  const mat = new THREE.MeshStandardNodeMaterial();
  const baseColor = vec3(0.2, 0.3, 0.4);
  mat.colorNode = baseColor;

  // 1. 回调内调用工厂 dispose()：抛错、保留 owned，退出回调后再调 dispose() 100% 清干净
  const f1 = create({ THREE });
  f1.attachNodeHook(mat, { id: 'owned-1', slot: 'colorNode', order: 0, apply: (p) => p.mul(float(0.5)) });
  const nodeAfterOwned1 = mat.colorNode;
  assert.throws(() => attachNodeHook(mat, {
    id: 'reenter-factory-dispose',
    slot: 'colorNode',
    order: 10,
    apply(prev) {
      f1.dispose();
      return prev;
    },
  }), { code: 'usage.bad-argument' });
  assert.equal(mat.colorNode, nodeAfterOwned1);
  assert.deepEqual(listNodeHooks(mat, 'colorNode'), [{ id: 'owned-1', slot: 'colorNode', order: 0 }]);
  f1.dispose();
  assert.equal(mat.colorNode, baseColor, '退出回调后再次调用 f1.dispose() 必须完整清理原钩子');
  assert.deepEqual(listNodeHooks(mat), []);

  // 2. 批量挂接回调内调用工厂包装句柄 detach()：抛错、批回滚干净且不丢失 owned 记录
  const f2 = create({ THREE });
  const wrappedHandle = f2.attachNodeHook(mat, { id: 'owned-2', slot: 'colorNode', order: 0, apply: (p) => p.add(vec3(0.1, 0, 0)) });
  const nodeAfterOwned2 = mat.colorNode;
  assert.throws(() => attachNodeHooks(mat, [
    { id: 'batch-pos', slot: 'positionNode', apply: () => positionLocal.add(vec3(0, 1, 0)) },
    {
      id: 'reenter-wrapped-detach',
      slot: 'colorNode',
      order: 10,
      apply(prev) {
        wrappedHandle.detach();
        return prev;
      },
    },
  ]), { code: 'usage.bad-argument' });
  assert.equal(mat.positionNode, null);
  assert.equal(mat.colorNode, nodeAfterOwned2);
  assert.deepEqual(listNodeHooks(mat), [{ id: 'owned-2', slot: 'colorNode', order: 0 }]);
  f2.dispose();
  assert.equal(mat.colorNode, baseColor, '重入抛错后 f2.dispose() 仍必须完整清理 wrappedHandle');
  assert.deepEqual(listNodeHooks(mat), []);
  mat.dispose();
});

test('TSL Node Hook：多挂钩按 order 升序与注册序链式合成，卸载中间项后余项重合成，全卸还原 null', () => {
  const mat = new THREE.MeshStandardNodeMaterial();
  assert.equal(mat.colorNode, null);
  assert.equal(mat.opacityNode, null);
  assert.equal(mat.positionNode, null);
  assert.equal(mat.normalNode, null);
  assert.equal(mat.emissiveNode, null);

  const trace = [];
  const hLate = attachNodeHook(mat, {
    id: 'late',
    slot: 'colorNode',
    order: 20,
    apply(prev) {
      trace.push(['late', prev]);
      return (prev ?? vec3(0.5, 0.5, 0.5)).add(vec3(0.1, 0, 0));
    },
  });
  const hEarly = attachNodeHook(mat, {
    id: 'early',
    slot: 'colorNode',
    order: -10,
    apply(prev) {
      trace.push(['early', prev]);
      return (prev ?? vec3(0.5, 0.5, 0.5)).mul(float(2));
    },
  });
  const hMidA = attachNodeHook(mat, {
    id: 'mid-a',
    slot: 'colorNode',
    order: 0,
    apply(prev) {
      trace.push(['mid-a', prev]);
      return (prev ?? vec3(0.5, 0.5, 0.5)).mul(vec3(1, 0.8, 0.8));
    },
  });
  const hMidB = attachNodeHook(mat, {
    id: 'mid-b',
    slot: 'colorNode',
    order: 0,
    apply(prev) {
      trace.push(['mid-b', prev]);
      return (prev ?? vec3(0.5, 0.5, 0.5)).add(vec3(0, 0.05, 0));
    },
  });

  assert.deepEqual(
    listNodeHooks(mat, 'colorNode').map((x) => x.id),
    ['early', 'mid-a', 'mid-b', 'late'],
  );
  const lastRun = trace.slice(-4);
  assert.deepEqual(lastRun.map(([id]) => id), ['early', 'mid-a', 'mid-b', 'late']);
  assert.equal(lastRun[0][1], null);
  assert.equal(isTslNode(lastRun[1][1]), true);
  assert.equal(isTslNode(lastRun[2][1]), true);
  assert.equal(isTslNode(lastRun[3][1]), true);

  // 同时覆盖 opacityNode / positionNode / normalNode / emissiveNode 槽位
  attachNodeHook(mat, { id: 'fade', slot: 'opacityNode', apply: (p) => (p ?? float(1)).mul(float(0.5)) });
  attachNodeHook(mat, { id: 'disp', slot: 'positionNode', apply: (p) => (p ?? positionLocal).add(vec3(0, 1, 0)) });
  attachNodeHook(mat, { id: 'nrm', slot: 'normalNode', apply: (p) => (p ?? normalLocal).normalize() });
  attachNodeHook(mat, { id: 'glow', slot: 'emissiveNode', apply: (p) => (p ?? vec3(0, 0, 0)).add(vec3(0.2, 0.1, 0)) });

  // 卸载中间项 mid-a，其余三项按序重合成
  assert.equal(hMidA.detach(), true);
  assert.deepEqual(listNodeHooks(mat, 'colorNode').map((x) => x.id), ['early', 'mid-b', 'late']);
  assert.equal(isTslNode(mat.colorNode), true);

  // replace: true 允许原子更新已有挂钩
  const replaced = attachNodeHook(mat, {
    id: 'late',
    slot: 'colorNode',
    order: 5,
    replace: true,
    apply: (prev) => (prev ?? vec3(0.5, 0.5, 0.5)).add(vec3(0, 0, 0.2)),
  });
  assert.equal(replaced.attached, true);
  assert.deepEqual(listNodeHooks(mat, 'colorNode').map((x) => x.id), ['early', 'mid-b', 'late']);

  // 旧 hLate 句柄因被替换已失效，须用 replaced.detach() 卸载
  assert.equal(hLate.detach(), false);
  assert.equal(hEarly.detach(), true);
  assert.equal(hMidB.detach(), true);
  assert.equal(replaced.detach(), true);
  assert.equal(mat.colorNode, null);

  // detachAllNodeHooks 一键清理余下槽位并还原
  assert.equal(detachAllNodeHooks(mat), 4);
  assert.equal(mat.opacityNode, null);
  assert.equal(mat.positionNode, null);
  assert.equal(mat.normalNode, null);
  assert.equal(mat.emissiveNode, null);
  assert.deepEqual(listNodeHooks(mat), []);
  mat.dispose();
});

test('TSL Node Hook：批量挂接原子回滚与 create 句柄隔离释放', () => {
  const mat = new THREE.MeshStandardNodeMaterial();
  const baseColor = vec3(0.1, 0.2, 0.3);
  mat.colorNode = baseColor;

  assert.throws(() => attachNodeHooks(mat, [
    { id: 'ok-pos', slot: 'positionNode', apply: () => positionLocal.add(vec3(1, 0, 0)) },
    { id: 'bad-col', slot: 'colorNode', apply: () => 'diffuseColor.rgb *= vec3(1.0);' },
  ]), { code: 'usage.bad-argument' });
  assert.equal(mat.positionNode, null);
  assert.equal(mat.colorNode, baseColor);
  assert.deepEqual(listNodeHooks(mat), []);

  const external = attachNodeHook(mat, { id: 'ext', slot: 'colorNode', order: 0, apply: (p) => p.mul(float(0.5)) });
  const handle = create({ THREE });
  assert.equal(handle.object, undefined);
  handle.attachNodeHooks(mat, [
    { id: 'h-col', slot: 'colorNode', order: 10, apply: (p) => p.add(vec3(0.1, 0, 0)) },
    { id: 'h-op', slot: 'opacityNode', order: 0, apply: () => float(0.75) },
  ]);
  assert.equal(listNodeHooks(mat).length, 3);
  handle.dispose();
  assert.deepEqual(listNodeHooks(mat), [{ id: 'ext', slot: 'colorNode', order: 0 }]);
  assert.equal(mat.opacityNode, null);
  assert.notEqual(mat.colorNode, baseColor);

  external.detach();
  assert.equal(mat.colorNode, baseColor);
  mat.dispose();
});

test('TSL Node Hook：非法槽位（含空注册表卸载）、非 NodeMaterial、非法参数与不支持版本显式报错', () => {
  assert.ok(SUPPORTED_NODE_SLOTS.includes('colorNode'));
  assert.equal(isNodeMaterial(new THREE.MeshStandardNodeMaterial()), true);
  assert.equal(isNodeMaterial(new THREE.MeshBasicNodeMaterial()), true);
  assert.equal(isNodeMaterial(new THREE.MeshStandardMaterial()), false);

  const legacyMat = new THREE.MeshStandardMaterial();
  const basicNodeMat = new THREE.MeshBasicNodeMaterial();
  const stdNodeMat = new THREE.MeshStandardNodeMaterial();

  for (const badMat of [null, undefined, {}, legacyMat]) {
    assert.throws(
      () => attachNodeHook(badMat, { id: 'a', slot: 'colorNode', apply: () => vec3(1, 0, 0) }),
      { code: 'usage.bad-argument' },
    );
    assert.throws(() => detachNodeHook(badMat, 'a'), { code: 'usage.bad-argument' });
    assert.throws(() => listNodeHooks(badMat), { code: 'usage.bad-argument' });
  }

  // 空注册表上对非法槽位调用 attachNodeHook / detachNodeHook / listNodeHooks 都必须一致抛错
  for (const [mat, badSlot] of [
    [stdNodeMat, 'onBeforeCompile'],
    [stdNodeMat, 'nonExistentNode'],
    [stdNodeMat, ''],
    [stdNodeMat, '__proto__'],
    [basicNodeMat, 'emissiveNode'],
    [basicNodeMat, 'roughnessNode'],
  ]) {
    assert.throws(
      () => attachNodeHook(mat, { id: 'bad', slot: badSlot, apply: () => vec3(1, 0, 0) }),
      { code: 'usage.bad-argument' },
    );
    assert.throws(
      () => detachNodeHook(mat, 'bad', badSlot),
      { code: 'usage.bad-argument' },
    );
    assert.throws(
      () => listNodeHooks(mat, badSlot),
      { code: 'usage.bad-argument' },
    );
  }

  for (const badSpec of [
    null,
    { id: '', slot: 'colorNode', apply: () => vec3(1, 0, 0) },
    { id: '   ', slot: 'colorNode', apply: () => vec3(1, 0, 0) },
    { id: 'x', slot: 'colorNode', apply: 'not-a-fn' },
    { id: 'x', slot: 'colorNode', order: Number.NaN, apply: () => vec3(1, 0, 0) },
    { id: 'x', slot: 'colorNode', order: Number.POSITIVE_INFINITY, apply: () => vec3(1, 0, 0) },
  ]) {
    assert.throws(() => attachNodeHook(stdNodeMat, badSpec), { code: 'usage.bad-argument' });
  }
  assert.throws(() => create({ THREE: { REVISION: '186' } }), { code: 'usage.bad-argument' });

  legacyMat.dispose();
  basicNodeMat.dispose();
  stdNodeMat.dispose();
});

test('TSL Node Hook：WebGPURenderer 离屏浮点渲染实测顺序合成、幂等与卸载还原', async (t) => {
  const ctx = await tryCreateWebGpuContext(4, 4);
  if (!ctx) {
    t.skip('当前环境无可用 WebGPU 适配器，跳过离屏像素实测');
    return;
  }
  const { renderer } = ctx;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  cam.position.set(0, 0, 5);
  cam.lookAt(0, 0, 0);
  const mat = new THREE.MeshBasicNodeMaterial();
  const baseColor = vec3(0, 0, 1);
  mat.colorNode = baseColor;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), mat);
  scene.add(mesh);
  const rt = new THREE.RenderTarget(4, 4, { type: THREE.FloatType });

  const sampleRgb = async () => {
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    const px = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 4, 4);
    return [px[0], px[1], px[2]];
  };

  try {
    const p0 = await sampleRgb();
    assert.ok(Math.abs(p0[0] - 0) < 1e-4 && Math.abs(p0[1] - 0) < 1e-4 && Math.abs(p0[2] - 1) < 1e-4);

    const hMul = attachNodeHook(mat, { id: 'scale2', slot: 'colorNode', order: 20, apply: (p) => p.mul(float(2)) });
    const hAdd = attachNodeHook(mat, { id: 'addR', slot: 'colorNode', order: 10, apply: (p) => p.add(vec3(0.25, 0, 0)) });
    const p1 = await sampleRgb();
    assert.ok(Math.abs(p1[0] - 0.5) < 1e-4 && Math.abs(p1[1] - 0) < 1e-4 && Math.abs(p1[2] - 2.0) < 1e-4, `实际=${p1}`);

    const dup = attachNodeHook(mat, { id: 'addR', slot: 'colorNode', order: 10, apply: (p) => p.add(vec3(0.25, 0, 0)) });
    assert.equal(dup.detach(), false);
    const pDup = await sampleRgb();
    assert.ok(Math.abs(pDup[0] - 0.5) < 1e-4 && Math.abs(pDup[2] - 2.0) < 1e-4);

    hMul.detach();
    const p2 = await sampleRgb();
    assert.ok(Math.abs(p2[0] - 0.25) < 1e-4 && Math.abs(p2[2] - 1.0) < 1e-4, `实际=${p2}`);

    hAdd.detach();
    const p3 = await sampleRgb();
    assert.ok(Math.abs(p3[0] - 0) < 1e-4 && Math.abs(p3[1] - 0) < 1e-4 && Math.abs(p3[2] - 1.0) < 1e-4, `实际=${p3}`);
  } finally {
    mesh.geometry.dispose();
    mat.dispose();
    rt.dispose();
    await ctx.dispose();
  }
});
