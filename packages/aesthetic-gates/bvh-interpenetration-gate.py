# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""Clean-room headless Blender BVH multi-object interpenetration gate."""

import json, math, os, sys, tempfile
import bpy
from mathutils.bvhtree import BVHTree

SCHEMA_VERSION = "beiming.bvh-interpenetration-gate.v1"
EXIT_OK, EXIT_USAGE, EXIT_RUNTIME, EXIT_FAIL = 0, 2, 3, 4
ALLOWED_EXTS = {".blend", ".glb", ".gltf", ".obj"}
MAX_FRAMES = 1000
VALUE_FLAGS = {"--input", "--report", "--frames", "--ignore-pairs", "--max-intersections", "--epsilon", "--include-objects", "--exclude-objects"}


class GateError(Exception):
    def __init__(self, code, message, exit_code=EXIT_RUNTIME):
        super().__init__(message); self.code, self.exit_code = code, exit_code

def parse_args(argv):
    opts = {"input": None, "report": None, "frames": None, "ignore_pairs": "[]", "max_intersections": 0, "epsilon": 0.0, "include_objects": None, "exclude_objects": None, "allow_single_object": False}
    raw = argv[argv.index("--") + 1:] if "--" in argv else argv[1:]
    i = 0
    while i < len(raw):
        arg = raw[i]
        if arg == "--allow-single-object": opts["allow_single_object"] = True; i += 1; continue
        if arg not in VALUE_FLAGS or i + 1 >= len(raw): raise GateError("INVALID_INPUT", f"Unknown or incomplete flag: {arg}", EXIT_USAGE)
        opts[arg[2:].replace("-", "_")] = raw[i + 1]; i += 2
    if not opts["input"] or not opts["report"]: raise GateError("INVALID_INPUT", "--input and --report are required", EXIT_USAGE)
    try: opts["max_intersections"], opts["epsilon"] = int(opts["max_intersections"]), float(opts["epsilon"])
    except ValueError as exc: raise GateError("INVALID_INPUT", f"Invalid numeric option: {exc}", EXIT_USAGE) from exc
    if opts["max_intersections"] < 0 or not math.isfinite(opts["epsilon"]) or opts["epsilon"] < 0.0:
        raise GateError("INVALID_INPUT", "max_intersections and epsilon must be finite and >= 0", EXIT_USAGE)
    return opts

def parse_frames(spec, default_frame):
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
    if not (1 <= len(frames) <= MAX_FRAMES): raise GateError("INVALID_INPUT", f"Frame count must be in [1, {MAX_FRAMES}]", EXIT_USAGE)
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

def parse_csv_set(raw):
    return {x.strip() for x in str(raw).split(",") if x.strip()} if raw and str(raw).strip() else None

def write_report_atomic(report_path, payload):
    abs_path = os.path.abspath(report_path)
    parent = os.path.dirname(abs_path)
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

def audit(opts):
    load_input(opts["input"])
    scene = bpy.context.scene
    frames, ignore_pairs = parse_frames(opts["frames"], scene.frame_current), parse_ignore_pairs(opts["ignore_pairs"])
    inc, exc, eps = parse_csv_set(opts["include_objects"]), parse_csv_set(opts["exclude_objects"]), opts["epsilon"]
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
                if not aabb_overlap(a, b, eps): continue
                if a["bvh"] is None: a["bvh"] = BVHTree.FromPolygons(a["verts"], a["tris"], epsilon=eps)
                if b["bvh"] is None: b["bvh"] = BVHTree.FromPolygons(b["verts"], b["tris"], epsilon=eps)
                cnt = len(a["bvh"].overlap(b["bvh"]))
                if cnt > 0:
                    entry = {"a": key[0], "b": key[1], "frame": frame, "intersections": cnt}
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
            except Exception: pass
        sys.stderr.write(f"[{exc.code}] {exc}\n"); sys.exit(exc.exit_code)
    except Exception as exc:
        sys.stderr.write(f"[BLENDER_FAILED] {exc}\n"); sys.exit(EXIT_RUNTIME)

if __name__ == "__main__":
    main()
