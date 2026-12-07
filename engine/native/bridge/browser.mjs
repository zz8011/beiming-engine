// 北冥引擎 · 原生层 · 资产桥（浏览器端主程序）：在无头 Chromium 里把 three.js 对象导出成 GLB，并回读核对。
// 由 export.mjs 起本地服务后加载；不要直接在影片页面里用。
//
//   run({ assets, preview }) → { [文件名]: 报告 }
//   asset 两种写法（字段见 export.mjs 头注释）：
//     通用：{ to, module, export, args, length|scale, prefix, names, meta, clip, preservePbrMaps, ktx2 }
//           import(module)[export](args) → Object3D（或 { group | scene | root | object, length?, … }）
//           → 可选：按 clip.pose 逐帧采样所有子节点的位置 / 旋转 / 缩放与 morph 权重，生成一段关键帧动画
//           → 材质换成普通 PBR（MeshBasicMaterial 视为自发光；保留贴图、顶点色、双面、透明）→ 统一缩放 → GLB
//           preservePbrMaps: true 时再透传法线、遮蔽、粗糙度、金属度贴图，带粗糙度/金属度贴图时对应系数置 1；
//           这四张里有压缩贴图（CompressedTexture）会报错，要先转成普通贴图。
//     配方：{ to, recipe, … }  配方模块自己 build(ctx, asset) → { scene, clips, report }，可选 verify(ctx, bytes, 全部字节)
//   ktx2: true 的条目：服务端在落盘前把不透明 PNG 贴图换成 KTX2 并把落盘的字节回给这里，通用回读挂上 KTX2 加载器读它；
//   配方的 verify 拿到的仍是转换前的字节，另做一次通用回读记入报告的 ktx2.roundTrip。加载器只在用到时才引入。
import * as T from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { track } from './geometry.mjs';

const renderer = new T.WebGLRenderer({antialias:true, preserveDrawingBuffer:true});
renderer.outputColorSpace = T.SRGBColorSpace;
renderer.toneMapping = T.NoToneMapping;
const assert = (ok, message) => { if(!ok) throw new Error(message); };

async function upload(name, scene, clips=[], maxBytes=20_000_000, ktx2=false) {
  const bytes=await new GLTFExporter().parseAsync(scene,{binary:true,animations:clips,onlyVisible:true,trs:true});
  const j=JSON.parse(new TextDecoder().decode(new Uint8Array(bytes,20,new DataView(bytes).getUint32(12,true))));
  console.log(JSON.stringify({asset:name,bytes:bytes.byteLength,embeddedImageBytes:j.images?.reduce((sum,i)=>sum+j.bufferViews[i.bufferView].byteLength,0)||0,meshes:j.meshes.length}));
  assert(bytes.byteLength<maxBytes,`${name} exceeds ${maxBytes} bytes: ${bytes.byteLength}`);
  const r=await fetch('/output/'+encodeURIComponent(name),{method:'POST',headers:{'Content-Type':'model/gltf-binary'},body:bytes});
  if(!r.ok) throw new Error(await r.text());
  // 开了 ktx2 时服务端回的是换过贴图、实际落盘的字节
  const stored=ktx2?await r.arrayBuffer():bytes;
  console.log(`Saved ${name}: ${(stored.byteLength/1e6).toFixed(2)} MB`);
  return {bytes,stored};
}

// 任意材质 → 普通 PBR。只在与默认值不同时才设置额外字段，所以朴素输入的导出结果保持稳定。
// 材质名：源材质的 name 非空时为 <前缀>-<name>，否则 <前缀>-PBR-<序号> / <前缀>-emissive-<序号>。
function standardOf(old, n, prefix, pbrMaps = false) {
  const emissive=old.isMeshBasicMaterial;
  const intensity=emissive?Math.max(old.color.r,old.color.g,old.color.b,1):0;
  const color=emissive?old.color.clone().multiplyScalar(1/intensity):old.color;
  const m=new T.MeshStandardMaterial({color:emissive?0x111111:color,roughness:.8,metalness:0,emissive:emissive?color:0x000000,emissiveIntensity:intensity});
  // 源材质有名字就沿用（film.tsx 能按名字给某个部件单独的卡通 / 自发光覆盖）；没名字按序号
  m.name=old.name?`${prefix}-${old.name}`:emissive?`${prefix}-emissive-${n}`:`${prefix}-PBR-${n}`;
  if(old.map) m.map=old.map;
  if(old.vertexColors) m.vertexColors=true;
  if(old.side!==undefined&&old.side!==T.FrontSide) m.side=old.side;
  if(old.transparent){m.transparent=true;m.opacity=old.opacity;}
  if(pbrMaps){
    for(const key of ['normalMap','aoMap','roughnessMap','metalnessMap'])
      assert(!old[key]?.isCompressedTexture,`材质 ${m.name} 的 ${key} 是压缩贴图，preservePbrMaps 导不出；先转成普通贴图再导出`);
    if(old.normalMap){
      m.normalMap=old.normalMap;
      if(old.normalScale) m.normalScale.copy(old.normalScale);
    }
    if(old.aoMap){
      m.aoMap=old.aoMap;
      if(old.aoMapIntensity!==undefined) m.aoMapIntensity=old.aoMapIntensity;
    }
    if(old.roughnessMap){m.roughnessMap=old.roughnessMap;m.roughness=1;}
    if(old.metalnessMap){m.metalnessMap=old.metalnessMap;m.metalness=1;}
  }
  return m;
}

function portable(g, scale, prefix, pbrMaps) {
  let id=0;const cache=new Map(), lights=[];
  g.traverse(obj=>{
    if(obj===g)return;
    obj.position.multiplyScalar(scale);
    if(!obj.isMesh)return;
    obj.name ||= `${prefix}-part-`+String(id++).padStart(2,'0');
    obj.geometry=obj.geometry.clone().scale(scale,scale,scale);obj.userData={};delete obj.customDepthMaterial;
    const convert=old=>{if(!cache.has(old))cache.set(old,standardOf(old,cache.size,prefix,pbrMaps));return cache.get(old);};
    obj.material=Array.isArray(obj.material)?obj.material.map(convert):convert(obj.material);
    const first=Array.isArray(obj.material)?obj.material[0]:obj.material;
    if(first.emissiveIntensity>0)lights.push({name:obj.name,emissiveIntensity:first.emissiveIntensity});
  });
  return lights;
}

// 逐帧调用 pose(t)，记录每个子节点的 TRS 与 morph 权重；没有变化的通道不写
function capture(g, pose, { name='Idle', duration, fps=30, loop=true }, scale) {
  const n=Math.round(duration*fps), times=Array.from({length:n+1},(_,i)=>i/fps);
  const nodes=[];g.traverse(o=>{if(o!==g)nodes.push(o);});
  const rec=nodes.map(()=>({p:[],q:[],s:[],w:[]}));
  for(const t of times){
    pose(loop&&t===times[n]?0:t);
    nodes.forEach((o,i)=>{const r=rec[i];r.p.push(o.position.x*scale,o.position.y*scale,o.position.z*scale);r.q.push(...o.quaternion);r.s.push(...o.scale);if(o.morphTargetInfluences?.length)r.w.push(...o.morphTargetInfluences);});
  }
  pose(0);
  const moving=(a,k)=>a.some((v,i)=>Math.abs(v-a[i%k])>1e-9), tracks=[];
  nodes.forEach((o,i)=>{const r=rec[i];
    if(moving(r.p,3))tracks.push(track(o.name,'position',times,r.p));
    if(moving(r.q,4))tracks.push(track(o.name,'quaternion',times,r.q));
    if(moving(r.s,3))tracks.push(track(o.name,'scale',times,r.s));
    if(r.w.length&&moving(r.w,o.morphTargetInfluences.length))tracks.push(track(o.name,'morphTargetInfluences',times,r.w));
  });
  assert(tracks.length,`clip ${name}: pose(t) 没有让任何节点动起来`);
  return new T.AnimationClip(name,times[n],tracks);
}

async function fromModule(a) {
  const mod=await import(a.module);
  const fn=mod[a.export];
  assert(typeof fn==='function',`${a.module} 没有导出函数 ${a.export}`);
  const made=await fn(a.args);
  const g=made?.isObject3D?made:(made?.group||made?.scene||made?.root||made?.object);
  assert(g?.isObject3D,`${a.export}() 要返回 Object3D 或 { group | scene | root | object }`);
  const prefix=a.prefix||g.name||a.to.replace(/\.(glb|gltf)$/,'');
  for(const [field,pre] of Object.entries(a.names||{})) for(const [key,obj] of Object.entries(made[field]||{})) obj.name=pre+key;
  let scale=a.scale??1;
  if(a.length){const L=made.length??Math.max(...new T.Box3().setFromObject(g).getSize(new T.Vector3()).toArray());scale=a.length/L;}
  const clips=[];
  if(a.clip){
    const key=a.clip.pose||'pose';
    const pose=typeof made[key]==='function'?t=>made[key](t):typeof mod[key]==='function'?t=>mod[key](made,t):null;
    assert(pose,`clip 需要 pose(t)：${a.export}() 的返回值或模块本身要有函数 ${key}`);
    let k=0;const seen=new Set();
    g.traverse(o=>{if(o===g)return;if(!o.name||seen.has(o.name))o.name=`${prefix}-node-`+String(k++).padStart(2,'0');seen.add(o.name);});
    clips.push(capture(g,pose,a.clip,scale));
  }
  const lights=portable(g,scale,prefix,a.preservePbrMaps === true);
  g.userData={source:`beiming-engine/${a.moduleRel||a.module} ${a.export}`,sourceScale:scale,...(a.length?{nominalLength:a.length}:{}),...(a.meta||{})};
  g.updateMatrixWorld(true);
  const size=new T.Box3().setFromObject(g).getSize(new T.Vector3());
  const scene=new T.Scene();if(a.sceneName)scene.name=a.sceneName;scene.add(g);
  return {scene,clips,report:{scale,boundsXYZ:size.toArray(),...(a.length?{nominalLength:a.length}:{}),emissiveMeshes:lights.length,emissive:lights,clips:clips.map(c=>({name:c.name,duration:c.duration,tracks:c.tracks.length}))}};
}

// 通用回读：GLTFLoader 解析导出字节，核对材质、尺寸，并用 AnimationMixer 采样每个动画节点的世界位置
const SLOTS=['map','emissiveMap','normalMap','aoMap','roughnessMap','metalnessMap'];
// 把一张贴图原样画到同尺寸的离屏目标上读回像素：压缩贴图由显卡解码，转换前后的两张图走同一条路，朝向和色彩处理都对得上
function pixelsOf(texture,w,h){
  const target=new T.WebGLRenderTarget(w,h,{depthBuffer:false});
  target.texture.colorSpace=T.SRGBColorSpace;
  const scene=new T.Scene(), quad=new T.Mesh(new T.PlaneGeometry(2,2),new T.MeshBasicMaterial({map:texture}));
  scene.add(quad);
  renderer.setRenderTarget(target);renderer.render(scene,new T.OrthographicCamera(-1,1,1,-1,0,1));
  const out=new Uint8Array(4*w*h);renderer.readRenderTargetPixels(target,0,0,w,h,out);
  renderer.setRenderTarget(null);target.dispose();quad.geometry.dispose();quad.material.dispose();
  return out;
}
// 峰值信噪比（分贝，只比 RGB）；完全相同记 99
function psnr(a,b){
  let sum=0,n=0;
  for(let i=0;i<a.length;i+=4)for(let k=0;k<3;k++){const d=a[i+k]-b[i+k];sum+=d*d;n++;}
  return sum?Math.round(100*10*Math.log10(255*255*n/sum))/100:99;
}
let ktx2Loader=null;
// original：转换前的字节。给了就把读回的每张压缩贴图和转换前的同一张图比画质（psnr，分贝），只记录、不设门槛（噪点图本来就压不好）。
async function readback(bytes, ktx2=false, original=null) {
  const loader=new GLTFLoader();
  if(ktx2){
    if(!ktx2Loader){
      const {KTX2Loader}=await import('three/addons/loaders/KTX2Loader.js');
      ktx2Loader=new KTX2Loader().setTranscoderPath('/repo/node_modules/three/examples/jsm/libs/basis/').detectSupport(renderer);
    }
    loader.setKTX2Loader(ktx2Loader);
  }
  const parsed=await loader.parseAsync(bytes,''), scene=parsed.scene;
  let meshes=0;scene.traverse(o=>{if(o.isMesh){meshes++;for(const m of [].concat(o.material))assert(m.isMeshStandardMaterial,'Nonstandard material after reload');}});
  scene.updateMatrixWorld(true);
  // 开了 ktx2：列出材质标准槽位上读回来的每一张贴图（同一张只记一次），压缩贴图记级数
  const textures=[];
  if(ktx2){
    const seen=new Set();
    scene.traverse(o=>{if(o.isMesh)for(const m of [].concat(o.material))for(const slot of SLOTS){
      const t=m[slot];if(!t||seen.has(t))continue;seen.add(t);
      textures.push({material:m.name,slot,width:t.image?.width??null,height:t.image?.height??null,compressed:t.isCompressedTexture===true,levels:t.isCompressedTexture?t.mipmaps.length:null,psnr:null,texture:t});
    }});
    if(original){
      const before=new Map();
      (await new GLTFLoader().parseAsync(original,'')).scene.traverse(o=>{if(o.isMesh)for(const m of [].concat(o.material))for(const slot of SLOTS)if(m[slot])before.set(m.name+'\n'+slot,m[slot]);});
      for(const e of textures){
        const src=before.get(e.material+'\n'+e.slot);
        if(e.compressed&&src?.image?.width===e.width&&src.image.height===e.height) e.psnr=psnr(pixelsOf(src,e.width,e.height),pixelsOf(e.texture,e.width,e.height));
      }
    }
    for(const e of textures) delete e.texture;
  }
  const out={loadedWith:`three GLTFLoader r${T.REVISION} (${ktx2?'stored bytes, KTX2Loader':'exported bytes'})`,meshes,boundsXYZ:new T.Box3().setFromObject(scene,true).getSize(new T.Vector3()).toArray(),clips:[]};
  for(const clip of parsed.animations){
    const mixer=new T.AnimationMixer(scene),action=mixer.clipAction(clip);action.setLoop(T.LoopOnce,1);action.clampWhenFinished=true;action.play();
    const at=t=>{action.reset().play();mixer.setTime(t);scene.updateMatrixWorld(true);};
    const names=[...new Set(clip.tracks.map(t=>t.name.slice(0,t.name.lastIndexOf('.'))))];
    const nodes=names.map(n=>scene.getObjectByName(n)).filter(Boolean);
    const paths=nodes.map(()=>[]), steps=40;
    for(let i=0;i<=steps;i++){at(clip.duration*i/steps);nodes.forEach((o,k)=>paths[k].push(o.getWorldPosition(new T.Vector3())));}
    const motion=nodes.map((o,k)=>({node:o.name,rangeXYZ:new T.Box3().setFromPoints(paths[k]).getSize(new T.Vector3()).toArray(),loopEndpointDistance:paths[k][0].distanceTo(paths[k][steps])}));
    out.clips.push({name:clip.name,duration:clip.duration,tracks:clip.tracks.length,animatedNodes:nodes.length,maxRange:Math.max(0,...motion.map(m=>Math.max(...m.rangeXYZ))),maxLoopEndpointDistance:Math.max(0,...motion.map(m=>m.loopEndpointDistance)),motion:motion.slice(0,24)});
  }
  if(ktx2) out.textures=textures;
  return out;
}

export async function run({ assets, preview = false }) {
  const ctx={renderer,preview}, built=[], bytesByName={}, reports={};
  for(const a of assets){
    const recipe=a.recipe?await import(a.recipe):null;
    const r=recipe?await recipe.build(ctx,a):await fromModule(a);
    const {bytes,stored}=await upload(a.to,r.scene,r.clips||[],a.maxBytes,a.ktx2===true);
    bytesByName[a.to]=bytes;built.push({a,recipe,bytes,stored,report:r.report});
  }
  for(const {a,recipe,bytes,stored,report} of built){
    const ktx2=a.ktx2===true;
    reports[a.to]={...report,bytes:stored.byteLength,roundTrip:recipe?.verify?await recipe.verify(ctx,bytes,bytesByName):await readback(stored,ktx2,ktx2?bytes:null)};
    if(ktx2&&recipe?.verify) reports[a.to].ktx2={roundTrip:await readback(stored,true,bytes)};
  }
  ktx2Loader?.dispose();
  return reports;
}
