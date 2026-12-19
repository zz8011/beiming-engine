# raea cloud's render farm on Modal (docs/cloud-render.feature CR4-CR8): server/jobs.ts's protocol, so a CPU box's
# `raea render` (RAEA_CLOUD_GPU_URL, server/offload.ts) and the TypeScript client use it unchanged, with one render
# split across many GPUs at once. From sdk/cloud:
#
#   MODAL_PROFILE=raea modal deploy deploy/modal/farm.py
#
#   POST /v1/jobs?args=JSON[&gpus=N][&gpu=KIND][&max_usd=X]   body: the project as a tar. {id}
#   GET  /v1/jobs/ID?from=N                                    {log, next, exit?}, held up to 20 s for more
#   GET  /v1/jobs/ID/out?as=zst|gz|tar                         the files the job made or changed; the job is removed
#   GET  /v1/jobs/ID/media                                     with media=1: the job's media outputs [{path, oid, size}],
#                                                              left out of /out
#   POST /v1/jobs/ID/media {objects: [{path, oid, href, header}]}   PUTs each to its signed URL in R2 (farm_media.py)
#   POST /v1/blobs/have {objects: [{oid, size}]}                which of a project's media the farm holds: {have: [oid]}
#   PUT  /v1/blobs/OID?size=N                                   one media file into the farm's cache, kept when it
#                                                              hashes to OID (a box's project not in raea's LFS)
# A job's folder may hold .raea-cloud-media.json: its media by Git LFS object id with URLs signed for it, fetched from
# R2 through a cache on the volume keyed by hash instead of coming in the tar (docs/cloud-render.feature CR23).
#
# - `raea render X.tsx -o OUT.mp4|DIR`: frame 0 renders first on one GPU, to learn the piece's length and the price of
#   a frame; the frames then go out in runs to up to `gpus` GPUs (farm_plan.py sizes them), come back as PNGs, and the
#   coordinator (a CPU) encodes them with the piece's sound
# - `blender FILE.blend [-o OUT.mp4|DIR] [--frames A-B] [--samples N]`: Cycles on OptiX, split the same way
# - anything else: `raea ARGS` whole, on one GPU
# - max_usd: frame 0's price times the frames left; over it, the job stops before the rest start (exit 3)
# - the clipping check (RAEA_CLIP_CHECK) is off on the GPUs: it is an agent's lint, and on a server's CPU it took more
#   of a render than its frames (bench/gpus.py)

import contextlib
import json
import os
import re
import resource
import shutil
import subprocess
import threading
import time
import uuid

import modal

HERE = os.path.dirname(os.path.abspath(__file__))
CLOUD = os.path.dirname(os.path.dirname(HERE))


def raea_version(env=os.environ, local=None, latest=None):
    """The raea the farm renders with: RAEA_VERSION when it's set (a deploy that pins one, and every container, whose
    image carries the version it was built with), else, at a deploy, raea's newest release, as the boxes take
    (deploy/sprites/box.sh). Until 11-29 this was "0.1.6" unless a deploy remembered the variable, and none did: the
    farm drew 0.1.12 boxes' compositions with a raea six releases old, and a container, which never had the variable,
    said 0.1.6 in /v1/health whatever its image held."""
    if env.get("RAEA_VERSION"):
        return env["RAEA_VERSION"]
    if modal.is_local() if local is None else local:
        try:
            v = (latest or _latest_release)()
            if re.fullmatch(r"\d+\.\d+\.\d+", v or ""):
                return v
        except Exception:  # no network at a deploy: the fallback below, and the deploy's own log says which
            pass
    return RAEA_FALLBACK


def _latest_release():
    import urllib.request

    # releases/latest answers with a redirect to the newest full release's tag (never a pre-release)
    with urllib.request.urlopen("https://github.com/shinyobjectz/raea/releases/latest", timeout=20) as r:
        return r.geturl().rstrip("/").rsplit("/v", 1)[-1]


RAEA_FALLBACK = "0.1.12"
RAEA = raea_version()
BLENDER = os.environ.get("RAEA_FARM_BLENDER", "5.3.0")
# The GPUs each kind of job takes, the first Modal has free (bench/gpus.py, 11-17): raea's frames are bound by its CPU
# (React on QuickJS), so a T4 or an A10 draws them for the least a frame; Cycles gets the most samples a dollar on an
# L40S or an RTX PRO 6000 (an A100 or H100 has no RT cores: a quarter of that). L4s were scarce (a 254 s start).
RAEA_GPUS = os.environ.get("RAEA_FARM_RAEA_GPUS", "T4,A10,L4").split(",")
BLENDER_GPUS = os.environ.get("RAEA_FARM_BLENDER_GPUS", "L40S,RTX-PRO-6000,L4").split(",")
GPUS = int(os.environ.get("RAEA_FARM_GPUS", "10"))  # Modal Starter's GPU limit; Team's is 50
# one job's GPUs unless it asks for more: a 1,150-frame cut took all 10 (each drawing 10-20 s), so every other render in
# the workspace queued behind it with nothing said (11-30, StreetTalk's three agents); 4 lets two or three render at once
JOB_GPUS = int(os.environ.get("RAEA_FARM_JOB_GPUS", "4"))
# the containers with no GPU a job's video with no 3D is drawn on at once (raea_cpu_run), and the farm's in all: no
# workspace limit holds these back as it does GPUs
# 32 since 12-01: at 8, a 34 s ad's 16 parts ran two after another on each container, 53 s of a 104 s render, and
# at 16 a 35 s one still drew for 73 s beside another job; the containers' seconds, and so the bill, are the same
JOB_CPUS = int(os.environ.get("RAEA_FARM_JOB_CPUS", "32"))
CPUS = int(os.environ.get("RAEA_FARM_CPUS", "128"))
ROOT = "/farm"
JOBS = f"{ROOT}/jobs"

image = (
    modal.Image.from_registry("debian:trixie-slim", add_python="3.12")
    .apt_install(
        "ca-certificates", "curl", "xz-utils", "zstd", "procps", "ffmpeg",
        "libasound2t64", "libfontconfig1", "fonts-noto-color-emoji", "libvulkan1", "mesa-vulkan-drivers", "vulkan-tools",
        "libxext6", "libx11-6", "libgl1", "libegl1",
        "libxi6", "libxxf86vm1", "libxfixes3", "libxrender1", "libxkbcommon0", "libsm6", "libice6",
    )
    .run_commands(
        f"set -e; f=raea-{RAEA}-linux-x86_64.tar.gz; u=https://github.com/shinyobjectz/raea/releases/download/v{RAEA}; "
        "cd /tmp && curl -fsSL -o $f $u/$f && curl -fsSL -o $f.sha256 $u/$f.sha256 && sha256sum -c $f.sha256 "
        "&& mkdir -p /opt/raea && tar -xzf $f -C /opt/raea --strip-components=1 && rm -f $f $f.sha256 "
        "&& ln -s /opt/raea/bin/raea /usr/local/bin/raea && raea --version",
        f"set -e; v={BLENDER}; curl -fsSL https://download.blender.org/release/Blender${{v%.*}}/blender-$v-linux-x64.tar.xz "
        "| tar -xJ -C /opt && ln -s /opt/blender-$v-linux-x64/blender /usr/local/bin/blender && blender -b --version | head -1",
    )
    # what this image holds, for the containers: /v1/health says it, and the module agrees with the deploy that built it
    .env({"RAEA_VERSION": RAEA})
    .pip_install("fastapi[standard]==0.121.2")
    # OpenCV's YuNet face detector (232 KB, CPU), for /v1/scene's faces: a box has no vision backend of its own
    # (raea-perceive isn't in raea's Linux build), so a face cut by a 9:16 crop went unseen
    .pip_install("opencv-python-headless==4.11.0.86", "numpy<2.3")
    .run_commands(
        "set -e; curl -fsSL -o /opt/yunet.onnx https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/"
        "face_detection_yunet/face_detection_yunet_2023mar.onnx "
        "&& echo '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4  /opt/yunet.onnx' | sha256sum -c"
    )
    # /v1/scene (11-29): what's in a frame, for raea goal check's frames and place packs (farm_scene.py): people as a
    # mask, COCO's things, words in the shot, beside YuNet's faces. Three more of OpenCV's zoo, Apache-2.0, on the CPU
    .run_commands(
        "set -e; z=https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models; "
        "curl -fsSL -o /opt/pphumanseg.onnx $z/human_segmentation_pphumanseg/human_segmentation_pphumanseg_2023mar.onnx; "
        "curl -fsSL -o /opt/yolox_s.onnx $z/object_detection_yolox/object_detection_yolox_2022nov.onnx; "
        "curl -fsSL -o /opt/ppocr_det.onnx $z/text_detection_ppocr/text_detection_en_ppocrv3_2023may.onnx; "
        "printf '%s  %s\\n' 552d8a984054e59b5d773d24b9b12022b22046ceb2bbc4c9aaeaceb36a9ddf24 /opt/pphumanseg.onnx "
        "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063 /opt/yolox_s.onnx "
        "03f550c6b406fda8bf54bd8327815f6c7e2edd98cea02348c93d879254366587 /opt/ppocr_det.onnx | sha256sum -c"
    )
    # /v1/scene's texts (11-30): RapidOCR's PP-OCRv4 reads each line of text in a frame, for raea goal check's captions
    # pack (what an export shows, held to what it says). Apache-2.0; its ONNX models ship in the wheel
    .pip_install("rapidocr_onnxruntime==1.4.4")
    .add_local_file(os.path.join(CLOUD, "image", "nvidia_icd.json"), "/usr/share/vulkan/icd.d/nvidia_icd.json", copy=True)
    # RAEA_GOAL_RENDER 0: a render here ends without raea goal check's render moment, which the box that sent it runs
    # on the export it gets back (server/offload.ts), beside the project's brief.ts
    .env({"WGPU_BACKEND": "vulkan", "NVIDIA_DRIVER_CAPABILITIES": "all", "RAEA_CLIP_CHECK": "0", "RAEA_AUDIO_MUTE": "1", "RAEA_GOAL_RENDER": "0",
          "RAEA_MODELS": "/models/raea", "RAEA_FEED_MODELS": "/models/feed", "RAEA_LIBRARY_MODELS": "/models/library",
          # a render's sound pass, for a sound its project's store doesn't have yet: TokenSynth as
          # deploy/modal/tokensynth.py installs it, its notes on the GPU (CR25); a model the volume doesn't have fails
          # the job at once instead of installing it on a GPU's clock
          "RAEA_TOKENSYNTH": "/models/tokensynth", "RAEA_TOKENSYNTH_DEVICE": "cuda", "RAEA_AUDIO_AUTOSETUP": "0",
          # Stable Audio Open small on ONNX Runtime with CUDA, as deploy/modal/sao.py installs it (CR25)
          "RAEA_SAO": "/models/sao",
          # a video's runs encoded by the ffmpeg CLI's libx264 at the quality's CRF (master 11), not openh264 at a
          # bitrate: openh264's near-blacks stepped into blocks even at master's 37.7 Mbps, raea check's blotching
          # failed every Dutch cut, and its agent re-encoded each one with x264 after the render (11-30)
          "RAEA_MEDIA": "ffmpeg"})
    # a test farm's own raea (deploy/modal/build.py: an engine change built into the volume, timed here before a release
    # carries it): RAEA_FARM_BUILD=NAME at the deploy. The live farm has none, and runs the release above
    .env({"RAEA_FARM_BUILD": os.environ.get("RAEA_FARM_BUILD", "")})
)
# raea's SDK files the box image overlays on the release (image/sdk-overlay, deploy/fly/Dockerfile), here too: the farm
# bundles each composition it's sent with its own SDK, so the box's zone-aware <Region> never reached a render (12-05,
# run 17: titles through <Title> still landed at y=154, inside the app's top 220 px). Only while the release lacks them
OVERLAY = os.path.join(CLOUD, "image", "sdk-overlay")
if os.path.isdir(os.path.join(OVERLAY, "video")):
    image = image.add_local_dir(OVERLAY, "/opt/sdk-overlay", copy=True).run_commands(
        "set -e; S=/opt/raea/share/raea/sdk; O=/opt/sdk-overlay; if [ ! -f $S/video/src/zones.ts ]; then "
        "cp $O/video/src/captions.tsx $O/video/src/index.ts $O/video/src/region.tsx $O/video/src/zones.ts "
        "$O/video/src/registry.tsx $S/video/src/ && cp $O/video/package.json $S/video/package.json && "
        "cp $O/raea/src/index.tsx $S/raea/src/index.tsx && echo 'overlay: zones'; fi"
    )
# last: files added without copy (these) can't be followed by a build step
image = image.add_local_python_source("farm_plan", "farm_media", "prices", "farm_scene", "farm_keys", "farm_proxy")

app = modal.App(os.environ.get("RAEA_FARM_APP", "raea-farm"), image=image)
vol = modal.Volume.from_name("raea-farm", create_if_missing=True, version=2)
# raea's Linux models (deploy/modal/models.sh), read where raea looks for them
models = modal.Volume.from_name("raea-models", create_if_missing=True, version=2)
logs = modal.Dict.from_name("raea-farm-logs", create_if_missing=True)
# the farm's token (RAEA_CLOUD_TOKEN), its own: a CPU box names it as RAEA_CLOUD_GPU_TOKEN
secret = modal.Secret.from_name(os.environ.get("RAEA_FARM_SECRET", "raea-farm"))
# /v1/words hears with this Modal app (words.py), in the languages Parakeet TDT v3 knows (its 25 European ones);
# others, and any failure, go to Whisper on OpenRouter
WORDS_APP = os.environ.get("RAEA_WORDS_APP", "raea-words")
WORDS_LANGUAGES = {"bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk"}
# OPENROUTER_API_KEY for /v1/words: raea cloud's own key, the one its library index transcribes with
words_secret = modal.Secret.from_name(os.environ.get("RAEA_FARM_WORDS_SECRET", "raea-farm-words"))
# GROQ_API_KEY (12-03, Shane: "if we are going to use whisper, use groq"): the same Whisper large-v3, many times faster
groq_secret = modal.Secret.from_name(os.environ.get("RAEA_FARM_GROQ_SECRET", "raea-farm-groq"))
GROQ_WHISPER = os.environ.get("RAEA_GROQ_WHISPER", "whisper-large-v3")
# a CPU render (the coordinator's sound pass) on lavapipe, with EGL's vendors hidden (docs/cloud.feature CL13)
CPU_ENV = {"VK_DRIVER_FILES": "/usr/share/vulkan/icd.d/lvp_icd.json", "__EGL_VENDOR_LIBRARY_DIRS": "/nonexistent"}


# NVIDIA's shader cache and Cycles' kernels on the farm's volume, so a GPU's start reuses what an earlier one compiled
CACHES = {"__GL_SHADER_DISK_CACHE": "1", "__GL_SHADER_DISK_CACHE_PATH": f"{ROOT}/cache/nvidia", "__GL_SHADER_DISK_CACHE_SKIP_CLEANUP": "1",
          "__GL_SHADER_DISK_CACHE_SIZE": str(4 << 30), "XDG_CACHE_HOME": f"{ROOT}/cache/xdg",
          # but a composition's bundle on this container's own disk (12-05, Dutch run 6: a job's 32 parts each missed the
          # shared cache at once, wrote the same file and committed it, and parts that read it mid-commit got zeros:
          # "bundle.js: String contained internal null bytes", up to 23 of a cut's 32 parts sent back to the 10 GPUs)
          "RAEA_BUNDLE_CACHE": "/tmp/raea-bundles"}


# the scene reader's models, loaded once a container (/v1/scene)
SCENE = None
# one reading at a time a container: the models aren't safe to run from two threads
SCENE_LOCK = threading.Lock()

# when this container's Python started, for the job's bill (farm_plan.Bill)
BOOTED = time.time()


# what this container's last run used: cores busy on average (its processes' CPU time over the run's time) and the
# biggest of them at its peak, for the job's last line (farm_plan.Bill), so what a GPU container reserves
# (farm_plan.RESERVED) is held against what renders take (11-29: CPU and memory were 65% on top of the farm's GPU bill)
USED = {}


def life():
    return {"task": os.environ.get("MODAL_TASK_ID", ""), "boot": BOOTED, "end": time.time(), **USED}


def run(cmd, cwd=None, env=None, timeout=6 * 3600):
    t = time.time()
    for d in (CACHES["__GL_SHADER_DISK_CACHE_PATH"], CACHES["XDG_CACHE_HOME"], CACHES["RAEA_BUNDLE_CACHE"]):
        os.makedirs(d, exist_ok=True)
    build = os.environ.get("RAEA_FARM_BUILD")
    if build and cmd[0] == "raea":
        # the build's raea, with the release's own files as its home
        cmd, env = [f"{ROOT}/builds/{build}/raea", *cmd[1:]], {"RAEA_HOME": "/opt/raea/share/raea", **(env or {})}
    u0 = resource.getrusage(resource.RUSAGE_CHILDREN)
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env={**os.environ, "HOME": "/tmp/home", **CACHES, **(env or {})}, timeout=timeout)
    u1, s = resource.getrusage(resource.RUSAGE_CHILDREN), time.time() - t
    USED.update(cores=round((u1.ru_utime + u1.ru_stime - u0.ru_utime - u0.ru_stime) / max(s, 0.001), 2), peak_mb=round(u1.ru_maxrss / 1024))
    return r.returncode, r.stdout + r.stderr, s


def snapshot(d):
    # each file's stat is a trip to the volume (about 19 ms): one after another, 511 files took 9.7 s at each end of
    # every job, drawn or not (12-01). Asked 32 at once
    from concurrent.futures import ThreadPoolExecutor

    paths = [os.path.join(base, f) for base, _, files in os.walk(d) for f in files]

    def one(p):
        try:
            s = os.stat(p)
        except OSError:  # a link that points nowhere here (a box's kits/ link to its cache): not a file of the job's
            return None
        return os.path.relpath(p, d), f"{s.st_size}:{s.st_mtime_ns}"

    with ThreadPoolExecutor(32) as pool:
        return dict(x for x in pool.map(one, paths) if x)


class Log:
    """The job's output for GET /v1/jobs/ID: the coordinator is its only writer."""

    def __init__(self, id):
        self.id, self.lines = id, []

    def __call__(self, text, err=False):
        self.lines.append({"err" if err else "out": text if text.endswith("\n") else text + "\n"})
        logs[self.id] = self.lines

    def end(self, code):
        logs[f"{self.id}:exit"] = code


# a GPU stays up this long after its last run, billed (farm_plan.SCALEDOWN): at 60 s, the farm's jobs of 11-17 billed
# about five times their GPUs' working seconds
SCALEDOWN = 2
# a container with no GPU stays up this long: an agent renders its cuts one after another and each again after an
# edit, and at 2 s every render's containers started cold, about 20 s of a 54 s draw (12-01). A minute of 16 idle ones
# is about $0.06, which a job's own bill (farm_plan.Bill) leaves out: the next job may be the one that uses it. 180 since
# 12-03: an agent renders all its cuts at once, then each one its fix touched a minute or two later, and every one of
# those started cold at 60 (Shane: "no workflow should take more than 20 minutes")
CPU_SCALEDOWN = 180


def on(gpus, job):
    import sys

    if HERE not in sys.path:  # at a deploy this file is loaded by path; in a container the image carries the module
        sys.path.insert(0, HERE)
    import farm_plan

    cpu, gib = farm_plan.RESERVED[job]
    return dict(gpu=gpus, cpu=cpu, memory=gib * 1024, volumes={ROOT: vol, "/models": models}, timeout=6 * 3600, max_containers=GPUS, scaledown_window=SCALEDOWN)


def reserved(job):
    import sys

    if HERE not in sys.path:
        sys.path.insert(0, HERE)
    import farm_plan

    return farm_plan.RESERVED[job]


farm_cpu = reserved("cpu")


def raea_path():
    """The raea a job runs: a test farm's build (RAEA_FARM_BUILD), else the release in the image"""
    build = os.environ.get("RAEA_FARM_BUILD")
    return f"{ROOT}/builds/{build}/raea" if build else shutil.which("raea") or "/usr/local/bin/raea"


def kind():
    """This container's GPU by its price list name (prices.py), for the planner's estimate; "CPU" with none."""
    import prices

    try:
        name = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True).stdout
    except FileNotFoundError:
        return "CPU"
    # a GPU whose name isn't in the price list is still a GPU ("", which the planner prices as its fallback GPU): 11-30,
    # `or "CPU"` here priced one of a GPU job's containers as a CPU's
    return prices.kind_of(name)


def work_ms(out):
    """What raea's own clocks (RAEA_TIMES) say a run's frames took in all, ms: React, the page recorded and collected,
    and raea-render's pass (the clips read, the draw, the encode). None when the run didn't say."""
    a = re.search(r"raea times: react (\d+) ms, page recorded and submitted (\d+) ms, page collected and stored (\d+) ms", out)
    b = re.search(r"raea times: raea-render's render[^\n]*? (\d+) ms", out)
    return sum(map(int, a.groups())) + int(b.group(1)) if a and b else None


@app.function(**on(RAEA_GPUS, "raea"))
def raea_run(id: str, args: list[str], frames: list[int] | None = None, first: int = 0, probe: bool = False, video: bool = False, nv: bool = False) -> dict:
    """raea ARGS in the job's folder. With `frames`: those frames to the job's frames/ folder, from frame `first` on,
    as one H.264 run (frames/run-FIRST.mp4, joined by the coordinator without encoding again) when `video`, else PNGs.
    With `probe`: frame 0 and the piece's length, size and rate (its manifest). One function for all three, so the
    container that rendered frame 0 is warm for the next run. With `nv` (a piece with 3D in it, which keeps its GPU):
    NVIDIA's encoder and decoder in place of libx264 and ffmpeg's own (RAEA_NV, CR34)."""
    return raea_frames(id, args, frames, first, probe, video, {"RAEA_NV": "1"} if nv else None)


@app.function(cpu=farm_cpu[0], memory=farm_cpu[1] * 1024, volumes={ROOT: vol, "/models": models}, timeout=6 * 3600, max_containers=CPUS, scaledown_window=CPU_SCALEDOWN)
def raea_cpu_run(id: str, args: list[str], frames: list[int] | None = None, first: int = 0, probe: bool = False, video: bool = False, nv: bool = False) -> dict:
    """raea_run on a container with no GPU (lavapipe draws), for a video with no 3D in it: the planner sends those
    here after frame 0 (farm_plan.raea_render), and a run that fails here or has 3D in it goes back to a GPU."""
    return raea_frames(id, args, frames, first, probe, video, CPU_ENV)


@app.function(cpu=8, memory=8 * 1024, volumes={ROOT: vol}, timeout=3600, max_containers=CPUS, scaledown_window=SCALEDOWN)
def raea_proxy(src: str, dest: str, w: int, h: int, matrix: str) -> dict:
    """One clip's copy at the size a job draws it (farm_proxy.py), written beside the others and kept by hash"""
    import farm_proxy

    vol.reload()
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    part = f"{dest}.part-{uuid.uuid4().hex[:8]}{os.path.splitext(dest)[1]}"
    code, out, s = run(farm_proxy.command(src, part, w, h, matrix))
    if not code:
        os.replace(part, dest)
        vol.commit()
    elif os.path.exists(part):
        os.remove(part)
    return {"code": code, "out": out[-1000:], "s": s}


def stills_run(args, frames, first, work, env, seg, man):
    """A video run drawn as stills and encoded: the run's frames from `first` (its warm-up ones dropped) at the piece's
    rate (its manifest's, else 30)"""
    import farm_plan

    tmp = f"/tmp/{uuid.uuid4().hex}"
    code, out, s = run(["raea", *args, "--at", ",".join(map(str, frames)), "-o", tmp, "--manifest", man], cwd=work, env=env)
    made = sorted(n for n in os.listdir(tmp) if re.fullmatch(r"frame-\d+\.png", n)) if os.path.isdir(tmp) else []
    if code or len(made) != len(frames):
        return code or 1, out + f"\n{len(made)} of {len(frames)} stills drawn", s
    kept = f"{tmp}/kept"
    os.makedirs(kept)
    n = 0
    for i, name in enumerate(made):
        if frames[i] >= first:
            os.replace(os.path.join(tmp, name), f"{kept}/frame-{n:05d}.png")
            n += 1
    try:
        fps = float(json.load(open(man)).get("fps") or 30)
    except Exception:
        fps = 30.0
    c, o, _ = farm_plan.encode(kept, seg, fps, None, run, start=0, frames=n)
    shutil.rmtree(tmp, ignore_errors=True)
    return c, out + o, s


def raea_frames(id, args, frames=None, first=0, probe=False, video=False, env=None):
    vol.reload()
    work = f"{JOBS}/{id}/work"
    if probe:
        code, out, s = run(["raea", *args, "--frame", "0", "-o", "/tmp/probe.png", "--manifest", "/tmp/probe.json"], cwd=work, env=env)
        m = json.load(open("/tmp/probe.json")) if os.path.exists("/tmp/probe.json") else {}
        # what frame 0 brought up to date in the work folder (styles.gen.ts, written by raea when it's older than the
        # code), for the parts after it: uncommitted, every part's container rewrote it on the volume at once, truncating
        # it under the others, and 14 of a Dutch cut's parts refused with "couldn't bundle edit.tsx: Unterminated
        # string" (12-05, run 19: the cut was lost)
        vol.commit()
        return {"code": code, "out": out[-3000:], "s": s, "length": m.get("length"), "fps": m.get("fps"), "w": m.get("width"), "h": m.get("height"), "kind": kind(), "manifest": m, **life()}
    if frames is None:
        code, out, s = run(["raea", *args], cwd=work)
        vol.commit()
        models.commit()  # what raea fetched on first use (RAEA_FEED_MODELS), for every container after
        return {"code": code, "out": out[-4000:], "s": s}
    dest = f"{JOBS}/{id}/frames"
    os.makedirs(dest, exist_ok=True)
    if video:
        seg = f"/tmp/run-{first:05d}.mp4"
        # the run's own manifest (its frames, each sound cut to them): the coordinator joins the runs' into the render's
        # (farm_plan.joined), so a cut's whole edit comes back, not frame 0's alone (11-29, Dutch)
        man = f"/tmp/run-{first:05d}.json"
        code, out, s = run(["raea", *args, "--at", ",".join(map(str, frames)), "-o", seg, "--manifest", man], cwd=work, env={**(env or {}), "RAEA_TIMES": "1"})
        # a piece whose --at draws only stills (a game's, 12-05: "/tmp/run-00024.mp4: The file extension .mp4 was not
        # recognized as an image format" on every run, and a playable's capture never came back): its frames as stills,
        # encoded here into the run's H.264 part, as a Blender run's are
        if code and "not recognized as an image format" in out:
            code, out, s = stills_run(args, frames, first, work, env, seg, man)
        if os.path.exists(seg):
            shutil.move(seg, f"{dest}/run-{first:05d}.mp4")
        vol.commit()
        ms = re.search(r"([\d.]+) ms a frame", out)
        try:
            m = json.load(open(man))
        except Exception:
            m = None
        return {"code": code, "out": out[-2000:], "s": s, "frames": len(frames), "first": first, "ms": float(ms.group(1)) if ms else None, "work_ms": work_ms(out), "kind": kind(), "manifest": m, **life()}
    tmp = f"/tmp/{uuid.uuid4().hex}"
    code, out, s = run(["raea", *args, "--at", ",".join(map(str, frames)), "-o", tmp], cwd=work, env=env)
    # raea names --at's stills in order (frame-00000.png is the first frame asked for), beside its manifest
    made = sorted(n for n in os.listdir(tmp) if re.fullmatch(r"frame-\d+\.png", n)) if os.path.isdir(tmp) else []
    # a frame's time from when the stills were written (raea's stills path doesn't say it), the start excluded
    t = [os.stat(os.path.join(tmp, n)).st_mtime for n in made]
    ms = 1000 * (t[-1] - t[0]) / (len(t) - 1) if len(t) > 1 else None
    # the run's warm-up frames (those before `first`) are dropped
    for i, name in enumerate(made):
        if frames[i] >= first:
            shutil.move(os.path.join(tmp, name), f"{dest}/frame-{frames[i]:05d}.png")
    vol.commit()
    return {"code": code, "out": out[-2000:], "s": s, "frames": len(made), "first": first, "ms": ms, "kind": kind(), **life()}


BLENDER_SETUP = """
import bpy, json, sys
s = bpy.context.scene
a = json.loads(sys.argv[sys.argv.index("--") + 1])
if a.get("samples"): s.cycles.samples = a["samples"]
if s.render.engine == "CYCLES":
    p = bpy.context.preferences.addons["cycles"].preferences
    p.compute_device_type = "OPTIX"
    p.get_devices()
    for d in p.devices:
        d.use = d.type == "OPTIX"
    s.cycles.device = "GPU"
print("RAEA_INFO " + json.dumps({"start": s.frame_start, "end": s.frame_end, "fps": s.render.fps / s.render.fps_base,
    "w": s.render.resolution_x * s.render.resolution_percentage // 100, "h": s.render.resolution_y * s.render.resolution_percentage // 100,
    "engine": s.render.engine, "samples": s.cycles.samples}))
"""


@app.function(**on(BLENDER_GPUS, "blender"))
def blender_run(id: str, blend: str, start: int, end: int, opts: dict) -> dict:
    vol.reload()
    work = f"{JOBS}/{id}/work"
    dest = f"{JOBS}/{id}/frames"
    os.makedirs(dest, exist_ok=True)
    cmd = ["blender", "-b", blend, "--python-expr", BLENDER_SETUP, "-o", f"{dest}/frame-#####", "-F", "PNG", "-s", str(start), "-e", str(end), "-a", "--", json.dumps(opts)]
    code, out, s = run(cmd, cwd=work)
    # a video's frames: this run's H.264 part, encoded here on this GPU's CPUs while the others render theirs
    if not code and opts.get("video"):
        import farm_plan

        seg = f"{dest}/run-{start:05d}.mp4"
        pngs = [f"{dest}/frame-{f:05d}.png" for f in range(start, end + 1)]
        c, o, _ = farm_plan.encode(dest, seg, opts["fps"], None, run, start=start, frames=end - start + 1)
        code, out = (c, out + o) if c else (0, out)
        for p in pngs:
            if os.path.exists(p):
                os.remove(p)
    vol.commit()
    times = [int(m) * 60 + float(x) for m, x in re.findall(r"Time: (\d+):([\d.]+)", out)]
    return {"code": code, "out": out[-2000:], "s": s, "frames": end - start + 1, "render_s": times, "kind": kind(), **life()}


@app.function(cpu=2, memory=4096, volumes={ROOT: vol}, timeout=24 * 3600, secrets=[secret])
def coordinate(id: str, args: list[str], opts: dict):
    import farm_media
    import farm_plan

    log = Log(id)
    log(f"raea farm: raea {' '.join(args)}")
    t_start = [time.time()]
    vol.reload()
    t_start.append(time.time())
    work = f"{JOBS}/{id}/work"
    try:
        farm_media.fetch(work, f"{ROOT}/blobs", log)
    except Exception as e:  # a file that didn't come, or came back as another: the job doesn't run
        log(f"raea farm: {e}", err=True)
        open(f"{JOBS}/{id}/changed.txt", "w").close()  # nothing made: /out answers with an empty tar
        vol.commit()
        log.end(1)
        return
    # the media just linked (or fetched) into the job, committed before any GPU container reloads to render it: without
    # this a still on this container found the footage and every GPU run of a video didn't ("No such file", 11-25)
    t_start.append(time.time())
    vol.commit()
    t_start.append(time.time())
    before = snapshot(work)
    t_start.append(time.time())
    # where a job's start goes, said when it's slow, as its end is
    if t_start[-1] - t_start[0] > 5:
        d = [b - a for a, b in zip(t_start, t_start[1:])]
        log(f"raea farm: the job's start took {sum(d):.0f} s: reloading {d[0]:.1f} s, its media {d[1]:.1f} s, saving {d[2]:.1f} s, listing its files {d[3]:.1f} s")
    try:
        # a video's frames' keys (farm_keys.py): its runs kept by them under the raea that drew them (a release's
        # version and the build's own file, so a new engine starts a store of its own; kept=0 draws every frame), and
        # its clips read from copies at the size they're drawn (farm_proxy.py, made on containers with no GPU)
        exe = os.path.realpath(raea_path())
        st = os.stat(exe)
        opts = {**opts, "keys": f"{ROOT}/kept", "raea": f"{exe}:{st.st_size}:{int(st.st_mtime)}", "proxies": f"{ROOT}/proxies", "proxy_commit": vol.commit,
                "proxy_make": lambda todo: raea_proxy.starmap(todo, order_outputs=False, return_exceptions=True)}
        code = farm_plan.dispatch(args, {**opts, "id": id}, work, log, raea_run, blender_run, CPU_ENV, run, vol.reload, raea_cpu_run if opts.get("cpus") else None)
    except Exception as e:  # the job's own failure, said in its log; the farm goes on
        log(f"raea farm: {e!r}", err=True)
        code = 1
    t_end = [time.time()]
    vol.commit()
    t_end.append(time.time())
    # what the job's GPU containers committed (a whole render's stills, its folder output) is only seen here after a
    # reload: without it a render to a folder came back empty while a joined .mp4, written here, came back (11-20).
    # Another job's open files in this coordinator refuse a reload (ConflictError, 11-21: a 500 for the box): try again,
    # and if it still won't, go on with what this container sees rather than lose a finished render
    for pause in (0.5, 1, 2, 4, 0):
        try:
            vol.reload()
            break
        except Exception as e:  # modal.exception.ConflictError
            if not pause:
                log(f"raea farm: the volume wouldn't reload ({e}); returning what this container sees", err=True)
            else:
                time.sleep(pause)
    t_end.append(time.time())
    after = snapshot(work)
    t_end.append(time.time())
    changed = [p for p, v in after.items() if before.get(p) != v]
    if opts.get("media"):
        # the job's media stays here until the box names where in R2 it goes (POST media); the rest comes back in /out
        media = farm_media.outputs(work, changed)
        with open(f"{JOBS}/{id}/media.json", "w") as f:
            json.dump(media, f)
        kept = {m["path"] for m in media}
        changed = [p for p in changed if p not in kept]
    with open(f"{JOBS}/{id}/changed.txt", "w") as f:
        f.write("".join(p + "\n" for p in changed))
    shutil.rmtree(f"{JOBS}/{id}/frames", ignore_errors=True)
    t_end.append(time.time())
    vol.commit()
    t_end.append(time.time())
    # where a job's end goes, said when it's slow (12-01: 17-60 s between the join and the box hearing it's done)
    if t_end[-1] - t_end[0] > 5:
        d = [b - a for a, b in zip(t_end, t_end[1:])]
        log(f"raea farm: the job's end took {sum(d):.0f} s: saving {d[0]:.1f} s, reloading {d[1]:.1f} s, listing what changed {d[2]:.1f} s, clearing its frames {d[3]:.1f} s, saving again {d[4]:.1f} s")
    log.end(code)


def seams(g):
    """a split screen's seams: rows (h) or columns (v) where the picture jumps across nearly all of the frame, as a
    cut between two pictures does and nothing filmed does (a caption's box spans part of it, a horizon is soft)"""
    import numpy as np

    found = []
    for axis, d in (("h", np.abs(np.diff(g, axis=0))), ("v", np.abs(np.diff(g, axis=1)).T)):
        n = d.shape[0]
        share = (d > 24).mean(axis=1)
        for i in range(int(n * 0.08), int(n * 0.92)):
            if share[i] > 0.7 and share[i] >= share[max(i - 1, 0)] and share[i] >= share[min(i + 1, n - 1)]:
                found.append([axis, i + 1, round(float(share[i]), 2)])
    return found


def read_scenes(frames):
    """Each base64 JPEG's scene (farm_scene.Scene.read and its seams), None for one that isn't a picture"""
    import base64
    import cv2
    import numpy as np
    import farm_scene

    global SCENE
    with SCENE_LOCK:
        if SCENE is None:
            SCENE = farm_scene.Scene()
        out = []
        for b64 in frames:
            im = cv2.imdecode(np.frombuffer(base64.b64decode(b64), np.uint8), cv2.IMREAD_COLOR)
            if im is None:
                out.append(None)
                continue
            r = SCENE.read(im)
            r["seams"] = seams(cv2.cvtColor(im, cv2.COLOR_BGR2GRAY).astype(np.int16))
            out.append(r)
    return out


# A cut's frames went through the API's one core one after another, inside its event loop: 70 frames of a 35 s ad took
# 37-47 s, and for that long every other call waited (a render's start 48 s, /v1/health 41 s, each job's follow; 12-01).
# More than SCENE_HERE frames are shared out to these, SCENE_PART each; fewer are read in the API on a thread.
SCENE_HERE = 4
SCENE_PART = 6


@app.function(cpu=2, memory=4096, timeout=600, max_containers=CPUS, scaledown_window=60)
def scene_run(frames: list[str]) -> list:
    return read_scenes(frames)


@app.function(cpu=1, memory=4096, volumes={ROOT: vol}, secrets=[secret, words_secret, groq_secret], timeout=3600)
@modal.concurrent(max_inputs=32)
@modal.asgi_app()
def api():
    import asyncio

    from fastapi import FastAPI, HTTPException, Request
    from fastapi.responses import JSONResponse, PlainTextResponse, Response

    web = FastAPI()
    token = os.environ["RAEA_CLOUD_TOKEN"]

    # This container serves many requests at once, and a volume reload refuses while any of them has a file open
    # (ConflictError) and, when it goes ahead, takes /farm away from a request mid-write (PermissionError making a
    # job's folder). 11-25: StreetTalk's renders lost a finished job's results (GET out: 500) and failed to start
    # (POST jobs: 500) whenever two agents rendered together. So requests that touch the volume share it, and a
    # reload waits until none of them is in it.
    class Gate:
        # 12-04 (one-check proof, 12 cuts in flight): blob uploads and other requests kept the volume in use without a
        # break, a reload waited for none of them to be in it, and GET out sat behind it past Modal's 150 s web limit:
        # 408, and Elfster's finished cut was lost. So a waiting reload holds new users back (it goes next), a reload
        # that starts after a request asked for one serves that request too, and a wait has a limit (a 503, asked again)
        def __init__(self):
            self.users = 0
            self.reloading = False
            self.waiting = 0
            self.begun = 0  # reloads started
            self.fresh = 0  # the latest reload that worked, by its start
            self.cond = asyncio.Condition()

        @contextlib.asynccontextmanager
        async def use(self):
            async with self.cond:
                await self.cond.wait_for(lambda: not self.reloading and not self.waiting)
                self.users += 1
            try:
                yield
            finally:
                async with self.cond:
                    self.users -= 1
                    self.cond.notify_all()

        async def reload(self, wait: bool = True, within: "float | None" = None) -> bool:
            """the volume as other containers committed it; with wait=False skipped (False) while the volume is in use,
            and False when `within` seconds pass first"""
            async with self.cond:
                if not wait and (self.users or self.reloading or self.waiting):
                    return False
                want = self.begun + 1
                self.waiting += 1
                try:
                    ready = lambda: self.fresh >= want or (not self.users and not self.reloading)
                    if within is None:
                        await self.cond.wait_for(ready)
                    else:
                        await asyncio.wait_for(self.cond.wait_for(ready), within)
                except asyncio.TimeoutError:
                    return False
                finally:
                    self.waiting -= 1
                    self.cond.notify_all()
                if self.fresh >= want:
                    return True
                self.reloading = True
                self.begun += 1
                mine = self.begun
            ok = False
            try:
                for pause in (0.5, 1, 2, 4, 0):
                    try:
                        await vol.reload.aio()
                        ok = True
                        return True
                    except Exception as e:  # modal.exception.ConflictError: a file open elsewhere in this container
                        if not pause:
                            print(f"raea farm: the volume wouldn't reload: {e}")
                            return False
                        await asyncio.sleep(pause)
                return False
            finally:
                async with self.cond:
                    self.reloading = False
                    if ok:
                        self.fresh = mine
                    self.cond.notify_all()

    gate = Gate()
    # under Modal's 150 s web request limit, past which the request is lost (408) and a box can't ask again
    RELOAD_WAIT_S = 100

    async def reloaded():
        """the coordinator's commits seen here, or a 503 the box tries again on (the job is still all here)"""
        if not await gate.reload(within=RELOAD_WAIT_S):
            raise HTTPException(503, "the farm's volume is busy: try again")

    def check(req: Request):
        got = req.headers.get("authorization", "").removeprefix("Bearer ") or req.query_params.get("token", "")
        if got != token:
            raise HTTPException(401, "a raea cloud token is needed (Authorization: Bearer)")

    @web.get("/healthz")
    def healthz():
        return PlainTextResponse("ok")

    @web.get("/v1/health")
    def health(req: Request):
        check(req)
        return {"raea": RAEA, "blender": BLENDER, "device": {"renders": "gpu", "name": f"raea on {'/'.join(RAEA_GPUS)}, Blender on {'/'.join(BLENDER_GPUS)}, up to {GPUS} at once"}, "farm": True, "jobs": []}

    # what's said in a piece of sound, word by word, for a box's `raea words` (server/words.ts): a box has no
    # transcriber of its own (raea's is parakeet-mlx, Mac only), so the same model on a GPU hears it here (raea-words),
    # Whisper large-v3 on OpenRouter when that can't. The body is one MP3 piece (16 kHz mono,
    # at most 10 minutes; the box cuts the pieces), the answer its words in the piece's own seconds. 11-25, Shane: "give
    # it whatever we use for indexing and libraries and sync", so agents check the words their cuts say.

    @web.post("/v1/scene")
    async def scene(req: Request):
        """what's in a video's frames, for raea goal check's frames and place packs and `raea make place` (farm_scene.py): the body is
        {"frames": [base64 JPEG, ...]} (at most 400), the answer each frame's size, its faces and split-screen seams
        (each face [x, y, w, h, "face", score]), a grid of where people are, and its things
        (COCO's, and words in the shot as "text") as [x, y, w, h, label, score], and each line of text read as texts
        [x, y, w, h, "the text", score], in that frame's pixels"""
        check(req)
        body = await req.json()
        frames = body.get("frames") if isinstance(body, dict) else None
        if not isinstance(frames, list) or not frames:
            raise HTTPException(400, 'the body is {"frames": [base64 JPEG, ...]}')
        if len(frames) > 400:
            raise HTTPException(413, "at most 400 frames a call")
        if len(frames) <= SCENE_HERE:
            out = await asyncio.to_thread(read_scenes, frames)
        else:
            parts = [frames[i:i + SCENE_PART] for i in range(0, len(frames), SCENE_PART)]
            out = [r async for part in scene_run.map.aio(parts) for r in part]
        return {"model": "pphumanseg-2023mar+yolox-s-2022nov+ppocrv3-db-2023may+yunet-2023mar+rapidocr-ppocrv4", "frames": out}

    @web.post("/v1/words")
    async def words(req: Request):
        import base64
        import json as _json
        import urllib.error
        import urllib.request

        check(req)
        key = os.environ.get("OPENROUTER_API_KEY", "")
        groq = os.environ.get("GROQ_API_KEY", "")
        if not key and not groq:
            raise HTTPException(503, "the farm has no Whisper key for words (Modal secrets raea-farm-groq, raea-farm-words)")
        mp3 = await req.body()
        if not mp3:
            raise HTTPException(400, "the body is the sound: an MP3, 16 kHz mono, at most 10 minutes")
        if len(mp3) > 24 << 20:
            raise HTTPException(413, "a piece is at most 24 MB: send 10-minute pieces at 32 kb/s")
        body = {"model": "openai/whisper-large-v3", "input_audio": {"data": base64.b64encode(mp3).decode(), "format": "mp3"}, "response_format": "verbose_json", "timestamp_granularities": ["word", "segment"]}
        if req.query_params.get("language"):
            body["language"] = req.query_params["language"]

        def ask_groq():
            fields = [("model", GROQ_WHISPER), ("response_format", "verbose_json"), ("timestamp_granularities[]", "word"), ("timestamp_granularities[]", "segment")]
            if req.query_params.get("language"):
                fields.append(("language", req.query_params["language"]))
            b = "raea" + os.urandom(12).hex()
            data = b"".join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields)
            data += f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="piece.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n'.encode() + mp3 + f"\r\n--{b}--\r\n".encode()
            r = urllib.request.Request("https://api.groq.com/openai/v1/audio/transcriptions", data=data, headers={"authorization": f"Bearer {groq}", "content-type": f"multipart/form-data; boundary={b}", "user-agent": "raea-farm"})
            try:
                with urllib.request.urlopen(r, timeout=300) as f:
                    return 200, _json.load(f)
            except urllib.error.HTTPError as e:
                return e.code, {"error": e.read()[:500].decode("utf8", "replace")}

        def ask():
            if groq:
                code, got = ask_groq()
                if code == 200 or not key:
                    return code, {**got, "_model": f"groq/{GROQ_WHISPER}"}
                print(f"words: Groq said {code}, so OpenRouter hears it: {got.get('error', '')[:200]}", flush=True)
            r = urllib.request.Request("https://openrouter.ai/api/v1/audio/transcriptions", data=_json.dumps(body).encode(), headers={"authorization": f"Bearer {key}", "content-type": "application/json", "x-title": "raea cloud words"})
            try:
                with urllib.request.urlopen(r, timeout=300) as f:
                    return 200, _json.load(f)
            except urllib.error.HTTPError as e:
                return e.code, {"error": e.read()[:500].decode("utf8", "replace")}

        # raea-words first (words.py, 12-03): Parakeet on a GPU, each word's edges on its sound, as raea hears on a Mac.
        # Whisper's word times are guessed (StreetTalk's out points sat on them, mid-word); it stays as the fallback
        if not req.query_params.get("language") or req.query_params["language"] in WORDS_LANGUAGES:
            try:
                hear = modal.Cls.from_name(WORDS_APP, "Hear")
                return await hear().words.remote.aio(mp3)
            except Exception as e:
                print(f"words: {WORDS_APP} failed, so Whisper hears it: {str(e)[-300:]}", flush=True)
        code, got = await asyncio.to_thread(ask)
        if code != 200:
            raise HTTPException(502, f"Whisper said {code}: {got.get('error', '')}")
        ws = [{"text": w.get("word", "").strip(), "start": float(w.get("start", 0)), "end": float(w.get("end", w.get("start", 0)))} for w in got.get("words") or [] if w.get("word", "").strip()]
        return {"model": got.get("_model", "openai/whisper-large-v3"), "duration": got.get("duration"), "text": got.get("text", ""), "words": ws}

    @web.post("/v1/jobs")
    async def start(req: Request):
        check(req)
        args = json.loads(req.query_params.get("args", "null"))
        if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
            raise HTTPException(400, "args must be a JSON array of strings: raea's own arguments")
        q = req.query_params
        opts = {"gpus": min(int(q.get("gpus", JOB_GPUS)), GPUS), "cpus": min(int(q.get("cpus", JOB_CPUS)), CPUS), "kept": q.get("kept", "1") != "0", "gpu": q.get("gpu"), "max_usd": float(q["max_usd"]) if "max_usd" in q else None, "media": q.get("media") == "1"}
        id = str(uuid.uuid4())
        work = f"{JOBS}/{id}/work"
        async with gate.use():
            os.makedirs(work)
            tar = f"{JOBS}/{id}/in.tar"
            with open(tar, "wb") as f:
                async for chunk in req.stream():
                    f.write(chunk)
            # GNU tar reads the compression itself, refuses members with .. and strips a leading /
            x = await asyncio.to_thread(subprocess.run, ["tar", "-xf", tar, "-C", work, "--no-same-owner", "--no-same-permissions"], capture_output=True, text=True)
            os.remove(tar)
            if x.returncode:
                shutil.rmtree(f"{JOBS}/{id}", ignore_errors=True)
                raise HTTPException(400, f"the folder didn't unpack: {x.stderr.strip()}")
            await vol.commit.aio()
        await logs.put.aio(id, [])
        await coordinate.spawn.aio(id, args, opts)
        return {"id": id}

    # a project's footage by hash, sent once (11-25: StreetTalk's 1.9 GB of interviews went in every render's tar, even
    # one frame's, and three at once ran the box out of memory): the box asks which the farm has, PUTs the rest, and a
    # job's .raea-cloud-media.json names them with no href (farm_media.fetch uses them from the cache)
    @web.post("/v1/blobs/have")
    async def blobs_have(req: Request):
        check(req)
        objects = (await req.json()).get("objects") or []
        await gate.reload(wait=False)  # the volume in use: what this container sees will do (a blob it lacks is sent again)
        have = []
        async with gate.use():
            for o in objects[:5000]:
                oid, size = str(o.get("oid", "")), int(o.get("size", -1))
                blob = f"{ROOT}/blobs/{oid}"
                if len(oid) == 64 and all(c in "0123456789abcdef" for c in oid) and os.path.exists(blob) and os.path.getsize(blob) == size:
                    have.append(oid)
        return {"have": have}

    @web.put("/v1/blobs/{oid}")
    async def blob_put(oid: str, req: Request):
        import hashlib

        check(req)
        if len(oid) != 64 or any(c not in "0123456789abcdef" for c in oid):
            raise HTTPException(400, "not an object id: 64 hex characters")
        size = int(req.query_params.get("size", "-1"))
        async with gate.use():
            os.makedirs(f"{ROOT}/blobs", exist_ok=True)
            blob = f"{ROOT}/blobs/{oid}"
            if os.path.exists(blob) and os.path.getsize(blob) == size:
                return {"oid": oid, "bytes": size, "had": True}
            tmp = f"{blob}.up-{uuid.uuid4().hex[:8]}"
            h = hashlib.sha256()
            n = 0
            try:
                with open(tmp, "wb") as f:
                    async for chunk in req.stream():
                        h.update(chunk)
                        f.write(chunk)
                        n += len(chunk)
                if h.hexdigest() != oid or n != size:
                    raise HTTPException(400, f"the file came as {h.hexdigest()[:12]}… ({n} bytes), not {oid[:12]}… ({size} bytes)")
                os.replace(tmp, blob)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
            await vol.commit.aio()
        return {"oid": oid, "bytes": n}

    @web.get("/v1/jobs/{id}")
    async def follow(id: str, req: Request):
        check(req)
        start = int(req.query_params.get("from", 0))
        until = time.time() + 20
        while True:
            lines = await logs.get.aio(id)
            if lines is None:
                raise HTTPException(404, "no such job")
            code = await logs.get.aio(f"{id}:exit")
            if len(lines) > start or code is not None or time.time() > until:
                body = {"log": lines[start:], "next": len(lines)}
                return JSONResponse(body if code is None else {**body, "exit": code})
            await asyncio.sleep(0.5)

    @web.get("/v1/jobs/{id}/media")
    async def media_list(id: str, req: Request):
        check(req)
        if await logs.get.aio(f"{id}:exit") is None:
            raise HTTPException(404, "no such finished job")
        await reloaded()
        async with gate.use():
            p = f"{JOBS}/{id}/media.json"
            return {"objects": json.load(open(p)) if os.path.exists(p) else []}

    @web.post("/v1/jobs/{id}/media")
    async def media_send(id: str, req: Request):
        import farm_media

        check(req)
        if await logs.get.aio(f"{id}:exit") is None:
            raise HTTPException(404, "no such finished job")
        await reloaded()
        body = await req.json()
        objects = body.get("objects") if isinstance(body, dict) else None
        if not isinstance(objects, list):
            raise HTTPException(400, "objects: [{path, oid, href, header}]")
        # said in this container's log, not the job's (its log is done, and Log would start it again)
        try:
            async with gate.use():
                return await asyncio.to_thread(farm_media.upload, f"{JOBS}/{id}/work", objects, print)
        except ValueError as e:
            raise HTTPException(400, str(e))

    @web.get("/v1/jobs/{id}/out")
    async def out(id: str, req: Request):
        check(req)
        if await logs.get.aio(f"{id}:exit") is None:
            raise HTTPException(404, "no such finished job")
        await reloaded()
        pack = {"zst": ["--zstd"], "gz": ["--gzip"], "tar": []}.get(req.query_params.get("as", "zst"), ["--zstd"])
        async with gate.use():
            r = await asyncio.to_thread(subprocess.run, ["tar", *pack, "-cf", "-", "-C", f"{JOBS}/{id}/work", "--verbatim-files-from", "-T", f"{JOBS}/{id}/changed.txt"], capture_output=True)
            shutil.rmtree(f"{JOBS}/{id}", ignore_errors=True)
            await vol.commit.aio()
        for k in (id, f"{id}:exit"):
            await logs.pop.aio(k, None)
        if r.returncode:
            raise HTTPException(500, f"the results didn't pack: {r.stderr.decode().strip()}")
        return Response(r.stdout, media_type="application/octet-stream")

    return web
