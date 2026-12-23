# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""Clean-room headless Blender BVH multi-object interpenetration gate (geometry engine & CLI)."""

import importlib.util
import json
import math
import os
import sys
import tempfile

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

_SBX_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bvh-sandbox.py")
_SPEC = importlib.util.spec_from_file_location("beiming_bvh_sandbox", _SBX_PATH)
if _SPEC is None or _SPEC.loader is None:
    raise RuntimeError(f"Cannot load bvh-sandbox module from {_SBX_PATH}")
_SBX = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_SBX)

GateError = _SBX.GateError
EXIT_OK, EXIT_USAGE, EXIT_RUNTIME, EXIT_FAIL = _SBX.EXIT_OK, _SBX.EXIT_USAGE, _SBX.EXIT_RUNTIME, _SBX.EXIT_FAIL
SCHEMA_VERSION, MAX_FRAMES = "beiming.bvh-interpenetration-gate.v1", 1000
VALUE_FLAGS = frozenset(
    "--input --report --frames --ignore-pairs --max-intersections --max-frames --epsilon "
    "--include-objects --exclude-objects --include-objects-json --exclude-objects-json --allowed-root".split()
)
_RAY_DIRS = ((0.577, 0.412, 0.705), (0.313, 0.819, -0.481), (-0.742, 0.289, 0.605))
RAY_PAIRS = [(d, -d) for d in (Vector(v).normalized() for v in _RAY_DIRS)]
_RPT_ZERO = dict.fromkeys(
    "frame_count object_count checked_pairs ignored_pairs_matched total_intersections worst_frame".split(), 0
)


def _make_report(ok, code, extra):
    base = {**_RPT_ZERO, "schema_version": SCHEMA_VERSION, "ok": ok, "code": code}
    return {**base, "worst_pair": None, "frames": [], "pairs": [], **extra}


def parse_args(argv):
    opts = {f[2:].replace("-", "_"): None for f in VALUE_FLAGS}
    opts.update(ignore_pairs="[]", max_intersections=0, max_frames=MAX_FRAMES, epsilon=0.0, allow_single_object=False)
    raw, i = (argv[argv.index("--") + 1 :] if "--" in argv else argv[1:]), 0
    while i < len(raw):
        arg = raw[i]
        if arg == "--allow-single-object":
            opts["allow_single_object"], i = True, i + 1
        elif arg in VALUE_FLAGS and i + 1 < len(raw):
            opts[arg[2:].replace("-", "_")], i = raw[i + 1], i + 2
        else:
            raise GateError("INVALID_INPUT", f"Unknown or incomplete flag: {arg}", EXIT_USAGE)
    if not opts["input"] or not opts["report"]:
        raise GateError("INVALID_INPUT", "--input and --report are required", EXIT_USAGE)
    try:
        mi, mf, ep = int(opts["max_intersections"]), int(opts["max_frames"]), float(opts["epsilon"])
    except ValueError as exc:
        raise GateError("INVALID_INPUT", f"Invalid numeric option: {exc}", EXIT_USAGE) from exc
    if mi < 0 or not (1 <= mf <= MAX_FRAMES) or not math.isfinite(ep) or ep < 0.0:
        raise GateError("INVALID_INPUT", "Invalid numeric bounds", EXIT_USAGE)
    opts.update(max_intersections=mi, max_frames=mf, epsilon=ep)
    return opts


def parse_frames(spec, default_frame, max_frames=MAX_FRAMES):
    if not (text := "" if spec is None else str(spec).strip()):
        return [int(default_frame)]
    try:
        if ":" in text:
            p = [int(x) for x in text.split(":")]
            s, e, st = p[0], p[1], (p[2] if len(p) == 3 else 1)
            if len(p) not in (2, 3) or st <= 0 or s > e:
                raise ValueError("range")
            frames = list(range(s, e + 1, st))
        else:
            toks = text.split(",")
            frames = [int(t.strip()) for t in toks if t.strip() != ""]
            if len(frames) != len(toks):
                raise ValueError("empty")
    except ValueError as exc:
        raise GateError("INVALID_INPUT", f"Invalid frames spec: {text}", EXIT_USAGE) from exc
    if not (1 <= len(frames) <= max_frames):
        raise GateError("INVALID_INPUT", f"Frame count must be in [1, {max_frames}]", EXIT_USAGE)
    return frames


def _json_list(raw_json, label):
    try:
        data = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise GateError("INVALID_INPUT", f"Invalid {label} JSON: {exc}", EXIT_USAGE) from exc
    if not isinstance(data, list):
        raise GateError("INVALID_INPUT", f"{label} must be a JSON array", EXIT_USAGE)
    return data


def parse_ignore_pairs(raw_json):
    out = set()
    for pair in _json_list(raw_json, "--ignore-pairs"):
        if not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(x, str) and x.strip() for x in pair):
            raise GateError("INVALID_INPUT", "Each ignore pair must be [nameA, nameB]", EXIT_USAGE)
        a, b = pair[0].strip(), pair[1].strip()
        if a == b:
            raise GateError("INVALID_INPUT", f"Self ignore pair not allowed: {a}", EXIT_USAGE)
        out.add((a, b) if a < b else (b, a))
    return out


def parse_obj_filter(raw_json, raw_csv):
    if raw_json is not None:
        data = _json_list(raw_json, "object filter")
        if not all(isinstance(x, str) and x.strip() for x in data):
            raise GateError("INVALID_INPUT", "Object filter JSON must be a list of strings", EXIT_USAGE)
        return set(data)
    return {x.strip() for x in str(raw_csv).split(",") if x.strip()} if raw_csv is not None else None


def write_report_atomic(report_path, payload):
    parent = os.path.dirname(abs_path := os.path.abspath(report_path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".bvh-report-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, abs_path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def extract_frame_meshes(scene, depsgraph, inc, exc, frame):
    items = []
    for obj in sorted(scene.objects, key=lambda o: o.name):
        nm = obj.name
        if obj.type != "MESH" or obj.hide_viewport or (inc is not None and nm not in inc) or nm in (exc or ()):
            continue
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        try:
            mesh.calc_loop_triangles()
            if not mesh.loop_triangles:
                continue
            verts = [tuple(float(c) for c in (eval_obj.matrix_world @ v.co)) for v in mesh.vertices]
            if any(not math.isfinite(c) for co in verts for c in co):
                raise GateError("NON_FINITE_VERTEX", f"Non-finite vertex in {obj.name} at frame {frame}", EXIT_FAIL)
            tris = [tuple(lt.vertices) for lt in mesh.loop_triangles]
            lo, hi = [min(c[k] for c in verts) for k in range(3)], [max(c[k] for c in verts) for k in range(3)]
            items.append({"name": obj.name, "verts": verts, "tris": tris, "min": lo, "max": hi, "bvh": None})
        finally:
            eval_obj.to_mesh_clear()
    return items


def _coplanar_overlap(a, ia, ta, na, b, ib, tb, nb, tol):
    def solid(m, other, pt, n):
        hit = m["bvh"].ray_cast(pt - n * max(tol * 2.0, 1e-5), -n)[0]
        step = min(max(tol * 2.0, 1e-4), (hit - pt).length * 0.5) if hit is not None else 0.0
        pin = pt - n * step
        ok_m = step > tol and _pt_in(m["bvh"], pin, tol) and not _pt_in(m["bvh"], pt + n * step, tol)
        return ok_m and (other is None or not _pt_in(other["bvh"], pin, tol))

    ax0, ax1 = (k for k in range(3) if k != max(range(3), key=lambda k: abs(na[k])))
    c2 = lambda o, u, v: (u[ax0] - o[ax0]) * (v[ax1] - o[ax1]) - (u[ax1] - o[ax1]) * (v[ax0] - o[ax0])  # noqa: E731
    poly, pb = list(ta), [tb[0], tb[2], tb[1]] if c2(*tb) < 0.0 else list(tb)
    for i in range(3):
        e0, e1, nxt = pb[i], pb[(i + 1) % 3], []
        for j, p1 in enumerate(poly):
            p0, d0, d1 = poly[j - 1], c2(e0, e1, poly[j - 1]), c2(e0, e1, p1)
            if (d0 < 0.0 <= d1) or (d1 < 0.0 <= d0):
                nxt.append(p0.lerp(p1, d0 / (d0 - d1)))
            if d1 >= 0.0:
                nxt.append(p1)
        if len(poly := nxt) < 3:
            return False
    if abs(sum(c2(poly[0], poly[k], poly[k + 1]) for k in range(1, len(poly) - 1))) <= max(tol * 2e-6, 2e-10):
        return False
    ca, cb = _mesh_topo(a)[2], _mesh_topo(b)[2]
    if na.dot(nb) > -0.999 or not (ca or cb):
        return True
    ov = sum(poly, Vector()) / len(poly)
    if ca and cb:
        return not (solid(a, b, ov, na) and solid(b, a, ov, nb))
    s, o, io, ts, ns = (a, b, ib, ta, na) if ca else (b, a, ia, tb, nb)
    adj = {k for v in o["tris"][io] for ti in _mesh_topo(o)[1][v] for k in o["tris"][ti]}
    return not (solid(s, None, ov, ns) and all((Vector(o["verts"][k]) - ts[0]).dot(ns) >= -tol for k in adj))


def _edges_cross_tri(ta, da, tb, nb, tol):
    if not (min(da) < -tol and max(da) > tol):
        return 0
    pts = [ta[k] for k in range(3) if abs(da[k]) <= tol] + [
        ta[i] + (ta[(i + 1) % 3] - ta[i]) * (da[i] / (da[i] - da[(i + 1) % 3]))
        for i in range(3)
        if (da[i] < -tol and da[(i + 1) % 3] > tol) or (da[i] > tol and da[(i + 1) % 3] < -tol)
    ]
    if len(pts) < 2:
        return 0
    q0, q1, t0, t1, eh = pts[0], pts[1], 0.0, 1.0, []
    for k in range(3):
        edge = tb[(k + 1) % 3] - tb[k]
        if edge.length <= 1e-12:
            return 0
        in_n = nb.cross(edge) / edge.length
        h0, h1 = (q0 - tb[k]).dot(in_n), (q1 - tb[k]).dot(in_n)
        eh.append((h0, h1))
        dh = h1 - h0
        if abs(dh) <= 1e-15:
            if h0 < -tol:
                return 0
        elif dh > 0.0:
            t0 = max(t0, (-tol - h0) / dh)
        else:
            t1 = min(t1, (-tol - h0) / dh)
        if t0 > t1 + 1e-12:
            return 0
    tm = min(1.0, max(0.0, 0.5 * (t0 + t1)))
    hm = min(h0 + tm * (h1 - h0) for h0, h1 in eh)
    return 2 if hm > tol else (1 if hm >= -tol else 0)


def _mesh_topo(m):
    if "et" not in m:
        et, vt = {}, {}
        for ti, tri in enumerate(m["tris"]):
            for k in range(3):
                u, v = tri[k], tri[(k + 1) % 3]
                et.setdefault((u, v) if u < v else (v, u), []).append(ti)
                vt.setdefault(u, []).append(ti)
        m["et"], m["vt"], m["closed"] = et, vt, bool(et) and all(len(ts) >= 2 for ts in et.values())
    return m["et"], m["vt"], m["closed"]


def _spans_plane(m, tk, p0, n, tol):
    et, vt, _ = _mesh_topo(m)
    tris = et.get(tk, ()) if len(tk) == 2 else (vt.get(tk[0], ()) if len(tk) == 1 else ())
    ds = [(Vector(m["verts"][k]) - p0).dot(n) for ti in tris for k in m["tris"][ti]]
    return any(d > tol for d in ds) and any(d < -tol for d in ds)


def _pair_intersections(a, b, tol):
    pairs, cnt = set(a["bvh"].overlap(b["bvh"])), 0
    src, dst, swap = (a, b, False) if len(a["tris"]) <= len(b["tris"]) else (b, a, True)
    dlo, dhi = dst["min"], dst["max"]
    for idx, tri in enumerate(src["tris"]):
        pts = [Vector(src["verts"][k]) for k in tri]
        if all(max(p[k] for p in pts) + tol >= dlo[k] and min(p[k] for p in pts) - tol <= dhi[k] for k in range(3)):
            fc = (pts[0] + pts[1] + pts[2]) / 3.0
            rad = max((p - fc).length for p in pts) + tol
            pairs.update((h[2], idx) if swap else (idx, h[2]) for h in dst["bvh"].find_nearest_range(fc, rad))
    for ia, ib in pairs:
        ta, tb = [Vector(a["verts"][k]) for k in a["tris"][ia]], [Vector(b["verts"][k]) for k in b["tris"][ib]]
        na, nb = (ta[1] - ta[0]).cross(ta[2] - ta[0]), (tb[1] - tb[0]).cross(tb[2] - tb[0])
        if na.length <= 1e-12 or nb.length <= 1e-12:
            continue
        na, nb = na.normalized(), nb.normalized()
        da, db = [(p - tb[0]).dot(nb) for p in ta], [(p - ta[0]).dot(na) for p in tb]
        if max(abs(x) for x in da) <= tol and max(abs(x) for x in db) <= tol:
            cnt += int(_coplanar_overlap(a, ia, ta, na, b, ib, tb, nb, tol))
            continue
        rab, rba = _edges_cross_tri(ta, da, tb, nb, tol), _edges_cross_tri(tb, db, ta, na, tol)
        tk_b = tuple(sorted(b["tris"][ib][k] for k in range(3) if abs(db[k]) <= tol))
        tk_a = tuple(sorted(a["tris"][ia][k] for k in range(3) if abs(da[k]) <= tol))
        cnt += int(
            rab == 2
            or rba == 2
            or (rab >= 1 and rba >= 1)
            or (rab == 1 and _spans_plane(b, tk_b, ta[0], na, tol))
            or (rba == 1 and _spans_plane(a, tk_a, tb[0], nb, tol))
        )
    return cnt


def _pt_in(bvh, pt, tol):
    def ray_odd(d):
        orig, hits, last = pt, 0, None
        for _ in range(64):
            if (loc := bvh.ray_cast(orig, d)[0]) is None:
                break
            hits += last is None or (loc - last).length > 1e-6
            last, orig = loc, loc + d * 1e-5
        return hits % 2 == 1

    dist = bvh.find_nearest(pt)[3]
    return dist is not None and dist > tol and sum(1 for dp, dm in RAY_PAIRS if ray_odd(dp) and ray_odd(dm)) >= 2


def _is_contained(src, dst_bvh, tol):
    vs, ts, inset = src["verts"], src["tris"], max(tol * 2.0, 1e-4)
    if any(_pt_in(dst_bvh, Vector(v), tol) for v in vs[:: max(1, len(vs) // 64)]):
        return True
    for tri in ts[:: max(1, len(ts) // 64)]:
        v0, v1, v2 = Vector(vs[tri[0]]), Vector(vs[tri[1]]), Vector(vs[tri[2]])
        fc, norm = (v0 + v1 + v2) / 3.0, (v1 - v0).cross(v2 - v0)
        probe = fc - norm.normalized() * inset if norm.length > 1e-12 else None
        if _pt_in(dst_bvh, fc, tol) or (probe and _pt_in(src["bvh"], probe, tol) and _pt_in(dst_bvh, probe, tol)):
            return True
    return False


def audit(opts):
    real_root = _SBX.resolve_allowed_root(opts["allowed_root"], opts["input"])
    with tempfile.TemporaryDirectory(prefix="beiming-bvh-obj-") as tmp_dir:
        scene = _SBX.load_input(opts["input"], real_root, tmp_dir)
    frames = parse_frames(opts["frames"], scene.frame_current, opts["max_frames"])
    ignore_pairs = parse_ignore_pairs(opts["ignore_pairs"])
    inc = parse_obj_filter(opts["include_objects_json"], opts["include_objects"])
    exc = parse_obj_filter(opts["exclude_objects_json"], opts["exclude_objects"])
    eps, tol = opts["epsilon"], max(opts["epsilon"], 1e-6)
    frame_reports, hit_pairs, total_checked, total_ignored, total_hits = [], [], 0, 0, 0
    worst_frame, worst_frame_hits, worst_pair, min_objs = frames[0], -1, None, math.inf
    f_keys = ("frame", "object_count", "checked_pairs", "ignored_pairs_matched", "intersections")
    for frame in frames:
        scene.frame_set(frame)
        meshes = extract_frame_meshes(scene, bpy.context.evaluated_depsgraph_get(), inc, exc, frame)
        if (n := len(meshes)) == 0:
            raise GateError("EMPTY_SCENE", f"No mesh objects at frame {frame}", EXIT_FAIL)
        if n < 2 and not opts["allow_single_object"]:
            raise GateError("INSUFFICIENT_OBJECTS", f"Only {n} mesh object at frame {frame}", EXIT_FAIL)
        min_objs, f_chk, f_ign, f_hit = min(min_objs, n), 0, 0, 0
        for i in range(n):
            for j in range(i + 1, n):
                a, b = meshes[i], meshes[j]
                key = (a["name"], b["name"]) if a["name"] < b["name"] else (b["name"], a["name"])
                if key in ignore_pairs:
                    f_ign += 1
                    continue
                f_chk += 1
                if not all(a["max"][k] + tol >= b["min"][k] and b["max"][k] + tol >= a["min"][k] for k in range(3)):
                    continue
                a["bvh"] = a["bvh"] or BVHTree.FromPolygons(a["verts"], a["tris"], epsilon=0.0)
                b["bvh"] = b["bvh"] or BVHTree.FromPolygons(b["verts"], b["tris"], epsilon=0.0)
                cnt = _pair_intersections(a, b, tol)
                cont = cnt == 0 and (_is_contained(a, b["bvh"], tol) or _is_contained(b, a["bvh"], tol))
                if (cnt := cnt or int(cont)) > 0:
                    entry = {"a": key[0], "b": key[1], "frame": frame, "intersections": cnt}
                    if cont:
                        entry["containment"] = True
                    hit_pairs.append(entry)
                    f_hit += cnt
                    if worst_pair is None or cnt > worst_pair["intersections"]:
                        worst_pair = entry
        total_checked, total_ignored, total_hits = total_checked + f_chk, total_ignored + f_ign, total_hits + f_hit
        if f_hit > worst_frame_hits:
            worst_frame_hits, worst_frame = f_hit, frame
        frame_reports.append(dict(zip(f_keys, (frame, n, f_chk, f_ign, f_hit))))
    passed = total_hits <= opts["max_intersections"]
    r_keys = (
        "blender_version epsilon max_intersections allow_single_object frame_count object_count "
        "checked_pairs ignored_pairs_matched total_intersections worst_frame worst_pair frames pairs"
    ).split()
    v1 = (bpy.app.version_string, eps, opts["max_intersections"], opts["allow_single_object"], len(frame_reports))
    v2 = (int(min_objs), total_checked, total_ignored, total_hits, worst_frame, worst_pair, frame_reports, hit_pairs)
    code = "OK" if passed else "INTERPENETRATION_DETECTED"
    return _make_report(passed, code, dict(zip(r_keys, v1 + v2))), (EXIT_OK if passed else EXIT_FAIL)


def main():
    report_path = None
    try:
        report_path = (opts := parse_args(sys.argv))["report"]
        report, code = audit(opts)
        write_report_atomic(report_path, report)
        sys.exit(code)
    except GateError as exc:
        if report_path:
            try:
                write_report_atomic(report_path, _make_report(False, exc.code, {"message": str(exc)}))
            except OSError as wexc:
                sys.stderr.write(f"[REPORT_WRITE_FAILED] {wexc}\n")
        sys.stderr.write(f"[{exc.code}] {exc}\n")
        sys.exit(exc.exit_code)
    except Exception as exc:
        sys.stderr.write(f"[BLENDER_FAILED] {exc}\n")
        sys.exit(EXIT_RUNTIME)


if __name__ == "__main__":
    main()
