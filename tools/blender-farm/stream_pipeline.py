#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""帧级流式无损 EXR 校验 → float32 OCIO（dither=0.0）→ 有序 ffmpeg 编码管线。"""
from __future__ import annotations

import os, struct, subprocess, time

EXR_MAGIC = b"\x76\x2f\x31\x01"
COMPRESSION_NAMES = {0: "NONE", 1: "RLE", 2: "ZIPS", 3: "ZIP", 4: "PIZ", 5: "PXR24", 6: "B44", 7: "B44A", 8: "DWAA", 9: "DWAB", 10: "HTJ2K256", 11: "HTJ2K32"}
ALLOWED_LOSSLESS = frozenset({"NONE", "RLE", "ZIPS", "ZIP", "PIZ", "HTJ2K256", "HTJ2K32"})
FORBIDDEN_LOSSY = frozenset({"DWAA", "DWAB"})


class PipelineError(RuntimeError):
    def __init__(self, code: str, message: str, exit_code: int = 4) -> None:
        super().__init__(message)
        self.code, self.exit_code = code, exit_code


def _read_cstr(buf: bytes, pos: int) -> tuple[bytes, int]:
    end = buf.find(b"\0", pos)
    if end < 0:
        raise PipelineError("corrupt_or_illegal_exr", "OpenEXR header truncated")
    return buf[pos:end], end + 1


def _missing_channels(channels: list[str], required_channels) -> list[str]:
    req = tuple(required_channels)
    if any("." in ch for ch in req):
        return [ch for ch in req if not any(c == ch or c.endswith(f".{ch}") for c in channels)]
    groups: dict[str, set[str]] = {}
    for ch in channels:
        p, leaf = ch.rsplit(".", 1) if "." in ch else ("", ch)
        groups.setdefault(p, set()).add(leaf)
    best = list(req)
    for p in sorted(groups, key=lambda k: (k != "", not (k == "Combined" or k.endswith(".Combined")), k)):
        miss = [ch for ch in req if ch not in groups[p]]
        if not miss: return []
        if len(miss) < len(best): best = miss
    return best

def inspect_exr_header(path: str, required_channels=("R", "G", "B")) -> dict:
    """解析并强校验 OpenEXR 头：magic、dataWindow、无损 compression、chlist。"""
    if not path or not os.path.isfile(path):
        raise PipelineError("missing_artifact_or_frame", f"EXR missing: {os.path.basename(path or '')}")
    if os.path.getsize(path) < 16:
        raise PipelineError("corrupt_or_illegal_exr", "EXR truncated (<16B)")
    with open(path, "rb") as fh: raw = fh.read(1 << 20)
    if raw[:4] != EXR_MAGIC:
        raise PipelineError("corrupt_or_illegal_exr", "Bad OpenEXR magic")
    pos, width, height, codec, channels, ended = 8, None, None, None, [], False
    while pos < len(raw):
        name, pos = _read_cstr(raw, pos)
        if not name: ended = True; break
        typ, pos = _read_cstr(raw, pos)
        if pos + 4 > len(raw): raise PipelineError("corrupt_or_illegal_exr", "Truncated attr length")
        (size,) = struct.unpack_from("<i", raw, pos); pos += 4
        if size < 0 or pos + size > len(raw): raise PipelineError("corrupt_or_illegal_exr", "Truncated attr payload")
        payload, pos = raw[pos:pos + size], pos + size
        if name == b"dataWindow":
            if typ != b"box2i" or size != 16: raise PipelineError("corrupt_or_illegal_exr", "Invalid dataWindow")
            x0, y0, x1, y1 = struct.unpack("<iiii", payload)
            if x1 < x0 or y1 < y0: raise PipelineError("corrupt_or_illegal_exr", "Invalid dataWindow bounds")
            width, height = x1 - x0 + 1, y1 - y0 + 1
        elif name == b"compression":
            if typ != b"compression" or size != 1: raise PipelineError("corrupt_or_illegal_exr", "Invalid compression")
            codec = COMPRESSION_NAMES.get(payload[0], f"UNKNOWN_{payload[0]}")
        elif name == b"channels" and typ == b"chlist":
            cpos = 0
            while cpos < len(payload):
                cname, cpos = _read_cstr(payload, cpos)
                if not cname: break
                if cpos + 16 > len(payload): raise PipelineError("corrupt_or_illegal_exr", "Truncated chlist entry")
                channels.append(cname.decode("utf-8", errors="replace")); cpos += 16
    if not ended or width is None or height is None:
        raise PipelineError("corrupt_or_illegal_exr", "Incomplete EXR header")
    if codec in FORBIDDEN_LOSSY or codec not in ALLOWED_LOSSLESS:
        raise PipelineError("corrupt_or_illegal_exr", f"Illegal EXR codec: {codec}")
    missing = _missing_channels(channels, required_channels)
    if missing:
        raise PipelineError("corrupt_or_illegal_exr", f"Missing channels: {missing}")
    return {"path": path, "width": width, "height": height, "codec": codec, "channels": channels}


def apply_ocio_float32(frame_f32, *, ocio_config=None, view_transform="AgX", look="None", dither_intensity=0.0, transform_fn=None):
    """PyOpenColorIO float32 CPU 映射；硬禁 dither_intensity != 0.0 与静默 8-bit 回退。"""
    if dither_intensity != 0.0:
        raise PipelineError("contract.dither-nonzero", f"dither_intensity must be 0.0, got {dither_intensity}")
    if transform_fn is not None:
        return transform_fn(frame_f32)
    try:
        import PyOpenColorIO as ocio  # type: ignore
    except ImportError as exc:
        raise PipelineError("missing_runtime_or_gpu", "PyOpenColorIO required (no 8-bit LUT fallback)", exit_code=3) from exc
    cfg = ocio.Config.CreateFromFile(ocio_config) if ocio_config else ocio.GetCurrentConfig()
    vt = ocio.DisplayViewTransform()
    vt.setSrc(ocio.ROLE_SCENE_LINEAR)
    vt.setDisplay(cfg.getDefaultDisplay())
    vt.setView(view_transform)
    if look and look != "None":
        vt.setLooksBypass(False)
    cfg.getProcessor(vt).getDefaultCPUProcessor().applyRGB(frame_f32)
    return frame_f32


def run_streaming_pipeline(
    frames, out_mp4: str, *, fps: int = 24, encoder: str = "h264_nvenc", fallback_encoder: str = "libx264", dither_intensity: float = 0.0,
    required_channels=("R", "G", "B"), decode_fn=None, transform_fn=None, popen_fn=subprocess.Popen, clock_fn=time.monotonic, encoder_available_fn=None,
) -> dict:
    """按帧号有序流式送入 ffmpeg，失败即终止清理临时产物，成功后原子换名并回传 tail_latency_sec。"""
    if dither_intensity != 0.0:
        raise PipelineError("contract.dither-nonzero", f"dither_intensity must be 0.0, got {dither_intensity}")
    items = sorted(list(frames), key=lambda x: x["frame"])
    if not items:
        raise PipelineError("all_tests_skipped_or_zero_samples", "Streaming pipeline received 0 frames")
    chosen = encoder
    if encoder_available_fn is not None and not encoder_available_fn(encoder):
        chosen = fallback_encoder if (fallback_encoder and encoder_available_fn(fallback_encoder)) else None
        if not chosen:
            raise PipelineError("missing_runtime_or_gpu", f"No usable encoder: {encoder}/{fallback_encoder}", exit_code=3)
    raw_abs = os.path.abspath(out_mp4)
    out_dir = os.path.realpath(os.path.dirname(raw_abs) or ".")
    os.makedirs(out_dir, exist_ok=True)
    out_abs = os.path.join(out_dir, os.path.basename(raw_abs))
    if os.path.isdir(out_abs) and not os.path.islink(out_abs):
        raise PipelineError("missing_artifact_or_frame", f"Output path is a directory: {os.path.basename(out_abs)}")
    if os.path.lexists(out_abs):
        os.remove(out_abs) # 渲染前清除旧产物/软链，防新编码失败后误用旧 MP4
    tmp_mp4 = f"{out_abs}.{os.getpid()}.tmp.mp4"
    proc, last_done, expected_size, codecs = None, None, None, []
    try:
        for idx, item in enumerate(items):
            if idx > 0 and item["frame"] != items[idx - 1]["frame"] + 1:
                raise PipelineError("missing_artifact_or_frame", f"Frame gap {items[idx - 1]['frame']}->{item['frame']}")
            hdr = inspect_exr_header(item["path"], required_channels=required_channels)
            size = (hdr["width"], hdr["height"])
            if expected_size is None:
                expected_size = size
                cmd = ["ffmpeg", "-y", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s", f"{size[0]}x{size[1]}",
                       "-r", str(fps), "-i", "-", "-c:v", chosen, "-pix_fmt", "yuv420p", tmp_mp4]
                proc = popen_fn(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            elif size != expected_size:
                raise PipelineError("corrupt_or_illegal_exr", f"Frame {item['frame']} size mismatch")
            codecs.append(hdr["codec"])
            mapped = apply_ocio_float32(decode_fn(item, hdr) if decode_fn else b"", dither_intensity=dither_intensity, transform_fn=transform_fn)
            if proc.stdin is not None and mapped:
                try:
                    proc.stdin.write(mapped)
                except OSError as exc:
                    raise PipelineError("mid_run_nonzero_exit", f"encoder stdin write failed: {exc}", exit_code=1) from exc
            last_done = float(item["done_at_sec"]) if item.get("done_at_sec") is not None else clock_fn()
        rc = 1
        if proc is not None:
            # 保持 stdin 开启交由 communicate() 冲刷关闭并排空 stdout/stderr，防 ValueError 与管道死锁
            proc.communicate()
            rc = proc.returncode
        if rc != 0: raise PipelineError("mid_run_nonzero_exit", f"ffmpeg exited with code {rc}", exit_code=1)
        if not os.path.isfile(tmp_mp4) or os.path.getsize(tmp_mp4) == 0:
            raise PipelineError("missing_artifact_or_frame", "ffmpeg produced empty MP4", exit_code=1)
        os.replace(tmp_mp4, out_abs)
        t_final = clock_fn()
        return {"ok": True, "outMp4": out_abs, "encoder": chosen, "frameCount": len(items), "codecs": sorted(set(codecs)),
                "ditherIntensity": 0.0, "tail_latency_sec": round(max(0.0, t_final - (last_done if last_done is not None else t_final)), 6)}
    except Exception:
        if proc is not None and proc.poll() is None: proc.kill(); proc.wait()
        if os.path.exists(tmp_mp4): os.remove(tmp_mp4)
        raise
    finally:
        for s in (() if proc is None else (proc.stdin, proc.stdout, proc.stderr)):
            if s is not None and not s.closed:
                try: s.close()
                except OSError: pass
