// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  IR_BLOCKS,
  MAX_IR_TOKENS,
  SCHEMA_PATH,
  SCHEMA_URL,
  SceneDslError,
  applyJsonPatch,
  compileSceneToTsl,
  computeSnapshotId,
  createSceneStore,
  estimateTokens,
  kelvinToHex,
  sceneCreate,
  sceneGet,
  scenePatch,
  sceneRollback,
  validateSceneIr,
} from './index.mjs';
import { atomicWriteJson, resolveSnapshotPath } from './store.mjs';

function makeBaseIr() {
  return {
    space_lighting: {
      gi_lightmap_uri: 'assets/lightmaps/hall_gi.exr',
      exposure: 1.15,
      ambient_kelvin: 5600,
      key_lights: [
        { id: 'key_main', color_hex: '#fff2dc', intensity: 4.5, position: [6, 9, 5] },
        { id: 'rim_cool', color_hex: '#7eb6ff', intensity: 1.8, position: [-5, 4, -6] },
      ],
      fog: { color_hex: '#0c1824', density: 0.018 },
    },
    hero_character: {
      glb_uri: 'assets/characters/hero.glb',
      gnm_expressions: { smile: 0.25, brow_up: 0.1, blink_l: 0 },
      breathing_hz: 0.28,
      gaze_target: [0, 1.55, 3.2],
      sss_skin: { scatter_color_hex: '#ff9678', thickness: 0.45, subsurface_scale: 0.85 },
    },
    water_caustics: {
      enabled: true,
      grid_size: 256,
      wave_speed: 1.2,
      damping: 0.96,
      caustic_intensity: 1.65,
      caustic_kelvin: 6800,
      receive_mask_targets: ['pool_floor', 'pillar_base'],
    },
    kun_volume_ribbons: {
      enabled: true,
      particle_count: 16384,
      curl_freq: 0.45,
      curl_amp: 2.1,
      spline_points: [[-8, 3, -4], [-2, 6, -1], [3, 4, 2], [9, 7, 5]],
      volume_glow: { color_hex: '#4dd8ff', opacity: 0.72, density: 1.4 },
    },
  };
}

function extractSection(tsl, block) {
  const start = `// BEGIN:${block}`;
  const end = `// END:${block}`;
  const i = tsl.indexOf(start);
  const j = tsl.indexOf(end);
  assert.ok(i >= 0 && j > i, `missing TSL section markers for ${block}`);
  return tsl.slice(i, j + end.length);
}

describe('beiming-scene-dsl schema & token budget', () => {
  it('exports valid Windows-safe schema URL/path and stays strictly <= 1200 tokens', () => {
    assert.equal(SCHEMA_URL, pathToFileURL(SCHEMA_PATH).href);
    const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    assert.deepEqual(schema.required, IR_BLOCKS);
    assert.equal(schema.additionalProperties, false);
    const ir = makeBaseIr();
    const res = validateSceneIr(ir);
    const tokens = estimateTokens(JSON.stringify(ir));
    assert.equal(tokens, Math.ceil(JSON.stringify(ir).length / 3.5));
    assert.equal(res.tokens, tokens);
    assert.ok(tokens <= MAX_IR_TOKENS, `IR tokens ${tokens} exceeded ${MAX_IR_TOKENS}`);
    console.log(`# ir_tokens=${tokens}/${MAX_IR_TOKENS} bytes=${res.bytes}`);

    const bloated = makeBaseIr();
    bloated.hero_character.gnm_expressions = {};
    for (let i = 0; i < 64; i++) bloated.hero_character.gnm_expressions[`long_expression_channel_name_exceeding_budget_${String(i).padStart(2, '0')}`] = 0.5;
    bloated.water_caustics.receive_mask_targets = Array.from({ length: 64 }, (_, i) => `receive_mask_surface_target_name_${String(i).padStart(2, '0')}`);
    assert.throws(() => validateSceneIr(bloated), { name: 'SceneDslError', code: 'IR_TOKEN_BUDGET' });
  });

  it('compiles deterministic valid Three.js r188 TSL ES module', () => {
    const irA = makeBaseIr();
    const irB = makeBaseIr();
    irB.hero_character.gnm_expressions = { blink_l: 0, smile: 0.25, brow_up: 0.1 };
    const tslA = compileSceneToTsl(irA);
    const tslB = compileSceneToTsl(irB);
    assert.equal(tslA, tslB);
    assert.equal(computeSnapshotId(irA), computeSnapshotId(irB));
    for (const token of [
      "import * as THREE from 'three/webgpu';",
      "import { uniform, Fn } from 'three/tsl';",
      'export function buildSpaceLighting(scene)',
      'export function buildHeroCharacter(scene)',
      'export function buildWaterCaustics(scene)',
      'export function buildKunVolumeRibbons(scene)',
      'export function createSceneGraph(scene, renderer)',
      'new THREE.MeshSSSNodeMaterial()',
      'material.thicknessColorNode = scatterColor;',
      'material.thicknessScaleNode = subsurfaceScale;',
      'new THREE.VolumeNodeMaterial()',
    ]) {
      assert.ok(tslA.includes(token), `missing expected TSL token: ${token}`);
    }
    assert.doesNotMatch(tslA, /\.scaleNode\b/);
    assert.doesNotMatch(tslA, /\buniform\s*\(\s*(?:float|vec3|color)\s*\(/);
    const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: tslA,
      encoding: 'utf8',
    });
    assert.equal(syntax.status, 0, `generated TSL failed ES module syntax check: ${syntax.stderr}`);
    assert.match(kelvinToHex(2800), /^#[0-9a-f]{6}$/);
    assert.match(kelvinToHex(6500), /^#[0-9a-f]{6}$/);
    assert.match(kelvinToHex(12000), /^#[0-9a-f]{6}$/);
    assert.notEqual(kelvinToHex(2800), kelvinToHex(12000));
  });

  it('executes compiled TSL module at runtime with primitive Three.js args and non-node uniforms', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-rt-'));
    try {
      const webgpuMockPath = path.join(tmp, 'three-webgpu.mock.mjs');
      const tslMockPath = path.join(tmp, 'three-tsl.mock.mjs');
      fs.writeFileSync(webgpuMockPath, `
export const calls = { lights: [], positionSets: [], fogs: [], sssMaterials: 0, volumeMaterials: 0 };
export class Group { constructor() { this.name = ''; this.children = []; } add(o) { this.children.push(o); } }
export class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.__threeType = 'Vector3'; this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { calls.positionSets.push([x, y, z]); this.x = x; this.y = y; this.z = z; return this; }
}
export class Color { constructor(hex) { this.__threeType = 'Color'; this.hex = hex; } }
export class DirectionalLight {
  constructor(color, intensity) {
    calls.lights.push({ color, intensity });
    this.color = color; this.intensity = intensity; this.name = ''; this.position = new Vector3();
  }
}
export class FogExp2 { constructor(color, density) { calls.fogs.push({ color, density }); this.color = color; this.density = density; } }
export class MeshSSSNodeMaterial {
  constructor() {
    calls.sssMaterials++;
    this.colorNode = null;
    this.thicknessNode = null;
    this.thicknessColorNode = null;
    this.thicknessScaleNode = null;
    Object.seal(this);
  }
  get useSSS() { return this.thicknessColorNode !== null; }
}
export class VolumeNodeMaterial { constructor() { calls.volumeMaterials++; } }
`, 'utf8');
      fs.writeFileSync(tslMockPath, `
export const calls = { uniforms: [], floats: [], vec3s: [], colors: [], fns: [] };
const makeNode = (kind, extra = {}) => ({ __tslNode: kind, ...extra, mul(other) { return makeNode('mul', { left: this, right: other }); } });
export const float = (v) => { calls.floats.push(v); return makeNode('float', { raw: v }); };
export const vec3 = (x, y, z) => { calls.vec3s.push([x, y, z]); return makeNode('vec3', { raw: [x, y, z] }); };
export const color = (c) => { calls.colors.push(c); return makeNode('color', { raw: c }); };
export const uniform = (v) => { calls.uniforms.push(v); return { __tslUniform: true, value: v, mul(other) { return makeNode('mul', { left: this, right: other }); } }; };
export const Fn = (fn) => { const w = (...a) => { const res = fn(...a); calls.fns.push(res); return res; }; return w; };
`, 'utf8');

      const loadCompiled = async (ir, tag) => {
        const tsl = compileSceneToTsl(ir);
        assert.ok(tsl.includes("from 'three/webgpu';"));
        assert.ok(tsl.includes("from 'three/tsl';"));
        const rewritten = tsl
          .replace("from 'three/webgpu';", `from ${JSON.stringify(pathToFileURL(webgpuMockPath).href)};`)
          .replace("from 'three/tsl';", `from ${JSON.stringify(pathToFileURL(tslMockPath).href)};`);
        assert.doesNotMatch(rewritten, /from ['"]three\//);
        const outPath = path.join(tmp, `compiled-${tag}.mjs`);
        fs.writeFileSync(outPath, rewritten, 'utf8');
        return import(pathToFileURL(outPath).href);
      };

      const webgpuMock = await import(pathToFileURL(webgpuMockPath).href);
      const tslMock = await import(pathToFileURL(tslMockPath).href);

      // Counterfactual check: our mock flags TSL nodes passed into uniform()
      const badNode = tslMock.float(1.5);
      assert.equal(badNode.__tslNode, 'float');
      assert.equal(tslMock.vec3(1, 2, 3).__tslNode, 'vec3');
      assert.equal(tslMock.color('#ffffff').__tslNode, 'color');
      tslMock.calls.floats.length = 0;
      tslMock.calls.vec3s.length = 0;
      tslMock.calls.colors.length = 0;

      const baseIr = makeBaseIr();
      const mod = await loadCompiled(baseIr, 'base');
      const scene = { children: [], fog: null, add(o) { this.children.push(o); } };
      const renderer = { toneMappingExposure: null };
      const graph = mod.createSceneGraph(scene, renderer);

      // 1. DirectionalLight intensity must be finite JS number
      assert.equal(webgpuMock.calls.lights.length, 2);
      for (let i = 0; i < baseIr.space_lighting.key_lights.length; i++) {
        const expected = baseIr.space_lighting.key_lights[i];
        const actual = webgpuMock.calls.lights[i];
        assert.equal(actual.color, expected.color_hex);
        assert.equal(typeof actual.intensity, 'number');
        assert.ok(Number.isFinite(actual.intensity));
        assert.equal(actual.intensity, expected.intensity);
      }

      // 2. light.position.set(x, y, z) must receive 3 finite JS numbers
      assert.equal(webgpuMock.calls.positionSets.length, 2);
      for (let i = 0; i < baseIr.space_lighting.key_lights.length; i++) {
        const coords = webgpuMock.calls.positionSets[i];
        assert.equal(coords.length, 3);
        for (let c = 0; c < 3; c++) {
          assert.equal(typeof coords[c], 'number');
          assert.ok(Number.isFinite(coords[c]));
          assert.equal(coords[c], baseIr.space_lighting.key_lights[i].position[c]);
        }
      }

      // 3. renderer.toneMappingExposure & scene.fog must receive finite JS numbers
      assert.equal(typeof renderer.toneMappingExposure, 'number');
      assert.ok(Number.isFinite(renderer.toneMappingExposure));
      assert.equal(renderer.toneMappingExposure, baseIr.space_lighting.exposure);
      assert.equal(scene.fog.color, baseIr.space_lighting.fog.color_hex);
      assert.equal(typeof scene.fog.density, 'number');
      assert.equal(scene.fog.density, baseIr.space_lighting.fog.density);

      // 4. Every uniform() call must receive a JS number or host Vector3/Color, never a TSL node
      assert.ok(tslMock.calls.uniforms.length >= 20, `expected >=20 uniform() calls, got ${tslMock.calls.uniforms.length}`);
      assert.equal(tslMock.calls.floats.length, 0);
      assert.equal(tslMock.calls.vec3s.length, 0);
      assert.equal(tslMock.calls.colors.length, 0);
      for (const arg of tslMock.calls.uniforms) {
        assert.equal(arg?.__tslNode, undefined, `TSL node leaked into uniform(): ${JSON.stringify(arg)}`);
        const okNumber = typeof arg === 'number' && Number.isFinite(arg);
        const okVec3 = arg?.__threeType === 'Vector3' && [arg.x, arg.y, arg.z].every((n) => typeof n === 'number' && Number.isFinite(n));
        const okColor = arg?.__threeType === 'Color' && typeof arg.hex === 'string' && /^#[0-9a-f]{6}$/i.test(arg.hex);
        assert.ok(okNumber || okVec3 || okColor, `unexpected uniform() argument: ${JSON.stringify(arg)}`);
      }

      // 5. All 4 block paths: lighting, hero_character (SSS material + gazeTarget + gnmExpressions), water_caustics, kun_volume_ribbons
      assert.equal(scene.children.length, 4);
      assert.equal(graph.spaceLighting.uniforms.exposure.value, baseIr.space_lighting.exposure);
      assert.equal(graph.heroCharacter.uniforms.gazeTarget.value.__threeType, 'Vector3');
      assert.deepEqual([graph.heroCharacter.uniforms.gazeTarget.value.x, graph.heroCharacter.uniforms.gazeTarget.value.y, graph.heroCharacter.uniforms.gazeTarget.value.z], baseIr.hero_character.gaze_target);
      assert.equal(graph.heroCharacter.uniforms.gnmExpressions.smile.value, 0.25);
      assert.equal(graph.heroCharacter.material.colorNode.__tslNode, 'mul');
      assert.equal(graph.heroCharacter.material.thicknessNode.__tslUniform, true);
      assert.equal(graph.heroCharacter.material.thicknessColorNode.__tslUniform, true);
      assert.equal(graph.heroCharacter.material.thicknessScaleNode.__tslUniform, true);
      assert.equal(graph.heroCharacter.material.useSSS, true);
      assert.equal('scaleNode' in graph.heroCharacter.material, false);
      assert.equal(graph.waterCaustics.causticNode().__tslNode, 'mul');
      assert.equal(graph.kunVolumeRibbons.splinePoints.length, baseIr.kun_volume_ribbons.spline_points.length);
      for (const pt of graph.kunVolumeRibbons.splinePoints) {
        assert.equal(pt.__threeType, 'Vector3');
        assert.ok([pt.x, pt.y, pt.z].every((n) => typeof n === 'number' && Number.isFinite(n)));
      }
      assert.equal(graph.kunVolumeRibbons.material.colorNode.__tslNode, 'mul');
      assert.equal(graph.kunVolumeRibbons.material.opacityNode.__tslUniform, true);
      assert.equal(webgpuMock.calls.sssMaterials, 1);
      assert.equal(webgpuMock.calls.volumeMaterials, 1);

      // 6. Optional/disabled edge path (no renderer, empty lights/expressions/splines)
      const minimalIr = makeBaseIr();
      minimalIr.space_lighting.key_lights = [];
      minimalIr.hero_character.gnm_expressions = {};
      minimalIr.water_caustics.enabled = false;
      minimalIr.kun_volume_ribbons.enabled = false;
      minimalIr.kun_volume_ribbons.spline_points = [];
      const minMod = await loadCompiled(minimalIr, 'minimal');
      const minScene = { children: [], fog: null, add(o) { this.children.push(o); } };
      const minGraph = minMod.createSceneGraph(minScene);
      assert.equal(minGraph.spaceLighting.keyLights.length, 0);
      assert.equal(minGraph.waterCaustics.enabled, false);
      assert.equal(minGraph.kunVolumeRibbons.enabled, false);
      assert.equal(minGraph.kunVolumeRibbons.splinePoints.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('be-pr324-p2-2: aligns MeshSSSNodeMaterial bindings with real installed Three.js WebGPU runtime', async () => {
    const THREE = await import('three/webgpu');
    const probe = new THREE.MeshSSSNodeMaterial();
    assert.equal('thicknessColorNode' in probe, true);
    assert.equal('thicknessScaleNode' in probe, true);
    assert.equal('thicknessNode' in probe, true);
    assert.equal('colorNode' in probe, true);
    assert.equal('scaleNode' in probe, false);
    assert.equal(probe.useSSS, false);
    const knownKeys = new Set(Object.keys(probe));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-three-'));
    try {
      const tsl = compileSceneToTsl(makeBaseIr());
      assert.doesNotMatch(tsl, /\.scaleNode\b/);
      const rewritten = tsl
        .replace("from 'three/webgpu';", `from ${JSON.stringify(import.meta.resolve('three/webgpu'))};`)
        .replace("from 'three/tsl';", `from ${JSON.stringify(import.meta.resolve('three/tsl'))};`);
      const outPath = path.join(tmp, 'compiled-real-three.mjs');
      fs.writeFileSync(outPath, rewritten, 'utf8');
      const mod = await import(pathToFileURL(outPath).href);
      const scene = new THREE.Scene();
      const renderer = { toneMappingExposure: null };
      const graph = mod.createSceneGraph(scene, renderer);
      const mat = graph.heroCharacter.material;
      assert.ok(mat instanceof THREE.MeshSSSNodeMaterial);
      assert.equal(mat.useSSS, true);
      assert.equal(mat.thicknessColorNode, graph.heroCharacter.uniforms.scatterColor);
      assert.equal(mat.thicknessScaleNode, graph.heroCharacter.uniforms.subsurfaceScale);
      assert.equal(mat.thicknessNode, graph.heroCharacter.uniforms.thickness);
      assert.equal('scaleNode' in mat, false);
      assert.deepEqual(Object.keys(mat).filter((k) => !knownKeys.has(k)), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces safeUri restrictions in exported JSON Schema consistently with validateSceneIr', () => {
    const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    const matchNode = (value, node, checkFormat) => {
      if (node.$ref) {
        const target = node.$ref.replace(/^#\//, '').split('/').reduce((acc, k) => acc[k], schema);
        if (!matchNode(value, target, checkFormat)) return false;
      }
      if (node.type === 'string' && typeof value !== 'string') return false;
      if (typeof value === 'string') {
        const cpLen = [...value].length;
        if (node.minLength !== undefined && cpLen < node.minLength) return false;
        if (node.maxLength !== undefined && cpLen > node.maxLength) return false;
        if (node.pattern !== undefined && !new RegExp(node.pattern, 'u').test(value)) return false;
        if (checkFormat && node.format === 'uri' && (/\s/.test(value) || !URL.canParse(value))) return false;
      }
      if (node.allOf && !node.allOf.every((s) => matchNode(value, s, checkFormat))) return false;
      if (node.anyOf && !node.anyOf.some((s) => matchNode(value, s, checkFormat))) return false;
      if (node.oneOf && node.oneOf.filter((s) => matchNode(value, s, checkFormat)).length !== 1) return false;
      if (node.not && matchNode(value, node.not, checkFormat)) return false;
      return true;
    };

    const giSchema = schema.properties.space_lighting.properties.gi_lightmap_uri;
    const glbSchema = schema.properties.hero_character.properties.glb_uri;
    const validUris = [
      'assets/lightmaps/hall_gi.exr',
      '/assets/characters/hero.glb',
      './assets/hero.glb',
      'assets/hero..v2.glb',
      'assets/.../hero.glb',
      'https://cdn.example.com/assets/hero.glb',
      'http://localhost:8080/assets/hall_gi.exr',
      'https://example.com/',
      'https://cdn.example.com/v1/hero~1_a-b.glb',
      'http://127.0.0.1:8080/assets/hero.glb',
      'https://example.com:65535/assets/hero.glb',
      'https://example.com:1/a',
      'https://a1.1a.1a2.example.com/assets/hero.glb',
      'https://xn--p1ai/assets/hero.glb',
      'https://1-2-a.example.com/assets/hero.glb',
    ];
    for (const u of validUris) {
      assert.equal(matchNode(u, giSchema, true), true, `schema rejected valid URI: ${u}`);
      assert.equal(matchNode(u, glbSchema, false), true, `schema(no-format) rejected valid URI: ${u}`);
      const ir = makeBaseIr();
      ir.space_lighting.gi_lightmap_uri = u;
      ir.hero_character.glb_uri = u;
      assert.ok(validateSceneIr(ir).tokens <= MAX_IR_TOKENS);
    }

    const invalidUris = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/a.glb',
      '../outside',
      '..',
      'assets/../outside.glb',
      'assets/..',
      '/../secret.glb',
      'https://cdn.example.com/../secret.glb',
      'https://cdn.example.com/assets/..',
      'a\x00b',
      'a\nb',
      'a\rb',
      'a\tb',
      'assets/hero\u2028.glb',
      'assets/a");process.exit(1);//.exr',
      'assets/${globalThis}.glb',
      '',
      'a'.repeat(257),
      '/',
      'assets/',
      'assets//hero.glb',
      'http://',
      'https://example.com',
      'http:///path/a.glb',
      'http://:80/a.glb',
      'http://example.com:/a.glb',
      'http://example.com:123456/a.glb',
      'http://example.com:abc/a.glb',
      // be-pr324-p2-1: 4 edge-case parity drift classes
      'https://example.com/a:123',
      'https://example.com:8080/a:45',
      'https://example.com:80:80/a',
      'https://bad_host.example/a.glb',
      'https://a_b/a.glb',
      'https://a~b.example/a.glb',
      'https://../a.glb',
      'https://a..b/a.glb',
      'https://.example.com/a.glb',
      'https://example.com./a.glb',
      'https://-bad.example/a.glb',
      'https://bad-.example/a.glb',
      'http://example.com:65536/a.glb',
      'http://example.com:99999/a.glb',
      'http://example.com:0/a.glb',
      'http://example.com:080/a.glb',
      'http://999.999.999.999/a.glb',
    ];
    for (const u of invalidUris) {
      const schemaFmt = matchNode(u, giSchema, true);
      const schemaRaw = matchNode(u, glbSchema, false);
      let runtimeOk = true;
      const ir = makeBaseIr();
      ir.hero_character.glb_uri = u;
      try { validateSceneIr(ir); } catch (err) {
        assert.equal(err.name, 'SceneDslError');
        assert.equal(err.code, 'IR_URI');
        runtimeOk = false;
      }
      assert.equal(schemaFmt, false, `schema accepted unsafe URI: ${JSON.stringify(u)}`);
      assert.equal(schemaRaw, false, `schema(no-format) accepted unsafe URI: ${JSON.stringify(u)}`);
      assert.equal(runtimeOk, false, `runtime accepted unsafe URI: ${JSON.stringify(u)}`);
      assert.equal(schemaFmt, runtimeOk);
      assert.equal(schemaRaw, runtimeOk);
    }
    // Structural linear-time & adversarial rejection check on both safeUri patterns (machine-independent; VM-free route enforced by core/kernel/schema.patterns.test.mjs)
    const relPattern = schema.$defs.safeUri.oneOf[0].pattern;
    const httpPattern = schema.$defs.safeUri.oneOf[1].allOf[0].pattern;
    for (const pat of [relPattern, httpPattern]) {
      assert.ok(pat.startsWith('^') && pat.endsWith('$'), `safeUri pattern must be anchored: ${pat}`);
      assert.doesNotMatch(pat, /\(\?[=!<]|\\[1-9]/, `safeUri pattern must stay lookaround/backref-free: ${pat}`);
    }
    const relRe = new RegExp(relPattern, 'u');
    const httpRe = new RegExp(httpPattern, 'u');
    for (const [re, bad] of [
      [relRe, `/${'a/'.repeat(10000)}!`],
      [httpRe, `https://${'a-'.repeat(10000)}!`],
      [httpRe, `https://${'1-'.repeat(10000)}a!`],
      [httpRe, `https://${'255.255.255.'.repeat(5000)}!`],
    ]) {
      assert.equal(re.test(bad), false);
    }
    console.log('# scene_dsl_p2_verified=2');
  });
});

describe('beiming-scene-dsl 10 consecutive edits & atomic rollback', () => {
  it('preserves byte-identical untouched blocks across 10 patches and rolls back cleanly', () => {
    const store = createSceneStore();
    const history = [store.sceneCreate(makeBaseIr())];
    const edits = [
      ['hero_character', [{ op: 'replace', path: '/hero_character/breathing_hz', value: 0.34 }]],
      ['water_caustics', [{ op: 'replace', path: '/water_caustics/caustic_kelvin', value: 7400 }]],
      ['kun_volume_ribbons', [{ op: 'replace', path: '/kun_volume_ribbons/particle_count', value: 32768 }]],
      ['space_lighting', [{ op: 'replace', path: '/space_lighting/key_lights/0/intensity', value: 5.2 }]],
      ['hero_character', [{ op: 'replace', path: '/hero_character/gaze_target', value: [0.4, 1.62, 2.8] }]],
      ['space_lighting', [{ op: 'replace', path: '/space_lighting/fog/density', value: 0.025 }]],
      ['water_caustics', [{ op: 'replace', path: '/water_caustics/wave_speed', value: 1.6 }]],
      ['kun_volume_ribbons', [{ op: 'replace', path: '/kun_volume_ribbons/curl_amp', value: 3.0 }]],
      ['hero_character', [{ op: 'add', path: '/hero_character/gnm_expressions/jaw_open', value: 0.15 }]],
      ['space_lighting', [{ op: 'replace', path: '/space_lighting/exposure', value: 1.35 }]],
    ];
    assert.equal(edits.length, 10);

    for (let i = 0; i < edits.length; i++) {
      const [changedBlock, patch] = edits[i];
      const prev = history[i];
      const next = store.scenePatch(prev.snapshot_id, patch);
      assert.notEqual(next.snapshot_id, prev.snapshot_id);
      assert.equal(next.parent_id, prev.snapshot_id);
      for (const block of IR_BLOCKS) {
        if (block === changedBlock) {
          assert.notEqual(JSON.stringify(next.ir[block]), JSON.stringify(prev.ir[block]));
          assert.notEqual(extractSection(next.tsl, block), extractSection(prev.tsl, block));
        } else {
          assert.equal(JSON.stringify(next.ir[block]), JSON.stringify(prev.ir[block]));
          assert.equal(extractSection(next.tsl, block), extractSection(prev.tsl, block));
        }
      }
      history.push(next);

      if (i === 4) {
        const snap5 = next;
        assert.throws(() => store.scenePatch(snap5.snapshot_id, [
          { op: 'replace', path: '/hero_character/breathing_hz', value: 0.9 },
          { op: 'replace', path: '/water_caustics/caustic_kelvin', value: 500 },
        ]), SceneDslError);
        assert.equal(store.getCurrentSnapshotId(), snap5.snapshot_id);
        const reloaded5 = store.sceneGet(snap5.snapshot_id);
        assert.equal(JSON.stringify(reloaded5.ir), JSON.stringify(snap5.ir));
        assert.equal(reloaded5.tsl, snap5.tsl);
      }
    }

    // Mutating returned IR must never corrupt store snapshots
    const mutated = store.sceneGet(history[3].snapshot_id);
    mutated.ir.space_lighting.exposure = 99;
    assert.equal(store.sceneGet(history[3].snapshot_id).ir.space_lighting.exposure, 1.15);

    const rb3 = store.sceneRollback(history[3].snapshot_id);
    assert.equal(rb3.snapshot_id, history[3].snapshot_id);
    assert.equal(rb3.tsl, history[3].tsl);
    assert.equal(JSON.stringify(rb3.ir), JSON.stringify(history[3].ir));
    assert.equal(store.getCurrentSnapshotId(), history[3].snapshot_id);

    const rb0 = store.sceneRollback(history[0].snapshot_id);
    assert.equal(rb0.snapshot_id, history[0].snapshot_id);
    assert.equal(rb0.tsl, history[0].tsl);
    assert.equal(JSON.stringify(rb0.ir), JSON.stringify(history[0].ir));
    assert.equal(store.listSnapshots().length, 11);
  });

  it('supports default singleton store API and RFC 6902 move/copy/remove/test ops', () => {
    const s0 = sceneCreate(makeBaseIr());
    const s1 = scenePatch(s0.snapshot_id, [
      { op: 'test', path: '/space_lighting/exposure', value: 1.15 },
      { op: 'add', path: '/water_caustics/receive_mask_targets/-', value: 'step_stone' },
      { op: 'copy', path: '/hero_character/gnm_expressions/smile_copy', from: '/hero_character/gnm_expressions/smile' },
      { op: 'move', path: '/water_caustics/receive_mask_targets/0', from: '/water_caustics/receive_mask_targets/2' },
      { op: 'remove', path: '/hero_character/gnm_expressions/blink_l' },
    ]);
    assert.equal(s1.ir.water_caustics.receive_mask_targets[0], 'step_stone');
    assert.equal(s1.ir.hero_character.gnm_expressions.smile_copy, 0.25);
    assert.equal('blink_l' in s1.ir.hero_character.gnm_expressions, false);
    assert.equal(sceneGet(s0.snapshot_id).ir.water_caustics.receive_mask_targets.length, 2);
    assert.equal(sceneRollback(s0.snapshot_id).tsl, s0.tsl);
    assert.throws(() => applyJsonPatch(makeBaseIr(), [
      { op: 'move', path: '/space_lighting/fog/density', from: '/space_lighting/fog' },
    ]), SceneDslError);
  });

  it('R1: handles same-array move (2->0, 0->2, 1->1) and descendant/missing fail-closed', () => {
    const ir = makeBaseIr();
    ir.water_caustics.receive_mask_targets = ['a', 'b', 'c'];
    const back = applyJsonPatch(ir, [{ op: 'move', from: '/water_caustics/receive_mask_targets/2', path: '/water_caustics/receive_mask_targets/0' }]);
    assert.deepEqual(back.water_caustics.receive_mask_targets, ['c', 'a', 'b']);
    const fwd = applyJsonPatch(ir, [{ op: 'move', from: '/water_caustics/receive_mask_targets/0', path: '/water_caustics/receive_mask_targets/2' }]);
    assert.deepEqual(fwd.water_caustics.receive_mask_targets, ['b', 'c', 'a']);
    const same = applyJsonPatch(ir, [{ op: 'move', from: '/water_caustics/receive_mask_targets/1', path: '/water_caustics/receive_mask_targets/1' }]);
    assert.deepEqual(same.water_caustics.receive_mask_targets, ['a', 'b', 'c']);
    const append = applyJsonPatch(ir, [{ op: 'move', from: '/water_caustics/receive_mask_targets/0', path: '/water_caustics/receive_mask_targets/-' }]);
    assert.deepEqual(append.water_caustics.receive_mask_targets, ['b', 'c', 'a']);
    assert.throws(() => applyJsonPatch(ir, [{ op: 'move', from: '/water_caustics/receive_mask_targets/9', path: '/water_caustics/receive_mask_targets/9' }]), { code: 'PATCH_RANGE' });
    assert.throws(() => applyJsonPatch(ir, [{ op: 'move', from: '/space_lighting', path: '/space_lighting/fog' }]), { code: 'PATCH_PATH' });
    assert.throws(() => applyJsonPatch(ir, [{ op: 'move', from: '', path: '/space_lighting' }]), { code: 'PATCH_PATH' });
  });

  it('R1: supports RFC 6901 empty pointer root patch ops and rejects root remove', () => {
    const store = createSceneStore();
    const s0 = store.sceneCreate(makeBaseIr());
    const nextIr = makeBaseIr();
    nextIr.space_lighting.exposure = 2.4;
    const s1 = store.scenePatch(s0.snapshot_id, [
      { op: 'test', path: '', value: makeBaseIr() },
      { op: 'replace', path: '', value: nextIr },
    ]);
    assert.equal(s1.ir.space_lighting.exposure, 2.4);
    assert.equal(s1.parent_id, s0.snapshot_id);
    const addedIr = makeBaseIr();
    addedIr.hero_character.breathing_hz = 0.55;
    const s2 = store.scenePatch(s1.snapshot_id, [{ op: 'add', path: '', value: addedIr }]);
    assert.equal(s2.ir.hero_character.breathing_hz, 0.55);
    assert.throws(() => store.scenePatch(s2.snapshot_id, [{ op: 'test', path: '', value: makeBaseIr() }]), { code: 'PATCH_TEST_FAILED' });
    const badIr = makeBaseIr();
    delete badIr.water_caustics;
    assert.throws(() => store.scenePatch(s2.snapshot_id, [{ op: 'replace', path: '', value: badIr }]), { code: 'IR_MISSING_KEY' });
    assert.equal(store.getCurrentSnapshotId(), s2.snapshot_id);
    assert.throws(() => store.scenePatch(s2.snapshot_id, [{ op: 'remove', path: '' }]), (err) => err.code === 'PATCH_PATH' && /document root/.test(err.message));
    assert.equal(store.getCurrentSnapshotId(), s2.snapshot_id);
  });

  it('R1: restores HEAD/history on reopen, normalizes malformed IR as SNAP_CORRUPT, and preserves A->B->A lineage', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-r1-'));
    try {
      const dir = path.join(tmp, 'store');
      const s1 = createSceneStore({ persistDir: dir });
      const a = s1.sceneCreate(makeBaseIr());
      const b = s1.scenePatch(a.snapshot_id, [{ op: 'replace', path: '/space_lighting/exposure', value: 2.2 }]);
      const reopened = createSceneStore({ persistDir: dir });
      assert.equal(reopened.getCurrentSnapshotId(), b.snapshot_id);
      assert.deepEqual(new Set(reopened.listSnapshots()), new Set([a.snapshot_id, b.snapshot_id]));
      assert.equal(reopened.sceneGet(b.snapshot_id).tsl, b.tsl);
      assert.equal(reopened.sceneRollback(a.snapshot_id).tsl, a.tsl);
      assert.equal(createSceneStore({ persistDir: dir }).getCurrentSnapshotId(), a.snapshot_id);

      // A -> B -> A content-addressed roundtrip keeps parent_id = B in memory and after reopen
      const a2 = reopened.scenePatch(b.snapshot_id, [{ op: 'replace', path: '/space_lighting/exposure', value: 1.15 }]);
      assert.equal(a2.snapshot_id, a.snapshot_id);
      assert.equal(a2.parent_id, b.snapshot_id);
      assert.equal(a2.tsl, a.tsl);
      const reopened2 = createSceneStore({ persistDir: dir });
      assert.equal(reopened2.getCurrentSnapshotId(), a.snapshot_id);
      assert.equal(reopened2.sceneGet(a.snapshot_id).parent_id, b.snapshot_id);
      assert.equal(reopened2.sceneGet(a.snapshot_id).tsl, a.tsl);

      // Same A->B->A check in pure memory store
      const mem = createSceneStore();
      const ma = mem.sceneCreate(makeBaseIr());
      const mb = mem.scenePatch(ma.snapshot_id, [{ op: 'replace', path: '/space_lighting/exposure', value: 2.2 }]);
      const ma2 = mem.scenePatch(mb.snapshot_id, [{ op: 'replace', path: '/space_lighting/exposure', value: 1.15 }]);
      assert.equal(ma2.snapshot_id, ma.snapshot_id);
      assert.equal(ma2.parent_id, mb.snapshot_id);

      // Malformed IR (null / missing block) with valid JSON envelope normalizes to SNAP_CORRUPT
      const badDir = path.join(tmp, 'bad-ir');
      fs.mkdirSync(badDir, { recursive: true });
      const fakeId = `snap_${'a'.repeat(64)}`;
      fs.writeFileSync(path.join(badDir, `${fakeId}.json`), JSON.stringify({ snapshot_id: fakeId, parent_id: null, ir: null }), 'utf8');
      assert.throws(() => createSceneStore({ persistDir: badDir }), { code: 'SNAP_CORRUPT' });
      fs.writeFileSync(path.join(badDir, `${fakeId}.json`), JSON.stringify({ snapshot_id: fakeId, parent_id: null, ir: { space_lighting: {} } }), 'utf8');
      assert.throws(() => createSceneStore({ persistDir: badDir }), (err) => err.code === 'SNAP_CORRUPT' && err.message.includes('IR_MISSING_KEY'));

      // Corrupt or dangling HEAD.json throws SNAP_CORRUPT
      const headBadDir = path.join(tmp, 'bad-head');
      const hs = createSceneStore({ persistDir: headBadDir });
      hs.sceneCreate(makeBaseIr());
      fs.writeFileSync(path.join(headBadDir, 'HEAD.json'), '{broken', 'utf8');
      assert.throws(() => createSceneStore({ persistDir: headBadDir }), { code: 'SNAP_CORRUPT' });
      fs.writeFileSync(path.join(headBadDir, 'HEAD.json'), JSON.stringify({ current: `snap_${'b'.repeat(64)}` }), 'utf8');
      assert.throws(() => createSceneStore({ persistDir: headBadDir }), { code: 'SNAP_CORRUPT' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2: supports Windows-safe atomic overwrite (EPERM/EEXIST) and rolls back on mid-replace failure', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-r2win-'));
    try {
      const target = path.join(tmp, 'HEAD.json');
      fs.writeFileSync(target, '{"v":0}', 'utf8');
      for (const code of ['EPERM', 'EEXIST', 'EACCES']) {
        let first = true;
        const mockFs = {
          writeFileSync: fs.writeFileSync,
          existsSync: fs.existsSync,
          unlinkSync: fs.unlinkSync,
          renameSync(from, to) {
            if (first && to === target && from.endsWith('.tmp')) {
              first = false;
              const err = new Error(`simulated ${code}`);
              err.code = code;
              throw err;
            }
            return fs.renameSync(from, to);
          },
        };
        atomicWriteJson(target, `{"v":"${code}"}`, mockFs);
        assert.equal(fs.readFileSync(target, 'utf8'), `{"v":"${code}"}`);
        assert.deepEqual(fs.readdirSync(tmp), ['HEAD.json']);
      }
      // Mid-replace failure restores original target and cleans up tmp/bak
      let calls = 0;
      const failMidFs = {
        writeFileSync: fs.writeFileSync,
        existsSync: fs.existsSync,
        unlinkSync: fs.unlinkSync,
        renameSync(from, to) {
          calls++;
          if (calls === 1) { const err = new Error('win replace denied'); err.code = 'EPERM'; throw err; }
          if (calls === 3) { const err = new Error('disk full on second rename'); err.code = 'ENOSPC'; throw err; }
          return fs.renameSync(from, to);
        },
      };
      assert.throws(() => atomicWriteJson(target, '{"v":"broken"}', failMidFs), { code: 'STORE_IO' });
      assert.equal(fs.readFileSync(target, 'utf8'), '{"v":"EACCES"}');
      assert.deepEqual(fs.readdirSync(tmp), ['HEAD.json']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2: rejects dangling and self-referential parent_id on startup, allows root dirs, and blocks symlinks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-r2sec-'));
    try {
      const ir = makeBaseIr();
      const id = computeSnapshotId(ir);
      const missingParent = `snap_${'c'.repeat(64)}`;

      // Dangling parent_id
      const danglingDir = path.join(tmp, 'dangling');
      fs.mkdirSync(danglingDir, { recursive: true });
      fs.writeFileSync(path.join(danglingDir, `${id}.json`), JSON.stringify({ snapshot_id: id, parent_id: missingParent, ir }), 'utf8');
      assert.throws(() => createSceneStore({ persistDir: danglingDir }), (e) => e.code === 'SNAP_CORRUPT' && /Dangling parent_id/.test(e.message));

      // Self-referential parent_id
      const selfDir = path.join(tmp, 'self');
      fs.mkdirSync(selfDir, { recursive: true });
      fs.writeFileSync(path.join(selfDir, `${id}.json`), JSON.stringify({ snapshot_id: id, parent_id: id, ir }), 'utf8');
      assert.throws(() => createSceneStore({ persistDir: selfDir }), (e) => e.code === 'SNAP_CORRUPT' && /parent_id/.test(e.message));

      // No-op patch on existing snapshot must not create a self-referential parent
      const noopStore = createSceneStore({ persistDir: path.join(tmp, 'noop') });
      const s0 = noopStore.sceneCreate(ir);
      const s0Again = noopStore.scenePatch(s0.snapshot_id, [{ op: 'test', path: '/space_lighting/exposure', value: 1.15 }]);
      assert.equal(s0Again.snapshot_id, s0.snapshot_id);
      assert.equal(s0Again.parent_id, null);
      assert.equal(createSceneStore({ persistDir: path.join(tmp, 'noop') }).getCurrentSnapshotId(), s0.snapshot_id);

      // Root path containment (POSIX "/" and Windows "C:\\")
      assert.equal(resolveSnapshotPath('/', id, path.posix), `/${id}.json`);
      assert.equal(resolveSnapshotPath('C:\\', id, path.win32), `C:\\${id}.json`);
      assert.throws(() => resolveSnapshotPath('/', '../escape', path.posix), { code: 'SNAP_ID' });

      // Symlink escape guard (snapshot file and HEAD.json)
      const symDir = path.join(tmp, 'sym');
      fs.mkdirSync(symDir, { recursive: true });
      const outside = path.join(tmp, 'outside.json');
      fs.writeFileSync(outside, JSON.stringify({ snapshot_id: id, parent_id: null, ir }), 'utf8');
      fs.symlinkSync(outside, path.join(symDir, `${id}.json`));
      assert.throws(() => createSceneStore({ persistDir: symDir }), { code: 'SNAP_ID' });

      const symHeadDir = path.join(tmp, 'sym-head');
      const shs = createSceneStore({ persistDir: symHeadDir });
      shs.sceneCreate(ir);
      fs.unlinkSync(path.join(symHeadDir, 'HEAD.json'));
      fs.symlinkSync(outside, path.join(symHeadDir, 'HEAD.json'));
      assert.throws(() => createSceneStore({ persistDir: symHeadDir }), { code: 'SNAP_CORRUPT' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('allows disabled kun_volume_ribbons with empty spline_points and rejects enabled < 2', () => {
    const ir = makeBaseIr();
    ir.kun_volume_ribbons.enabled = false;
    ir.kun_volume_ribbons.spline_points = [];
    assert.ok(validateSceneIr(ir).tokens <= MAX_IR_TOKENS);
    ir.kun_volume_ribbons.enabled = true;
    ir.kun_volume_ribbons.spline_points = [[0, 0, 0]];
    assert.throws(() => validateSceneIr(ir), SceneDslError);
  });
});

describe('beiming-scene-dsl 7-class fail-closed negative gates', () => {
  it('class 1: rejects missing required blocks and unknown fields', () => {
    const missing = makeBaseIr();
    delete missing.water_caustics;
    assert.throws(() => validateSceneIr(missing), { name: 'SceneDslError', code: 'IR_MISSING_KEY' });

    const extra = makeBaseIr();
    extra.unknown_block = {};
    assert.throws(() => validateSceneIr(extra), { name: 'SceneDslError', code: 'IR_UNKNOWN_KEY' });

    const extraNested = makeBaseIr();
    extraNested.space_lighting.fog.secret = 1;
    assert.throws(() => validateSceneIr(extraNested), { name: 'SceneDslError', code: 'IR_UNKNOWN_KEY' });

    const store = createSceneStore();
    const s0 = store.sceneCreate(makeBaseIr());
    assert.throws(() => store.scenePatch(s0.snapshot_id, [
      { op: 'add', path: '/space_lighting/unexpected', value: true },
    ]), { code: 'IR_UNKNOWN_KEY' });
  });

  it('class 2: rejects out-of-range, fractional-int, NaN, and Infinity numbers', () => {
    const cases = [
      (ir) => { ir.kun_volume_ribbons.particle_count = -1; },
      (ir) => { ir.kun_volume_ribbons.particle_count = 10.5; },
      (ir) => { ir.space_lighting.exposure = Number.NaN; },
      (ir) => { ir.space_lighting.exposure = Number.POSITIVE_INFINITY; },
      (ir) => { ir.hero_character.breathing_hz = Number.NEGATIVE_INFINITY; },
      (ir) => { ir.space_lighting.ambient_kelvin = 500; },
      (ir) => { ir.water_caustics.caustic_kelvin = 30000; },
      (ir) => { ir.water_caustics.damping = 1.2; },
      (ir) => { ir.hero_character.gaze_target = [0, 1]; },
    ];
    for (const mutate of cases) {
      const ir = makeBaseIr();
      mutate(ir);
      assert.throws(() => validateSceneIr(ir), SceneDslError);
    }
    assert.throws(() => kelvinToHex(Number.NaN), SceneDslError);
  });

  it('class 3: blocks RFC 6902 prototype pollution paths and payload keys', () => {
    const store = createSceneStore();
    const s0 = store.sceneCreate(makeBaseIr());
    for (const p of ['/__proto__/polluted', '/constructor/prototype', '/space_lighting/__proto__/x', '/hero_character/gnm_expressions/constructor']) {
      assert.throws(() => store.scenePatch(s0.snapshot_id, [
        { op: 'add', path: p, value: true },
      ]), { name: 'SceneDslError', code: 'PROTO_POLLUTION' });
    }
    assert.throws(() => store.scenePatch(s0.snapshot_id, [
      { op: 'add', path: '/space_lighting/~2bad', value: true },
    ]), { name: 'SceneDslError', code: 'PATCH_PATH' });
    const payload = JSON.parse('{"__proto__":{"polluted":true}}');
    assert.throws(() => store.scenePatch(s0.snapshot_id, [
      { op: 'replace', path: '/hero_character/gnm_expressions', value: payload },
    ]), { code: 'PROTO_POLLUTION' });
    assert.equal(({}).polluted, undefined);
  });

  it('class 4: blocks JS code injection and path traversal in strings', () => {
    const injections = [
      (ir) => { ir.space_lighting.gi_lightmap_uri = 'assets/a");process.exit(1);//.exr'; },
      (ir) => { ir.hero_character.glb_uri = 'assets/${globalThis}.glb'; },
      (ir) => { ir.hero_character.glb_uri = 'javascript:alert(1)'; },
      (ir) => { ir.hero_character.glb_uri = '../secrets/hero.glb'; },
      (ir) => { ir.hero_character.glb_uri = 'assets/hero\u2028.glb'; },
      (ir) => { ir.space_lighting.key_lights[0].id = 'k`;evil()'; },
      (ir) => { ir.space_lighting.fog.color_hex = '#000000;alert(1)'; },
      (ir) => { ir.water_caustics.receive_mask_targets = ['ok', 'bad</script>']; },
      (ir) => { ir.hero_character.gnm_expressions = { 'bad"key': 0.5 }; },
    ];
    for (const mutate of injections) {
      const ir = makeBaseIr();
      mutate(ir);
      assert.throws(() => compileSceneToTsl(ir), SceneDslError);
    }
  });

  it('class 5: rejects unknown, malformed, and path-escaping snapshot_id', () => {
    const store = createSceneStore();
    store.sceneCreate(makeBaseIr());
    const badIds = [
      '',
      'snap_missing',
      '../../etc/passwd',
      `snap_${'0'.repeat(64)}`,
      null,
    ];
    for (const id of badIds) {
      assert.throws(() => store.sceneRollback(id), SceneDslError);
      assert.throws(() => store.scenePatch(id, [{ op: 'replace', path: '/space_lighting/exposure', value: 2 }]), SceneDslError);
      assert.throws(() => store.sceneGet(id), SceneDslError);
    }
  });

  it('class 6: rolls back compound patch atomically when a later op fails', () => {
    const store = createSceneStore();
    const s0 = store.sceneCreate(makeBaseIr());
    const before = store.sceneGet(s0.snapshot_id);
    assert.throws(() => store.scenePatch(s0.snapshot_id, [
      { op: 'replace', path: '/space_lighting/exposure', value: 2.5 },
      { op: 'replace', path: '/hero_character/breathing_hz', value: 0.7 },
      { op: 'test', path: '/water_caustics/grid_size', value: 999 },
    ]), { code: 'PATCH_TEST_FAILED' });
    assert.throws(() => store.scenePatch(s0.snapshot_id, [
      { op: 'replace', path: '/space_lighting/exposure', value: 2.5 },
      { op: 'remove', path: '/space_lighting/does_not_exist' },
    ]), { code: 'PATCH_PATH' });
    assert.equal(store.getCurrentSnapshotId(), s0.snapshot_id);
    assert.equal(JSON.stringify(store.sceneGet(s0.snapshot_id).ir), JSON.stringify(before.ir));
    assert.equal(store.listSnapshots().length, 1);
  });

  it('class 7: rejects empty/non-array patches and invalid/corrupt persistent stores', () => {
    const store = createSceneStore();
    const s0 = store.sceneCreate(makeBaseIr());
    for (const badPatch of [[], null, {}, 'replace', 42, [{ op: 'bogus', path: '/space_lighting/exposure', value: 1 }]]) {
      assert.throws(() => store.scenePatch(s0.snapshot_id, badPatch), SceneDslError);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-neg-'));
    try {
      const blockingFile = path.join(tmp, 'not-a-dir');
      fs.writeFileSync(blockingFile, 'x', 'utf8');
      assert.throws(() => createSceneStore({ persistDir: blockingFile }), { code: 'STORE_IO' });
      assert.throws(() => createSceneStore({ persistDir: '' }), { code: 'STORE_CONFIG' });

      const dir = path.join(tmp, 'store');
      const pstore = createSceneStore({ persistDir: dir });
      const ps0 = pstore.sceneCreate(makeBaseIr());
      const snapFile = path.join(dir, `${ps0.snapshot_id}.json`);
      const original = JSON.parse(fs.readFileSync(snapFile, 'utf8'));

      // Tamper checksum
      original.ir.space_lighting.exposure = 9.9;
      fs.writeFileSync(snapFile, JSON.stringify(original), 'utf8');
      assert.throws(() => createSceneStore({ persistDir: dir }).sceneGet(ps0.snapshot_id), { code: 'SNAP_CORRUPT' });

      // Corrupt JSON syntax
      fs.writeFileSync(snapFile, '{broken', 'utf8');
      assert.throws(() => createSceneStore({ persistDir: dir }).sceneRollback(ps0.snapshot_id), { code: 'SNAP_CORRUPT' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('beiming-scene-dsl concurrent persistence stability', () => {
  it('survives 5-round concurrent patch/read/rollback with zero corruption', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-scene-dsl-stress-'));
    try {
      const dir = path.join(tmp, 'snapshots');
      const writer = createSceneStore({ persistDir: dir });
      const base = writer.sceneCreate(makeBaseIr());
      for (let round = 0; round < 5; round++) {
        const results = await Promise.all(Array.from({ length: 8 }, async (_, idx) => {
          const s = createSceneStore({ persistDir: dir });
          const next = s.scenePatch(base.snapshot_id, [
            { op: 'replace', path: '/space_lighting/exposure', value: Number((1 + round * 0.2 + idx * 0.01).toFixed(4)) },
          ]);
          const fetched = createSceneStore({ persistDir: dir }).sceneGet(next.snapshot_id);
          assert.equal(fetched.tsl, next.tsl);
          return next.snapshot_id;
        }));
        assert.equal(new Set(results).size, 8);
        assert.equal(writer.sceneRollback(base.snapshot_id).tsl, base.tsl);
      }
      const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.bak'));
      assert.deepEqual(leftovers, []);
      console.log('# stress_rounds=5/5 concurrent_ops=40 temp_leftovers=0');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
