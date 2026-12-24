# -*- coding: utf-8 -*-
"""300Hz-3.5kHz Voice Spectral Ducking + Post-Encode -14 LUFS / <= -1.0 dBTP Gate + 确定性混音。

原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。

- 旁白活跃区（10 ms 帧能量高于自身峰值 -40 dB）内，只把 SFX 的 300Hz–3.5kHz 频带压下去（带阻 + 余弦过渡包络），
  低频冲击与高频空气感不动；逐级加深闪避直到旁白对该频带的带内信噪比处处 ≥ MASK_MIN_SNR_DB，做不到就报错。
- 母带：整段线性增益 + 前瞻峰值限幅，量测交给 engine/audio/meter.py 的 ffmpeg ebur128；响度或真峰值不达标即 fail-closed。
- 同输入比特级可复现：48 kHz / 16 bit PCM 固定；解码走 ffmpeg（+bitexact）；plan 用规范化 JSON（键排序、无空白、无机器路径）。
- 输出先写进输出目录下的暂存目录，全部量测过关后再换入；任何一步失败都清掉暂存，不留半成品。
"""
import errno
import json
import math
import os
import shutil
import subprocess
from hashlib import sha256
from pathlib import Path

import numpy as np
import soundfile as sf

from .errors import SfxError
from .cue_matcher import SR, TOL_EARLY_MS, TOL_LATE_MS, TOL_STRONG_MS

VOICE_BAND = (300.0, 3500.0)
MASK_MIN_SNR_DB = 6.0
TARGET_LUFS, LOUDNESS_TOL_LU, MAX_DBTP = -14.0, 1.0, -1.0
# 逐级加深；-120 dB 等于把带内静掉：轻声、尾音极软的窗口到 -60 dB 仍可能不够
DUCK_STEPS_DB = (0.0, -12.0, -18.0, -24.0, -30.0, -40.0, -48.0, -60.0, -120.0)
LIMIT_CEILING_DB = -2.0
WIN_S, RAMP_S, PRE_S, POST_S = 0.05, 0.02, 0.03, 0.10
PRODUCTS = ('mix.wav', 'sfx-plan.json', 'mix-report.json')
STAGE_PREFIX = '.real-sfx-stage-'
BACKUP_PREFIX = '.real-sfx-backup-'


def _finite(x, what):
    if not np.isfinite(x).all():
        raise SfxError('clip.nonfinite', f'{what} 里有 NaN/Inf 采样')
    return x


def decode(path, sr=SR):
    """任意音频 → 48 kHz 立体声 float32；ffmpeg 解码出错（含坏文件头）即失败。"""
    from .._env import ffmpeg
    try:
        cmd = [ffmpeg(), '-hide_banner', '-nostats', '-nostdin', '-fflags', '+bitexact', '-i', str(path), '-vn', '-sn', '-dn', '-map', '0:a:0', '-flags:a', '+bitexact', '-ac', '2', '-ar', str(sr), '-f', 'f32le', 'pipe:1']
        r = subprocess.run(cmd, capture_output=True)
    except OSError as e:
        raise SfxError('env.ffmpeg', f'找不到 ffmpeg：{e}') from None
    if r.returncode != 0 or not r.stdout:
        tail = b'\n'.join(r.stderr.strip().splitlines()[-4:]).decode('utf-8', 'replace')
        raise SfxError('clip.decode', f'ffmpeg 解码失败（退出码 {r.returncode}）：{path}\n{tail}')
    x = np.frombuffer(r.stdout, '<f4').reshape(-1, 2).astype(np.float64)
    return _finite(x, str(path))


def _band_mask(n, lo, hi, taper=100.0):
    f = np.fft.rfftfreq(n, 1.0 / SR)

    def edge(fc):
        return np.clip((f - fc + taper / 2) / taper, 0.0, 1.0)
    return edge(lo) * (1.0 - edge(hi))


def split_voice_band(x):
    """→ (带内, 带外)；整段 FFT 的砖墙带通，边界 100 Hz 余弦过渡。"""
    X = np.fft.rfft(x, axis=0)
    m = _band_mask(len(x), *VOICE_BAND)[:, None]
    return (np.fft.irfft(X * m, n=len(x), axis=0), np.fft.irfft(X * (1.0 - m), n=len(x), axis=0))


def voice_active(voice, thr_rel_db=-40.0):
    """旁白活跃区，采样区间 [a, b) 的列表；10 ms 帧，短于 50 ms 的空隙并入。"""
    hop = int(SR * 0.01)
    n = len(voice) // hop
    p = (voice[:n * hop].reshape(n, hop, 2) ** 2).mean(axis=(1, 2))
    on = p > max(p.max() * 10 ** (thr_rel_db / 10), 1e-10)
    spans, start = [], None
    for i, flag in enumerate([*on.tolist(), False]):
        if flag and start is None:
            start = i
        elif not flag and start is not None:
            if spans and (i - spans[-1][1]) * hop < SR * 0.05:
                spans[-1] = (spans[-1][0], i)
            else:
                spans.append((start, i))
            start = None
    return [(a * hop, b * hop) for a, b in spans]


def duck_envelope(n, spans, gain_db):
    """带内增益包络：活跃区 [a, b] 全段压到 gain_db，余弦过渡只放在提前的 PRE 与拖后的 POST 缓冲里；相邻区间取更深的一侧。"""
    env = np.ones(n)
    if not spans:
        return env
    g = 10 ** (gain_db / 20.0)
    ramp = max(1, int(SR * RAMP_S))
    shape = 0.5 - 0.5 * np.cos(np.linspace(0.0, np.pi, ramp))
    for a, b in spans:
        s0, s1 = max(0, a - int(SR * PRE_S)), min(n, b + int(SR * POST_S))
        seg = np.full(s1 - s0, g)
        k_in = min(ramp, a - s0, len(seg) // 2)             # 过渡最多铺到 a 为止：活跃区里不留没压够的采样
        k_out = min(ramp, s1 - b, len(seg) // 2)
        seg[:k_in] = 1.0 - (1.0 - g) * shape[:k_in]
        seg[len(seg) - k_out:] = 1.0 - (1.0 - g) * shape[::-1][:k_out]
        env[s0:s1] = np.minimum(env[s0:s1], seg)
    return env


def _band_power(x, pad_to=None):
    """逐声道算带内功率、取最响的声道：反相立体声 [s, -s] 先混成单声道会抵消成 0，会绕过闪避与掩蔽检测。

    短于目标窗长时先加窗再零填充至 pad_to，避免短促窗口频率分辨率崩塌并防止借用窗外采样。
    """
    n = len(x)
    if n == 0:
        return 0.0
    fft_n = max(n, pad_to or 0)
    win = np.hanning(n) if n > 2 else np.ones(n)
    m = _band_mask(fft_n, *VOICE_BAND)
    return max(float((np.abs(np.fft.rfft(x[:, c] * win, n=fft_n)) ** 2 * m).sum()) for c in range(x.shape[1]))


def _span_windows(a, b, w):
    """把活跃区间 [a, b) 切为检查窗；短于 w 的区间与尾部残余片段都独立纳入检测，绝不静默跳过。"""
    if b <= a:
        return []
    if b - a < w:
        return [(a, b)]
    windows = [(s, s + w) for s in range(a, b - w + 1, w)]
    rem = (b - a) % w
    if rem:
        windows.append((b - rem, b))
    return windows


def mask_conflicts(voice, sfx, spans, win_s=WIN_S, min_snr_db=MASK_MIN_SNR_DB):
    """旁白活跃区里，SFX 带内功率高过旁白带内功率 - min_snr_db 的 50 ms（含短窗/尾窗）窗口数 → (冲突数, 检查的窗口数)。"""
    w = max(1, int(SR * win_s))
    thr = 10 ** (min_snr_db / 10.0)
    conflicts, checked = 0, 0
    for a, b in spans:
        a, b = max(0, int(a)), min(len(voice), len(sfx), int(b))
        for s, e in _span_windows(a, b, w):
            checked += 1
            v, f = _band_power(voice[s:e], pad_to=w), _band_power(sfx[s:e], pad_to=w)
            if f > v / thr:
                conflicts += 1
    return conflicts, checked


def _apply_duck(inside, outside, env, fullband=False):
    return (outside + inside) * env if fullband else outside + inside * env


def _select_duck(sfx, voice, spans, steps=DUCK_STEPS_DB):
    """先测带阻后的完整输出 SFX（outside + inside * env）；若过渡带泄漏仍掩蔽旁白，再退回整段宽带闪避。"""
    if not spans:
        return 0.0, 0, 0, False
    if not steps:
        return 0.0, len(spans), 0, False
    inside, outside = split_voice_band(sfx)
    n = len(sfx)
    conflicts, checked = len(spans), 0
    for fullband in (False, True):
        for db in steps:
            if fullband and db == 0.0:
                continue
            env = duck_envelope(n, spans, db)[:, None]
            ducked = _apply_duck(inside, outside, env, fullband=fullband)
            conflicts, checked = mask_conflicts(voice, ducked, spans)
            if conflicts == 0:
                return db, 0, checked, fullband
    return steps[-1], conflicts, checked, True


def choose_duck(sfx, voice, spans, steps=DUCK_STEPS_DB):
    """不下手 → 逐级加深到 0 冲突，返回 (闪避 dB, 冲突数, 检查窗口数)；没有旁白就不闪避。"""
    return _select_duck(sfx, voice, spans, steps)[:3]


def _write_wav(path, x):
    with sf.SoundFile(str(path), 'w', samplerate=SR, channels=2, format='WAV', subtype='PCM_16') as f:
        f.write(np.clip(x, -1.0, 1.0 - 2 ** -15).astype(np.float32))


def encode(path, dest):
    """成片编码：AAC 192 kbps（封装 m4a）。编码器版本不同，解码结果会有微小差别。"""
    from .._env import ffmpeg
    try:
        r = subprocess.run([ffmpeg(), '-hide_banner', '-nostats', '-fflags', '+bitexact', '-i', str(path), '-vn', '-map_metadata', '-1',
                            '-c:a', 'aac', '-b:a', '192k', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-y', str(dest)], capture_output=True)
    except OSError as e:
        raise SfxError('env.ffmpeg', f'找不到 ffmpeg：{e}') from None
    if r.returncode != 0:
        raise SfxError('gate.encode', 'ffmpeg 编码 AAC 失败（退出码 '
                       f'{r.returncode}）：' + b'\n'.join(r.stderr.strip().splitlines()[-4:]).decode('utf-8', 'replace'))


def measure(path, own_wav=True):
    from ..meter import ebur128
    try:
        return ebur128(str(path), own_wav=own_wav)
    except OSError as e:
        raise SfxError('env.ffmpeg', f'找不到 ffmpeg：{e}') from None
    except RuntimeError as e:
        raise SfxError('gate.measure', str(e)) from None


def gate(m):
    """-14 ± 1 LUFS 且真峰值 ≤ -1.0 dBTP，否则 SfxError('gate.…')。"""
    lufs, tp = m['I_LUFS'], m['TP_dBTP']
    if not lufs > -70.0:
        raise SfxError('gate.loudness', f'成片静音或没有可测的块：I = {lufs} LUFS')
    if abs(lufs - TARGET_LUFS) > LOUDNESS_TOL_LU:
        raise SfxError('gate.loudness', f'积分响度 {lufs:.2f} LUFS，超出 {TARGET_LUFS:g} ± {LOUDNESS_TOL_LU:g}')
    if tp > MAX_DBTP:
        raise SfxError('gate.true_peak', f'真峰值 {tp:.2f} dBTP，超过 {MAX_DBTP:g} dBTP')
    return {'lufs': lufs, 'dbtp': tp}


def _place(stem, clip, t_plan, gain_db, i, t_event=None):
    if not math.isfinite(t_plan) or t_plan < 0:
        raise SfxError('timeline.invalid', f'cue {i} 落点时间为负数或非法：{t_plan!r}')
    if t_event is not None and (not math.isfinite(t_event) or t_event < 0):
        raise SfxError('timeline.invalid', f'cue {i} 事件时间为负数或非法：{t_event!r}')
    peak = float(np.abs(clip).max()) if len(clip) else 0.0
    onset = int(np.argmax(np.abs(clip).max(1) > peak * 10 ** (-40 / 20))) if peak > 0 else 0
    if not peak > 0 or onset > len(clip) // 2:
        raise SfxError('clip.silent', f'cue {i} 没有可对齐的起音')
    t_onset_idx = int(round(t_plan * SR))
    if t_onset_idx >= len(stem):
        raise SfxError('cue.overshoot', f'cue {i} 落在时间线结束之后（{t_plan:.3f}s）')
    # 留最多 2 ms 前导静音在 t_plan 之前，使真实起音对齐 t_plan 而不是被前导推迟
    start = max(0, onset - int(SR * 0.002))
    preroll = onset - start
    a = t_onset_idx - preroll
    if a < 0:
        start += -a
        a = 0
    placed = clip[start:][:len(stem) - a]
    stem[a:a + len(placed)] += placed * 10 ** (gain_db / 20.0)
    ref = t_plan if t_event is None else t_event
    actual_onset_idx = a + (onset - start)
    return (actual_onset_idx / SR - ref) * 1000.0


def render_stem(plan, lib):
    """按 plan 把真实录音叠到一条 48 kHz 立体声 SFX 干声上；返回 (stem, 每条 cue 的落点误差 ms)。"""
    stem, errs = np.zeros((int(round(plan['duration_s'] * SR)), 2)), []
    for i, c in enumerate(plan['events']):
        errs.append(_place(stem, decode(lib.resolve_by_id(c['item_id']))[:int(c['take_s'] * SR)],
                           c['t_plan'], c['gain_db'], i, t_event=c.get('t_event')))
    return stem, errs


def mix(plan, stem, voice=None, duck_steps=DUCK_STEPS_DB):
    """干声 + 旁白 → (成片前的混音, 报告)；完整输出 SFX 必须 0 掩蔽冲突，否则 fail-closed。"""
    spans = voice_active(voice) if voice is not None and len(voice) else []
    n = max(len(stem), 1 if voice is None else len(voice), 2)
    stem = np.vstack([stem, np.zeros((n - len(stem), 2))])
    duck_db, conflicts, checked, fullband = _select_duck(stem, voice, spans, duck_steps)
    if conflicts:
        mode = '宽带' if fullband else '带内'
        raise SfxError('mask.conflict', f'旁白活跃区有 {conflicts}/{checked} 个 {WIN_S * 1000:.0f} ms 窗被 SFX 掩蔽'
                                        f'（{mode}已压到 {duck_steps[-1] if duck_steps else 0.0:g} dB，要求带内信噪比 ≥ {MASK_MIN_SNR_DB:g} dB）')
    inside, outside = split_voice_band(stem)
    env = duck_envelope(n, spans, duck_db)[:, None]
    ducked_sfx = _apply_duck(inside, outside, env, fullband=fullband)
    if spans:
        # 对实际混入的完整 SFX 复核一遍，杜绝过渡带泄漏导致的假通过
        final_conflicts, checked = mask_conflicts(voice, ducked_sfx, spans)
        if final_conflicts:
            raise SfxError('mask.conflict', f'完整 SFX 复核仍有 {final_conflicts}/{checked} 个窗掩蔽旁白')
    out = ducked_sfx.copy()
    if voice is not None:
        out[:len(voice)] += voice
    return _finite(out, '混音'), {'duck_db': duck_db, 'duck_mode': 'fullband' if fullband else 'band',
                                  'mask_conflicts': 0, 'voice_windows': checked, 'voice_spans': len(spans)}


def limit(x, ceiling_db=LIMIT_CEILING_DB, win_s=0.02):
    """前瞻峰值限幅：每采样所需增益先在 ±10 ms 窗内取最小、再滑动平均，所以任何近邻的峰都不会被推过 ceiling。纯 numpy，确定性。"""
    w = int(SR * win_s) | 1
    need = np.minimum(1.0, 10 ** (ceiling_db / 20) / np.maximum(np.abs(x).max(1), 1e-12))
    g = np.lib.stride_tricks.sliding_window_view(np.pad(need, w // 2, mode='edge'), w).min(1)
    h = max(1, w // 2) | 1
    return x * np.convolve(g, np.ones(h) / h, mode='same')[:, None]


def master(stage, mix_x, plan_bytes):
    """整段增益到 -14 LUFS + 前瞻限幅，按终混 WAV 与 AAC 编码后音轨各自的实测值迭代，最后两者都过门禁（不达标即报错）。"""
    _write_wav(stage / 'premaster.wav', mix_x)
    m = measure(stage / 'premaster.wav')
    if not m['I_LUFS'] > -70.0:
        raise SfxError('gate.loudness', f'混音静音或没有可测的块：I = {m["I_LUFS"]} LUFS')
    gain_db, ceiling_db, best = TARGET_LUFS - m['I_LUFS'], LIMIT_CEILING_DB, None
    m, e = m, m

    def take(gain_db, ceiling_db):                      # 写 WAV、编 AAC、量两份；真峰值超标时返回超出量
        nonlocal m, e
        _write_wav(stage / 'mix.wav', limit(mix_x * 10 ** (gain_db / 20.0), ceiling_db))
        encode(stage / 'mix.wav', stage / 'mix.m4a')
        m, e = measure(stage / 'mix.wav'), measure(stage / 'mix.m4a', own_wav=False)
        return max(m['TP_dBTP'], e['TP_dBTP']) - MAX_DBTP

    for _ in range(6):
        for _ in range(4):                              # 先把两份音轨的真峰值都压进门禁
            over = take(gain_db, ceiling_db)
            if over <= 0:
                break
            ceiling_db -= over + 0.1
        dev = max(abs(x['I_LUFS'] - TARGET_LUFS) for x in (m, e))
        best = min(best or (9.0, gain_db, ceiling_db), (dev, gain_db, ceiling_db))
        if dev <= 0.35:                                 # 编码后通常比 WAV 低零点几 LU，两者贴不到同一个数
            break
        gain_db += TARGET_LUFS - e['I_LUFS']            # 以编码后的为准：响度差多少补多少
    if (best[1], best[2]) != (gain_db, ceiling_db):     # 没收敛：回到离目标最近的那一版（仍要过门禁）
        gain_db, ceiling_db = best[1], best[2]
        take(gain_db, ceiling_db)
    stats = gate(m)
    _write_bytes(stage / 'sfx-plan.json', plan_bytes)
    encoded = gate(e)
    return dict(stats, gain_db=round(gain_db, 4), limit_ceiling_db=round(ceiling_db, 2), encoded=encoded, plan_sha256=json.loads(plan_bytes)['sha256'])


def _assert_safe_entry(path, root_resolved):
    if path.is_symlink():
        raise SfxError('path.escape', f'目标路径是符号链接：{path}')
    if not path.resolve().is_relative_to(root_resolved):
        raise SfxError('path.escape', f'目标路径越出输出目录：{path}')


def _write_bytes(path, payload):
    p = Path(path)
    if p.is_symlink():
        raise SfxError('path.escape', f'目标文件是符号链接：{p}')
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(str(p), flags, 0o644)
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise SfxError('path.escape', f'目标文件是符号链接：{p}') from None
        raise
    with os.fdopen(fd, 'wb') as f:
        f.write(payload)


def _stage_dir(out, overwrite):
    if out.is_symlink():
        raise SfxError('path.escape', f'输出目录是符号链接：{out}')
    try:
        out.mkdir(parents=True, exist_ok=True)
        out_resolved = out.resolve()
        names = sorted(p.name for p in out_resolved.iterdir())
    except OSError as e:
        raise SfxError('env.not_writable', f'输出目录不可用：{out}（{e}）') from None
    for n in names:
        p = out_resolved / n
        if p.is_symlink() and (n in PRODUCTS or n.startswith((STAGE_PREFIX, BACKUP_PREFIX))):
            raise SfxError('path.escape', f'输出位置 {p} 是符号链接：拒绝写入')
    stale = [n for n in names if n in PRODUCTS or n.startswith(STAGE_PREFIX)]
    if stale and not overwrite:
        raise SfxError('residual.output_dir', f'输出目录里有上次的产物 {stale}：换个目录，或加 --overwrite')
    for n in names:
        if n.startswith((STAGE_PREFIX, BACKUP_PREFIX)):
            raise SfxError('residual.stage', f'输出目录里有上次中断留下的暂存或备份目录 {n}：先人工核对并清掉')
        if overwrite and n in PRODUCTS and not (out_resolved / n).is_file():
            raise SfxError('path.escape', f'输出位置 {out_resolved / n} 不是普通文件（是目录或符号链接）：换目录，或先人工处理')
    try:
        stage = out_resolved / f'{STAGE_PREFIX}{os.getpid()}'
        _assert_safe_entry(stage, out_resolved)
        stage.mkdir()
    except OSError as e:
        raise SfxError('env.not_writable', f'建不了暂存目录：{e}') from None
    return stage


def render(lib, plan, out_dir, voice_path=None, overwrite=False, duck_steps=DUCK_STEPS_DB):
    """plan → mix.wav + sfx-plan.json + mix-report.json；返回报告。"""
    plan_bytes = json.dumps(plan, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('utf-8')
    out = Path(out_dir)
    stage = _stage_dir(out, overwrite)
    try:
        if not plan['events']:
            raise SfxError('events.empty', 'plan 里 0 条 cue：没有可渲染的事件')
        stem, errs = render_stem(plan, lib)
        for c, err in zip(plan['events'], errs):
            if c['strong']:
                bad, lim_desc = abs(err) >= TOL_STRONG_MS, f'±{TOL_STRONG_MS:g} ms'
            else:
                bad, lim_desc = (err > TOL_LATE_MS or err < -TOL_EARLY_MS), f'-{TOL_EARLY_MS:g}..+{TOL_LATE_MS:g} ms'
            if bad:
                raise SfxError('align.out_of_tolerance', f'cue {c["event"]} 落点差 {err:.1f} ms，超过 {lim_desc}')
        voice = _finite(decode(voice_path), str(voice_path)) if voice_path else None
        mix_x, rep = mix(plan, stem, voice, duck_steps)
        rep.update(master(stage, mix_x, plan_bytes))
        rep.update(schema='real-sfx-report/1', cues=len(plan['events']), placement_error_ms=[round(e, 3) for e in errs],
                   wav_sha256=sha256((stage / 'mix.wav').read_bytes()).hexdigest())
        _write_bytes(stage / 'mix-report.json', json.dumps(rep, sort_keys=True, separators=(',', ':')).encode('utf-8'))
        _publish(stage, out)
        return rep
    finally:
        # 成功时暂存目录已空、失败时不留半成品，两种情况都清
        shutil.rmtree(stage, ignore_errors=True)


def _publish(stage, out):
    """暂存 → 输出目录。先把旧产物挪进备份目录，换入失败就挪回去；回滚也失败则保留备份并报错。"""
    if out.is_symlink():
        raise SfxError('path.escape', f'输出目录是符号链接：{out}')
    out_resolved = out.resolve()
    _assert_safe_entry(stage, out_resolved)
    backup = out_resolved / f'{BACKUP_PREFIX}{os.getpid()}'
    _assert_safe_entry(backup, out_resolved)
    for n in PRODUCTS:
        _assert_safe_entry(stage / n, out_resolved)
        _assert_safe_entry(out_resolved / n, out_resolved)
        _assert_safe_entry(backup / n, out_resolved)
        if (out_resolved / n).exists() and not (out_resolved / n).is_file():
            raise SfxError('path.escape', f'输出位置 {out_resolved / n} 不是普通文件')
    moved, published = [], []
    try:
        if any((out_resolved / n).exists() for n in PRODUCTS):
            backup.mkdir()
        for n in PRODUCTS:
            target = out_resolved / n
            _assert_safe_entry(target, out_resolved)
            if target.exists():
                os.replace(target, backup / n)
                moved.append(n)
        for n in PRODUCTS:
            target = out_resolved / n
            _assert_safe_entry(target, out_resolved)
            _assert_safe_entry(stage / n, out_resolved)
            os.replace(stage / n, target)
            published.append(n)
    except OSError as e:
        problem = f'发布失败（{e}）'
        try:
            for n in published:
                os.unlink(out_resolved / n)
            for n in moved:
                os.replace(backup / n, out_resolved / n)
        except OSError as re:
            raise SfxError('publish.rollback_failed',
                           f'{problem}，回滚也失败（{re}）：旧产物保留在 {backup}，没有删除，请人工恢复') from None
        if backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
        raise SfxError('publish.failed', f'{problem}：旧产物已原样放回，没有留下新产物') from None
    if backup.exists():
        shutil.rmtree(backup, ignore_errors=True)
