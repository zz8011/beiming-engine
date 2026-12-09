// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// Kuwahara 颜料笔触（TSL 硬件 TMU 编译展开 8 扇区，严禁 #283 Compute+SMEM 负优化）。
// 新增首行零漂移早退：If(c0.a >= 1.0 || strength <= 0.0 || passMask.b >= 0.5) 直接直通 c0.rgb。

/** 编译期圆内采样表：8 扇区 cos⁸ 角向权重 × 高斯径向权重，以及灯点保护距离衰减。 */
export function kuwaharaTaps(KR) {
  if (!Number.isInteger(KR) || KR < 2 || KR > 10) {
    throw new RangeError(`Kuwahara 的 KR 必须是 2..10 的整数，收到 ${KR}`);
  }
  const p8 = (p) => {
    const a = Math.max(p, 0);
    const a2 = a * a;
    const a4 = a2 * a2;
    return a4 * a4;
  };
  const taps = [];
  const W = Array(8).fill(0);
  for (let j = -KR; j <= KR; j++) {
    for (let i = -KR; i <= KR; i++) {
      const vx = i / KR;
      const vy = j / KR;
      const r2 = vx * vx + vy * vy;
      if (r2 > 1.0001) continue;
      const g = Math.exp(-2 * r2);
      let w;
      if (i === 0 && j === 0) {
        w = Array(8).fill(g * 0.125);
      } else {
        const s = 1 / Math.sqrt(Math.max(r2, 1e-8));
        const nx = vx * s;
        const ny = vy * s;
        const pr = [nx, (nx + ny) * 0.70710678, ny, (ny - nx) * 0.70710678];
        w = [...pr.map((p) => p8(p) * g), ...pr.map((p) => p8(-p) * g)].map((x) => (x > 1e-9 ? x : 0));
      }
      for (let k = 0; k < 8; k++) W[k] += w[k];
      taps.push({ i, j, prot: 1 - 0.6 * r2, w });
    }
  }
  return { taps, W };
}

/** 纯逻辑判定：首行早退条件（与 TSL If(c0.a >= 1.0 || strength <= 0.0 || passMask.b >= 0.5) 严格一致）。 */
export function shouldKuwaharaEarlyOut({ alpha, strength, protectMask = 0 }) {
  return alpha >= 1.0 || strength <= 0.0 || protectMask >= 0.5;
}

/**
 * 构建 8 扇区硬件 TMU 展开 Kuwahara 节点，首行带零漂移早退（跳过 100% 保护像素、strength<=0 或 passMask.b>=0.5）。
 */
export function createKuwaharaNode(TSL, { input, KR, radius, q, strength, texel, far = null, passMask = null }) {
  if (!TSL || !input) throw new TypeError('createKuwaharaNode 需要 TSL 与 input');
  const { taps, W } = kuwaharaTaps(KR);
  const { Fn, If, float, vec2, vec3, vec4, uv, dot, max, mix, pow, select, smoothstep, perspectiveDepthToViewZ } = TSL;

  return Fn(() => {
    const coord = uv();
    const c0 = input.sample(coord).level(0).toVar();
    const out = vec4(c0.rgb, 1).toVar();
    const maskProtect = passMask ? passMask.sample(coord).level(0).b : float(0);
    const earlyOut = c0.a.greaterThanEqual(1.0)
      .or(strength.lessThanEqual(0.0))
      .or(maskProtect.greaterThanEqual(0.5));

    If(earlyOut, () => {
      out.assign(vec4(c0.rgb, 1));
    }).Else(() => {
      const M = Array.from({ length: 8 }, () => vec3(0).toVar());
      const S = Array.from({ length: 8 }, () => float(0).toVar());
      const prot = float(0).toVar();
      let rad = radius;
      if (far) {
        const d = far.depth.sample(coord).level(0).x;
        const z = select(d.greaterThanEqual(0.9999999), float(1e9), perspectiveDepthToViewZ(d, far.near, far.farClip).negate());
        rad = mix(radius, far.radius, smoothstep(far.start, far.end, z)).toVar();
      }
      const step = rad.div(KR).mul(texel).toVar();
      for (const t of taps) {
        const cs = input.sample(coord.add(step.mul(vec2(t.i, t.j)))).level(0).toVar();
        const c = cs.rgb;
        const c2 = dot(c, c).toVar();
        prot.assign(max(prot, cs.a.mul(t.prot)));
        for (let k = 0; k < 8; k++) {
          if (t.w[k] > 0) {
            M[k].addAssign(c.mul(t.w[k]));
            S[k].addAssign(c2.mul(t.w[k]));
          }
        }
      }
      const acc = vec3(0).toVar();
      const as = float(0).toVar();
      for (let k = 0; k < 8; k++) {
        const m = M[k].div(W[k]);
        const s2 = max(S[k].div(W[k]).sub(dot(m, m)), 0).mul(65025);
        const a = float(1).div(float(1).add(pow(s2, q.mul(0.5))));
        acc.addAssign(a.mul(m));
        as.addAssign(a);
      }
      out.assign(vec4(mix(c0.rgb, acc.div(as), strength.mul(float(1).sub(prot))), 1));
    });

    return out;
  })();
}
