// A three.js scene as beiming-raea's parts. The scene graph keeps its shape: an object with children is a <Group> at its own
// transform (beiming-raea composes them as three does, shear included), a mesh a <Mesh> with its <BufferMesh> and material.
// An InstancedMesh is one <Instances> whose copies are the frame's instance matrices and colours; Points are one mesh of quads facing the camera; lines are a <Gizmo>; a Sprite is a quad facing the camera.
// Lights, the camera, fog and the environment come out in world space (lights.ts). Each part is named by its place in
// the tree (and its own name), so beiming-raea matches it across frames.
import * as THREE from "three";
// what the app draws into render targets itself, drawn on the GPU (R3F23): passes.ts makes each pass's parts as it's drawn
import "./passes";
import { passesOf } from "./targets";
import { flipsY } from "./texture";
import { arraysOf, posed, posedArrays, rewound, type Arrays } from "./geometry";
import { decompose } from "./decompose";
import { isTroikaText, textParts } from "./text";
import { clipArrays, clipOf, type Clip } from "./clip";
import { cameraOf, fogOf, lightsOf, skyOf, toneOf } from "./lights";
import { materialOf, type Part, type Props } from "./material";
import { composing, isShader, ownAttributes, shaderPart } from "./shader";
import { drawsPatched } from "./patched";
import { composerEffects, postParts } from "./post";
import { classicOf } from "./tsl";
import { dispatchesOf } from "./tsl-compute";
import { nodeInstancedParts } from "./tsl-instances";

type V3 = [number, number, number];
type Q = [number, number, number, number];

/** an object's own transform, from its matrix (so matrixAutoUpdate={false} objects come out as three draws them); a
 *  scale of 0 stays 0 (decompose.ts, #164) */
function place(o: THREE.Object3D): Props {
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  decompose(o.matrix, p, q, s);
  const out: Props = { position: p.toArray() as V3, quaternion: q.toArray() as Q };
  out.scale = s.x === s.y && s.y === s.z && s.x > 0 ? s.x : (s.toArray() as V3);
  return out;
}

const hex = (c: THREE.Color) => "#" + c.getHexString();

const warned = new Set<string>();
function warnOnce(k: string, why: string) {
  if (warned.has(k)) return;
  warned.add(k);
  console.warn(`beiming-raea/r3f: ${k} ${why}`);
}

export interface Walk {
  camera: THREE.Camera;
  /** the renderer's shadow map is on (<Canvas shadows>) */
  shadows: boolean;
  /** lights and the camera, gathered in world space */
  world: Part[];
  /** the drawing's height in pixels (a point's size without attenuation is in pixels) */
  height: number;
  scene: THREE.Scene;
  /** R3F's clock this frame and its step, seconds (a node material's `time` and `deltaTime`) */
  time: number;
  delta: number;
  /** the renderer (its clipping planes) */
  gl?: THREE.WebGLRenderer;
  /** the clipping groups (three/webgpu's ClippingGroup) the walk is inside */
  clips: Clip[];
}

function flipped(m: THREE.Material | THREE.Material[]): boolean {
  // a node material's graph reads its uvs as three gives them, and flips where it samples a flipped picture (tsl.ts)
  const one = Array.isArray(m) ? m[0] : m;
  if ((one as { isNodeMaterial?: boolean } | undefined)?.isNodeMaterial && !classicOf(one)) return false;
  // a ShaderMaterial (or a patched program) reads its uvs as three gives them; the engine flips where it samples a
  // flipped picture
  if (one && (isShader(one) || drawsPatched(one))) return false;
  const map = ((Array.isArray(m) ? m[0] : m) as THREE.MeshBasicMaterial | undefined)?.map;
  return map ? flipsY(map) : true;
}

function colouredByVertex(m: THREE.Material) {
  return m.vertexColors === true;
}

/** normals as colours (MeshNormalMaterial, in the camera's space as three draws them) */
function normalColours(a: Arrays, mesh: THREE.Object3D, camera: THREE.Camera): Arrays {
  if (!a.normals) return a;
  const toView = new THREE.Matrix3().getNormalMatrix(new THREE.Matrix4().multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld));
  const v = new THREE.Vector3();
  const colors: number[] = [];
  for (let i = 0; i < a.normals.length; i += 3) {
    v.fromArray(a.normals, i).applyMatrix3(toView).normalize();
    // three writes the normal's 0.5 + 0.5n as the screen value (sRGB), beiming-raea's vertex colours are linear
    const c = new THREE.Color().setRGB(0.5 + 0.5 * v.x, 0.5 + 0.5 * v.y, 0.5 + 0.5 * v.z, THREE.SRGBColorSpace);
    colors.push(c.r, c.g, c.b, 1);
  }
  return { ...a, colors };
}

function meshParts(mesh: THREE.Mesh, name: string, w: Walk, at: Props): Part[] {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const g = mesh.geometry;
  const ranges = Array.isArray(mesh.material) && g.groups.length ? g.groups.map((r) => ({ start: r.start, count: r.count, material: mats[r.materialIndex ?? 0] })) : [{ start: undefined, count: undefined, material: mats[0] }];
  const out: Part[] = [];
  // a mirroring transform (drei's <ContactShadows> plane is scaled -1 in y): three flips its front face, Bevy doesn't
  mesh.updateWorldMatrix(true, false);
  const mirror = mesh.matrixWorld.determinant() < 0;
  ranges.forEach((r, i) => {
    if (!r.material || !r.material.visible) return;
    const o = { start: r.start, count: r.count, flipV: flipped(r.material), colors: colouredByVertex(r.material), mirror };
    let arrays = posed(mesh) ? posedArrays(mesh, { ...o, mirror: false }) : arraysOf(g, o);
    if (arrays && mirror && posed(mesh)) arrays = rewound(arrays);
    if (!arrays) return;
    const surface = materialOf(r.material, o.colors, { object: mesh, scene: w.scene, camera: w.camera, time: w.time, delta: w.delta });
    if (!surface.type) return;
    if (surface.normals) arrays = normalColours(arrays, mesh, w.camera);
    // clipping planes cut the triangles (clip.ts); a three shader's own attributes would lose their count
    const clip = clipOf(r.material, w.gl, w.clips);
    if (clip) {
      if ((arrays as { attributes?: unknown }).attributes) warnOnce("a clipped ShaderMaterial with attributes of its own", "is drawn whole");
      else {
        mesh.updateWorldMatrix(true, false);
        const cut = clipArrays(arrays, clip, mesh.matrixWorld);
        if (!cut) return;
        arrays = cut;
      }
    }
    // a three shader's own attributes (aRandom, aOffset...), numbered as the BufferMesh's vertices are
    if (surface.type === "ThreeShaderMaterial" && !posed(mesh) && arrays.positions.length / 3 === g.attributes.position?.count) {
      const own = attributesOf(g);
      if (own) arrays = { ...arrays, attributes: own } as Arrays;
    }
    const props: Props = { name: ranges.length > 1 ? `${name}#${i}` : name, ...at, castShadow: w.shadows && mesh.castShadow, receiveShadow: mesh.receiveShadow };
    if (surface.catchShadow) props.shadow = "catch";
    out.push({ type: "Mesh", props, children: [{ type: "BufferMesh", props: { ...arrays } }, surface] });
  });
  return out;
}

/** the surfaces beiming-raea's <Instances> draws its copies with (scene3d's instance_mesh takes a standard material) */
const INSTANCED = new Set(["MeshStandardMaterial", "MeshPhysicalMaterial", "MeshBasicMaterial"]);

/** An InstancedMesh as one <Instances>, still or moving, its copies this frame's instance matrices and colours (R3F20):
 * one row the engine draws by Bevy's instancing, its list the frame's buffer. All instanceMatrix.count copies are sent
 * so the count holds when `count` changes, those past it shrunk to nothing; a mirrored copy is drawn unmirrored. A
 * ShaderMaterial, several materials, MeshNormalMaterial, a shadow catcher or clipping planes: one mesh a copy. */
function instancedParts(m: THREE.InstancedMesh, name: string, w: Walk, at: Props): Part[] {
  const material = m.material as THREE.Material;
  const surface = Array.isArray(m.material) || !material.visible ? undefined : materialOf(material, colouredByVertex(material), { object: m, scene: w.scene, camera: w.camera, time: w.time, delta: w.delta });
  // a node material compiled for copies: one mesh of them, its copies made by the engine (tsl-instances.ts, R3F22)
  const node = surface?.type === "ThreeShaderMaterial" ? nodeInstancedParts(m, name, surface, w, at) : undefined;
  if (node) return node;
  if (!surface || !INSTANCED.has(surface.type) || surface.normals || surface.catchShadow || clipOf(material, w.gl, w.clips)) return copyParts(m, name, w, at);
  const arrays = arraysOf(m.geometry, { flipV: flipped(material), colors: colouredByVertex(material) });
  if (!arrays) return [];
  const one = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(), e = new THREE.Euler(), c = new THREE.Color();
  const n = m.instanceMatrix.count, shown = Math.min(m.count, n);
  const colours = m.instanceColor;
  const copies = new Array(n);
  for (let i = 0; i < n; i++) {
    m.getMatrixAt(i, one);
    decompose(one, p, q, s);
    const hide = i >= shown || !Number.isFinite(p.x + p.y + p.z + q.x + q.y + q.z + q.w + s.x + s.y + s.z);
    const size = (v: number) => (hide ? 1e-5 : Math.max(Math.abs(v), 1e-5));
    e.setFromQuaternion(hide ? q.identity() : q, "XYZ");
    const copy: { position: number[]; rotation: number[]; scale: number[]; color?: number[] } = { position: hide ? [0, 0, 0] : [p.x, p.y, p.z], rotation: [e.x, e.y, e.z], scale: [size(s.x), size(s.y), size(s.z)] };
    if (colours) {
      m.getColorAt(i, c);
      copy.color = [c.r, c.g, c.b];
    }
    copies[i] = copy;
  }
  return [{ type: "Instances", props: { name, ...at, at: copies, shadow: w.shadows && m.castShadow, receiveShadow: m.receiveShadow }, children: [{ type: "BufferMesh", props: { ...arrays } }, surface] }];
}

/** an InstancedMesh whose surface <Instances> can't share: one mesh a copy, each in its colour */
function copyParts(m: THREE.InstancedMesh, name: string, w: Walk, at: Props): Part[] {
  const one = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(), c = new THREE.Color();
  const kids: Part[] = [];
  for (let i = 0; i < Math.min(m.count, m.instanceMatrix.count); i++) {
    m.getMatrixAt(i, one);
    decompose(one, p, q, s);
    for (const part of meshParts(m, `${name}.${i}`, w, { position: p.toArray() as V3, quaternion: q.toArray() as Q, scale: s.toArray() as V3 })) {
      if (m.instanceColor) {
        m.getColorAt(i, c);
        const surface = part.children![1];
        const base = new THREE.Color((surface.props.color as string) ?? "#ffffff");
        surface.props = { ...surface.props, color: hex(base.multiply(c)) };
      }
      kids.push(part);
    }
  }
  return [{ type: "Group", props: { name, ...at }, children: kids }];
}

/** a BatchedMesh: each of its instances a mesh of its own geometry's range, at its matrix, in its colour */
function batchedParts(b: THREE.BatchedMesh, name: string, w: Walk): Part[] {
  const info = (b as unknown as { _instanceInfo: { active: boolean; visible: boolean }[] })._instanceInfo;
  const material = b.material as THREE.Material;
  if (!material.visible) return [];
  const surface = materialOf(material, false);
  if (!surface.type) return [];
  const one = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(), c = new THREE.Color();
  const colours = (b as unknown as { _colorsTexture: unknown })._colorsTexture !== null;
  const out: Part[] = [];
  info.forEach((k, i) => {
    if (!k.active || !k.visible) return;
    const range = b.getGeometryRangeAt(b.getGeometryIdAt(i));
    if (!range) return;
    const arrays = arraysOf(b.geometry, { start: range.start, count: range.count, flipV: flipped(material), colors: false });
    if (!arrays) return;
    b.getMatrixAt(i, one);
    decompose(one, p, q, s);
    let own = surface;
    if (colours) {
      b.getColorAt(i, c);
      own = { ...surface, props: { ...surface.props, color: hex(new THREE.Color((surface.props.color as string) ?? "#ffffff").multiply(c)) } };
    }
    out.push({ type: "Mesh", props: { name: `${name}.${i}`, position: p.toArray(), quaternion: q.toArray(), scale: s.toArray(), castShadow: w.shadows && b.castShadow, receiveShadow: b.receiveShadow }, children: [{ type: "BufferMesh", props: { ...arrays } }, own] });
  });
  return out;
}

/** a geometry's own attributes, read again only when one of them changes */
const attrCache = new WeakMap<THREE.BufferGeometry, { key: string; value: ReturnType<typeof ownAttributes> }>();
function attributesOf(g: THREE.BufferGeometry) {
  const key = Object.entries(g.attributes).map(([k, a]) => `${k}:${(a as THREE.BufferAttribute).version}`).join(",");
  const hit = attrCache.get(g);
  if (hit?.key === key) return hit.value;
  const value = ownAttributes(g);
  attrCache.set(g, { key, value });
  return value;
}

/** Points drawn by a ShaderMaterial: a quad at each point in the object's own space, its corners as `uv`, which the
 * engine spreads gl_PointSize pixels on screen (each attribute repeated at the quad's four corners) */
function shaderPointParts(pts: THREE.Points, mat: THREE.ShaderMaterial, name: string, at: Props): Part[] {
  const g = pts.geometry;
  const pos = g.attributes.position;
  const from = g.drawRange.start, to = Math.min(pos.count, g.drawRange.start + g.drawRange.count);
  const own = attributesOf(g);
  const colours = mat.vertexColors && g.attributes.color;
  const positions: number[] = [], uvs: number[] = [], colors: number[] = [], indices: number[] = [];
  const attributes: Record<string, { size: number; values: number[] }> = {};
  for (const [k, a] of Object.entries(own ?? {})) attributes[k] = { size: a.size, values: [] };
  for (let i = from; i < to; i++) {
    const base = positions.length / 3;
    for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      uvs.push(u, v);
      if (colours) colors.push(colours.getX(i), colours.getY(i), colours.getZ(i), colours.itemSize > 3 ? colours.getW(i) : 1);
      for (const [k, a] of Object.entries(own ?? {})) attributes[k].values.push(...a.values.slice(i * a.size, i * a.size + a.size));
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  if (!indices.length) return [];
  const arrays = { positions, indices, uvs, ...(colours ? { colors } : {}), ...(own ? { attributes } : {}) };
  return [{ type: "Mesh", props: { name, ...at, castShadow: false, receiveShadow: false }, children: [{ type: "BufferMesh", props: arrays as unknown as Props }, shaderPart(mat, true)] }];
}

/** a quad facing the camera at each point: one mesh, its vertex colours the points' */
function pointParts(pts: THREE.Points, name: string, w: Walk, at: Props): Part[] {
  const g = pts.geometry, mat = pts.material as THREE.PointsMaterial;
  const pos = g.attributes.position;
  if (!pos || !mat.visible) return [];
  if (isShader(mat)) return shaderPointParts(pts, mat, name, at);
  const cam = w.camera;
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()));
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()));
  const camAt = cam.getWorldPosition(new THREE.Vector3());
  const persp = (cam as THREE.PerspectiveCamera).isPerspectiveCamera ? (cam as THREE.PerspectiveCamera) : undefined;
  const tanHalf = persp ? Math.tan((persp.fov * Math.PI) / 360) / persp.zoom : 1;
  const height = persp ? 0 : ((cam as THREE.OrthographicCamera).top - (cam as THREE.OrthographicCamera).bottom) / (cam as THREE.OrthographicCamera).zoom;
  const px = w.height;
  const colours = mat.vertexColors && g.attributes.color;
  const positions: number[] = [], uvs: number[] = [], colors: number[] = [], indices: number[] = [];
  const v = new THREE.Vector3();
  const from = g.drawRange.start, to = Math.min(pos.count, g.drawRange.start + g.drawRange.count);
  for (let i = from; i < to; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(pts.matrixWorld);
    // three's point size: with attenuation, `size` scaled as a world-space object of size·tan(fov/2); without, pixels
    const dist = v.distanceTo(camAt);
    const side = persp ? (mat.sizeAttenuation ? mat.size * tanHalf : (mat.size * 2 * dist * tanHalf) / px) : mat.sizeAttenuation ? mat.size : (mat.size * height) / px;
    const h = side / 2;
    const base = positions.length / 3;
    for (const [sx, sy, u, vv] of [[-1, -1, 0, 1], [1, -1, 1, 1], [1, 1, 1, 0], [-1, 1, 0, 0]]) {
      positions.push(v.x + (right.x * sx + up.x * sy) * h, v.y + (right.y * sx + up.y * sy) * h, v.z + (right.z * sx + up.z * sy) * h);
      uvs.push(u, vv);
      if (colours) colors.push(colours.getX(i), colours.getY(i), colours.getZ(i), colours.itemSize > 3 ? colours.getW(i) : 1);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  if (!indices.length) return [];
  const surface = materialOf(mat, !!colours);
  const arrays: Arrays = { positions, indices, uvs, colors: colours ? colors : undefined };
  return [{ type: "Mesh", props: { name, castShadow: false, receiveShadow: false }, children: [{ type: "BufferMesh", props: arrays as unknown as Props }, surface] }];
}

/** lines as beiming-raea's gizmo lines, in world space */
function lineParts(l: THREE.Line, name: string): Part[] {
  const g = l.geometry, mat = l.material as THREE.LineBasicMaterial;
  const pos = g.attributes.position;
  if (!pos || !mat.visible) return [];
  const idx = g.index;
  const n = idx ? idx.count : pos.count;
  const point = (i: number) => new THREE.Vector3().fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(l.matrixWorld).toArray() as V3;
  const colour = (i: number) => {
    const c = mat.vertexColors && g.attributes.color ? new THREE.Color().fromBufferAttribute(g.attributes.color as THREE.BufferAttribute, idx ? idx.getX(i) : i).multiply(mat.color) : mat.color;
    return hex(c);
  };
  const width = mat.linewidth > 0 ? mat.linewidth : 1;
  // a LineDashedMaterial: the dashes of each segment, by the line's distances (computeLineDistances) as three's shader
  // cuts them (a fragment is drawn where scale x distance mod (dash + gap) is under dash); without the distances three
  // draws it solid, as here
  const dashed = mat as unknown as THREE.LineDashedMaterial;
  const along = g.attributes.lineDistance;
  if (dashed.isLineDashedMaterial && along) {
    const at = (i: number) => along.getX(idx ? idx.getX(i) : i) * dashed.scale;
    const period = dashed.dashSize + dashed.gapSize;
    const lines: [V3, V3][] = [], cs: string[] = [];
    const cut = (i: number, j: number) => {
      const a = new THREE.Vector3(...point(i)), b = new THREE.Vector3(...point(j));
      const d0 = at(i), d1 = at(j);
      if (!(period > 0) || d1 === d0) return;
      const lo = Math.min(d0, d1), hi = Math.max(d0, d1);
      for (let start = Math.floor(lo / period) * period; start < hi; start += period) {
        const s0 = Math.max(lo, start), s1 = Math.min(hi, start + dashed.dashSize);
        if (s1 <= s0) continue;
        const p0 = a.clone().lerp(b, (s0 - d0) / (d1 - d0)), p1 = a.clone().lerp(b, (s1 - d0) / (d1 - d0));
        lines.push([p0.toArray() as V3, p1.toArray() as V3]);
        cs.push(colour(i), colour(j));
      }
    };
    if ((l as THREE.LineSegments).isLineSegments) for (let i = 0; i + 1 < n; i += 2) cut(i, i + 1);
    else {
      for (let i = 0; i + 1 < n; i++) cut(i, i + 1);
      if ((l as THREE.LineLoop).isLineLoop && n > 2) cut(n - 1, 0);
    }
    return lines.length ? [{ type: "Gizmo", props: { name, lines, color: mat.vertexColors ? cs : hex(mat.color), width, depthBias: 0 } }] : [];
  }
  if ((l as THREE.LineSegments).isLineSegments) {
    const lines: [V3, V3][] = [], cs: string[] = [];
    for (let i = 0; i + 1 < n; i += 2) {
      lines.push([point(i), point(i + 1)]);
      cs.push(colour(i), colour(i + 1));
    }
    return lines.length ? [{ type: "Gizmo", props: { name, lines, color: mat.vertexColors ? cs : hex(mat.color), width, depthBias: 0 } }] : [];
  }
  const strip: V3[] = [], cs: string[] = [];
  for (let i = 0; i < n; i++) {
    strip.push(point(i));
    cs.push(colour(i));
  }
  if ((l as THREE.LineLoop).isLineLoop && n > 2) {
    strip.push(point(0));
    cs.push(colour(0));
  }
  return strip.length > 1 ? [{ type: "Gizmo", props: { name, strip, color: mat.vertexColors ? cs : hex(mat.color), width, depthBias: 0 } }] : [];
}

/** a sprite: a quad at its place facing the camera, turned by its material's rotation, its centre where `center` says */
function spriteParts(s: THREE.Sprite, name: string, w: Walk): Part[] {
  const mat = s.material;
  if (!mat.visible) return [];
  const pos = s.getWorldPosition(new THREE.Vector3());
  // three's sprite shader sizes it by its world matrix's axes: none, in a group scaled to 0 (#164)
  const scale = new THREE.Vector3();
  decompose(s.matrixWorld, new THREE.Vector3(), new THREE.Quaternion(), scale);
  const q = w.camera.getWorldQuaternion(new THREE.Quaternion()).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), mat.rotation));
  const [cx, cy] = [s.center.x, s.center.y];
  const positions = [-cx, -cy, 0, 1 - cx, -cy, 0, 1 - cx, 1 - cy, 0, -cx, 1 - cy, 0];
  const flip = mat.map ? mat.map.flipY : true;
  const uvs = flip ? [0, 1, 1, 1, 1, 0, 0, 0] : [0, 0, 1, 0, 1, 1, 0, 1];
  const surface = materialOf(mat, false);
  return [{ type: "Mesh", props: { name, position: pos.toArray(), quaternion: q.toArray(), scale: [scale.x, scale.y, 1], castShadow: false, receiveShadow: false }, children: [{ type: "BufferMesh", props: { positions, uvs, normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3] } }, surface] }];
}

/** A mesh part with a three.js shader named for its program too: a part's shader and uniform layout are its first
 * frame's, so a mesh swapped in at the same place in the tree (a <primitive object> given another mesh) with another
 * program is another part, not the old one's layout fed the new one's uniforms. */
function byProgram(p: Part): Part {
  const sh = p.type === "Mesh" ? p.children?.find((c) => c.type === "ThreeShaderMaterial") : undefined;
  if (!sh) return p;
  const program = JSON.stringify(sh.props.glsl ?? sh.props.wgsl ?? null);
  const h = [...program].reduce((a, c) => Math.imul(a ^ c.charCodeAt(0), 16777619), 2166136261) >>> 0;
  return { ...p, props: { ...p.props, name: `${p.props.name}~${h.toString(36)}` } };
}

/** one object and what hangs from it */
function walk(o: THREE.Object3D, path: string, w: Walk): Part[] {
  if (!o.visible || !o.layers.test(w.camera.layers)) return [];
  const name = o.name ? `${path}:${o.name}` : path;
  if ((o as THREE.LOD).isLOD) (o as THREE.LOD).update(w.camera);
  if ((o as THREE.Light).isLight) {
    w.world.push(...lightsOf(o as THREE.Light, w.shadows, name));
  }
  // a ClippingGroup (three/webgpu) clips what's inside it
  const group = o as unknown as { isClippingGroup?: boolean; enabled?: boolean; clippingPlanes?: THREE.Plane[]; clipIntersection?: boolean };
  const clips = group.isClippingGroup && group.enabled !== false && group.clippingPlanes?.length;
  if (clips) w.clips.push({ planes: group.clippingPlanes!, intersection: !!group.clipIntersection });
  const kids = o.children.flatMap((c, i) => walk(c, `${path}/${i}`, w));
  if (clips) w.clips.pop();
  const at = place(o);
  let own: Part[] = [];
  // troika's Text (drei's <Text>) before the meshes: beiming-raea draws its words itself (text.ts)
  if (isTroikaText(o)) own = textParts(o, name);
  else if ((o as THREE.BatchedMesh).isBatchedMesh) own = batchedParts(o as THREE.BatchedMesh, name, w);
  else if ((o as THREE.InstancedMesh).isInstancedMesh) own = instancedParts(o as THREE.InstancedMesh, name, w, {});
  else if ((o as THREE.Mesh).isMesh) own = meshParts(o as THREE.Mesh, name, w, {}).map(byProgram);
  else if ((o as THREE.Points).isPoints) return [...pointParts(o as THREE.Points, name, w, at), ...kids.length ? [{ type: "Group", props: { name: `${name}/`, ...at }, children: kids }] : []];
  else if ((o as THREE.Line).isLine) return [...lineParts(o as THREE.Line, name), ...kids.length ? [{ type: "Group", props: { name: `${name}/`, ...at }, children: kids }] : []];
  else if ((o as THREE.Sprite).isSprite) return [...spriteParts(o as THREE.Sprite, name, w), ...kids.length ? [{ type: "Group", props: { name: `${name}/`, ...at }, children: kids }] : []];
  // a mesh alone keeps its transform on itself; with children (or a group) the transform goes on a group around both
  if (own.length === 1 && !kids.length && own[0].type === "Mesh" && !(o as THREE.BatchedMesh).isBatchedMesh) return [{ ...own[0], props: { ...own[0].props, ...at } }];
  const inside = [...own, ...kids];
  return inside.length ? [{ type: "Group", props: { name: `${name}/`, ...at }, children: inside }] : [];
}

export interface Converted {
  parts: Part[];
  /** the scene's background colour, the page's behind the 3D */
  background?: string;
}

/** a scene (or one object three was asked to render alone: a full-screen quad) seen by `camera` as beiming-raea's parts, its
 *  objects' named under `root`: its lights (`world`) and what it draws. The screen's (convert) and a pass's into a
 *  render target (passes.ts) */
export function sceneParts(scene: THREE.Object3D, camera: THREE.Camera, gl: THREE.WebGLRenderer, height: number, root = "r3f", time = 0, delta = 0): { w: Walk; world: Part[]; drawn: Part[] } {
  scene.updateMatrixWorld();
  camera.updateMatrixWorld();
  if (camera.parent === null) camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  const isScene = (scene as THREE.Scene).isScene === true;
  const w: Walk = { camera, shadows: gl.shadowMap.enabled, world: [], height, scene: scene as THREE.Scene, time, delta, gl, clips: [] };
  let drawn = isScene ? scene.children.flatMap((c, i) => walk(c, `${root}/${i}`, w)) : walk(scene, `${root}/0`, w);
  // a scene moved, turned or scaled as a whole (rare, but three allows it)
  if (isScene && !scene.matrix.equals(new THREE.Matrix4()) && drawn.length) drawn = [{ type: "Group", props: { name: root, ...place(scene) }, children: drawn }];
  return { w, world: w.world, drawn };
}

/** R3F's scene, camera and renderer settings as beiming-raea's parts, this frame */
export function convert(scene: THREE.Scene, camera: THREE.Camera, gl: THREE.WebGLRenderer, height: number, time = 0, delta = 0): Converted {
  // an <EffectComposer>'s effects (post.ts): its frame is tone-mapped only by a ToneMapping effect in it, and three
  // draws the scene into its buffer, a ShaderMaterial's colour scene light there (shader.ts composing)
  const composer = composerEffects(scene);
  const { w, drawn } = composing(composer.found, () => sceneParts(scene, camera, gl, height, "r3f", time, delta));
  // a node material runs only under three's WebGPURenderer, so a scene with one is drawn by it (whatever gl stands in)
  let webgpu = (gl as { isWebGPURenderer?: boolean }).isWebGPURenderer === true;
  if (!webgpu) scene.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if ((Array.isArray(m) ? m : m ? [m] : []).some((x) => (x as { isNodeMaterial?: boolean }).isNodeMaterial)) webgpu = true;
  });
  const sky = skyOf(scene, gl, webgpu);
  const cam = cameraOf(camera);
  const fog = fogOf(scene.fog as THREE.Fog | THREE.FogExp2 | null);
  const post = composer.found ? postParts(composer.effects) : { parts: [] as Part[], tone: undefined };
  const tone = composer.found ? post.tone ?? { type: "ToneMapping", props: { mode: "none" } } : toneOf(gl);
  // what the app dispatched with gl.compute since the last frame, run before the cameras draw (tsl-compute.ts, R3F22)
  const computes = dispatchesOf(gl)?.part(time);
  // what the app drew into render targets itself this frame, drawn on the GPU before the screen (passes.ts, R3F23).
  // Under a composer beiming-raea draws as its own effects, only the passes whose pictures the frame reads (an effect's or a
  // compute's among them): the composer's own (the scene into its buffer, a bloom's mip chain) are beiming-raea's effects now,
  // and would draw the scene again
  const passes = passesOf(gl, composer.found ? [...sky.parts, ...post.parts, ...(computes ? [computes] : []), ...w.world, ...drawn] : undefined);
  // a scene with no ambient light has none in three; a beiming-raea camera that sees no AmbientLight keeps Bevy's default (80),
  // which lights every metal evenly where three leaves it black outside its highlights (docs/img2beiming-raea.feature IR2: the
  // earbuds' case 0.83 to 0.996). One of 0 sends the camera's ambient column; beiming-raea sums a camera's ambient lights and
  // takes no colour from a white one, so a composition's own AmbientLight beside the <R3F> is kept as it was
  const ambient: Part[] = w.world.some((p) => p.type === "AmbientLight") ? [] : [{ type: "AmbientLight", props: { name: "r3f/no-ambient", color: "#ffffff", intensity: 0 } }];
  return { parts: [...(cam ? [cam] : []), tone, ...(fog ? [fog] : []), ...sky.parts, ...post.parts, ...(computes ? [computes] : []), ...w.world, ...ambient, ...passes, ...drawn], background: sky.background };
}
