import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pythonEnv, resolvePython } from '../../env/py.mjs';
import {
  STREAM_PROFILE_DEFAULTS,
  createStreamingProfile,
  isHomogeneousPool,
  resolveStreamOverlap,
  validateStreamingProfile,
} from '../stream-profile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI = path.join(ROOT, 'tools', 'blender-farm', 'cli.mjs');
const py = await resolvePython({});
const PY_SKIP = py.ok ? false : `no python: ${py.error}`;

function runPy(code) {
  return spawnSync(py.cmd, [...py.args, '-B', '-c', code], {
    cwd: ROOT,
    env: pythonEnv(process.env),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('stream-profile defaults and strict guardrails', () => {
  const p = createStreamingProfile();
  assert.equal(p.exrCodec, 'HTJ2K32');
  assert.equal(p.persistentData, true);
  assert.equal(p.singleContextGpuOidn, true);
  assert.equal(p.ocioFloat32, true);
  assert.equal(p.ditherIntensity, 0);
  assert.equal(p.denoiser, 'OIDN');
  assert.equal(p.oidnQuality, 'HIGH');
  assert.equal(p.oidnPrefilter, 'ACCURATE');
  assert.equal(p.volumeBiased, false);
  assert.equal(p.useLightTree, true);
  assert.equal(p.hasExternalImageTextures, false);
  assert.equal(p.useTextureCache, false);
  assert.equal(p.overlapFrames, 0);
  assert.deepEqual(p, STREAM_PROFILE_DEFAULTS);

  const withTex = createStreamingProfile({ hasExternalImageTextures: true });
  assert.equal(withTex.useTextureCache, true);
  assert.equal(validateStreamingProfile(withTex).ok, true);

  assert.equal(isHomogeneousPool([{ backend: 'OPTIX' }, { backend: ' optix ' }]), true);
  assert.equal(isHomogeneousPool([{ backend: 'OPTIX' }, { backend: 'HIP-RT' }]), false);
  assert.equal(isHomogeneousPool([{ backend: ' NONE ' }]), false);
  assert.equal(isHomogeneousPool([{ backend: 123 }]), false);
  assert.equal(resolveStreamOverlap([{ backend: 'OPTIX' }, { backend: 'OPTIX' }], 4), 0);
  assert.equal(resolveStreamOverlap([{ backend: 'OPTIX' }, { backend: 'HIP-RT' }], 4), 4);
  assert.throws(() => resolveStreamOverlap([], -1), /overlap/);
});

test('stream-profile rejects every forbidden override and bad type', () => {
  const bad = [
    { volumeBiased: true },
    { useLightTree: false },
    { denoiser: 'OPTIX' },
    { denoiser: ' optix ' },
    { singleContextGpuOidn: false },
    { ocioFloat32: false },
    { oidnQuality: 'FAST' },
    { oidnPrefilter: 'FAST' },
    { ditherIntensity: 0.1 },
    { ditherIntensity: -1 },
    { ditherIntensity: Number.NaN },
    { ditherIntensity: Number.POSITIVE_INFINITY },
    { ditherIntensity: true },
    { ditherIntensity: false },
    { ditherIntensity: '0' },
    { exrCodec: 'DWAA' },
    { exrCodec: 'DWAB' },
    { exrCodec: 'PXR24' },
    { exrCodec: 'B44' },
    { exrCodec: 'B44A' },
    { exrCodec: ' dwaa ', strictQualityGuard: false },
    { exrCodec: 'UNKNOWN_CODEC' },
    { exrFormat: 'OPEN_EXR' },
    { colorDepth: 8 },
    { colorDepth: 32 },
    { persistentData: false },
    { useTextureCache: true, hasExternalImageTextures: false },
    { useTextureCache: 1 },
    { volumeBiased: 0 },
    { strictQualityGuard: 'yes' },
    { backend: '' },
    { backend: '   ' },
    { backend: ' NONE ' },
    { backend: 'NULL' },
    { backend: 'UNKNOWN' },
    { backend: 42 },
    { backends: ['OPTIX', ' unknown '] },
    { nodes: [{ backend: 'OPTIX' }, { backend: ' ' }] },
  ];
  for (const cfg of bad) {
    assert.throws(() => validateStreamingProfile(cfg), e => e.code === 'contract.stream-profile',
      `expected reject for ${JSON.stringify(cfg)}`);
  }
  assert.throws(() => validateStreamingProfile(null), e => e.code === 'contract.stream-profile');
  assert.throws(() => validateStreamingProfile([]), e => e.code === 'contract.stream-profile');
});

test('cli.mjs --profile streaming integrates cleanly without breaking heterogeneous', t => {
  const dir = makeTmp(t);
  const goodCfg = path.join(dir, 'good.json');
  const badCfg = path.join(dir, 'bad.json');
  const fleet = path.join(dir, 'fleet.json');
  fs.writeFileSync(goodCfg, JSON.stringify(createStreamingProfile()));
  fs.writeFileSync(badCfg, JSON.stringify({ denoiser: 'OPTIX', exrCodec: 'DWAA' }));
  fs.writeFileSync(fleet, JSON.stringify({
    nodes: [{ id: 'a', backend: 'OPTIX' }, { id: 'b', backend: 'OPTIX' }],
  }));

  const okRes = runCli(['validate-contract', '--profile', 'streaming', '--config', goodCfg, '--json']);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(JSON.parse(okRes.stdout).data.profile, 'streaming');

  const badRes = runCli(['validate-contract', '--profile', 'streaming', '--config', badCfg, '--json']);
  assert.equal(badRes.status, 4);

  const planStream = runCli(['plan', '--profile', 'streaming', '--from', '0', '--to', '20', '--overlap', '3',
    '--fleet', fleet, '--json']);
  assert.equal(planStream.status, 0, planStream.stderr);
  assert.equal(JSON.parse(planStream.stdout).data.overlap, 0);

  const planHet = runCli(['plan', '--from', '0', '--to', '20', '--overlap', '3', '--fleet', fleet, '--json']);
  assert.equal(planHet.status, 0, planHet.stderr);
  assert.equal(JSON.parse(planHet.stdout).data.overlap, 3);
});

const PY_SUITE = String.raw`
import os, shutil, struct, sys, tempfile, types
sys.path.insert(0, os.path.join(os.getcwd(), "tools", "blender-farm"))
import stream_pipeline as sp

def cstr(s):
    return s.encode("utf-8") + b"\x00"

def attr(name, atype, val):
    return cstr(name) + cstr(atype) + struct.pack("<I", len(val)) + val

def ch_list(names):
    out = bytearray()
    for n in names:
        out += cstr(n) + struct.pack("<iB3sii", 1, 0, b"\x00\x00\x00", 1, 1)
    out += b"\x00"
    return bytes(out)

# Independent OpenEXR 3.4 ImfCompression.h spec helper (DO NOT import sp.LINES_PER_CHUNK).
SPEC_LPC = {0: 1, 1: 1, 2: 1, 3: 16, 4: 32, 10: 256, 11: 32}

def write_exr(path, w=4, h=4, comp=11, channels=("R", "G", "B"), flags=2,
              extra_attrs=b"", chunk_override=None, pad_tail=b"", bad_offset=None,
              packed_size=4, bad_y=None):
    header = bytearray(b"\x76\x2f\x31\x01" + struct.pack("<I", flags))
    header += attr("channels", "chlist", ch_list(channels))
    header += attr("compression", "compression", bytes([comp]))
    header += attr("dataWindow", "box2i", struct.pack("<iiii", 0, 0, w - 1, h - 1))
    header += extra_attrs + b"\x00"
    lpc = SPEC_LPC.get(comp, 1)
    n_chunks = (h + lpc - 1) // lpc
    actual = n_chunks if chunk_override is None else chunk_override
    tbl_end = len(header) + n_chunks * 8
    offsets, chunks = [], bytearray()
    for i in range(actual):
        off = tbl_end + len(chunks) if bad_offset is None else bad_offset
        offsets.append(off)
        yc = (i * lpc) if bad_y is None else bad_y
        chunks += struct.pack("<ii", yc, packed_size) + (b"\xaa" * max(0, packed_size))
    while len(offsets) < n_chunks:
        offsets.append(tbl_end)
    data = bytes(header) + struct.pack(f"<{n_chunks}Q", *offsets) + bytes(chunks) + pad_tail
    with open(path, "wb") as f:
        f.write(data)
    return n_chunks

def expect_err(code, fn, label):
    try:
        fn()
    except sp.PipelineError as e:
        assert e.code == code, f"{label}: expected {code}, got {e.code} ({e.message})"
        return
    raise AssertionError(f"{label}: expected PipelineError({code}) but succeeded")

with tempfile.TemporaryDirectory() as tmp:
    # 1. Real 1080p HTJ2K32: 32 lines/chunk => ceil(1080/32) = 34 chunks
    f1080 = os.path.join(tmp, "f1080.exr")
    n = write_exr(f1080, w=1920, h=1080, comp=11)
    assert n == 34
    info = sp.inspect_exr_header(f1080, root_dir=tmp)
    assert (info["width"], info["height"], info["chunk_count"]) == (1920, 1080, 34)

    # Critical P1 regression A: truncate tail 25 chunks (leave 9 chunks' bytes) => MUST FAIL
    f1080_trunc = os.path.join(tmp, "f1080_trunc.exr")
    write_exr(f1080_trunc, w=1920, h=1080, comp=11, chunk_override=9)
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(f1080_trunc, root_dir=tmp), "alias 25/34")
    f1080_cut = os.path.join(tmp, "f1080_cut.exr")
    with open(f1080, "rb") as src, open(f1080_cut, "wb") as dst:
        raw_1080 = src.read()
        dst.write(raw_1080[:-25 * 12])
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(f1080_cut, root_dir=tmp), "cut 25/34")

    # 1b. OpenEXR 3.4 HTJ2K256 = 10 (256 lines/chunk => ceil(1080/256) = 5 chunks); 12 is invalid
    f_ht256 = os.path.join(tmp, "f_ht256.exr")
    assert write_exr(f_ht256, w=1920, h=1080, comp=10) == 5
    info256 = sp.inspect_exr_header(f_ht256, root_dir=tmp)
    assert (info256["compression"], info256["chunk_count"]) == (10, 5)
    f_comp12 = os.path.join(tmp, "f_comp12.exr")
    write_exr(f_comp12, w=4, h=4, comp=12)
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(f_comp12, root_dir=tmp), "invalid comp 12")

    # 2. Lossy codecs rejected
    for c in (5, 6, 7, 8, 9):
        fp = os.path.join(tmp, f"lossy_{c}.exr")
        write_exr(fp, comp=c)
        expect_err("corrupt_or_illegal_exr", lambda p=fp: sp.inspect_exr_header(p, root_dir=tmp), f"lossy {c}")

    # 3. Tiled (0x200), deep (0x800), multipart (0x1000), version!=2, reserved bit
    for fl in (0x202, 0x802, 0x1002, 1, 0x20002):
        fp = os.path.join(tmp, f"flag_{fl:#x}.exr")
        write_exr(fp, flags=fl)
        expect_err("corrupt_or_illegal_exr", lambda p=fp: sp.inspect_exr_header(p, root_dir=tmp), f"flag {fl:#x}")

    # 4. Long header > 70KB
    flong = os.path.join(tmp, "long_hdr.exr")
    write_exr(flong, extra_attrs=attr("pad", "string", b"x" * 70000))
    assert sp.inspect_exr_header(flong, root_dir=tmp)["width"] == 4

    # 5. Dup attr, dup channel, 1-byte tail garbage, OOB offset, zero chunk, truncated chunk
    fdup_a = os.path.join(tmp, "dup_a.exr")
    write_exr(fdup_a, extra_attrs=attr("compression", "compression", bytes([11])))
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fdup_a, root_dir=tmp), "dup attr")

    fdup_c = os.path.join(tmp, "dup_c.exr")
    write_exr(fdup_c, channels=("R", "R", "G", "B"))
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fdup_c, root_dir=tmp), "dup ch")

    ftail = os.path.join(tmp, "tail1.exr")
    write_exr(ftail, pad_tail=b"\x00")
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(ftail, root_dir=tmp), "1-byte tail")

    foob = os.path.join(tmp, "oob.exr")
    write_exr(foob, bad_offset=999999)
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(foob, root_dir=tmp), "oob offset")

    fzero = os.path.join(tmp, "zero.exr")
    write_exr(fzero, packed_size=0)
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fzero, root_dir=tmp), "zero chunk")

    fbad_ch = os.path.join(tmp, "bad_ch.exr")
    write_exr(fbad_ch, channels=("R", "G"))
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fbad_ch, root_dir=tmp), "missing B")

    # 6. Multilayer EXR pass + cross-layer stitch reject
    fml = os.path.join(tmp, "ml.exr")
    write_exr(fml, channels=("ViewLayer.Combined.R", "ViewLayer.Combined.G", "ViewLayer.Combined.B"))
    assert sp.inspect_exr_header(fml, root_dir=tmp)["width"] == 4
    fcml = os.path.join(tmp, "cml.exr")
    write_exr(fcml, channels=("Combined.R", "Combined.G", "Combined.B"))
    assert sp.inspect_exr_header(fcml, root_dir=tmp)["width"] == 4
    fcross = os.path.join(tmp, "cross.exr")
    write_exr(fcross, channels=("LayerA.R", "LayerB.G", "LayerB.B"))
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fcross, root_dir=tmp), "cross-layer")

    # 7. PermissionError wrapped as PipelineError (cross-platform monkeypatch + POSIX chmod 000)
    import builtins
    fperm = os.path.join(tmp, "perm.exr")
    write_exr(fperm)
    orig_open = builtins.open
    def deny_open(p, *a, **kw):
        if isinstance(p, (str, os.PathLike)) and os.path.basename(os.fspath(p)) == os.path.basename(fperm):
            raise PermissionError("denied")
        return orig_open(p, *a, **kw)
    builtins.open = deny_open
    try:
        expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fperm, root_dir=tmp), "monkeypatch perm")
    finally:
        builtins.open = orig_open
    if os.name != "nt" and getattr(os, "geteuid", lambda: 1)() != 0:
        os.chmod(fperm, 0)
        try:
            expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(fperm, root_dir=tmp), "chmod 000")
        finally:
            os.chmod(fperm, 0o600)

    # 8. Path safety: symlinked root_dir allowed, leaf/intermediate/dangling symlink & root_dir=None
    real_root = os.path.join(tmp, "real_root")
    os.makedirs(os.path.join(real_root, "sub"))
    sym_root = os.path.join(tmp, "sym_root")
    os.symlink(real_root, sym_root)
    fok = os.path.join(real_root, "sub", "ok.exr")
    write_exr(fok)
    assert sp.inspect_exr_header(os.path.join(sym_root, "sub", "ok.exr"), root_dir=sym_root)["width"] == 4
    assert sp.inspect_exr_header(fok, root_dir=None)["width"] == 4
    expect_err("corrupt_or_illegal_exr",
               lambda: sp.inspect_exr_header(os.path.join(sym_root, "sub", "ok.exr"), root_dir=None),
               "non-sys parent sym no root")
    leaf_sym = os.path.join(real_root, "leaf.exr")
    os.symlink(fok, leaf_sym)
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(leaf_sym, root_dir=real_root), "leaf sym")
    expect_err("corrupt_or_illegal_exr", lambda: sp.inspect_exr_header(leaf_sym, root_dir=None), "leaf sym no root")
    mid_sym = os.path.join(real_root, "mid")
    os.symlink(os.path.join(real_root, "sub"), mid_sym)
    expect_err("corrupt_or_illegal_exr",
               lambda: sp.inspect_exr_header(os.path.join(mid_sym, "ok.exr"), root_dir=real_root), "mid sym")
    expect_err("corrupt_or_illegal_exr",
               lambda: sp.inspect_exr_header(os.path.join(mid_sym, "ok.exr"), root_dir=None), "mid sym no root")
    dang_sym = os.path.join(real_root, "dang")
    os.symlink(os.path.join(real_root, "nope"), dang_sym)
    expect_err("corrupt_or_illegal_exr",
               lambda: sp.inspect_exr_header(os.path.join(dang_sym, "x.exr"), root_dir=real_root), "dangling sym")

    # 9. Duck-typed ndarray (__bool__ raises ValueError) + _to_rgb48le + OCIO look/GroupTransform
    class DuckArray:
        def __init__(self, data):
            self.data = data
            self.shape = (2, 2, 3)
        def __bool__(self):
            raise ValueError("truth value of array is ambiguous")
        def copy(self):
            return DuckArray(list(self.data))
        def tolist(self):
            return self.data

    duck = DuckArray([0.0, 0.5, 1.0, -0.5, 2.0, 0.25] * 2)
    mapped = sp.apply_ocio_float32(duck, transform_fn=lambda x, **_: x)
    raw48 = sp._to_rgb48le(mapped, 2, 2)
    assert len(raw48) == 2 * 2 * 6
    vals = struct.unpack("<12H", raw48)
    assert vals[:5] == (0, 32768, 65535, 0, 65535), vals
    expect_err("encode_error", lambda: sp._to_rgb48le([float("nan")] * 12, 2, 2), "NaN pixel")
    expect_err("encode_error", lambda: sp._to_rgb48le(b"short", 2, 2), "short bytes")
    expect_err("ocio_error", lambda: sp.apply_ocio_float32(duck, dither_intensity=0.1, transform_fn=lambda x, **_: x),
               "nonzero dither")
    expect_err("ocio_error", lambda: sp.apply_ocio_float32(duck, dither_intensity=False, transform_fn=lambda x, **_: x),
               "bool dither")
    expect_err("ocio_error", lambda: sp.apply_ocio_float32(duck, transform_fn=lambda x, **_: None), "None mapped")

    seen_look = {}
    class FakeOCIO:
        ROLE_SCENE_LINEAR = "scene_linear"
        class Config:
            @staticmethod
            def CreateFromFile(p):
                seen_look["cfg"] = p
                return FakeOCIO.Config()
            def getDefaultDisplay(self): return "sRGB"
            def getProcessor(self, xfm):
                seen_look["xfm"] = xfm
                return self
            def getDefaultCPUProcessor(self): return self
            def apply(self, desc): seen_look["applied"] = True
        class DisplayViewTransform:
            def __init__(self, **kw): self.kw = kw
        class LookTransform:
            def __init__(self, **kw): self.kw = kw
        class GroupTransform:
            def __init__(self): self.items = []
            def appendTransform(self, t): self.items.append(t)
        class PackedImageDesc:
            def __init__(self, *a): self.a = a
    sys.modules["PyOpenColorIO"] = FakeOCIO
    try:
        sp.apply_ocio_float32(duck, ocio_config="c.ocio", view_transform="AgX", look="Punchy")
        assert seen_look["cfg"] == "c.ocio"
        assert isinstance(seen_look["xfm"], FakeOCIO.GroupTransform)
        assert isinstance(seen_look["xfm"].items[0], FakeOCIO.LookTransform)
        assert seen_look["xfm"].items[0].kw["looks"] == "Punchy"
    finally:
        sys.modules.pop("PyOpenColorIO", None)

    # 10. Pipeline checks: decode_fn callable, NaN clock, negative tail_latency before replace,
    #     KeyboardInterrupt cleanup, >256KB real child stderr no deadlock
    f_small = os.path.join(real_root, "s.exr")
    write_exr(f_small, w=2, h=2)
    out_mp4 = os.path.join(real_root, "out.mp4")
    expect_err("decode_error", lambda: sp.run_streaming_pipeline([f_small], out_mp4, root_dir=real_root),
               "missing decode_fn")

    import subprocess
    def child_ok(cmd, stdin, stdout, stderr):
        tmp_path = cmd[-1]
        script = (
            "import sys; sys.stdin.buffer.read(); "
            f"open({tmp_path!r}, 'wb').write(b'MP4OK')"
        )
        return subprocess.Popen([sys.executable, "-c", script], stdin=stdin, stdout=stdout, stderr=stderr)

    # NaN clock MUST fail
    expect_err("invalid_clock", lambda: sp.run_streaming_pipeline(
        [f_small], out_mp4, root_dir=real_root, decode_fn=lambda _: duck,
        transform_fn=lambda x, **_: x, popen_fn=child_ok, clock_fn=lambda: float("nan"),
        encoder_available_fn=lambda _: True,
    ), "NaN clock")

    # Negative tail_latency MUST fail BEFORE os.replace, leaving existing out_mp4 intact
    with open(out_mp4, "wb") as f:
        f.write(b"KEEP_OLD")
    ticks = iter([10.0, 9.0])
    expect_err("invalid_clock", lambda: sp.run_streaming_pipeline(
        [f_small], out_mp4, root_dir=real_root, decode_fn=lambda _: duck,
        transform_fn=lambda x, **_: x, popen_fn=child_ok, clock_fn=lambda: next(ticks),
        encoder_available_fn=lambda _: True,
    ), "negative tail latency")
    assert open(out_mp4, "rb").read() == b"KEEP_OLD"
    assert not any(n.endswith(".tmp") for n in os.listdir(real_root))

    # KeyboardInterrupt cleanup
    killed = {}
    class FakeProc:
        def __init__(self, cmd):
            open(cmd[-1], "wb").write(b"partial")
            self.stdin = open(os.devnull, "wb")
            self.stderr = None
            self.returncode = None
        def poll(self): return None if "killed" not in killed else -9
        def kill(self): killed["killed"] = True
        def wait(self, timeout=None): return -9

    def raise_ki(_):
        raise KeyboardInterrupt()

    # Trigger KeyboardInterrupt after proc starts (frame 2)
    calls = {"n": 0}
    def dec_ki(_):
        calls["n"] += 1
        if calls["n"] == 2:
            raise KeyboardInterrupt()
        return duck
    try:
        sp.run_streaming_pipeline(
            [f_small, f_small], os.path.join(real_root, "ki.mp4"), root_dir=real_root,
            decode_fn=dec_ki, transform_fn=lambda x, **_: x,
            popen_fn=lambda cmd, **_: FakeProc(cmd), encoder_available_fn=lambda _: True,
        )
        raise AssertionError("expected KeyboardInterrupt")
    except KeyboardInterrupt:
        pass
    assert killed.get("killed") is True
    assert not any(n.endswith(".tmp") for n in os.listdir(real_root))

    # >256KB real child stderr drain without deadlock
    def child_noisy(cmd, stdin, stdout, stderr):
        tmp_path = cmd[-1]
        script = (
            "import sys; sys.stdin.buffer.read(); "
            "sys.stderr.buffer.write(b'E' * 300000); sys.stderr.buffer.flush(); "
            f"open({tmp_path!r}, 'wb').write(b'NOISY_OK')"
        )
        return subprocess.Popen([sys.executable, "-c", script], stdin=stdin, stdout=stdout, stderr=stderr)

    seen_ocio = {}
    def cap_xfm(x, view_transform=None, look=None, ocio_config=None):
        seen_ocio.update(vt=view_transform, look=look, cfg=ocio_config)
        return x

    res = sp.run_streaming_pipeline(
        [f_small], os.path.join(real_root, "noisy.mp4"), root_dir=real_root,
        ocio_config="my.ocio", view_transform="AgX", look="High Contrast",
        decode_fn=lambda _: duck, transform_fn=cap_xfm,
        popen_fn=child_noisy, encoder_available_fn=lambda _: True,
    )
    assert res["ok"] is True and seen_ocio == {"vt": "AgX", "look": "High Contrast", "cfg": "my.ocio"}
    assert open(res["out_mp4"], "rb").read() == b"NOISY_OK"
    assert res["tail_latency_sec"] >= 0

    # Mid-run nonzero exit cleanup
    def child_fail(cmd, stdin, stdout, stderr):
        tmp_path = cmd[-1]
        script = f"import sys; open({tmp_path!r}, 'wb').write(b'bad'); sys.exit(7)"
        return subprocess.Popen([sys.executable, "-c", script], stdin=stdin, stdout=stdout, stderr=stderr)

    expect_err("mid_run_nonzero_exit", lambda: sp.run_streaming_pipeline(
        [f_small], os.path.join(real_root, "fail.mp4"), root_dir=real_root,
        decode_fn=lambda _: duck, transform_fn=lambda x, **_: x,
        popen_fn=child_fail, encoder_available_fn=lambda _: True,
    ), "nonzero exit")
    assert not any(n.endswith(".tmp") for n in os.listdir(real_root))

    # Symlink + parent-traversal escape rejected before decode_fn; decode_fn receives canonical path
    outside_sub = os.path.join(tmp, "outside_sub")
    os.makedirs(outside_sub)
    write_exr(os.path.join(tmp, "target.exr"), w=2, h=2)
    write_exr(os.path.join(real_root, "target.exr"), w=2, h=2)
    sym_out = os.path.join(real_root, "sym_out")
    os.symlink(outside_sub, sym_out)
    esc_frame = os.path.join(sym_out, "..", "target.exr")
    decoded_paths = []
    expect_err("corrupt_or_illegal_exr", lambda: sp.run_streaming_pipeline(
        [esc_frame], os.path.join(real_root, "esc.mp4"), root_dir=real_root,
        decode_fn=lambda p: decoded_paths.append(p) or duck, transform_fn=lambda x, **_: x,
        popen_fn=child_ok, encoder_available_fn=lambda _: True,
    ), "symlink parent traversal")
    assert decoded_paths == []
    assert sp.run_streaming_pipeline(
        [os.path.join(sym_root, "s.exr")], os.path.join(sym_root, "canon.mp4"), root_dir=sym_root,
        decode_fn=lambda p: decoded_paths.append(p) or duck, transform_fn=lambda x, **_: x,
        popen_fn=child_ok, encoder_available_fn=lambda _: True,
    )["ok"] is True
    assert decoded_paths == [os.path.realpath(f_small)]

    # out_mp4 equal to root_dir or "." rejected without leaving .tmp in parent directory
    for bad_out in (real_root, os.path.join(real_root, ".")):
        expect_err("corrupt_or_illegal_exr", lambda o=bad_out: sp.run_streaming_pipeline(
            [f_small], o, root_dir=real_root,
            decode_fn=lambda _: duck, transform_fn=lambda x, **_: x,
            popen_fn=child_ok, encoder_available_fn=lambda _: True,
        ), f"out_mp4 dir {bad_out}")
    assert not any(n.endswith(".tmp") for n in os.listdir(tmp))

print("PY_SUITE_OK")
`;

test('stream_pipeline.py OpenEXR 3.4, path safety, OCIO, clock, KI, and stderr drain', { skip: PY_SKIP }, () => {
  const r = runPy(PY_SUITE);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /PY_SUITE_OK/);
});
