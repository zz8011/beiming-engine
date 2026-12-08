// 北冥引擎 · 几何诊断缓冲（稳定度：experimental）：把场景用一张覆盖材质一次画进两张附件，给调试视图（engine/look/debug.js 的
// zebra / clay / ao / curvature）和投影质检读几何。只有用到时才占显存。
//
//   createDiagGbuf(renderer) → {
//     render(scene, camera, w, h) → { normal, position, depth }
//       normal    附件 0（HalfFloat）：视空间法线 xyz（单位向量，朝向相机一侧）+ w 覆盖标记（1 = 有几何，0 = 背景）
//       position  附件 1（HalfFloat）：视空间位置 xyz + w 线性深度（= −视空间 z）
//       depth     深度纹理（Float）：透视深度，精度比 position 高，求导数时用它重建位置
//     allocated   当前是否占着渲染目标（createDiagGbuf 本身不建目标、不编译着色器；第一次 render 才建，尺寸变了重建）
//     dispose()   释放渲染目标与材质，回到未分配状态（之后再 render 会重新建）
//     target      当前的渲染目标（未分配时为 null），给 readMrtAttachment 用
//   }
//   readMrtAttachment(renderer, target, index, { x = 0, y = 0, w, h } = {}) → Float32Array
//     读回多附件渲染目标第 index 张附件的 RGBA（半浮点按浮点数读出），行序与 renderer.readRenderTargetPixels 相同（自下而上）；
//     w / h 不写 = 整张。target 至少要渲染过一次。
//
// 只画实心表面：网格里至少有一组材质是「可见、不透明、写深度、普通混合、没标 noId」的才进缓冲；
// 透明底板与雾片、加色 / 正片叠底的光晕、不写深度的天空、点 / 线 / 精灵都不进（和 ids.js 里「不挡线」的那几类一致），子物体各按各的算。
// 覆盖材质用 three 自带的着色器片段，蒙皮、形变目标、实例化网格、批量网格都跟主渲染对得上；双面画，背面的法线翻向相机。
// 渲染前后原样还原：当前渲染目标、清屏色与透明度、autoClear、shadowMap.autoUpdate、场景的 overrideMaterial 与背景、被跳过物体的 layers。
// 这一遍里物体的 onBeforeRender 出错会被忽略（它读写的是自己材质上的东西，而此刻挂着的是覆盖材质），画完换回原回调。
// shortcut: 带 alphaTest 镂空贴图的面片按整张面片画（不读贴图 alpha）；要看镂空后的形状时升级（按物体换材质并采样贴图，像 ids.js 那样）。
// shortcut: 材质自己的顶点形变钩子（如 engine/shade/toon.js 的弯曲、摆动，或 userData.outlineVertex）这里不带，按未形变的几何画；
//   要在诊断视图里看这类物体的形体时升级（按物体换材质并带上 outlineVertex，像 ids.js 那样）。

import * as THREE from 'three';

const GBUF_VS = /* glsl */`
#include <common>
#include <batching_pars_vertex>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
varying vec3 vN, vP;
void main(){
  #include <batching_vertex>
  #include <beginnormal_vertex>
  #include <morphinstance_vertex>
  #include <morphnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <defaultnormal_vertex>
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  vN = transformedNormal; vP = mvPosition.xyz;
}`;
const GBUF_FS = /* glsl */`
varying vec3 vN, vP;
layout(location = 0) out highp vec4 gNormal;
layout(location = 1) out highp vec4 gPos;
void main(){
  vec3 n = vN;
  if (dot(n, n) < 1e-12) n = cross(dFdx(vP), dFdy(vP));   // 没有法线属性：用面法线
  float l = length(n); n = l > 0. ? n / l : vec3(0., 0., 1.);
  if (!gl_FrontFacing) n = -n;
  gNormal = vec4(n, 1.);
  gPos = vec4(vP, -vP.z);
}`;

const solid = m => !!m && m.visible !== false && !m.transparent && m.depthWrite !== false && m.userData?.noId !== true
  && (m.blending === THREE.NormalBlending || m.blending === THREE.NoBlending);

export function createDiagGbuf(renderer) {
  let rt = null, mat = null;
  const _cc = new THREE.Color(), skipped = [], cbs = [];

  function render(scene, camera, w, h) {
    if (rt && (rt.width !== w || rt.height !== h)) { rt.dispose(); rt = null; }
    rt ??= new THREE.WebGLRenderTarget(w, h, { count: 2, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthTexture: new THREE.DepthTexture(w, h, THREE.FloatType) });
    // shortcut: 材质自定义的顶点形变（弯曲、摆动等钩子）这里按未形变的几何画；要看这类物体的形体时，改成像 ids.js 那样按物体换材质并带上 outlineVertex
    mat ??= new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: GBUF_VS, fragmentShader: GBUF_FS, side: THREE.DoubleSide });

    const prevRT = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevAlpha = renderer.getClearAlpha();
    const prevOverride = scene.overrideMaterial, prevBg = scene.background, prevShadow = renderer.shadowMap.autoUpdate;
    renderer.getClearColor(_cc);
    // 不是实心表面的物体：这一遍把它的 layers 清零（只跳过它自己，子物体照常），画完还原
    scene.traverseVisible(o => {
      if (!o.material) return;
      if (!o.isMesh || !(Array.isArray(o.material) ? o.material : [o.material]).some(solid)) { skipped.push(o, o.layers.mask); o.layers.mask = 0; return; }
      // 物体的 onBeforeRender 读写的是它自己材质上的东西，此刻挂着的是几何缓冲的材质：这类错忽略（同 ids.js）；着色器补丁没命中照常抛
      const f = o.onBeforeRender;
      if (f === THREE.Object3D.prototype.onBeforeRender) return;
      cbs.push(o, f); o.onBeforeRender = function (...a) { try { f.apply(this, a); } catch (e) { if (e?.name === 'ShaderPatchError') throw e; } };
    });
    try {
      scene.overrideMaterial = mat; scene.background = null; renderer.shadowMap.autoUpdate = false; renderer.autoClear = false;
      renderer.setRenderTarget(rt); renderer.setClearColor(0x000000, 0); renderer.clear(true, true, true);
      renderer.render(scene, camera);
    } finally {
      for (let i = 0; i < skipped.length; i += 2) skipped[i].layers.mask = skipped[i + 1];
      skipped.length = 0;
      for (let i = 0; i < cbs.length; i += 2) cbs[i].onBeforeRender = cbs[i + 1];
      cbs.length = 0;
      scene.overrideMaterial = prevOverride; scene.background = prevBg; renderer.shadowMap.autoUpdate = prevShadow;
      renderer.autoClear = prevAuto; renderer.setClearColor(_cc, prevAlpha); renderer.setRenderTarget(prevRT);
    }
    return { normal: rt.textures[0], position: rt.textures[1], depth: rt.depthTexture };
  }

  function dispose() { rt?.dispose(); mat?.dispose(); rt = null; mat = null; }

  return { render, dispose, get allocated() { return rt !== null; }, get target() { return rt; } };
}

export function readMrtAttachment(renderer, target, index, { x = 0, y = 0, w = target.width - x, h = target.height - y } = {}) {
  const gl = renderer.getContext(), fb = renderer.properties.get(target).__webglFramebuffer;
  if (!fb) throw new Error('readMrtAttachment：渲染目标还没渲染过，没有帧缓冲');
  if (!(index >= 0 && index < target.textures.length)) throw new RangeError(`readMrtAttachment：附件号 ${index} 超出 0..${target.textures.length - 1}`);
  const out = new Float32Array(w * h * 4), cur = renderer.getRenderTarget();
  renderer.state.bindFramebuffer(gl.FRAMEBUFFER, fb);
  try {
    gl.readBuffer(gl.COLOR_ATTACHMENT0 + index);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.FLOAT, out);   // 浮点颜色缓冲（含半浮点）按 RGBA / FLOAT 读是 WebGL2 保证可用的组合
  } finally {
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    renderer.state.bindFramebuffer(gl.FRAMEBUFFER, cur ? renderer.properties.get(cur).__webglFramebuffer : null);
  }
  return out;
}
