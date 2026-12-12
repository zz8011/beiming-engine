import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as runtime from './runtime.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const HEX = (c) => c.repeat(64);
const SIZE = [16, 8];
const noFfmpeg = !runtime.hasFfmpeg() && '缺少可执行的 FFmpeg';

let tmpRoot, lutPath;
const tempVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
const previousTemp = process.env[tempVariable];

before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'beiming-cache-engine-digest-'));
  process.env[tempVariable] = tmpRoot;
  lutPath = join(tmpRoot, 'agx.cube');
  writeFileSync(lutPath, runtime.analyticAgxCube());
});

after(() => {
  if (previousTemp === undefined) delete process.env[tempVariable];
  else process.env[tempVariable] = previousTemp;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function writeText(base, rel, text) {
  const abs = join(base, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}

/** 构造隔离的最小引擎根目录副本（含 kernel/eval、core/kernel、fonts、three、host/page、blender 与两张技术卡），避免修改仓库文件。 */
function makeEngineRoot(name) {
  const dir = join(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  writeText(dir, 'beiming/kernel/eval/index.mjs', 'export const EVAL_VER = 1;\n');
  writeText(dir, 'beiming/kernel/eval/events.mjs', 'export const EVENTS_VER = 1;\n');
  writeText(dir, 'beiming/kernel/eval/interp.mjs', 'export const INTERP_VER = 1;\n');
  writeText(dir, 'beiming/kernel/eval/time.mjs', 'export const TIME_VER = 1;\n');
  writeText(dir, 'core/kernel/time.mjs', 'export const CORE_TIME_VER = 1;\n');
  writeText(dir, 'core/kernel/interp.mjs', 'export const CORE_INTERP_VER = 1;\n');
  writeText(dir, 'core/kernel/rng.mjs', 'export const CORE_RNG_VER = 1;\n');
  writeText(dir, 'routes/c-style/fonts/fonts.json', '{"version":1,"fonts":["demo"]}\n');
  writeText(dir, 'routes/c-style/fonts/mashanzheng-00.woff2', 'WOFF2-BYTES-V1');
  writeText(dir, 'routes/c-style/fonts/demo.otf', 'OTF-BYTES-V1');
  writeText(dir, 'beiming/sources/three/source.js', 'export const THREE_SRC = 1;\n');
  writeText(dir, 'beiming/sources/three/plan.mjs', 'export const THREE_PLAN = 1;\n');
  writeText(dir, 'beiming/host/page/runtime.js', 'export const PAGE_HOST = 1;\n');
  writeText(dir, 'beiming/sources/blender/worker.py', 'BLENDER_WORKER = 1\n');
  writeText(dir, 'beiming/sources/blender/runtime.py', 'BLENDER_RUNTIME = 1\n');
  writeText(dir, 'node_modules/three/build/three.module.js', 'export { REVISION } from "./three.core.js";\n');
  writeText(dir, 'node_modules/three/build/three.core.js', 'export const REVISION = "187";\n');
  writeText(dir, 'beiming/cards/two-d/overlay-title/card.json', JSON.stringify({ id: 'overlay.title', version: '1.0.0' }));
  writeText(dir, 'beiming/cards/two-d/overlay-title/three.js', 'export const TITLE_CARD = 1;\n');
  writeText(dir, 'beiming/cards/two-d/overlay-title/selftest.test.mjs', 'export const TEST_ONLY = 1;\n');
  writeText(dir, 'beiming/cards/mechanism/blender-cycles/card.json', JSON.stringify({ id: 'blender.cycles', version: '1.0.0' }));
  writeText(dir, 'beiming/cards/mechanism/blender-cycles/cycles.py', 'CYCLES_CARD = 1\n');
  writeText(dir, 'beiming/cards/time/events/card.json', JSON.stringify({ id: 'time.events', version: '1.0.0' }));
  writeText(dir, 'beiming/cards/time/events/evaluate.mjs', 'export const EVENTS_CARD = 1;\n');
  return dir;
}

/** 构造复现脚本 cache/engine-change.mjs 同款单镜头 three 片子。 */
function singleThreeFilm() {
  return {
    format: 'film/3.0',
    id: 'f_cache',
    output: { size: SIZE, fps: '24/1', frames: 12 },
    shots: [
      {
        id: 's02', in: 0, out: 12, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display', seed: 1002,
        cards: [{ as: 'title', use: 'overlay.title@1', params: { text: 'RTX', enter: 0 } }],
      },
    ],
    events: [],
    style: { view: { scene: 'agx-mhc', display: 'srgb' }, tokens: { ink: '#111318', paper: '#EAE6DF' } },
  };
}

/** 双镜头片：s01 为 blender 镜头，s02 为 three 镜头，含 s02 上的命名事件。 */
function dualShotFilm() {
  return {
    format: 'film/3.0',
    id: 'f_dual',
    output: { size: SIZE, fps: '24/1', frames: 24 },
    shots: [
      {
        id: 's01', in: 0, out: 12, source: 'blender', host: 'cycles', mode: 'cards-data', colorRef: 'scene', seed: 1001,
        cards: [{ as: 'cycles', use: 'blender.cycles@1', params: {} }],
        tiers: { draft: { samples: 16 }, final: { samples: 32 } },
      },
      {
        id: 's02', in: 12, out: 24, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display', seed: 1002,
        cards: [{ as: 'title', use: 'overlay.title@1', params: { text: 'RTX', enter: 0 } }],
      },
    ],
    transitions: [{ id: 'cut-a', at: 12, type: 'cut' }],
    events: [{ id: 'title', frame: 'cut(12)', shot: 's02', audio: 'hit.low', sync: 'onset' }],
    style: { view: { scene: 'agx-mhc', display: 'srgb' }, tokens: { ink: '#111318', paper: '#EAE6DF' } },
  };
}

function lockOf(engineRoot) {
  return {
    format: 'lock/1.0',
    machine: { class: 'local', driver: process.platform },
    assets: {},
    cards: {
      'blender.cycles': { impl: ['source:blender'], sha256: HEX('b'), version: '1.0.0' },
      'overlay.title': { impl: ['source:three'], sha256: HEX('c'), version: '1.0.0' },
      'time.events': { impl: ['data'], sha256: HEX('d'), version: '1.0.0' },
      'comp.display': { impl: ['comp'], sha256: HEX('e'), version: '1.0.0' },
    },
    seeds: { s01: 1001, s02: 1002 },
    shots: { s01: { shutterSamples: 1 }, s02: { shutterSamples: 1 } },
    sources: {
      three: { host: 'page', image: runtime.threeImage(engineRoot ? { root: engineRoot } : undefined), version: runtime.THREE_VERSION },
      blender: { host: 'cycles', image: runtime.blenderImage('5.2.0', engineRoot ? { root: engineRoot } : undefined), version: '5.2.0' },
    },
  };
}

/** 假帧源池：engineBias 模拟同一片子与同一份锁下引擎实现变动导致的像素偏移；failBbox 模拟坏编号层。opts 按镜头记每次 render 的 [帧, opts] */
function fakePool(engineBias = 0, { failBbox = false } = {}) {
  const calls = {};
  const p = { renders: 0, calls, opts: {} };
  p.get = async (source) => ({
    async open(input, env) {
      const id = input.shot.id;
      calls[id] ??= { open: 0, render: 0 };
      calls[id].open++;
      const [w, h] = input.output.size;
      let n = 0;
      return {
        async render(f, opts) {
          p.renders++;
          calls[id].render++;
          (p.opts[id] ??= []).push([f, opts]);
          const color = new Float32Array(w * h * 4).map((_, i) => (i % 4 === 3 ? 1 : 0.2 + 0.002 * f + engineBias));
          const colorBytes = Buffer.from(color.buffer);
          const ids = failBbox
            ? Buffer.from(new Uint32Array(w * h).map((_, i) => (i % w < w / 4 ? 1 : 0)).buffer)
            : Buffer.from(new Uint32Array(w * h).fill(1).buffer);
          const sub = `r${String(n++).padStart(3, '0')}-f${String(f).padStart(4, '0')}`;
          mkdirSync(join(env.workspace, sub), { recursive: true });
          writeFileSync(join(env.workspace, sub, 'color.f32'), colorBytes);
          writeFileSync(join(env.workspace, sub, 'objectId.u32'), ids);
          const meta = {
            format: 'meta/0.1',
            film: input.film,
            shot: id,
            frame: input.shot.in + f,
            shotFrame: f,
            size: [w, h],
            entities: [{ id: 1, name: 'body', bbox2d: [0, 0, w, h] }],
            events: [],
            source: { id: source, renderer: source, tier: env.tier, backend: 'fake', gpu: 'fake-gpu' },
            timing: { stateMs: 1, renderMs: 2, readbackMs: 1 },
            hash: { color: `sha256:${sha256(colorBytes)}` },
          };
          return {
            meta,
            layers: {
              color: { file: `${sub}/color.f32`, shape: [h, w, 4] },
              objectId: { file: `${sub}/objectId.u32`, shape: [h, w, 1] },
            },
          };
        },
        async close() {},
      };
    },
  });
  return p;
}

const firstRed = (res) => Number(readFileSync(res.records[0].color).readFloatLE(0).toFixed(3));
const allReds = (res) => res.records.map((r) => Number(readFileSync(r.color).readFloatLE(0).toFixed(3)));


/** 构造带真实 loadCards + planOpen 校验、免无头浏览器启动的临时隔离仓库副本。 */
function makeIsolatedServerRepo(name) {
  const isoRepo = join(tmpRoot, name);
  mkdirSync(join(isoRepo, 'routes/c-style'), { recursive: true });
  cpSync(join(REPO, 'beiming'), join(isoRepo, 'beiming'), { recursive: true });
  cpSync(join(REPO, 'core'), join(isoRepo, 'core'), { recursive: true });
  cpSync(join(REPO, 'routes/c-style/fonts'), join(isoRepo, 'routes/c-style/fonts'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(isoRepo, 'package.json'));
  cpSync(join(REPO, 'packages'), join(isoRepo, 'packages'), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const dirName of ['engine', 'tools', 'node_modules']) {
    if (existsSync(join(REPO, dirName))) {
      symlinkSync(join(REPO, dirName), join(isoRepo, dirName), linkType);
    }
  }
  // 在临时副本内替换 host.mjs 的 startSource：保留真实 loadCards、caps、planOpen、planRender 契约校验，
  // 像素颜色同时受 Node 内存 shotInput(input.tokens) 与磁盘浏览器脚本/字体影响，避免无 GPU 环境跳过。
  const hostPath = join(isoRepo, 'beiming/host/page/host.mjs');
  const origHost = readFileSync(hostPath, 'utf8');
  const cutAt = origHost.indexOf('export async function startSource');
  assert.ok(cutAt > 0, 'host.mjs 必须包含 startSource');
  const stubbedHost = `${origHost.slice(0, cutAt)}
export async function startSource({ cards = [] } = {}) {
  const library = await loadCards(cards);
  const CAPS = caps(library);
  return {
    caps: () => structuredClone(CAPS),
    async open(liveInput, liveEnv) {
      const missing = ENV_KEYS.filter((k) => liveEnv?.[k] === undefined);
      if (missing.length) throw new SourceError('usage.bad-argument', 'env 缺 ' + missing.join('、'));
      const input = structuredClone(liveInput);
      const env = structuredClone(Object.fromEntries(ENV_KEYS.map((k) => [k, liveEnv[k]])));
      const locked = planOpen(CAPS, input, env, library);
      let renders = 0;
      return {
        manifest: () => ({ format: 'manifest/0.1', frames: input.shot.out - input.shot.in, entities: [{ id: 1, name: 'title' }] }),
        async render(f, opts = {}, want = ['color', 'objectId', 'meta']) {
          const { size } = planRender(CAPS, input.shot, input.output.size, env.tier, opts, want, locked);
          const [w, h] = size;
          const diskRuntime = await readFile(join(REPO, 'beiming/host/page/runtime.js'));
          const diskFonts = await readFile(join(REPO, 'routes/c-style/fonts/fonts.json'));
          const seedHex = sha256(Buffer.concat([
            Buffer.from(JSON.stringify({ tokens: input.tokens ?? null, cards: input.shot.cards ?? null, overlays: input.overlays ?? null })),
            diskRuntime,
            diskFonts,
          ]));
          const base = (parseInt(seedHex.slice(0, 6), 16) % 600) / 1000 + 0.15;
          const x0 = Math.max(1, Math.round(w * 0.1)), y0 = Math.max(1, Math.round(h * 0.1));
          const x1 = Math.max(x0 + 1, Math.round(w * 0.9)), y1 = Math.max(y0 + 1, Math.round(h * 0.9));
          const color = new Float32Array(w * h * 4).map((_, i) => (i % 4 === 3 ? 1 : base + 0.002 * f + 0.0001 * (i % 13)));
          const colorBytes = Buffer.from(color.buffer);
          const idArr = new Uint32Array(w * h);
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) idArr[y * w + x] = 1;
          }
          const idBytes = Buffer.from(idArr.buffer);
          const sub = 'r' + pad(renders++, 3) + '-f' + pad(f, 4);
          await mkdir(join(env.workspace, sub), { recursive: true });
          await writeFile(join(env.workspace, sub, 'color.f32'), colorBytes);
          await writeFile(join(env.workspace, sub, 'objectId.u32'), idBytes);
          const frame = input.shot.in + f;
          const areaFrac = ((x1 - x0) * (y1 - y0)) / (w * h);
          const heroName = input.shot.roles?.hero ?? input.shot.cards?.[0]?.as ?? 'title';
          const meta = {
            format: 'meta/0.1', film: input.film, shot: input.shot.id, frame, shotFrame: f, size: [w, h],
            entities: [{ id: 1, name: heroName, role: 'hero', bbox2d: [x0, y0, x1, y1], pxArea: areaFrac, visible: 1 }],
            texts: [{ id: heroName, text: input.shot.cards?.[0]?.params?.text ?? 'TITLE', bbox2d: [x0, y0, x1, y1] }],
            events: (input.events?.events ?? []).filter((e) => e.frame === frame).map((e) => ({ id: e.id, frame: e.frame })),
            stats: { luma: { p1: 0.08, p50: base, p99: base + 0.08 }, clip: { black: 0, white: 0 } },
            source: { id: 'three', renderer: 'three', tier: env.tier, backend: 'stub', gpu: 'stub-gpu' },
            timing: { stateMs: 1, renderMs: 1, readbackMs: 1 },
            hash: { color: 'sha256:' + sha256(colorBytes) },
          };
          return {
            meta,
            layers: {
              color: { file: sub + '/color.f32', shape: [h, w, 4], components: ['R', 'G', 'B', 'A'], hash: 'sha256:' + sha256(colorBytes) },
              objectId: { file: sub + '/objectId.u32', shape: [h, w, 1], components: ['id'], hash: 'sha256:' + sha256(idBytes) },
            },
          };
        },
        async query() { return {}; },
        async close() {},
      };
    },
    async stop() {},
  };
}
`;
  writeFileSync(hostPath, stubbedHost);
  return isoRepo;
}

export { REPO, sha256, HEX, SIZE, noFfmpeg, tmpRoot, lutPath, writeText, makeEngineRoot, singleThreeFilm, dualShotFilm, lockOf, fakePool, firstRed, allReds, makeIsolatedServerRepo };
