#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""帧级流式无损 EXR 校验 → float32 OCIO（dither=0.0）→ rgb48le 量化 → 有序 ffmpeg 编码管线。"""
from __future__ import annotations
import array, math, os, struct, subprocess, threading, time
EXR_MAGIC, COMPRESSION_NAMES = b"\x76\x2f\x31\x01", {0: "NONE", 1: "RLE", 2: "ZIPS", 3: "ZIP", 4: "PIZ", 5: "PXR24", 6: "B44", 7: "B44A", 8: "DWAA", 9: "DWAB", 10: "HTJ2K256", 11: "HTJ2K32"}
ALLOWED_LOSSLESS, FORBIDDEN_LOSSY, LINES_PER_CHUNK = frozenset({"NONE", "RLE", "ZIPS", "ZIP", "PIZ", "HTJ2K256", "HTJ2K32"}), frozenset({"PXR24", "B44", "B44A", "DWAA", "DWAB"}), {"NONE": 1, "RLE": 1, "ZIPS": 1, "ZIP": 16, "PXR24": 16, "PIZ": 32, "B44": 32, "B44A": 32, "DWAA": 32, "HTJ2K32": 128, "DWAB": 256, "HTJ2K256": 256}
class PipelineError(RuntimeError):
    def __init__(self, code: str, message: str, exit_code: int = 4) -> None: super().__init__(message); self.code, self.exit_code = code, exit_code
def _is_num(v) -> bool: return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
def _quiet(fn) -> None:
    try: fn()
    except OSError: pass
def _in_root(nr: str, nc: str) -> bool:
    try: return os.path.commonpath([nr, nc]) == nr
    except ValueError: return False
def _read_cstr(buf: bytes, pos: int) -> tuple[bytes, int]:
    if (end := buf.find(b"\0", pos)) < 0: raise PipelineError("corrupt_or_illegal_exr", "OpenEXR header truncated")
    return buf[pos:end], end + 1
def _win_long(p: str) -> str:
    if os.name != "nt" or not p: return p
    import ctypes; fn = ctypes.windll.kernel32.GetLongPathNameW; fn.argtypes, fn.restype = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32], ctypes.c_uint32; cur, tail = p, []
    while True:
        if (n := fn(cur, None, 0)) > 0 and 0 < fn(cur, buf := ctypes.create_unicode_buffer(n), n) < n: return os.path.join(buf.value, *reversed(tail)) if tail else buf.value
        if (parent := os.path.dirname(cur)) == cur: return p
        tail.append(os.path.basename(cur)); cur = parent
def _check_safe_path(target, root_dir=None, *, forbid_leaf_symlink: bool = False, err_code: str = "corrupt_or_illegal_exr") -> str:
    """逐段 lstat 防软链逃逸（兼容 Windows 8.3 短路径前缀，绝不降级软链拦截）。"""
    if not target or not isinstance(target, (str, os.PathLike)): raise PipelineError(err_code, "Invalid path")
    if root_dir is not None:
        if not isinstance(root_dir, (str, os.PathLike)) or not os.path.isdir(root_dir): raise PipelineError(err_code, "Invalid root_dir")
        root_abs = _win_long(os.path.abspath(root_dir)); root_real = os.path.realpath(root_abs); na, nr = os.path.normcase(root_abs), os.path.normcase(root_real)
        if not os.path.isabs(target): cand = os.path.abspath(os.path.join(root_real, target)); rel = os.path.relpath(cand, root_real) if _in_root(nr, os.path.normcase(cand)) else None
        else:
            cand_abs = _win_long(os.path.abspath(target)); nc = os.path.normcase(cand_abs)
            rel = os.path.relpath(cand_abs, root_abs) if _in_root(na, nc) else (os.path.relpath(cand_abs, root_real) if _in_root(nr, nc) else None)
            cand = os.path.abspath(os.path.join(root_real, rel)) if rel is not None else ""
        if rel is None or not _in_root(nr, os.path.normcase(cand)): raise PipelineError(err_code, "Path escapes root_dir")
        parts = [] if rel == "." else rel.split(os.sep); cur = root_real
        for i, seg in enumerate(parts):
            cur = os.path.join(cur, seg)
            if os.path.islink(cur) and (forbid_leaf_symlink or i < len(parts) - 1): raise PipelineError(err_code, f"Symlink forbidden: {seg}")
        if os.path.exists(cand) and not _in_root(nr, os.path.normcase(os.path.realpath(cand))): raise PipelineError(err_code, "Resolved path escapes root_dir")
        return cand
    cand = os.path.abspath(target); cur = os.path.dirname(cand)
    while cur and cur != os.path.dirname(cur):
        if os.path.islink(cur) and cur not in ("/tmp", "/var", "/etc"): raise PipelineError(err_code, f"Symlink parent forbidden: {os.path.basename(cur)}")
        cur = os.path.dirname(cur)
    if forbid_leaf_symlink and os.path.islink(cand): raise PipelineError(err_code, f"Symlink target forbidden: {os.path.basename(cand)}")
    return cand
def _drain_stderr(stream, tail: bytearray, limit: int = 4096) -> None:
    try:
        while (chunk := stream.read(4096)):
            tail.extend(chunk.encode("utf-8", errors="replace") if isinstance(chunk, str) else chunk)
            if len(tail) > limit: del tail[:-limit]
    except (OSError, ValueError): pass
def _probe_ffmpeg_encoder(name: str) -> bool:
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=5, check=False)
        return r.returncode == 0 and any(line.split()[1:2] == [name] for line in r.stdout.splitlines())
    except (OSError, subprocess.SubprocessError): return False
def _to_rgb48le(mapped, width: int, height: int) -> bytes:
    """将 float32 RGB（ndarray/类ndarray/序列/float32字节）或 rgb48le 字节对齐为小端 16-bit rgb48le（禁对 mapped 做真值判断）。"""
    if mapped is None: raise PipelineError("corrupt_or_illegal_exr", "Frame payload is None")
    n, u16_len, f32_len = width * height * 3, width * height * 6, width * height * 12
    if hasattr(mapped, "dtype") and hasattr(mapped, "tobytes"):
        if getattr(mapped, "size", None) != n: raise PipelineError("corrupt_or_illegal_exr", f"Frame element count {getattr(mapped, 'size', None)} != {n}")
        kind, itemsize = getattr(mapped.dtype, "kind", None), getattr(mapped.dtype, "itemsize", None)
        if kind == "f":
            if type(mapped).__module__.startswith("numpy"):
                import numpy as np  # type: ignore
                arr = np.asarray(mapped, dtype=np.float64)
                if not bool(np.all(np.isfinite(arr))): raise PipelineError("corrupt_or_illegal_exr", "Non-finite float32 pixel")
                return np.floor(np.clip(arr, 0.0, 1.0) * 65535.0 + 0.5).astype("<u2").tobytes()
            raw = mapped.tobytes()
            if itemsize != 4 or len(raw) != f32_len: raise PipelineError("corrupt_or_illegal_exr", f"Invalid float ndarray buffer: {len(raw)}B")
            vals = struct.unpack(f"<{n}f", raw)
        elif kind == "u" and itemsize == 2:
            raw = mapped.astype("<u2", copy=False).tobytes() if hasattr(mapped, "astype") else mapped.tobytes()
            if len(raw) != u16_len: raise PipelineError("corrupt_or_illegal_exr", f"Invalid u16 ndarray buffer: {len(raw)}B")
            return raw
        else: raise PipelineError("corrupt_or_illegal_exr", f"Unsupported ndarray dtype: {mapped.dtype}")
    elif isinstance(mapped, (bytes, bytearray, memoryview)):
        raw = bytes(mapped)
        if len(raw) == u16_len: return raw
        if len(raw) != f32_len: raise PipelineError("corrupt_or_illegal_exr", f"Frame byte length {len(raw)} != rgb48le({u16_len}) or float32({f32_len})")
        vals = struct.unpack(f"<{n}f", raw)
    elif isinstance(mapped, (list, tuple, array.array)):
        if len(mapped) != n: raise PipelineError("corrupt_or_illegal_exr", f"Frame sample count {len(mapped)} != {n}")
        if isinstance(mapped, array.array) and mapped.typecode == "H": return struct.pack(f"<{n}H", *mapped)
        vals = mapped
    else: raise PipelineError("corrupt_or_illegal_exr", f"Unsupported frame payload type: {type(mapped).__name__}")
    if any(not _is_num(v) for v in vals): raise PipelineError("corrupt_or_illegal_exr", "Non-finite or non-numeric float32 pixel")
    return struct.pack(f"<{n}H", *(int(min(1.0, max(0.0, float(v))) * 65535.0 + 0.5) for v in vals))
def _missing_channels(channels: list[str], required_channels) -> list[str]:
    if isinstance(required_channels, (str, bytes)): return ["invalid_required_channels"]
    try: req = tuple(required_channels)
    except TypeError: return ["invalid_required_channels"]
    if not req: return []
    groups: dict[str, set[str]] = {}
    for ch in channels:
        if isinstance(ch, str):
            for r in req:
                if isinstance(r, str) and r:
                    if ch == r: groups.setdefault("", set()).add(r)
                    elif ch.endswith(f".{r}"): groups.setdefault(ch[:-(len(r) + 1)], set()).add(r)
    best = list(req)
    for p in sorted(groups, key=lambda k: (k != "", not (k == "Combined" or k.endswith(".Combined")), k)):
        miss = [r for r in req if r not in groups[p]]
        if not miss: return []
        if len(miss) < len(best): best = miss
    return best
def inspect_exr_header(path: str, required_channels=("R", "G", "B"), *, root_dir=None) -> dict:
    """解析并强校验 OpenEXR 头、offset table 与 chunk 载荷，支持 root_dir 隔离。"""
    if not path or not isinstance(path, (str, os.PathLike)): raise PipelineError("missing_artifact_or_frame", "EXR missing")
    safe_path = _check_safe_path(path, root_dir, forbid_leaf_symlink=(root_dir is not None), err_code="corrupt_or_illegal_exr") if root_dir is not None else str(path)
    if not os.path.isfile(safe_path): raise PipelineError("missing_artifact_or_frame", f"EXR missing: {os.path.basename(safe_path)}")
    try:
        if (file_size := os.path.getsize(safe_path)) < 16: raise PipelineError("corrupt_or_illegal_exr", "EXR truncated (<16B)")
        with open(safe_path, "rb") as fh:
            raw = fh.read(1 << 20)
            if len(raw) < 16 or raw[:4] != EXR_MAGIC: raise PipelineError("corrupt_or_illegal_exr", "Bad OpenEXR magic")
            (vf,) = struct.unpack_from("<I", raw, 4)
            if (vf & 0xff) != 2 or ((vf & ~0xff) & ~0x1e00) != 0 or ((vf & 0x200) and (vf & 0x1800)): raise PipelineError("corrupt_or_illegal_exr", f"Invalid OpenEXR version/flags: 0x{vf:08x}")
            pos, width, height, codec, channels, ended, seen_attrs = 8, None, None, None, [], False, set()
            while pos < len(raw):
                name, pos = _read_cstr(raw, pos)
                if not name: ended = True; break
                if name in seen_attrs: raise PipelineError("corrupt_or_illegal_exr", f"Duplicate EXR attribute: {name.decode('latin1', errors='replace')}")
                seen_attrs.add(name); typ, pos = _read_cstr(raw, pos)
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
            if not ended or pos >= len(raw) or width is None or height is None: raise PipelineError("corrupt_or_illegal_exr", "Incomplete EXR header or empty payload")
            if codec in FORBIDDEN_LOSSY or codec not in ALLOWED_LOSSLESS: raise PipelineError("corrupt_or_illegal_exr", f"Illegal EXR codec: {codec}")
            if (missing := _missing_channels(channels, required_channels)): raise PipelineError("corrupt_or_illegal_exr", f"Missing channels: {missing}")
            is_tiled = bool(vf & 0x200); lpc = LINES_PER_CHUNK.get(codec, 1); chunk_count = 1 if is_tiled else (height + lpc - 1) // lpc; chunk_hdr = 20 if is_tiled else 8; table_end = pos + chunk_count * 8
            if table_end > len(raw) or table_end >= file_size: raise PipelineError("corrupt_or_illegal_exr", "Truncated EXR offset table")
            for i in range(chunk_count):
                (off,) = struct.unpack_from("<Q", raw, pos + i * 8)
                if off < table_end or off + chunk_hdr > file_size: raise PipelineError("corrupt_or_illegal_exr", "Invalid EXR chunk offset")
                ps = struct.unpack_from("<I", raw, off + chunk_hdr - 4)[0] if off + chunk_hdr <= len(raw) else (struct.unpack("<I", b4)[0] if (fh.seek(off + chunk_hdr - 4) >= 0 and len(b4 := fh.read(4)) == 4) else 0)
                if ps <= 0 or off + chunk_hdr + ps > file_size: raise PipelineError("corrupt_or_illegal_exr", "Truncated EXR chunk payload")
    except OSError as exc: raise PipelineError("corrupt_or_illegal_exr", f"EXR unreadable: {exc}") from exc
    return {"path": safe_path, "width": width, "height": height, "codec": codec, "channels": channels}
def apply_ocio_float32(frame_f32, *, ocio_config=None, view_transform="AgX", look="None", dither_intensity=0.0, transform_fn=None):
    """PyOpenColorIO float32 CPU 映射；硬禁 dither_intensity != 0.0 与静默 8-bit 回退，应用显式 look。"""
    if isinstance(dither_intensity, bool) or dither_intensity != 0.0: raise PipelineError("contract.dither-nonzero", f"dither_intensity must be 0.0, got {dither_intensity}")
    if transform_fn is not None: return transform_fn(frame_f32)
    try: import PyOpenColorIO as ocio  # type: ignore
    except ImportError as exc: raise PipelineError("missing_runtime_or_gpu", "PyOpenColorIO required (no 8-bit LUT fallback)", exit_code=3) from exc
    cfg = ocio.Config.CreateFromFile(ocio_config) if ocio_config else ocio.GetCurrentConfig()
    vt = ocio.DisplayViewTransform(); vt.setSrc(ocio.ROLE_SCENE_LINEAR); vt.setDisplay(cfg.getDefaultDisplay()); vt.setView(view_transform)
    if look and look != "None":
        vt.setLooksBypass(True); lt = ocio.LookTransform(); lt.setSrc(ocio.ROLE_SCENE_LINEAR); lt.setDst(ocio.ROLE_SCENE_LINEAR); lt.setLooks(look); tx = ocio.GroupTransform(); tx.appendTransform(lt); tx.appendTransform(vt)
    else: tx = vt
    cfg.getProcessor(tx).getDefaultCPUProcessor().applyRGB(frame_f32); return frame_f32
def run_streaming_pipeline(frames, out_mp4: str, *, fps: int = 24, encoder: str = "h264_nvenc", fallback_encoder: str = "libx264", dither_intensity: float = 0.0, required_channels=("R", "G", "B"), root_dir=None, decode_fn=None, transform_fn=None, popen_fn=subprocess.Popen, clock_fn=time.monotonic, encoder_available_fn=None) -> dict:
    """按帧号有序流式送入 ffmpeg（rgb48le），实时排空 stderr 防死锁，防软链越界删除并拒绝负尾延迟。"""
    if isinstance(dither_intensity, bool) or dither_intensity != 0.0: raise PipelineError("contract.dither-nonzero", f"dither_intensity must be 0.0, got {dither_intensity}")
    if not _is_num(fps) or fps <= 0: raise PipelineError("usage.bad-fps", f"Invalid fps: {fps}", exit_code=2)
    if not callable(decode_fn): raise PipelineError("missing_runtime_or_gpu", "decode_fn callable required", exit_code=3)
    if not (raw_items := [] if frames is None else list(frames)): raise PipelineError("all_tests_skipped_or_zero_samples", "Streaming pipeline received 0 frames")
    if any(not isinstance(it, dict) or isinstance(it.get("frame"), bool) or not isinstance(it.get("frame"), int) for it in raw_items): raise PipelineError("missing_artifact_or_frame", "Invalid frame record")
    items = sorted(raw_items, key=lambda x: x["frame"]); probe = encoder_available_fn if encoder_available_fn is not None else (_probe_ffmpeg_encoder if popen_fn is subprocess.Popen else None); chosen = encoder if (probe is None or probe(encoder)) else (fallback_encoder if (fallback_encoder and probe(fallback_encoder)) else None)
    if not isinstance(chosen, str) or not chosen.strip(): raise PipelineError("missing_runtime_or_gpu", f"No usable encoder: {encoder}/{fallback_encoder}", exit_code=3)
    out_abs = _check_safe_path(out_mp4, root_dir, forbid_leaf_symlink=False, err_code="missing_artifact_or_frame"); os.makedirs(os.path.dirname(out_abs) or ".", exist_ok=True); tmp_mp4 = f"{out_abs}.{os.getpid()}.tmp.mp4"
    if os.path.isdir(out_abs) and not os.path.islink(out_abs): raise PipelineError("missing_artifact_or_frame", f"Output path is a directory: {os.path.basename(out_abs)}")
    for stale in (out_abs, tmp_mp4):
        if os.path.lexists(stale): os.unlink(stale)
    proc, stderr_thread, stderr_tail, last_done, expected_size, codecs = None, None, bytearray(), None, None, []
    try:
        for idx, item in enumerate(items):
            if idx > 0 and item["frame"] != items[idx - 1]["frame"] + 1: raise PipelineError("missing_artifact_or_frame", f"Frame gap {items[idx - 1]['frame']}->{item['frame']}")
            hdr = inspect_exr_header(item.get("path"), required_channels=required_channels, root_dir=root_dir); size = (hdr["width"], hdr["height"])
            if expected_size is None:
                expected_size = size; cmd = ["ffmpeg", "-y", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s", f"{size[0]}x{size[1]}", "-r", str(fps), "-i", "-", "-c:v", chosen, "-pix_fmt", "yuv420p", tmp_mp4]
                try: proc = popen_fn(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                except FileNotFoundError as exc: raise PipelineError("missing_runtime_or_gpu", f"ffmpeg not found: {exc}", exit_code=3) from exc
                if proc.stderr is not None: stderr_thread = threading.Thread(target=_drain_stderr, args=(proc.stderr, stderr_tail), daemon=True); stderr_thread.start()
            elif size != expected_size: raise PipelineError("corrupt_or_illegal_exr", f"Frame {item['frame']} size mismatch")
            codecs.append(hdr["codec"]); rgb48 = _to_rgb48le(apply_ocio_float32(decode_fn(item, hdr), dither_intensity=dither_intensity, transform_fn=transform_fn), size[0], size[1])
            if proc.stdin is not None:
                try: proc.stdin.write(rgb48)
                except OSError as exc: raise PipelineError("mid_run_nonzero_exit", f"encoder stdin write failed: {exc}", exit_code=1) from exc
            if (done_at := item.get("done_at_sec")) is not None and (not _is_num(done_at) or done_at < 0): raise PipelineError("contract.tail-latency", f"Invalid done_at_sec: {done_at}")
            last_done = float(done_at) if done_at is not None else clock_fn()
        rc = 1
        if proc is not None:
            if proc.stdin is not None and not proc.stdin.closed:
                try: proc.stdin.flush(); proc.stdin.close()
                except OSError as exc: raise PipelineError("mid_run_nonzero_exit", f"encoder stdin close failed: {exc}", exit_code=1) from exc
            rc = proc.wait()
            if stderr_thread is not None: stderr_thread.join(timeout=5.0)
        if rc != 0: raise PipelineError("mid_run_nonzero_exit", f"ffmpeg exited with code {rc}" + (f": {t[-200:]}" if (t := stderr_tail.decode("utf-8", errors="replace").strip()) else ""), exit_code=1)
        if not os.path.isfile(tmp_mp4) or os.path.getsize(tmp_mp4) == 0: raise PipelineError("missing_artifact_or_frame", "ffmpeg produced empty MP4", exit_code=1)
        if not _is_num(t_final := clock_fn()) or t_final < 0 or (last_done is not None and t_final < last_done): raise PipelineError("contract.tail-latency", f"Negative tail latency: last={last_done}, final={t_final}")
        os.replace(tmp_mp4, out_abs); return {"ok": True, "outMp4": out_abs, "encoder": chosen, "frameCount": len(items), "codecs": sorted(set(codecs)), "ditherIntensity": 0.0, "tail_latency_sec": round(t_final - (last_done if last_done is not None else t_final), 6)}
    except BaseException:
        if proc is not None:
            if proc.stdin is not None and not proc.stdin.closed: _quiet(proc.stdin.close)
            if proc.poll() is None: _quiet(proc.kill); _quiet(proc.wait)
        if stderr_thread is not None: stderr_thread.join(timeout=2.0)
        if os.path.lexists(tmp_mp4): _quiet(lambda: os.unlink(tmp_mp4))
        raise
    finally:
        if stderr_thread is not None and stderr_thread.is_alive(): stderr_thread.join(timeout=1.0)
        for s in (() if proc is None else (proc.stdin, proc.stdout, proc.stderr)):
            if s is not None and not s.closed: _quiet(s.close)
