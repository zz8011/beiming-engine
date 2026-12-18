# How the farm (farm.py) splits a job: which kind of job it is, how many GPUs a render is worth, the runs of frames
# each one takes, what it will cost, and the encode at the end. No Modal here, so test/farm_plan.py runs it on a laptop
# with stand-in GPUs.

import json
import math
import os
import re
import shutil
import threading

import farm_keys
import farm_proxy
import time

import prices

VIDEO = (".mp4", ".mov")
COMPOSITION = re.compile(r"\.(tsx|ts|jsx|js|mjs)$")
# frames rendered on the first GPU after frame 0, to time a frame before the rest go out
FIRST = 8
# a GPU's start (container, raea or Blender, the scene) kept to at most this share of what it does
SHARE = 0.2


def split_out(args):
    """The arguments without -o OUT, and OUT."""
    if "-o" not in args:
        return list(args), None
    i = args.index("-o")
    return args[:i] + args[i + 2 :], args[i + 1] if i + 1 < len(args) else None


def drop_flag(args, flag):
    """The arguments without FLAG VALUE, and VALUE (None when it isn't there)."""
    if flag not in args:
        return list(args), None
    i = args.index(flag)
    return args[:i] + args[i + 2 :], args[i + 1] if i + 1 < len(args) else None


def splittable(args):
    """A `raea render` of a composition to a video or a folder, every frame: the farm can split it."""
    if not args or args[0] != "render" or any(a in args for a in ("--frame", "--at", "--review", "--bundle", "--audio")):
        return False
    rest, out = split_out(args)
    return out is not None and (out.endswith(VIDEO) or not os.path.splitext(out)[1]) and any(COMPOSITION.search(a) for a in rest[1:])


# how often a job's log says it's still waiting on a GPU run: from outside, a run queued behind the workspace's GPU
# limit and one still drawing look the same, and a silent wait read as a stall (11-30: StreetTalk's agents said "stalled
# before frame 0" while another app held all 10 of the workspace's GPUs)
WAIT_SAY_S = 30


def waited(fn, log, *a, **kw):
    """fn.remote(*a, **kw), saying in the log every WAIT_SAY_S that it has no answer yet."""
    if not hasattr(fn, "spawn"):
        return fn.remote(*a, **kw)
    try:
        import modal.exception as me
        timeouts = (TimeoutError, me.TimeoutError)
    except Exception:
        timeouts = (TimeoutError,)
    call = fn.spawn(*a, **kw)
    t = time.time()
    while True:
        try:
            return call.get(timeout=WAIT_SAY_S)
        except timeouts as e:
            # Modal's FunctionTimeoutError is a TimeoutError too: the run itself ran out of time, so it goes up as
            # .remote() raised it, not waited on again (it would answer the same at once, forever)
            if type(e).__name__ == "FunctionTimeoutError":
                raise
            log(f"raea farm: waiting {time.time() - t:.0f} s for a GPU run to answer (queued while the workspace's GPUs are busy, or still drawing)")


def gpus_for(frames, frame_s, start_s, most):
    """The GPUs worth starting for `frames` frames of `frame_s` each, when each one first spends `start_s`: the most that
    keep each one's start at most SHARE of its time, never more than `most`."""
    if frames <= 0:
        return 0
    if frame_s <= 0:
        return min(most, frames)
    worth = start_s * (1 - SHARE) / SHARE  # the work (s) that makes a start worth it
    k = math.floor(frames * frame_s / worth + 1e-9) if worth > 0 else frames
    return max(1, min(most, frames, k))


# a GPU takes up to this many parts of a long job, one after another from the job's queue, so a slow card (an L4 among
# L40Ss) ends up drawing fewer frames instead of holding up the job
PARTS = 4
# containers with no GPU are all the same machine, so a queue only evens out frames that cost more in one stretch than
# another: 2 parts each. At 4 an 894-frame ad went out as 32 parts of 28 frames, each paying about 5 s to start
# (raea, the composition, each clip read on from its last keyframe) for 10 s of frames (11-30)
CPU_PARTS = 2
# A video with no 3D (its keys say so) is planned for the time it takes, not the containers' seconds (12-03, Shane: "no
# workflow should take more than 20 minutes"): its runs go out at once, with no timed first run before them (that run
# and its wait were 15-25 s of every render), each run at least FLAT_PART frames, on as many containers as the job may
# have. A 1080x1920 ad cut drew 0.46-0.69 s a frame on a container with no GPU (11-30, 12-03), which FLAT_FRAME_S plans
# the bill by.
FLAT_PART = 24
FLAT_FRAME_S = 0.6
# a run still out once this share of a job's runs are in, and after HEDGE_AFTER times the slowest finished one (or
# HEDGE_MIN_S more than it), is sent again to another container, and the first answer is kept (12-03: one of 21 runs took
# 81 s where the others took 11-15, and the whole render waited on it)
HEDGE_SHARE = 0.7
HEDGE_AFTER = 1.5
HEDGE_MIN_S = 8.0
# a video part's start is never planned at less than this (s): the timed run's own start is measured on a warm
# container with the clips' first frames, and came out at 2.8-3.6 s where the parts after it paid about 5
PART_START = 5.0


def parts_per_gpu(frames, k, frame_s, start_s, most=PARTS):
    """How many parts each of `k` containers takes from the queue: the most (up to `most`) that keep a part's own start
    (start_s, more than a warm one needs) at most SHARE of the part. Above 1 only when the limit capped `k`."""
    if k <= 0 or frame_s <= 0:
        return 1
    least = start_s * (1 - SHARE) / SHARE / frame_s  # the frames a part needs for its start to be worth it
    m = 1
    while m < most and frames / (k * (m + 1)) >= least:
        m += 1
    return m


def runs(first, last, k, warm=0):
    """Frames first..last (inclusive) as `k` contiguous runs, each led by `warm` frames to drop (a renderer's history,
    Solari's light, settling): [(frames to render, the first one kept)]."""
    n = last - first + 1
    k = max(1, min(k, n))
    out, at = [], first
    for i in range(k):
        size = n // k + (1 if i < n % k else 0)
        lead = max(0, at - warm)
        out.append((list(range(lead, at + size)), at))
        at += size
    return out


# What a GPU container reserves beside its GPU, billed whether used or not; a run that takes more is billed for what
# it takes (Modal has no limit set here), so these are floors, not caps. raea's were 4 cores and 16 GiB until 11-29,
# when a 1080p cut measured 1.4 cores busy and 2.7 GB (the job's last line says each job's); Blender's is unmeasured.
# "cpu" is a container with no GPU (farm.py's raea_cpu_run), for a video with no 3D in it: on 60 frames of a 1080x1920
# ad cut from 4K footage a T4 container took 11.1 s with 2.5 cores busy and 8 cores alone took 13.9 s with 4.7 busy
# (11-30), the same picture at SSIM 0.9999, for about half the price a frame.
RESERVED = {"raea": (2, 8), "blender": (4, 16), "cpu": (4, 8)}
CPU = "CPU"  # a container with no GPU, as a run's kind


def price(kind, seconds, cpu=None, memory_gib=None, busy=0.0):
    """What `seconds` of a container of `kind` cost: its GPU, its memory, and the cores it reserves or, when it kept
    more than that busy, those (Modal bills a container's use above what it reserves)."""
    c, g = RESERVED["cpu" if kind == CPU else "raea"]
    return prices.cost(kind, cpu=max(cpu or c, busy or 0), memory_gib=memory_gib or g, seconds=seconds)


SCALEDOWN = 2  # s a GPU container stays up after its last run (farm.py), billed
BOOT = 3  # s a container is billed before its Python starts: the bench's cold starts on T4, L40S, RTX PRO 6000 (3-4 s)


class Bill:
    """What Modal bills for a job's GPU containers: each one's life from its boot (or the job's start, for one an
    earlier job left up) to its last run's end, plus BOOT and SCALEDOWN, at its kind's price with what `job` ("raea", "blender") reserves."""

    def __init__(self, job="raea"):
        self.t0, self.tasks, self.cores, self.peak_mb, self.cpu, self.gib = time.time(), {}, 0.0, 0, *RESERVED[job]

    def add(self, r):
        if isinstance(r, dict) and r.get("task"):
            b, e = max(r["boot"], self.t0), r["end"]
            k, b0, e0, c0 = self.tasks.get(r["task"], (r.get("kind"), b, e, 0.0))
            # a container's cores: its busiest run's, an upper bound on what it's billed above its reservation
            self.tasks[r["task"]] = (k or r.get("kind"), min(b, b0), max(e, e0), max(c0, r.get("cores") or 0))
            self.cores, self.peak_mb = max(self.cores, r.get("cores") or 0), max(self.peak_mb, r.get("peak_mb") or 0)
        return r

    def usd(self):
        return sum(price(k or "L4", e - b + BOOT + SCALEDOWN, *((None, None) if k == CPU else (self.cpu, self.gib)), busy=c) for k, b, e, c in self.tasks.values())

    def line(self):
        up = [(k or "L4", e - b + BOOT + SCALEDOWN) for k, b, e, _ in self.tasks.values()]
        # the busiest run's cores and biggest process, against what a GPU container reserves (farm.py on())
        used = f"; at most {self.cores:.1f} of {self.cpu} cores busy and {self.peak_mb / 1024:.1f} of {self.gib} GB in one process" if self.cores else ""
        flat = sum(1 for k, _ in up if k == CPU)
        # the containers by what they are: a job with no 3D has one GPU container (frame 0's) and the rest with none
        what = f"{len(up)} GPU containers" if not flat else f"{len(up) - flat} GPU and {flat} CPU containers"
        return f"raea farm: billed about ${self.usd():.3f}: {what} up {sum(s for _, s in up):.0f} s in all{used}"


def encode(frames_dir, out, fps, sound, run, start=0, frames=None):
    """The frames as OUT (H.264, high quality), with the sound when there is one; `frames` of them from `start`."""
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(fps), "-start_number", str(start), "-i", f"{frames_dir}/frame-%05d.png"]
    if frames:
        cmd += ["-frames:v", str(frames)]
    if sound and os.path.exists(sound) and os.path.getsize(sound) > 44:
        cmd += ["-i", sound, "-c:a", "aac", "-b:a", "256k", "-shortest"]
    cmd += ["-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out]
    return run(cmd)


def join(frames_dir, out, sound, run, seconds=None):
    """The runs' H.264 videos (run-FIRST.mp4) as OUT, one after another without encoding again, with the sound, cut at
    `seconds` (the piece's length). Only the runs' video tracks are read: each run has an AAC track too, whose encoder
    delay (1024 samples) moved the joined video 21 ms after the sound, and -shortest then ended it 2 frames early
    (the 894-frame ad came back as 892 on every farm render before 11-30, the live farm's included)."""
    runs_ = sorted(n for n in os.listdir(frames_dir) if re.fullmatch(r"run-\d+\.mp4", n))
    listing = os.path.join(frames_dir, "runs.txt")
    track = video_track(os.path.join(frames_dir, runs_[0]), run) if runs_ else None
    with open(listing, "w") as f:
        if track:
            f.write(f"ffconcat version 1.0\nstream\nexact_stream_id {track}\n")
        f.writelines(f"file '{n}'\n" for n in runs_)
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listing]
    if sound and os.path.exists(sound) and os.path.getsize(sound) > 44:
        cmd += ["-i", sound, "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "256k"]
    if seconds:
        cmd += ["-t", f"{seconds:.6f}"]
    cmd += ["-c:v", "copy", "-movflags", "+faststart", out]
    return run(cmd)


def video_track(path, run):
    """A video file's video track id (0x1), as the concat demuxer's exact_stream_id takes it; None when not said."""
    c, o, _ = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=id", "-of", "csv=p=0", path])
    o = (o or "").strip().splitlines()
    return o[0].strip() if not c and o and o[0].strip().startswith("0x") else None


def keep(frames_dir, out, start=0):
    """The frames as a folder of PNGs, named as raea names them (frame-00000.png is the first)."""
    os.makedirs(out, exist_ok=True)
    for i, name in enumerate(sorted(os.listdir(frames_dir))):
        shutil.move(os.path.join(frames_dir, name), os.path.join(out, f"frame-{i:05d}.png"))


def spread(fn, kind, calls, log, what, bill=None, most=None, got=None, again=None):
    """`calls` on `fn`, at most `most` containers at once when there are more calls than that (each takes the next call
    as it finishes one); each finished run said in the log as it lands, and kept in `got` when given. The first
    failure's code, else 0. With `again` (a list): a run that failed, or drew 3D, isn't the job's failure: its call
    goes in `again`, for a GPU to take."""
    code = 0
    if most and len(calls) > most:
        fn = fn.with_options(max_containers=most)
    left = {c[3]: c for c in calls if len(c) > 3} if again is not None else {}
    for r in fn.starmap(calls, order_outputs=False, return_exceptions=True):
        if isinstance(r, Exception):
            # (with `again`, said too: 11-30 a run went back to a GPU and nothing said why)
            log(f"raea farm: a run failed{' without a GPU' if again is not None else ''}: {r!r}"[:600], err=again is None)
            code = code if again is not None else code or 1
            continue
        if bill:
            bill.add(r)
        if again is not None and (r["code"] or (r.get("manifest") or {}).get("has3d")):
            why = "it drew 3D" if not r["code"] else f"exit {r['code']}: " + " | ".join((r.get("out") or "").strip().splitlines()[-3:])
            log(f"raea farm: frames from {r.get('first')} didn't draw without a GPU ({why})"[:600])
            continue
        left.pop(r.get("first"), None)
        if got is not None:
            got.append(r)
        log(f"raea farm: {r.get('frames')} {what} on a {r.get('kind') or kind} in {r['s']:.1f} s")
        if r["code"]:
            log(r["out"], err=True)
            code = code or r["code"]
    if again is not None:
        again.extend(left.values())
    return code


def _ready(h):
    """a spawned run's answer, the exception it raised, or None while it's still running"""
    try:
        return h.get(timeout=0)
    except Exception as e:
        # Modal's "not yet" is a TimeoutError; its FunctionTimeoutError (the run ran out of time) is the run's answer
        if isinstance(e, TimeoutError) and type(e).__name__ != "FunctionTimeoutError":
            return None
        return e


def hedged(fn, kind, calls, log, what, bill=None, most=None, got=None, again=None, clock=time.time, pause=None, wait_s=0.5):
    """`calls` on `fn` as spread() runs them, each spawned at once (at most `most` containers), and a run still out
    once HEDGE_SHARE of them are in and it has taken HEDGE_AFTER times the slowest finished one (HEDGE_MIN_S more at
    least) sent once more: the first answer of the two is kept and the other cancelled. A run draws the same frames
    to the same files wherever it runs, so either answer is the run's."""
    if not calls:
        return 0
    pause = pause or time.sleep
    if most and len(calls) > most:
        fn = fn.with_options(max_containers=most)
    code = 0
    t0 = clock()
    out = {c[3]: {"call": c, "h": [fn.spawn(*c)], "at": t0, "again": False} for c in calls}
    took = []
    while out:
        for first in list(out):
            o = out[first]
            r = None
            for h in o["h"]:
                r = _ready(h)
                if r is not None:
                    break
            if r is None:
                continue
            for h in o["h"]:
                try:
                    h.cancel()
                except Exception:
                    pass
            del out[first]
            took.append(clock() - o["at"])
            if isinstance(r, Exception):
                log(f"raea farm: a run failed{' without a GPU' if again is not None else ''}: {r!r}"[:600], err=again is None)
                if again is not None:
                    again.append(o["call"])
                else:
                    code = code or 1
                continue
            if bill:
                bill.add(r)
            if again is not None and (r["code"] or (r.get("manifest") or {}).get("has3d")):
                why = "it drew 3D" if not r["code"] else f"exit {r['code']}: " + " | ".join((r.get("out") or "").strip().splitlines()[-3:])
                log(f"raea farm: frames from {r.get('first')} didn't draw without a GPU ({why})"[:600])
                again.append(o["call"])
                continue
            if got is not None:
                got.append(r)
            log(f"raea farm: {r.get('frames')} {what} on a {r.get('kind') or kind} in {r['s']:.1f} s")
            if r["code"]:
                log(r["out"], err=True)
                code = code or r["code"]
        if not out:
            break
        if took and len(calls) - len(out) >= HEDGE_SHARE * len(calls):
            slow = max(took)
            for first, o in out.items():
                if not o["again"] and clock() - o["at"] > max(slow * HEDGE_AFTER, slow + HEDGE_MIN_S):
                    o["again"] = True
                    o["h"].append(fn.spawn(*o["call"]))
                    log(f"raea farm: frames from {first} still out after {clock() - o['at']:.0f} s (the others took {slow:.0f} s at most): sent again, the first answer kept")
        pause(wait_s)
    return code


def timed(r, n):
    """A timed run's (seconds a frame, seconds to start): the frame from raea's own clocks over the whole frame (React,
    the page, the clips read, the draw, the encode: farm.py's work_ms) when the run says them, else from its "N ms a
    frame" line, which is React and the page alone. That line read 47 ms on a 3D film whose frames took 151 ms, so
    the plan put 892 frames on one GPU, and 205 ms on an ad whose slow stretch took 1,600 (11-30)."""
    frame_s = (r.get("work_ms") / n if r.get("work_ms") else r.get("ms") or 1000 * r["s"] / n) / 1000
    return frame_s, max(0.0, r["s"] - frame_s * n)


def raea_render(args, opts, work, log, render, cpu_env, run, reload=lambda: None, bill=None, cpu_render=None):
    bill = bill or Bill()
    id = opts["id"]
    rest, out = split_out(args)
    # the render's own --manifest is written here once it's done (from frame 0's): left in, the probe's run had two and
    # wrote its own where the render's went, so it said no length and the job stopped unexplained (11-25: StreetTalk's
    # four cuts, each "exit 1" after frame 0); and every GPU run would have written one into the job's folder
    rest, manifest = drop_flag(rest, "--manifest")
    # the sound, on this CPU while the GPUs draw (a video's frames come back without it)
    sound = f"/tmp/{id}.wav"
    if out.endswith(VIDEO):
        t = threading.Thread(target=lambda: run(["raea", *rest, "-o", sound], cwd=work, env=cpu_env))
        t.start()
    video = out.endswith(VIDEO)
    can_flat = bool(video and cpu_render and not opts.get("gpu"))
    # what each frame draws, as a key (farm_keys.py): read here with nothing drawn, when this raea has --keys
    keyed, keys_s = farm_keys.read(rest, work, run, cpu_env, f"/tmp/{id}-keys.json") if video and opts.get("keys") else (None, 0)

    def probed():
        p = bill.add(waited(render, log, id, rest, probe=True))
        if p["code"] or not p["length"]:
            log(p["out"], err=True)
            if not p["code"]:
                log("raea farm: frame 0 rendered but didn't say the piece's length, so its frames can't be shared out", err=True)
            return p, p["code"] or 1
        log(f"raea farm: {p['length']} frames at {p['w']}x{p['h']}, {p['fps'] or 30} fps; frame 0 on a {p.get('kind') or opts.get('gpu') or 'T4'} in {p['s']:.1f} s")
        return p, 0

    if keyed and keyed["has3d"] is False and can_flat:
        # its keys say the length, the size and that there's no 3D in it: no frame 0 on a GPU first
        p = {"code": 0, "length": keyed["length"], "fps": keyed["fps"], "w": keyed["width"], "h": keyed["height"], "s": 0.0, "keys": True,
             "manifest": {k: keyed[k] for k in ("width", "height", "fps", "length", "has3d")}}
        log(f"raea farm: {p['length']} frames at {p['w']}x{p['h']}, {p['fps'] or 30} fps; its frames' keys read in {keys_s:.1f} s, no 3D in it")
    else:
        p, code = probed()
        if code:
            return code
    length, fps, kind = p["length"], p["fps"] or 30, p.get("kind") or opts.get("gpu") or "T4"
    # the runs an earlier render of the piece left (kept by their frames' keys), and the frames no kept run holds
    store, hits, gaps = None, [], [(0, length - 1)]
    if keyed and not keyed["has3d"] and keyed["length"] == length and opts.get("kept", True):
        store = f"{opts['keys']}/{farm_keys.base(opts.get('raea'), rest, keyed, work)}"
        hits, gaps = farm_keys.cover(store, keyed["keys"])
        if hits:
            held = sum(n for _, n, _ in hits)
            log(f"raea farm: {len(hits)} runs kept from an earlier render hold {held} of {length} frames, so {length - held} are drawn")
    # the clips read from copies no larger than the page draws them (farm_proxy.py), after the store's name is read
    # from the originals: a draft at half size reads most of a 4K cut's footage at a quarter of its pixels
    if keyed and keyed.get("drawn") and opts.get("proxies") and gaps:
        if farm_proxy.use(farm_proxy.plan(keyed["drawn"], work, run, opts["proxies"]), opts["proxy_make"], log, reload):
            opts.get("proxy_commit", lambda: None)()
    todo = sum(b - a + 1 for a, b in gaps)
    n0, at0 = min(todo, FIRST, gaps[0][1] - gaps[0][0] + 1 if gaps else 0), gaps[0][0] if gaps else 0
    # a video with no 3D in it (frame 0's manifest says) is drawn by containers with no GPU: the page, the clips and
    # the encode are the CPU's work either way. A named GPU (opts gpu) keeps the job on it.
    gpu_render, gpu_kind = render, kind
    # a piece with 3D in it keeps its GPU, and its runs use the GPU's encoder and decoder too (CR34): on a 2D piece NVENC
    # bought nothing (300 frames: 210 s against libx264's 215 s, 11% more bytes), the page and the clips are the work
    nv = bool((p.get("manifest") or {}).get("has3d"))
    flat = bool(video and cpu_render and not opts.get("gpu") and (p.get("manifest") or {}).get("has3d") is False)
    r0 = None
    # a flat video whose keys said so goes out at once: no timed first run (FLAT_PART)
    quick = bool(flat and p.get("keys"))
    if quick:
        n0 = 0
    first = list(range(at0, at0 + n0))
    if flat and n0:
        r0 = bill.add(waited(cpu_render, log, id, rest, first, at0, video=video))
        if r0["code"] or (r0.get("manifest") or {}).get("has3d"):
            log("raea farm: the first frames didn't draw without a GPU, so the job stays on GPUs")
            flat, r0 = False, None
            if p.get("keys"):  # no frame 0 was drawn on a GPU yet: its time is what a cold GPU's start is planned by
                p, code = probed()
                if code:
                    return code
                kind = gpu_kind = p.get("kind") or opts.get("gpu") or "T4"
    if flat:
        render, kind, most = cpu_render, CPU, opts.get("cpus") or opts["gpus"]
    else:
        most = opts["gpus"]
        if n0:
            r0 = bill.add(waited(render, log, id, rest, first, at0, video=video, **({"nv": True} if nv else {})))
    if r0 and r0["code"]:
        log(r0["out"], err=True)
        return r0["code"]
    frame_s, start_s = timed(r0, n0) if r0 else ((FLAT_FRAME_S, PART_START) if quick else (0.0, 0.0))
    left = todo - n0
    # a container beyond the first starts cold: frame 0's whole time, less its one frame (the first is warm by now)
    cold_s = start_s if flat else max(start_s, p["s"] - frame_s)
    if quick:
        k, m = (max(1, min(most, -(-left // FLAT_PART))) if left else 0), 1
    else:
        k = gpus_for(left, frame_s, cold_s, most)
        m = parts_per_gpu(left, k, frame_s, max(start_s, PART_START) if video else start_s, CPU_PARTS if flat else PARTS)
    cost = price(gpu_kind, p["s"]) + price(kind, (r0["s"] if r0 else 0) + k * m * start_s + (k - 1) * (cold_s - start_s) + left * frame_s, busy=(r0 or {}).get("cores") or 0)
    parts = f" in {k * m} parts" if m > 1 else ""
    on = f"{k} {kind}s" if not flat else f"{k} containers with no GPU (no 3D in it)"
    if r0:
        log(f"raea farm: {frame_s * 1000:.0f} ms a frame, {start_s:.1f} s to start; {left} frames left on {on}{parts}, about ${cost:.3f} in all")
    elif quick and left:
        log(f"raea farm: {left} frames on {on}, all at once, about ${cost:.3f} in all")
    else:
        log("raea farm: nothing to draw: every frame is in a run kept from an earlier render")
    if opts.get("max_usd") is not None and cost > opts["max_usd"]:
        log(f"raea farm: about ${cost:.3f} is over max_usd ${opts['max_usd']:.3f}, so the rest don't start", err=True)
        return 3
    # a video's runs can't drop warm-up frames without encoding again, so they have none
    warm = 0 if video else opts.get("warm", 0)
    got = [r0] if r0 else []
    calls = [(id, rest, f, at, False, video, *([True] if nv and not flat else [])) for a, b, share in farm_keys.spans(gaps, n0, k * m) for f, at in runs(a, b, share, warm)] if left else []
    again = [] if flat else None
    code = (hedged if quick else spread)(render, kind, calls, log, "frames", bill, k, got, again) if calls else 0
    if again:
        # what a container with no GPU couldn't draw, or drew 3D in (on a software rasteriser): a GPU draws it again
        log(f"raea farm: {len(again)} of {len(calls)} runs go to a GPU (they failed without one, or have 3D in them)")
        code = spread(gpu_render, gpu_kind, again, log, "frames", bill, opts["gpus"], got)
    if code:
        return code
    # each step from here says how long it took when it took a second or more (12-03: a render whose every frame was
    # kept still took 64 s between "nothing to draw" and "joined", and nothing said where; Shane: fail fast at every step)
    def took(what, t0):
        if time.time() - t0 >= 1:
            log(f"raea farm: {what} took {time.time() - t0:.1f} s")

    # the sound's run finished first: its open files in the job's folder refuse the reload that brings the other
    # containers' frames (11-25: "the volume wouldn't reload ... cwd of raea render")
    if video:
        t0 = time.time()
        t.join()
        took("the sound", t0)
    t0 = time.time()
    reload()  # the other containers' frames
    took("reloading the volume", t0)
    frames = f"{os.path.dirname(work)}/frames"
    dest = os.path.join(work, out)
    # (a run that drew 3D after all isn't kept: its frames can hang on the frames before them)
    if store and not any((r.get("manifest") or {}).get("has3d") for r in got):
        t0 = time.time()
        farm_keys.put(store, keyed["keys"], got, frames)
        took("keeping the runs drawn", t0)
        t0 = time.time()
        got += farm_keys.take(hits, frames)
        took(f"bringing {len(hits)} kept runs", t0)
    if manifest and p.get("manifest"):
        path = os.path.join(work, manifest)
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        whole = joined(p["manifest"], [r.get("manifest") for r in got])
        if hits and keyed.get("sounds"):
            # a kept run's manifest holds the sounds of the render that drew it: the piece's own, as its keys' pass heard them
            whole["sounds"] = keyed["sounds"]
        with open(path, "w") as f:
            json.dump(whole, f, indent=2)
    if video:
        os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
        c, o, s = join(frames, dest, sound, run, length / fps)
        log(f"raea farm: joined {out} in {s:.1f} s" if not c else o, err=bool(c))
        return c
    keep(frames, dest)
    return 0


def joined(probe, parts):
    """The render's manifest from its runs' own (each holds its frames, and each sound cut to them, a clip's `at` its
    source time at the run's first frame): every frame, and each clip made whole again where one run's piece ends on the
    frame the next one's starts, at the source time it should. Frame 0's (the probe's) when no run brought one.
    11-29 (Dutch): frame 0's alone was written, so a cut's edit was lost and nothing could check its edit points."""
    parts = [m for m in parts if m]
    if not parts:
        return probe
    out = {**probe, **{k: v for k, v in parts[0].items() if k not in ("frames", "sounds", "findings")}}
    frames = {}
    for m in parts:
        for f in m.get("frames") or []:
            frames.setdefault(f.get("frame"), f)
    out["frames"] = [frames[k] for k in sorted(frames, key=lambda x: (x is None, x))]
    seen, found = set(), []
    for m in [probe, *parts]:
        for x in m.get("findings") or []:
            key = json.dumps(x, sort_keys=True)
            if key not in seen:
                seen.add(key)
                found.append(x)
    out["findings"] = found
    snd = [m.get("sounds") for m in parts if isinstance(m.get("sounds"), dict)]
    if snd:
        fps = snd[0].get("fps") or out.get("fps") or 30
        pieces = sorted((c for s in snd for c in s.get("clips") or []), key=lambda c: (c.get("from", 0), str(c.get("key"))))
        clips = []
        for c in pieces:
            # the same source carried on across a run's seam, whatever its React key: each run numbers its nodes its own
            # way (12-04, StreetTalk round 22: Body Shop's clips came back keyed n3 and n11 by turns, split at frames 60,
            # 420, 720 and 807, and the sound check called each seam a cut inside a word)
            prev = next((p for p in reversed(clips) if p.get("src") == c.get("src") and p.get("to") == c.get("from")), None)
            if prev is not None and abs(prev.get("at", 0) + (prev["to"] - prev["from"]) / fps - c.get("at", 0)) < 1.5 / fps:
                prev["to"] = c["to"]
                if "fadeOut" in c:
                    prev["fadeOut"] = c["fadeOut"]
                continue
            clips.append(dict(c))
        notes, lines = [], []
        for s in snd:
            notes += [n for n in s.get("notes") or [] if n not in notes]
            lines += [n for n in s.get("lines") or [] if n not in lines]
        out["sounds"] = {**snd[0], "clips": clips, "notes": notes, "lines": lines}
    return out


def blender_info(blend, work, run):
    c, o, _ = run(["blender", "-b", blend, "--python-expr", BLENDER_INFO], cwd=work)
    m = re.search(r"RAEA_INFO (\{.*\})", o)
    return json.loads(m.group(1)) if m else None


BLENDER_INFO = """
import bpy, json
s = bpy.context.scene
print("RAEA_INFO " + json.dumps({"start": s.frame_start, "end": s.frame_end, "fps": s.render.fps / s.render.fps_base,
    "engine": s.render.engine}))
"""


def blender(args, opts, work, log, render, run, reload=lambda: None, bill=None):
    bill = bill or Bill()
    """blender FILE.blend [-o OUT.mp4|DIR] [--frames A-B] [--samples N]"""
    id = opts["id"]
    rest, out = split_out(args[1:])
    blend = next((a for a in rest if a.endswith(".blend")), None)
    if not blend:
        log("raea farm: blender needs a .blend", err=True)
        return 2
    info = blender_info(blend, work, run)
    if not info:
        log(f"raea farm: Blender couldn't open {blend}", err=True)
        return 2
    first, last = info["start"], info["end"]
    if "--frames" in rest:
        a, _, b = rest[rest.index("--frames") + 1].partition("-")
        first, last = int(a), int(b or a)
    o = {"samples": int(rest[rest.index("--samples") + 1])} if "--samples" in rest else {}
    video = bool(out and out.endswith(VIDEO))
    if video:
        o |= {"video": True, "fps": info["fps"]}
    log(f"raea farm: {blend}, frames {first}-{last} ({info['engine']}), at {info['fps']:g} fps")
    r0 = bill.add(waited(render, log, id, blend, first, first, o))
    if r0["code"]:
        log(r0["out"], err=True)
        return r0["code"]
    kind = r0.get("kind") or opts.get("gpu") or "L40S"
    frame_s = r0["render_s"][-1] if r0["render_s"] else r0["s"]
    start_s = max(0.0, r0["s"] - frame_s)
    left = last - first
    k = gpus_for(left, frame_s, start_s, opts["gpus"])
    m = parts_per_gpu(left, k, frame_s, start_s)
    cost = price(kind, r0["s"] + k * m * start_s + left * frame_s, *RESERVED["blender"])
    parts = f" in {k * m} parts" if m > 1 else ""
    log(f"raea farm: frame {first} on a {kind} in {r0['s']:.1f} s ({frame_s:.1f} s rendering); {left} left on {k} {kind}s{parts}, about ${cost:.3f} in all")
    if opts.get("max_usd") is not None and cost > opts["max_usd"]:
        log(f"raea farm: about ${cost:.3f} is over max_usd ${opts['max_usd']:.3f}, so the rest don't start", err=True)
        return 3
    calls = [(id, blend, f[0], f[-1], o) for f, _ in runs(first + 1, last, k * m)] if left else []
    code = spread(render, kind, calls, log, "frames", bill, k) if calls else 0
    if code:
        return code
    reload()  # the other containers' frames
    frames = f"{os.path.dirname(work)}/frames"
    dest = os.path.join(work, out or "render")
    if video:
        os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
        c, o2, s = join(frames, dest, None, run)
        log(f"raea farm: joined {out} in {s:.1f} s" if not c else o2, err=bool(c))
        return c
    keep(frames, dest)
    return 0


def dispatch(args, opts, work, log, render, blender_render, cpu_env, run, reload=lambda: None, cpu_render=None):
    """The job: a split raea render, a split Blender render, or `raea ARGS` whole on one GPU."""
    if opts.get("gpu"):
        render, blender_render = (f.with_options(gpu=opts["gpu"]) for f in (render, blender_render))
    if args and args[0] == "blender":
        bill = Bill("blender")
        code = blender(args, opts, work, log, blender_render, run, reload, bill)
        log(bill.line())
        return code
    bill = Bill()
    if splittable(args):
        code = raea_render(args, opts, work, log, render, cpu_env, run, reload, bill, cpu_render)
    else:
        r = bill.add(waited(render, log, opts["id"], args))
        log(r["out"], err=bool(r["code"]))
        code = r["code"]
    log(bill.line())
    return code
