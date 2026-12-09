// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/{ink-edges.ts:20-107,backdrop.ts:19-35}

// 统一分层 AOV 风格化管线（TSL / WebGPU）：
// 1. 复用自适应 8×8 / 16×16 零漂移粗块剪枝（4K 选 TILE=16，HalfFloat 打包 <= 255 无损），替换旧 layers.js 暴力双循环；
// 2. Kuwahara 关闭或 strength <= 0 时整遍跳过（不再浪费全屏 Pass）；
// 3. 同时消费 16-bit PNG 与线性 Float32 / EXR AOV 分层缓冲。

import { decodeLayerPng, readBytes } from '../io.mjs';
import { createFullscreen, glCoord } from './pass.js';
import { noise } from './noise.js';
import { kuwahara } from './kuwahara.js';
import { createPaper } from './paper.js';
import { linVec } from './color.js';

export async function decodePng(bytes) {
  return decodeLayerPng(bytes);
}

/** 自适应粗块边长：4K 及以上选 16，以下选 8。 */
export function layerTileSize(width, height) {
  return (width >= 3840 || height >= 2160) ? 16 : 8;
}

/** 块膨胀半径（单位：tile 块），严格覆盖两重 vnoise 域扭曲（±1.3|wobble|）与笔画窗口 SR。 */
export function layerTilePad(sr, wobble, tile) {
  const reachPx = Math.max(0, sr) + Math.ceil(1.3 * Math.abs(wobble) + 0.5);
  return Math.ceil(reachPx / tile);
}

export async function loadLayers(dir, frame = 0, fetchBytes = (u) => readBytes(u)) {
  const cleanDir = String(dir).replace(/\/+$/, '');
  const base = `${cleanDir}/${String(frame).padStart(6, '0')}`;
  const [color, depth, ids, normal, metaBytes] = await Promise.all([
    fetchBytes(`${base}.png`).then(decodePng),
    fetchBytes(`${base}.depth.png`).then(decodePng),
    fetchBytes(`${base}.object_index.png`).then(decodePng),
    fetchBytes(`${base}.view_normal.png`).then(decodePng),
    fetchBytes(`${cleanDir}/meta.json`),
  ]);
  const meta = JSON.parse(new globalThis.TextDecoder('utf-8').decode(metaBytes));
  const fr = meta.frames?.find((f) => f.index === Number(frame)) ?? meta.frames?.[0];
  if (!fr?.depth_unit_m) throw new Error(`meta.json 里找不到第 ${frame} 帧的 depth_unit_m`);
  return { color, depth, ids, normal, depthUnit: fr.depth_unit_m, width: color.width, height: color.height };
}

const D_OUT = { width: 2.4, color: '#1b1a22', tint: 0.35, wobble: 1.6, warp: 60, boilFps: 12, pressure: 0.25, inner: 0.55, depthThreshold: 0.03, normalThreshold: 0.5, opacity: 1 };
const D_TOON = { bands: 3, soft: 0.07, lo: 0.35, hi: 0.92, sky: 0 };
const D_KUWA = { radius: 3, strength: 1, q: 8 };
const D_PAPER = { strength: 0.1, scale: 1 };
const VIEWS = { final: 0, color: 1, ids: 2, edge: 3, toon: 4 };
const opt = (v, d) => (v === false ? null : { ...d, ...(v === true || v == null ? {} : v) });

function expandRgbaLayer(img, n, alphaByte) {
  if (img?.data instanceof Float32Array) {
    const ch = img.channels ?? 4;
    const out = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      out[i * 4] = img.data[i * ch];
      out[i * 4 + 1] = img.data[i * ch + Math.min(1, ch - 1)];
      out[i * 4 + 2] = img.data[i * ch + Math.min(2, ch - 1)];
      out[i * 4 + 3] = ch >= 4 ? img.data[i * ch + 3] : (alphaByte / 255);
    }
    return { data: out, isFloat: true };
  }
  const out = new Uint8Array(n * 4);
  const ch = img.channels;
  for (let i = 0; i < n; i++) {
    out[i * 4] = img.data[i * ch];
    out[i * 4 + 1] = img.data[i * ch + Math.min(1, ch - 1)];
    out[i * 4 + 2] = img.data[i * ch + Math.min(2, ch - 1)];
    out[i * 4 + 3] = alphaByte;
  }
  return { data: out, isFloat: false };
}

export function createLayerLook({ THREE, TSL, renderer }, w, h, o = {}) {
  const {
    Fn, If, Loop, uniform, texture, float, int, uint, vec2, vec3, vec4, ivec2,
    screenCoordinate, clamp, abs, dot, min, max, mix, floor, ceil, length, normalize, smoothstep, select, sRGBTransferEOTF,
  } = TSL;

  const TILE = layerTileSize(w, h);
  const SHIFT = TILE === 16 ? 4 : 3;
  const TW = Math.ceil(w / TILE);
  const TH = Math.ceil(h / TILE);
  const fullTiles = (w % TILE === 0) && (h % TILE === 0);

  const fx = createFullscreen({ THREE, renderer });
  const { h21, vnoise } = noise(TSL);
  const paper = createPaper({ THREE, TSL, renderer }, { image: o.paper ?? null });
  paper.resize(w, h);

  const NEAREST = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
  const T = {
    edge: new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, ...NEAREST }),
    tile0: new THREE.RenderTarget(TW, TH, { type: THREE.HalfFloatType, depthBuffer: false, ...NEAREST }),
    tileH: new THREE.RenderTarget(TW, TH, { type: THREE.HalfFloatType, depthBuffer: false, ...NEAREST }),
    tileReach: new THREE.RenderTarget(TW, TH, { type: THREE.HalfFloatType, depthBuffer: false, ...NEAREST }),
    line: new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }),
    kuwa: new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }),
  };

  const dummyByte = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); dummyByte.needsUpdate = true;
  const dummyFloat = new THREE.DataTexture(new Float32Array([1]), 1, 1, THREE.RedFormat, THREE.FloatType); dummyFloat.needsUpdate = true;

  const tColor = texture(dummyByte);
  const tDepth = texture(dummyFloat);
  const tId = texture(dummyFloat);
  const tNormal = texture(dummyByte);
  const tEdge = texture(T.edge.texture);
  const tTile0 = texture(T.tile0.texture);
  const tTileH = texture(T.tileH.texture);
  const tTileReach = texture(T.tileReach.texture);
  const tLine = texture(T.line.texture);
  const tKuwa = texture(T.kuwa.texture);
  const tPaper = texture(dummyByte);
  const mx = ivec2(w - 1, h - 1);

  const U = {
    kuwaRad: uniform(3), kuwaQ: uniform(8), kuwaStr: uniform(1), texel: uniform(new THREE.Vector2(1 / w, 1 / h)),
    halfW: uniform(1), inner: uniform(0.55), depthThr: uniform(0.03), normThr: uniform(0.5), opacity: uniform(1),
    wobble: uniform(0), warp: uniform(60), pressure: uniform(0), seed: uniform(0), sr: uniform(8), tilePad: uniform(2),
    ink: uniform(new THREE.Vector3()), view: uniform(0), split: uniform(0), tint: uniform(0.35),
    paper: uniform(0), paperMid: uniform(0.5), useProcMid: uniform(1), paperSize: uniform(new THREE.Vector2(1, 1)),
    bands: uniform(3), skyBands: uniform(0), soft: uniform(0.07), lo: uniform(0.35), hi: uniform(0.92),
    encodeEotf: uniform(1),
  };

  const kuwaMats = new Map();
  const kuwaMaterial = (KR) => {
    if (!kuwaMats.has(KR)) {
      kuwaMats.set(KR, fx.material(kuwahara(TSL, {
        input: tColor, KR, radius: U.kuwaRad, q: U.kuwaQ, strength: U.kuwaStr, texel: U.texel,
      })));
    }
    return kuwaMats.get(KR);
  };

  // 边缘检测：近侧拥有权 ID 跳变 + 8-bit 重归一视空间法线折痕 + 1/z 深度二阶差分
  const edgeMat = fx.material(Fn(() => {
    const p = ivec2(screenCoordinate.xy);
    const id0 = tId.load(p).x, z0 = tDepth.load(p).x, iz0 = float(1).div(z0);
    const n0 = normalize(tNormal.load(p).xyz.mul(2).sub(1));
    const outline = float(0).toVar(), inner = float(0).toVar();

    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const q = clamp(p.add(ivec2(dx, dy)), ivec2(0), mx);
      const idq = tId.load(q).x;
      If(abs(idq.sub(id0)).greaterThan(0.5), () => {
        const zq = tDepth.load(q).x, rel = zq.sub(z0).div(z0);
        If(rel.greaterThan(0.002).or(rel.greaterThan(-0.002).and(id0.greaterThan(idq))), () => {
          outline.assign(1);
        });
      }).Else(() => {
        const nq = normalize(tNormal.load(q).xyz.mul(2).sub(1));
        If(id0.greaterThan(0.5).and(dot(n0, nq).lessThan(U.normThr)), () => {
          inner.assign(1);
        });
      });
    }

    If(id0.greaterThan(0.5), () => {
      for (const [ax, ay] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
        const zp = tDepth.load(clamp(p.add(ivec2(ax, ay)), ivec2(0), mx)).x;
        const zm = tDepth.load(clamp(p.sub(ivec2(ax, ay)), ivec2(0), mx)).x;
        If(float(1).div(zp).add(float(1).div(zm)).sub(iz0.mul(2)).div(iz0).lessThan(U.depthThr.negate()), () => {
          inner.assign(1);
        });
      }
    });

    const hasEdge = outline.greaterThan(0.5).or(inner.greaterThan(0.5));
    const hw = U.halfW.mul(select(outline.greaterThan(0.5), float(1), U.inner));
    return select(hasEdge, vec4(U.opacity, hw, 0, 1), vec4(0));
  })());

  // 自适应 8×8 / 16×16 粗块归约 + 可分离膨胀（零漂移剪枝空背景块）
  const tile0Mat = fx.material(Fn(() => {
    const tp = ivec2(screenCoordinate.xy);
    const bx = tp.x.shiftLeft(uint(SHIFT)), by = tp.y.shiftLeft(uint(SHIFT));
    const hasEdge = float(0).toVar(), maxHw = float(0).toVar();
    const minX = int(TILE).toVar(), maxX = int(-1).toVar(), minY = int(TILE).toVar(), maxY = int(-1).toVar();
    Loop({ start: int(0), end: int(TILE), type: 'int', condition: '<', name: 'ly' },
      { start: int(0), end: int(TILE), type: 'int', condition: '<', name: 'lx' }, ({ lx, ly }) => {
        const ex = bx.add(lx), ey = by.add(ly);
        const body = () => {
          const E = tEdge.load(ivec2(ex, ey)).toVar();
          If(E.x.greaterThan(0), () => {
            hasEdge.assign(1);
            maxHw.assign(max(maxHw, E.y));
            minX.assign(min(minX, lx));
            maxX.assign(max(maxX, lx));
            minY.assign(min(minY, ly));
            maxY.assign(max(maxY, ly));
          });
        };
        if (fullTiles) body();
        else If(ex.lessThan(w).and(ey.lessThan(h)), body);
      });
    return select(hasEdge.greaterThan(0.5),
      vec4(maxHw, float(minX.add(maxX.shiftLeft(uint(4)))), float(minY.add(maxY.shiftLeft(uint(4)))), 1),
      vec4(0));
  })());

  const tileHMat = fx.material(Fn(() => {
    const tp = ivec2(screenCoordinate.xy);
    const pad = int(U.tilePad);
    const x0 = max(int(0), tp.x.sub(pad)), x1 = min(int(TW - 1), tp.x.add(pad));
    const maxHw = float(0).toVar(), hasAny = float(0).toVar();
    Loop({ start: x0, end: x1, type: 'int', condition: '<=', name: 'nx' }, ({ nx }) => {
      const t = tTile0.load(ivec2(nx, tp.y)).toVar();
      maxHw.assign(max(maxHw, t.x));
      hasAny.assign(max(hasAny, t.w));
    });
    return vec4(maxHw, 0, 0, hasAny);
  })());

  const tileVMat = fx.material(Fn(() => {
    const tp = ivec2(screenCoordinate.xy);
    const pad = int(U.tilePad);
    const y0 = max(int(0), tp.y.sub(pad)), y1 = min(int(TH - 1), tp.y.add(pad));
    const maxHw = float(0).toVar(), hasAny = float(0).toVar();
    Loop({ start: y0, end: y1, type: 'int', condition: '<=', name: 'ny' }, ({ ny }) => {
      const t = tTileH.load(ivec2(tp.x, ny)).toVar();
      maxHw.assign(max(maxHw, t.x));
      hasAny.assign(max(hasAny, t.w));
    });
    return vec4(maxHw, 0, 0, hasAny);
  })());

  // 块剪枝笔画扩张：空块早退，活跃块按紧包围盒扫描（与暴力循环逐像素等价）
  const strokeMat = fx.material(Fn(() => {
    const pTL = ivec2(screenCoordinate.xy);
    const reach = tTileReach.load(ivec2(pTL.x.shiftRight(uint(SHIFT)), pTL.y.shiftRight(uint(SHIFT)))).toVar();
    const cov = float(0).toVar();
    If(reach.w.greaterThan(0.5), () => {
      const c = glCoord(TSL, h);
      const sd = uint(U.seed).mul(uint(7919)).add(uint(13));
      const a = c.div(U.warp), b = c.div(U.warp.mul(0.31));
      const q = c.add(vec2(vnoise(a, sd), vnoise(a.add(31.7), sd.add(uint(1)))).mul(2).sub(1).mul(U.wobble))
        .add(vec2(vnoise(b, sd.add(uint(2))), vnoise(b.add(13.1), sd.add(uint(3)))).mul(2).sub(1).mul(U.wobble).mul(0.3)).toVar();
      const pr = float(1).add(U.pressure.mul(vnoise(q.div(U.warp.mul(0.45)), sd.add(uint(5))).mul(2).sub(1)));
      const b0 = ivec2(floor(q));
      const qTL = vec2(q.x, float(h).sub(q.y));
      const prPos = max(pr, float(0));
      const maxRadSafe = reach.x.mul(prPos).add(0.501);
      const sr = int(U.sr);
      const b0TLY = int(h - 1).sub(b0.y);
      const winX0 = max(max(int(0), b0.x.sub(sr)), int(ceil(qTL.x.sub(maxRadSafe).sub(0.5))));
      const winX1 = min(min(int(w - 1), b0.x.add(sr)), int(floor(qTL.x.add(maxRadSafe).sub(0.5))));
      const winY0 = max(max(int(0), b0TLY.sub(sr)), int(ceil(qTL.y.sub(maxRadSafe).sub(0.5))));
      const winY1 = min(min(int(h - 1), b0TLY.add(sr)), int(floor(qTL.y.add(maxRadSafe).sub(0.5))));
      If(winX0.lessThanEqual(winX1).and(winY0.lessThanEqual(winY1)), () => {
        const tMinX = winX0.shiftRight(uint(SHIFT)), tMaxX = winX1.shiftRight(uint(SHIFT));
        const tMinY = winY0.shiftRight(uint(SHIFT)), tMaxY = winY1.shiftRight(uint(SHIFT));
        Loop({ start: tMinY, end: tMaxY, type: 'int', condition: '<=', name: 'ty' },
          { start: tMinX, end: tMaxX, type: 'int', condition: '<=', name: 'tx' }, ({ tx, ty }) => {
            const tile = tTile0.load(ivec2(tx, ty)).toVar();
            If(tile.w.greaterThan(0.5), () => {
              const gx = int(tile.y.add(0.5)), gy = int(tile.z.add(0.5));
              const baseX = tx.shiftLeft(uint(SHIFT)), baseY = ty.shiftLeft(uint(SHIFT));
              const bx0 = max(winX0, baseX.add(gx.bitAnd(int(15))));
              const bx1 = min(winX1, baseX.add(gx.shiftRight(uint(4))));
              const by0 = max(winY0, baseY.add(gy.bitAnd(int(15))));
              const by1 = min(winY1, baseY.add(gy.shiftRight(uint(4))));
              If(bx0.lessThanEqual(bx1).and(by0.lessThanEqual(by1)), () => {
                Loop({ start: by0, end: by1, type: 'int', condition: '<=', name: 'ey' },
                  { start: bx0, end: bx1, type: 'int', condition: '<=', name: 'ex' }, ({ ex, ey }) => {
                    const E = tEdge.load(ivec2(ex, ey)).toVar();
                    If(E.x.greaterThan(0), () => {
                      const d = length(q.sub(vec2(float(ex).add(0.5), float(int(h - 1).sub(ey)).add(0.5))));
                      cov.assign(max(cov, clamp(E.y.mul(pr).add(0.5).sub(d), 0, 1).mul(E.x)));
                    });
                  });
              });
            });
          });
      });
    });
    return vec4(cov, 0, 0, 1);
  })());

  const quant = Fn(([L, n]) => {
    const s = clamp(L.sub(U.lo).div(U.hi.sub(U.lo)), 0, 1).mul(n);
    const bnd = floor(s.add(0.5)), d = s.sub(bnd);
    const lower = clamp(bnd.sub(1), float(0), n.sub(1)), upper = clamp(bnd, float(0), n.sub(1));
    const xq = mix(lower.add(0.5).div(n), upper.add(0.5).div(n), smoothstep(U.soft.negate(), U.soft, d));
    return mix(U.lo, U.hi, xq);
  });

  const toonColor = Fn(([c, id]) => {
    const n = select(id.lessThan(0.5), U.skyBands, U.bands);
    const L = dot(c, vec3(0.2126, 0.7152, 0.0722));
    return select(n.lessThan(1.5).or(L.lessThan(0.002)), c, clamp(c.mul(quant(L, n).div(max(L, 1e-6))), 0, 1));
  });

  const srgbNode = Fn(() => {
    const pTop = ivec2(screenCoordinate.xy);
    const pGL = glCoord(TSL, h);
    const raw = tColor.load(pTop).rgb;
    const id = tId.load(pTop).x;
    const cov = tLine.load(pTop).x;
    const c = toonColor(tKuwa.load(pTop).rgb, id);
    const idVis = select(
      id.lessThan(0.5),
      vec3(1),
      vec3(h21(ivec2(int(id), 1), uint(7)), h21(ivec2(int(id), 2), uint(7)), h21(ivec2(int(id), 3), uint(7))).mul(0.8).add(0.1),
    );
    const edgeVis = mix(vec3(0.96, 0.94, 0.9), U.ink, cov);
    const uvGL = pGL.div(U.paperSize);
    const pSample = tPaper.sample(vec2(uvGL.x, float(1).sub(uvGL.y))).r;
    const effMid = select(U.useProcMid.greaterThan(0.5), paper.procMid, U.paperMid);
    const cPaper = select(U.paper.greaterThan(0), c.mul(float(1).add(U.paper.mul(2).mul(pSample.sub(effMid)))), c);
    const finalVis = mix(cPaper, mix(U.ink, cPaper.mul(0.25), U.tint), cov);
    let out = select(U.view.equal(1), raw, finalVis);
    out = select(U.view.equal(2), idVis, out);
    out = select(U.view.equal(3), edgeVis, out);
    out = select(U.view.equal(4), c, out);
    out = select(screenCoordinate.x.lessThan(U.split.mul(w)), raw, out);
    return vec4(clamp(out, 0, 1), 1);
  })();

  const outputNode = vec4(sRGBTransferEOTF(srgbNode.rgb), 1);
  const finalMat = fx.material(Fn(() => select(U.encodeEotf.greaterThan(0.5), outputNode, srgbNode))());

  let tex = null, src = null;
  const upload = (L) => {
    if (L.width !== w || L.height !== h) throw new Error(`分层图 ${L.width}×${L.height} 与 createLayerLook 的 ${w}×${h} 不符`);
    tex?.forEach((t) => t.dispose());
    const n = w * h;
    const mk = (data, fmt, type, filter = THREE.NearestFilter) => {
      const t = new THREE.DataTexture(data, w, h, fmt, type);
      t.colorSpace = THREE.NoColorSpace;
      t.minFilter = t.magFilter = filter;
      t.needsUpdate = true;
      return t;
    };
    const colorExp = expandRgbaLayer(L.color, n, 0);
    const normalExp = expandRgbaLayer(L.normal, n, 255);
    const depthF32 = L.depth.data instanceof Float32Array ? Float32Array.from(L.depth.data) : new Float32Array(n);
    if (!(L.depth.data instanceof Float32Array)) {
      for (let i = 0; i < n; i++) depthF32[i] = L.depth.data[i] * L.depthUnit;
    }
    const idF32 = L.ids.data instanceof Float32Array ? Float32Array.from(L.ids.data) : new Float32Array(n);
    if (!(L.ids.data instanceof Float32Array)) {
      for (let i = 0; i < n; i++) idF32[i] = L.ids.data[i];
    }
    const cT = mk(colorExp.data, THREE.RGBAFormat, colorExp.isFloat ? THREE.FloatType : THREE.UnsignedByteType, THREE.LinearFilter);
    const dT = mk(depthF32, THREE.RedFormat, THREE.FloatType);
    const iT = mk(idF32, THREE.RedFormat, THREE.FloatType);
    const nT = mk(normalExp.data, THREE.RGBAFormat, normalExp.isFloat ? THREE.FloatType : THREE.UnsignedByteType);
    tex = [cT, dT, iT, nT];
    src = L;
  };

  function render(L, p = {}) {
    if (src !== L) upload(L);
    const [cT, dT, iT, nT] = tex;
    const k = h / 1080;
    const OL = opt(p.outline, D_OUT), TN = opt(p.toon, D_TOON), KU = opt(p.kuwahara, D_KUWA), PA = opt(p.paper, D_PAPER);
    const prevRT = renderer.getRenderTarget();
    const prevClear = renderer.getClearColor(new THREE.Color());
    const prevAlpha = renderer.getClearAlpha();
    const outTarget = p.target !== undefined ? p.target : prevRT;

    try {
      tColor.value = cT;
      tDepth.value = dT;
      tId.value = iT;
      tNormal.value = nT;
      paper.prepare();

      // !KU 或 strength <= 0 直接跳过 Kuwahara 全屏 Pass，tKuwa 直连原色纹理
      if (KU && KU.strength > 0 && KU.radius > 0) {
        const radPx = KU.radius * k;
        const KR = Math.max(2, Math.min(10, Math.ceil(radPx)));
        U.kuwaRad.value = radPx;
        U.kuwaQ.value = KU.q ?? 8;
        U.kuwaStr.value = KU.strength;
        fx.draw(kuwaMaterial(KR), T.kuwa);
        tKuwa.value = T.kuwa.texture;
      } else {
        tKuwa.value = cT;
      }

      if (OL && OL.opacity > 0 && OL.width > 0) {
        U.halfW.value = OL.width * 0.5 * k;
        U.inner.value = OL.inner;
        U.depthThr.value = OL.depthThreshold;
        U.normThr.value = OL.normalThreshold;
        U.opacity.value = OL.opacity;
        fx.draw(edgeMat, T.edge);

        const SR = Math.max(2, Math.min(16, Math.ceil(OL.width * 0.5 * k * (1 + OL.pressure) + 1)));
        const wobblePx = OL.wobble * k;
        U.wobble.value = wobblePx;
        U.warp.value = OL.warp * k;
        U.pressure.value = OL.pressure;
        U.seed.value = Math.floor((p.t ?? 0) * OL.boilFps + 1e-6) % 100000;
        U.sr.value = SR;
        U.tilePad.value = layerTilePad(SR, wobblePx, TILE);
        fx.draw(tile0Mat, T.tile0);
        fx.draw(tileHMat, T.tileH);
        fx.draw(tileVMat, T.tileReach);
        fx.draw(strokeMat, T.line);
      } else {
        renderer.setRenderTarget(T.line);
        renderer.setClearColor(0, 1);
        renderer.clear(true, false, false);
        renderer.setClearColor(prevClear, prevAlpha);
      }

      const pl = PA ? paper.layer(PA, Math.max(1, Math.round(k)), k) : null;
      linVec(THREE, OL?.color ?? D_OUT.color, U.ink.value);
      U.tint.value = OL?.tint ?? 0;
      U.view.value = VIEWS[p.view ?? 'final'] ?? 0;
      U.split.value = p.split ?? 0;
      U.paper.value = pl?.strength ?? 0;
      U.useProcMid.value = pl && pl.mid === null ? 1 : 0;
      U.paperMid.value = pl?.mid ?? 0.5;
      tPaper.value = pl?.texture ?? cT;
      U.paperSize.value.set(pl?.w ?? 1, pl?.h ?? 1);
      U.bands.value = TN?.bands ?? 0;
      U.skyBands.value = TN?.sky ?? 0;
      U.soft.value = TN?.soft ?? 0.07;
      U.lo.value = TN?.lo ?? 0.35;
      U.hi.value = TN?.hi ?? 0.92;

      if (!p.skipOutputDraw) {
        const targetIsSrgb = outTarget?.texture?.colorSpace === THREE.SRGBColorSpace;
        U.encodeEotf.value = targetIsSrgb ? 1 : 0;
        fx.draw(finalMat, outTarget);
      }
    } finally {
      renderer.setClearColor(prevClear, prevAlpha);
      renderer.setRenderTarget(prevRT);
    }
  }

  return {
    render,
    node: srgbNode,
    output: outputNode,
    tileSize: TILE,
    dispose() {
      tex?.forEach((t) => t.dispose());
      Object.values(T).forEach((t) => t.dispose());
      [edgeMat, tile0Mat, tileHMat, tileVMat, strokeMat, finalMat, ...kuwaMats.values()].forEach((m) => m.dispose());
      dummyByte.dispose();
      dummyFloat.dispose();
      paper.dispose();
    },
  };
}
