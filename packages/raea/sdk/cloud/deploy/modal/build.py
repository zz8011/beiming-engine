# A Linux raea built on Modal from a source folder, into the farm's volume (/farm/builds/NAME): how an engine change is
# measured on a test farm before a release carries it (docs/cloud-render.feature CR28). The farm's image installs the
# released raea, so without this an engine change couldn't be timed there at all. A test farm deployed with
# RAEA_FARM_BUILD=NAME runs this build's raea, with the released one's own files (share/raea) as its home:
#
#   git archive TAG | tar -x -C SRC      # the release's source; put the change's files over it
#   MODAL_PROFILE=raea modal run deploy/modal/build.py --src SRC --name NAME
#   RAEA_FARM_APP=raea-farm-m RAEA_FARM_BUILD=NAME modal deploy deploy/modal/farm.py
#
# The source's file times are kept (git archive gives every file its commit's), and cargo's registry, target folder
# and source are kept as one tar each on a volume of their own and unpacked onto the container's disk, so a second
# build compiles only the crates whose files changed. (Left as folders on the volume, cargo read the crates index one
# file at a time, about 4 a second: 13 min before it compiled anything, 11-30.)

import io
import os
import subprocess
import tarfile
import time

import modal

RUST = "1.99.1"  # rust-toolchain.toml's
# release.yml's "Linux libraries", and what cargo's build scripts call
LIBS = ["build-essential", "pkg-config", "cmake", "ninja-build", "nasm", "clang", "git", "curl", "ca-certificates", "python3",
        "libxkbcommon-dev", "libxkbcommon-x11-dev", "libasound2-dev", "libfontconfig1-dev", "libvulkan-dev", "libudev-dev", "libssl-dev"]

image = (
    # the farm image's Debian, so the build links against the libraries it runs with
    modal.Image.from_registry("debian:trixie-slim", add_python="3.12")
    .apt_install(*LIBS)
    .run_commands(f"curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain {RUST}")
    .env({"PATH": "/root/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "CARGO_HOME": "/work/cargo", "CARGO_TARGET_DIR": "/work/target",
          "RUSTUP_HOME": "/root/.rustup",
          # no debug info: the farm's copy was stripped anyway (2.8 GB with it), and the link is far shorter
          "CARGO_PROFILE_DIST_DEBUG": "0"})
)
KEPT = ("cargo", "target", "src")
app = modal.App("raea-farm-build", image=image)
farm = modal.Volume.from_name("raea-farm", create_if_missing=True, version=2)
cache = modal.Volume.from_name("raea-build", create_if_missing=True, version=2)


# (the target folder on the container's own disk, not the volume; Modal's smallest disk request is 512 GiB, so the default)
@app.function(cpu=32, memory=64 * 1024, timeout=4 * 3600, volumes={"/farm": farm, "/cache": cache})
def build(src: bytes, name: str, features: str) -> dict:
    t = time.time()
    os.makedirs("/work/src", exist_ok=True)
    for d in KEPT:
        if os.path.exists(f"/cache/{d}.tar"):
            subprocess.run(["tar", "-xf", f"/cache/{d}.tar", "-C", "/work"], check=True)
    print(f"build: the last build's folders unpacked in {time.time() - t:.0f} s", flush=True)
    # over the last build's source, in place: an unchanged file keeps its time, so its crate isn't compiled again
    with tarfile.open(fileobj=io.BytesIO(src), mode="r:gz") as tar:
        tar.extractall("/work/src", filter="tar")
    cmd = ["cargo", "build", "--profile", "dist", "--locked", "-p", "raea-cli", "--bin", "raea", "--no-default-features", "--features", features]
    print("build:", " ".join(cmd), flush=True)
    code = subprocess.run(cmd, cwd="/work/src").returncode
    out = f"/farm/builds/{name}"
    made = {}
    if not code:
        os.makedirs(out, exist_ok=True)
        for f in ("raea", "libraea_bundle.so"):
            p = f"/work/target/dist/{f}"
            # without its debug info, as the release's is (2.8 GB with it, read from the volume at every container's start)
            subprocess.run(["strip", "--strip-debug", "-o", f"{out}/{f}", p], check=True)
            made[f] = os.path.getsize(f"{out}/{f}")
        said = subprocess.run([f"{out}/raea", "--version"], capture_output=True, text=True, env={**os.environ, "RAEA_HOME": "/nonexistent"})
        made["version"] = (said.stdout + said.stderr).strip()[-200:]
        farm.commit()
    for d in KEPT:
        subprocess.run(["tar", "-cf", f"/cache/{d}.tar.part", "-C", "/work", d], check=True)
        os.replace(f"/cache/{d}.tar.part", f"/cache/{d}.tar")
    cache.commit()
    return {"code": code, "s": round(time.time() - t), "out": out, **made}


@app.function(cpu=2, memory=8 * 1024, timeout=1800, volumes={"/farm": farm})
def slim(name: str) -> dict:
    """A build already in the volume, without its debug info."""
    out = {}
    for f in ("raea", "libraea_bundle.so"):
        p = f"/farm/builds/{name}/{f}"
        subprocess.run(["strip", "--strip-debug", p], check=True)
        out[f] = os.path.getsize(p)
    farm.commit()
    return out


@app.local_entrypoint()
def main(src: str, name: str, features: str = ""):
    if not features:
        features = subprocess.run(["bash", "tools/bevy-plugins.sh", "features", "sdk/raea/bench/bevy-plugins"], cwd=src, capture_output=True, text=True).stdout.strip().splitlines()[-1]
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", compresslevel=3) as tar:
        tar.add(src, arcname=".")
    print(f"build: {len(buf.getvalue()) / 1e6:.0f} MB of source, features {features}")
    print(build.remote(buf.getvalue(), name, features))
