// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { SceneDslError, validateSceneIr } from './ir-validator.mjs';

const clampByte = (n) => Math.max(0, Math.min(255, Math.round(n)));
const esc = (s) => JSON.stringify(String(s));
const fmt = (n) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new SceneDslError('TSL_NUMBER', `Non-finite value: ${String(n)}`);
  return String(Number((n === 0 ? 0 : n).toFixed(6)));
};
const fmtVec3 = ([x, y, z]) => `vec3(${fmt(x)}, ${fmt(y)}, ${fmt(z)})`;

export function kelvinToHex(kelvin) {
  if (typeof kelvin !== 'number' || !Number.isFinite(kelvin)) throw new SceneDslError('TSL_KELVIN', 'Kelvin must be finite');
  const t = Math.max(1000, Math.min(40000, kelvin)) / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return `#${[r, g, b].map((c) => clampByte(c).toString(16).padStart(2, '0')).join('')}`;
}

export function compileSceneToTsl(ir) {
  validateSceneIr(ir);
  const { space_lighting: sl, hero_character: hc, water_caustics: wc, kun_volume_ribbons: kr } = ir;
  const exprs = Object.keys(hc.gnm_expressions).sort().map((k) => `    ${esc(k)}: uniform(float(${fmt(hc.gnm_expressions[k])})),`).join('\n');
  const lights = sl.key_lights.map((l) => `    { id: ${esc(l.id)}, colorHex: ${esc(l.color_hex)}, intensity: uniform(float(${fmt(l.intensity)})), position: uniform(${fmtVec3(l.position)}) },`).join('\n');
  const targets = wc.receive_mask_targets.map(esc).join(', ');
  const splines = kr.spline_points.map((p) => `    ${fmtVec3(p)},`).join('\n');

  return `// Generated deterministically by @beiming/scene-dsl for Three.js r188 (WebGPU + TSL).
import * as THREE from 'three/webgpu';
import { color, float, uniform, vec3, Fn } from 'three/tsl';

// BEGIN:space_lighting
export function buildSpaceLighting(scene) {
  const group = new THREE.Group(); group.name = 'space_lighting';
  const exposure = uniform(float(${fmt(sl.exposure)})), ambientKelvin = uniform(float(${fmt(sl.ambient_kelvin)}));
  const ambientColor = uniform(color(${esc(kelvinToHex(sl.ambient_kelvin))}));
  const fogColor = uniform(color(${esc(sl.fog.color_hex)})), fogDensity = uniform(float(${fmt(sl.fog.density)}));
  const keyLights = [\n${lights}\n  ];
  for (const cfg of keyLights) {
    const light = new THREE.DirectionalLight(cfg.colorHex, cfg.intensity.value);
    light.name = cfg.id;
    light.position.set(cfg.position.value.x, cfg.position.value.y, cfg.position.value.z);
    group.add(light);
  }
  const giLightmapUri = ${esc(sl.gi_lightmap_uri)};
  scene.fog = new THREE.FogExp2(${esc(sl.fog.color_hex)}, ${fmt(sl.fog.density)});
  scene.add(group);
  return { group, giLightmapUri, uniforms: { exposure, ambientKelvin, ambientColor, fogColor, fogDensity }, keyLights };
}
// END:space_lighting

// BEGIN:hero_character
export function buildHeroCharacter(scene) {
  const group = new THREE.Group(); group.name = 'hero_character';
  const glbUri = ${esc(hc.glb_uri)}, breathingHz = uniform(float(${fmt(hc.breathing_hz)})), gazeTarget = uniform(${fmtVec3(hc.gaze_target)});
  const gnmExpressions = {\n${exprs}\n  };
  const scatterColor = uniform(color(${esc(hc.sss_skin.scatter_color_hex)}));
  const thickness = uniform(float(${fmt(hc.sss_skin.thickness)})), subsurfaceScale = uniform(float(${fmt(hc.sss_skin.subsurface_scale)}));
  const material = new THREE.MeshSSSNodeMaterial();
  const sssNode = Fn(() => scatterColor.mul(thickness).mul(subsurfaceScale));
  material.colorNode = sssNode();
  material.thicknessNode = thickness;
  material.scaleNode = subsurfaceScale;
  scene.add(group);
  return { group, glbUri, material, uniforms: { breathingHz, gazeTarget, gnmExpressions, scatterColor, thickness, subsurfaceScale } };
}
// END:hero_character

// BEGIN:water_caustics
export function buildWaterCaustics(scene) {
  const group = new THREE.Group(); group.name = 'water_caustics';
  const enabled = ${wc.enabled ? 'true' : 'false'}, gridSize = uniform(float(${fmt(wc.grid_size)}));
  const waveSpeed = uniform(float(${fmt(wc.wave_speed)})), damping = uniform(float(${fmt(wc.damping)}));
  const causticIntensity = uniform(float(${fmt(wc.caustic_intensity)})), causticKelvin = uniform(float(${fmt(wc.caustic_kelvin)}));
  const causticColor = uniform(color(${esc(kelvinToHex(wc.caustic_kelvin))}));
  const receiveMaskTargets = [${targets}];
  const causticNode = Fn(() => causticColor.mul(causticIntensity).mul(waveSpeed));
  scene.add(group);
  return { enabled, group, receiveMaskTargets, causticNode, uniforms: { gridSize, waveSpeed, damping, causticIntensity, causticKelvin, causticColor } };
}
// END:water_caustics

// BEGIN:kun_volume_ribbons
export function buildKunVolumeRibbons(scene) {
  const group = new THREE.Group(); group.name = 'kun_volume_ribbons';
  const enabled = ${kr.enabled ? 'true' : 'false'}, particleCount = ${fmt(kr.particle_count)};
  const curlFreq = uniform(float(${fmt(kr.curl_freq)})), curlAmp = uniform(float(${fmt(kr.curl_amp)}));
  const splinePoints = [\n${splines}\n  ];
  const glowColor = uniform(color(${esc(kr.volume_glow.color_hex)}));
  const glowOpacity = uniform(float(${fmt(kr.volume_glow.opacity)})), glowDensity = uniform(float(${fmt(kr.volume_glow.density)}));
  const material = new THREE.VolumeNodeMaterial();
  const ribbonNode = Fn(() => glowColor.mul(glowOpacity).mul(glowDensity).mul(curlAmp));
  material.colorNode = ribbonNode();
  material.opacityNode = glowOpacity;
  scene.add(group);
  return { enabled, group, particleCount, splinePoints, material, ribbonNode, uniforms: { curlFreq, curlAmp, glowColor, glowOpacity, glowDensity } };
}
// END:kun_volume_ribbons

export function createSceneGraph(scene, renderer) {
  const spaceLighting = buildSpaceLighting(scene);
  if (renderer) renderer.toneMappingExposure = spaceLighting.uniforms.exposure.value;
  return { spaceLighting, heroCharacter: buildHeroCharacter(scene), waterCaustics: buildWaterCaustics(scene), kunVolumeRibbons: buildKunVolumeRibbons(scene) };
}
`;
}
