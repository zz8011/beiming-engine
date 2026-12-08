// Bevy's uniform blocks filled from the scene (docs/playables.feature PA11), as Bevy's render world fills them:
// bevy_render's prepare_view_uniforms (the view), bevy_pbr's prepare_lights (lights, clustered lights, the light
// cluster's lists), MeshUniform::new (each mesh) and StandardMaterial's as_bind_group_shader_type (each material).
// The scene is beiming-raea's three.js scene graph (scene.ts); its lights are back in Bevy's units through units.ts, and its
// colours are linear already (three's working space is linear sRGB, Bevy's LinearRgba).
import * as THREE from "three";
import { AMBIENT, LUMENS, LUX, toBeimingRaea } from "@beiming-raea/r3f/units";
import type { Block } from "./block";

/** Bevy's default camera exposure, EV100 9.7 (Exposure::default) */
export const EXPOSURE = 1 / (1.2 * 2 ** 9.7);

const MAX_DIRECTIONAL = 10; // the programs' MAX_DIRECTIONAL_LIGHTS
const MAX_CLUSTERED = 204; // the clustered lights' array in a uniform block
const SQRT_2 = Math.SQRT2;

/** Bevy's matrices for a three.js camera: clip_from_view as Bevy makes it (reverse Z; a perspective one with no far
 * plane), from three's projection's own terms so its zoom and view offset carry */
export function clipFromView(cam: THREE.Camera): THREE.Matrix4 {
  const p = cam.projectionMatrix.elements;
  const m = new THREE.Matrix4();
  if (cam instanceof THREE.OrthographicCamera) {
    const r = 1 / (cam.far - cam.near);
    // glam's orthographic_rh(left, right, bottom, top, far, near): Bevy swaps near and far for reverse Z
    m.set(p[0], 0, 0, p[12], 0, p[5], 0, p[13], 0, 0, r, cam.far * r, 0, 0, 0, 1);
  } else {
    const near = (cam as THREE.PerspectiveCamera).near ?? 0.1;
    // perspective_infinite_reverse_rh, with three's x and y terms
    m.set(p[0], 0, p[8], 0, 0, p[5], p[9], 0, 0, 0, 0, near, 0, 0, -1, 0);
  }
  return m;
}

/** The View block for a camera on a viewport of `width` x `height` pixels */
export function fillView(b: Block, cam: THREE.Camera, width: number, height: number, frame: number, clip?: THREE.Matrix4) {
  const clipFromViewM = clip ?? clipFromView(cam);
  const worldFromView = cam.matrixWorld.clone();
  const viewFromWorld = worldFromView.clone().invert();
  const viewFromClip = clipFromViewM.clone().invert();
  const clipFromWorld = clipFromViewM.clone().multiply(viewFromWorld);
  b.f("clip_from_world", clipFromWorld.elements);
  b.f("unjittered_clip_from_world", clipFromWorld.elements);
  b.f("world_from_clip", worldFromView.clone().multiply(viewFromClip).elements);
  b.f("world_from_view", worldFromView.elements);
  b.f("view_from_world", viewFromWorld.elements);
  b.f("clip_from_view", clipFromViewM.elements);
  b.f("view_from_clip", viewFromClip.elements);
  const at = new THREE.Vector3().setFromMatrixPosition(worldFromView);
  b.f("world_position", [at.x, at.y, at.z]);
  b.f("lod_view_world_position", [at.x, at.y, at.z]);
  b.f("exposure", EXPOSURE);
  b.f("viewport", [0, 0, width, height]);
  b.f("main_pass_viewport", [0, 0, width, height]);
  // ColorGrading::default (it acts only where the tone curve is in this pass; the tone curve is the frame pass's)
  b.f("color_grading.balance", [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  for (const k of ["saturation", "contrast", "gamma", "gain"]) b.f(`color_grading.${k}`, [1, 1, 1]);
  b.f("color_grading.midtone_range", [0.2, 0.7]);
  b.f("color_grading.post_saturation", 1);
  b.u("frame_count", frame);
}

/** A three.js light's colour in Bevy's LinearRgba */
const rgb = (c: THREE.Color, k: number) => [c.r * k, c.g * k, c.b * k, 1];

/** The scene's lights, found by walking it */
export type Lights = {
  ambient: THREE.Color | null;
  directional: THREE.DirectionalLight[];
  points: THREE.PointLight[];
  spots: THREE.SpotLight[];
};

/** The one shadow cascade (WebGL2 has room for one, as Bevy on WebGL2 does) */
export type Cascade = { clipFromWorld: THREE.Matrix4; texel: number };

/** The light's world rotation as Bevy's looking_to gives it: -Z along the light, +Z back toward it */
function worldFromLight(toLight: THREE.Vector3): THREE.Matrix4 {
  const z = toLight.clone().normalize();
  const up = Math.abs(z.y) > 0.9999 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  const x = new THREE.Vector3().crossVectors(up, z).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Matrix4().makeBasis(x, y, z);
}

/** Where a directional light shines from: its position less its target's */
export function toLight(l: THREE.DirectionalLight | THREE.SpotLight): THREE.Vector3 {
  const from = new THREE.Vector3().setFromMatrixPosition(l.matrixWorld);
  const to = new THREE.Vector3().setFromMatrixPosition(l.target.matrixWorld);
  const d = from.sub(to);
  return d.lengthSq() > 0 ? d.normalize() : new THREE.Vector3(0, 1, 0);
}

/** One cascade as bevy_light's calculate_cascade makes it, fitted to what casts and catches shadow: the scene's
 * bounds, narrowed (across the light) to what the camera sees of them, as Bevy's cascades cover the view */
export function cascade(toward: THREE.Vector3, bounds: THREE.Box3, cam: THREE.Camera, size: number): Cascade | null {
  if (bounds.isEmpty()) return null;
  const wfl = worldFromLight(toward);
  const lfw = wfl.clone().transpose();
  const box = new THREE.Box3();
  const p = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    p.set(i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y, i & 4 ? bounds.max.z : bounds.min.z);
    box.expandByPoint(p.applyMatrix4(lfw));
  }
  // what the camera sees, as far as the scene reaches from it: its frustum's corners in the light's space
  const eye = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
  const reach = Math.max(1, Math.sqrt(Math.max(bounds.distanceToPoint(eye) ** 2, ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => eye.distanceToSquared(new THREE.Vector3(i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y, i & 4 ? bounds.max.z : bounds.min.z))))));
  const seen = new THREE.Box3();
  const lfc = lfw.clone().multiply(cam.matrixWorld);
  const inv = cam.projectionMatrixInverse;
  for (let i = 0; i < 8; i++) {
    // three's NDC corner, at the near plane or at `reach` along the view
    p.set(i & 1 ? 1 : -1, i & 2 ? 1 : -1, -1).applyMatrix4(inv);
    if (i & 4) {
      if (cam instanceof THREE.OrthographicCamera) p.z = -reach;
      else p.multiplyScalar(reach / Math.max(1e-6, -p.z));
    }
    seen.expandByPoint(p.applyMatrix4(lfc));
  }
  const min = new THREE.Vector2(Math.max(box.min.x, seen.min.x), Math.max(box.min.y, seen.min.y));
  const max = new THREE.Vector2(Math.min(box.max.x, seen.max.x), Math.min(box.max.y, seen.max.y));
  if (min.x >= max.x || min.y >= max.y) return null;
  const margin = 0.02 * Math.max(max.x - min.x, max.y - min.y) + 0.05;
  const diameter = Math.max(max.x - min.x, max.y - min.y) + 2 * margin;
  const texel = diameter / size;
  const near = new THREE.Vector3(
    Math.floor((0.5 * (min.x + max.x)) / texel) * texel,
    Math.floor((0.5 * (min.y + max.y)) / texel) * texel,
    box.max.z + margin,
  );
  const cascadeFromWorld = lfw.clone().setPosition(-near.x, -near.y, -near.z);
  const r = 1 / (near.z - (box.min.z - margin));
  const clipFromCascade = new THREE.Matrix4().set(2 / diameter, 0, 0, 0, 0, 2 / diameter, 0, 0, 0, 0, r, 1, 0, 0, 0, 1);
  return { clipFromWorld: clipFromCascade.multiply(cascadeFromWorld), texel };
}

/** The Lights block, the clustered lights and the one cluster's lists, as prepare_lights fills them for a 1x1x1
 * cluster grid: every point and spot light in the one cluster */
export function fillLights(lights: Block, clustered: Block, offsets: Block, lists: Block, l: Lights, shadow: { light: THREE.DirectionalLight; cascade: Cascade } | null, width: number, height: number) {
  const ambient = l.ambient ?? new THREE.Color(1, 1, 1).multiplyScalar(80);
  lights.f("ambient_color", [ambient.r, ambient.g, ambient.b, 1]);
  const dirs = l.directional.slice(0, MAX_DIRECTIONAL);
  dirs.forEach((d, i) => {
    const lux = toBeimingRaea("DirectionalLight", d.intensity) * LUX;
    lights.f("directional_lights.color", rgb(d.color, lux), 0, i);
    const t = toLight(d);
    lights.f("directional_lights.direction_to_light", [t.x, t.y, t.z], 0, i);
    const casts = shadow?.light === d;
    lights.u("directional_lights.flags", casts ? 1 : 0, 0, i); // SHADOW_MAPS_ENABLED
    lights.f("directional_lights.shadow_depth_bias", 0.02, 0, i);
    lights.f("directional_lights.shadow_normal_bias", 1.8 * SQRT_2, 0, i);
    lights.u("directional_lights.num_cascades", casts ? 1 : 0, 0, i);
    lights.f("directional_lights.cascades_overlap_proportion", 0.3, 0, i);
    lights.u("directional_lights.depth_texture_base_index", 0, 0, i);
    lights.u("directional_lights.decal_index", 0xffffffff, 0, i);
    lights.f("directional_lights.sun_disk_angular_size", 0.00930842, 0, i);
    lights.f("directional_lights.sun_disk_intensity", 1, 0, i);
    if (casts && shadow) {
      lights.f("directional_lights.cascades.clip_from_world", shadow.cascade.clipFromWorld.elements, 0, i, 0);
      lights.f("directional_lights.cascades.texel_size", shadow.cascade.texel, 0, i, 0);
      lights.f("directional_lights.cascades.far_bound", 1e9, 0, i, 0);
    }
  });
  const points = l.points.slice(0, MAX_CLUSTERED);
  const spots = l.spots.slice(0, MAX_CLUSTERED - points.length);
  const p = new THREE.Vector3();
  const put = (k: number, light: THREE.PointLight | THREE.SpotLight, lumens: number) => {
    const range = light.distance > 0 ? light.distance : 1000;
    const c = rgb(light.color, lumens / (4 * Math.PI));
    clustered.f("data.color_inverse_square_range", [c[0], c[1], c[2], 1 / (range * range)], 0, k);
    p.setFromMatrixPosition(light.matrixWorld);
    clustered.f("data.position_radius", [p.x, p.y, p.z, 0], 0, k);
    clustered.f("data.shadow_depth_bias", 0.08, 0, k);
    clustered.f("data.shadow_normal_bias", 0.6, 0, k);
    clustered.f("data.shadow_map_near_z", 0.1, 0, k);
    clustered.u("data.decal_index", 0xffffffff, 0, k);
    clustered.f("data.range", range, 0, k);
  };
  points.forEach((pl, k) => put(k, pl, toBeimingRaea("PointLight", pl.intensity) * LUMENS));
  spots.forEach((s, j) => {
    const k = points.length + j;
    put(k, s, toBeimingRaea("SpotLight", s.intensity) * LUMENS);
    const dir = toLight(s).negate();
    const outer = s.angle;
    const inner = outer * (1 - s.penumbra);
    const scale = 1 / Math.max(Math.cos(inner) - Math.cos(outer), 1e-4);
    clustered.f("data.light_custom_data", [dir.x, dir.z, scale, -Math.cos(outer) * scale], 0, k);
    clustered.u("data.flags", (1 << 5) | (dir.y < 0 ? 1 << 1 : 0), 0, k); // SPOT_LIGHT, SPOT_LIGHT_Y_NEGATIVE
    clustered.f("data.spot_light_tan_angle", Math.tan(outer), 0, k);
  });
  // the one cluster: its lights from offset 0, its point lights then its spot lights (9 bits a count), and their
  // indices four to a u32 (clustered_forward.wesl's WebGL2 unpacking)
  offsets.u32[offsets.at("data") >> 2] = (points.length << 9) | spots.length;
  for (let k = 0; k < points.length + spots.length; k++) lists.u32[(lists.at("data", 0, k >> 4) >> 2) + ((k >> 2) & 3)] |= k << (8 * (k & 3));
  lights.u("cluster_dimensions", 1);
  lights.u32[(lights.at("cluster_dimensions") >> 2) + 1] = 1;
  lights.u32[(lights.at("cluster_dimensions") >> 2) + 2] = 1;
  lights.u32[(lights.at("cluster_dimensions") >> 2) + 3] = 1;
  lights.f("cluster_factors", [1 / width, 1 / height, 0, 0]);
  lights.u("n_directional_lights", dirs.length);
  lights.i("spot_light_shadowmap_offset", (shadow ? 1 : 0) - points.length);
  lights.u("ambient_light_flags", 1); // AFFECTS_LIGHTMAPPED_MESHES
  lights.u("n_rect_lights", 0);
}

/** One mesh's MeshUniform in its batch's slot */
export function fillMesh(b: Block, copy: number, slot: number, world: THREE.Matrix4, receives: boolean) {
  const e = world.elements;
  // world_from_local as Affine3::to_transpose: the affine's three rows, its translation in each w
  const rows = [e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]];
  b.f("world_from_local", rows, copy, slot);
  b.f("previous_world_from_local", rows, copy, slot);
  // inverse_transpose_3x3, packed into a mat2x4 and an f32
  const n = new THREE.Matrix3().getNormalMatrix(world).elements;
  b.f("local_from_world_transpose_a", [n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7]], copy, slot);
  b.f("local_from_world_transpose_b", n[8], copy, slot);
  // no LOD (u16::MAX), SHADOW_RECEIVER, SIGN_DETERMINANT_MODEL_3X3
  b.u("flags", 0xffff | (receives ? 1 << 29 : 0) | (world.determinant() > 0 ? 1 << 31 : 0), copy, slot);
  b.u("current_skin_index", 0xffffffff, copy, slot);
  b.u("material_and_lightmap_bind_group_slot", 0xffff << 16, copy, slot);
  b.u("morph_descriptor_index", 0xffffffff, copy, slot);
}

/** What a material draws with: its block's flags say which pictures it samples */
export type Surface = {
  map?: THREE.Texture | null;
  emissiveMap?: THREE.Texture | null;
  mrMap?: THREE.Texture | null;
  aoMap?: THREE.Texture | null;
  blend: boolean;
  doubleSided: boolean;
};

type AnyMaterial = THREE.Material & Partial<THREE.MeshPhysicalMaterial> & { color?: THREE.Color; map?: THREE.Texture | null };

/** One material's StandardMaterialUniform, from a three.js material beiming-raea's host made (materials.ts), times an
 * instance's colour */
export function fillMaterial(b: Block, copy: number, material: THREE.Material, tint: THREE.Color | null, warn: (why: string) => void): Surface {
  const m = material as AnyMaterial;
  const c = m.color ?? new THREE.Color(1, 1, 1);
  const t = tint ?? { r: 1, g: 1, b: 1 };
  b.f("base_color", [c.r * t.r, c.g * t.g, c.b * t.b, m.opacity], copy);
  const unlit = m instanceof THREE.MeshBasicMaterial;
  const e = m.emissive;
  const k = m.emissiveIntensity ?? 1;
  // a StandardMaterial's emissive in nits, its exposure weight 0 (it skips the camera's exposure, as natively)
  if (e) b.f("emissive", [e.r * k, e.g * k, e.b * k, 0], copy);
  b.f("attenuation_color", [1, 1, 1, 1], copy);
  const map = m.map ?? null;
  const uv = map ? (map.matrixAutoUpdate && map.updateMatrix(), map.matrix.elements) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  b.f("uv_transform", [uv[0], uv[1], uv[2], 0, uv[3], uv[4], uv[5], 0, uv[6], uv[7], uv[8], 0], copy);
  // Bevy's reflectance 0.5 is three's specularIntensity 1 (materials.ts), tinted by the specular colour
  const r = 0.5 * (m.specularIntensity ?? 1);
  const st = m.specularColor ?? { r: 1, g: 1, b: 1 };
  b.f("reflectance", [st.r * r, st.g * r, st.b * r], copy);
  b.f("perceptual_roughness", m.roughness ?? 0.5, copy);
  b.f("metallic", m.metalness ?? 0, copy);
  b.f("ior", m.ior ?? 1.5, copy);
  b.f("attenuation_distance", Infinity, copy);
  b.f("clearcoat", m.clearcoat ?? 0, copy);
  b.f("clearcoat_perceptual_roughness", m.clearcoatRoughness ?? 0.5, copy);
  b.f("anisotropy_rotation", [1, 0], copy);
  b.f("parallax_depth_scale", 0.1, copy);
  b.f("max_parallax_layer_count", 16, copy);
  b.f("lightmap_exposure", 1, copy);
  b.u("max_relief_mapping_search_steps", 5, copy);
  b.u("deferred_lighting_pass_id", 1, copy);
  if ((m.transmission ?? 0) > 0) warn("transmission isn't drawn in a playable yet");
  if (m.normalMap) warn("a normal map isn't drawn in a playable yet");
  if ((m as { vertexColors?: boolean }).vertexColors) warn("vertex colours aren't drawn in a playable yet");
  const s: Surface = { map, emissiveMap: m.emissiveMap, aoMap: m.aoMap, blend: false, doubleSided: m.side === THREE.DoubleSide };
  if (m.roughnessMap || m.metalnessMap) {
    if (!m.roughnessMap || m.roughnessMap === m.metalnessMap) s.mrMap = m.roughnessMap ?? m.metalnessMap;
    else warn("separate roughness and metalness maps aren't drawn in a playable yet (one metallic-roughness map is)");
  }
  let flags = 1 << 8; // FOG_ENABLED
  if (s.map) flags |= 1 << 0;
  if (s.emissiveMap) flags |= 1 << 1;
  if (s.mrMap) flags |= 1 << 2;
  if (s.aoMap) flags |= 1 << 3;
  if (s.doubleSided) flags |= 1 << 4;
  if (unlit) flags |= 1 << 5;
  let cutoff = 0.5;
  if (m.alphaTest > 0) {
    flags |= 1 << 29; // ALPHA_MODE_MASK
    cutoff = m.alphaTest;
  } else if (m.transparent && (m.opacity < 1 || !!map)) {
    flags |= 2 << 29; // ALPHA_MODE_BLEND
    s.blend = true;
  }
  b.u("flags", flags, copy);
  b.f("alpha_cutoff", cutoff, copy);
  return s;
}

/** The ambient light's colour times its brightness in cd/m² (a hemisphere light is drawn as the ambient between its
 * two colours) */
export function ambientOf(l: THREE.AmbientLight | THREE.HemisphereLight, had: THREE.Color | null): THREE.Color {
  const nits = toBeimingRaea("AmbientLight", l.intensity) * AMBIENT;
  const c = l instanceof THREE.HemisphereLight ? l.color.clone().lerp(l.groundColor, 0.5) : l.color.clone();
  return (had ?? new THREE.Color(0, 0, 0)).add(c.multiplyScalar(nits));
}

/** Bevy's distance fog (prepare_fog's GpuFog) from the scene's, as the native engine makes it from a Fog part: a
 * density makes it exponential, else linear from near to far; none is mode 0, which the shader passes over */
export function fillFog(b: Block, fog: THREE.Fog | THREE.FogExp2 | null) {
  if (!fog) return;
  const c = fog.color;
  b.f("base_color", [c.r, c.g, c.b, 1]);
  b.f("directional_light_color", [0, 0, 0, 0]);
  b.f("directional_light_exponent", 8);
  if (fog instanceof THREE.FogExp2) {
    b.f("be", [fog.density, 0, 0]);
    b.u("mode", 2);
  } else {
    b.f("be", [fog.near, fog.far, 0]);
    b.u("mode", 1);
  }
}
