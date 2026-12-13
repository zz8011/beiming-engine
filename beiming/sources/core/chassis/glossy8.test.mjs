// 光泽反弹 8 次专项门禁：双平行高反射金属板夹光源能量阶梯（UI glossy=1,2,4,8 -> 内核 2,3,5,9）、
// CLI --max-bounces / --max-glossy-bounces 覆写互操作、Cycles v5.2.3 16 种子对拍、封顶 4 负对照、
// 以及 russianRouletteDepth 在 glossy=8 深弹射链下无能量截断偏差校验。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readExr } from '../../../../core/comp/exr.mjs';
import { floorGate, THRESHOLDS, welchGate } from '../../../verify/floorgate.mjs';
import { hdrFlip } from '../../../verify/hdrflip.mjs';
import { buildRenderer, findBlender, PRESETS } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXPORT_PACK_PY = path.join(HERE, '..', '..', 'blender', 'export_pack.py');
const BLENDER = findBlender();
const SKIP_BLENDER = BLENDER ? false : '未找到 Blender 5.2.3 可执行文件';
const SEEDS = Array.from({ length: THRESHOLDS.welch.seeds }, (_, k) => k);
const TIERS = [1, 2, 4, 8];
const UI_MAX_BOUNCES = 10;
const KERNEL_MAX_BOUNCES = UI_MAX_BOUNCES + 1;
const W = 128;
const H = 64;
const SPP = 64;

function runBlender(script) {
  const r = spawnSync(BLENDER, ['--background', '--factory-startup', '--python-exit-code', '1', '--python-expr', script], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (r.status !== 0) {
    throw new Error(`Blender 退出 ${r.status}:\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

function getCoreBin(t) {
  try {
    const built = buildRenderer();
    const probe = spawnSync(built.bin, ['info'], { encoding: 'utf8' });
    if (probe.status !== 0) {
      t.skip(`core-render 无法初始化 GPU：${probe.stderr.trim()}`);
      return null;
    }
    return built.bin;
  } catch (err) {
    if (err?.missing) {
      t.skip(err.message);
      return null;
    }
    throw err;
  }
}

function readF32(file) {
  const b = fs.readFileSync(file);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

function readCyclesRgb(exrFile) {
  const exr = readExr(fs.readFileSync(exrFile));
  assert.equal(exr.width, W);
  assert.equal(exr.height, H);
  const r = exr.channels.R ?? exr.channels['color.R'];
  const g = exr.channels.G ?? exr.channels['color.G'];
  const b = exr.channels.B ?? exr.channels['color.B'];
  assert.ok(r && g && b, `EXR 缺少 RGB 通道：${Object.keys(exr.channels).join(', ')}`);
  const rgb = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    rgb[3 * i] = r[i];
    rgb[3 * i + 1] = g[i];
    rgb[3 * i + 2] = b[i];
  }
  return rgb;
}

function frameOf(data) {
  return { width: W, height: H, data, channels: 3 };
}

function meanLuma(rgb) {
  let acc = 0;
  const n = rgb.length / 3;
  for (let i = 0; i < n; i++) {
    acc += 0.2126 * rgb[3 * i] + 0.7152 * rgb[3 * i + 1] + 0.0722 * rgb[3 * i + 2];
  }
  return acc / n;
}

function renderCoreSeed(bin, packDir, seed, { maxBounces, maxGlossyBounces, spp = SPP, extraNative = {} }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-glossy8-core-'));
  try {
    const hdr = path.join(tmp, 'out.raw');
    // 故意在 --override 里给不同的 maxGlossyBounces，验证显式 CLI --max-glossy-bounces 优先覆盖且保留其余字段
    const override = {
      native: {
        energyCompensation: 1,
        maxBounces: 2,
        maxDiffuseBounces: 3,
        maxGlossyBounces: 1,
        maxTransmissionBounces: 5,
        ...extraNative,
      },
    };
    const r = spawnSync(bin, [
      'render-pack', packDir, '-o', path.join(tmp, 'out.png'),
      '--hdr', hdr, '--frame', '0', '--width', String(W), '--height', String(H),
      '--spp', String(spp), '--no-denoise', '--presets', PRESETS,
      '--pixel-filter', 'box', '--filter-width', '1',
      '--clamp-direct', '0', '--clamp-indirect', '0', '--filter-glossy', '0',
      '--override', JSON.stringify(override),
      '--max-bounces', String(maxBounces),
      '--max-glossy-bounces', String(maxGlossyBounces),
    ], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      env: { ...process.env, THREERT_SEED: String(seed) },
    });
    assert.equal(r.status, 0, `render-pack 失败：${r.stderr}`);
    const rgb = readF32(hdr);
    assert.equal(rgb.length, W * H * 3);
    return rgb;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('双平行高反射金属板能量阶梯：UI glossy=1,2,4,8 严格递增且逐档过 Cycles 对拍，封顶 4 负对照必挂，RR 无截断偏差', { skip: SKIP_BLENDER, timeout: 180000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beiming-glossy8-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = getCoreBin(t);
  if (!bin) return;

  const packDir = path.join(root, 'pack_corridor');
  const py = `
import contextlib, importlib.util, math, pathlib, bpy

spec = importlib.util.spec_from_file_location('export_pack', ${JSON.stringify(EXPORT_PACK_PY)})
ep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ep)

root = pathlib.Path(${JSON.stringify(root)})
W, H, SPP = ${W}, ${H}, ${SPP}
SEEDS = ${JSON.stringify(SEEDS)}
TIERS = ${JSON.stringify(TIERS)}
UI_MAX = ${UI_MAX_BOUNCES}

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# 双平行高反射金属板：x = ±0.35 m（间距 0.70 m），y ∈ [-1.0, +4.0]，z ∈ [-2.0, +2.0]
mat = bpy.data.materials.new('metal_mirror')
mat.use_nodes = True
bsdf = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
bsdf.inputs['Base Color'].default_value = (0.9, 0.9, 0.9, 1.0)
bsdf.inputs['Metallic'].default_value = 1.0
bsdf.inputs['Roughness'].default_value = 0.02

def add_plate(name, x, normal_x):
    mesh = bpy.data.meshes.new(name)
    verts = [(x, -1.0, -2.0), (x, 4.0, -2.0), (x, 4.0, 2.0), (x, -1.0, 2.0)]
    faces = [(0, 1, 2, 3)] if normal_x > 0 else [(0, 3, 2, 1)]
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    mesh.materials.append(mat)
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    return obj

add_plate('plate_left', -0.35, +1.0)
add_plate('plate_right', +0.35, -1.0)

# 漫反射天花板与地板封闭走廊上下端，提供真实漫反射方差
mat_cap = bpy.data.materials.new('corridor_cap')
mat_cap.use_nodes = True
bsdf_cap = next(n for n in mat_cap.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
bsdf_cap.inputs['Base Color'].default_value = (0.25, 0.25, 0.25, 1.0)
bsdf_cap.inputs['Metallic'].default_value = 0.0
bsdf_cap.inputs['Roughness'].default_value = 0.85

def add_cap(name, z, normal_z):
    mesh = bpy.data.meshes.new(name)
    verts = [(-0.35, -1.0, z), (0.35, -1.0, z), (0.35, 4.0, z), (-0.35, 4.0, z)]
    faces = [(0, 1, 2, 3)] if normal_z > 0 else [(0, 3, 2, 1)]
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    mesh.materials.append(mat_cap)
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    return obj

add_cap('floor', -0.9, +1.0)
add_cap('ceil', +0.9, -1.0)

# 夹在双板远端的主面灯（朝 -Y）与顶部柔光条（朝 -Z），均对相机不可见以便主能量来自光泽弹射
ldata = bpy.data.lights.new('corridor_lamp', type='AREA')
ldata.shape = 'RECTANGLE'
ldata.size = 0.55
ldata.size_y = 1.40
ldata.energy = 160.0
ldata.color = (1.0, 0.98, 0.94)
lobj = bpy.data.objects.new('corridor_lamp', ldata)
lobj.location = (0.0, 3.6, 0.0)
lobj.rotation_euler = (-math.pi / 2.0, 0.0, 0.0)
lobj.visible_camera = False
scene.collection.objects.link(lobj)

ldata2 = bpy.data.lights.new('corridor_top', type='AREA')
ldata2.shape = 'RECTANGLE'
ldata2.size = 0.55
ldata2.size_y = 3.60
ldata2.energy = 40.0
ldata2.color = (0.85, 0.90, 1.0)
lobj2 = bpy.data.objects.new('corridor_top', ldata2)
lobj2.location = (0.0, 1.5, 0.88)
lobj2.rotation_euler = (0.0, 0.0, 0.0)
lobj2.visible_camera = False
scene.collection.objects.link(lobj2)

# 黑世界，零杂散环境光
world = bpy.data.worlds.new('black_world')
world.use_nodes = True
bg = next(n for n in world.node_tree.nodes if n.type == 'BACKGROUND')
bg.inputs['Color'].default_value = (0.0, 0.0, 0.0, 1.0)
bg.inputs['Strength'].default_value = 0.0
world.cycles_visibility.camera = False
scene.world = world

# 相机位于 (0, -0.7, 0) 看向 +Y，水平半视场 52° 完整覆盖 1..9 次镜面虚像且保持中等入射角
cam_data = bpy.data.cameras.new('cam')
cam_data.lens = 14.0
cam_data.sensor_width = 36.0
cam = bpy.data.objects.new('cam', cam_data)
cam.location = (0.0, -0.7, 0.0)
cam.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
scene.collection.objects.link(cam)
scene.camera = cam

entities = [
    {'name': 'plate_left', 'class': 'part', 'id': 1, '_roots': ['plate_left']},
    {'name': 'plate_right', 'class': 'part', 'id': 2, '_roots': ['plate_right']},
    {'name': 'floor', 'class': 'part', 'id': 3, '_roots': ['floor']},
    {'name': 'ceil', 'class': 'part', 'id': 4, '_roots': ['ceil']},
]

@contextlib.contextmanager
def noop_pose(_frame):
    yield

scene.render.resolution_x = W
scene.render.resolution_y = H
scene.render.resolution_percentage = 100
ep.export_scene_pack(scene, entities, {
    'outDir': ${JSON.stringify(packDir)}, 'frames': [1], 'packId': 'pack:glossy8-corridor@1',
    'sourceSha256': 'b' * 64, 'label': 'glossy8',
}, noop_pose)

scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = SPP
scene.cycles.use_adaptive_sampling = False
scene.cycles.use_denoising = False
scene.cycles.max_bounces = UI_MAX
scene.cycles.diffuse_bounces = 2
scene.cycles.transmission_bounces = 4
scene.cycles.sample_clamp_direct = 0.0
scene.cycles.sample_clamp_indirect = 0.0
scene.cycles.blur_glossy = 0.0
scene.cycles.pixel_filter_type = 'BOX'
scene.cycles.filter_width = 1.0
scene.render.film_transparent = False
scene.render.image_settings.file_format = 'OPEN_EXR'
scene.render.image_settings.color_mode = 'RGB'
scene.render.image_settings.color_depth = '32'
scene.render.image_settings.exr_codec = 'NONE'

for g in TIERS:
    scene.cycles.glossy_bounces = g
    ref_dir = root / f'ref_g{g}'
    ref_dir.mkdir(parents=True, exist_ok=True)
    for seed in SEEDS:
        scene.cycles.seed = seed
        scene.render.filepath = str(ref_dir / f'seed{seed:02d}.exr')
        bpy.ops.render.render(write_still=True)

print('BLENDER_GLOSSY8_DONE')
`;

  const stdout = runBlender(py);
  assert.ok(stdout.includes('BLENDER_GLOSSY8_DONE'), stdout);

  // CLI 非法弹射参数拒绝检查（退出码 2）
  const badArg = spawnSync(bin, ['pack-info', packDir, '--max-glossy-bounces', '-1', '--presets', PRESETS], { encoding: 'utf8' });
  assert.equal(badArg.status, 2, `非法 --max-glossy-bounces 应返回退出码 2，收到 ${badArg.status}`);
  const missingVal = spawnSync(bin, ['pack-info', packDir, '--max-bounces'], { encoding: 'utf8' });
  assert.equal(missingVal.status, 2, `缺失 --max-bounces 参数值应返回退出码 2，收到 ${missingVal.status}`);

  // 内核语义校验：maxGlossyBounces=0 与 1 均在首次光泽反射后触顶（glossy_bounce >= max_glossy_bounce），同种子逐像素全同
  const g0Img = renderCoreSeed(bin, packDir, 0, { maxBounces: KERNEL_MAX_BOUNCES, maxGlossyBounces: 0 });
  const g1Img = renderCoreSeed(bin, packDir, 0, { maxBounces: KERNEL_MAX_BOUNCES, maxGlossyBounces: 1 });
  assert.deepEqual([...g0Img], [...g1Img], '内核口径下 maxGlossyBounces=0 与 1 均在首次光泽反射后触顶，应逐像素一致');

  const tierMeans = {};
  let cyclesG8 = null;
  let refManifestG8 = null;

  for (const g of TIERS) {
    const refDir = path.join(root, `ref_g${g}`);
    const cyclesSeeds = SEEDS.map((s) => readCyclesRgb(path.join(refDir, `seed${String(s).padStart(2, '0')}.exr`)));
    const floorVal = hdrFlip(frameOf(cyclesSeeds[0]), frameOf(cyclesSeeds[1])).value;
    assert.ok(floorVal > 0, `glossy=${g}: Cycles 换种子地板应大于 0`);
    const refManifest = { floor: { rerunBitExact: true, seedVsSeedPsnr: 40, seedVsSeedFlipMean: floorVal } };

    const coreSeeds = SEEDS.map((s) => renderCoreSeed(bin, packDir, s, {
      maxBounces: KERNEL_MAX_BOUNCES,
      maxGlossyBounces: g + 1,
    }));

    const flipVal = hdrFlip(frameOf(cyclesSeeds[0]), frameOf(coreSeeds[0])).value;
    const fg = floorGate({ pack: refManifest, value: flipVal });
    const wg = welchGate(coreSeeds.map(frameOf), cyclesSeeds.map(frameOf));
    const coreMean = coreSeeds.reduce((acc, img) => acc + meanLuma(img), 0) / coreSeeds.length;
    const cyclesMean = cyclesSeeds.reduce((acc, img) => acc + meanLuma(img), 0) / cyclesSeeds.length;
    tierMeans[g] = coreMean;

    t.diagnostic(`glossy=${g} (kernel ${g + 1}): coreMean=${coreMean.toFixed(4)} cyclesMean=${cyclesMean.toFixed(4)} flip=${flipVal.toFixed(5)} floor=${floorVal.toFixed(5)} ratio=${(flipVal / floorVal).toFixed(3)}x welch.pass=${wg.pass}`);
    assert.equal(fg.status, 'pass', `glossy=${g} HDR-FLIP 超门：${flipVal} > ${fg.threshold} (floor=${floorVal})`);
    assert.equal(wg.pass, true, `glossy=${g} Welch 检验未过：${JSON.stringify({ significantRatio: wg.significantRatio, alpha: wg.alpha, testedUnits: wg.testedUnits })}`);

    if (g === 8) {
      cyclesG8 = cyclesSeeds;
      refManifestG8 = refManifest;
    }
  }

  // 能量阶梯严格递增（1 < 2 < 4 < 8），且每一档增量清晰显著
  assert.ok(tierMeans[1] > 0, 'glossy=1 亮度应大于 0');
  assert.ok(tierMeans[2] > tierMeans[1] * 1.05, `glossy=2 (${tierMeans[2]}) 应显著亮于 glossy=1 (${tierMeans[1]})`);
  assert.ok(tierMeans[4] > tierMeans[2] * 1.10, `glossy=4 (${tierMeans[4]}) 应显著亮于 glossy=2 (${tierMeans[2]})`);
  assert.ok(tierMeans[8] > tierMeans[4] * 1.10, `glossy=8 (${tierMeans[8]}) 应显著亮于 glossy=4 (${tierMeans[4]})`);

  // 负对照：maxGlossyBounces 错封顶在 UI 4（内核 5）时，对拍 Cycles glossy=8 必挂
  const cappedSeeds = SEEDS.map((s) => renderCoreSeed(bin, packDir, s, {
    maxBounces: KERNEL_MAX_BOUNCES,
    maxGlossyBounces: 5,
  }));
  const capFlip = hdrFlip(frameOf(cyclesG8[0]), frameOf(cappedSeeds[0])).value;
  const capFg = floorGate({ pack: refManifestG8, value: capFlip });
  const capWg = welchGate(cappedSeeds.map(frameOf), cyclesG8.map(frameOf));
  t.diagnostic(`neg-cap4-vs-g8: flip=${capFlip.toFixed(5)} ratio=${(capFlip / refManifestG8.floor.seedVsSeedFlipMean).toFixed(2)}x floor=${capFg.status} welch=${capWg.pass}`);
  assert.equal(capFg.status, 'fail', `负对照（封顶 glossy=4 对拍 glossy=8）HDR-FLIP 竟未失败：${capFlip} <= ${capFg.threshold}`);
  assert.equal(capWg.pass, false, '负对照（封顶 glossy=4 对拍 glossy=8）Welch 竟未失败');

  // russianRouletteDepth 无偏校验：glossy=8 深弹射链下 RR depth=3 与关闭 RR（depth=16）均值无统计截断偏差
  const rrOn = SEEDS.map((s) => meanLuma(renderCoreSeed(bin, packDir, s, {
    maxBounces: KERNEL_MAX_BOUNCES,
    maxGlossyBounces: 9,
    spp: 256,
    extraNative: { russianRouletteDepth: 3 },
  })));
  const rrOff = SEEDS.map((s) => meanLuma(renderCoreSeed(bin, packDir, s, {
    maxBounces: KERNEL_MAX_BOUNCES,
    maxGlossyBounces: 9,
    spp: 256,
    extraNative: { russianRouletteDepth: 16 },
  })));
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const varSample = (a, m) => a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1);
  const mOn = avg(rrOn);
  const mOff = avg(rrOff);
  const seDiff = Math.sqrt(varSample(rrOn, mOn) / rrOn.length + varSample(rrOff, mOff) / rrOff.length);
  const absDiff = Math.abs(mOn - mOff);
  const relDiff = absDiff / Math.max(mOff, 1e-6);
  t.diagnostic(`RR unbiasedness (glossy=8, 256spp×16): rr3=${mOn.toFixed(5)} rr16=${mOff.toFixed(5)} absDiff=${absDiff.toFixed(5)} seDiff=${seDiff.toFixed(5)} rel=${(relDiff * 100).toFixed(3)}%`);
  assert.ok(absDiff <= Math.max(3.5 * seDiff, 1e-3) && relDiff < 0.015,
    `glossy=8 深弹射链下 russianRouletteDepth=3 出现截断偏差：rr3=${mOn}, rr16=${mOff}, seDiff=${seDiff}, rel=${relDiff}`);
});
