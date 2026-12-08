# A job's clips read from copies no larger than they're drawn (docs/cloud-render.feature CR36): `raea render --keys`
# says the largest each clip is drawn over the piece (its box as drawn, transforms and a framed take's punch-in
# applied, in output px), and a clip much larger than that is read from a copy at that size, kept on the farm's volume
# by the source's hash and the size, so it's made once across every job. The picture can't lose detail: no copy is
# smaller than the largest the page draws the clip, and none is made for a clip whose size wasn't known for a frame.
#
#   plan(drawn, work, run)       [(path, source, w, h, copy)]: the clips worth a copy (at most AT of the width)
#   use(plans, make, log)        each copy made where missing (in parallel, `make` on containers with no GPU), then
#                                the job's link pointed at it
#
# A 1080x1920 cut from 4K landscape footage needs most of each clip (a 9:16 crop of 2160 rows into 1920, and punch-ins
# above 1): its master render gets no copies. A half-size draft (--scale 0.5) reads six of its seven clips from copies
# at 27-59% of the width.

import json
import os

AT = 0.75  # a copy at most this much of the source's width (56% of its pixels), or none: below that it's barely worth it
CRF = 12  # visually lossless (libx264 medium): the page scales the copy, so any loss would show only at 1:1
EVEN = lambda v: max(2, int(v + 1.999) // 2 * 2)  # noqa: E731 - up to an even number of px (yuv420p)


def probe(path, run):
    c, o, _ = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,color_space:stream_side_data=rotation",
                   "-of", "json", path])
    try:
        s = json.loads(o)["streams"][0]
    except Exception:
        return None
    rot = any(abs(int(d.get("rotation", 0))) in (90, 270) for d in s.get("side_data_list") or [])
    return int(s["width"]), int(s["height"]), s.get("color_space") or "", rot


def source_id(path):
    """The file's content id: a link into the farm's cache is named for its hash; anything else is hashed here"""
    real = os.path.realpath(path)
    name = os.path.basename(real)
    if os.path.islink(path) and len(name) == 64 and all(c in "0123456789abcdef" for c in name):
        return name
    import hashlib
    h = hashlib.sha256()
    with open(real, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def plan(drawn, work, run, store):
    """The clips worth reading from a copy: [(path in the job, its source, copy w, copy h, copy path, matrix)]"""
    out = []
    for rel, size in (drawn or {}).items():
        path = os.path.join(work, rel)
        if not size or not os.path.isfile(path) or not os.path.realpath(path).startswith("/"):
            continue
        p = probe(path, run)
        if not p or p[3]:  # (a rotated clip's drawn size is in its turned frame: left as it is)
            continue
        w, h, matrix, _ = p
        need = max(size[0] / w, size[1] / h)
        if need > AT:
            continue
        cw, ch = EVEN(w * need), EVEN(h * need)
        ext = os.path.splitext(rel)[1].lower() or ".mp4"
        # untagged HD is read as BT.709 (io/ffmpeg's decoder, as Apple and browsers read it): the copy is tagged so,
        # or a copy under 720 lines would be read as BT.601 and shift its colours
        matrix = matrix if matrix in ("bt709", "bt470bg", "smpte170m", "bt2020nc") else ("bt709" if h >= 720 else "smpte170m")
        out.append((path, os.path.realpath(path), cw, ch, os.path.join(store, f"{source_id(path)}-{cw}x{ch}{ext}"), matrix))
    return out


def command(src, dest, w, h, matrix):
    """ffmpeg making one copy: scaled with lanczos in the source's own matrix, every frame at its own time, the sound copied"""
    tag = {"bt709": "bt709", "bt470bg": "bt470bg", "smpte170m": "smpte170m", "bt2020nc": "bt2020nc"}[matrix]
    return ["ffmpeg", "-v", "error", "-y", "-i", src, "-map", "0:v:0", "-map", "0:a?", "-vf",
            f"scale={w}:{h}:flags=lanczos:in_color_matrix={tag if tag != 'bt2020nc' else 'bt2020'}:out_color_matrix={tag if tag != 'bt2020nc' else 'bt2020'}",
            "-fps_mode", "passthrough", "-c:v", "libx264", "-preset", "medium", "-crf", str(CRF), "-pix_fmt", "yuv420p",
            "-colorspace", tag, "-c:a", "copy", "-movflags", "+faststart", "-f", "mov" if dest.endswith(".mov") else "mp4", dest]


def use(plans, make, log, reload=lambda: None):
    """Each copy made where it isn't kept yet (`make`: a function's starmap over (src, dest, w, h, matrix)), then each
    clip's link in the job pointed at its copy. Returns the number of clips swapped."""
    todo = [(src, copy, w, h, m) for _, src, w, h, copy, m in plans if not os.path.exists(copy)]
    made = 0
    if todo:
        for r in make(todo):
            if isinstance(r, Exception) or (r or {}).get("code"):
                log(f"raea farm: a clip's copy wasn't made, so it's read whole: {r if isinstance(r, Exception) else r.get('out', '')}"[:400])
            else:
                made += 1
        reload()
    used = 0
    for path, src, w, h, copy, _ in plans:
        if os.path.exists(copy):
            tmp = f"{path}.proxy-link"
            os.symlink(copy, tmp)
            os.replace(tmp, path)
            keep_faces(path, copy)
            used += 1
    if plans:
        log(f"raea farm: {used} clips read from copies at the size they're drawn ({made} made now, {used - made if used >= made else 0} kept from before)")
    return used


def keep_faces(path, copy):
    """A framed take's face track (TAKE.faces.json, made from the original by the keys pass) stamped for the copy, so
    the page frames on the original's faces and doesn't find them again in the copy (runtime/page/src/faces.rs reads a
    track only when its stamp is the take's own size and time)"""
    side = os.path.splitext(path)[0] + ".faces.json"
    if not os.path.exists(side):
        return
    try:
        with open(side) as f:
            t = json.load(f)
        st = os.stat(copy)
        t["take"] = {"bytes": st.st_size, "modified": int(st.st_mtime)}
        with open(side, "w") as f:
            f.write(json.dumps(t) + "\n")
    except Exception:
        pass
