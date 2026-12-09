import assert from 'node:assert/strict';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { launchBrowser, probeGpu } from '../../host/page/gpu.mjs';
import { startServer } from '../../host/page/host.mjs';
import { resolveFilmLock } from './fire-breath/lock.mjs';
import film from './fire-breath/film.json' with { type: 'json' };
import { buildRenderer, read, THREE } from '../../cards/_raster/post/hdr-chain/fixture.mjs';
import { watchDisposal } from '../../cards/_raster/raster-test-utils.mjs';
import { createRasterPipeline, stages } from './fire-breath/raster-pipeline.mjs';
import { samplePostState } from './fire-breath/pipeline.js';
import { sampleFrame } from './fire-breath/scene.js';
import { createWeather } from './fire-breath/post-weather.js';
import { evaluateRasterGate, evaluateRasterSample, REQUIRED_NEGATIVE_CONTROLS } from '../../verify/raster-gate.mjs';
import config from '../../verify/raster-gate.json' with { type: 'json' };
import { probeOffscreenGpu } from '../../../core/backends/webgpu/host.mjs';
import { applyAO } from '../../cards/post/ao/three.js';
import { evaluateAOPixel, glDepthSampler } from '../../cards/_raster/post/ao/raster.mjs';
import { volumetricCPU } from '../../cards/post/volumetric/three.js';
import { bloomReference } from '../../cards/post/bloom/three.js';
import { evaluate as gradeReference } from '../../cards/post/grade-cl/comp.mjs';
import { evaluate as evaluateFire } from '../../cards/particle/fx-breath/index.mjs';
import { evaluateBreathPixel } from '../../cards/_raster/particle/fx-breath/raster.mjs';
import { computeMinPxClamp } from '../../cards/_raster/particle/minpx/raster.mjs';
import { blendPremultStep } from '../../cards/_raster/particle/premult/raster.mjs';
import { f16Fallback } from '../../cards/_raster/post/bloom/raster.mjs';
import { evaluateLensFx } from '../../cards/_raster/post/lens-fx/raster.mjs';
import { evaluateHeightFog } from '../../cards/atmosphere/height-fog/three.js';
import { evaluatePxLod, tslPxLodWeight } from '../../cards/_raster/shading/px-lod/raster.mjs';
import { evaluateThinLine, tslThinLineClamp } from '../../cards/_raster/shading/thin-line/raster.mjs';
import { partitionEmitters } from '../../cards/_raster/lighting/emit-pool/raster.mjs';
import { accumulateLinear } from '../../cards/_raster/mechanism/blur-subframe/raster.mjs';

const T = THREE.TSL, half = Math.f16round ?? f16Fallback;
const width = 128, height = 64, size = [width, height], frames = [2796, 2838, 2856];
const controls = REQUIRED_NEGATIVE_CONTROLS.gate3;
const lensControl = 'ablate-post-lens-fx', impactFrame = 2838;
// V15-6 active-impact protocol from m4-v15-promotion.test.mjs.
const impactPostState = { events: [
  {kind:'hit',at:47.27,amp:1.0,kick:0.9,attack:0.02,release:0.16},
  {kind:'ring',at:47.2,duration:1.1,strength:0.06,radius0:0.08,radiusMax:0.7,rate:3.0},
] };
const spec = { count: 42, mouth: [-7, 0, -14], direction: [1, 0.045, 0.01],
  speedMps: 24, reach: 1.15, beamLengthM: 17, roar: 1.05, seed: 11, softnessM: 3 };
const params = {
  breath: spec, ao: { radius: 3, bias: 0.02 }, grade: { ditherMode: 'triangular' },
  // Register a hit inside the shot: the historical 42-second kick has decayed at shot-in.
  postState: { events: [
    { kind: 'hit', at: 47.25, kick: 1.35, amp: 0.8 },
    { kind: 'ring', at: 47.25, center: [0.31, 0.55], strength: 0.14, squash: 1.4, angleDeg: 28 },
    { kind: 'pulse', at: 47.25, attack: 0.02, release: 0.22, bloom: 0.08, flash: 0.2 },
  ] },
};
const switchFor = id => id === 'zero-depth-texture' ? { zeroDepth: true } :
  { disableCards: [stages.find(stage => 'ablate-' + stage.replaceAll('.', '-') === id)] };

function flip(data, w, h, stride) {
  const out = new data.constructor(data.length);
  for (let y = 0; y < h; y++) out.set(data.subarray(y*w*stride, (y+1)*w*stride), (h-1-y)*w*stride);
  return out;
}

const sky = [0.125, 0.25, 0.5], stone = [0.27, 0.28, 0.32], scales = [0.39, 0.15, 0.075];
// Pixel-edge bounds of camera-facing opaque surfaces, far to near. The steps on the
// canyon floor put AO contacts and partially intersecting billboards in the same image.
const surfaces = [
  [0, 20, 128, 64, 16, stone], [0, 32, 72, 64, 15.2, stone], [72, 40, 128, 64, 15, stone],
  [0, 36, 16, 48, 12, scales], [8, 28, 24, 44, 12, scales], [16, 24, 32, 36, 12, scales],
  [24, 20, 36, 32, 12, scales], [28, 24, 40, 28, 12, scales], [24, 16, 28, 20, 12, scales],
];
const emitters = [
  { position: spec.mouth, color: [1, 0.4, 0.1], intensity: 1.5, distance: 25 },
  { position: [0, 0, -14], color: [1, 0.6, 0.2], intensity: 0.5, distance: 25 },
];
const camera = () => {
  const c = new THREE.PerspectiveCamera(54, width / height, 0.5, 160);
  c.coordinateSystem = THREE.WebGPUCoordinateSystem;
  c.updateProjectionMatrix();
  c.updateMatrixWorld();
  return c;
};

function fixture() {
  const cam = camera(), scene = new THREE.Scene(), geometry = new THREE.PlaneGeometry(1, 1);
  const pxK = 2 / (height * cam.projectionMatrix.elements[5]);
  const [light] = partitionEmitters(emitters);
  const material = rgb => {
    const z = T.positionView.z.negate();
    const lod = tslPxLodWeight(T, { worldSize: 0.7, viewDepth: z, pxK, fadeStartPx: 1, fadeEndPx: 4 });
    const { coverage } = tslThinLineClamp(T, { worldWidth: 0.15, viewDepth: z, minPx: 1.25, pxK });
    const stripe = T.screenCoordinate.x.floor().mod(8).lessThan(2);
    const detail = T.select(stripe, lod.mul(coverage), 0);
    const dx = T.positionWorld.sub(T.vec3(...light.position));
    const pool = T.vec3(...light.color).mul(light.intensity).div(dx.dot(dx).add(1));
    return new THREE.MeshBasicNodeMaterial({ fragmentNode: T.vec4(T.vec3(...rgb).add(detail.mul(0.2)).add(pool), 1),
      fog: true, toneMapped: false });
  };
  const ground = material(stone), dragon = material(scales);
  scene.background = new THREE.Color(...sky);
  for (const [x0,y0,x1,y1,z,rgb] of surfaces) {
    const mesh = new THREE.Mesh(geometry, rgb === stone ? ground : dragon), unit = z * pxK;
    mesh.position.set(((x0+x1-width)/2)*unit, ((height-y0-y1)/2)*unit, -z);
    mesh.scale.set((x1-x0)*unit, (y1-y0)*unit, 1);
    scene.add(mesh);
  }
  const weather = createWeather(THREE, { scene, railPoint: (i, t, d) => [8*i+0.5*Math.sin(t), 0, -d] });
  function at(frame) {
    const state = weather.frame(null, width, frame / 60);
    state.clouds.texture.flipY = true; // The locked tile's first row is its southern edge.
    return { scene, camera: cam, frame, weather: state };
  }
  return { at, dispose() { geometry.dispose(); ground.dispose(); dragon.dispose(); weather.dispose(); scene.clear(); } };
}

function opaqueReference(cam) {
  const depth = new Float32Array(width*height), color = new Float32Array(width*height*4);
  const p = { fovYDeg: cam.fov, viewportHeight: height };
  const pxK = 2 / (height * cam.projectionMatrix.elements[5]);
  // Independent analytic screen coverage and inverse projection of the rectangles.
  const center = [-5.25, 0, -14], light = [1, 0.45, 0.125];
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const i = y*width+x;
    depth[i] = cam.far;
    let rgb = sky;
    for (const [x0,y0,x1,y1,z,tint] of surfaces) {
      if (x<x0 || x>=x1 || y<y0 || y>=y1 || z>depth[i]) continue;
      depth[i] = z;
      const wp = [(x+0.5-width/2)*z*pxK, (height/2-y-0.5)*z*pxK, -z];
      const lod = evaluatePxLod(0.7,z,{...p,fadeStartPx:1,fadeEndPx:4}).weight;
      const line = evaluateThinLine(0.15,z,{...p,minPx:1.25}).coverage;
      const dist2 = wp.reduce((sum,v,c) => sum + (v-center[c])**2, 0);
      rgb = evaluateHeightFog(tint.map((v,c) => v+(x%8<2 ? 0.2*lod*line : 0)+2*light[c]/(1+dist2)), wp, [0,0,0]).color;
    }
    color.set([...rgb.map(half),1],4*i);
  }
  return { depth, color };
}

function overlayReference(base, meters, cam, frame, hard = false) {
  const out = base.slice(), proj = cam.projectionMatrix.elements;
  const {particles} = evaluateFire({fps:60,size,camera:{matrixWorldInverse:cam.matrixWorldInverse.elements,projectionMatrix:proj}}, {spec},frame);
  for (const p of particles) {
    const [x,y,z] = p.world.map(Math.fround), distance = -z;
    if (distance < cam.near || distance > cam.far) continue;
    const cx = (1+x*proj[0]/distance)*width/2, cy = (1-y*proj[5]/distance)*height/2;
    const footprint = computeMinPxClamp({worldSize:p.sizeM,depth:distance,camera:cam,viewportHeight:height});
    const radius = Math.max(1,footprint.clampedPx)/2;
    for (let j=Math.max(0,Math.floor(cy-radius)); j<Math.min(height,cy+radius); j++) {
      for (let k=Math.max(0,Math.floor(cx-radius)); k<Math.min(width,cx+radius); k++) {
        const i = j*width+k, d = meters[i];
        if (hard && d<distance) continue;
        const src = evaluateBreathPixel({offsetPx:[k+0.5-cx,j+0.5-cy],worldSize:p.sizeM,depth:distance,weight:p.weight,
          life:p.lifeNorm,pxK:footprint.pxK,camera:cam,softnessM:spec.softnessM,reversedDepth:false,
          deviceDepth:hard ? null : cam.far*(1-cam.near/d)/(cam.far-cam.near)});
        out.set(blendPremultStep([...out.subarray(4*i,4*i+4)],src).map(half),4*i);
      }
    }
  }
  return out;
}

// Replay the raster volume card's bilateral resolve. The locked display compositor
// consumes the low-resolution shaft separately and uses its own four optical taps.
function bilateralBeauty(meters, shaft, hdrFx, glow, light, st) {
  const w = width/4, h = height/4;
  const index = (x,y) => Math.max(0,Math.min(h-1,y))*w + Math.max(0,Math.min(w-1,x));
  const guide = shaft.map((_,i) => {
    const x = (i%w)*4+2, y = Math.floor(i/w)*4+2;
    return Math.max(...[-1,1].flatMap(dy=>[-1,1].map(dx=>meters[(y+dy)*width+x+dx])));
  });
  const out = hdrFx.slice();
  for (let i=0; i<meters.length; i++) {
    const x = ((i%width)+0.5)/4-0.5, y = (Math.floor(i/width)+0.5)/4-0.5;
    let sum = 0, total = 0;
    for (const j of [Math.floor(y),Math.floor(y)+1]) for (const k of [Math.floor(x),Math.floor(x)+1]) {
      const n = index(k,j), wgt = (1-Math.abs(x-k))*(1-Math.abs(y-j));
      if (Math.abs(guide[n]-meters[i])>meters[i]*0.035+1e-5) continue;
      sum += wgt*shaft[n]; total += wgt;
    }
    for (let c=0; c<3; c++) {
      const k = 4*i+c, b = half(glow[k]);
      const base = half(hdrFx[k]*(1-st.bloom)+b*st.bloom);
      const lit = half(Math.max(0,base+sum/Math.max(1e-10,total)*light[c]*hdrFx[4*i+3]));
      out[k] = half(lit+0.25*st.flash*b);
    }
  }
  return out;
}

function reference({frame, camera:cam, weather}, opaque, control) {
  const st = samplePostState(frame,0,params);
  const zero = control === 'zero-depth-texture';
  const meters = zero ? new Float32Array(width*height).fill(cam.near) : opaque.depth;
  const depth = flip(meters,width,height,1);
  const hdrScene = accumulateLinear([opaque.color]); // Shot shutter has one scene-linear sample.
  const layers = applyAO({width,height,camera:cam,depth,color:flip(hdrScene,width,height,4),...params.ao,
    strength:control === 'ablate-post-ao' ? 0 : st.ao});
  const ao = flip(layers.filtered,width/2,height/2,2).filter((_,i) => i%2===0);
  const hdrAo = flip(layers.color,width,height,4).map(half);
  const hdrFx = overlayReference(hdrAo,meters,cam,frame,control === 'ablate-particle-soft');
  const pyramid = bloomReference({width,height,color:hdrFx},{intensity:1}), bloom = pyramid.up[0];
  if (control === 'ablate-post-bloom') st.bloom = st.flash = 0;
  if (control === 'ablate-post-lens-fx') {
    st.ca += Math.min(st.shake*0.02,0.01);
    st.shake = 0;
    st.lens = {kick:0,fringe:0,ring:{x:0.5,y:0.5,radius:0,strength:0,squash:1,angleDeg:0,width:0.05}};
  }
  const ungraded = control === 'ablate-post-grade-cl';
  const base = ungraded ? evaluateLensFx(hdrFx,width,height,{...st,caBase:0}).map((v,i) =>
    i%4===3 ? v : half(v)*(1-st.bloom)+pyramid.color[i]*st.bloom) : hdrFx;
  const lightColor = weather.lightColor.map(v => v*st.shaft);
  const clouds = {...weather.clouds,...weather.clouds.texture.image};
  const volume = volumetricCPU({width,height,depth:zero ? depth.fill(cam.far) : depth,color:flip(base,width,height,4),lightColor,clouds,shadow:null,
    cameraWorld:cam.matrixWorld.elements,inverseFocal:[1/cam.projectionMatrix.elements[0],1/cam.projectionMatrix.elements[5]],
    skyDepth:cam.near*cam.far/(cam.near+0.00001*(cam.far-cam.near))},{enabled:control !== 'ablate-post-volumetric'});
  const shaft = flip(volume.shaft,width/4,height/4,1);
  const ring = st.lens.ring, angle = ring.angleDeg*Math.PI/180;
  const finalSrgb = ungraded ? Uint8ClampedArray.from(flip(volume.color,width,height,4),(v,i) => {
    if (i%4===3) return v*255;
    const c = v+0.25*st.flash*pyramid.color[i];
    return (c<=0.0031308 ? 12.92*c : 1.055*c**(1/2.4)-0.055)*255;
  }) : gradeReference({color:hdrFx,bloom,shaft:{data:shaft,width:width/4,height:height/4}},
    {...params.grade,...st,time:frame/60,caBase:st.ca,exposure:st.exposure*1.06,shaftColor:lightColor,
      kick:st.lens.kick,fringe:st.lens.fringe,ring:[ring.x,ring.y,ring.radius,ring.strength],
      ringShape:[ring.squash,Math.cos(angle),Math.sin(angle),ring.width]},size);
  const beauty = !control && bilateralBeauty(meters,shaft,hdrFx,pyramid.color,lightColor,st);
  return {frame,ao,shaft,hdrScene,hdrAo,hdrFx,finalSrgb,beauty};
}

const luma = (a,i) => 0.2126*a[i]+0.7152*a[i+1]+0.0722*a[i+2];
function features({hdrAo,hdrFx,finalSrgb}, w, h) {
  const mask = new Uint8Array(w*h), hdr = new Float32Array(w*h), display = new Float32Array(w*h);
  let peak = 0, mass = 0, cx = 0, cy = 0;
  const fire = [];
  for (let p=0; p<mask.length; p++) {
    const i = 4*p, x = p%w+0.5, y = Math.floor(p/w)+0.5;
    hdr[p] = luma(hdrFx,i); display[p] = luma(finalSrgb,i)/255;
    const gain = luma(hdrFx,i)-luma(hdrAo,i);
    if (!Number.isFinite(gain)) throw new Error('Invalid HDR fire reading at pixel '+p);
    if (gain >= 0.15 && hdrFx[i]-hdrFx[i+2] >= 0.25) {
      mask[p] = 1; fire.push({x,y,gain}); peak = Math.max(peak,gain);
      mass += gain; cx += x*gain; cy += y*gain;
    }
  }
  if (!mass) return {mask,hdr,display,peakX:0,peakY:0,length:0,radius:0};
  cx /= mass; cy /= mass;
  let xx = 0, xy = 0, yy = 0, px = 0, py = 0, core = 0;
  for (const {x,y,gain} of fire) {
    xx += gain*(x-cx)**2; xy += gain*(x-cx)*(y-cy); yy += gain*(y-cy)**2;
    if (gain >= peak/4) { px += x*gain; py += y*gain; core += gain; }
  }
  const angle = 0.5*Math.atan2(2*xy,xx-yy), u = Math.cos(angle), v = Math.sin(angle);
  let low = Infinity, high = -Infinity, weight = 0, moment = 0;
  for (const {x,y} of fire) {
    const projection = x*u+y*v;
    low = Math.min(low,projection); high = Math.max(high,projection);
  }
  for (let p=0; p<mask.length; p++) {
    const i = p*4, warm = (finalSrgb[i]-finalSrgb[i+2])/255-0.1;
    if (warm<=0 || display[p]<=0.18) continue;
    const signal = warm*display[p];
    weight += signal;
    moment += signal*((Math.floor(p/w)+0.5-cy)*u-(p%w+0.5-cx)*v)**2;
  }
  return {mask,hdr,display,peakX:px/core,peakY:py/core,length:high-low,radius:weight ? Math.sqrt(moment/weight) : 0};
}

// Each renderer contributes its own adjacent-frame union and its own denominator (run-b19).
function pairVigor(a,b) {
  let count = 0, hdr = 0, display = 0;
  for (let p=0; p<a.mask.length; p++) if (a.mask[p] || b.mask[p]) {
    count++; hdr += Math.abs(a.hdr[p]-b.hdr[p]); display += Math.abs(a.display[p]-b.display[p]);
  }
  return [hdr,display].map(sum => Math.max(1e-5,sum/Math.max(1,count)));
}

function error(actual,expected,relative = false) {
  assert.equal(actual.length,expected.length);
  let sum = 0, norm = 0;
  for (let i=0; i<actual.length; i++) { sum += (actual[i]-expected[i])**2; norm += expected[i]**2; }
  return Math.sqrt(sum/(relative ? norm : actual.length));
}
function pixelSha256(img) {
  const h = crypto.createHash('sha256');
  h.update(`RGB8 ${img.width}x${img.height}\n`);
  h.update(img.rgb);
  return h.digest('hex');
}
function rgbHash(rgba,w,h) {
  const rgb = new Uint8Array(w*h*3);
  for (let p=0; p<w*h; p++) for (let c=0; c<3; c++) rgb[p*3+c] = rgba[p*4+c];
  return pixelSha256({width:w,height:h,rgb});
}
function measureSequence(w,h) {
  const rows = [], semantic = {peakPositionRelError:0,plumeLengthRelError:0,bloomRadiusRelError:0,fireVigorRelError:0};
  const rel = (v,ref) => { assert.ok(ref>0,'missing reference fire signal'); return Math.abs(v-ref)/ref; };
  let previous, previousRef;
  function add(a,b,fb = features(b,w,h)) {
    assert.equal(a.frame,b.frame);
    for (const image of [a,b]) for (const [name,n] of Object.entries({
      hdrScene:w*h*4,hdrAo:w*h*4,hdrFx:w*h*4,finalSrgb:w*h*4,ao:(w>>1)*(h>>1),shaft:(w>>2)*(h>>2),
    })) assert.equal(image[name]?.length,n,name);
    const fa = features(a,w,h);
    let sum = 0, different = 0;
    for (let i=0; i<a.finalSrgb.length; i+=4) {
      let max = 0;
      for (let c=0; c<3; c++) {
        const d = a.finalSrgb[i+c]-b.finalSrgb[i+c];
        sum += d*d; max = Math.max(max,Math.abs(d));
      }
      if (max>=5) different++;
    }
    const rmse = Math.sqrt(sum/(w*h*3))/255;
    const row = {frame:a.frame,rmse,psnrDb:rmse ? -20*Math.log10(rmse) : 100,diffGe5Pct:100*different/(w*h),
      aoRmse:error(a.ao,b.ao),shaftRmse:error(a.shaft,b.shaft),hdrSceneRelError:error(a.hdrScene,b.hdrScene,true),
      hdrFxRelError:error(a.hdrFx,b.hdrFx,true)};
    if (sum===0) {
      row.rgb8Sha256 = rgbHash(a.finalSrgb,w,h);
      assert.equal(row.rgb8Sha256,rgbHash(b.finalSrgb,w,h));
      row.exactMatch = true;
    }
    rows.push(row);
    semantic.peakPositionRelError = Math.max(semantic.peakPositionRelError,Math.hypot((fa.peakX-fb.peakX)/w,(fa.peakY-fb.peakY)/h));
    semantic.plumeLengthRelError = Math.max(semantic.plumeLengthRelError,rel(fa.length,fb.length));
    semantic.bloomRadiusRelError = Math.max(semantic.bloomRadiusRelError,rel(fa.radius,fb.radius));
    if (previous) {
      const actual = pairVigor(previous,fa), expected = pairVigor(previousRef,fb);
      semantic.fireVigorRelError = Math.max(semantic.fireVigorRelError,...actual.map((v,i)=>rel(v,expected[i])));
    }
    previous = fa; previousRef = fb;
  }
  return {add,sample:{stages:[...stages],frames:rows,semantic}};
}
function compare(actual,expected) {
  const sequence = measureSequence(width,height);
  for (const [i,frame] of actual.entries()) sequence.add(frame,expected[i]);
  return sequence.sample;
}

function checkComponents(positive,negatives) {
  assert.equal(evaluateRasterSample('gate3',positive).pass,true,JSON.stringify(positive));
  for (const id of controls) {
    const sample = evaluateRasterSample('gate3',negatives[id]);
    assert.equal(sample.coverageOk,true,id);
    assert.ok(sample.checks.every(c=>c.validInput) && sample.checks.some(c=>!c.pass),id);
  }
}

function verify(positive,negativeControls) {
  const result = evaluateRasterGate('gate3',{...positive,negativeControls});
  assert.equal(result.pass,true,result.failures.join('\n')+'\n'+JSON.stringify({positive,negativeControls}));
  for (const id of controls) {
    assert.equal(result.negativeControls.results[id].caught,true,id);
    const swapped = evaluateRasterGate('gate3',{...negativeControls[id],negativeControls});
    assert.equal(swapped.coverageOk,true);
    assert.equal(swapped.pass,false,id);
    assert.ok(swapped.checks.some(c=>c.validInput && !c.pass),id);
  }
  return result;
}

test('recorded bottom-up r187 UVs select the same top-down depth texels across the viewport', () => {
  const nearest = (u,size)=>Math.floor(Math.fround(u*size));
  for (const [u,v,x,y] of [
    [0.0005208333022892475,0.9990740418434143,0,0], [0.0338541641831398,0.9972221851348877,64,2],
    [0.03281249478459358,0.9953703284263611,62,4], [0.05885416269302368,0.986111044883728,112,15],
    [0.49947914481163025,0.5009258985519409,958,538], [0.9994791150093079,0.0009259259095415473,1918,1078],
  ]) assert.deepEqual([nearest(u,1920),1079-nearest(v,1080)],[x,y]);
});

test('synthetic CPU component regression exercises all seven controls and verifies exact RGB hashes', () => {
  assert.equal(rgbHash(Uint8Array.of(2,3,5,7,11,13,17,19),2,1),
    pixelSha256({width:2,height:1,rgb:Uint8Array.of(2,3,5,11,13,17)}));
  const f = fixture();
  try {
    assert.deepEqual(stages,config.gates.gate3.targets.stages);
    const inputs = frames.map(f.at), opaque = opaqueReference(inputs[0].camera);
    const ref = inputs.map(s=>reference(s,opaque));
    assert.ok(ref[0].ao.some(x=>x<0.9));
    assert.ok(opaque.depth.some((z,i)=>z===inputs[0].camera.far && ref[0].hdrAo[4*i]<ref[0].hdrScene[4*i]),
      'filtered visibility darkens a sky pixel next to geometry');
    assert.ok(ref[0].shaft.some(x=>Math.abs(x)>0.01));
    const negative = Object.fromEntries(controls.map(id=>[id,compare(inputs.map(s=>reference(s,opaque,id)),ref)]));
    const positive = compare(ref,ref);
    for (const row of positive.frames) {
      assert.equal(row.exactMatch,true);
      assert.match(row.rgb8Sha256,/^[0-9a-f]{64}$/);
      assert.equal(row.psnrDb,100);
    }
    checkComponents(positive,negative);
  } finally { f.dispose(); }
});

test('r187 builds the full pass graph and each ablation without an adapter; restores and releases owned targets', () => {
  const f = fixture(), state = f.at(frames[1]), st = samplePostState(state.frame,0,params);
  try {
    for (const id of [null,...controls]) {
      const { renderer:r, shaders } = buildRenderer(), draw = r.render;
      const host = new THREE.RenderTarget(2,2), mrt = T.mrt({output:T.output});
      const draws = [];
      const build = r.backend.createNodeBuilder.bind(r.backend);
      let builder;
      r.backend.createNodeBuilder = (...args) => (builder = build(...args));
      r.setRenderTarget(host); r.setMRT(mrt);
      r.render = (object,cam) => {
        if (object.isScene) object.updateMatrixWorld(true);
        object.traverse(o => {
          if (!o.isMesh) return;
          if (o.name==='fx.breath.points') o.onBeforeRender(r,object,cam);
          draw(o,cam);
          const values = builder.uniforms.fragment.filter(u=>u.type==='float').map(u=>u.value);
          draws.push({target:r.getRenderTarget(),mesh:o,shader:shaders.at(-1),vertex:builder.vertexShader,values});
        });
      };
      const pipeline = createRasterPipeline({THREE,width,height,renderer:r,params:{...params,...(id && switchFor(id))}});
      try {
        const p = pipeline.render(state);
        assert.match(draws[0].shader,/smoothstep\(/);
        const destinations = [...new Set(draws.map(d=>d.target))];
        const flipTargets = [p.aoRaw,...(id==='ablate-post-volumetric' ? [] : [p.shaft])];
        const readers = flipTargets.map(dest=>draws[draws.findIndex(d=>d.target===dest)-1]);
        assert.deepEqual(destinations.slice(0,9),[p.hdrScene,p.depth,p.deviceZ,readers[0].target,p.aoRaw,p.aoX,p.ao,p.hdrAo,p.hdrFx]);
        assert.deepEqual(p.bloomDown.map(rt=>rt.width),[64,32,16,8]);
        for (const rt of [...p.bloomDown,...p.bloomUp,p.shaft,p.beauty]) assert.ok(destinations.includes(rt));
        assert.equal(destinations.at(-1),p.finalSrgb);
        assert.deepEqual([p.ao.width,p.ao.height,p.shaft.width,p.shaft.height],[64,32,32,16]);
        assert.deepEqual([p.hdrScene.texture.type,p.hdrScene.depthTexture.type,p.depth.texture.type,p.finalSrgb.texture.type],
          [THREE.HalfFloatType,THREE.FloatType,THREE.FloatType,THREE.UnsignedByteType]);
        const plume = draws.find(d=>d.mesh.name==='fx.breath.points');
        assert.equal(plume.target,p.hdrFx);
        assert.equal(plume.mesh.material.uniforms.tDepth.value,id==='ablate-particle-soft' ? null : p.deviceZ.texture);
        assert.equal(plume.target.depthTexture,null);
        assert.match(plume.shader,/textureLoad/);
        const metric = draws.find(d=>d.target===p.depth);
        assert.equal(metric.shader.includes('texture_depth_2d'),id!=='zero-depth-texture');
        assert.equal(draws.find(d=>d.target===p.hdrAo).values.includes(st.ao), id!=='ablate-post-ao');
        assert.equal(draws.find(d=>d.mesh.name==='linear-beauty').values.includes(st.bloom), id!=='ablate-post-bloom');
        const march = readers[1] ?? draws.find(d=>d.target===p.shaft);
        assert.equal(march.shader.includes('for ('), id!=='ablate-post-volumetric');
        for (const [i,{mesh,shader,vertex,target:scratch}] of readers.entries()) {
          assert.ok(mesh.parent.isScene && !mesh.isQuadMesh && !mesh.frustumCulled);
          assert.equal(mesh.material.side,THREE.DoubleSide); assert.equal(mesh.geometry.index,null);
          assert.deepEqual(Array.from(mesh.geometry.getAttribute('position').array),[-1,-1,0,3,-1,0,-1,3,0]);
          assert.match(vertex,/-\s*\(?\s*position\.y/);
          assert.match(shader,/textureSampleLevel\([^\n]*vec2<f32>\( [\w.]+\.x, 0\.5 \)/,'sample X without reflection');
          assert.match(shader,/textureSampleLevel\([^\n]*vec2<f32>\( 0\.5, [\w.]+\.y \)/,'sample in bottom-up Y');
          assert.match(shader,/textureLoad\(/,'fetch the selected float32 depth texel without filtering');
          const dest = flipTargets[i], flip = draws.find(d=>d.target===dest);
          assert.notEqual(scratch,dest);
          assert.deepEqual([scratch.width,scratch.height,scratch.texture.type,scratch.texture.format],
            [dest.width,dest.height,dest.texture.type,dest.texture.format]);
          assert.match(flip.shader,/textureLoad\(/); assert.doesNotMatch(flip.shader,/textureSample/);
          assert.match(flip.shader,/textureDimensions\([^\n]+\.y \) - 1 \) - \w+\.y/);
        }
        const optics = draws.find(d=>d.mesh.name===(id==='ablate-post-grade-cl' ? 'post.lens-fx' : 'post.grade-cl'));
        assert.equal(optics.values.includes(st.lens.kick), id!=='ablate-post-lens-fx');
        assert.equal(draws.at(-1).mesh.name==='post.grade-cl', id!=='ablate-post-grade-cl');
        assert.equal(r.getRenderTarget(),host);
        assert.equal(r.getMRT(),mrt);
        const post = draws.filter(d=>d.mesh.isQuadMesh);
        const released = watchDisposal([...destinations,...new Set([...post,...readers].map(d=>d.mesh.material)),
          ...readers.map(d=>d.mesh.geometry),plume.mesh.material,plume.mesh.geometry]);
        const fog = state.scene.fogNode, autoClear = r.autoClear;
        r.render = () => { if (r.getRenderTarget()===p.hdrFx) throw new Error('interrupted FX'); };
        assert.throws(()=>pipeline.render(state),/interrupted FX/);
        assert.equal(r.getRenderTarget(),host); assert.equal(r.getMRT(),mrt);
        assert.equal(state.scene.fogNode,fog); assert.equal(r.autoClear,autoClear);
        pipeline.dispose(); pipeline.dispose(); released();
        assert.throws(()=>pipeline.render(state),/disposed/);
      } finally { pipeline.dispose(); host.dispose(); }
    }
  } finally { f.dispose(); }
});

for (const [label, cam, options, skyDepth] of [
  ['registered anisotropy', camera(), {volumetric:{anisotropy:0.45}}, 0.5*160/(0.5+1e-5*(160-0.5))],
  ['zero-near orthographic camera', new THREE.OrthographicCamera(-2,2,2,-2,0,100), {}, (1-1e-5)*100],
]) test('built-in weather renders the first frame with ' + label, () => {
  const {renderer} = buildRenderer(), draw = renderer.render, builders = [];
  const build = renderer.backend.createNodeBuilder.bind(renderer.backend);
  renderer.backend.createNodeBuilder = (...args) => {
    const builder = build(...args);
    builders.push(builder);
    return builder;
  };
  renderer.render = (object, camera) => object.traverse(mesh => { if (mesh.isMesh) draw(mesh,camera); });
  const pipeline = createRasterPipeline({THREE,width:16,height:16,renderer,params:options});
  try {
    const passes = pipeline.render({scene:new THREE.Scene(),camera:cam,frame:2790});
    assert.equal(builders.at(-1).object.name,'post.grade-cl');
    assert.equal(passes.finalSrgb.texture.type,THREE.UnsignedByteType);
    const march = builders.find(b => b.fragmentShader.includes('for (') && b.uniforms.fragment.some(u => u.value===skyDepth));
    assert.ok(march,'volumetric march uses the projection-specific sky cutoff');
    if (options.volumetric) {
      const sun = new THREE.Vector3(0.558,0.423,0.714).normalize();
      assert.ok(march.uniforms.fragment.some(u => u.value?.isVector3 && u.value.distanceTo(sun)<1e-12));
    }
  } finally { pipeline.dispose(); }
});

test('bottom-up scratch follows the output size and format and restores the host on blit failure', () => {
  const {renderer} = buildRenderer(), sampler = glDepthSampler(THREE,{});
  const host = new THREE.RenderTarget(2,2), dest = new THREE.RenderTarget(13,7,{type:THREE.HalfFloatType});
  let scratch, interrupt = false;
  renderer.setRenderTarget(host);
  renderer.render = object=>{
    if (object.isScene) scratch = renderer.getRenderTarget();
    else if (interrupt) throw new Error('blit interrupted');
  };
  try {
    sampler.render(renderer,dest);
    const first = scratch;
    sampler.render(renderer,dest); assert.equal(scratch,first);
    dest.setSize(7,5); sampler.render(renderer,dest);
    assert.equal(scratch,first); assert.deepEqual([scratch.width,scratch.height],[7,5]);
    for (const [key,value] of [['type',THREE.FloatType],['format',THREE.RedFormat]]) {
      const old = scratch, released = watchDisposal([old]);
      dest.texture[key] = value; sampler.render(renderer,dest);
      released(); assert.notEqual(scratch,old); assert.equal(scratch.texture[key],value);
    }
    interrupt = true;
    assert.throws(()=>sampler.render(renderer,dest),/blit interrupted/);
    assert.equal(renderer.getRenderTarget(),host);
    const released = watchDisposal([scratch,sampler.mesh.geometry,sampler.mesh.material]);
    sampler.dispose(); sampler.dispose(); released();
  } finally { sampler.dispose(); host.dispose(); dest.dispose(); }
});

const referencePasses = ['ao','shaft','hdrScene','hdrAo','hdrFx','finalSrgb'];
async function capture(r,pipeline,input,names = [...referencePasses,'depth','deviceZ','beauty']) {
  const targets = pipeline.render(input), result = {frame:input.frame};
  for (const name of names) {
    const pixels = await read(r,targets[name]);
    result[name] = name==='ao' || name==='shaft' ? pixels.filter((_,i)=>i%4===0) : pixels;
  }
  return result;
}

async function withDevice(adapter,depthModes,run) {
  const device = await adapter.requestDevice();
  const saved = Object.getOwnPropertyDescriptor(globalThis,'self');
  try {
    globalThis.self = {requestAnimationFrame:()=>0,cancelAnimationFrame(){}};
    const canvas = {width,height,style:{},addEventListener(){},removeEventListener(){},getContext:()=>null};
    for (const reversedDepthBuffer of depthModes) {
      const renderer = new THREE.WebGPURenderer({device,canvas,antialias:false,reversedDepthBuffer});
      try {
        await renderer.init();
        assert.ok(renderer.backend.isWebGPUBackend);
        device.pushErrorScope('validation');
        const host = new THREE.RenderTarget(32,16,{samples:4,type:THREE.HalfFloatType});
        try {
          renderer.setRenderTarget(host);
          renderer.clear();
          await run(renderer,device,reversedDepthBuffer);
          assert.equal(renderer.getRenderTarget(),host);
          assert.equal(host.samples,4);
        } finally {
          renderer.setRenderTarget(null); host.dispose();
          assert.equal((await device.popErrorScope())?.message ?? null,null);
        }
      } finally { await renderer.dispose(); }
    }
  } finally {
    device.destroy();
    if (saved) Object.defineProperty(globalThis,'self',saved);
    else delete globalThis.self;
  }
}

test('Dawn null backend validates WGSL and attachment layouts without a hardware adapter', async () => {
  const {create,globals} = await import('webgpu');
  Object.assign(globalThis,globals);
  const gpu = create(['backend=null']), adapter = await gpu.requestAdapter();
  const saved = Object.getOwnPropertyDescriptor(globalThis.navigator,'gpu'), f = fixture();
  try {
    Object.defineProperty(globalThis.navigator,'gpu',{value:gpu,configurable:true});
    await withDevice(adapter,[false,true],async (renderer,device) => {
      const input = f.at(frames[1]);
      await dawnAddresses(renderer,...film.output.size);
      for (const variant of [{},...controls.map(switchFor),{ao:{...params.ao,method:'hbao'}}]) {
        const pipeline = createRasterPipeline({THREE,width,height,device,renderer,params:{...params,...variant}});
        try {
          pipeline.render(input);
          await device.queue.onSubmittedWorkDone();
        } finally { pipeline.dispose(); }
      }
      // Compile the capture replay path too, including real shot particles, sampled
      // depth output, independent metric texture, shadow, and every weather material.
      const layer = (ArrayType,channels,w=width,h=height)=>({data:new ArrayType(w*h*channels),w,h,channels});
      const inputs = {hdrScene:layer(Uint16Array,4),depth:layer(Float32Array,4),deviceDepth:layer(Float32Array,1),
        shadow:layer(Float32Array,1,4,4),cloud:layer(Uint8Array,4,4,4)};
      const cam = input.camera;
      const replay = replayFrame({frame:input.frame,plume:sampleFrame(input.frame),postState:samplePostState(input.frame),
        camera:{world:cam.matrixWorld.toArray(),fov:cam.fov,aspect:cam.aspect,near:cam.near,far:cam.far},
        weather:{...input.weather,shadow:{matrix:new THREE.Matrix4().toArray(),packed:false}}},inputs);
      try {
        for (const id of [null,...controls]) {
          const shot = createRasterPipeline({THREE,width,height,device,renderer,params:id ? switchFor(id) : {}});
          try { shot.render(replay.input); await device.queue.onSubmittedWorkDone(); }
          finally { shot.dispose(); }
        }
      } finally { replay.dispose(); }
    });
  } finally {
    f.dispose();
    if (saved) Object.defineProperty(globalThis.navigator,'gpu',saved);
    else delete globalThis.navigator.gpu;
  }
});

test('synthetic 128x64 Dawn pipeline and ablation regression with a 4x MSAA host', async t => {
  const probe = await probeOffscreenGpu();
  if (!probe.available) {
    assert.equal(probe.reason,'Dawn 未找到可用的 WebGPU 适配器');
    return t.skip(probe.reason);
  }
  const f = fixture();
  try {
    await withDevice(probe.adapter,[false,true],async (renderer,device,reversedDepthBuffer) => {
      const inputs = frames.map(f.at), opaque = opaqueReference(inputs[0].camera);
      const ref = inputs.map(s=>reference(s,opaque)), negative = {};
      let positive;
      for (const id of [null,...controls]) {
        const pipeline = createRasterPipeline({THREE,width,height,device,renderer,params:{...params,...(id && switchFor(id))}});
        try {
          const images = [];
          for (const [n,input] of inputs.entries()) {
            const image = await capture(renderer,pipeline,input);
            if (id==='zero-depth-texture') {
              assert.ok(image.depth.every(x=>x===0) && image.deviceZ.every(x=>x===0));
            } else if (!id) {
              assert.ok(error(image.beauty,ref[n].beauty,true) <= config.gates.gate3.thresholds.intermediate.hdrFxRelErrorMax,
                'linear beauty with bilateral shaft');
              for (let i=0; i<opaque.depth.length; i++) {
                const z = opaque.depth[i], cam = input.camera;
                const d = cam.far*(1-cam.near/z)/(cam.far-cam.near);
                assert.ok(Math.abs(image.depth[4*i]-z) < 0.0002);
                assert.ok(Math.abs(image.deviceZ[i]-(reversedDepthBuffer ? 1-d : d)) < 1e-6);
                assert.equal(image.depth[4*i+1],image.deviceZ[i]);
                assert.equal(image.depth[4*i+3],Number(z<cam.far));
              }
            }
            images.push(image);
          }
          const sample = compare(images,ref);
          if (id) negative[id] = sample;
          else positive = sample;
        } finally { pipeline.dispose(); }
      }
      checkComponents(positive,negative);
      t.diagnostic(JSON.stringify({reversedDepthBuffer,synthetic:positive}));
    });
  } finally { f.dispose(); }
});

test('candidate-only fire changes exceed the registered vigor bound', () => {
  function image(frame, extra) {
    const hdrAo = new Float32Array(64), hdrFx = new Float32Array(64), finalSrgb = new Uint8Array(64);
    for (const p of [0,1,4,5,...(extra ? [9,10] : [])]) {
      hdrFx[4*p] = p>=9 ? 12 : frame+1;
      finalSrgb[4*p] = p>=9 ? 120 : frame*10+230;
    }
    return {frame,hdrAo,hdrFx,finalSrgb,hdrScene:hdrFx,ao:new Float32Array(4),shaft:new Float32Array(1)};
  }
  const seq = measureSequence(4,4), first = image(0,false), last = image(1,false);
  seq.add(first,first); seq.add(image(1,true),last);
  const result = evaluateRasterSample('gate3',seq.sample);
  assert.ok(Math.abs(seq.sample.semantic.fireVigorRelError - ((4+2*12)/6-1)) < 1e-5);
  assert.ok(result.checks.some(c=>c.metric==='semantic.fireVigorRelError' && c.validInput && !c.pass));
  assert.throws(()=>seq.add({...last,shaft:undefined},last),/shaft/);
});

// This closure lives in the same r187 WebGL2 page as the locked shot. Observe the
// textures/uniforms actually bound by the marcher, including its un-compared PCF depth copy.
async function openLockedShot(size) {
  const THREE = await import('three');
  const base = '/beiming/sources/three/fire-breath/';
  const { build, FIRST_FRAME } = await import(base+'shot.js');
  const { samplePostState } = await import(base+'pipeline.js');
  if (THREE.REVISION!=='187') throw new Error('Expected WebGL2 r187');
  const renderer = new THREE.WebGLRenderer({antialias:false}), gl = renderer.getContext();
  let shot, shotKey;
  const target = new THREE.WebGLRenderTarget(1,1,{type:THREE.FloatType,depthBuffer:false});
  const geometry = new THREE.PlaneGeometry(2,2), material = new THREE.ShaderMaterial({
    uniforms:{map:{value:null}},vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:'uniform sampler2D map; void main(){gl_FragColor=vec4(texelFetch(map,ivec2(gl_FragCoord.xy),0).r);}',
    depthWrite:false,depthTest:false,blending:THREE.NoBlending,toneMapped:false,
  });
  const quad = new THREE.Mesh(geometry,material), screen = new THREE.Camera();
  quad.frustumCulled = false;
  let layers, marcher, shaftMesh, shaftColor, bytes, addressImage;
  const draw = renderer.render.bind(renderer);
  renderer.render = (object,camera) => {
    const u = object.children[0]?.material?.uniforms;
    if (u?.shadowProjection && u.cloudTex) { marcher = u; shaftMesh = object.children[0]; }
    if (object.material?.uniforms?.uShaftC) shaftColor = object.material.uniforms.uShaftC.value.toArray();
    draw(object,camera);
  };
  return {
    capture({frame,postState,grade,sites,checkAddresses}) {
      const key = JSON.stringify({impact:Boolean(postState),grade:grade ?? null});
      if (!shot || shotKey!==key) {
        shot?.dispose();
        shot = build({THREE,size,params:{...(postState ? {postState} : {}),...(grade ? {grade} : {})}});
        shotKey = key;
      }
      marcher = shaftColor = shaftMesh = addressImage = null;
      layers = shot.renderPasses(renderer,frame);
      if (!marcher?.hasShadow.value || !marcher.hasCloud.value || marcher.packedDepth.value || !shaftColor)
        throw new Error('Missing locked shadow, cloud or shaft input');
      const u = marcher, st = samplePostState(frame,0,{postState}), cam = shot.camera;
      const {time,camera,light,breath,particles} = shot.state(frame-FIRST_FRAME);
      // Read the reference sampler itself at the reported silhouette. This probe is
      // diagnostic only and uses the marcher's actual triangle, varying and metric map.
      let referenceProbe;
      if (!postState) {
        const uniforms = {tDepth:{value:u.tDepth.value},stride:{value:1}};
        const probe = new THREE.ShaderMaterial({uniforms,vertexShader:shaftMesh.material.vertexShader,
          fragmentShader:`varying vec2 uvScreen; uniform sampler2D tDepth; uniform float stride; void main() {
            vec2 t=stride/vec2(textureSize(tDepth,0));
            gl_FragColor=vec4(texture2D(tDepth,uvScreen-t).r,texture2D(tDepth,uvScreen+vec2(t.x,-t.y)).r,
              texture2D(tDepth,uvScreen+vec2(-t.x,t.y)).r,texture2D(tDepth,uvScreen+t).r); }`,
          depthTest:false,depthWrite:false,blending:THREE.NoBlending});
        const mesh = new THREE.Mesh(shaftMesh.geometry,probe), before = renderer.getRenderTarget();
        mesh.frustumCulled = false;
        function samples(layer,points) {
          target.setSize(layer.width,layer.height);
          renderer.setRenderTarget(target); draw(mesh,screen);
          return points.map(([x,y])=>{
            const taps = new Float32Array(4);
            renderer.readRenderTargetPixels(target,x,target.height-1-y,1,1,taps);
            return Array.from(taps);
          });
        }
        let addressMap;
        try {
          const raw = new Uint16Array(4), [x,y] = sites.ao;
          renderer.readRenderTargetPixels(layers.aoRaw,x,layers.aoRaw.height-1-y,1,1,raw);
          referenceProbe = {webglShaftTaps:samples(layers.shaft,sites.shaft),webglAoRaw:THREE.DataUtils.fromHalfFloat(raw[0])};
          if (checkAddresses) {
            // A full-size nearest R32F map identifies the exact source texel even on flat depth.
            const [w,h] = size, data = new Float32Array(w*h);
            for (let j=0; j<h; j++) for (let i=0; i<w; i++) data[j*w+i]=(h-1-j)*w+i;
            addressMap = new THREE.DataTexture(data,w,h,THREE.RedFormat,THREE.FloatType);
            addressMap.needsUpdate = true; uniforms.tDepth.value = addressMap;
            const shaft = samples(layers.shaft,sites.shaft);
            uniforms.stride.value = 0;
            referenceProbe.addresses = [...samples(layers.aoRaw,[sites.ao]),...shaft];
            const {width,height} = target;
            addressImage = {width,height,data:new Float32Array(width*height*4)};
            renderer.readRenderTargetPixels(target,0,0,width,height,addressImage.data);
          }
        } finally { renderer.setRenderTarget(before); addressMap?.dispose(); probe.dispose(); }
      }
      return {frame,referenceProbe,postState:st,plume:{time,camera:{fov:camera.fov},light,breath,particles},
        camera:{near:cam.near,far:cam.far,fov:cam.fov,aspect:cam.aspect,world:cam.matrixWorld.toArray()},
        weather:{lightColor:shaftColor.map(x=>x/st.shaft),shadow:{matrix:u.shadowProjection.value.toArray(),packed:false},
          clouds:{slope:u.slope.value.toArray(),azimuth:u.azimuth.value.toArray(),offset:u.drift.value.toArray(),
            radii:u.radii.value.toArray(),storm:u.storm.value.toArray(),segments:Array.from(u.lines.value),
            frequency:u.frequency.value,cover:u.cover.value,ceiling:u.ceilingY.value,edge:u.stormEdge.value}}};
    },
    layer(name) {
      let rt = layers[name], image;
      if (name==='deviceDepth' || name==='shadow') {
        const texture = name==='shadow' ? marcher.shadowTex.value : layers.hdrScene.depthTexture;
        target.setSize(texture.image.width,texture.image.height);
        material.uniforms.map.value = texture;
        renderer.setRenderTarget(target); draw(quad,screen); rt = target;
      } else if (name==='cloud') image = marcher.cloudTex.value.image;
      else if (name==='aoAddresses') image = addressImage;
      const {width:w,height:h} = image ?? rt;
      const ArrayType = image ? image.data.constructor : rt.texture.type===THREE.HalfFloatType ? Uint16Array :
        rt.texture.type===THREE.FloatType ? Float32Array : Uint8Array;
      const raw = image?.data ?? new ArrayType(w*h*4);
      if (!image) renderer.readRenderTargetPixels(rt,0,0,w,h,raw);
      if (gl.isContextLost() || gl.getError()!==gl.NO_ERROR) throw new Error('WebGL2 readback failed: '+name);
      const channels = ['ao','shaft','deviceDepth','shadow','aoAddresses'].includes(name) ? 1 : 4;
      const top = new ArrayType(w*h*channels);
      for (let y=0; y<h; y++) {
        const from = (h-1-y)*w*4, to = y*w*channels;
        if (channels===4) top.set(raw.subarray(from,from+w*4),to);
        else for (let x=0; x<w; x++) top[to+x] = raw[from+4*x];
      }
      bytes = new Uint8Array(top.buffer);
      return {w,h,channels,type:ArrayType.name,length:bytes.length};
    },
    chunk(offset) {
      const slice = bytes.subarray(offset,offset+1024*1024);
      let binary = '';
      for (let i=0; i<slice.length; i+=8192) binary += String.fromCharCode(...slice.subarray(i,i+8192));
      return btoa(binary);
    },
    dispose() { shot?.dispose(); target.dispose(); geometry.dispose(); material.dispose(); renderer.dispose(); },
  };
}

async function readWebGL(shot,name) {
  const desc = await shot.evaluate((s,key)=>s.layer(key),name);
  const ArrayType = {Uint16Array,Float32Array,Uint8Array}[desc.type];
  const data = new ArrayType(desc.w*desc.h*desc.channels), bytes = new Uint8Array(data.buffer);
  assert.equal(bytes.length,desc.length);
  for (let offset=0; offset<desc.length;) {
    const chunk = Buffer.from(await shot.evaluate((s,i)=>s.chunk(i),offset),'base64');
    assert.equal(chunk.length,Math.min(1024*1024,bytes.length-offset),name);
    bytes.set(chunk,offset); offset += chunk.length;
  }
  return {...desc,data};
}

function upload({data,w,h,channels}) {
  const type = data instanceof Float32Array ? THREE.FloatType : data instanceof Uint16Array ? THREE.HalfFloatType : THREE.UnsignedByteType;
  const tex = new THREE.DataTexture(data,w,h,channels===1 ? THREE.RedFormat : THREE.RGBAFormat,type);
  tex.needsUpdate = true;
  return tex;
}

function replayFrame(meta,inputs) {
  const c = meta.camera, camera = new THREE.PerspectiveCamera(c.fov,c.aspect,c.near,c.far);
  camera.matrix.fromArray(c.world).decompose(camera.position,camera.quaternion,camera.scale);
  camera.updateMatrixWorld();
  const maps = Object.fromEntries(Object.entries(inputs).map(([key,layer])=>[key,upload(layer)]));
  maps.cloud.wrapS = maps.cloud.wrapT = THREE.RepeatWrapping;
  maps.cloud.minFilter = maps.cloud.magFilter = THREE.LinearFilter;
  const sample = map => T.texture(map).load(T.ivec2(T.screenCoordinate)).setUpdateMatrix(false);
  const material = new THREE.MeshBasicNodeMaterial({
    vertexNode:T.vec4(T.positionGeometry.xy,0.5,1),fragmentNode:sample(maps.hdrScene),depthNode:sample(maps.deviceDepth).r,
    depthFunc:THREE.AlwaysDepth,fog:false,toneMapped:false,blending:THREE.NoBlending,
  });
  const scene = new THREE.Scene(), geometry = new THREE.PlaneGeometry(2,2), mesh = new THREE.Mesh(geometry,material);
  mesh.frustumCulled = false; scene.add(mesh);
  const {weather} = meta;
  return {input:{...meta,scene,camera,metricDepth:maps.depth,weather:{
    lightColor:weather.lightColor,clouds:{...weather.clouds,texture:maps.cloud},shadow:{...weather.shadow,texture:maps.shadow},
  }},dispose() { material.dispose(); geometry.dispose(); for (const tex of Object.values(maps)) tex.dispose(); }};
}

const registeredFrames = [2796, 2808, 2820, 2838, 2856, 2874, 2882];
// Use the registered shot's portable triangular IGN dither (grain=0.018 stays active on both
// backends) so cross-compiler fast-math reassociation on sin(dot(...)*43758.5453) does not dominate
// non-integer timestamps; integer-second hash dither parity is still verified on frame 2820.
const registeredGrade = {
  ditherMode: 'triangular',
};
const hashCheckFrame = 2820;
const tieSites = {ao:[56,7],shaft:[[242,47],[276,76]]};

// Only viewport size and sample offset affect the address, so measure it once per shot.
async function dawnAddresses(renderer,w,h) {
  const sampler = glDepthSampler(THREE,{load:xy=>T.float(xy.y.mul(w).add(xy.x))});
  const target = new THREE.RenderTarget(1,1,{type:THREE.FloatType,depthBuffer:false});
  const step = T.uniform(new THREE.Vector2()), previous = renderer.getRenderTarget();
  try {
    sampler.resize(w,h);
    const taps = [-1,1].flatMap(y=>[-1,1].map(x=>sampler.sample(sampler.uv.add(step.mul(T.vec2(x,y))))));
    sampler.mesh.material.fragmentNode = T.vec4(...taps);
    const sites = [];
    let ao;
    for (const [scale,points] of [[2,[tieSites.ao]],[4,tieSites.shaft]]) {
      step.value.set(scale===2 ? 0 : 1/w,scale===2 ? 0 : 1/h);
      target.setSize(w/scale,h/scale); sampler.render(renderer,target);
      if (scale===2) ao = (await read(renderer,target)).filter((_,i)=>i%4===0);
      for (const [x,y] of points) sites.push(Array.from((await renderer.readRenderTargetPixelsAsync(target,x,y,1,1)).subarray(0,4)));
    }
    return {ao,sites};
  } finally { renderer.setRenderTarget(previous); sampler.dispose(); target.dispose(); }
}
// Count errors against the full-resolution hit mask before any AO or FX. The
// 4x4 footprint includes either texel adjacent to each nearest-sampler tie.
function shaftResiduals(candidate,reference,depth,w,h) {
  const counts = {mixedHitSky:0,allHit:0,allSky:0};
  const sw = w/4;
  assert.equal(candidate.length,sw*(h/4));
  assert.equal(reference.length,candidate.length);
  assert.equal(depth.length,w*h*4);
  for (let i=0; i<candidate.length; i++) {
    if (Math.abs(candidate[i]-reference[i])<=0.01) continue;
    const x = 4*(i%sw), y = 4*Math.floor(i/sw);
    let hits = 0;
    for (let dy=0; dy<4; dy++) for (let dx=0; dx<4; dx++) hits += depth[4*((y+dy)*w+x+dx)+3];
    counts[hits===0 ? 'allSky' : hits===16 ? 'allHit' : 'mixedHitSky']++;
  }
  return counts;
}

test('shaft residuals count errors over 0.01 both on and away from sky silhouettes', () => {
  const depth = new Float32Array(4*16*4);
  for (let p=0; p<64; p++) depth[4*p+3] = Number(p%16<6);
  assert.deepEqual(shaftResiduals([0,0.02,0.03,0.01],[0.02,0,0,0],depth,16,4),
    {mixedHitSky:1,allHit:1,allSky:1});
});

function casesForFrame(frame) {
  const neutral = {ids:[null,...controls],frame};
  if (frame!==impactFrame) return [neutral];
  return [{...neutral,ids:neutral.ids.filter(id=>id!==lensControl)},
    {ids:[null,lensControl],frame,postState:impactPostState}];
}

test('registered lens impact uses the same active frame on both backends and preserves the neutral positive', () => {
  const cases = registeredFrames.flatMap(casesForFrame);
  assert.deepEqual(cases.filter(c=>!c.postState).map(c=>c.frame),registeredFrames);
  assert.deepEqual(cases.filter(c=>c.ids.includes(lensControl)).map(c=>c.frame),registeredFrames);
  const active = cases.filter(c=>c.postState);
  assert.equal(active.length,1); assert.deepEqual(active[0].ids,[null,lensControl]);
  const {lens} = samplePostState(active[0].frame,0,{postState:active[0].postState});
  assert.ok(lens.kick>0.2 && lens.ring.strength>0);
  assert.ok(samplePostState(impactFrame).lens.kick<1e-4);
});

async function compareLockedShot(shot,renderer,device) {
  const [w,h] = film.output.size;
  const sequences = new Map([null,...controls].map(id=>[id,measureSequence(w,h)]));
  const impact = measureSequence(w,h), hashCheck = measureSequence(w,h);
  const cases = [
    ...registeredFrames.flatMap(casesForFrame).map(entry=>({...entry,grade:registeredGrade})),
    {frame:hashCheckFrame,ids:[null],grade:{ditherMode:'hash'},isHashCheck:true},
  ];
  for (const {frame,postState,ids,grade,isHashCheck} of cases) {
    const {referenceProbe,...meta} = await shot.evaluate((s,options)=>s.capture(options),
      {frame,postState,grade,sites:tieSites,checkAddresses:!isHashCheck && frame===registeredFrames[0]});
    assert.equal(meta.frame,frame);
    assert.ok(meta.postState?.lens && meta.plume?.breath && meta.plume?.particles.fire.length>0);
    if (postState) assert.ok(meta.postState.lens.kick>0.2 && meta.postState.lens.ring.strength>0);
    assert.ok(meta.weather.lightColor.every(Number.isFinite));
    const inputs = {}, reference = {frame};
    for (const name of [...referencePasses,'depth','deviceDepth','shadow','cloud']) {
      const layer = await readWebGL(shot,name);
      const scale = name==='ao' ? 2 : name==='shaft' ? 4 : 1;
      if (name!=='shadow' && name!=='cloud') assert.deepEqual([layer.w,layer.h],[w/scale,h/scale],name);
      const format = ['finalSrgb','cloud'].includes(name) ? 'Uint8Array' :
        ['depth','deviceDepth','shadow'].includes(name) ? 'Float32Array' : 'Uint16Array';
      assert.equal(layer.type,format,name);
      if (['hdrScene','depth','deviceDepth','shadow','cloud'].includes(name)) inputs[name] = layer;
      if (referencePasses.includes(name)) reference[name] = layer.data instanceof Uint16Array ?
        Float32Array.from(layer.data,THREE.DataUtils.fromHalfFloat) : layer.data;
    }
    assert.equal(inputs.depth.data.length,w*h*4);
    assert.equal(inputs.deviceDepth.data.length,w*h);
    assert.ok(inputs.depth.data.every(Number.isFinite),'non-finite WebGL metric depth');
    assert.ok(inputs.deviceDepth.data.every((d,i)=>d>=0 && d<=1 && d===inputs.depth.data[i*4+1]),'WebGL device depth');
    assert.ok(inputs.depth.data.some((x,i)=>i%4===3 && x===1),'missing opaque hits');
    assert.ok(inputs.shadow.data.some(z=>z>0 && z<1),'missing shadow casters');
    const replay = replayFrame(meta,inputs), refFeatures = features(reference,w,h);
    try {
      // Release the entire pyramid between variants to bound peak device memory at full film size.
      for (const id of ids) {
        const pipeline = createRasterPipeline({THREE,width:w,height:h,renderer,device,
          params:{...(id ? switchFor(id) : {}),grade}});
        try {
          const auditDepth = !id || id==='zero-depth-texture';
          const names = auditDepth ? [...referencePasses,'deviceZ','depth'] : referencePasses;
          const pixels = await capture(renderer,pipeline,replay.input,names);
          if (!id) {
            assert.ok(pixels.deviceZ.every((d,i)=>d===inputs.deviceDepth.data[i]),'opaque device depth replay');
            assert.ok(pixels.depth.every((v,i)=>v===inputs.depth.data[i]),'metric depth replay');
          } else if (auditDepth) {
            assert.ok(pixels.deviceZ.every(d=>d===0) && pixels.depth.every(v=>v===0),'zero depth replay');
          }
          const sequence = isHashCheck ? hashCheck : postState && !id ? impact : sequences.get(id);
          sequence.add(pixels,reference,refFeatures);
          const row = sequence.sample.frames.at(-1);
          if (postState) row.variant = 'V15-6-impact';
          if (isHashCheck) row.variant = 'hash-dither-integer-sec';
          if (!id && !postState && !isHashCheck) {
            row.shaftResidualsGt001 = shaftResiduals(pixels.shaft,reference.shaft,inputs.depth.data,w,h);
            const {aoRaw,shaft} = pipeline.passes, [ax,ay] = tieSites.ao;
            const ao = await renderer.readRenderTargetPixelsAsync(aoRaw,ax,ay,1,1);
            const cpuAoRaw = evaluateAOPixel({depth:inputs.deviceDepth.data,width:w,height:h,
              camera:replay.input.camera,depthEncoding:'device'},ax,ay)[0];
            row.probe = {cpuAoRaw,webglAoRaw:referenceProbe.webglAoRaw,dawnAoRaw:THREE.DataUtils.fromHalfFloat(ao[0]),shaft:[]};
            for (const [i,[x,y]] of tieSites.shaft.entries()) {
              const beam = await renderer.readRenderTargetPixelsAsync(shaft,x,y,1,1);
              const cx = Math.floor((x+0.5)/shaft.width*w), cy = Math.floor((shaft.height-y-0.5)/shaft.height*h);
              const cpuShaftTaps = [-1,1].flatMap(dy=>[-1,1].map(dx=>inputs.depth.data[4*((h-1-cy-dy)*w+cx+dx)]));
              row.probe.shaft.push({x,y,webglShaftTaps:referenceProbe.webglShaftTaps[i],cpuShaftTaps,
                dawnShaftGuide:beam[1],dawnShaft:beam[0],webglShaft:reference.shaft[y*shaft.width+x]});
            }
            if (frame===registeredFrames[0]) {
              const dawn = await dawnAddresses(renderer,w,h);
              const webgl = await readWebGL(shot,'aoAddresses');
              assert.equal(dawn.ao.length,webgl.data.length);
              row.probe.aoAddressParity = {pixels:dawn.ao.length,
                matches:dawn.ao.reduce((count,value,i)=>count+Number(value===webgl.data[i]),0)};
              const xy = address=>[address%w,Math.floor(address/w)];
              row.probe.addresses = [tieSites.ao,...tieSites.shaft].map((site,i)=>({site,
                webgl:referenceProbe.addresses[i].map(xy),dawn:dawn.sites[i].map(xy)}));
            }
          }
        } finally { pipeline.dispose(); }
      }
    } finally { replay.dispose(); }
  }
  for (const seq of sequences.values()) assert.deepEqual(seq.sample.frames.map(row=>row.frame),registeredFrames);
  const [impactOn] = impact.sample.frames, [hashIntegerSec] = hashCheck.sample.frames;
  return {...sequences.get(null).sample,impactOn,hashIntegerSec,
    negativeControls:Object.fromEntries(controls.map(id=>[id,sequences.get(id).sample]))};
}

export async function runFormalGate3Acceptance({strict = true, probe = probeOffscreenGpu} = {}) {
  const unavailable = reason => {
    if (strict || process.env.BEIMING_RASTER_GATE_STRICT==='1') throw new Error(reason);
    return {skipped:reason};
  };
  const gpu = await probe();
  if (!gpu.available && gpu.reason && gpu.reason!=='Dawn 未找到可用的 WebGPU 适配器') throw new Error(gpu.reason);
  if (!gpu.available || !gpu.adapter) return unavailable(gpu.reason ?? 'Dawn adapter unavailable');
  const lock = JSON.parse(await readFile(new URL('./fire-breath/film.lock',import.meta.url),'utf8'));
  assert.deepEqual(resolveFilmLock(film),lock);
  let browser;
  try { browser = await launchBrowser(); }
  catch (err) { if (['env.browser-launch','env.playwright-missing'].includes(err.code)) return unavailable(err.message); throw err; }
  try {
    const server = await startServer();
    try {
      const page = await browser.newPage(), errors = [];
      page.on('pageerror',e=>errors.push(e.message));
      page.on('console',msg=>{ if (msg.type()==='error') errors.push(msg.text()); });
      await page.goto(server.origin);
      if (!(await probeGpu(page)).webgl2) return unavailable('WebGL2 reference unavailable');
      const shot = await page.evaluateHandle(openLockedShot,film.output.size);
      try {
        let submission;
        await withDevice(gpu.adapter,[false],async (r,d)=>{ submission = await compareLockedShot(shot,r,d); });
        assert.deepEqual(errors,[]);
        const {negativeControls,...positive} = submission;
        const result = verify(positive,negativeControls);
        for (const {site,webgl,dawn} of positive.frames[0].probe.addresses) {
          assert.deepEqual(dawn,webgl,'nearest depth texels at '+site+' (top-down X,Y)');
        }
        const impactOff = negativeControls[lensControl].frames.find(row=>row.variant==='V15-6-impact');
        const {psnrMinDb,diffGe5PctMax} = config.gates.gate3.thresholds.finalSrgb;
        assert.ok(positive.impactOn?.psnrDb>=psnrMinDb,'Dawn impact-on vs WebGL2 impact-on: '+JSON.stringify(positive.impactOn));
        assert.ok(impactOff?.psnrDb<psnrMinDb && impactOff.diffGe5Pct>diffGe5PctMax,
          'Dawn impact-off vs WebGL2 impact-on: '+JSON.stringify(impactOff));
        assert.ok(positive.hashIntegerSec?.psnrDb>=60 && positive.hashIntegerSec.diffGe5Pct<=diffGe5PctMax,
          'Dawn integer-second hash dither parity: '+JSON.stringify(positive.hashIntegerSec));
        return {submission,result};
      } finally { await shot.evaluate(s=>s.dispose()); await shot.dispose(); }
    } finally { await server.close(); }
  } finally { await browser.close(); }
}

test('strict formal acceptance fails closed without a Dawn adapter', async () => {
  await assert.rejects(runFormalGate3Acceptance({strict:true,probe:async()=>({available:false})}),/Dawn adapter unavailable/);
});

test('formal Gate 3 compares registered locked-shot WebGL2 r187 keyframes with Dawn', async t => {
  const report = await runFormalGate3Acceptance({strict:process.env.BEIMING_RASTER_GATE_STRICT==='1'});
  if (report.skipped) return t.skip(report.skipped);
  t.diagnostic(JSON.stringify(report.submission));
});
