// 北冥引擎 · 离屏出片 · 物体 / 实例 ID 通道（TSL）：engine/look/ids.js 的对应。按 userData 开关把场景临时换成 ID 材质渲一遍，供屏幕空间墨线做边缘检测。
// 输出 RGBA = (id 低 11 位, id 高位, 线宽系数, 线可见度)，HalfFloat 能精确存 0..2048 的整数，拆两段可放 400 万个 ID，与 GLSL 版同一编码。
//
//   createIdPass({ THREE, TSL, renderer }) → { collect(scene), render(scene, camera, target, plan?), renderMrt(scene, camera, target, plan?) → 预填 ID 源或 null, createAuxTarget(w, h), renderAux(scene, camera, target, plan?), syncSkeletons(scene, entries?), dispose() }
//   target：THREE.RenderTarget，HalfFloat、Nearest、带 DepthTexture（墨线用它做深度检测；FloatType 与 GLSL 版同精度）。渲完还原渲染目标、清屏色与场景背景。
//   renderMrt 接受双附件目标（output + inkId）或按需创建目标的工厂函数；只在全部物体满足与双遍等价的严格条件时才调用工厂并同遍写 ID，否则返回 null。
//
// 支持的开关（userData，子物体继承父物体，显式写了以子物体为准）：
//   outline、outlineWidth、outlineAlpha、outlineGroup、outlinePerInstance（InstancedMesh / BatchedMesh 默认 true = 逐实例分配连续 ID；false = 共用一个 ID）、
//   outlineVertex: { tsl: node | ({ THREE, TSL }) => node }（描边物体的自定义顶点位移节点；若材质自带 positionNode 也会自动继承）、
//   outlineOccluder（'auto' | 'solid' | 'soft' | 'own' | false）：soft = 用物体自己的材质、只按自身 alpha 削减线的可见度（不写深度）；own = 用自己的材质实心挡线（全写 0）。
//   材质带 map 且设了 alphaTest 或 transparent 时，按贴图 alpha 镂空（阈值 alphaTest > 0 ? alphaTest : 0.5）；MeshBasicNodeMaterial 原生处理 InstancedMesh、BatchedMesh、SkinnedMesh 与变形目标。
//   材质上 userData.noId = true：这个物体不进 ID 图（不描边也不挡线）。
// 不支持（遇到抛 Error(code 'unsupported.outline')，不静默画错）：多材质数组、只给 GLSL 字符串没给 tsl 的 outlineVertex。
// MRT 只接受与双遍深度/混合语义完全等价的不透明 toonKind 网格（depthWrite/depthTest/LessEqualDepth/NormalBlending、非线框、无本地裁剪/多边形偏移/自定义 fragmentNode、
// 无 soft/own/outlineVertex/noId、无 overrideMaterial/纹理背景）；任一不满足即回退双遍，且不修改主材质的 mrtNode，避免着色器缓存跨路径污染。

export function createIdPass({ THREE, TSL, renderer }) {
  const {
    Fn, If, Discard, uniform, texture, textureLoad, textureSize, float, int, vec4, ivec2,
    floor, max, normalize, instanceIndex, drawIndex, varying, positionView, normalView, mrt, output,
  } = TSL;
  const cache = new WeakMap();   // 物体 → { mat, u, sig }：签名不变就复用同一个 ID 材质
  const auxCache = new WeakMap(); // 物体 → { mat, u, sig }：辅助通道（objectId + 线性深度 + 视图法线）缓存
  const objKey = new WeakMap();  // 引用对象 → 递增序号（拼缓存签名用）
  let seq = 1;
  const keyOf = x => { if (!x) return 0; if (!objKey.has(x)) objKey.set(x, seq++); return objKey.get(x); };
  const made = new Set();
  const HIDE = new THREE.MeshBasicNodeMaterial({ visible: false });

  // 若场景或已收集条目中存在可见 SkinnedMesh，先更新场景及独立骨树根的世界矩阵，再逐具 Skeleton 刷新 boneMatrices / boneTexture；
  // 静态场景仅线性扫描可见节点/条目后直接早退（0 分配、不触发矩阵或纹理更新）。
  function syncSkeletons(scene, entries = null) {
    let skeletons = null;
    const collectSkel = o => {
      if (o?.isSkinnedMesh && o.skeleton) {
        skeletons ??= new Set();
        skeletons.add(o.skeleton);
      }
    };
    if (entries) {
      for (const e of entries) {
        const o = e?.o ?? e;
        if (o?.visible !== false) collectSkel(o);
      }
    } else if (scene) {
      const visit = o => {
        if (!o || o.visible === false) return;
        collectSkel(o);
        for (const c of o.children) visit(c);
      };
      visit(scene);
    }
    if (!skeletons) return 0;
    scene?.updateMatrixWorld?.();
    const roots = new Set(scene ? [scene] : []);
    for (const skel of skeletons) {
      for (const bone of skel.bones ?? []) {
        let root = bone;
        while (root.parent) root = root.parent;
        if (!roots.has(root)) {
          roots.add(root);
          root.updateMatrixWorld?.();
        }
      }
      skel.update();
    }
    return skeletons.size;
  }
  // 全局 MRT 节点用 objectGroup 级别 vec4 uniform 的 onObjectUpdate 按当帧 WeakMap 查表填 ID：
  // 1) 绝不改写主材质 mrtNode，单附件回退（mrt=null）与双附件 MRT（mrt=sceneMrt）在 three RenderContexts 中天然分桶；
  // 2) onObjectUpdate 在 updateBefore（嵌套阴影遍）之后、updateForRender 之前执行，从根上免疫嵌套渲染遍覆写；
  // 3) 不改写物体 onBeforeRender/onAfterRender，且在 BundleGroup 缓存重放帧同样随 updateForRender 刷新。
  let mrtEntries = null;
  const mrtVec = uniform(new THREE.Vector4()).onObjectUpdate(({ object }, self) => {
    const e = mrtEntries?.get(object);
    if (e) self.value.set(e.baseId, e.perInst, e.wmul, e.alpha);
    else self.value.set(0, 0, 0, 0);
  });
  const sceneMrt = mrt({
    output,
    inkId: Fn(() => idNode({ baseId: mrtVec.x, perInstance: mrtVec.y, width: mrtVec.z, alpha: mrtVec.w }, true))(),
  }).setClearColor('inkId', 0x000000, 0);

  const BLEND_KEYS = ['blending', 'blendSrc', 'blendDst', 'blendEquation', 'blendSrcAlpha', 'blendDstAlpha', 'blendEquationAlpha', 'depthWrite'];
  const unsupported = (o, what) => Object.assign(new Error(`离屏墨线 ID 通道未支持：${what}（物体 ${o.name || o.type}）`), { code: 'unsupported.outline' });
  const drawn = m => !!m && m.visible !== false;
  const inId = m => drawn(m) && m.userData?.noId !== true;

  function batchedIndirectIdNode(batchMesh) {
    const indirectTex = batchMesh._indirectTexture;
    if (!indirectTex) throw unsupported(batchMesh, 'BatchedMesh 缺少 _indirectTexture');
    const vertexIndirectId = Fn((_, builder) => {
      const batchingIdNode = builder.getDrawIndex() === null ? instanceIndex : drawIndex;
      const size = int(textureSize(textureLoad(indirectTex), 0).x).toConst();
      const idx = int(batchingIdNode).toConst();
      const x = idx.mod(size).toConst();
      const y = idx.div(size).toConst();
      return float(textureLoad(indirectTex, ivec2(x, y)).x);
    })();
    return varying(vertexIndirectId, 'vBeimingBatchIndirectId');
  }

  function idNode(u, inst, indirectId = null) {
    const vId = indirectId
      ? u.baseId.add(u.perInstance.mul(indirectId))
      : (inst ? u.baseId.add(u.perInstance.mul(float(instanceIndex))) : u.baseId);
    const hi = floor(vId.div(2048));
    return vec4(vId.sub(hi.mul(2048)), hi, u.width, u.alpha);
  }
  const setU = (u, baseId, perInstance, wmul, alpha) => {
    u.baseId.value = baseId; u.perInstance.value = perInstance; u.width.value = wmul; u.alpha.value = alpha;
  };

  function idMaterialFor(o, m0, ov) {
    const side = m0 ? m0.side : THREE.FrontSide;
    const cut = !!(m0 && m0.map && (m0.alphaTest > 0 || m0.transparent));
    const inst = !!o.isInstancedMesh;
    const batched = !!o.isBatchedMesh;
    const batchKey = batched ? keyOf(o._indirectTexture) : 0;
    const skelKey = o.isSkinnedMesh ? keyOf(o.skeleton) : 0;
    const posInit = m0?.toonPosInit ?? null;
    const posSrc = ov ? ov.tsl : (m0?.positionNode ?? null);
    const sig = `${side}|${inst ? 1 : 0}|${batchKey}|${skelKey}|${cut ? m0.map.uuid : ''}|${keyOf(posSrc)}|${keyOf(posInit)}`;
    let e = cache.get(o);
    if (!e || e.sig !== sig) {
      if (e) { e.mat.dispose(); made.delete(e.mat); }
      const u = { baseId: uniform(0), perInstance: uniform(0), width: uniform(1), alpha: uniform(1), cutRef: uniform(0.5) };
      class IdNodeMaterial extends THREE.MeshBasicNodeMaterial {
        setupPosition(builder) {
          if (posInit) TSL.positionLocal.assign(posInit);
          return super.setupPosition(builder);
        }
      }
      const mat = posInit ? new IdNodeMaterial({ side }) : new THREE.MeshBasicNodeMaterial({ side });
      if (posSrc) mat.positionNode = typeof posSrc === 'function' ? posSrc({ THREE, TSL }) : posSrc;
      const indirectId = batched ? batchedIndirectIdNode(o) : null;
      mat.fragmentNode = Fn(() => {
        if (cut) If(texture(m0.map).a.lessThan(u.cutRef), () => { Discard(); });
        return idNode(u, inst, indirectId);
      })();
      mat.fog = false; mat.toneMapped = false;
      e = { mat, u, sig };
      cache.set(o, e); made.add(mat);
    }
    if (m0.map && (m0.alphaTest > 0 || m0.transparent)) e.u.cutRef.value = m0.alphaTest > 0 ? m0.alphaTest : 0.5;
    return e;
  }

  const checkMesh = (o, ov) => {
    if (Array.isArray(o.material)) throw unsupported(o, '多材质数组');
    if (ov && !ov.tsl) throw unsupported(o, 'outlineVertex 只有 GLSL 版，未提供 tsl 节点');
  };

  function collect(scene) {
    const entries = [], groups = new Map();
    let nextId = 1, maxWidth = 0;
    const visit = (o, inh) => {
      if (!o.visible) return;
      const u = o.userData, own = u.outlineVertex;   // head、body 都空：别跟着形变，也不接上级的
      const st = {
        outline: u.outline ?? inh.outline, width: u.outlineWidth ?? inh.width, alpha: u.outlineAlpha ?? inh.alpha,
        occ: u.outlineOccluder ?? inh.occ, per: u.outlinePerInstance ?? inh.per, ov: own && !own.tsl && !own.head && !own.body ? null : own ?? inh.ov,
        grp: u.outlineGroup ?? inh.grp,
      };
      const mats = (o.isMesh || o.isSprite || o.isPoints || o.isLine) ? (Array.isArray(o.material) ? o.material : [o.material]) : null;
      const shown = mats ? mats.filter(inId) : [];
      if (shown.length) {
        const m0 = shown[0];
        if (st.outline === true && o.isMesh) {
          checkMesh(o, st.ov);
          let baseId, perInst = 0;
          if (st.grp !== undefined && st.grp !== null) {   // 同组共用一个 ID：组内部件之间不出线
            if (!groups.has(st.grp)) groups.set(st.grp, nextId++);
            baseId = groups.get(st.grp);
          } else {
            const instCount = o.isInstancedMesh
              ? o.count
              : (o.isBatchedMesh ? (o._instanceInfo?.length ?? o.maxInstanceCount ?? 1) : 1);
            const n = (o.isInstancedMesh || o.isBatchedMesh) && st.per !== false ? instCount : 1;
            baseId = nextId; perInst = n > 1 ? 1 : 0; nextId += Math.max(1, n);
          }
          const wmul = u.outlineWidth ?? (u.outlineWeight === 1 ? null : u.outlineWeight) ?? st.width ?? 1; maxWidth = Math.max(maxWidth, wmul);
          entries.push({ mode: 'outline', o, m0, ov: st.ov, baseId, perInst, wmul, alpha: (st.alpha ?? 1) * (m0.transparent ? m0.opacity : 1) });
        } else {
          let mode = st.occ ?? 'auto';
          if (mode === 'auto') {
            if (o.isPoints || o.isLine || shown.every(m => m.blending === THREE.AdditiveBlending || m.blending === THREE.MultiplyBlending || m.colorWrite === false)) mode = false;
            else if (o.isSprite || shown.some(m => m.transparent)) mode = 'soft';
            else if (shown.some(m => m.isShaderMaterial)) mode = 'own';
            else mode = 'solid';
          }
          if (mode === false || ((o.isPoints || o.isLine) && mode !== 'soft')) entries.push({ mode: 'hide', o });
          else if (mode === 'soft' || mode === 'own') {
            if (Array.isArray(o.material)) throw unsupported(o, `多材质数组的 ${mode} 遮挡`);
            entries.push({ mode, o, m0 });
          } else if (!o.isMesh) entries.push({ mode: 'hide', o });
          else {
            checkMesh(o, st.ov);
            entries.push({ mode: 'solid', o, m0, ov: st.ov, baseId: 0, perInst: 0, wmul: 0, alpha: 0 });   // solid：ID = 0、实心挡线
          }
        }
      } else if (mats && mats.some(drawn)) entries.push({ mode: 'hide', o });   // 画得出来的材质全是 noId：本物体不描边不挡线，子物体照常
      for (const c of o.children) visit(c, st);
    };
    visit(scene, { outline: undefined, width: 1, alpha: 1, occ: undefined, per: true, ov: undefined, grp: undefined });
    return { entries, maxWidth };
  }

  function render(scene, camera, target, plan = null) {
    const swaps = [], patched = new Map(), cbs = [];
    const guard = o => {
      const f = o.onBeforeRender;
      if (f === THREE.Object3D.prototype.onBeforeRender) return;
      cbs.push([o, f]); o.onBeforeRender = function (...a) { try { f.apply(this, a); } catch { /* ID 图期间忽略原材质 uniform 写入 */ } };
    };
    // soft / own 挡线：沿用物体自己的材质，只改混合（soft 只写 alpha 遮挡，own 整体写 0）
    const patch = (m, soft) => {
      if (patched.has(m)) return;
      const save = {}; for (const k of BLEND_KEYS) save[k] = m[k];
      patched.set(m, save);
      m.blending = THREE.CustomBlending; m.blendEquation = m.blendEquationAlpha = THREE.AddEquation;
      if (soft) { m.blendSrc = THREE.ZeroFactor; m.blendDst = THREE.OneFactor; m.blendSrcAlpha = THREE.ZeroFactor; m.blendDstAlpha = THREE.OneMinusSrcAlphaFactor; m.depthWrite = false; }
      else { m.blendSrc = m.blendDst = m.blendSrcAlpha = m.blendDstAlpha = THREE.ZeroFactor; }
    };
    const { entries, maxWidth } = plan ?? collect(scene);
    const prevTarget = renderer.getRenderTarget(), prevClear = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
    const bg = scene.background, sm = renderer.shadowMap.autoUpdate;
    try {
      for (const e of entries) {
        if (e.mode === 'hide') { swaps.push([e.o, e.o.material]); e.o.material = HIDE; continue; }
        if (e.mode === 'soft' || e.mode === 'own') { patch(e.o.material, e.mode === 'soft'); continue; }
        const id = idMaterialFor(e.o, e.m0, e.ov);
        setU(id.u, e.baseId, e.perInst, e.wmul, e.alpha);
        swaps.push([e.o, e.o.material]); e.o.material = id.mat;
        guard(e.o);
      }
      syncSkeletons(scene, entries);
      scene.background = null; renderer.shadowMap.autoUpdate = false;
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      if (!renderer.autoClear || renderer.autoClearColor === false ||
          renderer.autoClearDepth === false || renderer.autoClearStencil === false) renderer.clear(true, true, true);
      renderer.render(scene, camera);
    } finally {
      for (let i = swaps.length - 1; i >= 0; i--) swaps[i][0].material = swaps[i][1];
      for (const [o, f] of cbs) o.onBeforeRender = f;
      for (const [m, save] of patched) Object.assign(m, save);
      scene.background = bg; renderer.shadowMap.autoUpdate = sm;
      renderer.setClearColor(prevClear, prevAlpha); renderer.setRenderTarget(prevTarget);
    }
    return maxWidth;
  }

  // 与双遍 idMaterialFor（默认 depthTest=true / LessEqualDepth / NormalBlending / 非线框 / 无本地裁剪与多边形偏移）逐状态核对等价性
  const canMrt = (scene, entries) => !scene.overrideMaterial && !scene.backgroundNode && !scene.background?.isTexture &&
    entries.every(e => (e.mode === 'outline' || e.mode === 'solid') && !e.ov && e.o.isMesh && !e.o.isBatchedMesh &&
      e.m0?.isToonTslMaterial === true && !e.m0.transparent && !e.m0.wireframe && e.m0.depthWrite === true &&
      e.m0.depthTest === true && e.m0.depthFunc === THREE.LessEqualDepth &&
      e.m0.colorWrite === true && e.m0.blending === THREE.NormalBlending &&
      !e.m0.polygonOffset && !e.m0.stencilWrite && !e.m0.map && !(e.m0.alphaTest > 0) &&
      !(e.m0.clippingPlanes?.length > 0) && e.m0.fragmentNode == null && e.m0.mrtNode == null);

  function renderMrt(scene, camera, target, plan = null) {
    const p = plan ?? collect(scene);
    if (!canMrt(scene, p.entries)) return null;
    const prevTarget = renderer.getRenderTarget(), prevClear = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha(), prevMrt = renderer.getMRT();
    const map = new WeakMap();
    for (const e of p.entries) map.set(e.o, e);
    const prevEntries = mrtEntries;
    try {
      mrtEntries = map;
      syncSkeletons(scene, p.entries);
      const rt = typeof target === 'function' ? target() : target;
      renderer.setMRT(sceneMrt); renderer.setRenderTarget(rt);
      renderer.clear(true, true, true); renderer.render(scene, camera);
      return { maxWidth: p.maxWidth, target: rt, texture: rt.textures[1], depthTexture: rt.depthTexture };
    } finally {
      mrtEntries = prevEntries;
      mrtVec.value.set(0, 0, 0, 0);
      renderer.setMRT(prevMrt); renderer.setClearColor(prevClear, prevAlpha); renderer.setRenderTarget(prevTarget);
    }
  }

  // 辅助通道（objectId + 线性视图深度 + 视图空间法线）：2 附件 RGBA32Float（32 B/sample，满足 WebGPU 默认上限）
  function createAuxTarget(width, height) {
    const rt = new THREE.RenderTarget(width, height, {
      count: 2,
      type: THREE.FloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthTexture: new THREE.DepthTexture(width, height, THREE.FloatType),
    });
    rt.textures[0].name = 'auxIdDepth';
    rt.textures[1].name = 'auxNormal';
    return rt;
  }

  function auxMaterialFor(o, m0, ov) {
    const side = m0 ? m0.side : THREE.FrontSide;
    const hasAlphaCut = !!(m0 && (m0.alphaTest > 0 || m0.transparent));
    const cutMap = hasAlphaCut && m0.map ? m0.map : null;
    const cutAlphaMap = hasAlphaCut && m0.alphaMap ? m0.alphaMap : null;
    const cutOpacity = !!(m0 && m0.alphaTest > 0);
    const hasCut = !!(cutMap || cutAlphaMap || cutOpacity);
    const inst = !!o.isInstancedMesh;
    const batched = !!o.isBatchedMesh;
    const batchKey = batched ? keyOf(o._indirectTexture) : 0;
    const skelKey = o.isSkinnedMesh ? keyOf(o.skeleton) : 0;
    const posInit = m0?.toonPosInit ?? null;
    const normInit = m0?.toonNormalInit ?? null;
    const posSrc = ov ? ov.tsl : (m0?.positionNode ?? null);
    const sig = `${side}|${inst ? 1 : 0}|${batchKey}|${skelKey}|${cutMap ? cutMap.uuid : ''}|${cutAlphaMap ? cutAlphaMap.uuid : ''}|${cutOpacity ? 1 : 0}|${keyOf(posSrc)}|${keyOf(posInit)}|${keyOf(normInit)}`;
    let e = auxCache.get(o);
    if (!e || e.sig !== sig) {
      if (e) { e.mat.dispose(); made.delete(e.mat); }
      const u = { baseId: uniform(0), perInstance: uniform(0), width: uniform(1), alpha: uniform(1), cutRef: uniform(0.5), matOpacity: uniform(1) };
      class AuxNodeMaterial extends THREE.MeshBasicNodeMaterial {
        setupPosition(builder) {
          if (normInit) TSL.normalLocal.assign(normInit);
          if (posInit) TSL.positionLocal.assign(posInit);
          return super.setupPosition(builder);
        }
      }
      const mat = (posInit || normInit) ? new AuxNodeMaterial({ side }) : new THREE.MeshBasicNodeMaterial({ side });
      if (posSrc) mat.positionNode = typeof posSrc === 'function' ? posSrc({ THREE, TSL }) : posSrc;
      const indirectId = batched ? batchedIndirectIdNode(o) : null;
      const idDepthNode = Fn(() => {
        if (hasCut) {
          let a = u.matOpacity;
          if (cutMap) a = a.mul(texture(cutMap).a);
          if (cutAlphaMap) a = a.mul(texture(cutAlphaMap).g);
          If(a.lessThanEqual(u.cutRef), () => { Discard(); });
        }
        const id = idNode(u, inst, indirectId);
        const depth = max(positionView.z.negate(), float(0));
        return vec4(id.x, id.y, depth, id.w);
      })();
      const normalNode = Fn(() => vec4(normalize(normalView), u.width))();
      mat.mrtNode = mrt({ auxIdDepth: idDepthNode, auxNormal: normalNode });
      mat.fog = false; mat.toneMapped = false;
      e = { mat, u, sig };
      auxCache.set(o, e); made.add(mat);
    }
    if (hasCut) {
      e.u.cutRef.value = m0.alphaTest > 0 ? m0.alphaTest : 0.5;
      e.u.matOpacity.value = m0.opacity ?? 1;
    }
    return e;
  }

  function renderAux(scene, camera, target, plan = null) {
    const swaps = [], cbs = [];
    const guard = o => {
      const f = o.onBeforeRender;
      if (f === THREE.Object3D.prototype.onBeforeRender) return;
      cbs.push([o, f]); o.onBeforeRender = function (...a) { try { f.apply(this, a); } catch { /* 辅助通道期间忽略原材质 uniform 写入 */ } };
    };
    const { entries, maxWidth } = plan ?? collect(scene);
    const prevTarget = renderer.getRenderTarget(), prevClear = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha(), prevMrt = renderer.getMRT();
    const bg = scene.background, bgNode = scene.backgroundNode, sm = renderer.shadowMap.autoUpdate;
    try {
      for (const e of entries) {
        if (e.mode === 'hide' || e.mode === 'soft') { swaps.push([e.o, e.o.material]); e.o.material = HIDE; continue; }
        const aux = auxMaterialFor(e.o, e.m0, e.ov);
        setU(aux.u, e.baseId ?? 0, e.perInst ?? 0, e.wmul ?? 0, e.alpha ?? 0);
        swaps.push([e.o, e.o.material]); e.o.material = aux.mat;
        guard(e.o);
      }
      syncSkeletons(scene, entries);
      scene.background = null; scene.backgroundNode = null; renderer.shadowMap.autoUpdate = false;
      renderer.setMRT(null);
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.render(scene, camera);
    } finally {
      for (let i = swaps.length - 1; i >= 0; i--) swaps[i][0].material = swaps[i][1];
      for (const [o, f] of cbs) o.onBeforeRender = f;
      scene.background = bg; scene.backgroundNode = bgNode; renderer.shadowMap.autoUpdate = sm;
      renderer.setMRT(prevMrt); renderer.setClearColor(prevClear, prevAlpha); renderer.setRenderTarget(prevTarget);
    }
    return maxWidth;
  }

  function dispose() { for (const m of made) m.dispose(); made.clear(); HIDE.dispose(); }

  return { collect, render, renderMrt, createAuxTarget, renderAux, syncSkeletons, dispose };
}
