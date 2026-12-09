// A playable's 3D drawn by Bevy's own PBR programs (docs/playables.feature PA11): Bevy's mesh, pbr and prepass shaders
// as Bevy composes them for a WebGL2 device, translated to GLSL ES by naga (tools/bevy-glsl, bevy/programs.ts), fed the
// uniform blocks Bevy's render world fills (bevy/fill.ts). The page's parts are read by beiming-raea's three.js host into a
// scene graph (scene.ts), which this reads back without three's renderer: each mesh's geometry and world transform,
// each material's values, each light in Bevy's units. As Bevy on WebGL2 draws: one directional shadow cascade, a
// forward pass into half float with 4x MSAA and reverse Z, the point and spot lights in one cluster, distance fog; then
// Bevy's TonyMcMapface through its own table, as the native engine's frame pass does. The export bundles it only for a
// game whose lint found a 3D kind (PA15).
import * as THREE from "three";
import type { Draw3d } from "./draw3d";
import { Scene3d } from "./scene";
import tony from "./tony.bin";
import { Block } from "./bevy/block";
import { Meshes, POINTS, Program, Textures, UNITS, programs } from "./bevy/gl";
import { PBR_FRAG, PBR_VERT, SHADOW_VERT } from "./bevy/programs";
import { ambientOf, cascade, fillFog, fillLights, fillMaterial, fillMesh, fillView, toLight, type Cascade, type Lights, type Surface } from "./bevy/fill";

const BATCH = 93; // PER_OBJECT_BUFFER_BATCH_SIZE: the meshes one uniform block holds
const N = Math.round(Math.cbrt(tony.length / 3));

const EMPTY_FS = "#version 300 es\nprecision highp float;\nvoid main() {}\n";
const TONE_VS = `#version 300 es
out vec2 uv;
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); uv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
// the HDR target is drawn upside down (naga's coordinate flip): its first row is the picture's top
const TONE_FS = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D scene;
uniform sampler3D lut;
uniform float exposure;
in vec2 uv;
out vec4 color;
void main() {
  vec4 c = texture(scene, vec2(uv.x, 1.0 - uv.y));
  vec3 x = max(c.rgb / max(c.a, 1e-5), vec3(0.0)) * exposure;
  vec3 t = (x / (x + 1.0)) * (${N - 1}.0 / ${N}.0) + 0.5 / ${N}.0;
  color = vec4(texture(lut, clamp(t, 0.0, 1.0)).rgb * c.a, c.a);
}`;

/** One draw: a mesh (or one of an instanced mesh's copies), its geometry's range and its material's slot */
type Draw = {
  geometry: THREE.BufferGeometry;
  world: THREE.Matrix4;
  material: number;
  surface: Surface;
  start: number;
  count: number;
  casts: boolean;
  receives: boolean;
  depth: number;
};

const ALIGN = (n: number, a: number) => Math.ceil(n / a) * a;

export function bevy3d(canvas: HTMLCanvasElement): Draw3d {
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });
  if (!gl) throw new Error("beiming-raea playable: this browser has no WebGL2");
  const hdr = !!gl.getExtension("EXT_color_buffer_float") || !!gl.getExtension("EXT_color_buffer_half_float");
  const warned = new Set<string>();
  const warn = (why: string) => {
    if (warned.has(why)) return;
    warned.add(why);
    console.warn(`beiming-raea playable: ${why}`);
  };
  if (!hdr) warn("this browser can't draw into half float: the 3D's highlights clip before the tone curve");

  // linked while the page's first frame is built; bound at the first draw
  const [pbr, shadowProgram, tone] = programs(gl, [[PBR_VERT, PBR_FRAG], [SHADOW_VERT, EMPTY_FS], [TONE_VS, TONE_FS]]) as [Program, Program, Program];
  let exposureAt: WebGLUniformLocation | null = null;

  const align = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT) as number;
  const blocks = {
    view: new Block("view"),
    lightView: new Block("view"),
    lights: new Block("lights"),
    clustered: new Block("clustered_lights"),
    offsets: new Block("cluster_offsets_and_counts"),
    lists: new Block("clusterable_object_index_lists"),
    globals: new Block("globals"),
    fog: new Block("fog"),
    metadata: new Block("metadata"),
    mesh: new Block("mesh", 1, ALIGN(new Block("mesh").size, align)),
    material: new Block("material", 1, ALIGN(new Block("material").size, align)),
  };
  const buffers = new Map<Block, { b: WebGLBuffer; bytes: number }>();
  const upload = (block: Block) => {
    let k = buffers.get(block);
    if (!k) buffers.set(block, (k = { b: gl.createBuffer()!, bytes: 0 }));
    gl.bindBuffer(gl.UNIFORM_BUFFER, k.b);
    if (k.bytes !== block.bytes.byteLength) {
      gl.bufferData(gl.UNIFORM_BUFFER, block.bytes, gl.DYNAMIC_DRAW);
      k.bytes = block.bytes.byteLength;
    } else gl.bufferSubData(gl.UNIFORM_BUFFER, 0, block.bytes);
    return k.b;
  };
  const bind = (name: string, block: Block, copy = 0) => {
    const k = buffers.get(block)!;
    gl.bindBufferRange(gl.UNIFORM_BUFFER, POINTS[name], k.b, copy * block.stride, block.size);
  };

  const textures = new Textures(gl);
  const meshes = new Meshes(gl);

  // Bevy's table for TonyMcMapface (tools/tony.ts), sRGB bytes already
  const lut = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_3D, lut);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, N, N, N, 0, gl.RGB, gl.UNSIGNED_BYTE, tony);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

  // a depth texture sampled with comparison, as Bevy's shadow samplers are (reverse Z: greater-or-equal is lit)
  const depthTexture = (target: number, size: number) => {
    const t = gl.createTexture()!;
    gl.bindTexture(target, t);
    if (target === gl.TEXTURE_CUBE_MAP) for (let f = 0; f < 6; f++) gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, 0, gl.DEPTH_COMPONENT32F, size, size, 0, gl.DEPTH_COMPONENT, gl.FLOAT, null);
    else gl.texImage2D(target, 0, gl.DEPTH_COMPONENT32F, size, size, 0, gl.DEPTH_COMPONENT, gl.FLOAT, null);
    gl.texParameteri(target, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(target, gl.TEXTURE_COMPARE_FUNC, gl.GEQUAL);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  // point lights' shadows aren't drawn: their cube is one texel, never sampled
  const pointShadows = depthTexture(gl.TEXTURE_CUBE_MAP, 1);
  let shadowSize = 0;
  let shadowMap: WebGLTexture | null = null;
  const shadowFbo = gl.createFramebuffer()!;
  const shadowTarget = (size: number) => {
    if (size === shadowSize && shadowMap) return;
    if (shadowMap) gl.deleteTexture(shadowMap);
    shadowSize = size;
    shadowMap = depthTexture(gl.TEXTURE_2D, size);
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowMap, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };
  shadowTarget(2048);

  // the forward pass's targets: multisampled colour and depth, resolved into a texture the tone pass reads
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number);
  const msaaFbo = gl.createFramebuffer()!;
  const resolveFbo = gl.createFramebuffer()!;
  let color: WebGLRenderbuffer | null = null;
  let depth: WebGLRenderbuffer | null = null;
  let resolved: WebGLTexture | null = null;
  let width = 1;
  let height = 1;
  const targets = () => {
    if (color) gl.deleteRenderbuffer(color);
    if (depth) gl.deleteRenderbuffer(depth);
    if (resolved) gl.deleteTexture(resolved);
    const format = hdr ? gl.RGBA16F : gl.RGBA8;
    color = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, color);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, width, height);
    depth = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT32F, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, msaaFbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    resolved = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, resolved);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, resolved, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  const scene = new Scene3d();
  let frame = 0;
  let seconds = 0;

  /** The scene's meshes and lights, as Bevy's extraction would find them */
  const gather = () => {
    const draws: Draw[] = [];
    const lights: Lights = { ambient: null, directional: [], points: [], spots: [] };
    const materials = new Map<string, { slot: number; surface: Surface }>();
    const ids = new WeakMap<THREE.Material, number>();
    let nextId = 0;
    const order: { m: THREE.Material; tint: THREE.Color | null; surface: Surface }[] = [];
    const slotOf = (m: THREE.Material, tint: THREE.Color | null) => {
      let id = ids.get(m);
      if (id === undefined) ids.set(m, (id = nextId++));
      const key = tint ? `${id}:${tint.getHexString()}` : `${id}`;
      let k = materials.get(key);
      if (!k) {
        k = { slot: order.length, surface: { blend: false, doubleSided: false } };
        materials.set(key, k);
        order.push({ m, tint, surface: k.surface });
      }
      return k;
    };
    const camInv = scene.camera.matrixWorldInverse;
    const p = new THREE.Vector3();
    const add = (mesh: THREE.Mesh, world: THREE.Matrix4, tint: THREE.Color | null) => {
      const g = mesh.geometry;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const groups = Array.isArray(mesh.material) && g.groups.length ? g.groups : [{ start: 0, count: Infinity, materialIndex: 0 }];
      for (const gr of groups) {
        const m = mats[gr.materialIndex ?? 0];
        if (!m || !m.visible) continue;
        if (m instanceof THREE.ShadowMaterial) {
          warn("a shadow catcher isn't drawn in a playable yet");
          continue;
        }
        const k = slotOf(m, tint);
        p.setFromMatrixPosition(world).applyMatrix4(camInv);
        draws.push({ geometry: g, world, material: k.slot, surface: k.surface, start: gr.start, count: gr.count, casts: mesh.castShadow, receives: mesh.receiveShadow, depth: p.z });
      }
    };
    scene.scene.updateMatrixWorld();
    scene.scene.traverseVisible((o) => {
      if (o instanceof THREE.InstancedMesh) {
        const one = new THREE.Matrix4();
        for (let i = 0; i < o.count; i++) {
          o.getMatrixAt(i, one);
          const tint = o.instanceColor ? new THREE.Color().fromArray(o.instanceColor.array, i * 3) : null;
          add(o, o.matrixWorld.clone().multiply(one), tint);
        }
      } else if (o instanceof THREE.Mesh) add(o, o.matrixWorld, null);
      else if (o instanceof THREE.AmbientLight || o instanceof THREE.HemisphereLight) lights.ambient = ambientOf(o, lights.ambient);
      else if (o instanceof THREE.DirectionalLight) lights.directional.push(o);
      else if (o instanceof THREE.SpotLight) {
        lights.spots.push(o);
        if (o.castShadow) warn("a spot light's shadow isn't drawn in a playable yet");
      } else if (o instanceof THREE.PointLight) {
        lights.points.push(o);
        if (o.castShadow) warn("a point light's shadow isn't drawn in a playable yet");
      } else if (o instanceof THREE.RectAreaLight) warn("a rect light isn't drawn in a playable yet");
      else if (o instanceof THREE.Points || o instanceof THREE.Line || o instanceof THREE.Sprite) warn(`a ${o.type} isn't drawn in a playable yet`);
    });
    if (scene.scene.userData.beiming_raeaEnvironment) warn("an environment's light isn't drawn in a playable yet");
    if (scene.effects.some((e) => e.kind === "Look")) warn("a paint look isn't drawn in a playable yet");
    blocks.material.resize(order.length);
    order.forEach(({ m, tint, surface }, slot) => Object.assign(surface, fillMaterial(blocks.material, slot, m, tint, warn)));
    return { draws, lights, materials: order.length };
  };

  const drawAll = (list: Draw[], program: Program, main: boolean) => {
    let batch = -1;
    let cull: boolean | null = null;
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      const m = meshes.get(d.geometry);
      if (!m) continue;
      const at = (d as Draw & { at: number }).at;
      const b = Math.floor(at / BATCH);
      if (b !== batch) {
        bind("mesh", blocks.mesh, b);
        batch = b;
      }
      gl.uniform1ui(program.first, at % BATCH);
      const two = d.surface.doubleSided;
      if (cull !== !two) {
        if (two) gl.disable(gl.CULL_FACE);
        else gl.enable(gl.CULL_FACE);
        cull = !two;
      }
      if (main) {
        bind("material", blocks.material, d.material);
        const s = d.surface;
        const tex = (unit: number, t: THREE.Texture | null | undefined) => {
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, textures.get(t) ?? textures.white);
        };
        tex(UNITS.base_color_texture, s.map);
        tex(UNITS.emissive_texture, s.emissiveMap);
        tex(UNITS.metallic_roughness_texture, s.mrMap);
        tex(UNITS.occlusion_texture, s.aoMap);
      }
      gl.bindVertexArray(m.vao);
      const start = d.start;
      const count = Math.min(d.count, m.count - start);
      if (m.index) gl.drawElements(gl.TRIANGLES, count, m.index, start * (m.index === gl.UNSIGNED_INT ? 4 : 2));
      else gl.drawArrays(gl.TRIANGLES, start, count);
    }
    gl.bindVertexArray(null);
  };

  return {
    fit(w, h, scale) {
      // the canvas is drawn at the screen's pixels, not the composition's
      const ratio = Math.min(2, devicePixelRatio || 1) * scale;
      const cw = Math.max(1, Math.floor(w * ratio));
      const ch = Math.max(1, Math.floor(h * ratio));
      if (cw !== width || ch !== height || !color) {
        width = canvas.width = cw;
        height = canvas.height = ch;
        targets();
      }
      scene.fit(w, h);
    },
    sync(page, s) {
      seconds = s;
      scene.sync(page, s);
      return scene.any;
    },
    draw() {
      frame++;
      const { draws, lights } = gather();
      draws.forEach((d, i) => ((d as Draw & { at: number }).at = i));
      blocks.mesh.resize(Math.ceil(draws.length / BATCH));
      draws.forEach((d, i) => fillMesh(blocks.mesh, Math.floor(i / BATCH), i % BATCH, d.world, d.receives));

      // the shadow: the first directional light that casts one, its cascade over what casts and catches
      const sun = scene.settings.shadows ? lights.directional.find((l) => l.castShadow) : undefined;
      let shadow: { light: THREE.DirectionalLight; cascade: Cascade } | null = null;
      if (sun) {
        shadowTarget(Math.min(scene.settings.shadowMap || 2048, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number));
        const bounds = new THREE.Box3();
        const box = new THREE.Box3();
        for (const d of draws) {
          if (!d.geometry.boundingBox) d.geometry.computeBoundingBox();
          bounds.union(box.copy(d.geometry.boundingBox!).applyMatrix4(d.world));
        }
        const c = cascade(toLight(sun), bounds, scene.camera, shadowSize);
        if (c) shadow = { light: sun, cascade: c };
      }

      for (const b of [blocks.view, blocks.lightView, blocks.lights, blocks.clustered, blocks.offsets, blocks.lists, blocks.globals, blocks.fog]) b.resize(1);
      fillFog(blocks.fog, scene.scene.fog as THREE.Fog | THREE.FogExp2 | null);
      fillView(blocks.view, scene.camera, width, height, frame);
      fillLights(blocks.lights, blocks.clustered, blocks.offsets, blocks.lists, lights, shadow, width, height);
      blocks.globals.f("time", seconds);
      blocks.globals.u("frame_count", frame);
      for (const b of Object.values(blocks)) upload(b);
      for (const [name, b] of [["lights", blocks.lights], ["clustered_lights", blocks.clustered], ["cluster_offsets_and_counts", blocks.offsets], ["clusterable_object_index_lists", blocks.lists], ["globals", blocks.globals], ["metadata", blocks.metadata], ["fog", blocks.fog]] as [string, Block][]) bind(name, b);

      // Bevy's clip space flipped in y by naga: front faces wind clockwise in GL's
      gl.frontFace(gl.CW);
      gl.cullFace(gl.BACK);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.GEQUAL);
      gl.clearDepth(0);

      // the shadow pass, from the light, as Bevy's prepass draws it
      if (shadow) {
        fillView(blocks.lightView, scene.camera, shadowSize, shadowSize, frame, undefined);
        blocks.lightView.f("clip_from_world", shadow.cascade.clipFromWorld.elements);
        upload(blocks.lightView);
        bind("view", blocks.lightView);
        // not sampled while it's drawn into
        gl.activeTexture(gl.TEXTURE0 + UNITS.directional_shadow_textures);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo);
        gl.viewport(0, 0, shadowSize, shadowSize);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        shadowProgram.use();
        drawAll(draws.filter((d) => d.casts && !d.surface.blend), shadowProgram, false);
      }

      // the forward pass: opaque, then blended back to front without writing depth
      bind("view", blocks.view);
      gl.bindFramebuffer(gl.FRAMEBUFFER, msaaFbo);
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      pbr.use();
      gl.activeTexture(gl.TEXTURE0 + UNITS.directional_shadow_textures);
      gl.bindTexture(gl.TEXTURE_2D, shadowMap);
      gl.activeTexture(gl.TEXTURE0 + UNITS.point_shadow_textures);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, pointShadows);
      gl.activeTexture(gl.TEXTURE0 + UNITS.beiming_raea_gi);
      gl.bindTexture(gl.TEXTURE_2D, textures.none);
      gl.disable(gl.BLEND);
      drawAll(draws.filter((d) => !d.surface.blend), pbr, true);
      const blended = draws.filter((d) => d.surface.blend).sort((a, b) => a.depth - b.depth);
      if (blended.length) {
        gl.enable(gl.BLEND);
        // BlendState::ALPHA_BLENDING
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        drawAll(blended, pbr, true);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
      }

      // resolved, then tone-mapped onto the canvas
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msaaFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolveFbo);
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      if (!exposureAt) {
        tone.use();
        gl.uniform1i(gl.getUniformLocation(tone.p, "scene"), 0);
        gl.uniform1i(gl.getUniformLocation(tone.p, "lut"), 1);
        exposureAt = gl.getUniformLocation(tone.p, "exposure");
      }
      tone.use();
      gl.uniform1f(exposureAt, scene.settings.exposure * scene.settings.grade);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, resolved);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_3D, lut);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      textures.done();
      meshes.done();
    },
  };
}
