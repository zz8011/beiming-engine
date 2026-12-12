// Blender 外部贴图解码前纯 Python 容器预检与安全材质回填测试（零 bpy 进程内依赖，覆盖 #385 P1）。
// 实现在 core/backends/blender/（preflight_image.py、backfill.py、material_backfill_checks.py），beiming/sources/blender/ 只留薄转发：
// 旧路径与 core 路径两种用法在这里都有覆盖。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PYTHON = process.env.BEIMING_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const REPO_ROOT = path.resolve(HERE, '../../..');
const CORE_DIR = path.join(REPO_ROOT, 'core/backends/blender');
// 实现与薄转发层的仓库相对路径（同时作为静态依赖图的读取边）
const IMPL_PREFLIGHT = 'core/backends/blender/preflight_image.py';
const IMPL_BACKFILL = 'core/backends/blender/backfill.py';
const IMPL_CHECKS = 'core/backends/blender/material_backfill_checks.py';
const SHIM_PREFLIGHT = 'beiming/sources/blender/preflight_image.py';
const SHIM_BACKFILL = 'beiming/sources/blender/backfill.py';

function runPy(code, args = [], cwd = HERE) {
  const res = spawnSync(PYTHON, ['-c', code, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, `Python 失败:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test('纯 Python 导入 preflight_image 与 backfill 零 bpy 依赖', () => {
  const out = runPy(`
import json, sys
sys.modules['bpy'] = None
import preflight_image, backfill
print(json.dumps({
    'has_preflight': callable(preflight_image.preflight_image_bytes),
    'has_backfill': callable(backfill.validate_texture_maps),
    'max_bytes': preflight_image.MAX_BYTES,
    'max_pixels': preflight_image.MAX_PIXELS,
    'max_map_bytes': backfill.MAX_MAP_BYTES,
}))
`);
  assert.equal(out.has_preflight, true);
  assert.equal(out.has_backfill, true);
  assert.equal(out.max_bytes, 128 * 1024 * 1024);
  assert.equal(out.max_pixels, 32_000_000);
  assert.equal(out.max_map_bytes, 256 * 1024 * 1024);
});

test('preflight_image：PNG 合法通过、坏 CRC 拒收、禁用块 acTL/cICP/mDCV/cLLI 拒收、超 32M 像素拒收', () => {
  const out = runPy(`
import json, struct, zlib
import preflight_image as pf

def make_chunk(ctype, data):
    crc = zlib.crc32(ctype + data) & 0xffffffff
    return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', crc)

def make_png(w, h, extra_chunks=()):
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    idat = zlib.compress(b'\\x00' + b'\\x00\\x00\\x00' * w)
    out = b'\\x89PNG\\r\\n\\x1a\\n' + make_chunk(b'IHDR', ihdr)
    for ctype, data in extra_chunks:
        out += make_chunk(ctype, data)
    out += make_chunk(b'IDAT', idat) + make_chunk(b'IEND', b'')
    return out

valid = pf.preflight_image_bytes(make_png(4, 2))

bad_crc_bytes = bytearray(make_png(2, 2))
bad_crc_bytes[20] ^= 0xff
bad_crc_err = None
try:
    pf.preflight_image_bytes(bytes(bad_crc_bytes))
except pf.ImagePreflightError as e:
    bad_crc_err = str(e)

forbidden_errs = {}
for tag in (b'acTL', b'cICP', b'mDCV', b'cLLI'):
    try:
        pf.preflight_image_bytes(make_png(2, 2, extra_chunks=[(tag, b'\\x00\\x00\\x00\\x00')]))
    except pf.ImagePreflightError as e:
        forbidden_errs[tag.decode('ascii')] = str(e)

bomb_err = None
try:
    pf.preflight_image_bytes(make_png(10000, 10000))
except pf.ImagePreflightError as e:
    bomb_err = str(e)

print(json.dumps({'valid': valid, 'bad_crc_err': bad_crc_err, 'forbidden_errs': forbidden_errs, 'bomb_err': bomb_err}))
`);
  assert.equal(out.valid.format, 'png');
  assert.equal(out.valid.width, 4);
  assert.equal(out.valid.height, 2);
  assert.match(out.bad_crc_err, /CRC/i);
  for (const tag of ['acTL', 'cICP', 'mDCV', 'cLLI']) {
    assert.ok(out.forbidden_errs[tag], `应拒绝 PNG 块 ${tag}`);
  }
  assert.match(out.bomb_err, /像素|pixel/i);
});

test('preflight_image：JPEG 合法通过并读 EXIF 方向，截断缺 EOI 拒收', () => {
  const out = runPy(`
import json, struct
import preflight_image as pf

# 构造最小合法 JPEG（SOI + APP1 EXIF Orientation=6 + SOF0 16x8 + SOS + EOI）
tiff = (
    b'II' + struct.pack('<HI', 42, 8)
    + struct.pack('<H', 1)
    + struct.pack('<HHII', 0x0112, 3, 1, 6)
    + struct.pack('<I', 0)
)
exif_payload = b'Exif\\x00\\x00' + tiff
app1 = b'\\xff\\xe1' + struct.pack('>H', len(exif_payload) + 2) + exif_payload
sof0_body = struct.pack('>BHHB', 8, 8, 16, 3) + b'\\x01\\x11\\x00\\x02\\x11\\x00\\x03\\x11\\x00'
sof0 = b'\\xff\\xc0' + struct.pack('>H', len(sof0_body) + 2) + sof0_body
sos_body = b'\\x01\\x01\\x00\\x00\\x3f\\x00'
sos = b'\\xff\\xda' + struct.pack('>H', len(sos_body) + 2) + sos_body + b'\\x00\\x01'
good_jpg = b'\\xff\\xd8' + app1 + sof0 + sos + b'\\xff\\xd9'
truncated_jpg = b'\\xff\\xd8' + sof0 + sos

valid = pf.preflight_image_bytes(good_jpg)
trunc_err = None
try:
    pf.preflight_image_bytes(truncated_jpg)
except pf.ImagePreflightError as e:
    trunc_err = str(e)

try:
    pf.preflight_image_bytes(good_jpg.replace(sos, b''))
except pf.ImagePreflightError as e:
    assert 'SOS' in str(e)
else:
    raise AssertionError('JPEG 必须包含扫描段')

print(json.dumps({'valid': valid, 'trunc_err': trunc_err}))
`);
  assert.equal(out.valid.format, 'jpeg');
  assert.equal(out.valid.width, 16);
  assert.equal(out.valid.height, 8);
  assert.equal(out.valid.orientation, 6);
  assert.match(out.trunc_err, /EOI|截断/i);
});

test('preflight_image：OpenEXR 单部件扫描线通过，deep/tiled/multipart 及乱序偏移表拒收', () => {
  const out = runPy(`
import json, struct
import preflight_image as pf

def attr(name, typ, value):
    return name.encode('ascii') + b'\\x00' + typ.encode('ascii') + b'\\x00' + struct.pack('<I', len(value)) + value

def make_exr(w=4, h=2, flags=2, bad_offsets=False, compression=0):
    # OpenEXR magic + version(2) + flags
    hdr = b'\\x76\\x2f\\x31\\x01' + struct.pack('<I', flags)
    ch = b'R\\x00' + struct.pack('<iB3xii', 1, 0, 1, 1) + b'\\x00'
    hdr += attr('channels', 'chlist', ch)
    hdr += attr('compression', 'compression', bytes([compression]))
    hdr += attr('dataWindow', 'box2i', struct.pack('<iiii', 0, 0, w - 1, h - 1))
    hdr += attr('displayWindow', 'box2i', struct.pack('<iiii', 0, 0, w - 1, h - 1))
    hdr += attr('lineOrder', 'lineOrder', b'\\x00')
    hdr += b'\\x00'
    table_off = len(hdr)
    block_height = 32 if compression in (6, 7) else 1
    blocks = (h + block_height - 1) // block_height
    data_start = table_off + blocks * 8
    row_bytes = 8 + block_height * w * 2  # y(4) + size(4) + half pixels
    offsets = [data_start + i * row_bytes for i in range(blocks)]
    if bad_offsets:
        offsets = list(reversed(offsets))
    table = b''.join(struct.pack('<Q', o) for o in offsets)
    body = b''.join(struct.pack('<ii', i * block_height, row_bytes - 8) + bytes(row_bytes - 8) for i in range(blocks))
    return hdr + table + body

valid = pf.preflight_image_bytes(make_exr(4, 2, flags=2))
errs = {}
for name, fl in (('tiled', 2 | 0x200), ('deep', 2 | 0x800), ('multipart', 2 | 0x1000)):
    try:
        pf.preflight_image_bytes(make_exr(4, 2, flags=fl))
    except pf.ImagePreflightError as e:
        errs[name] = str(e)
order_err = None
try:
    pf.preflight_image_bytes(make_exr(4, 2, flags=2, bad_offsets=True))
except pf.ImagePreflightError as e:
    order_err = str(e)

for compression in (6, 7):
    assert pf.preflight_image_bytes(make_exr(h=32, compression=compression))['scanline_blocks'] == 1

sample = make_exr()
for invalid in (sample[:-1], sample[:-28] + struct.pack('<i', 9) + sample[-24:],
                sample[:-12] + struct.pack('<i', -1) + sample[-8:]):
    try:
        pf.preflight_image_bytes(invalid)
    except pf.ImagePreflightError:
        continue
    raise AssertionError('必须核验每个扫描线块的像素载荷边界')
print(json.dumps({'valid': valid, 'errs': errs, 'order_err': order_err}))
`);
  assert.equal(out.valid.format, 'exr');
  assert.equal(out.valid.width, 4);
  assert.equal(out.valid.height, 2);
  assert.ok(out.errs.tiled);
  assert.ok(out.errs.deep);
  assert.ok(out.errs.multipart);
  assert.match(out.order_err, /偏移|offset|有序/i);
});

test('backfill：显式角色映射（禁靠文件名猜）、256 MiB 预算与 metres_per_uv / 无 UV Box 退化', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-backfill-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const out = runPy(`
import json, os, struct, sys, zlib
import backfill

tmp = sys.argv[1]
def make_chunk(ctype, data):
    return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', zlib.crc32(ctype + data) & 0xffffffff)
ihdr = struct.pack('>IIBBBBB', 4, 4, 8, 2, 0, 0, 0)
idat = zlib.compress(b''.join(b'\\x00' + b'\\x80\\x80\\x80' * 4 for _ in range(4)))
png = b'\\x89PNG\\r\\n\\x1a\\n' + make_chunk(b'IHDR', ihdr) + make_chunk(b'IDAT', idat) + make_chunk(b'IEND', b'')

p_alb = os.path.join(tmp, 'a.png')
p_sm = os.path.join(tmp, 'b.png')
with open(p_alb, 'wb') as f: f.write(png)
with open(p_sm, 'wb') as f: f.write(png)

plan = backfill.validate_texture_maps({'albedo': p_alb, 'smoothness': p_sm})
try:
    backfill.validate_texture_maps({'albedo': p_alb, 'smoothness': p_sm}, max_total_bytes=2 * len(png) - 1)
except backfill.ImagePreflightError as e:
    assert '总字节' in str(e)
else:
    raise AssertionError('必须拒收超出集合预算的贴图')
bad_role = None
try:
    backfill.validate_texture_maps({'mystery_channel': p_alb})
except ValueError as e:
    bad_role = str(e)

# 2m x 2m 正方形配 0..1 UV -> metres_per_uv 应为 2.0
verts = [(0,0,0), (2,0,0), (2,2,0), (0,2,0)]
faces = [(0,1,2), (0,2,3)]
uvs = [(0,0), (1,0), (1,1), (0,1)]
uv_scale = backfill.compute_metres_per_uv(verts, faces, uvs)
box_fallback = backfill.compute_metres_per_uv(verts, faces, None)

print(json.dumps({
    'plan_roles': sorted(plan['maps'].keys()),
    'smoothness_invert': plan['maps']['smoothness']['invert_to_roughness'],
    'bad_role': bad_role,
    'uv_scale': uv_scale,
    'box_fallback': box_fallback,
}))
`, [tmp]);
  assert.deepEqual(out.plan_roles, ['albedo', 'smoothness']);
  assert.equal(out.smoothness_invert, true);
  assert.match(out.bad_role, /角色|role/i);
  assert.equal(out.uv_scale.projection, 'uv');
  assert.ok(Math.abs(out.uv_scale.metres_per_uv - 2.0) < 1e-6);
  assert.equal(out.box_fallback.projection, 'box');
  assert.equal(out.box_fallback.blend, 0.1);
});

test('旧路径只剩薄转发：旧路径模块就是 core 实现模块本身（同一对象），对任一边 patch.object 都同源生效', () => {
  const files = [IMPL_PREFLIGHT, IMPL_BACKFILL, SHIM_PREFLIGHT, SHIM_BACKFILL].map(rel => path.join(REPO_ROOT, rel));
  const out = runPy(`
import ast, importlib, json, pathlib, sys
from unittest.mock import patch
impl_pf, impl_bf, shim_pf, shim_bf = (pathlib.Path(p) for p in sys.argv[1:5])

def tree_of(path):
    return ast.parse(path.read_text(encoding='utf-8'))

def own_api(path):
    # 模块顶层自己定义的公开符号（函数、类、赋值），不含 import 进来的名字
    names = set()
    for node in tree_of(path).body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            names.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
    return {n for n in names if not n.startswith('_')}

def def_count(path):
    return sum(isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) for n in ast.walk(tree_of(path)))

# 旧调用方式原样保留：只把脚本目录放进 sys.path，按顶层模块名导入
import preflight_image, backfill
core_pf = importlib.import_module('core.backends.blender.preflight_image')
core_bf = importlib.import_module('core.backends.blender.backfill')

# 补丁打在旧路径上要能从包导出那边看到，反过来也一样：只有两边是同一个模块对象才会这样
real_validate = backfill.validate_texture_maps
with patch.object(backfill, 'validate_texture_maps', return_value={'maps': {}, 'total_bytes': 0}) as via_old:
    seen_from_package = core_bf.validate_texture_maps
with patch.object(core_bf, 'preflight_image_file', return_value={}) as via_package:
    seen_from_old = backfill.preflight_image_file

print(json.dumps({
    'shim_defs': [def_count(shim_pf), def_count(shim_bf)],
    'same_module': [backfill is core_bf, preflight_image is core_pf],
    'registered': [sys.modules['backfill'] is core_bf, sys.modules['preflight_image'] is core_pf],
    'forwarded': all(getattr(backfill, n) is getattr(core_bf, n) for n in own_api(impl_bf)),
    'patch_old_seen_from_package': seen_from_package is via_old,
    'patch_package_seen_from_old': seen_from_old is via_package,
    'patch_restored': backfill.validate_texture_maps is real_validate,
    'shared_error': backfill.ImagePreflightError is preflight_image.ImagePreflightError,
    'shared_preflight': backfill.preflight_image_file is preflight_image.preflight_image_file,
}))
`, files);
  assert.deepEqual(out.shim_defs, [0, 0], '薄转发层里不得有任何函数或类定义');
  assert.deepEqual(out.same_module, [true, true], '旧路径模块必须就是 core 实现模块本身，不是逐符号 re-export 出来的第二个模块');
  assert.deepEqual(out.registered, [true, true], 'sys.modules 里旧模块名登记的也必须是 core 实现模块');
  assert.equal(out.forwarded, true, '实现的每个公开符号都要能经旧路径取到同一对象');
  assert.equal(out.patch_old_seen_from_package, true, 'patch.object 打在旧路径 backfill 上，经包名导入的那边必须看到同一个补丁');
  assert.equal(out.patch_package_seen_from_old, true, 'patch.object 打在包导出的模块上，旧路径那边必须看到同一个补丁');
  assert.equal(out.patch_restored, true, '补丁退出后旧路径取到的必须还是原函数');
  assert.equal(out.shared_error, true, 'backfill.ImagePreflightError 必须就是 preflight_image.ImagePreflightError，except 才接得住');
  assert.equal(out.shared_preflight, true);
});

test('core/backends/blender/ 可从仓库根按包导入、可在脚本目录按顶层模块名导入，也可按路径直接执行', () => {
  // 1) 仓库根、包方式（python -m unittest core/backends/blender/material_backfill_checks.py 走的就是这条路）
  const packed = runPy(`
import json, sys
sys.modules['bpy'] = None
import core.backends.blender.preflight_image as pf
import core.backends.blender.backfill as bf
print(json.dumps({
    'package': bf.__package__,
    'shared': bf.preflight_image_file is pf.preflight_image_file,
    'bpy_free': sys.modules['bpy'] is None,
}))
`, [], REPO_ROOT);
  assert.equal(packed.package, 'core.backends.blender');
  assert.equal(packed.shared, true);
  assert.equal(packed.bpy_free, true, '导入 core 实现不得触碰 bpy');

  // 2) 只把 core/backends/blender 放进 sys.path、按顶层模块名导入（Blender 脚本的常见接法）
  const bare = runPy(`
import json, sys
sys.modules['bpy'] = None
import preflight_image as pf
import backfill as bf
print(json.dumps({
    'package': bf.__package__,
    'shared': bf.preflight_image_file is pf.preflight_image_file,
    'bpy_free': sys.modules['bpy'] is None,
}))
`, [], CORE_DIR);
  assert.equal(bare.package, '');
  assert.equal(bare.shared, true);
  assert.equal(bare.bpy_free, true);

  // 3) 按路径直接执行实现与薄转发层：都只定义符号、exit 0；薄转发层不得把实现模块再执行一遍（RuntimeWarning 视为失败）
  for (const rel of [IMPL_BACKFILL, SHIM_BACKFILL, SHIM_PREFLIGHT]) {
    const res = spawnSync(PYTHON, ['-W', 'error::RuntimeWarning', path.join(REPO_ROOT, rel)], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    assert.equal(res.status, 0, `${rel}:\n${res.stderr}`);
    assert.doesNotMatch(res.stderr, /RuntimeWarning/, `${rel} 重复执行了实现模块`);
  }
});

test('薄转发层保留完整 __all__ 与 importlib.util.spec_from_file_location / module_from_spec 兼容', () => {
  const files = [IMPL_PREFLIGHT, IMPL_BACKFILL, SHIM_PREFLIGHT, SHIM_BACKFILL].map(rel => path.join(REPO_ROOT, rel));
  const out = runPy(`
import ast, importlib, importlib.util, json, pathlib, sys
impl_pf, impl_bf, shim_pf, shim_bf = (pathlib.Path(p) for p in sys.argv[1:5])

def own_api(path):
    names = set()
    for node in ast.parse(path.read_text(encoding='utf-8')).body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            names.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
    return {n for n in names if not n.startswith('_')}

# 1) spec_from_file_location + module_from_spec + exec_module（不向 sys.modules 登记）
def load_by_spec(name, file_path, register=False):
    spec = importlib.util.spec_from_file_location(name, str(file_path))
    mod = importlib.util.module_from_spec(spec)
    if register:
        sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod

sentinel = object()
sys.modules['custom_unrelated_collision'] = sentinel
spec_pf = load_by_spec('custom_preflight_spec', shim_pf, register=False)
spec_bf = load_by_spec('custom_backfill_spec', shim_bf, register=False)
spec_collide = load_by_spec('custom_unrelated_collision', shim_bf, register=False)
spec_reg_bf = load_by_spec('custom_registered_bf', shim_bf, register=True)

core_pf = importlib.import_module('core.backends.blender.preflight_image')
core_bf = importlib.import_module('core.backends.blender.backfill')

# 2) from ... import * 仅导出 __all__ 中的公开符号，不泄漏标准库符号
ns_pf, ns_bf = {}, {}
exec('from preflight_image import *', ns_pf)
exec('from backfill import *', ns_bf)
ns_pf.pop('__builtins__', None)
ns_bf.pop('__builtins__', None)

expected_pf = own_api(impl_pf)
expected_bf = own_api(impl_bf) | {'ImagePreflightError', 'MAX_DIM', 'MAX_PIXELS', 'preflight_image_file'}

print(json.dumps({
    'spec_pf_all_match': set(spec_pf.__all__) == expected_pf,
    'spec_bf_all_match': set(spec_bf.__all__) == expected_bf,
    'spec_pf_symbols_same': all(getattr(spec_pf, n) is getattr(core_pf, n) for n in spec_pf.__all__),
    'spec_bf_symbols_same': all(getattr(spec_bf, n) is getattr(core_bf, n) for n in spec_bf.__all__),
    'spec_no_sys_modules_leak': ('custom_preflight_spec' not in sys.modules) and ('custom_backfill_spec' not in sys.modules),
    'spec_no_collision_overwrite': (sys.modules['custom_unrelated_collision'] is sentinel) and (spec_collide.compute_metres_per_uv is core_bf.compute_metres_per_uv),
    'spec_registered_rebinds': (sys.modules['custom_registered_bf'] is core_bf) and (spec_reg_bf.validate_texture_maps is core_bf.validate_texture_maps),
    'star_pf_exact': set(ns_pf.keys()) == expected_pf,
    'star_bf_exact': set(ns_bf.keys()) == expected_bf,
    'star_no_stdlib_leak': not ({'os', 'math', 'stat', 'struct', 'zlib', 'Any', 'annotations'} & (set(ns_pf.keys()) | set(ns_bf.keys()))),
}))
`, files);
  assert.equal(out.spec_pf_all_match, true, 'preflight_image.__all__ 必须完整覆盖公开符号');
  assert.equal(out.spec_bf_all_match, true, 'backfill.__all__ 必须完整覆盖公开符号与转发的预检符号');
  assert.equal(out.spec_pf_symbols_same, true, 'module_from_spec 加载的 preflight_image 符号必须与 core 同源');
  assert.equal(out.spec_bf_symbols_same, true, 'module_from_spec 加载的 backfill 符号必须与 core 同源');
  assert.equal(out.spec_no_sys_modules_leak, true, '未登记的 module_from_spec 加载不得污染 sys.modules');
  assert.equal(out.spec_no_collision_overwrite, true, '未登记的 module_from_spec 同名加载不得覆盖无关 sys.modules 条目');
  assert.equal(out.spec_registered_rebinds, true, '先登记 sys.modules 再 exec_module 时，模块本体与 sys.modules 均须完整可用');
  assert.equal(out.star_pf_exact, true, 'from preflight_image import * 必须精确匹配 __all__');
  assert.equal(out.star_bf_exact, true, 'from backfill import * 必须精确匹配 __all__');
  assert.equal(out.star_no_stdlib_leak, true, 'from ... import * 不得泄漏标准库或类型注解符号');
});

test('独立全新进程直接导入 core.backends.blender.preflight_image：星号导入不泄漏 stdlib 且薄转发层不反向写 __all__', () => {
  const implPath = path.join(REPO_ROOT, IMPL_PREFLIGHT);
  const shimPath = path.join(REPO_ROOT, SHIM_PREFLIGHT);

  // 1) 从未导入 beiming.sources.blender.preflight_image 的全新进程
  const freshCore = runPy(`
import ast, json, pathlib, sys
impl_path, shim_path = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])

def own_api(p):
    names = set()
    for node in ast.parse(p.read_text(encoding='utf-8')).body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            names.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
    return {n for n in names if not n.startswith('_')}

import core.backends.blender.preflight_image as core_pf
shim_untouched = ('beiming.sources.blender.preflight_image' not in sys.modules) and ('preflight_image' not in sys.modules)
ns = {}
exec('from core.backends.blender.preflight_image import *', ns)
ns.pop('__builtins__', None)

# 确认薄转发层 AST 中不存在对 __all__ 的属性赋值
shim_tree = ast.parse(shim_path.read_text(encoding='utf-8'))
mutates_attr_all = any(
    isinstance(target, ast.Attribute) and target.attr == '__all__'
    for node in ast.walk(shim_tree)
    if isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign))
    for target in (node.targets if isinstance(node, ast.Assign) else [node.target])
)
leaked = sorted({'os', 'sys', 'stat', 'struct', 'zlib', 'pathlib', 'json', 'Any', 'annotations'} & set(ns.keys()))
print(json.dumps({
    'shim_untouched': shim_untouched,
    'has_all': hasattr(core_pf, '__all__'),
    'core_all': list(core_pf.__all__),
    'star_matches_api': set(ns.keys()) == own_api(impl_path),
    'star_matches_all': set(ns.keys()) == set(core_pf.__all__),
    'leaked': leaked,
    'mutates_attr_all': mutates_attr_all,
}))
`, [implPath, shimPath], REPO_ROOT);

  // 2) 独立进程经 beiming.sources.blender.preflight_image 导入，核对 __all__ 完全一致
  const freshShim = runPy(`
import json
import beiming.sources.blender.preflight_image as shim_pf
print(json.dumps({'shim_all': list(shim_pf.__all__)}))
`, [], REPO_ROOT);

  assert.equal(freshCore.shim_untouched, true, '测试前提：进程内不得提前导入薄转发层');
  assert.equal(freshCore.has_all, true, 'core 实现模块必须原生定义 __all__');
  assert.equal(freshCore.star_matches_api, true, '直接 from core... import * 必须精确覆盖全部公开符号');
  assert.equal(freshCore.star_matches_all, true, '直接 from core... import * 必须与 __all__ 一致');
  assert.deepEqual(freshCore.leaked, [], '直接 from core... import * 不得泄漏任何标准库或类型符号');
  assert.equal(freshCore.mutates_attr_all, false, '薄转发层不得反向修改核心模块的 __all__');
  assert.deepEqual(freshShim.shim_all, freshCore.core_all, '薄转发层与核心模块的 __all__ 必须完全一致');
});

test('材质槽、回滚、法线布线与世界尺寸的 Python 回归', () => {
  // 从仓库根按路径交给 unittest（导入名 core.backends.blender.material_backfill_checks）；文件名不是 test_*.py，Python 分片的自动发现不会跑到它
  const res = spawnSync(PYTHON, ['-m', 'unittest', IMPL_CHECKS], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Ran 21 tests/, res.stderr);
  assert.match(res.stderr, /^OK$/m, res.stderr);
});

test('无显式三角化的几何、比较次数与网格 loop 归属', () => {
  const result = runPy(`
import json, math, unittest
from types import SimpleNamespace as NS
from unittest.mock import patch
from core.backends.blender import backfill
from core.backends.blender.material_backfill_checks import MaterialBackfillTests

class GeometryTests(unittest.TestCase):
    def test_nonplanar_concave_ears_use_spatial_area(self):
        coords = [(0, 0, 0), (4, 0, 0), (4, 3, 0), (2, 1, 1), (0, 3, 0)]
        uvs = [(point[0], point[1]) for point in coords]
        faces = [tuple(range(5))]
        triangles = [[(1, 2, 3), (3, 4, 0), (0, 1, 3)]]
        area = 3 * math.sqrt(5) + 2 * math.sqrt(2)
        expected = math.sqrt(area / 8)
        explicit = backfill.compute_metres_per_uv(coords, faces, uvs, tri_faces=triangles)
        self.assertAlmostEqual(explicit['metres_per_uv'], expected, delta=1e-12)
        for axis in range(3):
            rotated = [point[axis:] + point[:axis] for point in coords]
            for order in (faces[0], faces[0][::-1]):
                with self.subTest(axis=axis, order=order):
                    result = backfill.compute_metres_per_uv(rotated, [order], uvs)
                    self.assertAlmostEqual(result['metres_per_uv'], expected, delta=1e-12)
        linear = ((2, 0, 0), (0, 3, 0), (0, 0, 4))
        scaled = backfill.compute_metres_per_uv(coords, faces, uvs, linear=linear)
        reference = backfill.compute_metres_per_uv(coords, faces, uvs, linear=linear, tri_faces=triangles)
        self.assertAlmostEqual(scaled['metres_per_uv'], reference['metres_per_uv'], delta=1e-12)
        folded = [(0, 0, 0), (4, 0, 0), (4, 4, 0.1), (2, 0.5, 0), (0, 4, 0)]
        folded_uv = [point[:2] for point in folded]
        for order in (faces[0], faces[0][::-1]):
            result = backfill.compute_metres_per_uv(folded, [order], folded_uv)
            self.assertAlmostEqual(result['metres_per_uv'], 1.000074, delta=1e-6)

    def test_zero_length_edges_preserve_neighbours(self):
        outline = [(0, 0), (3, 0), (3, 3), (2, 3), (2, 1), (1, 1), (1, 3), (0, 3)]
        for index in range(len(outline)):
            points = outline[:index] + [outline[index]] * 2 + outline[index:] + [outline[0]]
            with self.subTest(index=index):
                self.assertFalse(backfill._self_intersects(points))
                self.assertEqual(backfill._poly_area_2d(points), 7.0)
                self.assertEqual(backfill._poly_area_3d([(px, py, 0) for px, py in points]), 7.0)
        self.assertTrue(backfill._self_intersects([(0, 0), (1, 1), (1, 1), (1, 0), (0, 1)]))
        self.assertEqual(backfill._poly_area_3d([(1, 1, 0)] * 4), 0.0)
        self.assertEqual(backfill._poly_area_2d([(1, 1)] * 4), 0.0)

    def test_thin_u_survives_relative_and_absolute_cutoffs(self):
        for width in (2 ** -40, 2 ** -42, 2 ** -46):
            with self.subTest(width=width):
                outline = [(0, 0), (1, 0), (1, 1), (1 - width, 1), (1 - width, width),
                           (width, width), (width, 1), (0, 1)]
                area = 3 * width - 2 * width ** 2
                solid = [(2 * px, 2 * py, 0) for px, py in outline]
                self.assertAlmostEqual(backfill._poly_area_2d(outline), area, delta=area * 1e-9)
                self.assertAlmostEqual(backfill._poly_area_3d(solid), 4 * area, delta=area * 1e-9)
                result = backfill.compute_metres_per_uv(solid, [tuple(range(8))], outline)
                self.assertEqual((result['projection'], result['sampled_faces']), ('uv', 1))
                self.assertAlmostEqual(result['metres_per_uv'], 2.0, delta=1e-9)

    def test_large_polygon_comparison_budget(self):
        class Coordinate(float):
            comparisons = 0

            def __lt__(self, other):
                Coordinate.comparisons += 1
                return float.__lt__(self, other)

            def __gt__(self, other):
                Coordinate.comparisons += 1
                return float.__gt__(self, other)

            def __ge__(self, other):
                Coordinate.comparisons += 1
                return float.__ge__(self, other)

        count = 2048
        angles = [math.tau * index / count for index in range(count)]
        for outer_radius in (1, 2):
            radii = [1, outer_radius] * (count // 2)
            points = [(Coordinate(radius * math.cos(angle)), Coordinate(radius * math.sin(angle)))
                      for angle, radius in zip(angles, radii)]
            Coordinate.comparisons = 0
            area = backfill._poly_area_2d(points)
            self.assertAlmostEqual(area, outer_radius * count * math.sin(math.tau / count) / 2, delta=1e-12)
            self.assertGreater(Coordinate.comparisons, 0)
            self.assertLess(Coordinate.comparisons, 64 * count)

        cross = backfill._cross_2d
        calls = 0

        def counted_cross(*points):
            nonlocal calls
            calls += 1
            return cross(*points)

        comb = [(0, 0)] + [(2 + index % 2, index) for index in range(count - 2)] + [(0, count - 3)]
        coords = [(px, py, 0.05 * math.sin(4 * angle)) for (px, py), angle in zip(comb, angles)]
        with patch.object(backfill, '_cross_2d', counted_cross):
            surface = backfill._poly_area_3d(coords)
        self.assertGreater(surface, 2.5 * (count - 3))
        self.assertLess(surface, 2.6 * (count - 3))
        self.assertLess(calls, 512 * count)

    def test_mesh_triangles_validate_ownership_before_sampling(self):
        fixture = MaterialBackfillTests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        last = backfill.UV_SAMPLE_FACES
        first_face, last_face = fixture.mesh.polygons
        fixture.mesh.polygons = [first_face] * last + [last_face]
        fixture.mesh.calc_loop_triangles = lambda: None

        class DeferredTriangle:
            polygon_index = 1
            reads = 0

            @property
            def vertices(self):
                self.reads += 1
                return (0, 1, 2)

            loops = (0, 1, 2)

        deferred = DeferredTriangle()
        tail = NS(vertices=(1, 3, 2), loops=(3, 4, 5), polygon_index=last)
        other = NS(vertices=(1, 2, 0), loops=(1, 2, 0), polygon_index=1)
        fixture.mesh.loop_triangles = [deferred, tail, other]
        vertices, loops = backfill._loop_triangles(fixture.mesh)
        self.assertEqual((len(vertices), len(loops)), (last + 1, last + 1))
        self.assertEqual((vertices[last], loops[last]), ([(1, 3, 2)], [(3, 4, 5)]))
        self.assertEqual((vertices[0], loops[0]), ([], []))
        self.assertEqual(deferred.reads, 0)
        self.assertEqual(vertices[1], [(0, 1, 2), (1, 2, 0)])
        self.assertEqual(deferred.reads, 1)
        for bad_index in (-1, last + 1):
            tail.polygon_index = bad_index
            with self.subTest(index=bad_index), self.assertRaisesRegex(ValueError, '面索引.*越界'):
                fixture.apply()
        tail.polygon_index = last
        for bad_loops, error, pattern in (
            ((0, 4, 5), ValueError, 'tri_loops.*不在该面内'),
            ((4, 3, 5), ValueError, '不匹配该面循环'),
            ((3, 4, 5.0), TypeError, '必须是整数'),
            ((3, 4, 5, 6), ValueError, '三元组'),
        ):
            tail.loops = bad_loops
            with self.subTest(loops=bad_loops), self.assertRaisesRegex(error, pattern):
                fixture.apply()
        self.assertEqual(fixture.blocks.materials, [])

suite = unittest.defaultTestLoader.loadTestsFromTestCase(GeometryTests)
result = unittest.TextTestRunner().run(suite)
if not result.wasSuccessful():
    raise SystemExit(1)
print(json.dumps({'tests': result.testsRun, 'skips': len(result.skipped)}))
`, [], REPO_ROOT);
  assert.deepEqual(result, { tests: 5, skips: 0 });
});
