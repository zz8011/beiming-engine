import * as WebGPU from 'three/webgpu';
import { create as hdrChain, fullscreen, hdrTarget } from '../../../cards/_raster/post/hdr-chain/raster.mjs';
import { create as ambient, depthNodes, projection, withTarget } from '../../../cards/_raster/post/ao/raster.mjs';
import { create as bloomPyramid } from '../../../cards/_raster/post/bloom/raster.mjs';
import { create as volumetric } from '../../../cards/_raster/post/volumetric/raster.mjs';
import { create as grading } from '../../../cards/_raster/post/grade-cl/raster.mjs';
import { bilinear, create as lensFx } from '../../../cards/_raster/post/lens-fx/raster.mjs';
import { create as breath } from '../../../cards/_raster/particle/fx-breath/raster.mjs';
import { attachNodeHook } from '../../../cards/_raster/mechanism/three-patch/raster.mjs';
import { createHeightFogNode } from '../../../cards/_raster/atmosphere/height-fog/raster.mjs';
import { samplePostState } from './pipeline.js';
import { createWeather } from './post-weather.js';
import { railPoint } from './motion-flight.js';
import { sampleFrame } from './scene.js';
import { plumeMeshes } from './particle-plume.js';
import { applyPremultBlending } from '../../../cards/particle/premult/three.js';

export const stages = Object.freeze([
  'post.ao', 'particle.soft', 'post.bloom', 'post.volumetric', 'post.grade-cl', 'post.lens-fx',
]);

// fx.breath owns the min-pixel footprint, depth fade and premultiplied blend. The hard
// variant retains opaque occlusion at the same billboard centre as the soft variant.
export function createRasterFireBreathPass(ctx, { spec, soft, deviceDepth, metricDepth }) {
  const { THREE } = ctx, T = THREE.TSL;
  if (!spec) return lockedOverlay(ctx, soft, deviceDepth);
  const fx = breath({ ...ctx, depthTexture: soft ? deviceDepth : null }, { spec });
  const scene = new THREE.Scene();
  scene.add(fx.object);
  let hook, disposed = false;
  if (!soft) {
    const z = T.varying(T.modelViewMatrix.mul(T.vec4(T.attribute('aCenter', 'vec3'), 1)).z.negate());
    const opaque = T.texture(metricDepth).load(T.ivec2(T.screenCoordinate)).r;
    hook = attachNodeHook(fx.material, {
      id: 'opaque-depth-test', slot: 'fragmentNode',
      apply: previous => T.select(z.lessThanEqual(opaque), previous, T.vec4(0)),
    });
  }
  return {
    render(renderer, camera, frame, sub) {
      if (disposed) throw new Error('Fire breath disposed');
      fx.apply(frame, sub);
      renderer.render(scene, camera);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      hook?.detach();
      fx.dispose();
      scene.clear();
    },
  };
}

/**
 * Fixed-size, single-sampled post chain. render({ scene, camera, frame, sub?, weather? })
 * borrows an opaque WebGPU scene and camera. Frame numbers are absolute at 60 Hz.
 * A locked-shot replay may supply its plume and postState, the captured RGBA32F
 * metricDepth and the volume card's native shadow/cloud textures.
 * Every returned target belongs to this pipeline and is reused on the next frame.
 */
export function createRasterPipeline({ THREE = WebGPU, width, height, device, renderer, params = {} }) {
  const T = THREE.TSL, ctx = { THREE, size: [width, height], fps: 60, device, renderer };
  const disabled = new Set(typeof params.disableCards === 'string' ? [params.disableCards] : params.disableCards);
  for (const id of disabled) if (!stages.includes(id)) throw new RangeError('Unknown raster stage ' + id);
  if (params.zeroDepth !== undefined && typeof params.zeroDepth !== 'boolean') throw new TypeError('Expected boolean zeroDepth');
  const on = id => !disabled.has(id);
  const resources = [];
  const own = resource => { resources.push(resource); return resource; };
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const resource of resources.reverse()) resource.dispose();
    resources.length = 0;
  }

  try {
    const chain = own(hdrChain(ctx));
    const hdrScene = chain.sceneTarget;
    const half = () => own(hdrTarget(THREE, width, height));
    const target = (type, format = THREE.RGBAFormat, w = width, h = height) =>
      own(new THREE.RenderTarget(w, h, {
        type, format, depthBuffer: false, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      }));
    const depth = target(THREE.FloatType), deviceZ = target(THREE.FloatType, THREE.RedFormat);
    const hdrAo = half(), hdrFx = half(), bloomFull = half(), base = half(), beauty = half();
    const finalSrgb = target(THREE.UnsignedByteType);
    const passes = { hdrScene, depth, deviceZ, hdrAo, hdrFx, bloomFull, beauty, finalSrgb };
    for (const [name, rt] of Object.entries(passes)) rt.texture.name = name;

    const cameraDepth = depthNodes(THREE), reversed = T.uniform(false);
    const quad = (name, fragment) => own(fullscreen(THREE, name, fragment));
    const metric = quad('metric-depth', () => {
      if (params.zeroDepth) return T.vec4(0);
      const d = cameraDepth.unpack(T.screenUV).r, z = cameraDepth.meters(d);
      const hit = T.select(reversed, d.greaterThan(0), d.lessThan(1));
      return T.vec4(z, d, 0, T.float(hit));
    });
    const load = input => input.load(T.ivec2(T.screenCoordinate)).setUpdateMatrix(false);
    const extract = quad('device-depth-copy', input => T.vec4(load(input).g, 0, 0, 0));
    const copy = quad('copy-hdr', load);
    const ao = own(ambient(ctx, params.ao));
    const fx = own(createRasterFireBreathPass(ctx, {
      soft: on('particle.soft'), spec: params.breath, deviceDepth: deviceZ.texture, metricDepth: depth.texture,
    }));
    const bloom = own(bloomPyramid(ctx, { ...params.bloom, enabled: true, intensity: 1 }));
    const scatter = params.volumetric ?? {};
    const hasShaft = on('post.volumetric') && scatter.enabled !== false && scatter.steps !== 0 && scatter.intensity !== 0;
    const volume = hasShaft ? own(volumetric(ctx, scatter)) : null;
    const black = !volume && target(THREE.FloatType, THREE.RGBAFormat, Math.max(2, width >> 2), Math.max(2, height >> 2));
    const zero = !volume && quad('shaft-off', () => T.vec4(0));
    const grade = on('post.grade-cl') ? own(grading(ctx, params.grade)) : null;
    const lens = !grade && on('post.lens-fx') ? own(lensFx(ctx)) : null;
    const ungradedLens = lens && half();
    const mixGlow = T.uniform(0), flash = T.uniform(0);
    const glow = T.texture(bloomFull.texture);
    const blend = quad('linear-beauty', input => {
      const src = load(input), b = load(glow).rgb;
      return T.vec4(T.mix(src.rgb, b, mixGlow), src.a);
    });
    const finishBeauty = quad('beauty-flash', input => {
      const src = load(input);
      return T.vec4(src.rgb.max(0).add(load(glow).rgb.mul(flash).mul(0.25)), src.a);
    });
    let lit;
    const beam = T.uniformTexture(), lightColor = T.uniform(new THREE.Vector3());
    const display = !grade && own(fullscreen(THREE, 'display-transfer', input => {
      const src = load(input), b = load(glow).rgb;
      let sum = T.float(0);
      for (const x of [-4, 4]) for (const y of [-4, 4]) {
        const at = T.screenUV.add(T.vec2(x, y).div(T.screenSize));
        sum = sum.add(bilinear(T, beam, at).r);
      }
      const rgb = T.mix(src.rgb, b, mixGlow).add(lightColor.mul(sum.mul(0.25)).mul(src.a))
        .max(0).add(b.mul(flash).mul(0.25));
      const srgb = T.select(rgb.lessThanEqual(0.0031308), rgb.mul(12.92), rgb.pow(1 / 2.4).mul(1.055).sub(0.055));
      return T.vec4(srgb, src.a);
    }, [beam]));
    const fog = own(createHeightFogNode(params.fog, { THREE, TSL: T }));
    let weather;

    function renderRasterPostChain({ scene, camera, frame, sub = 0, weather: suppliedWeather, plume, postState, metricDepth }, r = renderer) {
      if (disposed) throw new Error('Raster pipeline disposed');
      if (!scene?.isScene || !camera?.isCamera || !r) throw new TypeError('Expected scene, camera and renderer');
      if (!Number.isInteger(frame) || frame < 0 || !Number.isFinite(sub) || sub < 0 || sub >= 1) {
        throw new RangeError('Expected absolute frame and subframe in [0,1)');
      }
      const st = postState ?? samplePostState(frame, sub, params), time = (frame + sub) / 60;
      const { autoClear, autoClearColor, autoClearDepth } = r;
      const hadFog = Object.hasOwn(scene, 'fogNode'), oldFog = scene.fogNode;
      return withTarget(r, () => {
        try {
          r.autoClear = r.autoClearColor = r.autoClearDepth = true;
          scene.fogNode = oldFog ?? fog.fogNode;
          r.setRenderTarget(hdrScene);
          r.render(scene, camera);
          r.autoClear = false;
          // Resolve the opaque pass before sampling. FX draws into a depthless target.
          const proj = projection(camera, width, height);
          reversed.value = proj.reversed;
          cameraDepth.sync(proj, 'device', hdrScene.depthTexture);
          metric.render(r, hdrScene.depthTexture, depth);
          extract.render(r, depth.texture, deviceZ);
          if (metricDepth && !params.zeroDepth) copy.render(r, metricDepth, depth);

          ao.setState({ strength: on('post.ao') ? st.ao : 0 });
          const layers = ao.render(r, {
            camera,
            depth: deviceZ.texture,
            depthEncoding: 'device',
            color: hdrScene.texture,
            target: hdrAo,
          });
          Object.assign(passes, { aoRaw: layers.raw, aoX: layers.blurX, ao: layers.filtered });
          copy.render(r, hdrAo.texture, hdrFx);
          r.setRenderTarget(hdrFx);
          fx.render(r, camera, frame, sub, plume);

          bloom.render(r, hdrFx.texture, bloomFull);
          passes.bloom = bloom.targets.up[0] ?? bloom.targets.down[0];
          passes.bloomDown = bloom.targets.down;
          passes.bloomUp = bloom.targets.up;
          mixGlow.value = on('post.bloom') ? st.bloom : 0;
          flash.value = on('post.bloom') ? st.flash : 0;
          const ordinaryCA = grade ? st.ca : 0;
          const optics = on('post.lens-fx') ? { ...st, caBase: ordinaryCA } : {
            caBase: grade ? ordinaryCA + Math.min(st.shake * 0.02, 0.01) : 0,
            shake: 0, lens: { kick: 0, fringe: 0, ring: { strength: 0 } },
          };
          if (lens) {
            lens.setState(optics);
            lens.render(r, hdrFx.texture, ungradedLens);
          }
          blend.render(r, hdrFx.texture, base);
          let light = [0, 0, 0];
          if (volume) {
            let state = suppliedWeather;
            if (!state) {
              // The opaque host supplies a native shadow capture when available. Reuse
              // the shot's cloud atlas and rail openings without its WebGL caster pass.
              weather ??= own(createWeather(THREE, { scene: new THREE.Scene(), railPoint }));
              state = weather.frame(r, width, time);
              state.clouds.texture.flipY = true;
              // The volume pass normalizes the direction reconstructed from the cloud projection.
              const [x, z] = state.clouds.slope;
              state.sunDirection = [x, 1, z];
            }
            light = state.lightColor.map(v => v * st.shaft);
            const { near, far } = camera;
            const skyDepth = camera.isOrthographicCamera
              ? near + (1 - 0.00001) * (far - near)
              : near * far / (near + 0.00001 * (far - near));
            volume.setFrame({ ...state, camera, lightColor: light, skyDepth });
            const target = flash.value ? (lit ??= half()) : beauty;
            passes.shaft = volume.render(r, { camera, color: base.texture, depth: depth.texture, target });
            if (target !== beauty) finishBeauty.render(r, target.texture, beauty);
          } else {
            zero.render(r, hdrFx.texture, black);
            passes.shaft = black;
            finishBeauty.render(r, base.texture, beauty);
          }
          if (grade) {
            // The locked display path samples all three layers at the lens UV inside
            // grade, once. The separate linear beauty uses the volume card's bilateral resolve.
            grade.setState({
              ...st, ...optics,
              exposure: st.exposure * 1.06,
              time,
              bloom: mixGlow.value,
              flash: flash.value,
              shaftColor: light,
            });
            grade.setLayers({ bloom: passes.bloom.texture, shaft: passes.shaft.texture });
            grade.render(r, hdrFx.texture, finalSrgb);
          } else {
            beam.value = passes.shaft.texture;
            lightColor.value.fromArray(light);
            display.render(r, (ungradedLens || hdrFx).texture, finalSrgb);
          }
          return passes;
        } finally {
          if (hadFog) scene.fogNode = oldFog;
          else delete scene.fogNode;
          Object.assign(r, { autoClear, autoClearColor, autoClearDepth });
        }
      });
    }
    return { passes, render: renderRasterPostChain, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

// The shot owns the birth samples, vertex attributes and layer ordering. Reuse its
// geometry/updater and draw its five emissive/absorbing layers with native node materials.
function lockedOverlay({THREE,size}, soft, deviceDepth) {
  const T = THREE.TSL, scene = new THREE.Scene();
  const rig = plumeMeshes(THREE,{},scene,...size), bindings = scene.children[0].material.uniforms;
  const time = T.uniform(0), power = T.uniform(0), reach = T.uniform(0), pxK = T.uniform(0);
  const direction = T.uniform(bindings.uDir.value), mouth = T.uniform(bindings.uMouth.value);
  const view = p => T.cameraViewMatrix.mul(T.vec4(p,1)), proj = T.cameraProjectionMatrix;
  const device = T.texture(deviceDepth).load(T.ivec2(T.screenCoordinate)).setUpdateMatrix(false).r;
  const near = T.cameraNear, far = T.cameraFar;
  const ortho = proj.element(3).w.equal(1), reversed = proj.element(2).z.greaterThan(0);
  const linearDepth = near.add(T.select(reversed, device.oneMinus(), device).mul(far.sub(near)));
  const perspectiveDepth = near.mul(far).div(T.select(reversed,
    near.add(device.mul(far.sub(near))),far.sub(device.mul(far.sub(near)))));
  const meters = T.select(ortho, linearDepth, perspectiveDepth);
  const noise = T.wgsl(`
    fn hash2(p:vec2f)->f32 { var q=fract(p.xyx*vec3f(.1031,.1030,.0973)); q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }
    fn noise2(p:vec2f)->f32 { let i=floor(p); var f=fract(p); f=f*f*(3.-2.*f);
      return mix(mix(hash2(i),hash2(i+vec2f(1,0)),f.x),mix(hash2(i+vec2f(0,1)),hash2(i+1.),f.x),f.y); }
    fn fb(p:vec2f)->f32 { return .55*noise2(p)+.28*noise2(p*2.1+4.)+.12*noise2(p*4.4+17.)+.05*noise2(p*8.8); }`);
  const puff = T.wgslFn(`fn puff(uv:vec2f,life:f32,kind:u32)->vec4f {
    let q=uv*2.-1.; let r=length(q); let n=fb(q*4.+2.);
    let p=1.-smoothstep(.16,1.,r+.36*(n-.52));
    if(kind==1u){let disk=1.-smoothstep(0.,1.,r); return vec4f(vec3f(12.,3.2,.50)*disk*disk,0.);}
    if(kind==2u){let a=p*.27; return vec4f(mix(vec3f(.25,.11,.095),vec3f(.045,.018,.024),life)*a,a);}
    var c=mix(vec3f(4.2,2.3,.7),vec3f(3.,.62,.06),smoothstep(0.,.30,life));
    c=mix(c,vec3f(.9,.06,.015),smoothstep(.30,.85,life));
    let light=clamp(.24+.42*p+.35*n,0.,1.);
    return vec4f(c*p*(.10+2.3*pow(light,3.))*.17*(1.-smoothstep(.55,1.,life)),0.);
  }`,[noise]);
  const tip = T.wgslFn(`fn fireTip(uv:vec2f,t:f32)->vec4f {
    let q=2.*uv-1.; let dir=q/max(length(q),.001);
    let curl=vec2f(fb(q*3.+t*.7),fb(q*3.7-t*.8))-.5;
    let r=length(q+curl*.33); let swirl=fb(q*6.-dir*t*2.7); let radius=.085*(.83+.53*swirl);
    let knot=1.-smoothstep(radius*.46,radius,r);
    let reach=.19+.42*pow(fb(dir*3.9+t*.74),1.6)+.14*swirl;
    let flame=pow(clamp(1.-(r-radius)/reach,0.,1.),2.)*(.35+1.24*swirl);
    let light=vec3f(11.,8.,4.5)*knot+mix(vec3f(3.,.5,.04),vec3f(6.4,2.7,.45),flame)*flame*1.7*(1.-.6*knot)+vec3f(.85,.4,.15)*exp(-4.5*r);
    return vec4f(light*.36*(1.-smoothstep(.8,1.,r)),0.);
  }`,[noise]);
  const bands = T.wgsl(`
    fn lattice(cell:vec2f,period:f32,salt:f32)->f32 {
      let q=cell-floor(cell/period)*period; return fract(43758.5453*sin(q.x*127.1+q.y*311.7+17.31*salt)); }
    fn band(st:vec2f,freq:f32,seed:f32)->f32 {
      var f=freq; var sum=0.; var w=.5;
      for(var j=0;j<5;j++){let x=fract(st)*f; let ij=floor(x); var v=fract(x); v*=v*(3.-2.*v); let s=seed+f32(j)*3.7;
        sum+=w*mix(mix(lattice(ij,f,s),lattice(ij+vec2f(1,0),f,s),v.x),mix(lattice(ij+vec2f(0,1),f,s),lattice(ij+1.,f,s),v.x),v.y);
        f*=2.; w*=.5;} return sum/.96875; }`);
  const ribbon = T.wgslFn(`fn fireRibbon(uv:vec2f,t:f32)->vec4f {
    let x=uv.x; let y=2.*uv.y-1.; let d=x*2.6; let phase=t*3.6;
    let wide=band(vec2f(.35*(d-phase),.5+.16*y),4.,1.);
    let n=band(vec2f(.80*d-.62*phase,.2+.27*y),4.,9.); let fine=band(vec2f(1.9*d-1.1*phase,.7+.45*y),8.,21.);
    let drift=(n-.5)*.85+(fine-.5)*.35; let r=(y+drift)/(1.+1.8*(wide-.5)); let core=exp(-44.*r*r);
    let cloud=exp(-2.3*(y+drift)*(y+drift))*(.30+.9075*(n+fine)); let veil=smoothstep(.42,.79,cloud)*max(0.,1.-y*y);
    let wave=pow(.5+.5*sin((2.6*x-3.6*t)*9.),6.); let ends=smoothstep(0.,.045,x)*(1.-smoothstep(.90,1.,x));
    return vec4f((vec3f(9.,6.6,3.2)*core*(1.+wave)+vec3f(3.6,.95,.10)*veil*(.7+1.6*cloud)*2.1)*.53,veil*.72)*ends;
  }`,[bands]);
  for (const [i,mesh] of scene.children.entries()) {
    const uv = T.uv(), q = T.positionGeometry.xy;
    let eye, color;
    if (i<3) {
      const prop = T.attribute('prop','vec4'), seed = T.attribute('seed','vec2');
      const center = view(T.attribute('center','vec3'));
      const width = prop.x.max(center.z.negate().max(1e-4).mul(pxK).mul(1.25));
      const angle = seed.x.mul(6.283).add(prop.w.mul(2)), axis = T.vec2(angle.cos(),angle.sin());
      const projected = T.cameraViewMatrix.mul(T.vec4(direction,0)).xy, streak = seed.y.greaterThan(.78);
      const a = i===0 ? T.select(streak,projected.add(1e-6).normalize(),axis) : axis;
      const p = i===0 ? T.select(streak,q.mul(T.vec2(projected.length().mul(3),.62)),q) : q;
      eye = center.add(T.vec4(a.mul(p.x).add(T.vec2(a.y.negate(),a.x).mul(p.y)).mul(width),0,0));
      color = puff(uv,T.varying(prop.z),T.uint(i)).mul(T.varying(prop.y.mul(prop.x.div(width.max(1e-8)).saturate().pow(2))));
    } else if (i===3) {
      const c = mouth.add(direction.mul(reach).mul(uv.x)), axis = direction.cross(c.sub(T.cameraPosition)).normalize();
      eye = view(c.add(axis.mul(q.y).mul(T.mix(1.5,6.2,uv.x)).mul(2)));
      color = ribbon(uv,time).mul(power);
    } else {
      const end = reach.mul(time.mul(11).sin().mul(.05).add(time.mul(23).add(1).sin().mul(.03)).add(.93)).max(3);
      const width = T.mix(9.6,21.1,reach.div(33)).mul(time.mul(17).sin().mul(.1).add(.9));
      eye = view(mouth.add(direction.mul(end))).add(T.vec4(q.mul(width),0,0));
      color = tip(uv,time).mul(power);
    }
    const gap = meters.add(T.varying(eye.z));
    const visibility = soft ? gap.div([3,1.5,4.2,2,4][i]).saturate() : T.float(gap.greaterThanEqual(0));
    mesh.material.dispose();
    mesh.material = applyPremultBlending(new THREE.MeshBasicNodeMaterial({
      vertexNode:proj.mul(eye),fragmentNode:color.mul(visibility),fog:false,toneMapped:false,
      side:THREE.DoubleSide,forceSinglePass:true,depthTest:false,
    }),THREE);
    mesh.material.setupPremultipliedAlpha = (_builder,output)=>output;
  }
  const air = airLayers(THREE,scene,time,meters,ortho,size);
  let disposed = false;
  return {
    render(r,camera,frame,sub,plume) {
      if (disposed) throw new Error('Fire breath disposed');
      const state = plume ?? sampleFrame(frame,sub);
      rig.update(state); air(state.light);
      time.value = state.time; power.value = bindings.uPower.value;
      reach.value = bindings.uLength.value; pxK.value = bindings.uPxK.value;
      r.render(scene,camera);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const mesh of scene.children) { mesh.geometry.dispose(); mesh.material.dispose(); }
      scene.clear();
    },
  };
}

// Rain and valley mist share the opaque depth but retain their locked blend modes
// and positions in the transparent draw order (mist, smoke, rain, fire, embers, ribbon, tip).
function airLayers(THREE,scene,time,meters,ortho,size) {
  const T = THREE.TSL, screen = T.vec2(...size), pos = T.positionGeometry.xy;
  const view = p=>T.cameraViewMatrix.mul(T.vec4(p,1)), proj = T.cameraProjectionMatrix;
  const lamp = T.uniform(new THREE.Vector3()), intensity = T.uniform(0), tint = T.uniform(new THREE.Vector3());
  function add(name,seed,count,order,vertexNode,fragmentNode,blending) {
    const geometry = new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(1,1));
    const values = Float32Array.from({length:count*4},()=>{
      seed = (Math.imul(seed,1664525)+1013904223)>>>0;
      return seed/4294967296;
    });
    geometry.setAttribute('airSeed',new THREE.InstancedBufferAttribute(values,4));
    geometry.instanceCount = count;
    const mesh = new THREE.Mesh(geometry,new THREE.MeshBasicNodeMaterial({
      vertexNode,fragmentNode,blending,transparent:true,depthTest:false,depthWrite:false,fog:false,toneMapped:false,
    }));
    mesh.name = name; mesh.frustumCulled = false; mesh.renderOrder = order;
    scene.add(mesh);
  }
  const seed = T.attribute('airSeed','vec4');
  const p = T.vec3(seed.x.sub(time.mul(.045)).fract().mul(160).sub(80),
    seed.y.sub(time.mul(seed.w.mul(.04).add(.17))).fract().mul(137).add(3),seed.z.mul(120).sub(62));
  const a = view(p), b = view(p.add(T.vec3(.49,1.75,-.17).mul(seed.w.mul(.65).add(.65))));
  const ca = proj.mul(a), cb = proj.mul(b), delta = cb.xy.div(cb.w).sub(ca.xy.div(ca.w)).mul(screen);
  const tangent = delta.div(delta.length().max(.001)), clip = T.mix(ca,cb,pos.y.add(.5));
  const pixels = proj.element(1).y.mul(.019*size[1]).div(a.z.negate().max(1));
  const rainVertex = clip.add(T.vec4(T.vec2(tangent.y.negate(),tangent.x).mul(pos.x).mul(pixels.max(1)).mul(2).div(screen).mul(clip.w),0,0));
  const drop = T.varying(pos.add(.5)), energy = T.varying(pixels.min(1).mul(seed.w.pow(6).mul(.7).add(.15)));
  const alpha = drop.x.mul(2).sub(1).abs().oneMinus().mul(drop.y.mul(3.14159).sin()).mul(energy);
  const rainDepth = T.select(ortho,T.mix(a.z,b.z,pos.y.add(.5)).negate(),clip.w);
  add('rain',9127,16000,2,rainVertex,T.vec4(.31,.39,.60,alpha.mul(T.float(T.varying(rainDepth).lessThanEqual(meters)))),THREE.AdditiveBlending);
  const bank = T.instanceIndex.lessThan(21), site = T.instanceIndex.mod(3);
  const shoulder = T.select(site.equal(0),T.vec3(-45,90,-96),T.select(site.equal(1),T.vec3(-18,60,-54),T.vec3(10,60,-66)));
  const center = T.select(bank,shoulder.add(T.vec3(seed.x.sub(time.mul(.033)).fract().sub(.5).mul(42),
    seed.z.mul(3.8).add(time.mul(.21).add(seed.y.mul(6)).sin()),seed.y.mul(8).add(6))),
    T.vec3(seed.x.add(time.mul(.008)).fract().mul(165).sub(82.5),
      seed.z.mul(seed.z).mul(86).add(12).add(seed.x.mul(6.28).add(time.mul(.06)).sin().mul(5)),seed.y.mul(116).sub(104)));
  const offset = T.vec2(seed.y.mul(28).add(19),seed.w.mul(5.6).add(3.3)).mul(pos);
  const eye = view(center).add(T.vec4(offset,0,0)), world = T.varying(center.add(T.vec3(offset,0)));
  const q = T.varying(pos.mul(2)), jitter = T.varying(seed.w);
  const lattice = T.wgsl(`
    fn mistHash(cell:vec3f)->f32 { var p=fract(cell*.1031); p+=dot(p,p.yzx+33.33); return fract((p.x+p.y)*p.z); }
    fn mistNoise(p:vec3f)->f32 {
      let i=floor(p); var f=fract(p); f=f*f*(3.-2.*f); let h=vec2f(0.,1.);
      return mix(mix(mix(mistHash(i),mistHash(i+h.yxx),f.x),mix(mistHash(i+h.xyx),mistHash(i+h.yyx),f.x),f.y),
        mix(mix(mistHash(i+h.xxy),mistHash(i+h.yxy),f.x),mix(mistHash(i+h.xyy),mistHash(i+h.yyy),f.x),f.y),f.z); }`);
  const layers = T.wgslFn(`fn mistLayers(point:vec3f)->f32 { var p=point; var v=0.; var a=.55;
    for(var i=0;i<5;i++){v+=a*mistNoise(p); p=p.yzx*2.03+7.13; a*=.49;} return v; }`,[lattice]);
  const field = layers(T.vec3(q.mul(T.vec2(4.3,2.2)).add(T.vec2(jitter.mul(45).add(time.mul(.08)),0)),jitter.mul(11)));
  const opacity = T.varying(T.select(bank,.36,.225)).mul(q.dot(q).oneMinus().max(0).pow(2))
    .mul(T.smoothstep(.29,.82,field)).mul(T.smoothstep(0,4,meters.add(T.varying(eye.z))));
  const d = world.sub(lamp);
  const light = T.vec3(.94,.54,.32).mul(field.add(.5)).add(tint.mul(intensity).div(d.dot(d).add(25)).mul(.64));
  add('valley mist',4059,126,0,proj.mul(eye),T.vec4(light,opacity),THREE.NormalBlending);
  return state=>{ lamp.value.fromArray(state.position); tint.value.fromArray(state.color); intensity.value=state.intensity; };
}
