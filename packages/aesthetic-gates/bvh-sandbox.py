# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""Python SSOT L1 whitelist sandbox for headless Blender BVH gate (.blend/.gltf/.glb/.obj)."""

import json
import os
import re
import struct
import urllib.parse

import bpy

EXIT_OK, EXIT_USAGE, EXIT_RUNTIME, EXIT_FAIL = 0, 2, 3, 4
MAX_META_BYTES, MAX_MTL_FILES = 16 * 1024 * 1024, 64
ALLOWED_EXTS = frozenset(".blend .glb .gltf .obj".split())
SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
DRIVE_RE = re.compile(r"^[a-zA-Z]:")
BAD_PCT_RE = re.compile(r"%(?![0-9a-fA-F]{2})")
MTL_TEX_RE = re.compile(r"^(?:map_[a-z0-9_]+|bump|disp|decal|refl|norm|kn)$", re.IGNORECASE)
_NUM = r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?"
MTL_OPT_RE = re.compile(
    rf"^(?:-(?:o|s|t)(?:\s+{_NUM}){{1,3}}|-mm(?:\s+{_NUM}){{1,2}}|-(?:bm|boost|texres)\s+{_NUM}"
    r"|-(?:blendu|blendv|cc|clamp)\s+(?:on|off)|-imfchan\s+[rgbmlz]"
    r"|-type\s+(?:sphere|cube_(?:top|bottom|front|back|left|right)))(?=\s|$)\s*",
    re.IGNORECASE,
)
SAFE_MODIFIERS = frozenset(
    "ARMATURE ARRAY BEVEL BOOLEAN BUILD CAST CORRECTIVE_SMOOTH CURVE DATA_TRANSFER DECIMATE EDGE_SPLIT HOOK "
    "LAPLACIANDEFORM LAPLACIANSMOOTH LATTICE MASK MESH_DEFORM MIRROR NORMAL_EDIT REMESH SCREW SHRINKWRAP "
    "SIMPLE_DEFORM SKIN SMOOTH SOLIDIFY SUBSURF SURFACE_DEFORM TRIANGULATE UV_PROJECT UV_WARP "
    "WEIGHTED_NORMAL WELD WIREFRAME".split()
)
TEX_MODIFIERS = frozenset("DISPLACE WARP WAVE VERTEX_WEIGHT_EDIT VERTEX_WEIGHT_MIX VERTEX_WEIGHT_PROXIMITY".split())
SKIP_DATA_COLS = frozenset("all_ids window_managers workspaces screens".split())
SKIP_RNA_TYPES = frozenset(
    "RenderSettings ImagePackedFile PackedFile ViewLayer Depsgraph Preferences LibraryWeakReference".split()
)
PATH_PROP_NAMES = frozenset("filepath filepath_raw directory cache_directory".split())


class GateError(Exception):
    def __init__(self, code, message, exit_code=EXIT_RUNTIME):
        super().__init__(message)
        self.code, self.exit_code = code, exit_code


def check_contained(cand, real_root, strict, label, allow_dir=False):
    real = os.path.realpath(cand)
    try:
        inside = os.path.commonpath([real, real_root]) == real_root
    except ValueError:
        inside = False
    if not inside:
        raise GateError("PATH_ESCAPE", f"{label} escapes allowedRoot")
    if not os.path.lexists(cand):
        return None
    if os.path.islink(cand) and not os.path.exists(cand):
        raise GateError("PATH_ESCAPE", f"{label} dangling symlink rejected")
    if allow_dir and os.path.isdir(real):
        return real
    if strict and (os.lstat(cand).st_nlink > 1 or os.lstat(real).st_nlink > 1):
        raise GateError("PATH_ESCAPE", f"{label} hardlink rejected")
    if not os.path.isfile(real):
        raise GateError("INVALID_INPUT", f"{label} is not a regular file", EXIT_USAGE)
    return real


def _check_rel_ref(raw_ref, base_dir, real_bound, strict, label, is_uri=False):
    if not isinstance(raw_ref, str) or not raw_ref.strip() or "\x00" in raw_ref:
        raise GateError("PATH_ESCAPE", f"Unsafe empty or NUL {label}")
    if is_uri and BAD_PCT_RE.search(raw_ref):
        raise GateError("PATH_ESCAPE", f"Invalid percent-encoding in {label}")
    norm = urllib.parse.unquote(raw_ref) if is_uri else raw_ref
    tr = norm.strip()
    checks = (
        "\x00" in norm,
        is_uri and ("\\" in raw_ref or "\\" in norm),
        raw_ref.startswith(("\\\\", "//")),
        any(DRIVE_RE.match(s) or SCHEME_RE.match(s) or os.path.isabs(s) for s in (raw_ref, norm, tr)),
        norm.startswith(("/", "\\")) or tr.startswith("/"),
        any(".." in re.split(r"[\\/]+", s) for s in (norm, tr)),
    )
    if any(checks):
        raise GateError("PATH_ESCAPE", f"Unsafe {label}")
    rel_norm = norm if is_uri else raw_ref.replace("\\", "/")
    cands = [rel_norm, raw_ref] if (not is_uri and os.name != "nt" and raw_ref != rel_norm) else [rel_norm]
    hits = [check_contained(os.path.join(base_dir, rel), real_bound, strict, label) for rel in cands]
    return next((h for h in hits if h), None)


def _check_gltf_uris(input_path, real_root=None):
    is_glb = os.path.splitext(input_path)[1].lower() == ".glb"
    base_dir = os.path.realpath(os.path.dirname(os.path.abspath(input_path)))
    bound = real_root or base_dir
    try:
        with open(input_path, "rb" if is_glb else "r", **({} if is_glb else {"encoding": "utf-8"})) as fh:
            if not is_glb:
                doc = json.load(fh)
            else:
                size, hdr = os.fstat(fh.fileno()).st_size, fh.read(20)
                m, ver, tot, clen, ctype = struct.unpack("<5I", hdr) if len(hdr) == 20 else (0,) * 5
                bad = (
                    size < 20
                    or m != 0x46546C67
                    or ver != 2
                    or tot != size
                    or ctype != 0x4E4F534A
                    or not (0 < clen <= min(tot - 20, MAX_META_BYTES))
                )
                if bad:
                    raise GateError("INVALID_INPUT", "Invalid GLB header or JSON chunk", EXIT_USAGE)
                raw = fh.read(clen)
                doc = json.loads(raw.decode("utf-8")) if len(raw) == clen else None
    except GateError:
        raise
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GateError("INVALID_INPUT", f"Invalid glTF JSON: {exc}", EXIT_USAGE) from exc
    if not isinstance(doc, dict):
        raise GateError("INVALID_INPUT", "glTF root must be an object", EXIT_USAGE)
    for key in ("buffers", "images"):
        arr = doc.get(key)
        if arr is None:
            continue
        if not isinstance(arr, list):
            raise GateError("INVALID_INPUT", f"glTF {key} must be an array", EXIT_USAGE)
        for item in arr:
            if not isinstance(item, dict):
                raise GateError("INVALID_INPUT", f"Invalid glTF {key} entry", EXIT_USAGE)
            uri = item.get("uri")
            if uri is None:
                continue
            if not isinstance(uri, str) or not uri:
                raise GateError("INVALID_INPUT", f"Invalid glTF {key} uri", EXIT_USAGE)
            if uri.lower().startswith("data:"):
                if "\x00" in uri:
                    raise GateError("PATH_ESCAPE", "NUL in glTF data URI")
            else:
                _check_rel_ref(uri, base_dir, bound, real_root is not None, f"glTF {key} uri", is_uri=True)


def _extract_obj_tokens(rest):
    cleaned = re.sub(r'(?:"[^"]*"|\'[^\']*\')|(#.*)', lambda m: "" if m.group(1) else m.group(0), rest).strip()
    toks = [
        next(g for g in m.groups() if g is not None).strip("\"'")
        for m in re.finditer(r'"([^"]*)"|\'([^\']*)\'|(\S+)', cleaned)
    ]
    if cleaned and '"' not in cleaned and "'" not in cleaned:
        toks.append(cleaned)
    return list(dict.fromkeys(t for t in toks if t))


def _prepare_sanitized_obj(input_path, real_root, tmp_dir):
    try:
        with open(input_path, encoding="utf-8", errors="replace") as fh:
            raw_text = fh.read()
    except OSError as exc:
        raise GateError("INVALID_INPUT", f"Cannot read OBJ: {exc}", EXIT_USAGE) from exc
    lines = re.sub(r"\\(?:\r\n|\r|\n)", "", raw_text.lstrip("\ufeff")).splitlines()
    if real_root is not None:
        obj_dir, queue, visited = os.path.realpath(os.path.dirname(os.path.abspath(input_path))), [], set()
        for line in lines:
            m = re.match(r"^mtllib\s+(.+)$", line.strip(), re.IGNORECASE)
            if not m:
                continue
            for ref in _extract_obj_tokens(m.group(1)):
                hit = _check_rel_ref(ref, obj_dir, real_root, True, "OBJ mtllib")
                if hit and hit not in visited:
                    if len(visited) >= MAX_MTL_FILES:
                        raise GateError("INVALID_INPUT", "Too many MTL files", EXIT_USAGE)
                    visited.add(hit)
                    queue.append(hit)
        while queue:
            mtl_path = queue.pop(0)
            if os.path.getsize(mtl_path) > MAX_META_BYTES:
                raise GateError("INVALID_INPUT", "MTL file exceeds size limit", EXIT_USAGE)
            mtl_dir = os.path.realpath(os.path.dirname(mtl_path))
            with open(mtl_path, encoding="utf-8", errors="replace") as mfh:
                mtl_lines = re.sub(r"\\(?:\r\n|\r|\n)", "", mfh.read().lstrip("\ufeff")).splitlines()
            for line in mtl_lines:
                m = re.match(r"^(\S+)\s+(.+)$", line.strip())
                if not m or m.group(1).startswith("#") or not MTL_TEX_RE.match(m.group(1)):
                    continue
                full = m.group(2).strip()
                while om := MTL_OPT_RE.match(full):
                    full = full[om.end() :].strip()
                cands = [t for t in _extract_obj_tokens(full) if not (full.startswith("-") and t.startswith("-"))]
                for ref in cands or [full.strip("\"'")]:
                    _check_rel_ref(ref, mtl_dir, real_root, True, f"MTL {m.group(1)}")
    # Evaporate OBJ material attack surface: strip mtllib/usemtl before Blender C++ import.
    clean_lines = [ln for ln in lines if not re.match(r"^\s*(?:mtllib|usemtl)(?:\s|$)", ln, re.IGNORECASE)]
    clean_path = os.path.join(tmp_dir, os.path.basename(input_path))
    with open(clean_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(clean_lines) + "\n")
    return clean_path


def _resolve_blend_path(raw_fp, blend_dir):
    if not isinstance(raw_fp, str) or not raw_fp.strip() or "\x00" in raw_fp:
        raise GateError("PATH_ESCAPE", "Unsafe external path in .blend")
    if raw_fp.startswith("//"):
        rel = raw_fp[2:].replace("\\", "/")
        if rel.startswith("/") or DRIVE_RE.match(rel):
            raise GateError("PATH_ESCAPE", "Unsafe relative path in .blend")
        return os.path.normpath(os.path.join(blend_dir, rel))
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]+:", raw_fp) or (os.name != "nt" and DRIVE_RE.match(raw_fp)):
        raise GateError("PATH_ESCAPE", "Unsafe external scheme in .blend")
    return os.path.normpath(raw_fp if os.path.isabs(raw_fp) else os.path.join(blend_dir, raw_fp))


def _audit_blend_l1(real_in, real_root):
    blend_dir = os.path.dirname(real_in)
    if real_root is not None:
        for raw_p in bpy.utils.blend_paths(absolute=True, packed=False, local=False):
            if raw_p and raw_p != "<builtin>":
                cand = _resolve_blend_path(raw_p, blend_dir)
                if os.path.realpath(cand) != real_in:
                    check_contained(cand, real_root, True, "blend external path", allow_dir=True)
        seen = set()

        def walk_rna(obj, depth=0):
            if obj is None or depth > 8:
                return
            key = (type(obj), obj.as_pointer()) if hasattr(obj, "as_pointer") else id(obj)
            if key in seen:
                return
            seen.add(key)
            rna = getattr(obj, "bl_rna", None)
            if rna is None or rna.identifier in SKIP_RNA_TYPES:
                return
            if rna.identifier == "PointCache" and (
                getattr(obj, "use_external", False) or getattr(obj, "use_disk_cache", False)
            ):
                if fp := getattr(obj, "filepath", ""):
                    check_contained(_resolve_blend_path(fp, blend_dir), real_root, True, "PointCache", allow_dir=True)
                raise GateError("UNSAFE_BLEND_FEATURE", "External or disk PointCache forbidden")
            packed = bool(getattr(obj, "packed_file", None)) or bool(getattr(obj, "packed_files", None))
            for prop in rna.properties:
                pid = prop.identifier
                if pid == "rna_type" or (packed and pid in ("filepath", "filepath_raw")):
                    continue
                if prop.type == "STRING" and (prop.subtype in ("FILE_PATH", "DIR_PATH") or pid in PATH_PROP_NAMES):
                    val = getattr(obj, pid, "")
                    if isinstance(val, str) and val.strip() and val != "<builtin>":
                        cand = _resolve_blend_path(val, blend_dir)
                        if os.path.realpath(cand) != real_in:
                            is_dir = prop.subtype == "DIR_PATH" or "dir" in pid
                            check_contained(cand, real_root, True, f"{rna.identifier}.{pid}", allow_dir=is_dir)
                elif prop.type == "POINTER":
                    sub = getattr(obj, pid, None)
                    if sub is not None and not isinstance(sub, bpy.types.ID):
                        walk_rna(sub, depth + 1)
                elif prop.type == "COLLECTION":
                    for sub in getattr(obj, pid, None) or ():
                        if sub is not None and not isinstance(sub, bpy.types.ID):
                            walk_rna(sub, depth + 1)

        for cname in dir(bpy.data):
            if not cname.startswith("_") and cname not in SKIP_DATA_COLS:
                col = getattr(bpy.data, cname, None)
                if type(col).__name__ == "bpy_prop_collection":
                    for item in col:
                        walk_rna(item, 0)
    for obj in bpy.data.objects:
        for mod in obj.modifiers:
            if mod.type in SAFE_MODIFIERS:
                continue
            if mod.type in TEX_MODIFIERS:
                for attr in ("texture", "mask_texture"):
                    tex = getattr(mod, attr, None)
                    img = getattr(tex, "image", None) if tex else None
                    packed = bool(getattr(img, "packed_file", None)) or bool(getattr(img, "packed_files", None))
                    img_fp = (getattr(img, "filepath", "") or getattr(img, "filepath_raw", "")) if img else ""
                    unsafe_img = (
                        img and not packed and (img_fp or getattr(img, "source", "") not in ("GENERATED", "VIEWER"))
                    )
                    if tex and (unsafe_img or getattr(tex, "filepath", "")):
                        raise GateError("UNSAFE_BLEND_FEATURE", f"Modifier {mod.type} external texture on {obj.name}")
                continue
            raise GateError("UNSAFE_BLEND_FEATURE", f"Disallowed modifier {mod.type} on {obj.name}")
    for idb in bpy.data.all_ids:
        ad = getattr(idb, "animation_data", None)
        if ad and any(fc.driver and fc.driver.type == "SCRIPTED" for fc in ad.drivers):
            raise GateError("UNSAFE_BLEND_FEATURE", f"Scripted driver forbidden on {idb.name}")


def resolve_allowed_root(raw_root, input_path):
    if raw_root is None:
        return None
    if not raw_root.strip() or "\x00" in raw_root or not os.path.isdir(raw_root):
        raise GateError("INVALID_INPUT", "Invalid --allowed-root", EXIT_USAGE)
    real_root = os.path.realpath(raw_root)
    check_contained(input_path, real_root, True, "inputPath")
    return real_root


def load_input(input_path, real_root, tmp_dir):
    if not os.path.isfile(input_path):
        raise GateError("MISSING_INPUT", f"Input file not found: {input_path}")
    ext = os.path.splitext(input_path)[1].lower()
    if ext not in ALLOWED_EXTS:
        raise GateError("INVALID_INPUT", f"Unsupported input extension: {ext}", EXIT_USAGE)
    real_in = os.path.realpath(input_path)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if ext == ".blend":
        old_scenes = list(bpy.data.scenes)
        try:
            with bpy.data.libraries.load(real_in, link=False) as (df, dt):
                if real_root is not None and df.libraries:
                    raise GateError("PATH_ESCAPE", f"External libraries forbidden: {len(df.libraries)}")
                if not df.scenes:
                    raise GateError("EMPTY_SCENE", "No scenes found in .blend", EXIT_FAIL)
                dt.scenes = list(df.scenes)
                loaded_scenes = dt.scenes
        except GateError:
            raise
        except (OSError, RuntimeError) as exc:
            raise GateError("INVALID_INPUT", f"Cannot load .blend: {exc}", EXIT_USAGE) from exc
        scenes = [s for s in loaded_scenes if s is not None]
        if not scenes:
            raise GateError("EMPTY_SCENE", "No scenes loaded from .blend", EXIT_FAIL)
        _audit_blend_l1(real_in, real_root)
        target = scenes[0]
        if bpy.context.window is not None:
            bpy.context.window.scene = target
        for old in old_scenes:
            if old != target:
                bpy.data.scenes.remove(old)
        return target
    if ext in (".gltf", ".glb"):
        _check_gltf_uris(real_in, real_root)
        bpy.ops.import_scene.gltf(filepath=real_in)
    else:
        bpy.ops.wm.obj_import(filepath=_prepare_sanitized_obj(real_in, real_root, tmp_dir))
    return bpy.context.scene
