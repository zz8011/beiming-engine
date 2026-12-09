// 契约校验器的自测：正例全过；每条不变量都有判定函数，正好拒掉自己的反例。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintContract } from './lint.mjs';
import { loadContracts, runContract } from './validate.mjs';

const loaded = await loadContracts();

test('每份契约：正例全部通过，没有判错的反例', () => {
  for (const name of loaded.contracts.keys()) {
    const { rows } = runContract(loaded, name);
    const bad = rows.filter((r) => !r.ok).map((r) => `${name}/${r.file}：${r.detail.join('；')}`);
    assert.deepEqual(bad, []);
  }
});

test('每份契约：每条不变量都有判定函数，每个反例都被自己那一条拒掉', () => {
  for (const [name, { dir, checks }] of loaded.contracts) {
    const { counts } = lintContract(dir);
    const { summary } = runContract(loaded, name);
    assert.equal(Object.keys(checks).length, counts.invariants, `${name}：判定函数的个数和第 4 节的不变量个数不一样`);
    assert.deepEqual({ byCheck: summary.byCheck, bySchema: summary.bySchema, unchecked: summary.unchecked }, { byCheck: counts.counterexamples, bySchema: 0, unchecked: 0 }, name);
  }
});

test('合法记录改坏一处就被对应的那一条拒掉', () => {
  const rec = { format: 'time-check/0.1', fps: '24/1', shots: [{ id: 's01', start: 0, frames: 48, seed: 1, shutterAngleDeg: 180 }], holds: [{ f: 5, n: 2, result: 4 }] };
  assert.deepEqual(loaded.validate(rec), { contract: 'time', schemaErrors: [], violations: {} });
  rec.holds[0].result = 6;
  assert.deepEqual(Object.keys(loaded.validate(rec).violations), ['T10']);
});

test('场景包材质的自发光参数：负的强度、负的颜色分量是结构非法', async () => {
  const { readFile } = await import('node:fs/promises');
  const head = JSON.parse(await readFile(new URL('./scene-pack/examples/head.json', import.meta.url), 'utf8'));
  const lens = () => head.materials.find((m) => m.name === 'lens').params;
  assert.deepEqual(loaded.validate(head).schemaErrors, []);
  for (const [key, bad] of [['emissionStrength', -1], ['emissionColor', [0.2, -0.1, 0.5]]]) {
    const keep = lens()[key];
    lens()[key] = bad;
    assert.ok(loaded.validate(head).schemaErrors.some((e) => e.includes(`/params/${key}`)), key);
    lens()[key] = keep;
  }
});

test('场景包材质的节点图：与图案节点同时出现、输出接到登记表之外的参数、连线多了键，都是结构非法', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/graph.json', import.meta.url), 'utf8');
  assert.deepEqual(loaded.validate(JSON.parse(text)).schemaErrors, []);
  for (const edit of [
    (m) => { m.pattern = [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }]; },
    (m) => { m.graph.outputs.sheen = { node: 'r', output: 'value' }; },
    (m) => { m.graph.nodes[2].inputs.a.extra = 1; },
    (m) => { delete m.graph.nodes[0].inputs; },
    (m) => { m.params.anisotropic = 0.8; },
    (m) => { m.graph.outputs.anisotropic = { node: 'r', output: 'value' }; },
  ]) {
    const pack = JSON.parse(text);
    edit(pack.materials[0]);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(edit));
  }
  // 正例：anisotropic == 0 允许不带 tangent；带 graph.outputs.tangent 的各向异性材质通过校验
  const okZero = JSON.parse(text);
  delete okZero.materials[0].graph;
  okZero.materials[0].params.anisotropic = 0;
  assert.deepEqual(loaded.validate(okZero).schemaErrors, []);
  const okTan = JSON.parse(text);
  okTan.materials[0].params.anisotropic = 0.8;
  okTan.materials[0].graph.outputs.tangent = { node: 'r', output: 'value' };
  assert.deepEqual(loaded.validate(okTan).schemaErrors, []);
  const okSpecMax = JSON.parse(text);
  okSpecMax.materials[0].params.specularIorLevel = 1e38;
  assert.deepEqual(loaded.validate(okSpecMax).schemaErrors, []);
  for (const badSpec of [2e38, 1e39]) {
    const pack = JSON.parse(text);
    pack.materials[0].params.specularIorLevel = badSpec;
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], `specularIorLevel=${badSpec} 应被 schema 拒收`);
  }
});

test('场景包图案节点 mix.set：不得出现高光等级与各向异性参数', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/head.json', import.meta.url), 'utf8');
  for (const [k, v] of [['specularIorLevel', 0.8], ['anisotropic', 0.5], ['anisotropicRotation', 0.25], ['ior', 1.5], ['transmissionWeight', 0.5], ['thinWall', true], ['specularTint', [1, 1, 1]], ['color', [1, 1, 1]], ['distribution', 'ggx'], ['subsurfaceWeight', 0.5], ['subsurfaceRadius', [1, 0.2, 0.1]], ['subsurfaceScale', 0.01], ['subsurfaceIor', 1.4], ['subsurfaceAnisotropy', 0.2], ['subsurfaceMethod', 'random_walk']]) {
    const pack = JSON.parse(text);
    const mat = pack.materials.find((m) => m.pattern?.some((n) => n.node === 'mix'));
    mat.pattern.find((n) => n.node === 'mix').set[k] = v;
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], `mix.set.${k} 应被 schema 拒收`);
  }
});

test('场景包 N2a 材质参数与独立玻璃/折射闭包：正例通过、非法取值与缺必填项被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/graph.json', import.meta.url), 'utf8');
  // surface 透射 + 薄壁 + IOR + specularTint + 节点图输出
  const okSurf = JSON.parse(text);
  Object.assign(okSurf.materials[0].params, { ior: 1.5, transmissionWeight: 0.75, thinWall: true, specularTint: [0.9, 1.2, 1.0] });
  okSurf.materials[0].graph.outputs.ior = { node: 'r', output: 'value' };
  okSurf.materials[0].graph.outputs.transmissionWeight = { node: 'r', output: 'value' };
  okSurf.materials[0].graph.outputs.specularTint = { node: 'r', output: 'value' };
  assert.deepEqual(loaded.validate(okSurf).schemaErrors, []);
  // glass / refraction 独立闭包
  for (const [closure, params] of [
    ['glass', { color: [0.95, 1.0, 0.95], roughness: 0.1, ior: 1.5, distribution: 'multi_ggx' }],
    ['glass', { color: [1, 1, 1], roughness: 0.2, ior: 1.5, distribution: 'ggx' }],
    ['refraction', { color: [0.9, 0.95, 1.0], roughness: 0.15, ior: 1.45, distribution: 'ggx' }],
  ]) {
    const pack = JSON.parse(text);
    pack.materials[0] = { name: 'g', closure, params, graph: { nodes: pack.materials[0].graph.nodes, outputs: { color: { node: 'r', output: 'value' } } } };
    assert.deepEqual(loaded.validate(pack).schemaErrors, [], closure);
  }
  // 反例：ior <= 0 或 > 1000、transmissionWeight > 1、glass 缺 ior、refraction 写 multi_ggx 或 beckmann、
  // 以及按闭包约束的非法 params / pattern / graph.outputs（Schema 与 Rust 读入器口径一致）
  for (const mutate of [
    (p) => { p.materials[0].params.ior = 0; },
    (p) => { p.materials[0].params.ior = 1001; },
    (p) => { p.materials[0].params.transmissionWeight = 1.2; },
    (p) => { p.materials[0].params.color = [1, 1, 1]; },
    (p) => { p.materials[0].params.distribution = 'multi_ggx'; },
    (p) => { p.materials[0].graph.outputs.color = { node: 'r', output: 'value' }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'glass', params: { color: [1, 1, 1], roughness: 0 } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'glass', params: { color: [1, 1, 1], roughness: 0, ior: 1.5, distribution: 'beckmann' } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'glass', params: { color: [1, 1, 1], roughness: 0, ior: 1.5, thinWall: true } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'glass', params: { color: [1, 1, 1], roughness: 0, ior: 1.5 }, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }] }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'glass', params: { color: [1, 1, 1], roughness: 0, ior: 1.5 }, graph: { nodes: p.materials[0].graph.nodes, outputs: { baseColor: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'refraction', params: { color: [1, 1, 1], roughness: 0, ior: 1.45, distribution: 'multi_ggx' } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'refraction', params: { color: [1, 1, 1], roughness: 0, ior: 1.45, thinWall: true } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'refraction', params: { color: [1, 1, 1], roughness: 0, ior: 1.45 }, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }] }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'refraction', params: { color: [1, 1, 1], roughness: 0, ior: 1.45 }, graph: { nodes: p.materials[0].graph.nodes, outputs: { transmissionWeight: { node: 'r', output: 'value' } } } }; },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
});

test('场景包 N2b 次表面散射参数与独立 subsurface_scattering/translucent 闭包：正例通过、非法取值与不支持模式被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/graph.json', import.meta.url), 'utf8');
  // surface 次表面 + 节点图输出
  const okSurf = JSON.parse(text);
  Object.assign(okSurf.materials[0].params, {
    subsurfaceWeight: 0.8,
    subsurfaceRadius: [1.0, 0.2, 0.1],
    subsurfaceScale: 0.02,
    subsurfaceIor: 1.4,
    subsurfaceAnisotropy: 0.3,
    subsurfaceMethod: 'random_walk_skin',
    thinWall: false,
  });
  for (const k of ['subsurfaceWeight', 'subsurfaceRadius', 'subsurfaceScale', 'subsurfaceIor', 'subsurfaceAnisotropy']) {
    okSurf.materials[0].graph.outputs[k] = { node: 'r', output: 'value' };
  }
  assert.deepEqual(loaded.validate(okSurf).schemaErrors, []);
  // 独立 subsurface_scattering 与 translucent 闭包
  for (const [closure, params, outs] of [
    ['subsurface_scattering', { color: [0.9, 0.6, 0.5], subsurfaceRadius: [1, 0.2, 0.1], subsurfaceScale: 0.01, subsurfaceIor: 1.4, subsurfaceAnisotropy: 0.2, subsurfaceMethod: 'random_walk', roughness: 0.5 }, { color: { node: 'r', output: 'value' }, subsurfaceScale: { node: 'r', output: 'value' } }],
    ['subsurface_scattering', { color: [0.8, 0.8, 0.8], subsurfaceMethod: 'burley' }, { normal: { node: 'r', output: 'value' } }],
    ['translucent', { color: [0.4, 0.8, 0.3] }, { color: { node: 'r', output: 'value' }, normal: { node: 'r', output: 'value' } }],
  ]) {
    const pack = JSON.parse(text);
    pack.materials[0] = { name: 's', closure, params, graph: { nodes: pack.materials[0].graph.nodes, outputs: outs } };
    assert.deepEqual(loaded.validate(pack).schemaErrors, [], closure);
  }
  // 反例：非法范围、不支持模式、按闭包禁止字段/pattern/graph.outputs
  for (const mutate of [
    (p) => { p.materials[0].params.subsurfaceWeight = 1.1; },
    (p) => { p.materials[0].params.subsurfaceScale = -0.01; },
    (p) => { p.materials[0].params.subsurfaceRadius = [1, -0.1, 0.1]; },
    (p) => { p.materials[0].params.subsurfaceIor = 0; },
    (p) => { p.materials[0].params.subsurfaceIor = 1001; },
    (p) => { p.materials[0].params.subsurfaceAnisotropy = 1.5; },
    (p) => { p.materials[0].params.subsurfaceMethod = 'random_walk_legacy'; },
    (p) => { p.materials[0] = { name: 's', closure: 'subsurface_scattering', params: { subsurfaceScale: 0.01 } }; },
    (p) => { p.materials[0] = { name: 's', closure: 'subsurface_scattering', params: { color: [1, 1, 1], subsurfaceWeight: 0.5 } }; },
    (p) => { p.materials[0] = { name: 's', closure: 'subsurface_scattering', params: { color: [1, 1, 1], thinWall: true } }; },
    (p) => { p.materials[0] = { name: 's', closure: 'subsurface_scattering', params: { color: [1, 1, 1] }, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }] }; },
    (p) => { p.materials[0] = { name: 's', closure: 'subsurface_scattering', params: { color: [1, 1, 1] }, graph: { nodes: p.materials[0].graph.nodes, outputs: { baseColor: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 't', closure: 'translucent', params: {} }; },
    (p) => { p.materials[0] = { name: 't', closure: 'translucent', params: { color: [1, 1, 1], roughness: 0.5 } }; },
    (p) => { p.materials[0] = { name: 't', closure: 'translucent', params: { color: [1, 1, 1] }, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }] }; },
    (p) => { p.materials[0] = { name: 't', closure: 'translucent', params: { color: [1, 1, 1] }, graph: { nodes: p.materials[0].graph.nodes, outputs: { subsurfaceScale: { node: 'r', output: 'value' } } } }; },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
});

test('场景包均质体积材质与世界体积：正例通过、非法取值与非均质标记被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/graph.json', import.meta.url), 'utf8');
  for (const mutate of [
    (p) => {
      p.materials[0] = { name: 'vol_abs', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'absorption', color: [0.2, 0.8, 0.4], density: 1.5 } };
    },
    (p) => {
      p.materials[0] = { name: 'vol_scat', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'scatter', color: [0.85, 0.85, 0.9], density: 0.6, anisotropy: 0.5 } };
    },
    (p) => {
      p.materials[0] = {
        name: 'vol_prin', closure: 'volume_only', params: {},
        volume: { homogeneous: true, kind: 'principled', color: [0.7, 0.75, 0.8], density: 1.2, anisotropy: 0.3, absorptionColor: [0.1, 0.3, 0.6], emissionStrength: 0.5, emissionColor: [1, 0.6, 0.2] },
      };
    },
    (p) => {
      p.materials[0] = {
        name: 'glass_abs', closure: 'glass', params: { color: [1, 1, 1], roughness: 0, ior: 1.5, distribution: 'multi_ggx' },
        volume: { homogeneous: true, kind: 'absorption', color: [0.15, 0.85, 0.4], density: 2.0 },
      };
    },
    (p) => {
      p.world.volume = { homogeneous: true, kind: 'scatter', color: [0.8, 0.85, 0.95], density: 0.14, anisotropy: 0.45 };
    },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.deepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
  for (const mutate of [
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {} }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: { roughness: 0.5 }, volume: { homogeneous: true, kind: 'absorption', color: [0.5, 0.5, 0.5], density: 1 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: false, kind: 'absorption', color: [0.5, 0.5, 0.5], density: 1 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'absorption', color: [0.5, 0.5, 0.5], density: -0.1 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'absorption', color: [0.5, 0.5, 0.5], density: 1, anisotropy: 0.2 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'scatter', color: [0.5, 0.5, 0.5], density: 1, anisotropy: 1.2 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'scatter', color: [0.5, 0.5, 0.5], density: 1, emissionStrength: 1 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'principled', color: [0.5, 0.5, 0.5], density: 1, blackbodyIntensity: 1 } }; },
    (p) => { p.materials[0] = { name: 'v', closure: 'volume_only', params: {}, volume: { homogeneous: true, kind: 'absorption', color: [0.5, 0.5, 0.5], density: 1 }, graph: p.materials[0].graph }; },
    (p) => { p.world.volume = { homogeneous: false, kind: 'scatter', color: [0.8, 0.8, 0.8], density: 0.2 }; },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
});

test('场景包自发光、透明闭包与闭包组合树：正例通过、非法字段与缺失必填项被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/graph.json', import.meta.url), 'utf8');
  for (const mutate of [
    (p) => {
      p.materials[0].graph.outputs.emissionColor = { node: 'r', output: 'value' };
      p.materials[0].graph.outputs.emissionStrength = { node: 'r', output: 'value' };
    },
    (p) => {
      p.materials[0] = {
        name: 'emit', closure: 'emission', params: { color: [1, 0.5, 0.2], strength: 4 },
        graph: { nodes: p.materials[0].graph.nodes, outputs: { color: { node: 'r', output: 'value' }, strength: { node: 'r', output: 'value' } } },
      };
    },
    (p) => {
      p.materials[0] = {
        name: 'tr', closure: 'transparent', params: { color: [0.8, 0.9, 1] },
        graph: { nodes: p.materials[0].graph.nodes, outputs: { color: { node: 'r', output: 'value' } } },
      };
    },
    (p) => {
      p.materials[0] = {
        name: 'cg', closure: 'graph', params: {},
        graph: {
          nodes: [
            { id: 'e', type: 'emission', inputs: { color: [1, 1, 1], strength: 2 } },
            { id: 't', type: 'transparent_bsdf', inputs: { color: [0.5, 0.5, 0.5] } },
            { id: 'a', type: 'add_closure', inputs: { shader1: { node: 'e', output: 'emission' }, shader2: { node: 't', output: 'bsdf' } } },
          ],
          outputs: { surface: { node: 'a', output: 'shader' } },
        },
      };
    },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.deepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
  for (const mutate of [
    (p) => { p.materials[0].params.strength = 2; },
    (p) => { p.materials[0].graph.outputs.strength = { node: 'r', output: 'value' }; },
    (p) => { p.materials[0].graph.outputs.surface = { node: 'r', output: 'value' }; },
    (p) => { p.materials[0] = { name: 'e', closure: 'emission', params: { color: [1, 1, 1] } }; },
    (p) => { p.materials[0] = { name: 'e', closure: 'emission', params: { color: [1, 1, 1], strength: -1 } }; },
    (p) => { p.materials[0] = { name: 'e', closure: 'emission', params: { color: [1, 1, 1], strength: 1, roughness: 0.5 } }; },
    (p) => { p.materials[0] = { name: 'e', closure: 'emission', params: { color: [1, 1, 1], strength: 1 }, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }] }; },
    (p) => { p.materials[0] = { name: 'e', closure: 'emission', params: { color: [1, 1, 1], strength: 1 }, graph: { nodes: p.materials[0].graph.nodes, outputs: { baseColor: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 't', closure: 'transparent', params: {} }; },
    (p) => { p.materials[0] = { name: 't', closure: 'transparent', params: { color: [1, 1, 1], strength: 1 } }; },
    (p) => { p.materials[0] = { name: 't', closure: 'transparent', params: { color: [1, 1, 1] }, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }] }; },
    (p) => { p.materials[0] = { name: 't', closure: 'transparent', params: { color: [1, 1, 1] }, graph: { nodes: p.materials[0].graph.nodes, outputs: { normal: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'graph', params: {} }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'graph', params: { roughness: 0.5 }, graph: { nodes: p.materials[0].graph.nodes, outputs: { surface: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'graph', params: {}, graph: { nodes: p.materials[0].graph.nodes, outputs: { baseColor: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'graph', params: {}, graph: { nodes: p.materials[0].graph.nodes, outputs: { surface: { node: 'r', output: 'value' }, roughness: { node: 'r', output: 'value' } } } }; },
    (p) => { p.materials[0] = { name: 'g', closure: 'graph', params: {}, pattern: [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }], graph: { nodes: p.materials[0].graph.nodes, outputs: { surface: { node: 'r', output: 'value' } } } }; },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
});

test('场景包卡通闭包：正例（含灯的 toonRole）通过；缺必填、值域、别的闭包的参数、卡通参数写在 surface 上、带图案节点 / 节点图 / 体积、两盏主光被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/toon.json', import.meta.url), 'utf8');
  assert.deepEqual(loaded.validate(JSON.parse(text)).schemaErrors, []);
  const minimal = JSON.parse(text);
  minimal.materials[0].params = { baseColor: [1, 1, 1], shade1Color: [0.5, 0.5, 0.5] };
  delete minimal.lights[0].toonRole;
  assert.deepEqual(loaded.validate(minimal).schemaErrors, [], '只写两个色、灯不标角色也是合法的');
  for (const mutate of [
    (p) => { delete p.materials[0].params.shade1Color; },
    (p) => { p.materials[0].params.step1 = 1.2; },
    (p) => { p.materials[0].params.indirectGain = -0.1; },
    (p) => { p.materials[0].params.rimColor = [1, 1.5, 1]; },
    (p) => { p.materials[0].params.metallic = 0; },
    (p) => { p.materials[0].params.color = [1, 1, 1]; },
    (p) => { p.materials[0].pattern = [{ node: 'bevel', radius: 0.01, samples: 4, out: 'normal' }]; },
    (p) => { p.materials[0].graph = { nodes: [], outputs: {} }; },
    (p) => { p.materials[0].volume = { homogeneous: true, kind: 'absorption', color: [1, 1, 1], density: 1 }; },
    (p) => { p.materials[1].params.rimAmt = 0.5; },
    (p) => { p.lights[0].toonRole = 'rim'; },
    (p) => { p.lights[1].toonRole = 'key'; },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
});

test('场景包平行光的张角：正例（写了、写 0、不写）通过；负的、超过 π 的、不是数的、别的类型的灯带它被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./scene-pack/examples/head.json', import.meta.url), 'utf8');
  const sun = (p) => p.lights.find((l) => l.type === 'sun');
  assert.ok(sun(JSON.parse(text)).angle > 0, '例子里的平行光写着张角');
  for (const angle of [0, Math.PI, undefined]) {
    const pack = JSON.parse(text);
    if (angle === undefined) delete sun(pack).angle; else sun(pack).angle = angle;
    assert.deepEqual(loaded.validate(pack).schemaErrors, [], String(angle));
  }
  for (const mutate of [
    (p) => { sun(p).angle = -0.01; },
    (p) => { sun(p).angle = 3.2; },
    (p) => { sun(p).angle = '2deg'; },
    (p) => { p.lights.find((l) => l.type !== 'sun').angle = 0.1; },
  ]) {
    const pack = JSON.parse(text);
    mutate(pack);
    assert.notDeepEqual(loaded.validate(pack).schemaErrors, [], String(mutate));
  }
});

test('锁文件的算子链：空数组是结构非法', async () => {
  const { readFile } = await import('node:fs/promises');
  const lock = JSON.parse(await readFile(new URL('./lock/examples/view-chain.json', import.meta.url), 'utf8'));
  assert.deepEqual(loaded.validate(lock).schemaErrors, []);
  const [key] = Object.keys(lock.viewChain);
  lock.viewChain[key] = [];
  assert.ok(loaded.validate(lock).schemaErrors.some((e) => e.includes(`/viewChain/${key}`)), key);
});

test('事件核对 EV4 拒绝指向非切点的 cut 算式', () => {
  const film = {
    format: 'film/3.0',
    id: 'f_cut',
    output: { size: [640, 360], fps: '24/1', frames: 1000 },
    shots: [{ id: 's01', in: 0, out: 1000, source: 'blender', host: 'cycles', mode: 'cards-data', colorRef: 'scene' }],
    events: [{ id: 'bad', frame: 'cut(999)' }],
    style: { view: { scene: 'agx-mhc', display: 'srgb' } },
    predicates: { base: ['floor@1'] },
    delivery: { master: 'h264-crf14-bt709' },
  };
  const events = {
    format: 'events/0.1',
    film: 'f_cut',
    fps: '24/1',
    frames: 1000,
    events: [{ id: 'bad', frame: 999, sub: 0, kind: 'named', from: 'film' }],
  };
  const res = loaded.validate({ format: 'events-check/0.1', events, film });
  assert.deepEqual(res.schemaErrors, []);
  assert.deepEqual(Object.keys(res.violations), ['EV4']);
});

test('场景包网格可选 deform：正例与 SP1/SP8 通过，列不对由结构定义拒，形状、字节数、漏文件由 SP8、SP1 拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const packText = await readFile(new URL('./scene-pack/examples/deform.json', import.meta.url), 'utf8');
  const checkText = await readFile(new URL('./scene-pack/examples/check-deform.json', import.meta.url), 'utf8');
  const ok = { contract: 'scene-pack', schemaErrors: [], violations: {} };
  assert.deepEqual(loaded.validate(JSON.parse(packText)), ok);
  assert.deepEqual(loaded.validate(JSON.parse(checkText)), ok);
  // 不带 deform 的网格照旧
  const plain = JSON.parse(packText);
  delete plain.geometry.meshes[1].deform;
  assert.deepEqual(loaded.validate(plain), ok);
  for (const mutate of [
    (p) => { p.geometry.meshes[1].deform.fields = ['cornerNormal', 'position']; },
    (p) => { p.geometry.meshes[1].deform.fields = ['position']; },
    (p) => { p.geometry.meshes[1].deform.file = 'frames/deform-cloth.bin'; },
    (p) => { p.geometry.meshes[1].deform.extra = 1; },
  ]) {
    const p = JSON.parse(packText);
    mutate(p);
    assert.notDeepEqual(loaded.validate(p).schemaErrors, [], String(mutate));
  }
  for (const shape of [[24, 25, 3], [24, 150], [25, 25, 6]]) {
    const p = JSON.parse(packText);
    p.geometry.meshes[1].deform.shape = shape;
    assert.deepEqual(Object.keys(loaded.validate(p).violations), ['SP8'], JSON.stringify(shape));
  }
  const badBytes = JSON.parse(checkText);
  badBytes.files.find((f) => f.path === 'frames/deform-cloth.f32').bytes -= 24;
  assert.deepEqual(Object.keys(loaded.validate(badBytes).violations), ['SP8']);
  const missing = JSON.parse(checkText);
  missing.files = missing.files.filter((f) => f.path !== 'frames/deform-cloth.f32');
  assert.deepEqual(Object.keys(loaded.validate(missing).violations), ['SP1']);
});

test('场景包可选 frames.shutter：正例与 SP1/SP3/SP8 通过，列与维数不对由结构定义拒，形状、字节数、漏文件、偏移、带变形表分别由 SP8、SP1、SP20 拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const packText = await readFile(new URL('./scene-pack/examples/shutter.json', import.meta.url), 'utf8');
  const checkText = await readFile(new URL('./scene-pack/examples/check-shutter.json', import.meta.url), 'utf8');
  const ok = { contract: 'scene-pack', schemaErrors: [], violations: {} };
  assert.deepEqual(loaded.validate(JSON.parse(packText)), ok);
  assert.deepEqual(loaded.validate(JSON.parse(checkText)), ok);
  const plain = JSON.parse(packText);
  delete plain.frames.shutter;
  assert.deepEqual(loaded.validate(plain), ok);
  for (const mutate of [
    (p) => { p.frames.shutter.instances.fields = ['mat16', 'fovY']; },
    (p) => { p.frames.shutter.camera.fields = ['mat16']; },
    (p) => { p.frames.shutter.instances.shape = [24, 2, 32]; },
    (p) => { p.frames.shutter.camera.shape = [24, 34]; },
    (p) => { p.frames.shutter.offsets = []; },
    (p) => { delete p.frames.shutter.offsets; },
    (p) => { p.frames.shutter.lights = p.frames.lights; },
    (p) => { p.frames.instances.shape = [24, 1, 2, 16]; },
  ]) {
    const p = JSON.parse(packText);
    mutate(p);
    assert.notDeepEqual(loaded.validate(p).schemaErrors, [], String(mutate));
  }
  for (const mutate of [
    (p) => { p.frames.shutter.instances.shape = [24, 2, 3, 16]; },
    (p) => { p.frames.shutter.camera.shape = [24, 1, 17]; },
    (p) => { p.frames.shutter.camera.shape = [23, 2, 17]; },
    (p) => { p.frames.shutter.offsets = [-0.25, 0.25, 0.5]; },
  ]) {
    const p = JSON.parse(packText);
    mutate(p);
    assert.deepEqual(Object.keys(loaded.validate(p).violations), ['SP8'], String(mutate));
  }
  for (const offsets of [[-1, 0.25], [-0.25, 1], [0.25, -0.25], [0.25, 0.25], [-0.25, 0]]) {
    const p = JSON.parse(packText);
    p.frames.shutter.offsets = offsets;
    assert.deepEqual(Object.keys(loaded.validate(p).violations), ['SP20'], JSON.stringify(offsets));
  }
  const badBytes = JSON.parse(checkText);
  badBytes.files.find((f) => f.path === 'frames/shutter-camera.f32').bytes -= 4;
  assert.deepEqual(Object.keys(loaded.validate(badBytes).violations), ['SP8']);
  const missing = JSON.parse(checkText);
  missing.files = missing.files.filter((f) => f.path !== 'frames/shutter-instances.f32');
  assert.deepEqual(Object.keys(loaded.validate(missing).violations), ['SP1']);
  // 子帧那一行镜像了，实例表第四列却是 0
  const mirrored = JSON.parse(checkText);
  mirrored.tables.frameInstances[1].mat16[0] *= -1;
  mirrored.tables.frameInstances[1].mat16[1] *= -1;
  mirrored.tables.frameInstances[1].mat16[2] *= -1;
  assert.deepEqual(Object.keys(loaded.validate(mirrored).violations), ['SP3']);
});

test('场景包可选 world.env：正例与 SP1/SP8 文件引用/字节数通过，非法路径/尺寸/强度/长度被拒', async () => {
  const { readFile } = await import('node:fs/promises');
  const packText = await readFile(new URL('./scene-pack/examples/world-env.json', import.meta.url), 'utf8');
  const checkText = await readFile(new URL('./scene-pack/examples/check-world-env.json', import.meta.url), 'utf8');
  // 正例：含 strength、省略 strength、与 world.volume 共存、核对记录 SP1+SP8 均通过
  assert.deepEqual(loaded.validate(JSON.parse(packText)), { contract: 'scene-pack', schemaErrors: [], violations: {} });
  assert.deepEqual(loaded.validate(JSON.parse(checkText)), { contract: 'scene-pack', schemaErrors: [], violations: {} });
  for (const mutate of [
    (p) => { delete p.world.env.strength; },
    (p) => { delete p.world.group; },
    (p) => { p.world.group = 'sky-2'; },
    (p) => { p.world.env.strength = 0; },
    (p) => { p.world.env.file = 'env/sky.f32'; p.world.visibleToCamera = true; },
    (p) => { p.world.volume = { homogeneous: true, kind: 'scatter', color: [0.8, 0.85, 0.9], density: 0.1, anisotropy: 0.2 }; },
  ]) {
    const p = JSON.parse(packText);
    mutate(p);
    assert.deepEqual(loaded.validate(p), { contract: 'scene-pack', schemaErrors: [], violations: {} }, String(mutate));
  }
  // 反例（Schema）：路径穿越、绝对路径、反斜杠、盘符、空段、非 .f32 扩展名、尺寸非正整数、负/非有限/非数字强度、多余键、缺必填键
  for (const mutate of [
    (p) => { p.world.group = 'Sky'; },
    (p) => { p.world.group = ''; },
    (p) => { p.world.group = 3; },
    (p) => { p.world.env.file = '../world_env.f32'; },
    (p) => { p.world.env.file = '/abs/world_env.f32'; },
    (p) => { p.world.env.file = 'sub\\world_env.f32'; },
    (p) => { p.world.env.file = 'C:world_env.f32'; },
    (p) => { p.world.env.file = 'a//world_env.f32'; },
    (p) => { p.world.env.file = 'world_env.exr'; },
    (p) => { p.world.env.file = ''; },
    (p) => { p.world.env.size = [0, 1024]; },
    (p) => { p.world.env.size = [2048, 0]; },
    (p) => { p.world.env.size = [-4, 16]; },
    (p) => { p.world.env.size = [2048.5, 1024]; },
    (p) => { p.world.env.size = [2048]; },
    (p) => { p.world.env.size = [2048, 1024, 3]; },
    (p) => { p.world.env.strength = -0.1; },
    (p) => { p.world.env.strength = '1.0'; },
    (p) => { p.world.env.extra = 1; },
    (p) => { delete p.world.env.file; },
    (p) => { delete p.world.env.size; },
  ]) {
    const p = JSON.parse(packText);
    mutate(p);
    assert.notDeepEqual(loaded.validate(p).schemaErrors, [], String(mutate));
  }
  // 反例（SP8）：world.env.strength 为非有限数（Infinity 绕过 JSON Schema minimum: 0，由 SP8 显式拒收；-Infinity / NaN 被 schema 或 SP8 拒收）
  const infPack = JSON.parse(packText);
  infPack.world.env.strength = Number.POSITIVE_INFINITY;
  assert.deepEqual(Object.keys(loaded.validate(infPack).violations), ['SP8']);
  for (const badStrength of [Number.NEGATIVE_INFINITY, Number.NaN]) {
    const p = JSON.parse(packText);
    p.world.env.strength = badStrength;
    const res = loaded.validate(p);
    assert.ok(res.schemaErrors.length > 0 || Object.hasOwn(res.violations, 'SP8'), `strength=${String(badStrength)}`);
  }
  // 反例（SP8）：world_env.f32 字节数不等于 w * h * 3 * 4
  const badBytes = JSON.parse(checkText);
  badBytes.files.find((f) => f.path === 'world_env.f32').bytes -= 12;
  assert.deepEqual(Object.keys(loaded.validate(badBytes).violations), ['SP8']);
  // 反例（SP1）：包目录缺少 world_env.f32
  const missingEnv = JSON.parse(checkText);
  missingEnv.files = missingEnv.files.filter((f) => f.path !== 'world_env.f32');
  assert.deepEqual(Object.keys(loaded.validate(missingEnv).violations), ['SP1']);
});
