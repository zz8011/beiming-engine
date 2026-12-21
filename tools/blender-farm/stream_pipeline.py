#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""帧级流式无损 EXR 校验 → float32 OCIO（dither=0.0）→ 有序 ffmpeg 编码管线。"""
from __future__ import annotations
import math, os, struct, subprocess, threading, time

EXR_MAGIC = b"\x76\x2f\x31\x01"
COMPRESSION_NAMES = {0: "NONE", 1: "RLE", 2: "ZIPS", 3: "ZIP", 4: "PIZ", 5: "PXR24", 6: "B44", 7: "B44A", 8: "DWAA", 9: "DWAB", 10: "HTJ2K256", 11: "HTJ2K32"}
ALLOWED_LOSSLESS, FORBIDDEN_LOSSY = frozenset({"NONE", "RLE", "ZIPS", "ZIP", "PIZ", "HTJ2K256", "HTJ2K32"}), frozenset({"DWAA", "DWAB"})
class PipelineError(RuntimeError):
    def __init__(self, code: str, message: str, exit_code: int = 4) -> None:
        super().__init__(message); self.code, self.exit_code = code, exit_code
def _is_num(v) -> bool: return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
def _quiet(fn) -> None:
    try: fn()
    except OSError: pass
def _read_cstr(buf: bytes, pos: int) -> tuple[bytes, int]:
    end = buf.find(b"\0", pos)
    if end < 0: raise PipelineError("corrupt_or_illegal_exr", "OpenEXR header truncated")
    return buf[pos:end], end + 1

def _drain_stderr(stream, tail: bytearray, limit: int = 4096) -> None:
    """后台实时排空子进程 stderr（仅留尾部 4 KB），防管道满导致边写 stdin 边死锁。"""
    try:
        while (chunk := stream.read(4096)):
            tail.extend(chunk.encode("utf-8", errors="replace") if isinstance(chunk, str) else chunk)
            if len(tail) > limit: del tail[:-limit]
    except (OSError, ValueError): pass

def _missing_channels(channels: list[str], required_channels) -> list[str]:
    if isinstance(required_channels, (str, bytes)): return ["invalid_required_channels"]
    try: req = tuple(required_channels)
    except TypeError: return ["invalid_required_channels"]
    if not req: return []
    groups: dict[str, set[str]] = {}
    for ch in channels:
        if not isinstance(ch, str): continue
        for r in req:
            if not isinstance(r, str) or not r: continue
            if ch == r: groups.setdefault("", set()).add(r)
            elif ch.endswith(f".{r}"): groups.setdefault(ch[:-(len(r) + 1)], set()).add(r)
    best = list(req)
    for p in sorted(groups, key=lambda k: (k != "", not (k == "Combined" or k.endswith(".Combined")), k)):
        miss = [r for r in req if r not in groups[p]]
        if not miss: return []
        if len(miss) < len(best): best = miss
    return best

def inspect_exr_header(path: str, required_channels=("R", "G", "B")) -> dict:
    """解析并强校验 OpenEXR 头：magic、dataWindow、无损 compression、chlist。"""
    if not path or not isinstance(path, (str, os.PathLike)) or not os.path.isfile(path): raise PipelineError("missing_artifact_or_frame", f"EXR missing: {os.path.basename(str(path or ''))}")
    if os.path.getsize(path) < 16: raise PipelineError("corrupt_or_illegal_exr", "EXR truncated (<16B)")
    with open(path, "rb") as fh: raw = fh.read(1 << 20)
    if raw[:4] != EXR_MAGIC: raise PipelineError("corrupt_or_illegal_exr", "Bad OpenEXR magic")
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
            cpos, ch_ended = 0, False
            while cpos < len(payload):
                cname, cpos = _read_cstr(payload, cpos)
                if not cname: ch_ended = True; break
                if cpos + 16 > len(payload): raise PipelineError("corrupt_or_illegal_exr", "Truncated chlist entry")
                channels.append(cname.decode("utf-8", errors="replace")); cpos += 16
            if not ch_ended: raise PipelineError("corrupt_or_illegal_exr", "Unterminated chlist")
    if not ended or width is None or height is None: raise PipelineError("corrupt_or_illegal_exr", "Incomplete EXR header")
    if codec in FORBIDDEN_LOSSY or codec not in ALLOWED_LOSSLESS: raise PipelineError("corrupt_or_illegal_exr", f"Illegal EXR codec: {codec}")
    missing = _missing_channels(channels, required_channels)
    if missing: raise PipelineError("corrupt_or_illegal_exr", f"Missing channels: {missing}")
    return {"path": str(path), "width": width, "height": height, "codec": codec, "channels": channels}

def apply_ocio_float32(frame_f32, *, ocio_config=None, view_transform="AgX", look="None", dither_intensity=0.0, transform_fn=None):
    """PyOpenColorIO float32 CPU 映射；硬禁 dither_intensity != 0.0 与静默 8-bit 回退。"""
    if isinstance(dither_intensity, bool) or dither_intensity != 0.0: raise PipelineError("contract.dither-nonzero", f"dither_intensity must be 0.0, got {dither_intensity}")
    if transform_fn is not None: return transform_fn(frame_f32)
    try: import PyOpenColorIO as ocio  # type: ignore
    except ImportError as exc: raise PipelineError("missing_runtime_or_gpu", "PyOpenColorIO required (no 8-bit LUT fallback)", exit_code=3) from exc
    cfg = ocio.Config.CreateFromFile(ocio_config) if ocio_config else ocio.GetCurrentConfig()
    vt = ocio.DisplayViewTransform(); vt.setSrc(ocio.ROLE_SCENE_LINEAR); vt.setDisplay(cfg.getDefaultDisplay()); vt.setView(view_transform)
    if look and look != "None": vt.setLooksBypass(False)
    cfg.getProcessor(vt).getDefaultCPUProcessor().applyRGB(frame_f32)
    return frame_f32

def run_streaming_pipeline(
    frames, out_mp4: str, *, fps: int = 24, encoder: str = "h264_nvenc", fallback_encoder: str = "libx264", dither_intensity: float = 0.0,
    required_channels=("R", "G", "B"), decode_fn=None, transform_fn=None, popen_fn=subprocess.Popen, clock_fn=time.monotonic, encoder_available_fn=None,
) -> dict:
    """按帧号有序流式送入 ffmpeg，实时排空 stderr 防死锁，失败即终止清理临时产物，成功后原子换名并回传 tail_latency_sec。"""
    if isinstance(dither_intensity, bool) or dither_intensity != 0.0: raise PipelineError("contract.dither-nonzero", f"dither_intensity must be 0.0, got {dither_intensity}")
    if not _is_num(fps) or fps <= 0: raise PipelineError("usage.bad-fps", f"Invalid fps: {fps}", exit_code=2)
    if not out_mp4 or not isinstance(out_mp4, (str, os.PathLike)): raise PipelineError("missing_artifact_or_frame", "Invalid out_mp4 path")
    raw_items = [] if frames is None else list(frames)
    if not raw_items: raise PipelineError("all_tests_skipped_or_zero_samples", "Streaming pipeline received 0 frames")
    if any(not isinstance(it, dict) or isinstance(it.get("frame"), bool) or not isinstance(it.get("frame"), int) for it in raw_items): raise PipelineError("missing_artifact_or_frame", "Invalid frame record")
    items = sorted(raw_items, key=lambda x: x["frame"])
    chosen = encoder if (encoder_available_fn is None or encoder_available_fn(encoder)) else (fallback_encoder if (fallback_encoder and encoder_available_fn(fallback_encoder)) else None)
    if not isinstance(chosen, str) or not chosen.strip(): raise PipelineError("missing_runtime_or_gpu", f"No usable encoder: {encoder}/{fallback_encoder}", exit_code=3)
    raw_abs = os.path.abspath(out_mp4); out_dir = os.path.realpath(os.path.dirname(raw_abs) or "."); os.makedirs(out_dir, exist_ok=True)
    out_abs = os.path.join(out_dir, os.path.basename(raw_abs)); tmp_mp4 = f"{out_abs}.{os.getpid()}.tmp.mp4"
    if os.path.isdir(out_abs) and not os.path.islink(out_abs): raise PipelineError("missing_artifact_or_frame", f"Output path is a directory: {os.path.basename(out_abs)}")
    for stale in (out_abs, tmp_mp4):
        if os.path.lexists(stale): os.remove(stale)  # 渲染前清除旧产物/软链与残留临时文件，防失败后误用旧 MP4
    proc, stderr_thread, stderr_tail, last_done, expected_size, codecs = None, None, bytearray(), None, None, []
    try:
        for idx, item in enumerate(items):
            if idx > 0 and item["frame"] != items[idx - 1]["frame"] + 1: raise PipelineError("missing_artifact_or_frame", f"Frame gap {items[idx - 1]['frame']}->{item['frame']}")
            hdr = inspect_exr_header(item.get("path"), required_channels=required_channels); size = (hdr["width"], hdr["height"])
            if expected_size is None:
                expected_size = size
                cmd = ["ffmpeg", "-y", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s", f"{size[0]}x{size[1]}", "-r", str(fps), "-i", "-", "-c:v", chosen, "-pix_fmt", "yuv420p", tmp_mp4]
                try: proc = popen_fn(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                except FileNotFoundError as exc: raise PipelineError("missing_runtime_or_gpu", f"ffmpeg not found: {exc}", exit_code=3) from exc
                if proc.stderr is not None: stderr_thread = threading.Thread(target=_drain_stderr, args=(proc.stderr, stderr_tail), daemon=True); stderr_thread.start()
            elif size != expected_size: raise PipelineError("corrupt_or_illegal_exr", f"Frame {item['frame']} size mismatch")
            codecs.append(hdr["codec"])
            mapped = apply_ocio_float32(decode_fn(item, hdr) if decode_fn else b"", dither_intensity=dither_intensity, transform_fn=transform_fn)
            if proc.stdin is not None and mapped:
                try: proc.stdin.write(mapped)
                except OSError as exc: raise PipelineError("mid_run_nonzero_exit", f"encoder stdin write failed: {exc}", exit_code=1) from exc
            done_at = item.get("done_at_sec")
            if done_at is not None and not _is_num(done_at): raise PipelineError("contract.tail-latency", f"Invalid done_at_sec: {done_at}")
            last_done = float(done_at) if done_at is not None else clock_fn()
        rc = 1
        if proc is not None:
            if proc.stdin is not None and not proc.stdin.closed:
                try: proc.stdin.flush(); proc.stdin.close()
                except OSError as exc: raise PipelineError("mid_run_nonzero_exit", f"encoder stdin close failed: {exc}", exit_code=1) from exc
            rc = proc.wait()
            if stderr_thread is not None: stderr_thread.join(timeout=5.0)
        if rc != 0:
            tail = stderr_tail.decode("utf-8", errors="replace").strip()
            raise PipelineError("mid_run_nonzero_exit", f"ffmpeg exited with code {rc}" + (f": {tail[-200:]}" if tail else ""), exit_code=1)
        if not os.path.isfile(tmp_mp4) or os.path.getsize(tmp_mp4) == 0: raise PipelineError("missing_artifact_or_frame", "ffmpeg produced empty MP4", exit_code=1)
        os.replace(tmp_mp4, out_abs); t_final = clock_fn()
        return {"ok": True, "outMp4": out_abs, "encoder": chosen, "frameCount": len(items), "codecs": sorted(set(codecs)),
                "ditherIntensity": 0.0, "tail_latency_sec": round(max(0.0, t_final - (last_done if last_done is not None else t_final)), 6)}
    except Exception:
        if proc is not None:
            if proc.stdin is not None and not proc.stdin.closed: _quiet(proc.stdin.close)
            if proc.poll() is None: _quiet(proc.kill); _quiet(proc.wait)
        if stderr_thread is not None: stderr_thread.join(timeout=2.0)
        if os.path.lexists(tmp_mp4): _quiet(lambda: os.remove(tmp_mp4))
        raise
    finally:
        if stderr_thread is not None and stderr_thread.is_alive(): stderr_thread.join(timeout=1.0)
        for s in (() if proc is None else (proc.stdin, proc.stdout, proc.stderr)):
            if s is not None and not s.closed: _quiet(s.close)
