// three.js's lights, cameras, fog and environment as beiming-raea's parts, in world space (beiming-raea places a light and the camera
// by position and target, not inside a group). Intensities go through units.ts: a three light and the beiming-raea light it
// becomes put the same light on screen.
import * as THREE from "three";
import { toBeimingRaea, stopsOf } from "../units";
import type { Part, Props } from "./material";
import { srcOf } from "./texture";
import { LEFT_OUT, ROOM } from "./pmrem";

const hex = (c: THREE.Color) => "#" + c.getHexString();
const at = (o: THREE.Object3D) => o.getWorldPosition(new THREE.Vector3()).toArray() as [number, number, number];
/** a point one unit along the object's -z: where a camera, a light and an area light face (three's lookAt turns their
 * -z to the target; a camera's getWorldDirection already gives -z, a light's +z, so the axis is read directly) */
const ahead = (o: THREE.Object3D) => {
  const p = o.getWorldPosition(new THREE.Vector3());
  return p.add(new THREE.Vector3(0, 0, -1).applyQuaternion(o.getWorldQuaternion(new THREE.Quaternion()))).toArray() as [number, number, number];
};

const warned = new Set<string>();
const warnOnce = (k: string, why: string) => {
  if (warned.has(k)) return;
  warned.add(k);
  console.warn(`beiming-raea/r3f: ${k} ${why}`);
};

/** how far a three point light reaches (its `distance`, or where inverse-square falloff leaves under half a level of
 * 8-bit colour: beiming-raea's lights end at a range, three's with distance 0 never do) */
export const reachOf = (intensity: number, distance: number) => (distance > 0 ? distance : Math.max(20, Math.sqrt(intensity * 512)));

/** a light as beiming-raea's lights (a hemisphere light is two) */
export function lightsOf(l: THREE.Light, shadows: boolean, name: string): Part[] {
  const p = lightOf(l, shadows, name);
  return p === undefined ? [] : Array.isArray(p) ? p : [p];
}

/** a light as beiming-raea's, or undefined for one beiming-raea has no light for */
function lightOf(l: THREE.Light, shadows: boolean, name: string): Part | Part[] | undefined {
  const color = hex(l.color);
  const cast = shadows && l.castShadow;
  if ((l as THREE.DirectionalLight).isDirectionalLight) {
    const d = l as THREE.DirectionalLight;
    return { type: "DirectionalLight", props: { name, position: at(d), target: at(d.target), color, intensity: toBeimingRaea("DirectionalLight", d.intensity), castShadow: cast } };
  }
  if ((l as THREE.SpotLight).isSpotLight) {
    const s = l as THREE.SpotLight;
    if (s.decay !== 2) warnOnce("SpotLight decay", `${s.decay} falls off as the inverse square in beiming-raea (Bevy's lights are physical)`);
    return { type: "SpotLight", props: { name, position: at(s), target: at(s.target), color, intensity: toBeimingRaea("SpotLight", s.intensity), distance: reachOf(s.intensity, s.distance), angle: Math.min(Math.PI / 2, s.angle), penumbra: s.penumbra, castShadow: cast } };
  }
  if ((l as THREE.PointLight).isPointLight) {
    const p = l as THREE.PointLight;
    if (p.decay !== 2) warnOnce("PointLight decay", `${p.decay} falls off as the inverse square in beiming-raea (Bevy's lights are physical)`);
    return { type: "PointLight", props: { name, position: at(p), color, intensity: toBeimingRaea("PointLight", p.intensity), distance: reachOf(p.intensity, p.distance), castShadow: cast } };
  }
  if ((l as THREE.RectAreaLight).isRectAreaLight) {
    const r = l as THREE.RectAreaLight;
    const s = r.getWorldScale(new THREE.Vector3());
    const width = r.width * Math.abs(s.x), height = r.height * Math.abs(s.y);
    return { type: "RectAreaLight", props: { position: at(r), target: ahead(r), width, height, color, intensity: toBeimingRaea("RectAreaLight", r.intensity, width * height) } };
  }
  if ((l as THREE.HemisphereLight).isHemisphereLight) {
    // three lights a surface with mix(ground, sky, (1 + n.up) / 2): their average from everywhere, plus half their
    // difference as a light from straight up (or down, when the ground is the brighter). Exact for surfaces facing that
    // light or sideways; one facing away gets the average where three gives it less.
    const h = l as THREE.HemisphereLight;
    warnOnce("HemisphereLight", "is lit as an ambient light of its colours' average and a light from above of half their difference (exact but for surfaces facing away from it)");
    const avg = h.color.clone().lerp(h.groundColor, 0.5);
    const lum = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    const up = lum(h.color) >= lum(h.groundColor);
    const [hi, lo] = up ? [h.color, h.groundColor] : [h.groundColor, h.color];
    const d = new THREE.Color(Math.max(0, hi.r - lo.r) / 2, Math.max(0, hi.g - lo.g) / 2, Math.max(0, hi.b - lo.b) / 2);
    const m = Math.max(d.r, d.g, d.b);
    const amb: Part = { type: "AmbientLight", props: { name, color: hex(avg), intensity: toBeimingRaea("AmbientLight", h.intensity) } };
    if (m < 1e-4) return amb;
    // three's hemisphere axis is the light's own up (its position, normalised, as three reads it)
    const axis = h.getWorldPosition(new THREE.Vector3()).normalize();
    if (axis.lengthSq() === 0) axis.set(0, 1, 0);
    if (!up) axis.negate();
    const dir: Part = { type: "DirectionalLight", props: { name: `${name}~sky`, position: axis.toArray(), target: [0, 0, 0], color: hex(new THREE.Color(d.r / m, d.g / m, d.b / m)), intensity: toBeimingRaea("DirectionalLight", h.intensity * m) } };
    return [amb, dir];
  }
  if ((l as THREE.LightProbe).isLightProbe) {
    // three lights a surface by the probe's irradiance at its normal (shGetIrradianceAt): the constant band gives
    // 0.886227 c0 from every way, the linear band 1.023328 (c3, c1, c2) . n. As the hemisphere light above: an ambient
    // light of the first and a directional light along the second, exact for surfaces facing it or sideways (the
    // quadratic band, a probe's finer shading, is left out)
    const p = l as THREE.LightProbe;
    const [c0, c1, c2, c3] = p.sh.coefficients;
    const a = c0.clone().multiplyScalar(0.886227 * p.intensity);
    const ch = (k: "x" | "y" | "z") => new THREE.Vector3(c3[k], c1[k], c2[k]).multiplyScalar(1.023328 * p.intensity);
    const [br, bg, bb] = [ch("x"), ch("y"), ch("z")];
    const axis = br.clone().multiplyScalar(0.2126).add(bg.clone().multiplyScalar(0.7152)).add(bb.clone().multiplyScalar(0.0722));
    const m = Math.max(a.x, a.y, a.z, 1e-6);
    const amb: Part = { type: "AmbientLight", props: { name, color: hex(new THREE.Color(a.x / m, a.y / m, a.z / m)), intensity: toBeimingRaea("AmbientLight", m) } };
    if (p.sh.coefficients.slice(4).some((c) => c.lengthSq() > 1e-8)) warnOnce("LightProbe", "is lit by its first two bands (an ambient light and a light along its linear band): its finer shading is left out");
    if (axis.lengthSq() < 1e-10) return amb;
    axis.normalize();
    const d = new THREE.Color(Math.max(0, br.dot(axis)), Math.max(0, bg.dot(axis)), Math.max(0, bb.dot(axis)));
    const dm = Math.max(d.r, d.g, d.b);
    if (dm < 1e-5) return amb;
    const dir: Part = { type: "DirectionalLight", props: { name: `${name}~band`, position: axis.toArray(), target: [0, 0, 0], color: hex(new THREE.Color(d.r / dm, d.g / dm, d.b / dm)), intensity: toBeimingRaea("DirectionalLight", dm) } };
    return [amb, dir];
  }
  if ((l as THREE.AmbientLight).isAmbientLight) return { type: "AmbientLight", props: { name, color, intensity: toBeimingRaea("AmbientLight", l.intensity) } };
  return undefined;
}

/** the camera R3F draws with, as beiming-raea's */
export function cameraOf(c: THREE.Camera): Part | undefined {
  c.updateMatrixWorld();
  const position = at(c);
  const lookAt = ahead(c);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(c.getWorldQuaternion(new THREE.Quaternion())).toArray() as [number, number, number];
  if ((c as THREE.PerspectiveCamera).isPerspectiveCamera) {
    const p = c as THREE.PerspectiveCamera;
    // zoom narrows the field of view as three's projection does
    const fov = (2 * Math.atan(Math.tan((p.fov * Math.PI) / 360) / p.zoom) * 180) / Math.PI;
    const props: Props = { position, lookAt, up, fov, near: p.near, far: p.far };
    if (p.view?.enabled) props.view = { width: p.view.fullWidth, height: p.view.fullHeight, x: p.view.offsetX, y: p.view.offsetY };
    return { type: "PerspectiveCamera", props };
  }
  if ((c as THREE.OrthographicCamera).isOrthographicCamera) {
    const o = c as THREE.OrthographicCamera;
    return { type: "OrthographicCamera", props: { position, lookAt, up, height: (o.top - o.bottom) / o.zoom, near: o.near, far: o.far } };
  }
  return undefined;
}

/** three's fog as beiming-raea's */
export function fogOf(f: THREE.Fog | THREE.FogExp2 | null): Part | undefined {
  if (!f) return undefined;
  if ((f as THREE.FogExp2).isFogExp2) return { type: "Fog", props: { color: hex(f.color), density: (f as THREE.FogExp2).density } };
  const l = f as THREE.Fog;
  return { type: "Fog", props: { color: hex(l.color), near: l.near, far: l.far } };
}

/** three's own tone curve on a linear colour (ToneMappingFunctions), undefined for one not written here */
function threeTone(c: THREE.Color, mode: THREE.ToneMapping, exposure: number): THREE.Color | undefined {
  const [r, g, b] = [c.r * exposure, c.g * exposure, c.b * exposure];
  if (mode === THREE.NoToneMapping) return c.clone();
  if (mode === THREE.LinearToneMapping) return new THREE.Color(Math.min(r, 1), Math.min(g, 1), Math.min(b, 1));
  if (mode === THREE.ReinhardToneMapping) return new THREE.Color(r / (1 + r), g / (1 + g), b / (1 + b));
  if (mode !== THREE.ACESFilmicToneMapping) return undefined;
  const k = 1 / 0.6;
  const [x, y, z] = [r * k, g * k, b * k];
  const i = [0.59719 * x + 0.35458 * y + 0.04823 * z, 0.076 * x + 0.90834 * y + 0.01566 * z, 0.0284 * x + 0.13383 * y + 0.83777 * z];
  const f = i.map((v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081));
  const o = [1.60475 * f[0] - 0.53108 * f[1] - 0.07367 * f[2], -0.10208 * f[0] + 1.10813 * f[1] - 0.00605 * f[2], -0.00327 * f[0] - 0.07276 * f[1] + 1.07602 * f[2]];
  const clamp = (v: number) => Math.min(Math.max(v, 0), 1);
  return new THREE.Color(clamp(o[0]), clamp(o[1]), clamp(o[2]));
}

const PANORAMA = /\.(hdr|exr|png|jpe?g)(\?.*)?$/i;

/** the scene's environment (and a panorama behind it) as beiming-raea's <Environment>, or the background colour */
export function skyOf(scene: THREE.Scene, gl?: THREE.WebGLRenderer, webgpu = false): { parts: Part[]; background?: string } {
  const parts: Part[] = [];
  let background: string | undefined;
  const bg = scene.background;
  if (bg instanceof THREE.Color) {
    // three's WebGPURenderer draws the clear colour through its tone mapping (WebGLRenderer doesn't): the page shows
    // the colour it ends as
    const toned = webgpu && gl ? threeTone(bg, gl.toneMapping, gl.toneMappingExposure) : undefined;
    if (webgpu && !toned) warnOnce("scene.background", "is tone-mapped by three's WebGPURenderer with a curve beiming-raea doesn't copy for it: drawn as given");
    background = hex(toned ?? bg);
  }
  // three's RoomEnvironment through PMREMGenerator.fromScene (pmrem.ts): beiming-raea's <Environment room>, the same room
  const room = (t: unknown) => (t instanceof THREE.Texture && typeof t.userData?.[ROOM] === "number" ? (t.userData[ROOM] as number) : undefined);
  const envRoom = room(scene.environment), skyRoom = room(bg);
  const env = envRoom === undefined ? srcOf(scene.environment) : undefined;
  const sky = bg instanceof THREE.Texture && skyRoom === undefined ? srcOf(bg) : undefined;
  // three's PMREMGenerator making one from another scene or a cube map (pmrem.ts): said as that, not as a missing file
  const by = scene.environment?.userData?.[LEFT_OUT];
  if (scene.environment && typeof by === "string" && !env) warnOnce("scene.environment", `made by three's ${by}, which renders on the GPU and beiming-raea doesn't make yet: the scene is drawn without it (use a panorama: <Environment preset> or PMREMGenerator.fromEquirectangular of an .hdr; PMREMGenerator.fromScene of three's RoomEnvironment is made)`);
  else if (scene.environment && envRoom === undefined && !(env && PANORAMA.test(env))) warnOnce("scene.environment", "isn't a panorama file beiming-raea can load (.hdr, .exr, .png, .jpg): left out");
  if (bg instanceof THREE.Texture && skyRoom === undefined && !(sky && PANORAMA.test(sky))) warnOnce("scene.background", "texture isn't a panorama file beiming-raea can load: left out");
  const rotation = scene.environmentRotation?.y ?? 0;
  if (envRoom !== undefined) {
    const props: Props = { room: true, blur: envRoom, intensity: scene.environmentIntensity, rotation };
    if (skyRoom === envRoom) Object.assign(props, { background: true, backgroundIntensity: scene.backgroundIntensity });
    parts.push({ type: "Environment", props });
  } else if (skyRoom !== undefined) {
    // the room behind the scene, lighting nothing
    parts.push({ type: "Environment", props: { room: true, blur: skyRoom, intensity: 0, rotation: scene.backgroundRotation?.y ?? 0, background: true, backgroundIntensity: scene.backgroundIntensity } });
  } else if (env && PANORAMA.test(env)) {
    const props: Props = { src: env, intensity: scene.environmentIntensity, rotation };
    if (sky === env) Object.assign(props, { background: true, backgroundIntensity: scene.backgroundIntensity });
    parts.push({ type: "Environment", props });
  } else if (sky && PANORAMA.test(sky)) {
    // a panorama behind the scene that doesn't light it
    parts.push({ type: "Environment", props: { src: sky, intensity: 0, rotation: scene.backgroundRotation?.y ?? 0, background: true, backgroundIntensity: scene.backgroundIntensity } });
  }
  return { parts, background };
}

/** a tone mapping and the stops three scales every pixel by before its curve, as beiming-raea's: the stops are a <Grade>'s
 *  exposure (Bevy's colour grading, all pixels), not <ToneMapping exposure>, the camera's, which lights only what lights
 *  shade (under ACES an unlit colour, a sprite, a line, a basic material was 0.74 stops dark); the two in a fragment */
export function toneParts(mode: string, stops: number): Part {
  const tone: Part = { type: "ToneMapping", props: { mode } };
  if (stops === 0) return tone;
  return { type: "Fragment", props: {}, children: [tone, { type: "Grade", props: { exposure: stops } }] };
}

/** three's renderer settings (R3F sets them from <Canvas flat linear>) as beiming-raea's tone mapping */
export function toneOf(gl: THREE.WebGLRenderer): Part {
  const modes: Record<number, string> = { [THREE.ACESFilmicToneMapping]: "aces", [THREE.AgXToneMapping]: "agx", [THREE.NeutralToneMapping]: "neutral", [THREE.ReinhardToneMapping]: "reinhard", [THREE.CineonToneMapping]: "aces", [THREE.LinearToneMapping]: "none", [THREE.NoToneMapping]: "none" };
  const mode = modes[gl.toneMapping] ?? "none";
  // three's ACES scales its input by 1/0.6 where Bevy's ACESFitted doesn't; with no curve, three ignores the exposure
  const stops = mode === "none" ? 0 : stopsOf(gl.toneMappingExposure / (gl.toneMapping === THREE.ACESFilmicToneMapping ? 0.6 : 1));
  return toneParts(mode, stops);
}
