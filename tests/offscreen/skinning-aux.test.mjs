// 骨骼蒙皮对主色、阴影与辅助通道（objectId / 线性深度 / 视图法线）一致性离屏 WebGPU 实测：
//   1. 多层级 3 骨 SkinnedMesh 旋转动画：GPU renderAux / idPass / renderMrt 对拍 CPU 蒙皮几何参考（bbox2d IoU >= 0.95、depthRelError <= 1e-3、normalAngleRmsDeg <= 1.0°），含未挂场景的独立骨树同步与 backgroundNode 隔离
//   2. 阴影投射一致性：SkinnedMesh 骨骼旋转 + toon vertexBegin 位移、以及静态网格 vertexBegin + positionNode 与 vertexNormal → vertexBegin 法线位移均与主画面严格对齐
//   3. 48 帧全帧真实读回 + 四通道（color / objectId / depth / normal）顺序 / 独立宿主单帧 / 乱序 orderRuns 0 diff + 两条真实 GPU 负对照（freeze-bind-pose、skip-skinning-aux-or-shadow）实测击穿 Gate 2 阈值
// 无 WebGPU / Dawn 环境时优雅 skip；本机具备 WebGPU 时全部真实跑通。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadGpu } from '../../engine/offscreen/load.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';
import { createIdPass } from '../../engine/offscreen/tsl/idpass.js';
import { toonKind, makeToonShared, useR170Shadow } from '../../engine/offscreen/tsl/toon.js';
import { RASTER_GATES } from '../../beiming/verify/raster-gate.mjs';

const W = 256, H = 144;
let gpu = null, host = null, why = null;

before(async () => {
  try {
    gpu = await loadGpu();
    host = await createHost({ gpu, width: W, height: H });
  } catch (e) {
    if (!e.code?.startsWith('env.') && !e.code?.startsWith('ENV_')) throw e;
    why = String(e.message).split('\n')[0];
  }
});
after(() => host?.dispose());

function rgb8Hash(rgba, w, h) {
  const rgb = Buffer.allocUnsafe(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2];
  }
  return createHash('sha256').update(`RGB8 ${w}x${h}\n`).update(rgb).digest('hex');
}

// 构造 3 级骨骼蒙皮角色（root 髋 → spine 躯干 → head/arm 末端），平滑蒙皮权重
function buildRiggedCharacter(THREE, mat) {
  const geo = new THREE.BoxGeometry(0.75, 4.2, 0.75, 2, 24, 2);
  geo.translate(0, 2.1, 0);
  const pos = geo.attributes.position;
  const idx = new Uint16Array(pos.count * 4);
  const wgt = new Float32Array(pos.count * 4);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y <= 1.4) {
      const t = Math.max(0, Math.min(1, (y - 0.6) / 0.8));
      idx[i * 4] = 0; idx[i * 4 + 1] = 1;
      wgt[i * 4] = 1 - t; wgt[i * 4 + 1] = t;
    } else {
      const t = Math.max(0, Math.min(1, (y - 2.0) / 1.2));
      idx[i * 4] = 1; idx[i * 4 + 1] = 2;
      wgt[i * 4] = 1 - t; wgt[i * 4 + 1] = t;
    }
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(idx, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(wgt, 4));

  const root = new THREE.Bone();
  const spine = new THREE.Bone();
  const upper = new THREE.Bone();
  spine.position.set(0, 1.4, 0);
  upper.position.set(0, 1.4, 0);
  root.add(spine);
  spine.add(upper);

  const mesh = new THREE.SkinnedMesh(geo, mat);
  mesh.name = 'rigged-hero';
  mesh.add(root);
  mesh.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton([root, spine, upper]));
  return { mesh, bones: { root, spine, upper } };
}

// 确定性骨骼姿态函数（纯函数，仅依赖帧号 f）
function poseAtFrame(bones, f, { frozen = false } = {}) {
  const t = frozen ? 0 : f / 47;
  const a = Math.sin(t * Math.PI * 2);
  const b = Math.cos(t * Math.PI * 2) - 1;
  bones.root.position.set(frozen ? 0 : 0.65 * Math.sin(t * Math.PI), 0, 0);
  bones.root.rotation.set(0, frozen ? 0 : 0.35 * a, frozen ? 0 : 0.18 * a);
  bones.spine.rotation.set(frozen ? 0 : 0.22 * b, 0, frozen ? 0 : 0.55 * a);
  bones.upper.rotation.set(frozen ? 0 : -0.18 * a, frozen ? 0 : 0.25 * a, frozen ? 0 : 0.65 * a);
}

// CPU 精确求值蒙皮顶点（调用 Three.js applyBoneTransform）并光栅化深度/视图法线与 2D 包围盒参考
function cpuSkinnedReference(THREE, mesh, camera, w, h) {
  mesh.updateMatrixWorld(true);
  mesh.skeleton.update();
  camera.updateMatrixWorld(true);

  const geo = mesh.geometry;
  const posAttr = geo.attributes.position;
  const normAttr = geo.attributes.normal;
  const count = posAttr.count;
  const viewPos = new Array(count);
  const viewNorm = new Array(count);
  const screenPos = new Array(count);

  const mvMat = new THREE.Matrix4().multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
  const boneMat = new THREE.Matrix4();
  const skinMat = new THREE.Matrix4();
  const normalMat = new THREE.Matrix3();
  const sIdx = geo.attributes.skinIndex;
  const sWgt = geo.attributes.skinWeight;
  const boneMats = mesh.skeleton.boneMatrices;

  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let i = 0; i < count; i++) {
    const v = new THREE.Vector3().fromBufferAttribute(posAttr, i);
    mesh.applyBoneTransform(i, v);
    const vp = v.clone().applyMatrix4(mvMat);
    viewPos[i] = vp;

    const ndc = v.clone().applyMatrix4(mesh.matrixWorld).project(camera);
    const sx = (ndc.x * 0.5 + 0.5) * w;
    const sy = (0.5 - ndc.y * 0.5) * h;
    screenPos[i] = [sx, sy];
    if (sx < minX) minX = sx;
    if (sx > maxX) maxX = sx;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;

    // CPU 蒙皮法线（与 Three.js WebGL2/WebGPU skinnormal_vertex 严格同式：bindMatrixInverse * skinMat * bindMatrix 线性变换后乘视图法线矩阵）
    skinMat.set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    const se = skinMat.elements;
    for (let k = 0; k < 4; k++) {
      const wk = sWgt.getComponent(i, k);
      if (wk === 0) continue;
      const bi = sIdx.getComponent(i, k) * 16;
      for (let m = 0; m < 16; m++) se[m] += boneMats[bi + m] * wk;
    }
    boneMat.copy(mesh.bindMatrixInverse).multiply(skinMat).multiply(mesh.bindMatrix);
    normalMat.getNormalMatrix(mvMat);
    const n = new THREE.Vector3().fromBufferAttribute(normAttr, i).transformDirection(boneMat).applyMatrix3(normalMat).normalize();
    viewNorm[i] = n;
  }

  // CPU 精确三角形光栅化（透视校正深度与视空间法线），与 WebGPU 左上角像素中心 (x+0.5, y+0.5) 对齐
  const depthBuf = new Float32Array(w * h);
  const normBuf = new Float32Array(w * h * 3);
  const maskBuf = new Uint8Array(w * h);
  depthBuf.fill(Infinity);

  const index = geo.index;
  const triCount = index ? index.count / 3 : count / 3;
  const edge = (ax, ay, bx, by, px, py) => (px - ax) * (by - ay) - (py - ay) * (bx - ax);

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const [x0, y0] = screenPos[i0], [x1, y1] = screenPos[i1], [x2, y2] = screenPos[i2];
    const area = edge(x0, y0, x1, y1, x2, y2);
    // edge(a,b,c) = (cx-ax)*(by-ay) - (cy-ay)*(bx-ax)；屏幕 Y 向下时 CCW 正面三角形 area > 0（背面剔除 area <= 0）
    if (area <= 1e-6) continue;
    const invA = 1 / area;
    const z0 = -viewPos[i0].z, z1 = -viewPos[i1].z, z2 = -viewPos[i2].z;
    if (z0 <= 0 || z1 <= 0 || z2 <= 0) continue;
    const iz0 = 1 / z0, iz1 = 1 / z1, iz2 = 1 / z2;
    const n0 = viewNorm[i0], n1 = viewNorm[i1], n2 = viewNorm[i2];

    const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const bx1 = Math.min(w - 1, Math.ceil(Math.max(x0, x1, x2)));
    const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const by1 = Math.min(h - 1, Math.ceil(Math.max(y0, y1, y2)));

    for (let y = by0; y <= by1; y++) {
      const py = y + 0.5;
      for (let x = bx0; x <= bx1; x++) {
        const px = x + 0.5;
        const w0 = edge(x1, y1, x2, y2, px, py) * invA;
        const w1 = edge(x2, y2, x0, y0, px, py) * invA;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-5 || w1 < -1e-5 || w2 < -1e-5) continue;
        const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
        const z = 1 / iz;
        const p = y * w + x;
        if (z < depthBuf[p]) {
          depthBuf[p] = z;
          maskBuf[p] = 1;
          // 透视校正插值视图空间法线
          const nx = (w0 * n0.x * iz0 + w1 * n1.x * iz1 + w2 * n2.x * iz2) * z;
          const ny = (w0 * n0.y * iz0 + w1 * n1.y * iz1 + w2 * n2.y * iz2) * z;
          const nz = (w0 * n0.z * iz0 + w1 * n1.z * iz1 + w2 * n2.z * iz2) * z;
          const len = Math.hypot(nx, ny, nz) || 1;
          normBuf[p * 3] = nx / len;
          normBuf[p * 3 + 1] = ny / len;
          normBuf[p * 3 + 2] = nz / len;
        }
      }
    }
  }

  return {
    bbox: [Math.max(0, minX), Math.max(0, minY), Math.min(w, maxX), Math.min(h, maxY)],
    depthBuf,
    normBuf,
    maskBuf,
  };
}

function bboxOfIdBuffer(idDepthF32, w, h, wantId = null) {
  let minX = w, minY = h, maxX = -1, maxY = -1, count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const id = Math.round(idDepthF32[i]) + Math.round(idDepthF32[i + 1]) * 2048;
      if (wantId !== null ? id === wantId : id >= 1) {
        if (x < minX) minX = x;
        if (x + 1 > maxX) maxX = x + 1;
        if (y < minY) minY = y;
        if (y + 1 > maxY) maxY = y + 1;
        count++;
      }
    }
  }
  return count ? [minX, minY, maxX, maxY] : null;
}

function bboxIou(a, b) {
  if (!a || !b) return 0;
  const ix0 = Math.max(a[0], b[0]), iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[2], b[2]), iy1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const uni = areaA + areaB - inter;
  return uni > 0 ? inter / uni : 0;
}

// 对比 GPU auxPass（id/depth/normal）与 CPU 精确蒙皮参考（内像素剔除 1px 光栅边缘避免跨面法线跳变）
function compareAuxVsCpu(idDepthF32, normalF32, cpuRef, w, h) {
  const gpuBbox = bboxOfIdBuffer(idDepthF32, w, h);
  const iou = bboxIou(gpuBbox, cpuRef.bbox);

  let maxDepthRel = 0;
  let sumSqAngleDeg = 0;
  let interiorSamples = 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      if (!cpuRef.maskBuf[p]) continue;
      // 仅采样 4 邻域均落在角色内部、深度连续且不在 90° 盒体硬棱 1px 交界处的像素（避免硬棱亚像素归属抖动）
      if (!cpuRef.maskBuf[p - 1] || !cpuRef.maskBuf[p + 1] || !cpuRef.maskBuf[p - w] || !cpuRef.maskBuf[p + w]) continue;
      const cz = cpuRef.depthBuf[p];
      if (Math.abs(cpuRef.depthBuf[p - 1] - cz) > 0.15 || Math.abs(cpuRef.depthBuf[p + 1] - cz) > 0.15 ||
          Math.abs(cpuRef.depthBuf[p - w] - cz) > 0.15 || Math.abs(cpuRef.depthBuf[p + w] - cz) > 0.15) continue;
      const cnx = cpuRef.normBuf[p * 3], cny = cpuRef.normBuf[p * 3 + 1], cnz = cpuRef.normBuf[p * 3 + 2];
      const dotNb = q => cnx * cpuRef.normBuf[q * 3] + cny * cpuRef.normBuf[q * 3 + 1] + cnz * cpuRef.normBuf[q * 3 + 2];
      if (dotNb(p - 1) < 0.9 || dotNb(p + 1) < 0.9 || dotNb(p - w) < 0.9 || dotNb(p + w) < 0.9) continue;

      const i4 = p * 4;
      const gid = Math.round(idDepthF32[i4]) + Math.round(idDepthF32[i4 + 1]) * 2048;
      if (gid < 1) {
        // GPU 在 CPU 内部像素处完全漏画（例如跳蒙皮或冻在 bind pose）
        maxDepthRel = Math.max(maxDepthRel, 1.0);
        sumSqAngleDeg += 90 * 90;
        interiorSamples++;
        continue;
      }
      const gz = idDepthF32[i4 + 2];
      const rel = Math.abs(gz - cz) / Math.max(cz, 1e-4);
      if (rel > maxDepthRel) maxDepthRel = rel;

      const gx = normalF32[i4], gy = normalF32[i4 + 1], gzN = normalF32[i4 + 2];
      const glen = Math.hypot(gx, gy, gzN) || 1;
      const dot = Math.max(-1, Math.min(1,
        (gx / glen) * cpuRef.normBuf[p * 3] +
        (gy / glen) * cpuRef.normBuf[p * 3 + 1] +
        (gzN / glen) * cpuRef.normBuf[p * 3 + 2]));
      const angDeg = Math.acos(dot) * (180 / Math.PI);
      sumSqAngleDeg += angDeg * angDeg;
      interiorSamples++;
    }
  }

  return {
    bbox2dIou: iou,
    depthRelError: interiorSamples ? maxDepthRel : 1,
    normalAngleRmsDeg: interiorSamples ? Math.sqrt(sumSqAngleDeg / interiorSamples) : 90,
    interiorSamples,
  };
}

test('SkinnedMesh 辅助通道一致性：objectId（双遍/MRT/auxPass）、线性深度与视图法线均与 CPU 蒙皮几何严密吻合', { timeout: 120000 }, async t => {
  if (why) return t.skip(`离屏 WebGPU 不可用：${why}`);
  const { THREE, TSL } = gpu;
  const { renderer } = host;

  const shared = makeToonShared({ THREE, TSL });
  const kind = toonKind({ THREE, TSL }, { shared });
  const charMat = kind.make({ color: '#d84a38', shade1: '#6e221b', step1: 0.45 });
  const { mesh: hero, bones } = buildRiggedCharacter(THREE, charMat);
  kind.bind(hero, charMat, { castShadow: true, receiveShadow: true, outline: true });

  const scene = new THREE.Scene();
  scene.add(hero);
  const camera = new THREE.PerspectiveCamera(42, W / H, 0.5, 40);
  camera.position.set(0, 2.2, 9.5);
  camera.lookAt(0, 2.0, 0);

  const ids = createIdPass({ THREE, TSL, renderer });
  const auxRt = ids.createAuxTarget(W, H);
  const idRt = new THREE.RenderTarget(W, H, {
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType),
  });
  const mrtRt = new THREE.RenderTarget(W, H, {
    count: 2,
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType),
  });
  mrtRt.textures[0].name = 'output';
  mrtRt.textures[1].name = 'inkId';

  try {
    // 静态场景零开销验证 + 未挂入场景的独立骨树同步与 backgroundNode 隔离验证
    const staticScene = new THREE.Scene();
    staticScene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    assert.equal(ids.syncSkeletons(staticScene), 0, '静态场景 syncSkeletons 应直接返回 0');

    const detachedRoot = new THREE.Bone();
    const detachedGeo = new THREE.BoxGeometry(1, 1, 1);
    const dn = detachedGeo.attributes.position.count;
    detachedGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(dn * 4), 4));
    const dw = new Float32Array(dn * 4); for (let i = 0; i < dn; i++) dw[i * 4] = 1;
    detachedGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(dw, 4));
    const detachedMesh = new THREE.SkinnedMesh(detachedGeo, new THREE.MeshBasicMaterial());
    detachedRoot.updateMatrixWorld(true);
    detachedMesh.updateMatrixWorld(true);
    detachedMesh.bind(new THREE.Skeleton([detachedRoot]));
    const detachedScene = new THREE.Scene();
    detachedScene.add(detachedMesh);
    detachedRoot.position.x = 3;
    assert.equal(ids.syncSkeletons(detachedScene), 1);
    assert.ok(Math.abs(detachedMesh.skeleton.boneMatrices[12] - 3) < 1e-6, '未挂入场景的独立骨树也应同步更新');
    detachedGeo.dispose(); detachedMesh.material.dispose();

    scene.backgroundNode = TSL.vec4(1, 0, 1, 1);
    poseAtFrame(bones, 0);
    ids.renderAux(scene, camera, auxRt);
    const bgCheck = await renderer.readRenderTargetPixelsAsync(auxRt, 0, 0, W, H, 0);
    assert.deepEqual([...bgCheck.slice(0, 4)], [0, 0, 0, 0], 'renderAux 期间必须忽略 backgroundNode 保持空白背景全 0');
    scene.backgroundNode = null;

    // alphaMap + opacity <= alphaTest 裁切规则与主遍一致（opacity=0.25, alphaTest=0.5 必须整面剔除）
    const whiteAlpha = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
    whiteAlpha.needsUpdate = true;
    const cutMat = new THREE.MeshBasicMaterial({ alphaMap: whiteAlpha, opacity: 0.25, alphaTest: 0.5 });
    const cutMesh = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), cutMat);
    cutMesh.position.set(0, 2.0, 2);
    cutMesh.userData.outline = true;
    const cutScene = new THREE.Scene();
    cutScene.add(cutMesh);
    ids.renderAux(cutScene, camera, auxRt);
    const cutPx = await renderer.readRenderTargetPixelsAsync(auxRt, 0, 0, W, H, 0);
    const mid = (Math.floor(H / 2) * W + Math.floor(W / 2)) * 4;
    assert.equal(cutPx[mid] + cutPx[mid + 1] + cutPx[mid + 2], 0, 'opacity <= alphaTest 时辅助遍应与主遍同样整面剔除');
    whiteAlpha.dispose(); cutMat.dispose(); cutMesh.geometry.dispose();

    const sampleFrames = [0, 8, 16, 24, 32, 40, 47];
    let worstIou = 1, worstDepth = 0, worstNorm = 0;

    for (const f of sampleFrames) {
      poseAtFrame(bones, f);
      // 故意不手动调 skeleton.update()，验证 ids.renderAux / ids.render / ids.renderMrt 自动同步骨骼矩阵
      ids.renderAux(scene, camera, auxRt);
      ids.render(scene, camera, idRt);
      const mrtRes = ids.renderMrt(scene, camera, mrtRt);
      assert.ok(mrtRes, `帧 ${f} SkinnedMesh 应支持 renderMrt`);

      const [idDepthPx, normPx, idOnlyPx, mrtIdPx] = await Promise.all([
        renderer.readRenderTargetPixelsAsync(auxRt, 0, 0, W, H, 0),
        renderer.readRenderTargetPixelsAsync(auxRt, 0, 0, W, H, 1),
        renderer.readRenderTargetPixelsAsync(idRt, 0, 0, W, H),
        renderer.readRenderTargetPixelsAsync(mrtRt, 0, 0, W, H, 1),
      ]);

      // 校验 idPass 双遍、idPass.renderMrt 与 renderAux 的 objectId 掩码逐像素一致
      let maskDiff = 0;
      for (let i = 0; i < W * H; i++) {
        const aId = Math.round(idDepthPx[i * 4]) + Math.round(idDepthPx[i * 4 + 1]) * 2048;
        const bId = THREE.DataUtils.fromHalfFloat(idOnlyPx[i * 4]) + THREE.DataUtils.fromHalfFloat(idOnlyPx[i * 4 + 1]) * 2048;
        const cId = THREE.DataUtils.fromHalfFloat(mrtIdPx[i * 4]) + THREE.DataUtils.fromHalfFloat(mrtIdPx[i * 4 + 1]) * 2048;
        if (aId !== bId || aId !== cId) maskDiff++;
      }
      assert.equal(maskDiff, 0, `帧 ${f} renderAux / idPass / renderMrt 的 objectId 掩码存在 ${maskDiff} 处差异`);

      const cpuRef = cpuSkinnedReference(THREE, hero, camera, W, H);
      const stats = compareAuxVsCpu(idDepthPx, normPx, cpuRef, W, H);
      assert.ok(stats.interiorSamples > 200, `帧 ${f} 有效采样像素不足: ${stats.interiorSamples}`);
      worstIou = Math.min(worstIou, stats.bbox2dIou);
      worstDepth = Math.max(worstDepth, stats.depthRelError);
      worstNorm = Math.max(worstNorm, stats.normalAngleRmsDeg);
    }

    assert.ok(worstIou >= 0.95, `bbox2d IoU 低于 0.95: ${worstIou}`);
    assert.ok(worstDepth <= 1e-3, `depthRelError 超过 1e-3: ${worstDepth}`);
    assert.ok(worstNorm <= 1.0, `normalAngleRmsDeg 超过 1.0°: ${worstNorm}`);
    t.diagnostic(`skinning-aux worst across ${sampleFrames.length} frames: bbox2dIoU=${worstIou.toFixed(4)}, depthRelError=${worstDepth.toExponential(2)}, normalAngleRmsDeg=${worstNorm.toFixed(4)}°`);
  } finally {
    ids.dispose();
    auxRt.depthTexture.dispose(); auxRt.dispose();
    idRt.depthTexture.dispose(); idRt.dispose();
    mrtRt.depthTexture.dispose(); mrtRt.dispose();
    charMat.dispose();
  }
});

test('SkinnedMesh 阴影投射一致性：骨骼旋转及 toon vertexBegin 前置位移均同步驱动地面阴影', { timeout: 120000 }, async t => {
  if (why) return t.skip(`离屏 WebGPU 不可用：${why}`);
  const { THREE, TSL } = gpu;
  const { renderer } = host;
  const prevShadowEnabled = renderer.shadowMap.enabled;
  const prevShadowType = renderer.shadowMap.type;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const shared = makeToonShared({ THREE, TSL });
  const kind = toonKind({ THREE, TSL }, { shared });
  const uShift = TSL.uniform(0);
  const heroMat = kind.make({
    color: '#d84a38', shade1: '#6e221b', step1: 0.45, castShade: 0.85, shadowDepth: 0.85,
    tsl: { vertexBegin(v) { v.pos.x.addAssign(uShift); } },
  });
  const gndMat = kind.make({ color: '#d0d0d0', shade1: '#353535', step1: 0.45, castShade: 1.0, shadowDepth: 0.9 });

  const { mesh: hero, bones } = buildRiggedCharacter(THREE, heroMat);
  kind.bind(hero, heroMat, { castShadow: true, receiveShadow: true, outline: true });
  const gnd = new THREE.Mesh(new THREE.PlaneGeometry(18, 18), gndMat);
  gnd.rotation.x = -Math.PI / 2;
  kind.bind(gnd, gndMat, { castShadow: false, receiveShadow: true, outline: false });

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x101010);
  const camera = new THREE.PerspectiveCamera(45, W / H, 0.5, 45);
  camera.position.set(0, 10.5, 6.5);
  camera.lookAt(0, 0, 0);

  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.position.set(5, 9, 2);
  light.castShadow = true;
  light.shadow.mapSize.set(512, 512);
  light.shadow.camera.left = -9; light.shadow.camera.right = 9;
  light.shadow.camera.top = 9; light.shadow.camera.bottom = -9;
  light.shadow.camera.near = 1; light.shadow.camera.far = 25;
  useR170Shadow(TSL, light);
  scene.add(light, hero, gnd);

  const shadowCentroidX = px => {
    let sx = 0, n = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      // 地面中性灰暗影区（排除暗背景与红色角色）
      if (px[i] > 30 && px[i] < 160 && Math.abs(px[i] - px[i + 2]) < 15) { sx += x; n++; }
    }
    return { n, cx: n ? sx / n : -1 };
  };

  const ids = createIdPass({ THREE, TSL, renderer });
  let seqFrame = 0;
  const work = {
    render() {
      ids.syncSkeletons(scene);
      renderer.render(scene, camera);
    },
  };

  try {
    // 1) 骨骼向左弯 vs 向右弯：地面阴影质心必须明显反向移动
    uShift.value = 0;
    bones.spine.rotation.set(0, 0, 0.7); bones.upper.rotation.set(0, 0, 0.7);
    const leftPx = await host.renderFrame(work, seqFrame++);
    const leftSh = shadowCentroidX(leftPx);

    bones.spine.rotation.set(0, 0, -0.7); bones.upper.rotation.set(0, 0, -0.7);
    const rightPx = await host.renderFrame(work, seqFrame++);
    const rightSh = shadowCentroidX(rightPx);

    assert.ok(leftSh.n > 150 && rightSh.n > 150, `地面阴影像素过少: left=${leftSh.n}, right=${rightSh.n}`);
    assert.ok(rightSh.cx - leftSh.cx > 8, `骨骼反向弯曲后地面阴影未明显移动: left=${leftSh.cx.toFixed(2)}, right=${rightSh.cx.toFixed(2)}`);

    // 2) toon vertexBegin 位移 uShift = +2.5：地面阴影质心必须同步右移（修复 ShadowMaterial 丢失 toonPosInit）
    bones.spine.rotation.set(0, 0, 0); bones.upper.rotation.set(0, 0, 0);
    uShift.value = 0;
    const baseSh = shadowCentroidX(await host.renderFrame(work, seqFrame++));
    uShift.value = 2.5;
    const shiftedSh = shadowCentroidX(await host.renderFrame(work, seqFrame++));

    assert.ok(shiftedSh.cx - baseSh.cx > 20, `vertexBegin 位移后地面阴影未同步右移: base=${baseSh.cx.toFixed(2)}, shifted=${shiftedSh.cx.toFixed(2)}`);
    t.diagnostic(`shadow centroid X: bendLeft=${leftSh.cx.toFixed(2)}, bendRight=${rightSh.cx.toFixed(2)}, base=${baseSh.cx.toFixed(2)}, shift+2.5=${shiftedSh.cx.toFixed(2)}`);

    // 3) 静态投影网格 + 蒙皮末端 positionNode 回归（以等价刚体/单次蒙皮参考的阴影掩码 IoU 直接对拍）
    const shadowMask = px => {
      const mask = new Uint8Array(W * H);
      for (let i = 0; i < W * H; i++) {
        const j = i * 4;
        if (px[j] > 30 && px[j] < 160 && Math.abs(px[j] - px[j + 2]) < 15) mask[i] = 1;
      }
      return mask;
    };
    const maskIou = (a, b) => {
      let inter = 0, uni = 0;
      for (let i = 0; i < a.length; i++) {
        if (a[i] && b[i]) inter++;
        if (a[i] || b[i]) uni++;
      }
      return uni > 0 ? inter / uni : 0;
    };

    hero.visible = false;
    const staticGeo = new THREE.BoxGeometry(0.9, 3.2, 0.9);
    staticGeo.translate(0, 1.6, 0);

    const renderRigidBoxAtX = async x => {
      const m = kind.make({ color: '#d84a38', shade1: '#6e221b', step1: 0.45 });
      const box = new THREE.Mesh(staticGeo, m);
      box.position.x = x;
      kind.bind(box, m, { castShadow: true, receiveShadow: true, outline: true });
      scene.add(box);
      try { return shadowMask(await host.renderFrame(work, seqFrame++)); }
      finally { scene.remove(box); m.dispose(); }
    };

    // 3a) vertexBegin(+3.0) + 末端 positionNode(-2.5)：阴影掩码与刚体 x=-2.5 逐像素重合
    const refLeft = await renderRigidBoxAtX(-2.5);
    const matPosOverride = kind.make({
      color: '#d84a38', shade1: '#6e221b', step1: 0.45,
      tsl: { vertexBegin(v) { v.pos.x.addAssign(3.0); } },
    });
    matPosOverride.positionNode = TSL.positionGeometry.add(TSL.vec3(-2.5, 0, 0));
    const staticBoxA = new THREE.Mesh(staticGeo, matPosOverride);
    kind.bind(staticBoxA, matPosOverride, { castShadow: true, receiveShadow: true, outline: true });
    scene.add(staticBoxA);
    const posOverrideMask = shadowMask(await host.renderFrame(work, seqFrame++));
    scene.remove(staticBoxA);
    matPosOverride.dispose();
    const iouPosOverride = maskIou(posOverrideMask, refLeft);
    assert.ok(iouPosOverride >= 0.99, `静态网格 vertexBegin + positionNode 阴影掩码应与刚体 x=-2.5 重合，实得 IoU=${iouPosOverride.toFixed(4)}`);

    // 3b) vertexNormal(+X) → vertexBegin(v.normal * 2.5)：阴影掩码与刚体 x=+2.5 逐像素重合
    const refRight = await renderRigidBoxAtX(2.5);
    const matNormDisp = kind.make({
      color: '#d84a38', shade1: '#6e221b', step1: 0.45,
      tsl: {
        vertexNormal(v) { v.normal.assign(TSL.vec3(1, 0, 0)); },
        vertexBegin(v) { v.pos.addAssign(v.normal.mul(2.5)); },
      },
    });
    const staticBoxB = new THREE.Mesh(staticGeo, matNormDisp);
    kind.bind(staticBoxB, matNormDisp, { castShadow: true, receiveShadow: true, outline: true });
    scene.add(staticBoxB);
    const normDispMask = shadowMask(await host.renderFrame(work, seqFrame++));
    scene.remove(staticBoxB);
    matNormDisp.dispose();
    const iouNormDisp = maskIou(normDispMask, refRight);
    assert.ok(iouNormDisp >= 0.99, `静态网格 vertexNormal → vertexBegin 阴影掩码应与刚体 x=+2.5 重合，实得 IoU=${iouNormDisp.toFixed(4)}`);

    // 3c) vertexBegin 直接写入公开可写的 v.normal（防阴影遍对只读顶点输入 normal 写入导致 WGSL 拒编）
    const refShift18 = await renderRigidBoxAtX(1.8);
    const matWriteNorm = kind.make({
      color: '#d84a38', shade1: '#6e221b', step1: 0.45,
      tsl: {
        vertexBegin(v) {
          v.normal.x.addAssign(0.25);
          v.pos.x.addAssign(1.8);
        },
      },
    });
    const staticBoxC = new THREE.Mesh(staticGeo, matWriteNorm);
    kind.bind(staticBoxC, matWriteNorm, { castShadow: true, receiveShadow: true, outline: true });
    scene.add(staticBoxC);
    const writeNormMask = shadowMask(await host.renderFrame(work, seqFrame++));
    scene.remove(staticBoxC);
    matWriteNorm.dispose();
    staticGeo.dispose();
    assert.equal(host.isFaulted(), false, 'vertexBegin 写入 v.normal 阴影着色器不得触发 GPU 编译失败');
    const iouWriteNorm = maskIou(writeNormMask, refShift18);
    assert.ok(iouWriteNorm >= 0.99, `vertexBegin 写入 v.normal 阴影掩码应与刚体 x=+1.8 重合，实得 IoU=${iouWriteNorm.toFixed(4)}`);

    // 3d) SkinnedMesh + vertexBegin + 读 normalLocal 的末端 positionNode（无 vertexNormal）：
    //     防阴影遍对 normalLocal 二次蒙皮，直接对照无 vertexBegin 的单次蒙皮参考阴影掩码
    hero.visible = true;
    bones.spine.rotation.set(0, 0, 0.85);
    bones.upper.rotation.set(0, 0, 0.85);
    const prevHeroMat = hero.material;

    const skinRefMat = kind.make({ color: '#d84a38', shade1: '#6e221b', step1: 0.45 });
    skinRefMat.positionNode = TSL.positionLocal.add(TSL.normalLocal.mul(0.8));
    hero.material = skinRefMat;
    const skinRefMask = shadowMask(await host.renderFrame(work, seqFrame++));

    const skinHookMat = kind.make({
      color: '#d84a38', shade1: '#6e221b', step1: 0.45,
      tsl: { vertexBegin(v) { v.pos.x.addAssign(0); } },
    });
    skinHookMat.positionNode = TSL.positionLocal.add(TSL.normalLocal.mul(0.8));
    hero.material = skinHookMat;
    const skinHookMask = shadowMask(await host.renderFrame(work, seqFrame++));

    hero.material = prevHeroMat;
    skinRefMat.dispose();
    skinHookMat.dispose();
    const iouSkinNormPos = maskIou(skinHookMask, skinRefMask);
    assert.ok(iouSkinNormPos >= 0.99, `SkinnedMesh + vertexBegin + normalLocal positionNode 阴影不得二次蒙皮偏离，实得 IoU=${iouSkinNormPos.toFixed(4)}`);
    t.diagnostic(`shadow mask IoU parity: posOverride=${iouPosOverride.toFixed(4)}, normDisp=${iouNormDisp.toFixed(4)}, writeNormal=${iouWriteNorm.toFixed(4)}, skinNormalPosNode=${iouSkinNormPos.toFixed(4)}`);
  } finally {
    ids.dispose();
    renderer.shadowMap.enabled = prevShadowEnabled;
    renderer.shadowMap.type = prevShadowType;
    heroMat.dispose(); gndMat.dispose();
  }
});

test('48 帧蒙皮实测与四通道 orderRuns：真实读回满足 Gate 2 蒙皮与确定性阈值，两条真实 GPU 负对照全部击穿阈值', { timeout: 180000 }, async t => {
  if (why) return t.skip(`离屏 WebGPU 不可用：${why}`);
  const { THREE, TSL } = gpu;
  const g2 = RASTER_GATES.gates.gate2.thresholds;

  const hashBytes = (tag, typedArray) => createHash('sha256')
    .update(tag)
    .update(Buffer.from(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength))
    .digest('hex');

  function makeSceneRig(targetHost) {
    const { renderer } = targetHost;
    const shared = makeToonShared({ THREE, TSL });
    const kind = toonKind({ THREE, TSL }, { shared });
    const charMat = kind.make({ color: '#d84a38', shade1: '#6e221b', step1: 0.45 });
    const { mesh: hero, bones } = buildRiggedCharacter(THREE, charMat);
    kind.bind(hero, charMat, { castShadow: true, receiveShadow: true, outline: true });
    const unskinned = new THREE.Mesh(hero.geometry, charMat);
    unskinned.userData.outline = true;
    unskinned.visible = false;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x181c24);
    const camera = new THREE.PerspectiveCamera(42, W / H, 0.5, 40);
    camera.position.set(0, 2.2, 9.5);
    camera.lookAt(0, 2.0, 0);
    const light = new THREE.DirectionalLight(0xffffff, 1);
    light.position.set(4, 7, 5);
    scene.add(light, hero, unskinned);

    const ids = createIdPass({ THREE, TSL, renderer });
    const auxRt = ids.createAuxTarget(W, H);
    return {
      scene, camera, hero, bones, unskinned, ids, auxRt, charMat,
      async captureAll4(f) {
        const work = {
          render() {
            poseAtFrame(bones, f);
            ids.syncSkeletons(scene);
            renderer.render(scene, camera);
          },
        };
        const colorPx = await targetHost.renderFrame(work, f);
        ids.renderAux(scene, camera, auxRt);
        const [idDepthPx, normPx] = await Promise.all([
          renderer.readRenderTargetPixelsAsync(auxRt, 0, 0, W, H, 0),
          renderer.readRenderTargetPixelsAsync(auxRt, 0, 0, W, H, 1),
        ]);
        // 分离 objectId 与 linearDepth 各自计算逐字节哈希，连同 color 与 normal 四通道全量比对
        const idOnly = new Float32Array(W * H * 2);
        const depthOnly = new Float32Array(W * H);
        for (let i = 0; i < W * H; i++) {
          idOnly[i * 2] = idDepthPx[i * 4];
          idOnly[i * 2 + 1] = idDepthPx[i * 4 + 1];
          depthOnly[i] = idDepthPx[i * 4 + 2];
        }
        return {
          color: rgb8Hash(colorPx, W, H),
          objectId: hashBytes('ID32\n', idOnly),
          depth: hashBytes('DEPTH32\n', depthOnly),
          normal: hashBytes('NORM32\n', normPx),
        };
      },
      dispose() {
        ids.dispose();
        auxRt.depthTexture.dispose();
        auxRt.dispose();
        charMat.dispose();
      },
    };
  }

  const rig = makeSceneRig(host);
  const { renderer } = host;

  try {
    // 1) 四通道（color / objectId / depth / normal）orderRuns：顺序、乱序与全新独立宿主单帧逐位 0 diff
    const seqOrder = [0, 9, 18, 27, 36, 47];
    const seqMap = new Map();
    for (const f of seqOrder) seqMap.set(f, await rig.captureAll4(f));

    let orderDiffCount = 0;
    for (const f of [36, 9, 47, 18, 0, 27]) {
      const got = await rig.captureAll4(f);
      const ref = seqMap.get(f);
      if (got.color !== ref.color || got.objectId !== ref.objectId || got.depth !== ref.depth || got.normal !== ref.normal) {
        orderDiffCount++;
      }
    }
    for (const f of [18, 36]) {
      const singleHost = await createHost({ gpu, width: W, height: H });
      const singleRig = makeSceneRig(singleHost);
      try {
        const got = await singleRig.captureAll4(f);
        const ref = seqMap.get(f);
        if (got.color !== ref.color || got.objectId !== ref.objectId || got.depth !== ref.depth || got.normal !== ref.normal) {
          orderDiffCount++;
        }
      } finally {
        singleRig.dispose();
        await singleHost.dispose();
      }
    }
    assert.equal(orderDiffCount, g2.orderRunsDiffCountMax, `四通道 orderRuns（顺序/独立单帧/乱序）存在 ${orderDiffCount} 处差异`);

    // 2) 全 48 帧实测真实蒙皮一致性 + 两条真实 GPU 负对照（不伪造 1080p 或固定主色分数）
    let minIou = 1, maxDepth = 0, maxNorm = 0;
    let frzMinIou = 1, frzMaxDepth = 0, frzMaxNorm = 0;
    let skipMinIou = 1, skipMaxDepth = 0, skipMaxNorm = 0;

    for (let f = 0; f < 48; f++) {
      rig.hero.visible = true; rig.unskinned.visible = false;
      poseAtFrame(rig.bones, f, { frozen: false });
      const cpuRef = cpuSkinnedReference(THREE, rig.hero, rig.camera, W, H);
      rig.ids.renderAux(rig.scene, rig.camera, rig.auxRt);
      const [idDepthPx, normPx] = await Promise.all([
        renderer.readRenderTargetPixelsAsync(rig.auxRt, 0, 0, W, H, 0),
        renderer.readRenderTargetPixelsAsync(rig.auxRt, 0, 0, W, H, 1),
      ]);
      const ok = compareAuxVsCpu(idDepthPx, normPx, cpuRef, W, H);
      minIou = Math.min(minIou, ok.bbox2dIou);
      maxDepth = Math.max(maxDepth, ok.depthRelError);
      maxNorm = Math.max(maxNorm, ok.normalAngleRmsDeg);

      // 负对照 A：freeze-bind-pose（真实 GPU 冻骨渲染）
      poseAtFrame(rig.bones, f, { frozen: true });
      rig.ids.renderAux(rig.scene, rig.camera, rig.auxRt);
      const [frzIdDepth, frzNorm] = await Promise.all([
        renderer.readRenderTargetPixelsAsync(rig.auxRt, 0, 0, W, H, 0),
        renderer.readRenderTargetPixelsAsync(rig.auxRt, 0, 0, W, H, 1),
      ]);
      const frz = compareAuxVsCpu(frzIdDepth, frzNorm, cpuRef, W, H);
      frzMinIou = Math.min(frzMinIou, frz.bbox2dIou);
      frzMaxDepth = Math.max(frzMaxDepth, frz.depthRelError);
      frzMaxNorm = Math.max(frzMaxNorm, frz.normalAngleRmsDeg);

      // 负对照 B：skip-skinning-aux-or-shadow（真实 GPU 辅助通道跳过蒙皮）
      rig.hero.visible = false; rig.unskinned.visible = true;
      rig.ids.renderAux(rig.scene, rig.camera, rig.auxRt);
      const [skipIdDepth, skipNorm] = await Promise.all([
        renderer.readRenderTargetPixelsAsync(rig.auxRt, 0, 0, W, H, 0),
        renderer.readRenderTargetPixelsAsync(rig.auxRt, 0, 0, W, H, 1),
      ]);
      const skip = compareAuxVsCpu(skipIdDepth, skipNorm, cpuRef, W, H);
      skipMinIou = Math.min(skipMinIou, skip.bbox2dIou);
      skipMaxDepth = Math.max(skipMaxDepth, skip.depthRelError);
      skipMaxNorm = Math.max(skipMaxNorm, skip.normalAngleRmsDeg);
    }

    assert.ok(minIou >= g2.skinning.bbox2dIouMin, `48 帧最差 bbox2dIoU=${minIou} 未满足 >= ${g2.skinning.bbox2dIouMin}`);
    assert.ok(maxDepth <= g2.skinning.depthRelErrorMax, `48 帧最差 depthRelError=${maxDepth} 未满足 <= ${g2.skinning.depthRelErrorMax}`);
    assert.ok(maxNorm <= g2.skinning.normalAngleRmsDegMax, `48 帧最差 normalAngleRmsDeg=${maxNorm} 未满足 <= ${g2.skinning.normalAngleRmsDegMax}`);

    // 两条真实负对照均必须在多项指标上击穿 Gate 2 阈值
    assert.ok(frzMinIou < g2.skinning.bbox2dIouMin && frzMaxDepth > g2.skinning.depthRelErrorMax && frzMaxNorm > g2.skinning.normalAngleRmsDegMax,
      `freeze-bind-pose 负对照未击穿阈值: iou=${frzMinIou}, depth=${frzMaxDepth}, norm=${frzMaxNorm}`);
    assert.ok(skipMinIou < g2.skinning.bbox2dIouMin && skipMaxDepth > g2.skinning.depthRelErrorMax && skipMaxNorm > g2.skinning.normalAngleRmsDegMax,
      `skip-skinning-aux-or-shadow 负对照未击穿阈值: iou=${skipMinIou}, depth=${skipMaxDepth}, norm=${skipMaxNorm}`);

    t.diagnostic(`48f (${W}x${H}) skinning + 4-ch orderRuns passed: minIoU=${minIou.toFixed(4)}, maxDepthRel=${maxDepth.toExponential(2)}, maxNormDeg=${maxNorm.toFixed(4)}°; neg freezeMinIoU=${frzMinIou.toFixed(4)}, skipMinIoU=${skipMinIou.toFixed(4)}`);
  } finally {
    rig.dispose();
  }
});
