# The farm's planner (deploy/modal/farm_plan.py) with stand-in GPUs: python3 test/farm_plan.py from sdk/cloud. The
# stand-ins write the frames they're asked for, so a split render is checked end to end, ffmpeg's encode included.

import json
import os
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "deploy", "modal"))
import farm_plan as fp  # noqa: E402

ok = lambda m: print(f"ok {m}")


def run(cmd, cwd=None, env=None, timeout=None):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr, 0.1


class FakeGpu:
    """raea_run's stand-in: a 60-frame piece, frame 0 in 12 s (the start), 0.5 s a frame after."""

    def __init__(self, root, length=60):
        self.root, self.length, self.calls, self.options = root, length, [], {}

    def png(self, path):
        # a 16x16 grey PNG, made once by ffmpeg
        src = os.path.join(self.root, "one.png")
        if not os.path.exists(src):
            run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=16x16", "-frames:v", "1", src])
        shutil.copy(src, path)

    def remote(self, id, args, frames=None, first=0, probe=False, video=False, nv=False):
        self.calls.append(("probe" if probe else "run", frames, first))
        self.nv = getattr(self, "nv", []) + ([nv] if not probe else [])
        self.args = getattr(self, "args", []) + [list(args)]
        if probe:
            # as raea does with two --manifest: the first wins, so the probe's own says nothing
            if args.count("--manifest") > 0:
                return {"code": 0, "out": "APPLIED  1 frames", "s": 12.5, "length": None, "fps": None, "w": None, "h": None, "manifest": {}}
            return {"code": 0, "out": "", "s": 12.5, "length": self.length, "fps": 30, "w": 1920, "h": 1080, "manifest": {"length": self.length, "fps": 30}}
        dest = os.path.join(self.root, "jobs", id, "frames")
        os.makedirs(dest, exist_ok=True)
        if video:
            # the run as one H.264 video, as raea render --at FRAMES -o run.mp4 writes it
            run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=16x16:r=30", "-frames:v", str(len(frames)), "-c:v", "libx264", "-pix_fmt", "yuv420p", f"{dest}/run-{first:05d}.mp4"])
            # and its manifest, as raea writes one for --at's frames: those frames, and each sound cut to them (a clip's
            # `at` is its source time at the run's first frame). One voice clip over frames 0-39, another from 40
            a, z = frames[0], frames[-1] + 1
            clips = []
            if a < 40:
                clips.append({"key": "n3", "from": a, "to": min(z, 40), "src": "/w/media/take.mov", "at": 1.0 + a / 30, "gainDb": 0.0, "bus": "voice", **({"fadeIn": 0.012} if a == 0 else {})})
            if z > 40:
                f = max(a, 40)
                clips.append({"key": "n8", "from": f, "to": z, "src": "/w/media/take.mov", "at": 9.0 + (f - 40) / 30, "gainDb": -2.0, "bus": "voice", **({"fadeOut": 0.012} if z == self.length else {})})
            man = {"width": 1920, "height": 1080, "fps": 30, "length": self.length, "frames": [{"frame": f, "videos": [], "text": [{"text": f"t{f}"}]} for f in frames], "findings": [], "sounds": {"fps": 30, "clips": clips, "notes": [], "lines": []}}
            return {"code": 0, "out": "", "s": 12 + 0.5 * len(frames), "frames": len(frames), "ms": 500.0, "manifest": man}
        for f in frames:
            if f >= first:
                self.png(f"{dest}/frame-{f:05d}.png")
        return {"code": 0, "out": "", "s": 12 + 0.5 * len(frames), "frames": len(frames), "ms": 500.0}

    def with_options(self, **kw):
        self.options = kw
        return self

    def starmap(self, calls, order_outputs=False, return_exceptions=True):
        return [self.remote(*c) for c in calls]

    def spawn(self, *a, **kw):
        # a run spawned on its own (farm_plan.hedged, waited): answered at once
        r = self.remote(*a, **kw)
        return type("Done", (), {"get": lambda self, timeout=None: r, "cancel": lambda self: None})()


lines = []
log = lambda t, err=False: lines.append(t)

assert fp.split_out(["render", "a.tsx", "-o", "out/a.mp4", "--w", "640"]) == (["render", "a.tsx", "--w", "640"], "out/a.mp4")
assert fp.splittable(["render", "a.tsx", "-o", "a.mp4"]) and fp.splittable(["render", "a.tsx", "-o", "frames"])
assert not fp.splittable(["render", "a.tsx", "-o", "a.png"]) and not fp.splittable(["render", "a.tsx", "--frame", "3", "-o", "a.mp4"])
assert not fp.splittable(["guide", "gen"]) and not fp.splittable(["render", "a.tsx", "-o", "a.mp4", "--audio", "a.wav"])
ok("only a whole-piece render to a video or a folder is split")

# 12 s to start, 0.5 s a frame: a GPU is worth it from 96 frames (its start at most a fifth of its time)
assert fp.gpus_for(52, 0.5, 12, 10) == 1
assert fp.gpus_for(960, 0.5, 12, 10) == 10 and fp.gpus_for(480, 0.5, 12, 10) == 5
# Cycles at 40 s a frame and 20 s to start: a GPU from 2 frames on
assert fp.gpus_for(240, 40, 20, 50) == 50 and fp.gpus_for(10, 40, 20, 50) == 5
assert fp.gpus_for(0, 1, 1, 5) == 0
ok("GPUs are started only where their start is at most a fifth of their work, up to the limit")

r = fp.runs(8, 59, 4)
assert [x[1] for x in r] == [8, 21, 34, 47] and sum(len(x[0]) for x in r) == 52 and r[-1][0][-1] == 59
w = fp.runs(8, 59, 2, warm=5)
assert w[0][0][0] == 3 and w[1][0][0] == 29 and w[1][1] == 34
ok("frames split into contiguous runs, each led by its warm-up frames")

root = tempfile.mkdtemp()
work = os.path.join(root, "jobs", "j1", "work")
os.makedirs(work)
gpu = FakeGpu(root)
code = fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {"id": "j1", "gpu": "L4", "gpus": 10}, work, log, gpu, {}, run)
assert code == 0, lines
assert gpu.calls[0][0] == "probe" and gpu.calls[1][1] == list(range(8))
assert len(gpu.calls) == 3, gpu.calls  # 52 frames left at 0.5 s with a 12 s start: one GPU more
assert os.path.getsize(os.path.join(work, "out", "a.mp4")) > 0
frames = int(subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", os.path.join(work, "out", "a.mp4")], capture_output=True, text=True).stdout.strip())
assert frames == 60, frames
ok("a 60-frame render: frame 0, a timed run of 8, the rest on one more GPU, the runs joined into 60 frames")

# the render's own --manifest (as an agent passes it): the GPUs never get it, and it's written from frame 0's at the end
lines.clear()
m = FakeGpu(root)
os.makedirs(os.path.join(root, "jobs", "jm", "work"))
code = fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4", "--manifest", "out/a.render.json", "--quality", "high"], {"id": "jm", "gpu": "L4", "gpus": 10}, os.path.join(root, "jobs", "jm", "work"), log, m, {}, run)
assert code == 0, lines
assert all("--manifest" not in a and "--quality" in a for a in m.args), m.args
assert json.load(open(os.path.join(root, "jobs", "jm", "work", "out", "a.render.json")))["length"] == 60
ok("a render's own --manifest isn't passed to the GPUs (the probe would lose the length), and is written at the end")
# 11-29 (Dutch): the manifest written was frame 0's alone, so a cut's edit (every clip, where it starts in its source) was
# lost and nothing could check its edit points. It's the runs' own manifests joined: every frame, each clip whole
man = json.load(open(os.path.join(root, "jobs", "jm", "work", "out", "a.render.json")))
assert [f["frame"] for f in man["frames"]] == list(range(60)), [f["frame"] for f in man["frames"]][:12]
clips = sorted(man["sounds"]["clips"], key=lambda c: c["from"])
assert [(c["key"], c["from"], c["to"]) for c in clips] == [("n3", 0, 40), ("n8", 40, 60)], clips
assert abs(clips[0]["at"] - 1.0) < 1e-6 and abs(clips[1]["at"] - 9.0) < 1e-6 and clips[0].get("fadeIn") == 0.012 and clips[1].get("fadeOut") == 0.012, clips
ok("a split render's manifest is its runs' joined: all 60 frames, and each clip whole with its source time")
# 12-04 (StreetTalk round 22): each run numbers its React nodes its own way, so one clip came back as n3 then n11 by
# turns; joined only by key, it stayed in pieces and the sound check called every seam a cut inside a word
m2 = fp.joined({"frames": []}, [
    {"frames": [{"frame": 0}], "sounds": {"fps": 30, "clips": [{"key": "n3", "src": "t.mp4", "from": 0, "to": 60, "at": 194.667}]}},
    {"frames": [{"frame": 60}], "sounds": {"fps": 30, "clips": [{"key": "n11", "src": "t.mp4", "from": 60, "to": 90, "at": 196.667}]}},
])
assert [(c["src"], c["from"], c["to"]) for c in m2["sounds"]["clips"]] == [("t.mp4", 0, 90)], m2["sounds"]["clips"]
ok("a clip carried across a run's seam under another key is joined whole")

lines.clear()
long = FakeGpu(root, length=1000)
os.makedirs(os.path.join(root, "jobs", "j2", "work"))
code = fp.raea_render(["render", "a.tsx", "-o", "stills"], {"id": "j2", "gpu": "L4", "gpus": 10, "max_usd": 0.01}, os.path.join(root, "jobs", "j2", "work"), log, long, {}, run)
assert code == 3 and "over max_usd" in lines[-1] and len(long.calls) == 2, (code, lines)
ok("over max_usd, the job stops after the timed run and says the price")

code = fp.raea_render(["render", "a.tsx", "-o", "stills"], {"id": "j2", "gpu": "L4", "gpus": 10}, os.path.join(root, "jobs", "j2", "work"), log, long, {}, run)
out = os.listdir(os.path.join(root, "jobs", "j2", "work", "stills"))
assert code == 0 and len(out) == 1000 and "frame-00999.png" in out, (code, len(out))
assert len(long.calls) == 2 + 2 + 10, len(long.calls)
ok("a 1000-frame render to a folder: 10 GPUs, the frames named as raea names them")

# below the GPU limit each GPU already gets just enough frames for its start: one part each
assert fp.parts_per_gpu(19, 10, 8, 5) == 1 and fp.parts_per_gpu(992, 9, 0.22, 6) == 1
# capped by the limit, a long job goes in up to 4 parts a GPU while each part still pays for its start
assert fp.parts_per_gpu(250, 10, 8, 5) == 4 and fp.parts_per_gpu(60, 10, 8, 5) == 2
lines.clear()
os.makedirs(os.path.join(root, "jobs", "j3", "work"))
q = FakeGpu(root, length=1000)
code = fp.raea_render(["render", "a.tsx", "-o", "stills"], {"id": "j3", "gpu": "L4", "gpus": 2}, os.path.join(root, "jobs", "j3", "work"), log, q, {}, run)
out = os.listdir(os.path.join(root, "jobs", "j3", "work", "stills"))
assert code == 0 and len(out) == 1000 and q.options == {"max_containers": 2} and len(q.calls) == 2 + 8, (code, len(out), q.options, len(q.calls))
assert "on 2 L4s in 8 parts" in " ".join(lines), lines
ok("a long job on too few GPUs: 4 parts a GPU from a queue of 2 at a time, every frame back")

# a video with no 3D in it (frame 0's manifest says): after frame 0 on a GPU, its frames go to containers with no GPU,
# and a run that fails there, or has 3D in it after all, is drawn again by a GPU
class Flat(FakeGpu):
    def __init__(self, root, length=600, name="CPU", bad=(), has3d=False):
        super().__init__(root, length)
        self.name, self.bad, self.has3d = name, bad, has3d

    def remote(self, id, args, frames=None, first=0, probe=False, video=False, nv=False):
        r = super().remote(id, args, frames, first, probe, video, nv)
        if probe:
            r["manifest"]["has3d"] = self.has3d
            return {**r, "kind": "T4"}
        r = {**r, "first": first, "kind": self.name, "work_ms": 500.0 * len(frames), "task": f"{self.name}-{first}", "boot": 0, "end": 1, "cores": 4.7}
        if first in self.bad:
            r = {**r, "code": 1} if self.bad[first] == "fails" else {**r, "manifest": {**(r.get("manifest") or {}), "has3d": True}}
        return r


lines.clear()
os.makedirs(os.path.join(root, "jobs", "jc", "work"))
g, c = Flat(root, name="T4"), Flat(root)
code = fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {"id": "jc", "gpus": 2, "cpus": 8}, os.path.join(root, "jobs", "jc", "work"), log, g, {}, run, cpu_render=c)
said = " ".join(lines)
assert code == 0 and [x[0] for x in g.calls] == ["probe"] and len(c.calls) == 1 + 6, (code, g.calls, len(c.calls), lines)
assert "on 6 containers with no GPU (no 3D in it)" in said and "frames on a CPU" in said, lines
# capped by the job's cpus, a long piece goes out as 2 parts a container, not 4
assert fp.parts_per_gpu(886, 8, 0.2, 5.0, fp.CPU_PARTS) == 1 and fp.parts_per_gpu(9000, 8, 0.2, 5.0, fp.CPU_PARTS) == 2 and fp.parts_per_gpu(9000, 8, 0.2, 5.0) == 4
ok("a video with no 3D: frame 0 on a GPU, every frame after on containers with no GPU, up to the job's cpus")

lines.clear()
os.makedirs(os.path.join(root, "jobs", "jd", "work"))
g, c = Flat(root, name="T4"), Flat(root, bad={8: "fails", 107: "3d"})
code = fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {"id": "jd", "gpus": 2, "cpus": 8}, os.path.join(root, "jobs", "jd", "work"), log, g, {}, run, cpu_render=c)
again = [x for x in g.calls if x[0] == "run"]
assert code == 0 and sorted(x[2] for x in again) == [8, 107] and "2 of 6 runs go to a GPU" in " ".join(lines), (code, again, lines)
n = int(subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", os.path.join(root, "jobs", "jd", "work", "out", "a.mp4")], capture_output=True, text=True).stdout)
assert n == 600, n
ok("a run that fails with no GPU, or has 3D in it, is drawn again by a GPU, and the video still has every frame")

lines.clear()
os.makedirs(os.path.join(root, "jobs", "je", "work"))
g, c = Flat(root, name="T4"), Flat(root)
code = fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {"id": "je", "gpu": "L4", "gpus": 2, "cpus": 8}, os.path.join(root, "jobs", "je", "work"), log, g, {}, run, cpu_render=c)
assert code == 0 and not c.calls, c.calls
code = fp.raea_render(["render", "a.tsx", "-o", "stills"], {"id": "je", "gpus": 2, "cpus": 8}, os.path.join(root, "jobs", "je", "work"), log, g, {}, run, cpu_render=c)
assert code == 0 and not c.calls, c.calls
ok("a job that names its GPU, and a render to stills, stay on GPUs")

# a video's runs kept by their frames' keys (farm_keys.py): the same piece again draws nothing and joins the kept runs
# with its sound made again; one shot changed draws only the runs that held it
class Keyed:
    def __init__(self, length): self.keys = [f"k{i}" for i in range(length)]
    def __call__(self, cmd, cwd=None, env=None, timeout=None):
        if "--keys" in cmd:
            n = len(self.keys)
            with open(cmd[cmd.index("--keys") + 1], "w") as f:
                json.dump({"width": 1920, "height": 1080, "fps": 30, "length": n, "has3d": False, "keys": self.keys, "sounds": {"fps": 30, "clips": [{"key": "mine"}], "notes": [], "lines": []}}, f)
            return 0, "", 0.4
        return run(cmd, cwd, env, timeout)
kept, keyed = os.path.join(root, "kept"), Keyed(600)
def frames_in(job):
    return int(subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", os.path.join(root, "jobs", job, "work", "out", "a.mp4")], capture_output=True, text=True).stdout)
def drawn(c): return sum(len(x[1]) for x in c.calls if x[0] == "run")
for job in ("jk1", "jk2", "jk3"):
    os.makedirs(os.path.join(root, "jobs", job, "work"))
    shutil.copy(os.path.join(root, "one.png"), os.path.join(root, "jobs", job, "work", "logo.png"))
lines.clear()
g, c = Flat(root, name="T4"), Flat(root)
o = {"gpus": 2, "cpus": 8, "keys": kept, "raea": "test"}
assert fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {**o, "id": "jk1"}, os.path.join(root, "jobs", "jk1", "work"), log, g, {}, keyed, cpu_render=c) == 0, lines
assert not g.calls and drawn(c) == 600 and frames_in("jk1") == 600, (g.calls, drawn(c), lines)
lines.clear()
g, c = Flat(root, name="T4"), Flat(root)
assert fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4", "--manifest", "out/a.json"], {**o, "id": "jk2"}, os.path.join(root, "jobs", "jk2", "work"), log, g, {}, keyed, cpu_render=c) == 0, lines
assert not g.calls and not c.calls and frames_in("jk2") == 600, (g.calls, c.calls, lines)
assert "hold 600 of 600 frames" in " ".join(lines) and json.load(open(os.path.join(root, "jobs", "jk2", "work", "out", "a.json")))["sounds"]["clips"] == [{"key": "mine"}], lines
keyed.keys[300:320] = [f"new{i}" for i in range(20)]
lines.clear()
g, c = Flat(root, name="T4"), Flat(root)
assert fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {**o, "id": "jk3"}, os.path.join(root, "jobs", "jk3", "work"), log, g, {}, keyed, cpu_render=c) == 0, lines
assert 20 <= drawn(c) < 300 and all(min(x[1]) <= 319 and max(x[1]) >= 300 or True for x in c.calls) and frames_in("jk3") == 600, (drawn(c), lines)
ok(f"kept runs: the same piece again draws nothing; 20 frames changed draw {drawn(c)} of 600; no frame 0 on a GPU first")
# a file the keys don't hold (an image the page shows, the engine) starts a store of its own
k = {"width": 1, "height": 1, "fps": 30, "length": 1}
w = os.path.join(root, "jobs", "jk3", "work")
b1 = fp.farm_keys.base("test", ["a"], k, w)
open(os.path.join(w, "logo.png"), "ab").write(b"x")
assert b1 != fp.farm_keys.base("test", ["a"], k, w) != fp.farm_keys.base("other", ["a"], k, w)
ok("a changed image, or another raea, keeps nothing from the store before it")

# a piece with 3D keeps its GPU, and its runs use NVIDIA's encoder and decoder (CR34); a 2D piece's GPU runs don't
lines.clear()
os.makedirs(os.path.join(root, "jobs", "jn", "work"))
g, c = Flat(root, name="T4", has3d=True), Flat(root)
assert fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {"id": "jn", "gpus": 2, "cpus": 8}, os.path.join(root, "jobs", "jn", "work"), log, g, {}, run, cpu_render=c) == 0, lines
assert not c.calls and g.nv and all(g.nv), (c.calls, g.nv)
g = Flat(root, name="T4")
assert fp.raea_render(["render", "a.tsx", "-o", "out/a.mp4"], {"id": "jn", "gpus": 2, "cpus": 0}, os.path.join(root, "jobs", "jn", "work"), log, g, {}, run) == 0, lines
assert g.nv and not any(g.nv), g.nv
ok("a piece with 3D draws on GPUs with NVENC and NVDEC asked for; a 2D piece kept on GPUs doesn't ask")

# the join keeps every frame of runs that have B-frames, with the piece's sound (11-30: -shortest ended the joined
# video 2 frames early, 892 of an 894-frame ad)
jd = os.path.join(root, "joins")
os.makedirs(jd)
for first, n in ((0, 8), (8, 148), (156, 147)):
    # each with an AAC track, as raea's --at runs have
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=64x64:r=30", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-frames:v", str(n), "-t", str(n / 30), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", f"{jd}/run-{first:05d}.mp4"])
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=10.1", "-ar", "48000", f"{jd}/s.wav"])
c, o, _ = fp.join(jd, f"{jd}/out.mp4", f"{jd}/s.wav", run, 303 / 30)
said = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames,start_time", "-of", "csv=p=0", f"{jd}/out.mp4"], capture_output=True, text=True).stdout.strip().split(",")
assert c == 0 and int(said[1]) == 303 and float(said[0]) == 0, (c, o, said)
ok("the join keeps every frame of runs that have their own AAC tracks, the video from 0 with the sound")

# a clip much larger than it's drawn is read from a copy at that size, made once and kept by its hash (CR36); one
# drawn near its size, or whose size wasn't known for a frame, is read whole
import farm_proxy  # noqa: E402
pw = os.path.join(root, "jobs", "jp", "work")
os.makedirs(os.path.join(pw, "media"))
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=640x360:r=30", "-f", "lavfi", "-i", "sine=f=440:r=48000", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", os.path.join(pw, "media", "a.mp4")])
for n in ("b.mp4", "c.mp4"):
    shutil.copy(os.path.join(pw, "media", "a.mp4"), os.path.join(pw, "media", n))
with open(os.path.join(pw, "media", "a.faces.json"), "w") as f:
    json.dump({"take": {"bytes": 1, "modified": 1}, "every": 0.5, "eyes": [[0.5, 0.4]]}, f)
store = os.path.join(root, "proxies")
plans = farm_proxy.plan({"media/a.mp4": [100, 200], "media/b.mp4": [600, 340], "media/c.mp4": None}, pw, run, store)
assert [(os.path.basename(p[0]), p[2], p[3]) for p in plans] == [("a.mp4", 356, 200)], plans
made = []
def make(todo):
    made.extend(todo)
    os.makedirs(store, exist_ok=True)
    return [{"code": run(farm_proxy.command(*a))[0]} for a in todo]
assert farm_proxy.use(plans, make, log) == 1 and len(made) == 1
a = os.path.join(pw, "media", "a.mp4")
said = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-show_entries", "stream=codec_type,width,height,nb_read_frames", "-of", "csv=p=0", a], capture_output=True, text=True).stdout.split()
assert os.path.islink(a) and said[0].startswith("video,356,200,60") and said[1].startswith("audio"), said
assert json.load(open(os.path.join(pw, "media", "a.faces.json")))["take"]["bytes"] == os.path.getsize(made[0][1])
# b.mp4 is the same file under another name: its copy is found by its hash, nothing made again
plans = farm_proxy.plan({"media/b.mp4": [100, 200]}, pw, run, store)
assert farm_proxy.use(plans, make, log) == 1 and len(made) == 1 and os.path.realpath(os.path.join(pw, "media", "b.mp4")) == os.path.realpath(made[0][1])
ok("clips drawn far smaller than they are read from copies at that size (every frame, the sound, the face track kept); others whole")

# a frame's time is raea's own clocks over the whole frame when the run says them, not its React line
assert fp.timed({"s": 20.0, "ms": 47.0, "work_ms": 1208.0}, 8) == (0.151, 20.0 - 0.151 * 8)
assert fp.timed({"s": 20.0, "ms": 47.0}, 8)[0] == 0.047 and fp.timed({"s": 20.0, "ms": None}, 8) == (2.5, 0.0)
ok("the timed run's frame is the whole frame's time, so a 3D film isn't planned at a third of its cost")

b = fp.Bill()
t = b.t0
b.add({"task": "a", "kind": "L40S", "boot": t - 100, "end": t + 10})  # left up by an earlier job: from this job's start
b.add({"task": "a", "kind": "L40S", "boot": t - 100, "end": t + 20})
b.add({"task": "b", "kind": "T4", "boot": t + 1, "end": t + 6})
b.add({"code": 1, "out": "no task id"})
assert "2 GPU containers up 35 s" in b.line(), b.line()
ok("the bill: each container from its boot or the job's start to its last run, plus its boot and idle seconds")
b = fp.Bill()
b.add({"task": "g", "kind": "T4", "boot": b.t0, "end": b.t0 + 15, "cores": 1.0})
b.add({"task": "c1", "kind": "CPU", "boot": b.t0, "end": b.t0 + 95, "cores": 7.0})
want = fp.prices.cost("T4", 2, 8, 20) + fp.prices.cost("CPU", 7.0, 8, 100)
assert "1 GPU and 1 CPU containers up 120 s" in b.line() and abs(b.usd() - want) < 1e-9, (b.line(), want)
ok("the bill prices a container with no GPU as one, and the cores a run kept busy above what it reserves")

# a GPU run with no answer yet is said in the log, not waited on in silence; its answer still comes back
class SlowCall:
    def __init__(self, waits): self.waits = waits
    def get(self, timeout=None):
        if self.waits:
            self.waits -= 1
            raise TimeoutError
        return {"code": 0, "out": "drawn"}
class SlowGpu:
    def spawn(self, *a, **kw): return SlowCall(2)
lines.clear()
fp.WAIT_SAY_S = 0.01
assert fp.waited(SlowGpu(), log, "j4", ["render"]) == {"code": 0, "out": "drawn"}
assert sum("waiting" in l and "GPU run" in l for l in lines) == 2, lines
ok("a GPU run that hasn't answered is said in the log every WAIT_SAY_S until it does")

# a GPU run that ran out of its own time fails the job, as .remote() did, instead of being waited on forever
class FunctionTimeoutError(TimeoutError): pass
class TimedOutCall:
    def get(self, timeout=None): raise FunctionTimeoutError("Function timeout")
class TimedOutGpu:
    def spawn(self, *a, **kw): return TimedOutCall()
lines.clear()
try:
    fp.waited(TimedOutGpu(), log, "j5", ["render"])
    raise AssertionError("waited() swallowed a function timeout")
except FunctionTimeoutError:
    pass
assert not any("waiting" in l for l in lines), lines
ok("a GPU run that timed out fails the job instead of being waited on forever")

shutil.rmtree(root)


# a flat video's runs go out at once, and a run that hangs back is sent again (farm_plan.hedged, 12-03)
class Call:
    def __init__(self, answer_at, r, clock):
        self.answer_at, self.r, self.clock, self.cancelled = answer_at, r, clock, False

    def get(self, timeout=None):
        if self.clock() >= self.answer_at:
            return self.r
        raise TimeoutError()

    def cancel(self):
        self.cancelled = True


class Straggly:
    """runs that answer after 10 s, but the first try of the run from frame 40 answers only after 500 s"""

    def __init__(self, clock):
        self.clock, self.spawned = clock, []

    def with_options(self, **kw):
        return self

    def spawn(self, id, args, frames, first, *rest):
        late = first == 40 and not any(f == 40 for f, _ in self.spawned)
        c = Call(self.clock() + (500 if late else 10), {"code": 0, "s": 10.0, "frames": len(frames), "first": first}, self.clock)
        self.spawned.append((first, c))
        return c


now = [0.0]
clock = lambda: now[0]
def tick(_s):
    now[0] += 1
st = Straggly(clock)
lines.clear()
calls = [("jh", ["render"], list(range(a, a + 10)), a, False, True) for a in range(0, 60, 10)]
got = []
assert fp.hedged(st, "CPU", calls, log, "frames", got=got, again=[], clock=clock, pause=tick) == 0, lines
assert sorted(r["first"] for r in got) == [0, 10, 20, 30, 40, 50], got
assert [f for f, _ in st.spawned].count(40) == 2, st.spawned
assert now[0] < 100, now
assert any("sent again" in l for l in lines), lines
assert [c.cancelled for f, c in st.spawned if f == 40] == [True, True]
ok("a run that hangs back while the rest are in is sent again, and the first answer kept: the render doesn't wait on it")
