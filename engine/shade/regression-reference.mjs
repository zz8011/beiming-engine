// 北冥引擎 · Three.js r170 冻结回归参照加载与核验（engine/shade 与 engine/look 回归对拍共用，零外部依赖）。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_MANIFEST = path.join(ROOT, 'docs/quality/three-regression-reference.json');
const COMMIT = 'cc76011f320fdb080fe1f65fe38f9c175eca38b3';
const SCHEMA = 'beiming.three-regression-reference/1';
const STORE = 'tests/golden/three-r170-reference';
const LIMIT = 4_000_000;
const FROZEN_CAPTURE_SHA256 = '03f4840cbe7954a826ed99c8bac5721b9c1ce2240b1da3f8a8a1fb41422c5af1';
const REGIONS = ['bands-rim-fill-sky', 'shadow-deform', 'surface-layers', 'instanced-tints'];
const STAGES = ['view-id', 'view-depth', 'view-edge', 'view-line', 'view-bloom', 'view-paper', 'view-kuwahara',
  'solo-output', 'solo-outline', 'solo-fog', 'solo-bloom', 'solo-grade', 'solo-kuwahara', 'solo-paper', 'solo-vignette', 'solo-grain', 'final'];
const FAMILIES = ['plain', 'layers', 'tint-rim-sky', 'custom'];
const PARAMETERS = ['default', 'rest', 'noid-translucent', 'hooks'];
const pixel = (width, height, channels = 4, dtype = 'uint8') => ({ width, height, channels, dtype, endianness: dtype === 'float16' ? 'LE' : 'none' });
const inventory = new Map([
  ['toon.base.color', pixel(640, 480)], ['toon.base.id', pixel(640, 480)],
  ...REGIONS.map(region => [`toon.idref.${region}`, pixel(320, 240)]),
  ...REGIONS.map(region => [`toon.thumb.${region}`, pixel(16, 12, 3)]),
  ...STAGES.map(stage => [`look.base.${stage}`, pixel(640, 480)]),
  ['look.base.id', pixel(640, 480, 4, 'float16')],
  ...['toon.programs', 'look.programs', 'toon.materials'].map(id => [id, { dtype: 'json-utf8' }]),
]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => sha(JSON.stringify(value));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// 离线参照的 manifest 是冻结 JSON（实测 ~11 KB），给 1 MB 上限：在 readFileSync 之前按 st.size 拦下超大/损坏文件，避免先整块读进内存。
const MANIFEST_MAX_BYTES = 1_000_000;
// 单 fd + O_NOFOLLOW 读普通文件：先拒符号链接、再核类型、在 readFileSync 之前用 st.size 校验预期/上限字节，最后从 fd 读，
// 消除 lstat→readFile 之间被换成链接的 TOCTOU，也避免超大或损坏的 blob 先被整块读进内存再判大小。
// Windows 没有 O_NOFOLLOW（?? 0），打开前先 lstatSync 拒最后一级符号链接；打开后 fstatSync 仍再核一次类型。
function openRegularFile(file, { encoding, expectedSize, maxBytes, label } = {}) {
  const nofollow = fs.constants.O_NOFOLLOW ?? 0;
  // O_NONBLOCK：POSIX 下 FIFO 无写端时 open(O_RDONLY) 会一直阻塞，加非阻塞后立即返回，由下面的 fstatSync().isFile() 拒掉，避免挂死。
  const flags = fs.constants.O_RDONLY | nofollow | (fs.constants.O_NONBLOCK ?? 0);
  if (!nofollow) {
    const pre = fs.lstatSync(file);
    if (!pre.isFile()) throw new Error(`拒绝符号链接或非普通文件：${file}`);
  }
  let fd;
  try {
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`拒绝符号链接或非普通文件：${file}`);
    if (expectedSize !== undefined) assert.equal(stat.size, expectedSize, `${label} blob type or size`);
    if (maxBytes !== undefined) assert(stat.size <= maxBytes, `${label} size budget`);
    return fs.readFileSync(fd, encoding);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, expected, label) => {
  assert(record(value), label);
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), label);
};
const storeFor = manifestPath => path.resolve(path.dirname(manifestPath), '../..', STORE);
function checkFrozenIdentity({ platform, entries }) {
  const provenance = Object.keys(platform).sort().map(key => [key, platform[key]]);
  const content = entries.map(entry => [entry.id, entry.rawSha256]).sort();
  assert.equal(digest([provenance, content]), FROZEN_CAPTURE_SHA256, 'frozen r170 capture identity');
}

function validateManifest(manifest) {
  keys(manifest, ['schema', 'sourceCommit', 'threeVersion', 'revision', 'platform', 'codec', 'store', 'entries'], 'manifest schema');
  assert.equal(manifest.schema, SCHEMA, 'schema');
  assert.equal(manifest.sourceCommit, COMMIT, 'sourceCommit');
  assert.equal(manifest.threeVersion, '0.170.0', 'threeVersion');
  assert.equal(manifest.revision, '170', 'revision');
  assert.equal(manifest.codec, 'brotli', 'codec');
  assert.equal(manifest.store, STORE, 'store path');
  const platform = manifest.platform;
  keys(platform, ['os', 'arch', 'node', 'chrome', 'angle', 'webglRenderer'], 'platform');
  assert(Object.values(platform).every(value => typeof value === 'string' && value.length > 0), 'platform metadata');
  assert.match(platform.chrome, /^\d+\.\d+\.\d+\.\d+$/, 'chrome');
  assert.equal(platform.angle, 'swiftshader', 'angle');
  assert.match(platform.webglRenderer, /SwiftShader/, 'renderer');
  assert(Array.isArray(manifest.entries), 'entries');
  assert.deepEqual(manifest.entries.map(entry => entry.id).sort(), [...inventory.keys()].sort(), 'complete inventory');
  let compressedBytes = 0;
  for (const entry of manifest.entries) {
    const spec = inventory.get(entry.id);
    keys(entry, ['id', 'file', 'byteLength', 'compressedByteLength', 'rawSha256', 'compressedSha256', ...Object.keys(spec)], entry.id);
    assert.equal(entry.file, `${entry.id}.br.bin`, 'blob path');
    for (const [field, value] of Object.entries(spec)) assert.equal(entry[field], value, `${entry.id} ${field}`);
    if (spec.dtype === 'float16') assert.equal(os.endianness(), spec.endianness, 'host endianness');
    if (spec.width) assert.equal(entry.byteLength, spec.width * spec.height * spec.channels * (spec.dtype === 'float16' ? 2 : 1), 'pixel byteLength');
    assert(Number.isSafeInteger(entry.byteLength) && entry.byteLength > 0 && entry.byteLength <= 8_000_000, 'byteLength');
    assert(Number.isSafeInteger(entry.compressedByteLength) && entry.compressedByteLength > 0, 'compressedByteLength');
    assert(hex(entry.rawSha256) && hex(entry.compressedSha256), 'SHA-256 syntax');
    compressedBytes += entry.compressedByteLength;
  }
  assert(compressedBytes <= LIMIT, 'compressed size budget');
  return { items: inventory.size, compressedBytes, rawBytes: manifest.entries.reduce((sum, entry) => sum + entry.byteLength, 0) };
}

function decodeEvidence(id, raw) {
  const evidence = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  const materials = id === 'toon.materials';
  keys(evidence, ['sources', materials ? 'cases' : 'programs'], id);
  assert(record(evidence.sources) && Object.keys(evidence.sources).length > 0, 'shader sources');
  for (const [hash, source] of Object.entries(evidence.sources)) {
    assert(typeof source === 'string' && source.length > 0 && sha(source) === hash, 'shader source SHA-256');
  }
  const sourceOf = hash => {
    assert(hex(hash) && Object.hasOwn(evidence.sources, hash), 'shader source reference');
    return evidence.sources[hash];
  };
  if (materials) {
    keys(evidence.cases, FAMILIES.flatMap(family => PARAMETERS.map(parameter => `${family}/${parameter}`)), 'material anchor inventory');
    for (const sample of Object.values(evidence.cases)) {
      keys(sample, ['stages', 'defines', 'initial', 'shadersSha256', 'uniformsSha256'], 'material anchor');
      assert.equal(sample.stages.length, 4, 'material stages');
      assert.equal(sample.defines.length, 2, 'material defines');
      const [vertex, fragment, depthVertex, depthFragment] = sample.stages.map(sourceOf);
      assert.equal(sample.shadersSha256, digest([vertex, fragment, sample.defines[0], depthVertex, depthFragment, sample.defines[1]]), 'material shaders SHA-256');
      assert.equal(sample.uniformsSha256, digest(sample.initial), 'material uniforms SHA-256');
    }
  } else {
    assert(Array.isArray(evidence.programs) && evidence.programs.length > 0, 'shader programs');
    for (const program of evidence.programs) {
      keys(program, ['vertex', 'fragment', 'uniforms', 'uniformsSha256'], 'linked program');
      sourceOf(program.vertex);
      sourceOf(program.fragment);
      assert(Array.isArray(program.uniforms) && program.uniforms.length > 0, 'first-draw uniforms');
      assert.equal(program.uniformsSha256, digest(program.uniforms), 'program uniforms SHA-256');
    }
  }
  return evidence;
}

function unpack(entry, compressed) {
  assert.equal(compressed.length, entry.compressedByteLength, `${entry.id} compressedByteLength`);
  assert.equal(sha(compressed), entry.compressedSha256, `${entry.id} compressedSha256`);
  const { buffer, engine } = brotliDecompressSync(compressed, { info: true, maxOutputLength: entry.byteLength });
  assert.equal(engine.bytesWritten, compressed.length, `${entry.id} trailing Brotli bytes`);
  assert.equal(buffer.length, entry.byteLength, `${entry.id} byteLength`);
  assert.equal(sha(buffer), entry.rawSha256, `${entry.id} rawSha256`);
  return buffer;
}

/**
 * Offline API. toon.frames and look.frames match the old runners' frames.golden, with RGBA byte buffers
 * and Uint16Array half-float ID bit patterns in WebGL readback order. Each scene also has shaders
 * (compiled source strings) and programs (linked stages and first-draw uniforms). toon.materials
 * preserves the 16 post-onBeforeCompile anchor cases. Every call returns independent buffers.
 */
export function loadReference(manifestPath = DEFAULT_MANIFEST) {
  const manifest = JSON.parse(openRegularFile(manifestPath, { encoding: 'utf8', maxBytes: MANIFEST_MAX_BYTES, label: 'manifest' }));
  const totals = validateManifest(manifest);
  const root = fs.realpathSync(path.resolve(path.dirname(manifestPath), '../..'));
  const store = path.resolve(root, STORE);
  assert.equal(fs.realpathSync(store), store, 'symlinked blob directory');
  const result = { manifest, ...totals, toon: { frames: { base: {}, idref: {} }, thumb: {} }, look: { frames: { base: {} } } };
  for (const entry of manifest.entries) {
    const file = path.join(store, entry.file);
    const raw = unpack(entry, openRegularFile(file, { expectedSize: entry.compressedByteLength, label: entry.id }));
    const [scene, group, name] = entry.id.split('.');
    if (entry.dtype === 'json-utf8') {
      result[scene][group] = decodeEvidence(entry.id, raw);
    } else if (group === 'thumb') {
      result.toon.thumb[name] = raw;
    } else {
      result[scene].frames[group][name] = entry.dtype === 'float16'
        ? new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)) : raw;
    }
  }
  for (const scene of [result.toon, result.look]) scene.shaders = Object.values(scene.programs.sources);
  checkFrozenIdentity(manifest);
  return result;
}

export function frozenShadowChunk() {
  const { materials } = loadReference().toon;
  const fragment = materials.sources[materials.cases['plain/default'].stages[1]];
  const frozen = fragment.split('#include <lights_toon_pars_fragment>\n')[1].split('\n#include <bumpmap_pars_fragment>')[0];
  return frozen.replaceAll('smoothstep( uShadowLo, uShadowHi, shadow )', 'shadow');
}

export function verify(manifestPath = DEFAULT_MANIFEST) {
  const { items, compressedBytes, rawBytes } = loadReference(manifestPath);
  return { items, compressedBytes, rawBytes };
}

function registerSource(sources, source) {
  const hash = sha(source);
  sources[hash] = source;
  return hash;
}

// Runs in a fresh r170 WebGL page. Read the values Three actually uploaded before each program's first draw.
function observePrograms() {
  const glMethods = globalThis.WebGL2RenderingContext.prototype;
  const seen = new WeakSet(), programs = [], sources = new Set();
  const shaderSource = glMethods.shaderSource;
  glMethods.shaderSource = function(shader, source) {
    sources.add(source);
    return shaderSource.call(this, shader, source);
  };
  for (const method of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
    const draw = glMethods[method];
    glMethods[method] = function(...args) {
      const program = this.getParameter(this.CURRENT_PROGRAM);
      if (!seen.has(program)) {
        seen.add(program);
        const entry = { uniforms: [] };
        for (const shader of this.getAttachedShaders(program)) {
          const stage = this.getShaderParameter(shader, this.SHADER_TYPE) === this.VERTEX_SHADER ? 'vertex' : 'fragment';
          entry[stage] = this.getShaderSource(shader);
        }
        const count = this.getProgramParameter(program, this.ACTIVE_UNIFORMS);
        for (let index = 0; index < count; index++) {
          const uniform = this.getActiveUniform(program, index);
          const values = [];
          for (let element = 0; element < uniform.size; element++) {
            const name = uniform.name.replace('[0]', `[${element}]`);
            const value = this.getUniform(program, this.getUniformLocation(program, name));
            values.push(ArrayBuffer.isView(value) ? Array.from(value) : value);
          }
          entry.uniforms.push([uniform.name, uniform.type, values]);
        }
        programs.push(entry);
      }
      return draw.apply(this, args);
    };
  }
  globalThis.programEvidence = () => ({ sources: [...sources], programs });
}

async function capturePrograms(sourceModule, sourceRoot, scene) {
  const { createServer } = await sourceModule('engine/render/lib/server.mjs');
  const { launchBrowser } = await sourceModule('engine/render/lib/gpu.mjs');
  const html = '<script type="importmap">{"imports":{"three":"/node_modules/three/build/three.module.js","three/addons/":"/node_modules/three/examples/jsm/"}}</script>';
  const server = createServer({ root: sourceRoot, middleware(req, res, { done }) {
    if (req.url !== '/') return false;
    done(200, { 'Content-Type': 'text/html' }, html);
    return true;
  } });
  const browser = await launchBrowser();
  try {
    const { url } = await server.listen(0);
    const page = await browser.newPage();
    const loads = new Set();
    server.onRequest(({ url: resource }) => loads.add(resource));
    await page.addInitScript(observePrograms);
    await page.goto(url);
    const modulePath = scene === 'toon' ? '/engine/shade/r187-toon-regression.scene.mjs' : '/engine/look/r187-look-regression.scene.mjs';
    const data = await page.evaluate(async modulePath => {
      const { renderSuite } = await import(modulePath);
      const { revision, gpu } = renderSuite(['base']);
      return { ...globalThis.programEvidence(), revision, gpu };
    }, modulePath);
    assert.equal(data.revision, '170');
    assert.match(data.gpu, /SwiftShader/);
    assert(loads.has('/node_modules/three/build/three.module.js') && ![...loads].some(url => url.startsWith('/node_modules/three-webgpu/')), 'r170 module provenance');
    const sources = Object.fromEntries(data.sources.map(source => [sha(source), source]));
    const programs = data.programs.map(({ vertex, fragment, uniforms }) => ({ vertex: sha(vertex), fragment: sha(fragment), uniforms, uniformsSha256: digest(uniforms) }));
    return { sources, programs };
  } finally {
    await browser.close();
    await server.close();
  }
}

// The legacy fixture exports only grouped digests. Rebuild its 4 × 4 samples and require every digest to agree.
async function captureMaterials(sourceModule, legacy) {
  const three = await sourceModule('node_modules/three/build/three.module.js');
  const { toonKind } = await sourceModule('engine/shade/toon.js');
  const { patchLayer, muralLayer, paintLayer } = await sourceModule('engine/shade/surface.js');
  const families = {
    plain: { name: 'g-plain' }, layers: { name: 'g-layers', layers: [patchLayer(), muralLayer] },
    'tint-rim-sky': { name: 'g-tint', rimCore: true, skyStepUniform: true, layers: [patchLayer({ rust: 'tint', core: false, algaeK: 0.6 })] },
    custom: { name: 'g-custom', featherMin: 0.03, bandAA: 2, layers: [paintLayer],
      pars: 'uniform float uG;\n', glsl: 'float gF( float x ) { return x * uG; }\n', uniforms: opts => ({ uG: { value: opts.g ?? 0.5 } }), vars: 'float gV = 0.0;\n',
      shade: { rimNormal: 'normalize( N + vec3( 0.0, 0.1, 0.0 ) )', bands: 'm1 = gF( m1 );', skyMask: ' * 0.9', afterSky: 'col *= 1.0;', flatMask: ' * 0.8',
        afterFill: 'col += 0.0;', rimScale: ' * 0.7', rimLitColor: 'uRimColor', afterRim: 'col = col.rgb;', final: 'col = clamp( col, 0.0, 1.0 );',
        passPre: 'toonId = fract( toonId + gV );', passNormal: 'normalize( normal )' } },
  };
  const parameters = {
    default: {},
    rest: { rest: true, color: '#c8553d', shade1: '#7a2f45', shade2: '#3a1d40', rimColor2: '#ffffff', rimLitColor2: '#fff2c0', rimLitAmt: 0.9, fillAmt: 0.8, skyAmt: 0.7, side: three.DoubleSide },
    'noid-translucent': { noId: true, translucent: true, instanceId: false, outlineW: 0.5 },
    hooks: { vertexPars: 'uniform float uBend;\n', vertexMainStart: 'float gT = 0.0;\n', vertexBegin: 'transformed.x += uBend * position.y;\n', vertexNormal: 'objectNormal = normalize( objectNormal );\n',
      fragmentPars: 'uniform float uTone;\n', fragmentBase: 'diffuseColor.rgb *= uTone;\n', fragmentAlbedo: 'toonInk = 0.1;\n', fragmentNormal: 'normal = normalize( normal );\n',
      uniforms: { uBend: { value: 1.3 }, uTone: { value: 0.9 } }, defines: { G_HOOK: 1 } },
  };
  const compile = (mat, lib) => {
    const shader = { uniforms: {}, defines: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
    mat.onBeforeCompile(shader);
    return shader;
  };
  const sources = {}, cases = {};
  const f32 = value => Array.isArray(value) ? value.map(f32) : Number.isFinite(value) ? Math.fround(value) : value;
  for (const [family, spec] of Object.entries(families)) for (const [parameter, opts] of Object.entries(parameters)) {
    const kind = toonKind(spec), mat = kind.make(opts), depth = kind.depth(mat);
    const toon = compile(mat, three.ShaderLib.toon), dep = compile(depth, three.ShaderLib.depth);
    const values = Object.keys(toon.uniforms).sort().map(name => {
      const { value } = toon.uniforms[name];
      return [name, f32(value?.toArray ? value.toArray() : value)];
    });
    const initial = [values, mat.side, mat.transparent, mat.depthWrite, depth.side];
    const stages = [toon.vertexShader, toon.fragmentShader, dep.vertexShader, dep.fragmentShader].map(source => registerSource(sources, source));
    const shadersSha256 = digest([toon.vertexShader, toon.fragmentShader, toon.defines, dep.vertexShader, dep.fragmentShader, dep.defines]);
    const uniformsSha256 = digest(initial), key = `${family}/${parameter}`;
    assert.deepEqual({ shaders: shadersSha256, uniforms: uniformsSha256 }, legacy[key], key);
    cases[key] = { stages, defines: [toon.defines, dep.defines], initial, shadersSha256, uniformsSha256 };
  }
  return { sources, cases };
}

function publish(manifestPath, manifest, blobs) {
  const store = storeFor(manifestPath);
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.mkdirSync(store);
  try {
    for (const [file, data] of blobs) fs.writeFileSync(path.join(store, file), data, { flag: 'wx' });
    const { entries, ...metadata } = manifest;
    const text = JSON.stringify(metadata, null, 2).slice(0, -2) + ',\n  "entries": [\n    '
      + entries.map(entry => JSON.stringify(entry)).join(',\n    ') + '\n  ]\n}\n';
    const pending = path.join(store, 'manifest.pending');
    fs.writeFileSync(pending, text, { flag: 'wx' });
    fs.linkSync(pending, manifestPath);
  } catch (error) {
    fs.rmSync(store, { recursive: true, force: true });
    throw error;
  }
  fs.unlinkSync(path.join(store, 'manifest.pending'));
}

/** Capture from a clean dual-install checkout at COMMIT. --manifest can point into a fresh output tree. */
export async function capture(manifestPath = DEFAULT_MANIFEST, sourceRoot = ROOT) {
  assert.equal(process.env.BEIMING_GPU, 'software-ok', 'BEIMING_GPU');
  assert.equal(process.env.BEIMING_ANGLE, 'swiftshader', 'BEIMING_ANGLE');
  assert.equal(os.endianness(), 'LE', 'capture endianness');
  const git = (...args) => execFileSync('git', args, { cwd: sourceRoot, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), COMMIT, 'capture sourceCommit');
  assert.equal(git('status', '--porcelain', '--untracked-files=all', '--', 'engine', 'package.json', 'package-lock.json'), '', 'modified capture inputs');
  for (const [pkg, version] of [['three', '0.170.0'], ['three-webgpu', '0.187.0']]) {
    assert.equal(readJson(path.join(sourceRoot, 'node_modules', pkg, 'package.json')).version, version, pkg);
  }
  const sourceModule = relative => import(pathToFileURL(path.resolve(sourceRoot, relative)).href);
  const { runR187ToonRegression } = await sourceModule('engine/shade/r187-toon-regression.mjs');
  const { runR187LookRegression } = await sourceModule('engine/look/r187-look-regression.mjs');
  const { thumb, shaderDigests } = await sourceModule('engine/shade/r187-toon-regression.golden.mjs');
  const { REGIONS: regions } = await sourceModule('engine/shade/r187-toon-regression.scene.mjs');
  const entries = [], blobs = new Map();
  const add = (id, bytes) => {
    const spec = inventory.get(id);
    assert(spec, `unexpected capture ${id}`);
    const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const compressed = brotliCompressSync(raw);
    const entry = { id, file: `${id}.br.bin`, ...spec, byteLength: raw.length, compressedByteLength: compressed.length, rawSha256: sha(raw), compressedSha256: sha(compressed) };
    assert(raw.equals(unpack(entry, compressed)), `${id} original readback bytes`);
    if (spec.dtype === 'json-utf8') decodeEvidence(id, raw);
    blobs.set(entry.file, compressed);
    entries.push(entry);
  };
  let platform;
  for (const [scene, run] of [['toon', runR187ToonRegression], ['look', runR187LookRegression]]) {
    const result = await run();
    assert(result.overallPass, result.error || result.skipped || `${scene} dual-version gates failed`);
    assert.equal(result.revisions.golden, '170');
    assert.equal(result.revisions.candidate, '187');
    const { os, arch, node, chrome, angle, webglRendererGolden: webglRenderer } = result.platform;
    const observed = { os, arch, node, chrome, angle, webglRenderer };
    if (platform) assert.deepEqual(observed, platform);
    platform = observed;
    for (const [group, images] of Object.entries(result.frames.golden)) {
      for (const [name, image] of Object.entries(images)) add(`${scene}.${group}.${name}`, image);
    }
    const programs = await capturePrograms(sourceModule, sourceRoot, scene);
    if (scene === 'look') assert.deepEqual(Object.keys(programs.sources).sort(), result.shaders.map(source => sha(source)).sort(), 'Look compiled sources');
    add(`${scene}.programs`, Buffer.from(JSON.stringify(programs)));
    if (scene === 'toon') {
      for (const region of regions) add(`toon.thumb.${region.id}`, thumb(result.frames.golden.base.color, 640, region));
      const materials = await captureMaterials(sourceModule, shaderDigests());
      add('toon.materials', Buffer.from(JSON.stringify(materials)));
    }
  }
  const manifest = { schema: SCHEMA, sourceCommit: COMMIT, threeVersion: '0.170.0', revision: '170', platform, codec: 'brotli', store: STORE, entries };
  const total = entries.reduce((sum, entry) => sum + entry.compressedByteLength, 0);
  assert(total <= LIMIT, `compressed ${total} bytes: ${JSON.stringify(Object.fromEntries(entries.map(entry => [entry.id, entry.compressedByteLength])))}`);
  validateManifest(manifest);
  checkFrozenIdentity(manifest);
  publish(manifestPath, manifest, blobs);
  return verify(manifestPath);
}

const isEntryMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryMain) {
  const { positionals, values } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { manifest: { type: 'string' }, 'source-root': { type: 'string' } } });
  assert(positionals.length === 1 && ['capture', 'verify'].includes(positionals[0]), 'usage: capture|verify [--manifest PATH] [--source-root CHECKOUT]');
  const summary = positionals[0] === 'capture' ? await capture(values.manifest, values['source-root']) : verify(values.manifest);
  console.log(`${summary.items} items, ${summary.compressedBytes} compressed bytes, ${summary.rawBytes} raw bytes`);
}
