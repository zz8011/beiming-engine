# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""Clean-room headless Blender BVH multi-object interpenetration gate."""

import json, math, os, sys, tempfile
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import intersect_line_plane
SCHEMA_VERSION, EXIT_OK, EXIT_USAGE, EXIT_RUNTIME, EXIT_FAIL, MAX_FRAMES = "beiming.bvh-interpenetration-gate.v1", 0, 2, 3, 4, 1000
ALLOWED_EXTS = {".blend", ".glb", ".gltf", ".obj"}
VALUE_FLAGS = {"--input", "--report", "--frames", "--ignore-pairs", "--max-intersections", "--max-frames", "--epsilon", "--include-objects", "--exclude-objects", "--include-objects-json", "--exclude-objects-json"}
RAY_DIRS = [s * Vector(v).normalized() for v in ((0.819152, 0.371391, 0.436947), (-0.316228, 0.894427, 0.316228), (0.267261, -0.534522, 0.801784)) for s in (1.0, -1.0)]
class GateError(Exception):
    def __init__(self, code, message, exit_code=EXIT_RUNTIME): super().__init__(message); self.code, self.exit_code = code, exit_code
def parse_args(argv):
    opts = {"input": None, "report": None, "frames": None, "ignore_pairs": "[]", "max_intersections": 0, "max_frames": MAX_FRAMES, "epsilon": 0.0, "include_objects": None, "exclude_objects": None, "include_objects_json": None, "exclude_objects_json": None, "allow_single_object": False}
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
            parts = text.split(":")
            if len(parts) not in (2, 3): raise ValueError("range")
            start, end, step = int(parts[0]), int(parts[1]), (int(parts[2]) if len(parts) == 3 else 1)
            if step <= 0 or start > end: raise ValueError("bounds")
            frames = list(range(start, end + 1, step))
        else:
            raw_toks = text.split(",")
            frames = [int(t.strip()) for t in raw_toks if t.strip() != ""]
            if len(frames) != len(raw_toks): raise ValueError("empty token")
    except ValueError as exc: raise GateError("INVALID_INPUT", f"Invalid frames spec: {text}", EXIT_USAGE) from exc
    if not (1 <= len(frames) <= max_frames): raise GateError("INVALID_INPUT", f"Frame count must be in [1, {max_frames}]", EXIT_USAGE)
    return frames
def parse_ignore_pairs(raw_json):
    try: data = json.loads(raw_json)
    except json.JSONDecodeError as exc: raise GateError("INVALID_INPUT", f"Invalid --ignore-pairs JSON: {exc}", EXIT_USAGE) from exc
    if not isinstance(data, list): raise GateError("INVALID_INPUT", "--ignore-pairs must be a JSON array", EXIT_USAGE)
    out = set()
    for pair in data:
        if not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(x, str) and x.strip() for x in pair):
            raise GateError("INVALID_INPUT", "Each ignore pair must be [nameA, nameB]", EXIT_USAGE)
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
    return {x.strip() for x in str(raw_csv).split(",") if x.strip()} if raw_csv and str(raw_csv).strip() else None
def write_report_atomic(report_path, payload):
    abs_path, parent = os.path.abspath(report_path), os.path.dirname(os.path.abspath(report_path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".bvh-report-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":")); fh.flush(); os.fsync(fh.fileno())
        os.replace(tmp_path, abs_path)
    except Exception:
        if os.path.exists(tmp_path): os.unlink(tmp_path)
        raise
def load_input(input_path):
    if not os.path.isfile(input_path): raise GateError("MISSING_INPUT", f"Input file not found: {input_path}", EXIT_RUNTIME)
    ext = os.path.splitext(input_path)[1].lower()
    if ext not in ALLOWED_EXTS: raise GateError("INVALID_INPUT", f"Unsupported input extension: {ext}", EXIT_USAGE)
    if ext == ".blend": bpy.ops.wm.open_mainfile(filepath=input_path, load_ui=False)
    else:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        (bpy.ops.import_scene.gltf if ext in (".glb", ".gltf") else bpy.ops.wm.obj_import)(filepath=input_path)
def extract_frame_meshes(scene, depsgraph, inc, exc, frame):
    items = []
    for obj in sorted(scene.objects, key=lambda o: o.name):
        if obj.type != "MESH" or obj.hide_viewport or (inc is not None and obj.name not in inc) or (exc is not None and obj.name in exc): continue
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        try:
            mesh.calc_loop_triangles()
            if not mesh.loop_triangles: continue
            mw, verts, bmin, bmax = eval_obj.matrix_world, [], [math.inf] * 3, [-math.inf] * 3
            for v in mesh.vertices:
                w = mw @ v.co
                co = (float(w.x), float(w.y), float(w.z))
                if not all(math.isfinite(c) for c in co): raise GateError("NON_FINITE_VERTEX", f"Non-finite vertex in {obj.name} at frame {frame}", EXIT_FAIL)
                verts.append(co)
                for k in range(3):
                    if co[k] < bmin[k]: bmin[k] = co[k]
                    if co[k] > bmax[k]: bmax[k] = co[k]
            items.append({"name": obj.name, "verts": verts, "tris": [tuple(lt.vertices) for lt in mesh.loop_triangles], "min": bmin, "max": bmax, "bvh": None})
        finally:
            eval_obj.to_mesh_clear()
    return items

def aabb_overlap(a, b, eps):
    return all(a["max"][k] + eps >= b["min"][k] and b["max"][k] + eps >= a["min"][k] for k in range(3))

def _edges_cross_tri(edges_a, tb, tol):
    n = (tb[1] - tb[0]).cross(tb[2] - tb[0])
    if n.length <= 1e-12: return False
    n.normalize()
    for p0, p1 in edges_a:
        d0, d1 = (p0 - tb[0]).dot(n), (p1 - tb[0]).dot(n)
        if d0 * d1 < 0.0 and min(abs(d0), abs(d1)) > tol:
            hit = intersect_line_plane(p0, p1, tb[0], n)
            if hit is not None and all(((tb[(k + 1) % 3] - tb[k]).cross(hit - tb[k])).dot(n) > tol * (tb[(k + 1) % 3] - tb[k]).length for k in range(3)):
                return True
    return False
def _strict_tri_overlap(a, ia, b, ib, tol):
    ta, tb = [Vector(a["verts"][k]) for k in a["tris"][ia]], [Vector(b["verts"][k]) for k in b["tris"][ib]]
    return _edges_cross_tri(((ta[0], ta[1]), (ta[1], ta[2]), (ta[2], ta[0])), tb, tol) or _edges_cross_tri(((tb[0], tb[1]), (tb[1], tb[2]), (tb[2], tb[0])), ta, tol)
def _ray_odd(bvh, pt, d):
    orig, hits, last = pt, 0, None
    for _ in range(64):
        loc = bvh.ray_cast(orig, d)[0]
        if loc is None: break
        if last is None or (loc - last).length > 1e-6: hits += 1
        last, orig = loc, loc + d * 1e-5
    return hits % 2 == 1
def _is_contained(src, dst_bvh, tol):
    vs, ts = src["verts"], src["tris"]
    fpts = [(Vector(vs[t[0]]) + Vector(vs[t[1]]) + Vector(vs[t[2]])) / 3.0 for t in ts[::max(1, len(ts) // 24)]]
    pts = [sum((Vector(v) for v in vs), Vector()) / len(vs)] + fpts + [Vector(v) for v in vs[::max(1, len(vs) // 16)]]
    return any((dist := dst_bvh.find_nearest(pt)[3]) is not None and dist > tol and all(_ray_odd(dst_bvh, pt, d) for d in RAY_DIRS) for pt in pts)

def audit(opts):
    load_input(opts["input"])
    scene = bpy.context.scene
    frames, ignore_pairs = parse_frames(opts["frames"], scene.frame_current, opts["max_frames"]), parse_ignore_pairs(opts["ignore_pairs"])
    inc, exc, eps = parse_obj_filter(opts["include_objects_json"], opts["include_objects"]), parse_obj_filter(opts["exclude_objects_json"], opts["exclude_objects"]), opts["epsilon"]
    tol = max(eps, 1e-6)
    frame_reports, hit_pairs = [], []
    total_checked = total_ignored = total_hits = 0
    worst_frame, worst_frame_hits, worst_pair, min_objs = frames[0], -1, None, math.inf
    for frame in frames:
        scene.frame_set(frame)
        meshes = extract_frame_meshes(scene, bpy.context.evaluated_depsgraph_get(), inc, exc, frame)
        n = len(meshes)
        if n == 0: raise GateError("EMPTY_SCENE", f"No mesh objects at frame {frame}", EXIT_FAIL)
        if n < 2 and not opts["allow_single_object"]: raise GateError("INSUFFICIENT_OBJECTS", f"Only {n} mesh object at frame {frame}", EXIT_FAIL)
        min_objs, f_chk, f_ign, f_hit = min(min_objs, n), 0, 0, 0
        for i in range(n):
            for j in range(i + 1, n):
                a, b = meshes[i], meshes[j]
                key = (a["name"], b["name"]) if a["name"] < b["name"] else (b["name"], a["name"])
                if key in ignore_pairs: f_ign += 1; continue
                f_chk += 1
                if not aabb_overlap(a, b, tol): continue
                if a["bvh"] is None: a["bvh"] = BVHTree.FromPolygons(a["verts"], a["tris"], epsilon=0.0)
                if b["bvh"] is None: b["bvh"] = BVHTree.FromPolygons(b["verts"], b["tris"], epsilon=0.0)
                cnt = sum(1 for ia, ib in a["bvh"].overlap(b["bvh"]) if _strict_tri_overlap(a, ia, b, ib, tol))
                containment = cnt == 0 and (_is_contained(a, b["bvh"], tol) or _is_contained(b, a["bvh"], tol))
                if containment: cnt = 1
                if cnt > 0:
                    entry = {"a": key[0], "b": key[1], "frame": frame, "intersections": cnt, **({"containment": True} if containment else {})}
                    hit_pairs.append(entry); f_hit += cnt
                    if worst_pair is None or cnt > worst_pair["intersections"]: worst_pair = entry
        total_checked += f_chk; total_ignored += f_ign; total_hits += f_hit
        if f_hit > worst_frame_hits: worst_frame_hits, worst_frame = f_hit, frame
        frame_reports.append({"frame": frame, "object_count": n, "checked_pairs": f_chk, "ignored_pairs_matched": f_ign, "intersections": f_hit})
    passed = total_hits <= opts["max_intersections"]
    return {
        "schema_version": SCHEMA_VERSION, "ok": passed, "code": "OK" if passed else "INTERPENETRATION_DETECTED",
        "blender_version": bpy.app.version_string, "epsilon": eps, "max_intersections": opts["max_intersections"],
        "allow_single_object": opts["allow_single_object"], "frame_count": len(frame_reports), "object_count": int(min_objs),
        "checked_pairs": total_checked, "ignored_pairs_matched": total_ignored, "total_intersections": total_hits,
        "worst_frame": worst_frame, "worst_pair": worst_pair, "frames": frame_reports, "pairs": hit_pairs,
    }, (EXIT_OK if passed else EXIT_FAIL)
def main():
    report_path = None
    try:
        opts = parse_args(sys.argv); report_path = opts["report"]
        report, code = audit(opts); write_report_atomic(report_path, report); sys.exit(code)
    except GateError as exc:
        if report_path:
            payload = {"schema_version": SCHEMA_VERSION, "ok": False, "code": exc.code, "message": str(exc), "frame_count": 0, "object_count": 0, "checked_pairs": 0, "ignored_pairs_matched": 0, "total_intersections": 0, "worst_frame": 0, "worst_pair": None, "frames": [], "pairs": []}
            try: write_report_atomic(report_path, payload)
            except OSError as wexc: sys.stderr.write(f"[REPORT_WRITE_FAILED] {wexc}\n")
        sys.stderr.write(f"[{exc.code}] {exc}\n"); sys.exit(exc.exit_code)
    except Exception as exc: sys.stderr.write(f"[BLENDER_FAILED] {exc}\n"); sys.exit(EXIT_RUNTIME)
if __name__ == "__main__": main()
