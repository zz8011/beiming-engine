import { patchLayer } from '../../../engine/offscreen/tsl/surface.js';
import { toonKind } from '../../../engine/offscreen/tsl/toon.js';
import { LID } from '../src/kun.js';
import { TOON_SHARED } from '../src/toon.js';

function bendSpine({ THREE, TSL }, mesh, uniforms) {
  const { Fn, attribute, positionLocal, normalLocal, clamp, smoothstep, sin, cos, atan, vec3 } = TSL;
  if (mesh.isInstancedMesh) {
    const anchors = new Float32Array(mesh.count);
    for (let index = 0; index < mesh.count; index++) anchors[index] = mesh.instanceMatrix.getComponent(index, 12);
    mesh.geometry.setAttribute('aKunAnchor', new THREE.InstancedBufferAttribute(anchors, 1));
  }
  const { uKunHalfL, uKunAmp, uKunWave, uKunOmega, uKunT } = uniforms;
  const height = axial => {
    const along = clamp(uKunHalfL.sub(axial).div(uKunHalfL.mul(2)), 0, 1.15);
    const envelope = smoothstep(0.22, 1, along);
    return uKunAmp.mul(envelope).mul(envelope).mul(sin(along.mul(6.2831853).mul(uKunWave).sub(uKunOmega.mul(uKunT))));
  };
  return Fn(() => {
    const point = positionLocal.toVar();
    const anchor = mesh.isInstancedMesh ? attribute('aKunAnchor', 'float') : point.x;
    const angle = atan(height(anchor.add(1)).sub(height(anchor.sub(1))).mul(0.5));
    const cosine = cos(angle), sine = sin(angle);
    const rotate = vector => vec3(vector.x.mul(cosine).sub(vector.y.mul(sine)),
      vector.x.mul(sine).add(vector.y.mul(cosine)), vector.z);
    normalLocal.assign(rotate(normalLocal));
    return rotate(point.sub(vec3(anchor, 0, 0))).add(vec3(anchor, height(anchor), 0));
  })();
}

function swayKelp({ TSL, pos, u: uniforms }) {
  const { attribute, clamp, cross, length, normalize, sin, vec3 } = TSL;
  const sway = attribute('aSway', 'vec4');
  const height = clamp(pos.y, 0, 1).toVar(), weight = height.mul(height);
  const sideways = normalize(cross(sway.xyz, vec3(0, 1, 0)).add(1e-4)).mul(length(sway.xyz));
  const time = uniforms.uKunT;
  pos.addAssign(sway.xyz.mul(sin(time.mul(1.9).add(sway.w)).mul(0.14).add(0.3)).mul(weight).mul(0.9));
  pos.addAssign(sideways.mul(sin(time.mul(2.6).add(sway.w.mul(1.3)).sub(height.mul(2.4)))).mul(0.2).mul(weight));
  pos.subAssign(vec3(0, weight.mul(0.12), 0));
}

function bodyPaint({ TSL, u: uniforms, ink, diffuse, noise: { noise } }) {
  const { attribute, vec2, vec3, atan, select, mix, min, max, smoothstep, fwidth, step, fract, abs, length } = TSL;
  const loft = attribute('aLoft', 'vec3'), axial = loft.x;
  const phi = atan(loft.z, loft.y);
  const angle = select(loft.y.greaterThanEqual(0), phi, select(phi.greaterThanEqual(0), Math.PI, -Math.PI).sub(phi));
  const jitter = vec3(axial.mul(0.06), angle.mul(4), uniforms.uInkTime.mul(0.731));
  const shift = noise(jitter).mul(0.6), tilt = noise(jitter.add(19.1)).mul(0.0035);
  const belly = smoothstep(-0.7, -0.2, angle).oneMinus().mul(smoothstep(-60, 40, axial));
  diffuse.assign(mix(diffuse, diffuse.mul(uniforms.uKunBellyTint), belly.mul(0.9)));
  const width = max(fwidth(angle), 1e-5);
  const mouth = mix(-0.66, -0.30, smoothstep(240, 299, axial).oneMinus()).add(smoothstep(226, 240, axial).oneMinus().mul(0.12));
  ink.assign(max(ink, smoothstep(width.mul(0.9), width.mul(2.1), abs(angle.add(tilt.mul(1.5)).sub(mouth))).oneMinus()
    .mul(smoothstep(297, 300.5, axial).oneMinus()).mul(smoothstep(224, 229, axial))));

  const span = min(mix(0.4, 1.02, smoothstep(-30, 160, axial)), mouth.add(1.5707963).sub(0.05));
  const fraction = angle.add(1.5707963).div(span);
  const phase = fraction.mul(uniforms.uPleatN.mul(0.5)).add(noise(jitter.mul(vec3(0.6, 1, 1)).add(7.7)).mul(0.07));
  const feather = max(fwidth(phase), 1e-5);
  const section = smoothstep(0.9, 1, fraction).oneMinus().mul(smoothstep(-32, 8, axial)).mul(smoothstep(272, 297, axial).oneMinus());
  const pleat = smoothstep(feather.mul(0.7), feather.mul(1.7), abs(fract(phase.add(0.5)).sub(0.5))).oneMinus().mul(section);
  diffuse.mulAssign(step(0.5, fract(phase.mul(0.5))).mul(0.07).mul(section).oneMinus());
  ink.assign(max(ink, pleat.mul(0.6)));

  const eye = uniforms.uKunEye;
  const delta = vec2(axial.add(shift).sub(eye.x), angle.add(tilt).sub(eye.y).mul(eye.w));
  const radius = length(delta).div(eye.z).add(noise(vec3(delta.mul(0.22), 3)).mul(0.07));
  const edge = max(fwidth(radius), 1e-5);
  const direction = delta.div(max(length(delta), 1e-3));
  const arc = center => smoothstep(edge.mul(0.9), edge.mul(2), abs(radius.sub(center))).oneMinus();
  const upper = arc(1.32).mul(smoothstep(0.05, 0.45, direction.y)).mul(smoothstep(0.55, 0.85, abs(direction.x)).oneMinus());
  const outer = arc(1.62).mul(smoothstep(0.35, 0.8, direction.y)).mul(smoothstep(0.3, 0.6, abs(direction.x.add(0.15))).oneMinus());
  const lower = arc(1.25).mul(smoothstep(-0.8, -0.35, direction.y).oneMinus()).mul(smoothstep(0.4, 0.7, abs(direction.x)).oneMinus());
  ink.assign(max(ink, max(upper, max(outer.mul(0.8), lower.mul(0.7)))));
}

function finPaint({ TSL, u: uniforms, obj, diffuse, noise: { noise } }) {
  const { attribute, normalGeometry, smoothstep, fwidth, max, mix } = TSL;
  const chord = attribute('aChord', 'float'), edge = max(fwidth(chord), 1e-4);
  const lead = smoothstep(edge.negate().add(0.2), edge.add(0.2), chord.add(noise(obj.mul(0.12)).mul(0.06))).oneMinus();
  const pale = max(smoothstep(-0.35, 0.1, normalGeometry.y).oneMinus().mul(0.6), lead.mul(0.75));
  diffuse.assign(mix(diffuse, diffuse.mul(uniforms.uFinPale), pale));
}

function barnaclePaint({ TSL, diffuse }) {
  const { positionGeometry: local, atan, length, smoothstep, step, abs, fract, sin, fwidth, max, mix, vec3 } = TSL;
  const angle = atan(local.z, local.x);
  const crater = smoothstep(0.37, 0.45, length(local.xz)).oneMinus().mul(step(local.y, 0.665));
  const plate = abs(fract(angle.mul(0.9549297).add(sin(angle.mul(2)).mul(0.2))).sub(0.5));
  const edge = max(fwidth(plate), 1e-4);
  const seam = smoothstep(edge.negate().add(0.04), edge.add(0.04), plate).oneMinus()
    .mul(crater.oneMinus()).mul(smoothstep(0.05, 0.25, local.y));
  diffuse.mulAssign(mix(vec3(1), vec3(0.36, 0.33, 0.46), crater));
  diffuse.mulAssign(seam.mul(0.28).oneMinus());
}

function lidPaint({ TSL, obj, ink }) {
  const { normalize, asin, abs, clamp, max, fwidth, smoothstep, step } = TSL;
  const dir = normalize(obj), angle = asin(clamp(abs(dir.y), 0, 1));
  const width = max(fwidth(angle), 1e-5);
  const rim = smoothstep(width.negate().add(0.07), width.add(0.07), angle).oneMinus().mul(smoothstep(0.15, 0.55, dir.z));
  const fold = center => smoothstep(width.mul(0.8), width.mul(1.9), abs(angle.sub(center))).oneMinus();
  const upper = fold(0.36).mul(smoothstep(0.35, 0.7, dir.z));
  const lower = fold(0.66).mul(smoothstep(0.5, 0.8, dir.z)).mul(step(0, dir.y));
  ink.assign(max(ink, max(rim.mul(0.85), max(upper.mul(0.75), lower.mul(0.55)))));
}

function eyePaint({ TSL, u: uniforms, obj, ink, diffuse, overlay, noise: { noise } }) {
  const { normalize, acos, clamp, vec3, vec2, vec4, max, fwidth, smoothstep, length, atan, sin, step, mix, abs, dot } = TSL;
  const dir = normalize(obj);
  const angle = acos(clamp(dir.z, -1, 1)).add(noise(vec3(dir.xy.mul(6), uniforms.uInkTime.mul(0.731))).mul(0.006));
  const radius = length(vec2(atan(dir.x, dir.z).mul(0.86), atan(dir.y, dir.z).mul(1.1)));
  const edge = value => max(fwidth(value), 1e-5);
  const ramp = (center, width, value) => smoothstep(center.sub(width), center.add(width), value);
  const irisEdge = edge(angle), pupilEdge = edge(radius);
  const iris = ramp(uniforms.uIrisA, irisEdge, angle).oneMinus();
  const pupil = ramp(uniforms.uPupilA, pupilEdge, radius).oneMinus();
  const collar = ramp(uniforms.uIrisA.sub(0.085), irisEdge, angle).mul(iris);
  const striation = sin(atan(dir.y, dir.x).mul(26).add(noise(dir.mul(7)).mul(3))).mul(0.5).add(0.5);
  const radial = smoothstep(uniforms.uPupilA, uniforms.uIrisA, angle);
  const color = mix(uniforms.uIrisCol2, uniforms.uIrisCol, smoothstep(0.35, 0.75, radial));
  const striped = mix(color, color.mul(0.72), step(0.6, striation).mul(radial));
  diffuse.assign(mix(mix(diffuse, mix(striped, uniforms.uRingCol, collar), iris), uniforms.uPupilCol, pupil));
  ink.assign(max(ink, smoothstep(irisEdge.mul(0.7), irisEdge.mul(2.2), abs(angle.sub(uniforms.uIrisA))).oneMinus().mul(0.95)));
  ink.assign(max(ink, smoothstep(pupilEdge.mul(0.7), pupilEdge.mul(1.8), abs(radius.sub(uniforms.uPupilA))).oneMinus().mul(0.4)));

  const first = dot(dir, uniforms.uCatch1.xyz), second = dot(dir, uniforms.uCatch2.xyz);
  const highlight = max(ramp(uniforms.uCatch1.w, edge(first), first), ramp(uniforms.uCatch2.w, edge(first), second));
  const upper = dot(dir, uniforms.uLidU), lower = dot(dir, uniforms.uLidL), front = smoothstep(0.1, 0.6, dir.z);
  const lash = ramp(front.mul(0.1).add(0.02), edge(upper), upper.negate()).oneMinus().mul(front);
  const low = ramp(TSL.float(0.03), edge(upper), lower.negate()).oneMinus().mul(front);
  ink.assign(max(ink, max(lash.mul(0.92), low.mul(0.6))));
  const reflection = smoothstep(-0.5, -0.4, upper).mul(smoothstep(-0.3, -0.22, upper).oneMinus())
    .mul(smoothstep(0.35, 0.75, dir.z)).mul(iris).mul(pupil.oneMinus());
  overlay.assign(mix(vec4(uniforms.uReflCol, reflection.mul(0.3)), vec4(uniforms.uCatchCol, 1), highlight.mul(lash.oneMinus())));
}

function paintFor(mesh, options) {
  if (options.uniforms?.uKunEye) return bodyPaint;
  if (options.uniforms?.uFinPale) return finPaint;
  if (options.uniforms?.uIrisA) return eyePaint;
  if (options.fragmentAlbedo === LID.fragmentAlbedo) return lidPaint;
  if (mesh.name === 'kun-barnacles' || mesh.name === 'kun-fin-barnacles') return barnaclePaint;
  if (options.fragmentAlbedo) throw new Error(`未适配的北冥着色钩子 ${mesh.name}`);
}

export function createToonAdapter(context) {
  const { TSL } = context;
  const nodes = new Map();
  const link = values => Object.fromEntries(Object.entries(values).map(([name, source]) => {
    if (!nodes.has(source)) nodes.set(source, TSL.uniform(source.value).onRenderUpdate(() => source.value));
    return [name, nodes.get(source)];
  }));
  const kind = toonKind(context, { shared: link(TOON_SHARED), layers: [patchLayer()] });
  const materials = new Map();
  return mesh => {
    const source = mesh.material;
    if (!materials.has(source)) {
      const { toonOpts: options, toon } = source.userData;
      const uniforms = link(options.uniforms ?? {});
      const tsl = { uniforms, fragmentAlbedo: paintFor(mesh, options) };
      if (mesh.geometry.attributes.aSway) tsl.vertexBegin = swayKelp;
      const material = kind.make({
        ...options, tsl, objectId: toon.uObjectId.value,
        fillStep: toon.uFillStep.value, fillStep2: toon.uFillStep2.value,
        fillW1: toon.uFillW1.value, fillAmt: toon.uFillAmt.value,
      });
      if (options.vertexMainStart) material.positionNode = bendSpine(context, mesh, uniforms);
      materials.set(source, material);
      source.dispose();
    }
    mesh.material = materials.get(source);
    delete mesh.userData.outlineVertex;
    mesh.customDepthMaterial?.dispose();
    mesh.customDepthMaterial = undefined;
  };
}
