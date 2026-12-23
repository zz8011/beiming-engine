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
    if not inside or (os.path.islink(cand) and not os.path.exists(cand)):
        raise GateError("PATH_ESCAPE", f"{label} escapes allowedRoot or dangling symlink")
    if not os.path.lexists(cand):
        return None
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
    norm = urllib.parse.unquote(raw_ref) if is_uri else raw_ref
    tr = norm.strip()
    if (
        (is_uri and (BAD_PCT_RE.search(raw_ref) or "\\" in raw_ref or "\\" in norm))
        or "\x00" in norm
        or any(s.startswith(("/", "\\")) for s in (raw_ref, norm, tr))
        or any(DRIVE_RE.match(s) or SCHEME_RE.match(s) or os.path.isabs(s) for s in (raw_ref, norm, tr))
        or any(".." in re.split(r"[\\/]+", s) for s in (norm, tr))
    ):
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
                ok = (m, ver, tot, ctype) == (0x46546C67, 2, size, 0x4E4F534A)
                if not ok or not 0 < clen <= min(tot - 20, MAX_META_BYTES):
                    raise GateError("INVALID_INPUT", "Invalid GLB header or JSON chunk", EXIT_USAGE)
                doc = json.loads(fh.read(clen).decode("utf-8"))
    except GateError:
        raise
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GateError("INVALID_INPUT", f"Invalid glTF JSON: {exc}", EXIT_USAGE) from exc
    if not isinstance(doc, dict):
        raise GateError("INVALID_INPUT", "glTF root must be an object", EXIT_USAGE)
    for key in ("buffers", "images"):
        if (arr := doc.get(key)) is None:
            continue
        if not isinstance(arr, list) or any(not isinstance(it, dict) for it in arr):
            raise GateError("INVALID_INPUT", f"Invalid glTF {key}", EXIT_USAGE)
        for uri in (it.get("uri") for it in arr if it.get("uri") is not None):
            if not isinstance(uri, str) or not uri:
                raise GateError("INVALID_INPUT", f"Invalid glTF {key} uri", EXIT_USAGE)
            if not (uri.lower().startswith("data:") and "\x00" not in uri):
                _check_rel_ref(uri, base_dir, bound, real_root is not None, f"glTF {key} uri", is_uri=True)


def _prepare_sanitized_obj(input_path, real_root, tmp_dir):
    def unwrap(p):
        with open(p, encoding="utf-8", errors="replace") as fh:
            return re.sub(r"\\(?:\r\n|\r|\n)", "", fh.read().lstrip("\ufeff")).splitlines()

    def tokens(rest):
        c = re.sub(r'(?:"[^"]*"|\'[^\']*\')|(#.*)', lambda m: "" if m.group(1) else m.group(0), rest).strip()
        toks = [
            next(g for g in m.groups() if g is not None).strip("\"'")
            for m in re.finditer(r'"([^"]*)"|\'([^\']*)\'|(\S+)', c)
        ]
        return list(dict.fromkeys([t for t in toks if t] + ([c] if c and '"' not in c and "'" not in c else [])))

    try:
        lines = unwrap(input_path)
    except OSError as exc:
        raise GateError("INVALID_INPUT", f"Cannot read OBJ: {exc}", EXIT_USAGE) from exc
    if real_root is not None:
        obj_dir, queue, visited = os.path.realpath(os.path.dirname(os.path.abspath(input_path))), [], set()
        for line in lines:
            if m := re.match(r"^mtllib\s+(.+)$", line.strip(), re.IGNORECASE):
                for ref in tokens(m.group(1)):
                    if (hit := _check_rel_ref(ref, obj_dir, real_root, True, "OBJ mtllib")) and hit not in visited:
                        if len(visited) >= MAX_MTL_FILES:
                            raise GateError("INVALID_INPUT", "Too many MTL files", EXIT_USAGE)
                        visited.add(hit)
                        queue.append(hit)
        while queue:
            if os.path.getsize(mtl_path := queue.pop(0)) > MAX_META_BYTES:
                raise GateError("INVALID_INPUT", "MTL file exceeds size limit", EXIT_USAGE)
            mtl_dir = os.path.realpath(os.path.dirname(mtl_path))
            for line in unwrap(mtl_path):
                if not (m := re.match(r"^(\S+)\s+(.+)$", line.strip())) or not MTL_TEX_RE.match(m.group(1)):
                    continue
                full = m.group(2).strip()
                while om := MTL_OPT_RE.match(full):
                    full = full[om.end() :].strip()
                cands = [t for t in tokens(full) if not (full.startswith("-") and t.startswith("-"))]
                for ref in cands or [full.strip("\"'")]:
                    _check_rel_ref(ref, mtl_dir, real_root, True, f"MTL {m.group(1)}")
    # Evaporate OBJ material attack surface: strip mtllib/usemtl before Blender C++ import.
    clean = [ln for ln in lines if not re.match(r"^\s*(?:mtllib|usemtl)(?:\s|$)", ln, re.IGNORECASE)]
    clean_path = os.path.join(tmp_dir, os.path.basename(input_path))
    with open(clean_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(clean) + "\n")
    return clean_path


def _audit_blend_l1(real_in, real_root):
    blend_dir = os.path.dirname(real_in)

    def resolve_fp(raw_fp):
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

    def img_forbidden(img):
        fp = (getattr(img, "filepath", "") or "") + (getattr(img, "filepath_raw", "") or "")
        src = getattr(img, "source", "")
        return src not in ("GENERATED", "VIEWER", "FILE") or "<UDIM>" in fp or len(getattr(img, "tiles", ())) > 1

    def img_unsafe(img):
        fp = (getattr(img, "filepath", "") or getattr(img, "filepath_raw", "")) if img else ""
        ext_src = bool(fp or getattr(img, "source", "") not in ("GENERATED", "VIEWER"))
        return bool(img and (img_forbidden(img) or (not getattr(img, "packed_file", None) and ext_src)))

    def collect_nts(roots):
        trees, seen_nt, queue = [], set(), [r for r in roots if r is not None]
        while queue:
            nt = queue.pop()
            if (ptr := nt.as_pointer() if hasattr(nt, "as_pointer") else id(nt)) not in seen_nt:
                seen_nt.add(ptr)
                trees.append(nt)
                queue.extend(sub for n in (getattr(nt, "nodes", ()) or ()) if (sub := getattr(n, "node_tree", None)))
        return trees

    def tex_unsafe(tex):
        if not tex:
            return False
        nts = collect_nts([getattr(tex, "node_tree", None)])
        return bool(
            getattr(tex, "filepath", "")
            or img_unsafe(getattr(tex, "image", None))
            or any(img_unsafe(getattr(n, "image", None)) or getattr(n, "filepath", "") for t in nts for n in t.nodes)
        )

    if getattr(bpy.data, "cache_files", ()):
        raise GateError("UNSAFE_BLEND_FEATURE", f"CacheFile forbidden: {len(bpy.data.cache_files)}")
    if any(img_forbidden(img) for img in bpy.data.images):
        raise GateError("UNSAFE_BLEND_FEATURE", "Disallowed Image.source or UDIM forbidden")
    all_nts = collect_nts(
        getattr(idb, a, None) if a else (idb if isinstance(idb, bpy.types.NodeTree) else None)
        for idb in bpy.data.all_ids
        for a in ("", "node_tree", "compositing_node_group")
    )
    if real_root is not None:
        if any(getattr(mc, "source", "") != "MOVIE" for mc in getattr(bpy.data, "movieclips", ())):
            raise GateError("UNSAFE_BLEND_FEATURE", "MovieClip SEQUENCE or non-MOVIE source forbidden")
        for raw_p in bpy.utils.blend_paths(absolute=True, packed=False, local=False):
            if raw_p and raw_p != "<builtin>" and os.path.realpath(cand := resolve_fp(raw_p)) != real_in:
                check_contained(cand, real_root, True, "blend external path", allow_dir=True)
        seen = set()

        def walk_rna(obj, depth=0):
            if obj is None or depth > 8:
                return
            if (key := (type(obj), obj.as_pointer()) if hasattr(obj, "as_pointer") else id(obj)) in seen:
                return
            seen.add(key)
            if (rna := getattr(obj, "bl_rna", None)) is None or rna.identifier in SKIP_RNA_TYPES:
                return
            if isinstance(obj, bpy.types.Image) and img_forbidden(obj):
                raise GateError("UNSAFE_BLEND_FEATURE", f"Disallowed Image.source or UDIM: {obj.name}")
            if rna.identifier == "PointCache" and (
                getattr(obj, "use_external", False) or getattr(obj, "use_disk_cache", False)
            ):
                if fp := getattr(obj, "filepath", ""):
                    check_contained(resolve_fp(fp), real_root, True, "PointCache", allow_dir=True)
                raise GateError("UNSAFE_BLEND_FEATURE", "External or disk PointCache forbidden")
            packed = bool(getattr(obj, "packed_file", None))
            for prop in rna.properties:
                pid = prop.identifier
                if pid == "rna_type" or (packed and pid in ("filepath", "filepath_raw")):
                    continue
                if prop.type == "STRING" and (prop.subtype in ("FILE_PATH", "DIR_PATH") or pid in PATH_PROP_NAMES):
                    val = getattr(obj, pid, "")
                    if isinstance(val, str) and val.strip() and val != "<builtin>":
                        if os.path.realpath(cand := resolve_fp(val)) != real_in:
                            is_dir = prop.subtype == "DIR_PATH" or "dir" in pid
                            check_contained(cand, real_root, True, f"{rna.identifier}.{pid}", allow_dir=is_dir)
                elif prop.type in ("POINTER", "COLLECTION"):
                    val = getattr(obj, pid, None)
                    for sub in (val,) if prop.type == "POINTER" else (val or ()):
                        if sub is not None and (not isinstance(sub, bpy.types.ID) or isinstance(sub, bpy.types.Image)):
                            walk_rna(sub, depth + 1)

        cols = (getattr(bpy.data, c, None) for c in dir(bpy.data) if not c.startswith("_") and c not in SKIP_DATA_COLS)
        for item in [x for col in cols if type(col).__name__ == "bpy_prop_collection" for x in col] + all_nts:
            walk_rna(item, 0)
    for obj in bpy.data.objects:
        if any(c.type == "TRANSFORM_CACHE" or getattr(c, "cache_file", None) is not None for c in obj.constraints):
            raise GateError("UNSAFE_BLEND_FEATURE", f"Disallowed cache constraint on {obj.name}")
        for mod in obj.modifiers:
            ok_tex = mod.type in TEX_MODIFIERS and not any(
                tex_unsafe(getattr(mod, a, None)) for a in ("texture", "mask_texture")
            )
            if mod.type not in SAFE_MODIFIERS and not ok_tex:
                raise GateError("UNSAFE_BLEND_FEATURE", f"Disallowed modifier {mod.type} on {obj.name}")
    if any(
        fc.driver and fc.driver.type == "SCRIPTED"
        for idb in (*bpy.data.all_ids, *all_nts)
        for fc in (getattr(getattr(idb, "animation_data", None), "drivers", None) or ())
    ):
        raise GateError("UNSAFE_BLEND_FEATURE", "Scripted driver forbidden")


def resolve_allowed_root(raw_root, input_path):
    if raw_root is None:
        return None
    if not raw_root.strip() or "\x00" in raw_root or not os.path.isdir(raw_root):
        raise GateError("INVALID_INPUT", "Invalid --allowed-root", EXIT_USAGE)
    check_contained(input_path, real_root := os.path.realpath(raw_root), True, "inputPath")
    return real_root


def load_input(input_path, real_root, tmp_dir):
    if not os.path.isfile(input_path):
        raise GateError("MISSING_INPUT", f"Input file not found: {input_path}")
    if (ext := os.path.splitext(input_path)[1].lower()) not in ALLOWED_EXTS:
        raise GateError("INVALID_INPUT", f"Unsupported input extension: {ext}", EXIT_USAGE)
    real_in = os.path.realpath(input_path)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if ext == ".blend":
        old_scenes = list(bpy.data.scenes)
        try:
            with bpy.data.libraries.load(real_in, link=False) as (df, dt):
                if real_root is not None and df.libraries:
                    raise GateError("PATH_ESCAPE", f"External libraries forbidden: {len(df.libraries)}")
                if getattr(df, "cache_files", None):
                    raise GateError("UNSAFE_BLEND_FEATURE", f"CacheFile forbidden: {len(df.cache_files)}")
                if not df.scenes:
                    raise GateError("EMPTY_SCENE", "No scenes found in .blend", EXIT_FAIL)
                dt.scenes = list(df.scenes)
                loaded = dt.scenes
        except GateError:
            raise
        except (OSError, RuntimeError) as exc:
            raise GateError("INVALID_INPUT", f"Cannot load .blend: {exc}", EXIT_USAGE) from exc
        if not (scenes := [s for s in loaded if s is not None]):
            raise GateError("EMPTY_SCENE", "No scenes loaded from .blend", EXIT_FAIL)
        _audit_blend_l1(real_in, real_root)
        target = scenes[0]
        if bpy.context.window is not None:
            bpy.context.window.scene = target
        for old in (s for s in old_scenes if s != target):
            bpy.data.scenes.remove(old)
        return target
    if ext in (".gltf", ".glb"):
        _check_gltf_uris(real_in, real_root)
        bpy.ops.import_scene.gltf(filepath=real_in)
    else:
        bpy.ops.wm.obj_import(filepath=_prepare_sanitized_obj(real_in, real_root, tmp_dir))
    return bpy.context.scene
