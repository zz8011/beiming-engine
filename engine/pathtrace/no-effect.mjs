// 北冥引擎 · 光追路线「没照写的画」的清单：渲染程序不认的设置（画面一个像素都不变），和它换了算法画的，这里逐条说出是哪一样、换成什么。
// 每一行是「判断条件 + 是什么 + 换成什么」，只靠本机求值出来的场景对象和设置，不要显卡、不要渲染程序。只提醒，不拦出片。
//
//   noEffectInScene({ scene, camera }, onModel) -> [{ what, instead, always }]  场景里的物体、材质、灯、相机；always 为真的，每一帧都这样才算数；
//                                                                      带 functions 的模型交给 onModel(文件, 名字开头们)
//   noEffectInModels(used, materialsOf) -> [{ what, instead }]         现成模型的 functions 按材质名开头换材质，一个也没对上的
//   noEffectInPost(overrides, presetPosts) -> [{ what, instead }]      options.overrides.post；presetPosts 是渲染预设里的 post
//   noEffectNotes(lines) -> [{ what, instead }]                        场景库自己打印的 unsupported / mapped 提示
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

const set = v => v !== undefined && v !== null && v !== false && v !== 0;
const any = (o, ...keys) => keys.some(k => set(o[k]));

const MATERIAL = [
  [m => any(m, 'thickness', 'attenuationColor', 'attenuationDistance'), '玻璃按厚度吸色（thickness / attenuationColor / attenuationDistance）', '直接用 color 给玻璃染色'],
  [m => any(m, 'subsurface', 'subsurfaceColor'), '次表面通透（subsurface）', '这个渲染程序做不出通透感，用 color 调底色'],
  [m => any(m, 'sheen', 'sheenColor'), '绒面（sheen）', '用 roughness 调成哑光'],
  [m => any(m, 'anisotropy'), '各向异性（anisotropy）', '自己写 MaterialFunction 画拉丝纹'],
  [m => any(m, 'iridescence'), '薄膜彩虹（iridescence）', '自己写 MaterialFunction 按视角变色'],
  [m => any(m, 'specularColor', 'reflectivity', 'envMapIntensity'), 'specularColor / reflectivity / envMapIntensity', '用 metalness、roughness、specularIntensity 调反光'],
  [m => any(m, 'bumpMap'), '凹凸贴图（bumpMap）', '换 normalMap（可以用代码从高度算）'],
  [m => any(m, 'displacementMap'), '置换贴图（displacementMap）', '自己挪顶点再 computeVertexNormals()'],
];

// 半透明只在网格上没效果；粒子走另一条半透明通道，是有效的
const MESH_MATERIAL = [
  [m => m.transparent && m.opacity < 1 && !(m.alphaTest > 0), '半透明（transparent + opacity）', '用 MaterialFunction 按位置抖动 o.opacity，再配 alphaTest'],
];

const OBJECT = [
  [(o, scene) => (o.isAmbientLight || o.isHemisphereLight) && o.visible && o.intensity > 0 && !!scene.environment,
    '场景有 environment 时的 AmbientLight / HemisphereLight', '调天空（environment）的颜色和强度，或把 scene.environment 设为 null'],
  [o => o.type === 'GLTFModel' && !!o.material, '给 GLTFModel 赋 .material 或改颜色', '用 new GLTFModel(uri, { functions: { 材质名前缀: shader } })'],
  [(o, scene) => o.constructor?.name === 'RainCurtain' && !(scene.rain > 0), '有 RainCurtain 但 scene.rain 一直是 0（一滴雨都没有）', '设 scene.rain（0 到 1）', true],
  [o => set(o.zoom) && o.zoom !== 1, '相机 zoom', '改 fov'],
];

// 材质把构造参数原样挂到自己身上：同一类的新材质没有的键，就是它不认识的。照着现成材质抄出来的普通对象没有“同一类”可比，不查。上面表里点过名的不重复说
const NAMED = new Set(['thickness', 'attenuationColor', 'attenuationDistance', 'subsurface', 'subsurfaceColor', 'sheen', 'sheenColor', 'anisotropy', 'iridescence', 'specularColor', 'reflectivity', 'envMapIntensity', 'bumpMap', 'displacementMap']);
const blank = new Map();
function strangers(m) {
  if (!m.isMaterial) return [];
  if (!blank.has(m.constructor)) { try { blank.set(m.constructor, new m.constructor()); } catch { blank.set(m.constructor, null); } }
  const known = blank.get(m.constructor);
  return known?.isMaterial ? Object.keys(m).filter(k => !(k in known) && !NAMED.has(k)) : [];
}

function collect() {
  const found = new Map();
  return { add: (what, instead, always) => found.set(what, { what, instead, ...(always && { always }) }), list: () => [...found.values()] };
}

export function noEffectInScene({ scene, camera } = {}, onModel) {
  const out = collect();
  const visit = o => {
    for (const [when, what, instead, always] of OBJECT) if (when(o, scene)) out.add(what, instead, always);
    if (o.type === 'GLTFModel' && o.functions) onModel?.(o.uri, Object.keys(o.functions));
    const particles = o.emitter !== undefined || o.program !== undefined;
    for (const m of o.materials ?? (o.material ? [o.material] : [])) {
      if (!m || o.type === 'GLTFModel') continue;
      for (const [when, what, instead] of MATERIAL) if (when(m)) out.add(what, instead);
      if (!particles) for (const [when, what, instead] of MESH_MATERIAL) if (when(m)) out.add(what, instead);
      for (const k of strangers(m)) out.add(`材质参数 ${k}（渲染程序没有这一项）`, '检查拼写；没拼错就是用不了，删掉');
      const { params, fn } = m.shader ?? {};
      for (const name of Object.keys(params ?? {})) {
        if (!(name in (fn?.params ?? {}))) out.add(`材质函数 ${fn?.name} 没有的参数 ${name}`, `改成它声明过的参数：${Object.keys(fn?.params ?? {}).join('、') || '（一个也没有）'}`);
      }
    }
  };
  scene?.traverse?.(visit);
  if (scene?.environment?.kind === 'hdri') out.add('天空环境图（HDRIEnvironment，出图会报错 not an object）', '要实拍全景，照手册 routes/d-pathtrace/LOOKDEV.md「实拍全景」那段写；不要实拍的，用 SkyAtmosphere、SkyGradient 或 SkyColor');
  if (scene?.fog?.volumetric) out.add('高度雾的体积散射（setVolumetric，画面会出一道道竖条纹）', '光柱、灯的光晕用 HomogeneousVolume');
  if (camera) visit(camera);   // 相机可以不挂在场景里
  return out.list();
}

/** used：[[模型文件, 名字开头], …]；materialsOf(文件) 给出模型里的材质名，读不出来的给 null（留给渲染程序报）。 */
export function noEffectInModels(used, materialsOf) {
  const out = collect();
  for (const [uri, prefix] of used) {
    const names = materialsOf(uri);
    if (names && !names.some(n => n.startsWith(prefix))) out.add(`模型 ${uri} 的 functions 里的「${prefix}」（模型里没有名字这样开头的材质，等于没写）`, `模型里有的材质名：${names.filter(Boolean).join('、') || '（都没起名字）'}`);
  }
  return out.list();
}

// 渲染预设里没写、但渲染程序认的 post 键（实测有效）。认识哪些键 = 预设里的 + 这些
const EXTRA_POST = {
  chromaticAberration: 0,
  localExposure: { highlightContrast: 0, shadowContrast: 0, detailStrength: 0, blurredLuminanceBlend: 0, blurredLuminanceKernel: 0 },
  colorGrading: { whiteTint: 0, saturation: 0, contrast: 0, shadowsGain: 0, highlightsGain: 0 },
  motionBlur: { max: 0, targetFps: 0 },
  autoExposure: { speedUp: 0, speedDown: 0 },
  tonemapper: { type: '' },
};

const POST = [
  [p => p.motionBlur !== undefined && p.motionBlur?.amount !== 0, ['motionBlur'], '动态模糊（post.motionBlur）', '渲染程序不支持，删掉；快动作要拖影，照 routes/d-pathtrace/LOOKDEV.md「快动作的拖影」叠几份。写成数字或 true 会直接渲不出来'],
  [p => set(p.tonemapper?.type) && p.tonemapper.type !== 'ue-filmic', [], 'post.tonemapper.type（只有一套胶片曲线）', '用 tonemapper 的 slope / toe / shoulder 调曲线'],
  [p => ['gain', 'gamma', 'offset'].some(k => p.colorGrading?.[k] !== undefined), ['colorGrading.gain', 'colorGrading.gamma', 'colorGrading.offset'], 'post.colorGrading 的 gain / gamma / offset', '用 contrast、saturation、shadowsGain'],
  [p => set(p.lensFlare), ['lensFlare'], '镜头光晕（post.lensFlare）', '用 bloom.intensity'],
  [p => p.sharpen !== undefined, ['sharpen'], '锐化（post.sharpen）', '渲染程序不支持，删掉'],
];

const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) out[k] = plain(v) && plain(out[k]) ? merge(out[k], v) : v;
  return out;
};

function unknownKeys(value, known, prefix = '') {
  return Object.entries(value).flatMap(([k, v]) => {
    if (!Object.hasOwn(known, k)) return [prefix + k];
    return plain(v) && plain(known[k]) ? unknownKeys(v, known[k], `${prefix}${k}.`) : [];
  });
}

export function noEffectInPost(overrides, presetPosts = []) {
  const post = overrides?.post;
  if (!plain(post)) return [];
  const out = collect();
  const named = new Set();
  for (const [when, keys, what, instead] of POST) {
    if (!when(post)) continue;
    out.add(what, instead);
    keys.forEach(k => named.add(k));
  }
  if (presetPosts.length) {   // 读不到预设就不猜哪些键认识
    const known = presetPosts.reduce(merge, EXTRA_POST);
    for (const key of unknownKeys(post, known)) if (!named.has(key) && !named.has(key.split('.')[0])) out.add(`post 里不认识的键 ${key}`, '检查拼写');
  }
  return out.list();
}

const NOTES = [
  [/unsupported: wireframe/, '线框材质（wireframe，画成实心）', '用细长的几何体搭出线框'],
  [/unsupported: BackSide/, 'BackSide（画成双面）', "用 side: 'double'，或把法线翻过来"],
  [/unsupported: a material array/, '没分组的几何体给了材质数组（只用第一个）', '给几何体加 groups，或拆成几个网格'],
  [/mapped: MeshToonMaterial/, 'MeshToonMaterial（没有卡通分层）', '自己写 MaterialFunction 分层'],
  [/mapped: MeshLambertMaterial/, 'MeshLambertMaterial（按全粗糙的标准材质画）', '用 MeshStandardMaterial'],
  [/mapped: MeshPhongMaterial/, 'MeshPhongMaterial（高光换算成粗糙度，specular 不生效）', '用 MeshStandardMaterial 的 roughness'],
  [/mapped: MeshNormalMaterial/, 'MeshNormalMaterial（画成白色材质）', '自己写 MaterialFunction 按法线上色'],
  [/mapped: MeshDepthMaterial/, 'MeshDepthMaterial（画成白色材质）', '自己写 MaterialFunction 按距离上色'],
  [/mapped: camera exposure/, '用了环境光又没设相机曝光（曝光被改成 EV0，物理灯的场景会惨白）', 'camera.setManualExposure(数值)'],
  [/mapped: Fog:/, 'Fog（near、far 只用来折算浓度，画成一路变浓的雾）', '用 FogExp2(颜色, 每米浓度)'],
  [/mapped: FogExp2:/],   // 雾照样有，浓度写多少是多少：不用换
  [/mapped: light decay/, '灯的 decay（固定按平方反比衰减）', '删掉 decay，用强度和 distance 调'],
];

export function noEffectNotes(lines) {
  const out = collect();
  for (const line of lines) {
    const note = /(unsupported|mapped): .*/.exec(line)?.[0];
    if (!note) continue;
    const hit = NOTES.find(([re]) => re.test(note));
    if (hit && !hit[1]) continue;
    out.add(hit ? hit[1] : `场景库提示 ${note}`, hit ? hit[2] : '按提示换一种写法');
  }
  return out.list();
}
