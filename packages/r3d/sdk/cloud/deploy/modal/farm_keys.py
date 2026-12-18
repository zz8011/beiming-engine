# A video's runs kept by what their frames draw (docs/cloud-render.feature CR30): `raea render --keys` says each frame's
# key with nothing drawn, and a run a job drew is kept on the farm's volume under its frames' keys. The next job of the
# piece draws only the frames no kept run holds: a caption edited in one shot draws that shot's runs again, a change
# to the sound alone draws none (the sound is made again and joined to the kept pictures).
#
#   read(...)                the piece's keys, read on the coordinator's CPU: None when this raea has no --keys
#   base(...)                what a kept run is only good under: the raea that drew it, the render's arguments, the
#                            picture's size and rate, and every file in the job that isn't sound, by its content
#   cover(store, keys)       (hits, gaps): the kept runs whose frames' keys are the piece's at the same frames, and
#                            the stretches of frames left to draw
#   put(store, keys, ...)    a run just drawn, kept
#
# A key names files, it doesn't read them, and a frame's picture hangs on the page's styles and the engine too: all of
# that is in `base`, so a changed clip, font, stylesheet or raea starts a store of its own. Pieces with 3D in them
# aren't kept (a frame's picture can hang on the frames before it: physics, particles, a path tracer's light).

import hashlib
import json
import os
import re
import shutil
import time

SOUND = set("mp3 wav aiff aif flac m4a ogg opus caf".split())
# the piece's code (the keys hold what of it reaches the picture), and what a job leaves behind. A .json the code
# imports is code too (a caption's words reach the page as text); one it doesn't is a file something may read by path
CODE = set("tsx ts jsx js mjs".split())
SKIP = CODE | set("md lock log".split())
IMPORT = re.compile(r"""(?:from|import|require\()\s*["']([^"']+\.json)["']""")
KEEP_DAYS = 14
NAME = re.compile(r"(\d+)-(\d+)-([0-9a-f]{32})\.mp4")


def read(args, work, run, env, path):
    """{length, width, height, fps, has3d, keys, sounds} and the seconds it took, or (None, s) when raea didn't say"""
    code, _, s = run(["raea", *args, "--keys", path, "-o", "/tmp/keys.mp4"], cwd=work, env=env)
    try:
        k = json.load(open(path)) if not code else None
    except Exception:
        k = None
    return (k if k and len(k.get("keys") or []) == k.get("length") else None), s


def files(work):
    """Every file of the job a picture could hang on that the keys don't hold, as [path, content]: a link into the
    farm's cache by the hash it's named for, anything else by its own."""
    out, seen, imported = [], [], set()
    for dirpath, dirs, names in os.walk(work):
        dirs[:] = [d for d in dirs if d not in ("out", "node_modules", ".git", ".raea")]
        for n in names:
            p = os.path.join(dirpath, n)
            ext = n.rsplit(".", 1)[-1].lower() if "." in n else ""
            if ext in CODE and os.path.isfile(p):
                with open(p, errors="replace") as f:
                    imported |= {os.path.normpath(os.path.join(dirpath, m)) for m in IMPORT.findall(f.read())}
            seen.append((p, ext))
    for p, ext in seen:
        if True:
            if ext in SOUND or ext in SKIP or not os.path.isfile(p) or (ext == "json" and os.path.normpath(p) in imported):
                continue
            real = os.path.realpath(p)
            oid = os.path.basename(real)
            if not (os.path.islink(p) and len(oid) == 64):
                h = hashlib.sha256()
                with open(p, "rb") as f:
                    for b in iter(lambda: f.read(1 << 20), b""):
                        h.update(b)
                oid = h.hexdigest()
            out.append([os.path.relpath(p, work), oid])
    return sorted(out)


def base(raea, args, k, work):
    said = json.dumps([raea, args, k["width"], k["height"], k["fps"], k["length"], files(work)])
    return hashlib.sha256(said.encode()).hexdigest()[:32]


def of(keys, first, n):
    return hashlib.sha256("\n".join(keys[first : first + n]).encode()).hexdigest()[:32]


def cover(store, keys):
    """The kept runs that hold this piece's frames, longest first where two overlap, and the frames left."""
    kept = []
    for name in os.listdir(store) if os.path.isdir(store) else []:
        m = NAME.fullmatch(name)
        if m and int(m[1]) + int(m[2]) <= len(keys) and of(keys, int(m[1]), int(m[2])) == m[3]:
            kept.append((int(m[1]), int(m[2]), os.path.join(store, name)))
    hits, taken = [], [False] * len(keys)
    for first, n, path in sorted(kept, key=lambda r: (-r[1], r[0])):
        if not any(taken[first : first + n]):
            taken[first : first + n] = [True] * n
            hits.append((first, n, path))
    gaps, f = [], 0
    while f < len(keys):
        if taken[f]:
            f += 1
            continue
        e = f
        while e + 1 < len(keys) and not taken[e + 1]:
            e += 1
        gaps.append((f, e))
        f = e + 1
    return sorted(hits), gaps


def take(hits, frames_dir):
    """The kept runs into the job's frames, as its own runs lie there; each one's manifest, as a run's result"""
    os.makedirs(frames_dir, exist_ok=True)
    got = []
    for first, n, path in hits:
        shutil.copyfile(path, f"{frames_dir}/run-{first:05d}.mp4")
        os.utime(path)
        try:
            m = json.load(open(path[:-4] + ".json"))
        except Exception:
            m = None
        got.append({"code": 0, "first": first, "frames": n, "manifest": m, "kept": True})
    return got


def put(store, keys, results, frames_dir):
    """The runs a job drew, kept under their frames' keys; stores no job has touched in KEEP_DAYS go."""
    os.makedirs(store, exist_ok=True)
    for r in results:
        src = f"{frames_dir}/run-{r.get('first', 0):05d}.mp4"
        if r.get("code") or r.get("kept") or not r.get("frames") or not os.path.exists(src):
            continue
        to = f"{store}/{r['first']}-{r['frames']}-{of(keys, r['first'], r['frames'])}"
        shutil.copyfile(src, to + ".part")
        os.replace(to + ".part", to + ".mp4")
        with open(to + ".json", "w") as f:
            json.dump(r.get("manifest"), f)
    os.utime(store)
    root, old = os.path.dirname(store), time.time() - KEEP_DAYS * 86400
    for d in os.listdir(root):
        p = os.path.join(root, d)
        if p != store and os.path.isdir(p) and os.stat(p).st_mtime < old:
            shutil.rmtree(p, ignore_errors=True)


def spans(gaps, n0, parts):
    """The frames left after the timed run's first n0 (of the first gap), as (first, last) stretches, and each one's
    share of `parts` runs by its length (one at least)."""
    rest = [(a + (n0 if i == 0 else 0), b) for i, (a, b) in enumerate(gaps)]
    rest = [(a, b) for a, b in rest if a <= b]
    left = sum(b - a + 1 for a, b in rest)
    return [(a, b, max(1, round(parts * (b - a + 1) / left))) for a, b in rest]
