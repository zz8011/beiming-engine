import { noise as integerNoise } from '../../../engine/offscreen/tsl/noise.js';

export function waterMaterial({ THREE, TSL }, source) {
  const { Fn, uniform, uv, floor, fract, mix, smoothstep, max, abs, select, vec4, ivec2, uint } = TSL;
  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, blending: source.blending, toneMapped: false, fog: false,
  });
  const controls = Object.fromEntries(Object.entries(source.uniforms).map(([key, entry]) => [key, uniform(entry.value)]));
  material.uniforms = controls;
  const { h21 } = integerNoise(TSL);
  const hash = value => h21(ivec2(floor(value.mul(1024)), 0), uint(0));
  const noise = value => {
    const cell = floor(value);
    return mix(hash(cell), hash(cell.add(1)), smoothstep(0, 1, fract(value)));
  };
  const { uCol: color, uAmt: amount, uSeed: seed, uOpacity: opacity, uT: time } = controls;
  const coord = uv();
  if (seed) {
    const band = floor(coord.y.mul(9));
    const offset = hash(band.add(seed.mul(7))).sub(0.5).mul(0.35);
    const width = abs(coord.x.sub(0.5).add(offset.mul(smoothstep(0.2, 0.5, coord.y.oneMinus())))).negate().add(0.5);
    const glow = smoothstep(0, 0.28, width).mul(smoothstep(0, 0.25, coord.y))
      .mul(smoothstep(0.75, 1, coord.y).oneMinus()).mul(hash(band.mul(3.1).add(seed)).mul(0.45).add(0.55));
    material.colorNode = vec4(color.mul(glow).mul(amount), 1);
  } else if (time) {
    material.colorNode = Fn(() => {
      const along = coord.x.mul(1.25).sub(0.25), across = coord.y.sub(0.5).mul(2);
      const spread = along.mul(0.75).add(0.18), width = noise(along.mul(9).add(3)).mul(0.05).add(0.1);
      const line = distance => smoothstep(width.mul(0.5), width, abs(distance)).oneMinus();
      const breaks = smoothstep(0.3, 0.62, noise(along.mul(14).sub(time.mul(2.2)))).mul(0.6).add(0.4);
      const lines = max(line(across.sub(spread)), line(across.add(spread.mul(0.55))).mul(0.8))
        .mul(breaks).mul(smoothstep(0.45, 1, along).oneMinus());
      const waves = noise(along.mul(30).add(across.mul(4)).sub(time.mul(4))).mul(0.6)
        .add(noise(along.mul(55).sub(time.mul(6))).mul(0.5));
      const churn = smoothstep(0.12, along.mul(0.2).add(0.3), abs(across)).oneMinus()
        .mul(smoothstep(0, 0.42, along).oneMinus()).mul(smoothstep(0.35, 0.75, waves));
      const hull = along.add(0.25).div(0.25);
      const bow = smoothstep(0, 0.35, abs(across.add(0.15))).oneMinus().mul(smoothstep(0, 0.5, hull).oneMinus()).mul(0.9);
      const side = smoothstep(0, 0.18, abs(across.add(0.3))).oneMinus().mul(smoothstep(0.1, 0.5, hull)).mul(0.45);
      const alpha = select(along.greaterThanEqual(0), max(lines, churn), max(bow, side));
      alpha.lessThan(0.01).discard();
      return vec4(color, alpha.mul(opacity));
    })();
  } else throw new Error('未适配的北冥水面材质');
  return material;
}
