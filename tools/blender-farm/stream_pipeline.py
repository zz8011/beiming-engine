"""Blender 5.2 HTJ2K32 streaming pipeline: OpenEXR 3.4 check, float32 OCIO, FFmpeg pipe."""
from __future__ import annotations
from contextlib import suppress
import ctypes, math, os, struct, subprocess, threading, time

EXR_MAGIC = b"\x76\x2f\x31\x01"
LOSSY_CODECS = frozenset({5, 6, 7, 8, 9})
LINES_PER_CHUNK = {0: 1, 1: 1, 2: 1, 3: 16, 4: 32, 10: 256, 11: 32}
BAD_FLAGS, OK_FLAGS = 0x200 | 0x800 | 0x1000, 0x200 | 0x400 | 0x800 | 0x1000
SYS_LINK_ROOTS = frozenset({"/tmp", "/var", "/etc", "/home"})

class PipelineError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(f"[{code}] {message}")
        self.code, self.message = code, message

def _num(v) -> bool: return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
def _q(fn, *a) -> None:
    with suppress(OSError, subprocess.SubprocessError): fn(*a)

def _in_root(r: str, c: str) -> bool:
    try: return os.path.commonpath([r, c]) == r
    except ValueError: return False

def _win_long(p: str) -> str:
    if os.name != "nt": return p
    fn, cur, tail = ctypes.windll.kernel32.GetLongPathNameW, p, []
    while cur and not os.path.exists(cur):
        parent, name = os.path.split(cur)
        if parent == cur: return p
        tail.append(name)
        cur = parent
    size = fn(cur, None, 0)
    buf = ctypes.create_unicode_buffer(size) if size else None
    if buf is not None and fn(cur, buf, size): cur = buf.value
    return os.path.join(cur, *reversed(tail)) if tail else cur

def _check_safe_path(target, root_dir=None, code: str = "corrupt_or_illegal_exr") -> str:
    if not isinstance(target, (str, os.PathLike)): raise PipelineError(code, "bad path type")
    raw = os.fspath(target)
    if not raw or "\x00" in raw: raise PipelineError(code, "empty or NUL path")
    if ".." in raw.replace("\\", "/").split("/"): raise PipelineError(code, "parent traversal forbidden")
    ap = _win_long(os.path.abspath(raw))
    if root_dir is None:
        cur = ap
        while True:
            if (cur == ap or cur not in SYS_LINK_ROOTS) and os.path.islink(cur):
                raise PipelineError(code, "symlink in path forbidden")
            parent = os.path.dirname(cur)
            if parent == cur: return ap
            cur = parent
    ra = _win_long(os.path.abspath(os.fspath(root_dir)))
    rr = os.path.realpath(ra)
    na, nra, nrr = os.path.normcase(ap), os.path.normcase(ra), os.path.normcase(rr)
    base = ra if _in_root(nra, na) else (rr if _in_root(nrr, na) else None)
    if base is None: raise PipelineError(code, "path escapes root_dir")
    rel, cur = os.path.relpath(ap, base), base
    for seg in ([] if rel == "." else rel.split(os.sep)):
        cur = os.path.join(cur, seg)
        if os.path.islink(cur): raise PipelineError(code, "symlink in path forbidden")
    res = os.path.realpath(cur)
    if not _in_root(nrr, os.path.normcase(res)): raise PipelineError(code, "resolved path escapes root_dir")
    return res

def _ensure(f, buf: bytearray, end: int) -> None:
    while len(buf) < end:
        more = f.read(max(65536, end - len(buf)))
        if not more: raise PipelineError("corrupt_or_illegal_exr", "truncated EXR header")
        buf.extend(more)

def _cstr(f, buf: bytearray, pos: int) -> tuple[bytes, int]:
    while (end := buf.find(b"\x00", pos)) < 0: _ensure(f, buf, len(buf) + 1)
    return bytes(buf[pos:end]), end + 1

def _missing_channels(channels: list[str], req) -> list[str]:
    req, layers = list(req), {}
    for name in channels:
        layer, _, leaf = name.rpartition(".")
        layers.setdefault(layer, set()).add(leaf)
    if all(r in channels for r in req) or any(all(r in ls for r in req) for ls in layers.values()): return []
    return [r for r in req if r not in layers.get("", set())]

def inspect_exr_header(path: str, required_channels=("R", "G", "B"), *, root_dir=None) -> dict:
    safe = _check_safe_path(path, root_dir)
    try:
        with open(safe, "rb") as f:
            fsize, buf = os.fstat(f.fileno()).st_size, bytearray(f.read(65536))
            if len(buf) < 8 or buf[:4] != EXR_MAGIC: raise PipelineError("corrupt_or_illegal_exr", "bad magic")
            fl = struct.unpack("<I", buf[4:8])[0]
            if (fl & 0xFF) != 2 or ((fl & ~0xFF) & ~OK_FLAGS) or (fl & BAD_FLAGS):
                raise PipelineError("corrupt_or_illegal_exr", f"unsupported flags: {fl:#x}")
            pos, attrs = 8, {}
            while (pair := _cstr(f, buf, pos))[0]:
                name, pos = pair
                if name in attrs: raise PipelineError("corrupt_or_illegal_exr", f"dup attr: {name!r}")
                atype, pos = _cstr(f, buf, pos)
                _ensure(f, buf, pos + 4)
                sz = struct.unpack("<I", buf[pos:pos + 4])[0]
                _ensure(f, buf, pos + 4 + sz)
                attrs[name], pos = (atype, bytes(buf[pos + 4:pos + 4 + sz])), pos + 4 + sz
            pos = pair[1]
            c_raw = attrs.get(b"compression", (b"", b""))[1]
            comp = c_raw[0] if len(c_raw) == 1 else -1
            if comp in LOSSY_CODECS or comp not in LINES_PER_CHUNK:
                raise PipelineError("corrupt_or_illegal_exr", f"illegal compression: {comp}")
            dw = attrs.get(b"dataWindow", (b"", b""))[1]
            if len(dw) != 16: raise PipelineError("corrupt_or_illegal_exr", "missing dataWindow")
            x0, y0, x1, y1 = struct.unpack("<iiii", dw)
            if x1 < x0 or y1 < y0: raise PipelineError("corrupt_or_illegal_exr", "bad dataWindow")
            cb, cp, chs, seen = attrs.get(b"channels", (b"", b""))[1], 0, [], set()
            while (end := cb.find(b"\x00", cp)) > cp:
                ch, cp = cb[cp:end].decode("utf-8", "replace"), end + 17
                if ch in seen or cp > len(cb): raise PipelineError("corrupt_or_illegal_exr", f"bad ch: {ch!r}")
                seen.add(ch)
                chs.append(ch)
            if end < 0 or end + 1 != len(cb) or _missing_channels(chs, required_channels):
                raise PipelineError("corrupt_or_illegal_exr", "corrupt or missing channels")
            w, h, lpc = x1 - x0 + 1, y1 - y0 + 1, LINES_PER_CHUNK[comp]
            chunks, tbl_end = (h + lpc - 1) // lpc, pos + ((h + lpc - 1) // lpc) * 8
            if tbl_end > fsize: raise PipelineError("corrupt_or_illegal_exr", "truncated offset table")
            f.seek(pos)
            spans = []
            for i, off in enumerate(struct.unpack(f"<{chunks}Q", f.read(chunks * 8))):
                if off < tbl_end or off + 8 > fsize: raise PipelineError("corrupt_or_illegal_exr", "bad offset")
                f.seek(off)
                yc, pk = struct.unpack("<ii", f.read(8))
                if pk <= 0 or yc != y0 + i * lpc or off + 8 + pk > fsize:
                    raise PipelineError("corrupt_or_illegal_exr", "truncated or invalid chunk")
                spans.append((off, off + 8 + pk))
            cursor = tbl_end
            for start, end in sorted(spans):
                if start < cursor: raise PipelineError("corrupt_or_illegal_exr", "overlapping/duplicate chunk")
                cursor = end
            if cursor != fsize: raise PipelineError("corrupt_or_illegal_exr", "trailing garbage")
            return {"width": w, "height": h, "compression": comp, "chunk_count": chunks, "channels": chs}
    except PipelineError: raise
    except OSError as exc: raise PipelineError("corrupt_or_illegal_exr", str(exc)) from exc

def apply_ocio_float32(frame_f32, *, ocio_config=None, view_transform="AgX", look="None",
                       dither_intensity=0.0, transform_fn=None):
    if not _num(dither_intensity) or dither_intensity != 0.0:
        raise PipelineError("ocio_error", f"dither_intensity must be 0.0, got {dither_intensity!r}")
    if transform_fn is not None:
        m = transform_fn(frame_f32, view_transform=view_transform, look=look, ocio_config=ocio_config)
        if m is None: raise PipelineError("ocio_error", "transform_fn returned None")
        return m
    try: import PyOpenColorIO as OCIO
    except ImportError as exc: raise PipelineError("ocio_unavailable", "PyOpenColorIO missing") from exc
    cfg = OCIO.Config.CreateFromFile(ocio_config) if ocio_config else OCIO.GetCurrentConfig()
    src = OCIO.ROLE_SCENE_LINEAR
    dvt = OCIO.DisplayViewTransform(src=src, display=cfg.getDefaultDisplay(), view=view_transform)
    xfm = dvt
    if look and look != "None":
        xfm = OCIO.GroupTransform()
        xfm.appendTransform(OCIO.LookTransform(src=src, dst=src, looks=look))
        xfm.appendTransform(dvt)
    buf = frame_f32.copy()
    desc = OCIO.PackedImageDesc(buf, buf.shape[1], buf.shape[0], buf.shape[2])
    cfg.getProcessor(xfm).getDefaultCPUProcessor().apply(desc)
    return buf

def _flatten(val) -> list:
    val = val.tolist() if hasattr(val, "tolist") else val
    return [x for i in val for x in _flatten(i)] if isinstance(val, (list, tuple)) else [val]

def _to_rgb48le(mapped, width: int, height: int) -> bytes:
    if mapped is None: raise PipelineError("encode_error", "mapped frame is None")
    need = width * height * 3
    if isinstance(mapped, (bytes, bytearray, memoryview)):
        if len(mapped) != need * 2: raise PipelineError("encode_error", "rgb48le length mismatch")
        return bytes(mapped)
    vals = _flatten(mapped)
    if len(vals) != need or any(not _num(x) for x in vals):
        raise PipelineError("encode_error", "invalid float32 frame length or NaN/Inf")
    return struct.pack(f"<{need}H", *(int(round(max(0.0, min(1.0, float(x))) * 65535.0)) for x in vals))

def _drain(stream, tail: bytearray, limit: int = 4096) -> None:
    if stream is None: return
    with suppress(OSError, ValueError):
        while chunk := stream.read(4096):
            tail.extend(chunk)
            if len(tail) > limit: del tail[:-limit]

def _probe_enc(name: str) -> bool:
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=10, check=False)
        return r.returncode == 0 and name.encode("utf-8") in r.stdout
    except (OSError, subprocess.SubprocessError): return False

def run_streaming_pipeline(frames, out_mp4: str, *, fps: int = 24, encoder: str = "h264_nvenc",
                           fallback_encoder: str = "libx264", dither_intensity: float = 0.0,
                           ocio_config=None, view_transform: str = "AgX", look: str = "None",
                           required_channels=("R", "G", "B"), root_dir=None, decode_fn=None,
                           transform_fn=None, popen_fn=subprocess.Popen,
                           clock_fn=time.monotonic, encoder_available_fn=None) -> dict:
    if not _num(dither_intensity) or dither_intensity != 0.0: raise PipelineError("ocio_error", "dither!=0")
    if not callable(decode_fn): raise PipelineError("decode_error", "decode_fn not callable")
    flist = list(frames)
    if not flist: raise PipelineError("empty_frames", "no input frames")
    out_abs = _check_safe_path(out_mp4, root_dir)
    if os.path.isdir(out_abs): raise PipelineError("corrupt_or_illegal_exr", "out_mp4 is a directory")
    if root_dir is not None:
        nr = os.path.normcase(os.path.realpath(_win_long(os.path.abspath(os.fspath(root_dir)))))
        if os.path.normcase(out_abs) == nr: raise PipelineError("corrupt_or_illegal_exr", "out_mp4 equals root_dir")
    enc = encoder if (encoder_available_fn or _probe_enc)(encoder) else fallback_encoder
    tmp = f"{out_abs}.{os.getpid()}.{time.monotonic_ns()}.tmp"
    if root_dir is not None and not _in_root(nr, os.path.normcase(tmp)):
        raise PipelineError("corrupt_or_illegal_exr", "tmp path escapes root_dir")
    os.makedirs(os.path.dirname(out_abs), exist_ok=True)
    proc = thread = width = height = None
    tail, failed, last_done = bytearray(), True, 0.0
    def now() -> float:
        t = clock_fn()
        if not _num(t): raise PipelineError("invalid_clock", f"non-finite clock: {t!r}")
        return float(t)
    try:
        for frame in flist:
            safe_frame = _check_safe_path(frame, root_dir)
            hdr = inspect_exr_header(safe_frame, required_channels, root_dir=root_dir)
            if width is None: width, height = hdr["width"], hdr["height"]
            elif (hdr["width"], hdr["height"]) != (width, height):
                raise PipelineError("corrupt_or_illegal_exr", "frame resolution mismatch")
            m = apply_ocio_float32(decode_fn(safe_frame), ocio_config=ocio_config, view_transform=view_transform,
                                   look=look, dither_intensity=dither_intensity, transform_fn=transform_fn)
            raw48 = _to_rgb48le(m, width, height)
            if proc is None:
                cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s",
                       f"{width}x{height}", "-r", str(fps), "-i", "-", "-c:v", enc, "-pix_fmt", "yuv420p",
                       "-f", "mp4", tmp]
                proc = popen_fn(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                thread = threading.Thread(target=_drain, args=(proc.stderr, tail), daemon=True)
                thread.start()
            try: proc.stdin.write(raw48)
            except (BrokenPipeError, OSError) as exc: raise PipelineError("mid_run_nonzero_exit", str(exc)) from exc
            last_done = now()
            if last_done < 0: raise PipelineError("invalid_clock", f"negative done_at: {last_done}")
        _q(proc.stdin.close)
        rc = proc.wait()
        thread.join(timeout=5)
        if rc != 0: raise PipelineError("mid_run_nonzero_exit", f"exit {rc}: {tail.decode('utf-8', 'replace')}")
        t_final = now()
        lat = t_final - last_done
        if t_final < 0 or lat < 0: raise PipelineError("invalid_clock", f"negative tail_latency: {lat}")
        if os.path.islink(out_abs) or os.path.islink(tmp): raise PipelineError("corrupt_or_illegal_exr", "symlink")
        os.replace(tmp, out_abs)
        failed = False
        return {"ok": True, "out_mp4": out_abs, "frames": len(flist), "width": width, "height": height,
                "encoder": enc, "last_done_sec": last_done, "final_mp4_sec": t_final, "tail_latency_sec": round(lat, 6)}
    except BaseException:
        failed = True
        raise
    finally:
        if proc is not None:
            if proc.stdin is not None: _q(proc.stdin.close)
            if proc.poll() is None:
                _q(proc.kill)
                _q(proc.wait, 5)
        if thread is not None: thread.join(timeout=5)
        if proc is not None and proc.stderr is not None: _q(proc.stderr.close)
        if failed and os.path.exists(tmp) and not os.path.islink(tmp): _q(os.remove, tmp)
