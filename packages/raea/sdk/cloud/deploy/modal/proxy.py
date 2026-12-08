# raea cloud's library proxies on Modal (index-run.ts, 12-02): a video's 540p copy, made once per version of the file and
# kept in R2 by its source's SHA-256. Its own app, beside raea-ingest's indexer, so it deploys without the indexer's
# bundle. From sdk/cloud:
#
#   MODAL_PROFILE=raea modal deploy deploy/modal/proxy.py
#
#   POST /v1/proxy-jobs {url, put, ticket}   a job: the file fetched from url, its proxy written through the Worker's
#                                            put (/u/<prefix>/) with ticket (exp=&sig=) -> {id}
#   GET  /v1/proxy-jobs/ID                   {state: running} | {state: done, sha256, proxy, bytes...} | {state: failed, error}
#   GET  /healthz
#
# Every call but /healthz carries Authorization: Bearer RAEA_INGEST_TOKEN (Modal secret raea-ingest, as raea-ingest's).

import os
import subprocess
import tempfile

import modal

app = modal.App("raea-proxy", image=modal.Image.debian_slim(python_version="3.12").apt_install("ffmpeg").pip_install("fastapi[standard]"))
secret = modal.Secret.from_name("raea-ingest")


@app.function(cpu=1, memory=1024, secrets=[secret], timeout=300, scaledown_window=120)
@modal.concurrent(max_inputs=16)
@modal.asgi_app()
def api():
    from fastapi import FastAPI, HTTPException, Request
    from fastapi.responses import PlainTextResponse

    web = FastAPI()
    token = os.environ["RAEA_INGEST_TOKEN"]

    def check(req: Request):
        if req.headers.get("authorization", "").removeprefix("Bearer ") != token:
            raise HTTPException(401, "a raea ingest token is needed (Authorization: Bearer)")

    @web.post("/v1/proxy-jobs")
    async def submit(req: Request):
        check(req)
        b = await req.json()
        if not isinstance(b.get("url"), str) or not b["url"].startswith("https://"):
            raise HTTPException(400, "url is the file's https address")
        if not isinstance(b.get("put"), str) or not b["put"].startswith("https://") or not b["put"].endswith("/") or not isinstance(b.get("ticket"), str):
            raise HTTPException(400, "put is the Worker's /u/<prefix>/ and ticket its exp=&sig=")
        call = await proxy_job.spawn.aio(b["url"], b["put"], b["ticket"])
        return {"id": call.object_id}

    @web.get("/v1/proxy-jobs/{job}")
    async def collect(job: str, req: Request):
        check(req)
        try:
            out = await modal.FunctionCall.from_id(job).get.aio(timeout=0)
        except modal.exception.FunctionTimeoutError:
            return {"state": "failed", "error": "the file took over an hour"}
        except (TimeoutError, modal.exception.TimeoutError):
            return {"state": "running"}
        except Exception as e:
            return {"state": "failed", "error": str(e)[:300]}
        return {"state": "failed", **out} if out.get("error") else {"state": "done", **out}

    @web.get("/healthz")
    def healthz():
        return PlainTextResponse("ok")

    return web


# ---- the proxy ----
# What people watch and agents look, search and rough-cut from: 540 lines on the short side (never larger than the
# original), H.264 CRF 28 veryfast, a keyframe every second so a seek lands anywhere, AAC 96 kbps stereo, faststart. On
# one StreetTalk take (4K HEVC, 254 s, 726 MB) it was 45 MB. Written into R2 by its source's SHA-256 through the
# Worker's /u/<prefix>/<file id> with a ticket (files.ts putTicket): the job holds no raea credential, and footage kept
# twice is made once. A video already that light (H.264 in MP4, 540 lines or fewer, under 2.5 Mbps) is its own proxy.
PROXY_SHORT = 540
PROXY_LIGHT_BPS = 2_500_000
PART = 64 << 20
# every proxy says what it is in its comment tag, and ffmpeg carries the tag into what's made from it: a box's renders
# and publishes read it (raea-platform harness/light.ts) so nothing made from a proxy is shown to a person as a final
LIGHT_TAG = "raea-light-copy"
AGENT = {"user-agent": "raea-ingest/1"}


def _probe(path: str) -> dict:
    import json

    r = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path], capture_output=True, text=True, timeout=120)
    try:
        return json.loads(r.stdout or "{}")
    except ValueError:
        return {}


def _picture(info: dict):
    """(width, height as shown, codec) of its first video stream, or None"""
    v = next((s for s in info.get("streams", []) if s.get("codec_type") == "video" and s.get("disposition", {}).get("attached_pic") != 1), None)
    if not v:
        return None
    w, h = int(v.get("width") or 0), int(v.get("height") or 0)
    rot = 0
    for sd in v.get("side_data_list", []) or []:
        if "rotation" in sd:
            rot = int(float(sd["rotation"]))
    rot = rot or int(float((v.get("tags") or {}).get("rotate", 0) or 0))
    if abs(rot) % 180 == 90:
        w, h = h, w
    return w, h, v.get("codec_name", "")


def _http(method: str, url: str, body=None, json_body=None, timeout=600) -> dict:
    import json
    import urllib.request

    headers = dict(AGENT)
    data = body
    if json_body is not None:
        data = json.dumps(json_body).encode()
        headers["content-type"] = "application/json"
    if data is not None:
        headers["content-length"] = str(len(data))
    with urllib.request.urlopen(urllib.request.Request(url, data=data, method=method, headers=headers), timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


@app.function(cpu=8, memory=8192, secrets=[secret], timeout=3600, max_containers=12, scaledown_window=60)
def proxy_job(url: str, put: str, ticket: str) -> dict:
    import hashlib
    import urllib.error
    import urllib.request

    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "in.media"), os.path.join(d, "proxy.mp4")
        h, got = hashlib.sha256(), 0
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=AGENT), timeout=300) as r, open(src, "wb") as f:
                while chunk := r.read(8 << 20):
                    h.update(chunk)
                    got += len(chunk)
                    f.write(chunk)
        except urllib.error.HTTPError as e:
            return {"error": f"couldn't fetch the file: {e.code}", "fetched": e.code}
        except Exception as e:
            return {"error": f"couldn't fetch the file: {e}"[:300]}
        sha = h.hexdigest()
        info = _probe(src)
        pic = _picture(info)
        fmt = info.get("format", {})
        bps = int(float(fmt.get("bit_rate") or 0)) or (int(got * 8 / float(fmt["duration"])) if float(fmt.get("duration") or 0) > 0 else 0)
        base = {"sha256": sha, "source_bytes": got, "seconds": round(float(fmt.get("duration") or 0), 2)}
        if not pic:
            return {**base, "proxy": None, "why": "no picture in it"}
        w, hgt, codec = pic
        if min(w, hgt) <= PROXY_SHORT and codec == "h264" and "mp4" in fmt.get("format_name", "") and 0 < bps <= PROXY_LIGHT_BPS:
            return {**base, "proxy": None, "why": "light enough to be its own", "width": w, "height": hgt}
        fid = f"file-{sha[:24]}"
        at = f"{put}{fid}?{ticket}"
        try:
            began = _http("POST", f"{at}&step=begin", json_body={})
        except urllib.error.HTTPError as e:
            return {"error": f"the Worker refused the proxy's upload: {e.code}"}
        if began.get("have"):
            return {**base, "proxy": fid, "kept": True}
        scale = f"scale='if(gt(iw,ih),-2,trunc(min({PROXY_SHORT},iw)/2)*2)':'if(gt(iw,ih),trunc(min({PROXY_SHORT},ih)/2)*2,-2)',format=yuv420p"
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-vf", scale, "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
             "-force_key_frames", "expr:gte(t,n_forced*1)", "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-metadata", f"comment={LIGHT_TAG}", "-movflags", "+faststart", out],
            capture_output=True, text=True, timeout=3300,
        )
        if r.returncode != 0 or not os.path.exists(out):
            return {"error": f"ffmpeg stopped ({r.returncode}): {(r.stderr or '')[-300:]}"}
        size, parts = os.path.getsize(out), []
        with open(out, "rb") as f:
            n = 1
            while chunk := f.read(PART):
                parts.append(_http("PUT", f"{at}&upload={began['upload']}&part={n}", body=chunk))
                n += 1
        done = _http("POST", f"{at}&step=complete&upload={began['upload']}", json_body={"parts": parts})
        pw = _picture(_probe(out))
        return {**base, "proxy": done.get("id", fid), "bytes": size, "width": pw[0] if pw else None, "height": pw[1] if pw else None}


