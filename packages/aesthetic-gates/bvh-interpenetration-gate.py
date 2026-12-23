# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""Clean-room headless Blender BVH multi-object interpenetration gate."""
import json, math, os, re, struct, sys, tempfile, urllib.parse
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

SCHEMA_VERSION, EXIT_OK, EXIT_USAGE, EXIT_RUNTIME, EXIT_FAIL, MAX_FRAMES = "beiming.bvh-interpenetration-gate.v1", 0, 2, 3, 4, 1000
ALLOWED_EXTS, SCHEME_RE = {".blend", ".glb", ".gltf", ".obj"}, re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
VALUE_FLAGS = {"--input", "--report", "--frames", "--ignore-pairs", "--max-intersections", "--max-frames", "--epsilon", "--include-objects", "--exclude-objects", "--include-objects-json", "--exclude-objects-json", "--allowed-root"}
RAY_PAIRS = [(d, -d) for d in (Vector(v).normalized() for v in ((0.577, 0.412, 0.705), (0.313, 0.819, -0.481), (-0.742, 0.289, 0.605)))]
class GateError(Exception):
    def __init__(self, code, message, exit_code=EXIT_RUNTIME): super().__init__(message); self.code, self.exit_code = code, exit_code
def parse_args(argv):
    opts = {"input": None, "report": None, "frames": None, "ignore_pairs": "[]", "max_intersections": 0, "max_frames": MAX_FRAMES, "epsilon": 0.0, "include_objects": None, "exclude_objects": None, "include_objects_json": None, "exclude_objects_json": None, "allowed_root": None, "allow_single_object": False}
    raw, i = (argv[argv.index("--") + 1:] if "--" in argv else argv[1:]), 0
    while i < len(raw):
        arg = raw[i]
        if arg == "--allow-single-object": opts["allow_single_object"] = True; i += 1; continue
        if arg not in VALUE_FLAGS or i + 1 >= len(raw): raise GateError("INVALID_INPUT", f"Unknown or incomplete flag: {arg}", EXIT_USAGE)
        opts[arg[2:].replace("-", "_")] = raw[i + 1]; i += 2
    if not opts["input"] or not opts["report"]: raise GateError("INVALID_INPUT", "--input and --report are required", EXIT_USAGE)
    try: opts["max_intersections"], opts["max_frames"], opts["epsilon"] = int(opts["max_intersections"]), int(opts["max_frames"]), float(opts["epsilon"])
    except ValueError as exc: raise GateError("INVALID_INPUT", f"Invalid numeric option: {exc}", EXIT_USAGE) from exc
    if opts["max_intersections"] < 0 or not (1 <= opts["max_frames"] <= MAX_FRAMES) or not math.isfinite(opts["epsilon"]) or opts["epsilon"] < 0.0: raise GateError("INVALID_INPUT", f"max_intersections>=0, max_frames in [1,{MAX_FRAMES}], epsilon finite>=0", EXIT_USAGE)
    return opts
def parse_frames(spec, default_frame, max_frames=MAX_FRAMES):
    if spec is None or not str(spec).strip(): return [int(default_frame)]
    text = str(spec).strip()
    try:
        if ":" in text:
            p = text.split(":")
            if len(p) not in (2, 3): raise ValueError("range")
            s, e, st = int(p[0]), int(p[1]), (int(p[2]) if len(p) == 3 else 1)
            if st <= 0 or s > e: raise ValueError("bounds")
            frames = list(range(s, e + 1, st))
        else:
            toks = text.split(","); frames = [int(t.strip()) for t in toks if t.strip() != ""]
            if len(frames) != len(toks): raise ValueError("empty")
    except ValueError as exc: raise GateError("INVALID_INPUT", f"Invalid frames spec: {text}", EXIT_USAGE) from exc
    if not (1 <= len(frames) <= max_frames): raise GateError("INVALID_INPUT", f"Frame count must be in [1, {max_frames}]", EXIT_USAGE)
    return frames
def parse_ignore_pairs(raw_json):
    try: data = json.loads(raw_json)
    except json.JSONDecodeError as exc: raise GateError("INVALID_INPUT", f"Invalid --ignore-pairs JSON: {exc}", EXIT_USAGE) from exc
    if not isinstance(data, list): raise GateError("INVALID_INPUT", "--ignore-pairs must be a JSON array", EXIT_USAGE)
    out = set()
    for pair in data:
        if not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(x, str) and x.strip() for x in pair): raise GateError("INVALID_INPUT", "Each ignore pair must be [nameA, nameB]", EXIT_USAGE)
        a, b = pair[0].strip(), pair[1].strip()
        if a == b: raise GateError("INVALID_INPUT", f"Self ignore pair not allowed: {a}", EXIT_USAGE)
        out.add((a, b) if a < b else (b, a))
    return out
def parse_obj_filter(raw_json, raw_csv):
    if raw_json is not None:
        try: data = json.loads(raw_json)
        except json.JSONDecodeError as exc: raise GateError("INVALID_INPUT", f"Invalid object filter JSON: {exc}", EXIT_USAGE) from exc
        if not isinstance(data, list) or not all(isinstance(x, str) and x.strip() for x in data): raise GateError("INVALID_INPUT", "Object filter JSON must be a list of strings", EXIT_USAGE)
        return set(data)
    return {x.strip() for x in str(raw_csv).split(",") if x.strip()} if raw_csv is not None else None
def write_report_atomic(report_path, payload):
    abs_path, parent = os.path.abspath(report_path), os.path.dirname(os.path.abspath(report_path))
    os.makedirs(parent, exist_ok=True); fd, tmp_path = tempfile.mkstemp(prefix=".bvh-report-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh: json.dump(payload, fh, ensure_ascii=False, separators=(",", ":")); fh.flush(); os.fsync(fh.fileno())
        os.replace(tmp_path, abs_path)
    except Exception:
        if os.path.exists(tmp_path): os.unlink(tmp_path)
        raise
def _check_contained(cand, real_root, strict, label):
    real = os.path.realpath(cand)
    try: inside = os.path.commonpath([real, real_root]) == real_root
    except ValueError: inside = False
    if not inside: raise GateError("PATH_ESCAPE", f"{label} escapes allowedRoot", EXIT_RUNTIME)
    if not os.path.lexists(cand): return None
    if (os.path.islink(cand) and not os.path.exists(cand)) or (strict and (os.lstat(cand).st_nlink > 1 or os.lstat(real).st_nlink > 1)): raise GateError("PATH_ESCAPE", f"{label} symlink or hardlink rejected", EXIT_RUNTIME)
    if not os.path.isfile(real): raise GateError("INVALID_INPUT", f"{label} is not a regular file", EXIT_USAGE)
    return real
def _check_gltf_uris(input_path, real_root=None):
    is_glb = os.path.splitext(input_path)[1].lower() == ".glb"; base = os.path.realpath(os.path.dirname(os.path.abspath(input_path))); bound = real_root or base
    try:
        with open(input_path, "rb" if is_glb else "r", **({} if is_glb else {"encoding": "utf-8"})) as fh:
            if not is_glb: doc = json.load(fh)
            else:
                size, hdr = os.fstat(fh.fileno()).st_size, fh.read(20); m, v, tot, cl, ct = struct.unpack("<5I", hdr) if len(hdr) == 20 else (0, 0, 0, 0, 0)
                if size < 20 or m != 0x46546C67 or v != 2 or tot != size or ct != 0x4E4F534A or not (0 < cl <= min(tot - 20, 16 * 1024 * 1024)): raise GateError("INVALID_INPUT", "Invalid GLB header or JSON chunk", EXIT_USAGE)
                raw = fh.read(cl); doc = json.loads(raw.decode("utf-8")) if len(raw) == cl else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc: raise GateError("INVALID_INPUT", f"Invalid glTF JSON: {exc}", EXIT_USAGE) from exc
    if not isinstance(doc, dict): raise GateError("INVALID_INPUT", "glTF root must be an object", EXIT_USAGE)
    for key in ("buffers", "images"):
        if (arr := doc.get(key)) is None: continue
        if not isinstance(arr, list): raise GateError("INVALID_INPUT", f"glTF {key} must be an array", EXIT_USAGE)
        for item in arr:
            if not isinstance(item, dict): raise GateError("INVALID_INPUT", f"Invalid glTF {key} entry", EXIT_USAGE)
            if (uri := item.get("uri")) is None: continue
            if not isinstance(uri, str) or not uri: raise GateError("INVALID_INPUT", f"Invalid glTF {key} uri", EXIT_USAGE)
            if uri.lower().startswith("data:"):
                if "\x00" in uri: raise GateError("PATH_ESCAPE", "NUL in glTF data URI", EXIT_RUNTIME)
            else:
                dec = urllib.parse.unquote(uri); tr = dec.strip()
                if "\x00" in dec or "\\" in uri or "\\" in dec or SCHEME_RE.match(uri) or SCHEME_RE.match(dec) or SCHEME_RE.match(tr) or os.path.isabs(uri) or os.path.isabs(dec) or dec.startswith("/") or tr.startswith("/") or ".." in dec.replace("\\", "/").split("/") or ".." in tr.replace("\\", "/").split("/"): raise GateError("PATH_ESCAPE", f"Unsafe glTF {key} uri", EXIT_RUNTIME)
                _check_contained(os.path.join(base, dec), bound, real_root is not None, f"glTF {key} uri")
def _check_blend_sandbox(input_path, real_root, post=False):
    bbase = os.path.dirname(input_path)
    def resolve_fp(raw_fp, bdir, lib=None):
        if not isinstance(raw_fp, str) or not raw_fp.strip() or "\x00" in raw_fp: raise GateError("PATH_ESCAPE", "Unsafe external path", EXIT_RUNTIME)
        if raw_fp.startswith("//"):
            rel = raw_fp[2:].replace("\\", "/")
            if rel.startswith("/") or re.match(r"^[a-zA-Z]:", rel): raise GateError("PATH_ESCAPE", "Unsafe relative path", EXIT_RUNTIME)
            return os.path.normpath(os.path.join(os.path.dirname(os.path.realpath(bpy.path.abspath(lib.filepath, library=getattr(lib, "parent", None)))) if lib else bdir, rel))
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]+:", raw_fp) or (os.name != "nt" and re.match(r"^[a-zA-Z]:", raw_fp)): raise GateError("PATH_ESCAPE", "Unsafe external scheme", EXIT_RUNTIME)
        return os.path.abspath(bpy.path.abspath(raw_fp, start=bdir, library=lib))
    if post:
        for lib in bpy.data.libraries: _check_contained(resolve_fp(lib.filepath, bbase, getattr(lib, "parent", None)), real_root, True, "blend library")
        for db, lbl in [*((i, "external image") for i in bpy.data.images if not getattr(i, "packed_file", None) and getattr(i, "source", "") not in ("GENERATED", "VIEWER")), *((c, "external cache_file") for c in bpy.data.cache_files)]:
            if (fp := getattr(db, "filepath", "")) and fp != "<builtin>": _check_contained(resolve_fp(fp, bbase, getattr(db, "library", None)), real_root, True, lbl)
        return
    queue, seen = [input_path], {os.path.realpath(input_path)}
    while queue:
        cur = queue.pop(0)
        try:
            with bpy.data.libraries.load(cur, link=False) as (df, _dt): libs = [getattr(x, "filepath", x) for x in df.libraries]
        except (OSError, RuntimeError) as exc: raise GateError("INVALID_INPUT", f"Cannot inspect .blend: {exc}", EXIT_USAGE) from exc
        for fp in libs:
            if (real_lib := _check_contained(resolve_fp(fp, os.path.dirname(cur)), real_root, True, "blend library")) and real_lib not in seen:
                if len(seen) >= 64: raise GateError("INVALID_INPUT", "Too many linked .blend libraries", EXIT_USAGE)
                seen.add(real_lib); queue.append(real_lib)
def load_input(input_path, real_root=None):
    if not os.path.isfile(input_path): raise GateError("MISSING_INPUT", f"Input file not found: {input_path}", EXIT_RUNTIME)
    ext = os.path.splitext(input_path)[1].lower()
    if ext not in ALLOWED_EXTS: raise GateError("INVALID_INPUT", f"Unsupported input extension: {ext}", EXIT_USAGE)
    if ext in (".gltf", ".glb"): _check_gltf_uris(input_path, real_root)
    elif ext == ".blend" and real_root is not None: _check_blend_sandbox(input_path, real_root)
    if ext == ".blend": bpy.ops.wm.open_mainfile(filepath=input_path, load_ui=False)
    else: bpy.ops.wm.read_factory_settings(use_empty=True); (bpy.ops.import_scene.gltf if ext in (".glb", ".gltf") else bpy.ops.wm.obj_import)(filepath=input_path)
    if real_root is not None: _check_blend_sandbox(input_path, real_root, post=True)
def extract_frame_meshes(scene, depsgraph, inc, exc, frame):
    items = []
    for obj in sorted(scene.objects, key=lambda o: o.name):
        if obj.type != "MESH" or obj.hide_viewport or (inc is not None and obj.name not in inc) or (exc is not None and obj.name in exc): continue
        eval_obj = obj.evaluated_get(depsgraph); mesh = eval_obj.to_mesh()
        try:
            mesh.calc_loop_triangles()
            if not mesh.loop_triangles: continue
            mw, verts = eval_obj.matrix_world, []
            for v in mesh.vertices:
                w = mw @ v.co; co = (float(w.x), float(w.y), float(w.z))
                if not all(math.isfinite(c) for c in co): raise GateError("NON_FINITE_VERTEX", f"Non-finite vertex in {obj.name} at frame {frame}", EXIT_FAIL)
                verts.append(co)
            items.append({"name": obj.name, "verts": verts, "tris": [tuple(lt.vertices) for lt in mesh.loop_triangles], "min": [min(c[k] for c in verts) for k in range(3)], "max": [max(c[k] for c in verts) for k in range(3)], "bvh": None})
        finally: eval_obj.to_mesh_clear()
    return items
def _coplanar_overlap(ta, tb, na, nb, tol):
    if na.dot(nb) <= 0.0: return False
    drop = max(range(3), key=lambda k: abs(na[k])); ax0, ax1 = (k for k in range(3) if k != drop)
    pa, pb = [(p[ax0], p[ax1]) for p in ta], [(p[ax0], p[ax1]) for p in tb]
    def c2(o, a, b): return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    if c2(pa[0], pa[1], pa[2]) < 0.0: pa = [pa[0], pa[2], pa[1]]
    if c2(pb[0], pb[1], pb[2]) < 0.0: pb = [pb[0], pb[2], pb[1]]
    def pin(pt, tr): return all(c2(tr[i], tr[(i + 1) % 3], pt) > max(tol * 1e-6, 1e-10) for i in range(3))
    def xseg(a0, a1, b0, b1): return c2(a0, a1, b0) * c2(a0, a1, b1) < -1e-12 and c2(b0, b1, a0) * c2(b0, b1, a1) < -1e-12
    ca, cb = (sum(p[0] for p in pa) / 3.0, sum(p[1] for p in pa) / 3.0), (sum(p[0] for p in pb) / 3.0, sum(p[1] for p in pb) / 3.0)
    return pin(ca, pb) or pin(cb, pa) or any(pin(p, pb) for p in pa) or any(pin(p, pa) for p in pb) or any(xseg(pa[i], pa[(i + 1) % 3], pb[j], pb[(j + 1) % 3]) for i in range(3) for j in range(3))
def _edges_cross_tri(ta, da, tb, nb, tol):
    if not (min(da) < -tol and max(da) > tol): return 0
    pts = [ta[k] for k in range(3) if abs(da[k]) <= tol] + [ta[i] + (ta[(i + 1) % 3] - ta[i]) * (da[i] / (da[i] - da[(i + 1) % 3])) for i in range(3) if (da[i] < -tol and da[(i + 1) % 3] > tol) or (da[i] > tol and da[(i + 1) % 3] < -tol)]
    if len(pts) < 2: return 0
    q0, q1, t0, t1, eh = pts[0], pts[1], 0.0, 1.0, []
    for k in range(3):
        e = tb[(k + 1) % 3] - tb[k]; el = e.length
        if el <= 1e-12: return 0
        in_n = nb.cross(e) / el; h0, h1 = (q0 - tb[k]).dot(in_n), (q1 - tb[k]).dot(in_n); eh.append((h0, h1)); dh = h1 - h0
        if abs(dh) <= 1e-15:
            if h0 < -tol: return 0
        elif dh > 0.0: t0 = max(t0, (-tol - h0) / dh)
        else: t1 = min(t1, (-tol - h0) / dh)
        if t0 > t1 + 1e-12: return 0
    tm = min(1.0, max(0.0, 0.5 * (t0 + t1))); hm = min(h0 + tm * (h1 - h0) for h0, h1 in eh)
    return 2 if hm > tol else (1 if hm >= -tol else 0)
def _spans_plane(m, tk, p0, n, tol):
    if not tk: return False
    if "et" not in m:
        et, vt = {}, {}
        for ti, t in enumerate(m["tris"]):
            for k in range(3): u, v = t[k], t[(k + 1) % 3]; et.setdefault((u, v) if u < v else (v, u), []).append(ti); vt.setdefault(u, []).append(ti)
        m["et"], m["vt"] = et, vt
    ds = [(Vector(m["verts"][k]) - p0).dot(n) for ti in (m["et"].get(tk, ()) if len(tk) == 2 else (m["vt"].get(tk[0], ()) if len(tk) == 1 else ())) for k in m["tris"][ti]]
    return any(d > tol for d in ds) and any(d < -tol for d in ds)
def _pair_intersections(a, b, tol):
    cnt = 0
    for ia, ib in a["bvh"].overlap(b["bvh"]):
        ta, tb = [Vector(a["verts"][k]) for k in a["tris"][ia]], [Vector(b["verts"][k]) for k in b["tris"][ib]]
        na, nb = (ta[1] - ta[0]).cross(ta[2] - ta[0]), (tb[1] - tb[0]).cross(tb[2] - tb[0])
        if na.length <= 1e-12 or nb.length <= 1e-12: continue
        na.normalize(); nb.normalize(); da, db = [(p - tb[0]).dot(nb) for p in ta], [(p - ta[0]).dot(na) for p in tb]
        if max(abs(x) for x in da) <= tol and max(abs(x) for x in db) <= tol:
            if _coplanar_overlap(ta, tb, na, nb, tol): cnt += 1
            continue
        rab, rba = _edges_cross_tri(ta, da, tb, nb, tol), _edges_cross_tri(tb, db, ta, na, tol)
        if rab == 2 or rba == 2 or (rab >= 1 and rba >= 1) or (rab == 1 and _spans_plane(b, tuple(sorted(b["tris"][ib][k] for k in range(3) if abs(db[k]) <= tol)), ta[0], na, tol)) or (rba == 1 and _spans_plane(a, tuple(sorted(a["tris"][ia][k] for k in range(3) if abs(da[k]) <= tol)), tb[0], nb, tol)): cnt += 1
    return cnt
def _ray_odd(bvh, pt, d):
    orig, hits, last = pt, 0, None
    for _ in range(64):
        loc = bvh.ray_cast(orig, d)[0]
        if loc is None: break
        if last is None or (loc - last).length > 1e-6: hits += 1
        last, orig = loc, loc + d * 1e-5
    return hits % 2 == 1
def _pt_inside(bvh, pt, tol): return (d := bvh.find_nearest(pt)[3]) is not None and d > tol and sum(1 for dp, dm in RAY_PAIRS if _ray_odd(bvh, pt, dp) and _ray_odd(bvh, pt, dm)) >= 2
def _is_contained(src, dst_bvh, tol):
    vs, ts, inset = src["verts"], src["tris"], max(tol * 2.0, 1e-4)
    if any(_pt_inside(dst_bvh, Vector(v), tol) for v in vs[::max(1, len(vs) // 64)]): return True
    for t in ts[::max(1, len(ts) // 64)]:
        v0, v1, v2 = Vector(vs[t[0]]), Vector(vs[t[1]]), Vector(vs[t[2]]); fc, n = (v0 + v1 + v2) / 3.0, (v1 - v0).cross(v2 - v0)
        if _pt_inside(dst_bvh, fc, tol) or (n.length > 1e-12 and _pt_inside(src["bvh"], fc - n.normalized() * inset, tol) and _pt_inside(dst_bvh, fc - n.normalized() * inset, tol)): return True
    return False
def audit(opts):
    real_root = None
    if opts["allowed_root"] is not None:
        if not opts["allowed_root"].strip() or "\x00" in opts["allowed_root"] or not os.path.isdir(opts["allowed_root"]): raise GateError("INVALID_INPUT", "Invalid --allowed-root", EXIT_USAGE)
        real_root = os.path.realpath(opts["allowed_root"]); _check_contained(opts["input"], real_root, True, "inputPath")
    load_input(opts["input"], real_root); scene = bpy.context.scene
    frames, ignore_pairs = parse_frames(opts["frames"], scene.frame_current, opts["max_frames"]), parse_ignore_pairs(opts["ignore_pairs"])
    inc, exc, eps = parse_obj_filter(opts["include_objects_json"], opts["include_objects"]), parse_obj_filter(opts["exclude_objects_json"], opts["exclude_objects"]), opts["epsilon"]
    tol, frame_reports, hit_pairs, total_checked, total_ignored, total_hits = max(eps, 1e-6), [], [], 0, 0, 0
    worst_frame, worst_frame_hits, worst_pair, min_objs = frames[0], -1, None, math.inf
    for frame in frames:
        scene.frame_set(frame); meshes = extract_frame_meshes(scene, bpy.context.evaluated_depsgraph_get(), inc, exc, frame); n = len(meshes)
        if n == 0: raise GateError("EMPTY_SCENE", f"No mesh objects at frame {frame}", EXIT_FAIL)
        if n < 2 and not opts["allow_single_object"]: raise GateError("INSUFFICIENT_OBJECTS", f"Only {n} mesh object at frame {frame}", EXIT_FAIL)
        min_objs, f_chk, f_ign, f_hit = min(min_objs, n), 0, 0, 0
        for i in range(n):
            for j in range(i + 1, n):
                a, b = meshes[i], meshes[j]; key = (a["name"], b["name"]) if a["name"] < b["name"] else (b["name"], a["name"])
                if key in ignore_pairs: f_ign += 1; continue
                f_chk += 1
                if not all(a["max"][k] + tol >= b["min"][k] and b["max"][k] + tol >= a["min"][k] for k in range(3)): continue
                if a["bvh"] is None: a["bvh"] = BVHTree.FromPolygons(a["verts"], a["tris"], epsilon=0.0)
                if b["bvh"] is None: b["bvh"] = BVHTree.FromPolygons(b["verts"], b["tris"], epsilon=0.0)
                cnt = _pair_intersections(a, b, tol); containment = cnt == 0 and (_is_contained(a, b["bvh"], tol) or _is_contained(b, a["bvh"], tol))
                if containment: cnt = 1
                if cnt > 0:
                    entry = {"a": key[0], "b": key[1], "frame": frame, "intersections": cnt, **({"containment": True} if containment else {})}; hit_pairs.append(entry); f_hit += cnt
                    if worst_pair is None or cnt > worst_pair["intersections"]: worst_pair = entry
        total_checked += f_chk; total_ignored += f_ign; total_hits += f_hit
        if f_hit > worst_frame_hits: worst_frame_hits, worst_frame = f_hit, frame
        frame_reports.append({"frame": frame, "object_count": n, "checked_pairs": f_chk, "ignored_pairs_matched": f_ign, "intersections": f_hit})
    passed = total_hits <= opts["max_intersections"]
    return {"schema_version": SCHEMA_VERSION, "ok": passed, "code": "OK" if passed else "INTERPENETRATION_DETECTED", "blender_version": bpy.app.version_string, "epsilon": eps, "max_intersections": opts["max_intersections"], "allow_single_object": opts["allow_single_object"], "frame_count": len(frame_reports), "object_count": int(min_objs), "checked_pairs": total_checked, "ignored_pairs_matched": total_ignored, "total_intersections": total_hits, "worst_frame": worst_frame, "worst_pair": worst_pair, "frames": frame_reports, "pairs": hit_pairs}, (EXIT_OK if passed else EXIT_FAIL)
def main():
    report_path = None
    try: opts = parse_args(sys.argv); report_path = opts["report"]; report, code = audit(opts); write_report_atomic(report_path, report); sys.exit(code)
    except GateError as exc:
        if report_path:
            try: write_report_atomic(report_path, {"schema_version": SCHEMA_VERSION, "ok": False, "code": exc.code, "message": str(exc), "frame_count": 0, "object_count": 0, "checked_pairs": 0, "ignored_pairs_matched": 0, "total_intersections": 0, "worst_frame": 0, "worst_pair": None, "frames": [], "pairs": []})
            except OSError as wexc: sys.stderr.write(f"[REPORT_WRITE_FAILED] {wexc}\n")
        sys.stderr.write(f"[{exc.code}] {exc}\n"); sys.exit(exc.exit_code)
    except Exception as exc: sys.stderr.write(f"[BLENDER_FAILED] {exc}\n"); sys.exit(EXIT_RUNTIME)
if __name__ == "__main__": main()
