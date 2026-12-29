# -*- coding: utf-8 -*-
"""北冥引擎 · 声画拍点核对（四条路线通用）：画面打点离整帧、离节拍网格、离时间线、离音乐起音各有多远；声音表时刻离画面结果帧
有多远（按不对称的同步容差）；可选查静默段、实测混音里的起音。超差以退出码 4 挡在出片之前。

用法（在仓库根目录）：
  python -m engine.audio.cuecheck <作品目录> [--grid 2] [--tol-ms 0.5] [--keys 类型或 id,…] [--silence 段,段] [--quiet-db 15] [--breath]
         [--film <film.json>] [--events <events.json>] [--timeline <timeline.json>] [--onsets <score_onsets.json>] [--mix <mix.wav>]
         [--measure] [--early-ms 10.4] [--late-frames 1] [--report <cuecheck.json>] [--json]

事件表（与路线无关，找到的都核对）：
  · <作品>/events.json（页面 window.EV 导出，C 路线）：带 cue（或历史写法的 hit）的事件是画面打点；snap: false 的不对网格（刻意离拍）；
    key: true 是关键事件
  · film.json v2 的 events[]（字段以作品描述 engine/production/film.js 为准：id、frame、shot、audio、visual、domain、sync、beat……；
    时间只认整数帧 frame）：
    - 写了 beat（从 0 起的绝对拍号，可带小数）的事件是对拍的画面打点：画面在第 floor(拍点帧) 帧（画面先到），核对 frame 与拍号一致、
      拍号落在 --grid 细分上（十六分写 --grid 4）、有登记的音乐起音时离拍点 ≤ tol；拍点不落整帧时不判「离整帧」（作品描述只提示）
    - 写了 audio（声音表里的 cue id）的事件核对声画同步，声音时刻依次从两处找：声音表（film.json audio.cues 指向的文件，A 路线《北冥》
      是 audio/cues.json，取 cue 的 t）→ 声音脚本登记的起音（out/score_onsets.json 的 onsets，B、C 路线的声音脚本用
      engine.audio.cues.Onsets.mark(t, 标签) 登记，标签写 audio 的值或事件 id）。核对"声音时刻 − 画面结果帧"落在同步容差里：
      声音晚 0 – late-frames 帧（默认 1 帧）、早不超过 early-ms（默认 0.25 帧 ≈ 10.4 ms @24 fps）；sync: "lip" 允许晚 2 帧，
      "soft" 只告警，"none" 不查，不写就是硬门（routes/directing/craft/animation.md §5.7，与 tools/qa 的 sync 同口径）。
      两处都查不到这个声音时记一条告警（不静默跳过）：声明了声音却没有登记，只能等成片由 tools/qa sync 实测
节拍网格：timeline.json 的 secs（页面导出，与 engine/core/tempo.js 同一张表）；film.json v2 的 timeline（三种写法都认，与
  engine/production/timeline.js 的 beatGrid 同一换算：sections [{id, start 帧, bpm, meter}]、beats [逐拍帧…]、bars [[每拍帧数…]…]，
  写法不对退出 4）；或历史写法的全局 BPM。--grid 是一拍细分：2 八分、3 三连、4 十六分、6、8……
关键事件集合：--keys、film.json 的 cuecheck.keys、timeline.json 的 keys / KEYS / KEY，或 events.json 的事件自己 key: true；写法是事件类型
  或 cue / id。关键事件必须有同一时刻（≤ tol）的音乐起音（score_onsets.json 的 notes 里任意一个，不要求打标签），否则判不通过。
默认值：--grid、--tol-ms、--silence、--quiet-db 没给时取 film.json 的 cuecheck.{grid, tolMs, silence, quietDb}，再缺省 2 / 0.5 / 无 / 15。
--breath（或 film.json 的 cuecheck.breath: true，默认关）：静默段按作曲内核的「悬停呼吸段」口径判：核心窗排除段首 0.30 s 余韵与段末 0.42 s 弱起引子，
  对比基准取全片 RMS 与紧随其后段 RMS 的较大值。不开时静默段口径不变（起音全段不许有，只对全片 RMS 比）。
--measure：在混音（有分轨时用该声音所在总线的分轨）里实测瞬态类声音事件的起音（2 ms 包络、抬升 ≥ 9 dB、峰前 20% 处），
  按同步容差再看一遍；实测只给告警，成片的声画同步以 tools/qa 对最终文件的 sync 检查为准。

退出码（附录 C1）：0 全部通过（会打印 CUECHECK OK）；4 有超差（CUECHECK FAIL）；2 用法错误；3 缺事件表 / 时间表 / 混音；1 运行失败。
报告：--report 写一份 JSON（附录 C8 的 checks 加逐事件明细 events、silences，结构见 routes/directing/PRODUCTION-SPEC.md §9）。
  maxDeltaMs（报告与 --json 的 data 都有）：所有硬门核对项里最大的偏差（毫秒）＝ 画面打点离整帧 / 网格 / 时间线 / 音乐起音，
  与声画同步声明值的 |声音时刻 − 画面结果帧|（sync 写 soft 的只告警、--measure 的实测只作参考，都不计入）。
  A 路线只有同步核对时它就是最大的同步偏差；1 帧 = 1000 / fps 毫秒。一项都没量到（例如声音时刻都查不到、只有告警）时是 null，
  不写 0：0 读起来像「全部对齐」。

接口：check(film_dir, tol_ms=0.5, grid=2, silences=(), quiet_db=15.0, out=print, **选项) → bool（旧调用照用）
      run_check(...) → 报告 dict
"""
import bisect
import json
import math
import os
import sys
from fractions import Fraction

import numpy as np

from ._cli import ArgumentParser, CliError, rel as _rel, run as run_cli, sha256_file
from .cues import Tempo

DEF_TOL_MS = 0.5


def _ci(d, *names):
    """大小写不敏感地取字段（历史时间表的键名有全大写、全小写、混用三种写法）"""
    low = {k.lower(): v for k, v in d.items()}
    for n in names:
        if n.lower() in low:
            return low[n.lower()]
    return None


def _load_json(p, what):
    try:
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        return None
    except ValueError as e:
        raise CliError('contract.json', f'{what} 不是合法 JSON：{p}（{e}）', hint='重新导出（node engine/render/events.mjs <作品>）') from None


class BeatGrid:
    """film.json v2 的 timeline 统一成逐拍帧表（与 engine/production/timeline.js 的 beatGrid、frameOfBeat 同一换算）：
    sections 每段按 BPM 从 start 帧起排拍；beats 原样；bars 从 start 帧起逐小节累加每拍帧数。
    off_grid(t, div) 离最近的 1/div 拍有多远（秒）；address(t, div) "段小节.拍+分数"；frame_of_beat(拍号) → 帧（可带小数，超出节拍表 None）；
    by_id 段落 → {t0, t1}（静默段用）"""

    def __init__(self, tl, fps, frame_count):
        forms = [k for k in ('sections', 'beats', 'bars') if tl.get(k) is not None]
        if len(forms) != 1:
            raise ValueError(f'必须且只能用一种写法（sections / beats / bars），收到 {" + ".join(forms) or "都没有"}')
        self.form, self.fps, self.beats, self.bar_starts, self.secs = forms[0], fps, [], [], []
        if self.form == 'sections':
            ss = tl['sections']
            for k, s in enumerate(ss):
                end = ss[k + 1]['start'] if k + 1 < len(ss) else frame_count
                fpb, meter, first, n = fps * 60 / s['bpm'], s.get('meter', 4), len(self.beats), 0
                while s['start'] + n * fpb < end - 1e-6:
                    if n % meter == 0:
                        self.bar_starts.append(len(self.beats))
                    self.beats.append(s['start'] + n * fpb)
                    n += 1
                self.secs.append({'id': s['id'], 'start': s['start'], 'end': end, 'fpb': fpb, 'first': first})
        else:
            if self.form == 'beats':
                self.beats = [float(f) for f in tl['beats']]
                self.bar_starts = list(range(0, len(self.beats), tl.get('meter', 4)))
                start = tl['beats'][0]
            else:
                f = start = tl.get('start', 0)
                for bar in tl['bars']:
                    self.bar_starts.append(len(self.beats))
                    for n in bar:
                        self.beats.append(float(f))
                        f += n
            self.secs.append({'id': tl.get('id', 'M'), 'start': start, 'end': frame_count, 'fpb': None, 'first': 0})
        if not self.beats:
            raise ValueError('节拍表里一拍都没有')
        for s in self.secs:
            s['t0'], s['t1'] = s['start'] / fps, s['end'] / fps
        self.by_id = {s['id']: s for s in self.secs}

    def _at(self, f):
        """f 帧所在的拍 k 与这一拍的长度（帧）；第一拍之前、最后一拍之后按相邻一拍外推"""
        b = self.beats
        k = max(0, bisect.bisect_right(b, f + 1e-6) - 1)
        if k + 1 < len(b):
            return k, b[k + 1] - b[k]
        return k, self.secs[-1]['fpb'] or (b[k] - b[k - 1] if k else float(self.fps))

    def off_grid(self, t, div=2):
        f = t * self.fps
        k, n = self._at(f)
        step = n / div
        return abs(f - (self.beats[k] + round((f - self.beats[k]) / step) * step)) / self.fps

    def frame_of_beat(self, beat):
        k = int(math.floor(beat + 1e-6))
        if k < 0:
            return None
        if k >= len(self.beats):
            s = self.secs[-1]
            return s['start'] + (beat - s['first']) * s['fpb'] if s['fpb'] else None
        return self.beats[k] + (beat - k) * self._at(self.beats[k])[1]

    def address(self, t, div=2):
        f = t * self.fps
        k, n = self._at(f)
        frac = Fraction((f - self.beats[k]) / n).limit_denominator(max(8, int(div) * 4))
        k, frac = k + int(frac), frac - int(frac)   # 差一点就到下一拍（秒只保留 6 位小数）时进位，不写成「x.y+1/1」
        sec = next((s for s in reversed(self.secs) if s['first'] <= k), self.secs[0])
        bars = [i for i in self.bar_starts if sec['first'] <= i <= k]
        return f"{sec['id']}{len(bars)}.{k - (bars[-1] if bars else sec['first']) + 1}" + (f'+{frac.numerator}/{frac.denominator}' if frac else '')


def tempo_of(tl, film=None):
    """时间表 → (Tempo / BeatGrid 或 None, 说明)。timeline.json 的 secs / SECS、全局 BPM 优先；其次 film.json v2 的 timeline（三种写法）"""
    if tl:
        fps = _ci(tl, 'fps') or (film or {}).get('fps') or 24
        secs = _ci(tl, 'secs')
        if isinstance(secs, list) and secs and all(isinstance(s, dict) and 't0' in s and 'bpm' in s for s in secs):
            return Tempo([dict(s, meter=s.get('meter', 4)) for s in secs], fps, digits=None), 'timeline.secs'
        bpm = _ci(tl, 'bpm')
        if isinstance(bpm, (int, float)) and bpm > 0:
            meter = _ci(tl, 'meter', 'bar_beats') or 4
            return Tempo([{'id': 'A', 't0': 0.0, 'bpm': float(bpm), 'meter': meter}], fps, digits=None), 'timeline.BPM'
    t2 = (film or {}).get('timeline')
    if film and isinstance(t2, dict) and any(t2.get(k) is not None for k in ('sections', 'beats', 'bars')):
        try:
            g = BeatGrid(t2, film['fps'], film['frameCount'])
        except (ValueError, KeyError, TypeError, ZeroDivisionError) as e:
            raise CliError('contract.timeline', f'film.json 的 timeline 读不了：{e}',
                           hint='node engine/production/film.js check <作品> 看完整诊断（写法见 engine/production/timeline.js 的 beatGrid）') from None
        return g, f'film.json timeline.{g.form}'
    return None, None


def _address(tempo, t, grid):
    if hasattr(tempo, 'address'):
        return tempo.address(t, grid)
    s = tempo.section(t + 1e-6)                 # 秒只保留 6 位小数：差不到 1 µs 就到下一段的，算下一段
    # 先把拍数整体取成分数再拆小节、拍：90 BPM 下 1.333333 s 是 1.9999995 拍，先拆整拍会得到「A1.2+1/1」（应为 A1.3）
    q = Fraction((t - s['t0']) / (60 / s['bpm'])).limit_denominator(max(8, int(grid) * 4))
    bar, beat = divmod(q, s['meter'])
    frac = beat - int(beat)
    return f"{s['id']}{int(bar) + 1}.{int(beat) + 1}" + (f'+{frac.numerator}/{frac.denominator}' if frac else '')


def measure_onset(x, sr, t, early=0.15, late=0.25, min_rise_db=9.0, ok=None):
    """t 附近（前 early、后 late 秒）找最像"这一下"的起音：一阶预加重与全频带两路 2 ms RMS 包络（0.5 ms 步长），
    候选是比此前 5–20 ms 底噪抬高 ≥ min_rise_db 的局部峰，起音取峰前越过「底噪 + 20%×(峰 − 底噪)」的位置。
    ok=(早, 晚)：准点处这么多秒以内已经有抬升 ≥ 12 dB 的一下就认它，旁边更响的脚步、雨点是别的声音。
    方法与 tools/qa/lib/audio.mjs 的 findOnset 相同（同一仓库的声画同步检查，口径一致）。返回秒或 None"""
    if ok and (here := measure_onset(x, sr, t, *ok, 12.0)) is not None:
        return here
    best = None
    for emph in (0.0, 0.97):
        r = _onset_in(x, sr, t, early, late, min_rise_db, emph)
        if r and (best is None or r[1] > best[1] + 3):
            best = r
    return None if best is None else round(best[0], 5)


def _onset_in(x, sr, t, early, late, min_rise_db, emph):
    win, hop = max(8, int(round(sr * 0.002))), max(1, int(round(sr * 0.0005)))
    a, b = max(1, int((t - early - 0.03) * sr)), min(len(x), int(np.ceil((t + late + 0.03) * sr)))
    if b - a <= win + 8:
        return None
    seg = x[a:b] - emph * x[a - 1:b - 1]
    c = np.concatenate([[0.0], np.cumsum(seg * seg)])
    m = (len(seg) - win) // hop
    starts = np.arange(m) * hop
    env = np.sqrt((c[starts + win] - c[starts]) / win)
    t0 = (a + win / 2) / sr
    hs = hop / sr
    k0, k1 = max(1, int(round((t - early - t0) / hs))), min(len(env) - 2, int(round((t + late - t0) / hs)))
    fl0, fl1 = int(round(0.005 / hs)), int(round(0.02 / hs))
    cands = []
    for k in range(k0, k1 + 1):
        if not (env[k] >= env[k - 1] and env[k] >= env[k + 1]):
            continue
        j = min(len(env), k + int(round(0.01 / hs)) + 1)
        if env[k:j].max() > env[k]:
            continue
        lo, hi = max(0, k - fl1), max(0, k - fl0)
        fl = float(np.median(env[lo:hi])) if hi > lo else float(env[0])
        rise = 20 * np.log10((env[k] + 1e-9) / (fl + 1e-9))
        if rise >= min_rise_db:
            cands.append((k, rise, fl, float(env[k])))
    if not cands:
        return None
    cands.sort(key=lambda c: -c[1])
    best = cands[0]
    for cnd in cands[1:]:
        if cnd[1] >= 0.7 * best[1] and abs(t0 + cnd[0] * hs - t) < abs(t0 + best[0] * hs - t):
            best = cnd
    k, rise, fl, pk = best
    thr = fl + 0.2 * (pk - fl)
    while k > 0 and env[k - 1] >= thr:
        k -= 1
    kk = k - 1 + (thr - env[k - 1]) / max(1e-12, env[k] - env[k - 1]) if k > 0 else 0
    return t0 + kk * hs + 0.46 * win / sr, rise


def measure_pcenter(x, sr, t, early=0.15, late=0.25, min_rise_db=7.5):
    """在 [t - early, t + late] 内测量复合音效（如前导挥剑风声 + 撞击瞬态）的感知中心 P-Center（Morton 1976 / Scott 1998）：
    口径与 library.sync_anchor 对齐（宽频 + 1.2 kHz 高频瞬态加权包络的正斜率平方质心），不把前导缓起风声误判为超前起音。"""
    a = max(0, int(round((t - early - 0.025) * sr)))
    b = min(len(x), int(np.ceil((t + late + 0.025) * sr)))
    win = max(8, int(round(sr * 0.0025)))
    hop = max(1, int(round(sr * 0.0005)))
    if b - a <= win + 8:
        return None
    seg = np.asarray(x[a:b], dtype=float)
    d = np.diff(seg, prepend=seg[0])
    hf_scale = sr / (2.0 * math.pi * 1200.0)
    p = 0.35 * (seg * seg) + 0.65 * ((d * hf_scale) ** 2)
    cs = np.concatenate([[0.0], np.cumsum(p)])
    k_cnt = (len(seg) - win) // hop + 1
    starts = np.arange(k_cnt) * hop
    env = np.sqrt(np.maximum(0.0, cs[starts + win] - cs[starts]) / win)
    hs = hop / float(sr)
    k0 = max(1, int(round(((t - early) * sr - a) / hop)))
    k1 = min(k_cnt - 2, int(round(((t + late) * sr - a) / hop)))
    if k1 <= k0:
        return None
    sub = env[k0:k1 + 1]
    emax = float(sub.max())
    fl = float(np.percentile(env, 20))
    rise = 20.0 * math.log10((emax + 1e-12) / (fl + 1e-12))
    if emax < 1e-6 or rise < min_rise_db:
        return None
    look_nb = max(1, int(round(0.008 / hs)))
    k_pk = k0 + int(np.argmax(sub))
    for k in range(k0, k1 + 1):
        if env[k] >= 0.72 * emax:
            hi = min(k_cnt, k + look_nb + 1)
            if env[k] >= float(env[k:hi].max()) - 1e-12:
                k_pk = k
                break
    s_lo = max(0, k_pk - int(round(0.045 / hs)))
    slope = np.maximum(0.0, np.diff(env[s_lo:k_pk + 1], prepend=env[s_lo]))
    if float(slope.max()) <= 1e-15:
        return round((a + k_pk * hop + 0.5 * win) / sr, 5)
    k_ms = s_lo + int(np.argmax(slope))
    rad = max(2, int(round(0.010 / hs)))
    lo = max(s_lo, k_ms - rad)
    hi = min(k_pk + 1, k_ms + rad + 1)
    sl_win = np.maximum(0.0, np.diff(env[max(0, lo - 1):hi], prepend=env[max(0, lo - 1)]))[1 if lo > 0 else 0:]
    if len(sl_win) != (hi - lo):
        sl_win = np.maximum(0.0, np.diff(env[lo:hi], prepend=env[lo]))
    w = sl_win ** 2
    w_sum = float(w.sum())
    k_anchor = (float(np.dot(np.arange(lo, hi), w)) / w_sum) if w_sum > 0 else float(k_ms)
    return round((a + k_anchor * hop + 0.85 * win) / sr, 5)


def _keyset(cli_keys, film, tl):
    keys = set()
    for src in (cli_keys, ((film or {}).get('cuecheck') or {}).get('keys'), _ci(tl or {}, 'keys')):
        if isinstance(src, str):
            keys |= {s.strip() for s in src.split(',') if s.strip()}
        elif isinstance(src, (list, tuple, set)):
            keys |= {str(s) for s in src}
    return keys


def run_check(film_dir, *, tol_ms=None, grid=None, silences=None, quiet_db=None, keys=None, film_json=None, events=None,
              timeline=None, onsets=None, mix=None, measure=False, early_ms=None, late_frames=1.0, breath=None, out=print):
    from . import filmspec as F
    here = os.path.abspath(film_dir)
    film = None
    fj = film_json or os.path.join(here, 'film.json')
    if os.path.exists(fj):
        try:
            film = F.load(fj)
        except F.FilmSpecError as e:
            raise CliError(e.code, e.message, hint=e.hint) from None
    cc = (film or {}).get('cuecheck') or {}             # 没给的参数取 film.json 的 cuecheck 段（作品描述 P05 的字段）
    tol_ms = float(F.pick(tol_ms, cc.get('tolMs'), DEF_TOL_MS))
    grid = F.pick(grid, cc.get('grid'), 2)
    silences = F.pick(silences, cc.get('silence'), ())
    quiet_db = float(F.pick(quiet_db, cc.get('quietDb'), 15.0))
    breath = bool(F.pick(breath, cc.get('breath'), False))   # 默认关：静默段口径与 main 一致
    if not (isinstance(grid, (int, float)) and grid > 0):
        raise CliError('usage.bad-value', f'网格细分要正数，收到 {grid!r}（--grid 或 film.json 的 cuecheck.grid）')
    ev_path = events or os.path.join(here, 'events.json')
    tl_path = timeline or os.path.join(here, 'timeline.json')
    so_path = onsets or os.path.join(here, 'out', 'score_onsets.json')
    EVJ = _load_json(ev_path, 'events.json')
    TL = _load_json(tl_path, 'timeline.json')
    SO = _load_json(so_path, 'score_onsets.json') or {'onsets': {}, 'notes': []}
    if isinstance(SO, list):          # 历史写法：out/score.json 是 [[秒, …], …] 的起音列表（没有标签）
        SO = {'onsets': {}, 'notes': [x[0] if isinstance(x, (list, tuple)) else x for x in SO]}
    if EVJ is None and not (film and film['events']):
        raise CliError('env.events-missing', f'没有事件表：{ev_path} 不存在，film.json 里也没有 events',
                       hint='C 路线先导出：node engine/render/events.mjs <作品目录>；A / B 路线在 film.json 的 events 里写事件')
    fps = (_ci(TL or {}, 'fps') or (film or {}).get('fps') or 24)
    tempo, tempo_src = tempo_of(TL, film)
    fgrid = tempo if isinstance(tempo, BeatGrid) else (tempo_of(None, film)[0] if film else None)   # film.json 事件的 beat 按它换算
    keyset = _keyset(keys, film, TL)
    tl_t = (_ci(TL or {}, 't') or {}) if TL else {}
    notes = sorted(float(n) for n in SO.get('notes', []))
    tags = SO.get('onsets', {})
    fd = 1.0 / fps
    early = (early_ms if early_ms is not None else 0.25 * fd * 1000) * 1e-3

    rows, sync_rows = [], []
    # —— 1. 画面打点（events.json） ——
    for e in (EVJ or {}).get('ev', []):
        c = e.get('cue') or e.get('hit')
        snap = e.get('snap')
        if not c and not snap:
            continue
        name = str(c) if c else f"{e.get('type')}@{e['t']}"
        t = float(e.get('peak', e['t'])) if 'hit' in e and not e.get('cue') else float(e['t'])
        is_key = bool(e.get('key')) or name in keyset or str(e.get('type')) in keyset
        rows.append(_hit(name, t, fps, tempo, grid, tl_t.get(c) if c else None, tags.get(c) if c else None, notes, is_key,
                         grid_exempt=(snap is not None and not snap) or e.get('offGrid') is True, source='events.json', etype=e.get('type')))
    # —— 2. film.json v2 的事件：画面打点 + 声音表同步 ——
    cue_tab = {}
    if film and (film.get('audio') or {}).get('cues'):
        cj = _load_json(F.resolve(film, film['audio']['cues']), '声音表')
        if cj is None:
            raise CliError('env.cues-missing', f'film.json 的 audio.cues 指向的声音表不存在：{film["audio"]["cues"]}')
        cue_tab = {c['id']: c for c in cj.get('cues', [])}
    seen = {r['id'] for r in rows}

    def sound_time(ref, eid):
        """声音时刻（秒）与出处：声音表 → 声音脚本登记的起音（先按 audio 的值，再按事件 id）"""
        cue = cue_tab.get(ref)
        if cue is not None and cue.get('t') is not None:
            return float(cue['t']), 'cues', cue
        for k in (ref, eid):
            if k is not None and tags.get(k) is not None:
                return float(tags[k]), 'score_onsets', {}
        return None, None, None
    qa_sync = (((film or {}).get('raw') or {}).get('qa') or {}).get('sync') or {}
    pcenter_set = set()
    for src_pc in (cc.get('pcenterEvents'), qa_sync.get('pcenterEvents')):
        if isinstance(src_pc, (list, tuple, set)):
            pcenter_set |= {str(v) for v in src_pc}
    def_sync_mode = 'pcenter' if (cc.get('syncMode') == 'pcenter' or qa_sync.get('mode') == 'pcenter') else 'onset'
    ev_by_id = {}
    for e in (film or {}).get('events', []) if film and film['version'] == 2 else []:
        eid, frame = e.get('id'), e.get('frame')
        if not isinstance(frame, int) or isinstance(frame, bool):
            continue                    # frame 必填、整数帧：写错的事件由 node engine/production/film.js check 报
        if eid is not None:
            ev_by_id[eid] = e
        bt = e.get('beat')
        if isinstance(bt, (int, float)) and not isinstance(bt, bool) and eid not in seen:
            rows.append(_beat_hit(e, frame, fgrid, fps, grid, tags, notes, eid in keyset or e.get('domain') in keyset))
        # 1 拍 N 抽帧保持帧检查（当事件或 cuecheck 声明 holdN >= 2 时）：核对冲击是否落在静止保持帧上
        hold_n = e.get('holdN') if isinstance(e.get('holdN'), int) else cc.get('holdN')
        if isinstance(hold_n, int) and hold_n >= 2 and e.get('sync') != 'none' and e.get('domain') not in ('amb', 'music', 'mix'):
            hold_origin = int(e.get('holdOrigin', cc.get('holdOrigin', 0)) or 0)
            if (frame - hold_origin) % hold_n != 0:
                strict_hold = bool(e.get('holdStrict', cc.get('holdStrict', False)))
                sync_rows.append({
                    'id': eid, 'audio': str(e.get('audio') or '-'), 'frame': frame, 'deltaMs': None,
                    'kind': 'hold', 'status': 'fail' if strict_hold else 'warn',
                    'problems': [f'第 {frame} 帧落在 1 拍 {hold_n} 的静止保持帧上（姿态更新帧满足 (frame − {hold_origin}) % {hold_n} == 0）'],
                })
        sync = e.get('sync') if e.get('sync') in ('lip', 'soft', 'none') else None     # 不写（或旧的布尔值）= 硬门，同 tools/qa
        ref = e.get('audio')
        if not ref or sync == 'none':
            continue
        ref = str(ref)
        t_snd, src, _ = sound_time(ref, eid)
        t_vis = frame / fps
        if t_snd is None:
            where = '、'.join(w for w, ok in (('声音表 ' + str((film.get('audio') or {}).get('cues')), bool(cue_tab)),
                                              ('out/score_onsets.json 的 onsets', bool(tags))) if ok)
            if cue_tab and not tags:
                sync_rows.append({'id': eid, 'audio': ref, 'frame': frame, 'status': 'fail' if sync != 'soft' else 'warn', 'deltaMs': None,
                                  'kind': 'declared', 'problems': [f'声音表里没有 {ref}']})
            else:
                sync_rows.append({'id': eid, 'audio': ref, 'frame': frame, 'status': 'warn', 'deltaMs': None, 'kind': 'declared',
                                  'problems': [f'{where or "没有声音表，也没有 score_onsets.json"}里查不到 {ref} 的时刻：声明值核对不了'
                                               '（声音脚本用 engine.audio.cues.Onsets.mark(t, 标签) 登记；成片另由 tools/qa sync 实测）']})
            continue
        late = (2.0 if sync == 'lip' else late_frames) * fd
        d = t_snd - t_vis
        st = 'pass' if -early - 1e-9 <= d <= late + 1e-9 else ('warn' if sync == 'soft' else 'fail')
        sync_rows.append({'id': eid, 'audio': ref, 'frame': frame, 'soundT': round(t_snd, 6), 'soundFrom': src, 'deltaMs': round(d * 1e3, 2),
                          'deltaFrames': round(d * fps, 3), 'status': st, 'kind': 'declared', 'sync': sync or 'default',
                          'problems': [] if st == 'pass' else [f'声音比画面{"早" if d < 0 else "晚"} {abs(d) * 1e3:.1f} ms（容差：早 ≤ {early * 1e3:.1f} ms、晚 ≤ {late * 1e3:.1f} ms）']})
    _judge(rows, tol_ms)
    # —— 3. 实测起音 / 感知中心与声像极性（可选） ——
    mix_path = mix or os.path.join(here, 'out', 'mix.wav')
    if film and film['dir'] != here and not mix and not os.path.exists(mix_path):
        mix_path = os.path.join(film['dir'], 'out', 'mix.wav')
    if measure:
        if not os.path.exists(mix_path):
            raise CliError('env.mix-missing', f'--measure 要混音：{mix_path} 不存在', hint='先出声音，或用 --mix 指定')
        import soundfile as sf
        x, sr = sf.read(mix_path, dtype='float64', always_2d=True)
        mono = x.mean(axis=1)
        stem_dirs = [os.path.join(os.path.dirname(mix_path), 'stems')]
        if film and (film.get('audio') or {}).get('cues'):
            stem_dirs.append(os.path.join(os.path.dirname(F.resolve(film, film['audio']['cues'])), 'stems'))
        stems, stems_st = {}, {}

        def signal_for(bus):
            """优先用这条声音所在总线的分轨（密的混音里轻的提示音测不准），没有就用混音"""
            if bus and bus not in stems:
                hit = next((os.path.join(d, f'{bus}.wav') for d in stem_dirs if os.path.exists(os.path.join(d, f'{bus}.wav'))), None)
                if hit:
                    st_arr = sf.read(hit, dtype='float64', always_2d=True)[0]
                    stems_st[bus] = st_arr
                    stems[bus] = st_arr.mean(axis=1)
                else:
                    stems_st[bus] = stems[bus] = None
            has_b = bool(bus and stems.get(bus) is not None)
            return (stems.get(bus) if has_b else mono), (stems_st.get(bus) if has_b else x), (f'stems/{bus}.wav' if has_b else 'mix')
        for r in [s for s in sync_rows if s.get('soundT') is not None]:
            cue = cue_tab.get(r['audio'], {})
            ev_obj = ev_by_id.get(r['id'], {})
            bus = cue.get('bus') or cue.get('layer') or ev_obj.get('bus')
            if bus in ('music', 'amb', 'master', 'mix'):
                continue                      # 慢起的配乐与环境声没有可测的瞬态：只核对声明值
            sig, sig_st, src = signal_for(bus)
            use_pc = (
                ev_obj.get('syncMode') == 'pcenter' or cue.get('syncMode') == 'pcenter'
                or r['id'] in pcenter_set or r['audio'] in pcenter_set or def_sync_mode == 'pcenter'
            )
            late = (2.0 if r.get('sync') == 'lip' else late_frames) * fd
            if use_pc:
                o = measure_pcenter(sig, sr, r['soundT'], early=0.10, late=0.14)
            else:
                o = measure_onset(sig, sr, r['soundT'], early=0.04, late=0.08, ok=(early, late))
            if o is None:
                sync_rows.append({'id': r['id'], 'audio': r['audio'], 'frame': r['frame'], 'kind': 'measured', 'status': 'warn', 'signal': src,
                                  'syncMode': 'pcenter' if use_pc else 'onset',
                                  'deltaMs': None, 'problems': [f'{src} 里 {r["soundT"]:.3f} s 附近没有检出{"感知中心" if use_pc else "起音"}（实测只作参考）']})
                continue
            d = o - r['frame'] / fps
            probs = []
            if not (-early - 1e-9 <= d <= late + 1e-9):
                probs.append(f'实测{"感知中心" if use_pc else "起音"}比画面{"早" if d < 0 else "晚"} {abs(d) * 1e3:.1f} ms（{src}；实测只作参考）')
            # 声像极性一致性复核：声明了明显偏左/偏右 pan 时，核对实测立体声能量不反相偏到另一侧
            raw_pan = ev_obj.get('pan') if ev_obj.get('pan') is not None else cue.get('pan')
            exp_pan = float(raw_pan[0]) if isinstance(raw_pan, (list, tuple)) and len(raw_pan) else (float(raw_pan) if isinstance(raw_pan, (int, float)) else None)
            if exp_pan is not None and abs(exp_pan) >= 0.25 and sig_st is not None and sig_st.ndim == 2 and sig_st.shape[1] >= 2:
                pa = max(0, int(round((o - 0.005) * sr)))
                pb = min(len(sig_st), int(round((o + 0.100) * sr)))
                if pb - pa >= 16:
                    rl = float(np.sqrt(np.mean(sig_st[pa:pb, 0] ** 2) + 1e-24))
                    rr = float(np.sqrt(np.mean(sig_st[pa:pb, 1] ** 2) + 1e-24))
                    mpan = (rr - rl) / (rr + rl + 1e-12)
                    if exp_pan * mpan < -0.08:
                        probs.append(f'声像左右极性反转：声明 pan={exp_pan:+.2f}，{src} 实测平衡 {mpan:+.2f}')
            st = 'warn' if probs else 'pass'
            sync_rows.append({'id': r['id'], 'audio': r['audio'], 'frame': r['frame'], 'kind': 'measured', 'onsetT': o, 'signal': src,
                              'syncMode': 'pcenter' if use_pc else 'onset',
                              'deltaMs': round(d * 1e3, 2), 'status': st, 'problems': probs})
    # —— 4. 静默段；breath=True 时按音乐挂留呼吸段口径（-28~-33 dBFS Fermata Breath + 弱起引子）判 ——
    sil_rows = []
    if silences:
        if tempo is None:
            raise CliError('usage.silence-without-tempo', '--silence 要用时间表里的段落 id，但没有节拍表（timeline.json 的 secs）')
        if not os.path.exists(mix_path):
            raise CliError('env.mix-missing', f'查静默段要混音：{mix_path} 不存在', hint='先出声音，或用 --mix 指定')
        import soundfile as sf
        x, sr = sf.read(mix_path)
        mono = x.mean(1) if x.ndim == 2 else x

        def rms_db(a, b):
            y = mono[int(a * sr):int(b * sr)]
            return 20 * np.log10(np.sqrt(np.mean(y ** 2)) + 1e-12) if len(y) else -240.0

        def no_samples(a, b):                   # 段太短或在混音之外：没听到不算安静
            return int(a * sr) >= min(len(mono), int(b * sr))
        dur = _ci(TL or {}, 'dur') or len(mono) / sr
        full = rms_db(0, dur)
        for sid in silences:
            if sid not in tempo.by_id:
                raise CliError('usage.silence-unknown', f'节拍表里没有段落 {sid}', hint=f'可用：{"、".join(tempo.by_id)}')
            S = tempo.by_id[sid]
            if not breath:
                last = not math.isfinite(S['t1'])       # 末段没写结束时间：查到成片末尾（封装按画面长度截混音）；后面没有下一段，不留收尾 20 毫秒
                t1 = min([len(mono) / sr] + ([film['frameCount'] / film['fps']] if film else [])) if last else S['t1']
                a, b = S['t0'] + .3, t1 if last else t1 - .02
                inside = [n for n in notes if S['t0'] <= n < t1 - 1e-6]
                sil = rms_db(a, b)
                after = rms_db(t1, t1 + .5)
                empty = no_samples(a, b)
                ok = not inside and not empty and full - sil >= quiet_db
                sil_rows.append({'id': sid, 't0': S['t0'], 't1': t1, 'noteOnsets': len(inside), 'rmsDb': round(sil, 1), 'filmRmsDb': round(full, 1),
                                 'afterDb': round(after, 1), 'status': 'pass' if ok else 'fail',
                                 **({'problems': [f'静默段 {S["t0"]:g}–{t1:g} 秒去掉开头 0.3 秒后取不到样本（段太短，或在混音之外）']} if empty else {})})
                continue
            s_t0 = max(0.0, float(S['t0']))
            s_t1 = min(dur, float(S['t1']))
            span = max(0.0, s_t1 - s_t0)
            has_after = (s_t1 + 0.12 <= dur)
            after = rms_db(s_t1, min(dur, s_t1 + 0.5)) if has_after else full
            # 排除段首前一句余韵（<=0.30s）与段末进入高潮前的弱起引子窗（<=0.42s Anacrusis Pickup），聚焦核心呼吸窗
            head_trim = min(0.30, 0.25 * span)
            tail_trim = min(0.42, 0.32 * span) if (has_after and span >= 0.70) else min(0.02, 0.10 * span)
            core_a = s_t0 + head_trim
            core_b = max(core_a + min(0.05, 0.5 * span), s_t1 - tail_trim)
            onset_lo = s_t0 + min(0.025, 0.10 * span)
            onset_hi = max(onset_lo, s_t1 - tail_trim - 1e-6)
            inside = [n for n in notes if onset_lo <= n < onset_hi]
            sil = rms_db(core_a, core_b)
            # 对比基准取全片 RMS 与紧随其后重入段（高潮）RMS 的较大值，使 -28~-33 dBFS 音乐泛音呼吸对 -14 dBFS 高潮顺畅过门
            ref_db = max(full, after) if has_after else full
            contrast_db = ref_db - sil
            probs = []
            if no_samples(core_a, core_b):
                probs.append(f'静默/呼吸段 {s_t0:g}–{s_t1:g} 秒取不到样本（段太短，或在混音之外）')
            if inside:
                probs.append(f'静默/呼吸核心窗 [{onset_lo:.2f}, {onset_hi:.2f}) s 内有 {len(inside)} 个音符起音')
            if contrast_db < quiet_db:
                probs.append(f'静默/呼吸段 RMS {sil:.1f} dBFS 仅比基准 {ref_db:.1f} dBFS 低 {contrast_db:.1f} dB（要求 ≥ {quiet_db:g} dB）')
            ok = not probs
            sil_rows.append({'id': sid, 't0': s_t0, 't1': round(s_t1, 6), 'noteOnsets': len(inside), 'rmsDb': round(sil, 1), 'filmRmsDb': round(full, 1),
                             'afterDb': round(after, 1), 'status': 'pass' if ok else 'fail', 'problems': probs})

    # —— 打印（与旧版同一张表，多了地址的分数写法与状态列） ——
    out(f"{'cue':12} {'t (s)':>8} {'frame':>5}  {'bar.beat':11} {'frame ms':>8} {'grid ms':>8} {'tl ms':>6} {'music ms':>9}  ")
    for r in rows:
        md = r.get('musicMs')
        out(f"{r['id'][:12]:12} {r['t']:8.4f} {r['frame']:5d}  {r.get('address') or '-':11} {r['offFrameMs']:8.3f} "
            f"{('%8.3f' % r['offGridMs']) if r['offGridMs'] is not None else '       -'} {r['timelineMs']:6.3f} "
            f"{'   (fx)' if md is None else f'{md:9.3f}'}  {'' if r['status'] == 'pass' else '✗ ' + '；'.join(r['problems'])}")
    untagged = [r['id'] for r in rows if r.get('musicMs') is None]
    worst = max([0.0] + [max(v for v in (r['offFrameMs'], r['offGridMs'] or 0.0, r['timelineMs'], r.get('musicMs') or 0.0)) for r in rows])
    if rows:
        out(f"\n{len(rows)} visual hits · {len(rows) - len(untagged)} with a music onset · max deviation {worst:.3f} ms"
            + (f' · grid 1/{grid:g} beat ({tempo_src})' if tempo else ' · no tempo grid'))
        if untagged:
            out('carried by foley only (no music note): ' + ', '.join(untagged))
        if keyset:
            out('key events (must sit on a music onset): ' + ', '.join(r['id'] for r in rows if r['key']) or '(none matched)')
    for s in sync_rows:
        out(f"sync {s['kind']:8} {s['id']:16} → {s['audio']:12} frame {s['frame']:4d}  Δ {('%+.1f ms' % s['deltaMs']) if s['deltaMs'] is not None else 'n/a':>10}  "
            f"{'' if s['status'] == 'pass' else ('! ' if s['status'] == 'warn' else '✗ ') + '；'.join(s['problems'])}")
    for s in sil_rows:
        out(f"silence {s['t0']}–{s['t1']} s: {s['noteOnsets']} note onsets · RMS {s['rmsDb']:.1f} dBFS (film {s['filmRmsDb']:.1f}, "
            f"first 0.5 s after {s['afterDb']:.1f}) → {s['afterDb'] - s['rmsDb']:.1f} dB jump")
    if not rows and not sync_rows:
        out('没有可核对的事件：events.json 里没有带 cue 的打点，film.json 的事件也没有写 beat 或 audio')
    ok = all(r['status'] != 'fail' for r in rows + sync_rows + sil_rows)
    out('CUECHECK ' + ('OK' if ok else 'FAIL'))
    rep = _report(film, ev_path if EVJ is not None else (film or {}).get('file'), rows, sync_rows, sil_rows, ok, tol_ms, grid, tempo_src,
                  early, late_frames * fd, keyset)
    rep['_rows'] = rows
    return rep


def _beat_hit(e, frame, fgrid, fps, grid, tags, notes, is_key):
    """film.json 写了 beat 的事件：拍点时刻 = frame_of_beat(beat) / fps；画面在 floor(拍点帧)（画面先到，作品描述的量化），
    所以「离整帧」不判，改核对 frame 与拍号一致；网格与音乐起音按拍点时刻量"""
    eid, bt = e['id'], float(e['beat'])
    at = fgrid.frame_of_beat(bt) if fgrid is not None else None
    r = _hit(eid, (at if at is not None else frame) / fps, fps, fgrid, grid, None, tags.get(eid), notes, is_key, source='film.json',
             etype=e.get('domain') or e.get('visual'))
    r['frame'], r['offFrameMs'] = frame, 0.0
    if fgrid is None:
        r['problems'].append('写了 beat，但 film.json 没有 timeline（节拍表）')
    elif at is None:
        r['problems'].append(f'beat {bt:g} 不在节拍表里（拍号从 0 起，共 {len(fgrid.beats)} 拍）')
    elif math.floor(at + 1e-6) != frame:
        r['problems'].append(f'beat {bt:g} 在第 {at:.3f} 帧（取 floor → {math.floor(at + 1e-6)}），事件写第 {frame} 帧')
    return r


def _hit(name, t, fps, tempo, grid, tl_t, tag_t, notes, is_key, grid_exempt=False, source='', etype=None):
    """一个画面打点的各项偏差（秒 → 毫秒）；判定在 _judge"""
    f = abs(t * fps - round(t * fps)) / fps
    g = tempo.off_grid(t, grid) if tempo is not None and not grid_exempt else None
    tl = abs(t - float(tl_t)) if tl_t is not None else 0.0
    m = abs(t - float(tag_t)) if tag_t is not None else None
    near = None
    if notes:
        i = int(np.searchsorted(notes, t))
        near = min((abs(notes[j] - t) for j in (i - 1, i) if 0 <= j < len(notes)), default=None)
    if is_key and m is None and near is not None:
        m = near
    r = {'id': name, 'type': etype, 'source': source, 't': round(t, 6), 'frame': int(round(t * fps)), 'key': is_key,
         'address': _address(tempo, t, grid) if tempo is not None else None, 'offFrameMs': f * 1e3,
         'offGridMs': None if g is None else g * 1e3, 'timelineMs': tl * 1e3, 'musicMs': None if m is None else m * 1e3,
         'gridExempt': grid_exempt, 'problems': [], 'status': 'pass'}
    return r


def _judge(rows, tol_ms):
    for r in rows:
        p = r['problems']           # _beat_hit 可能已经放进了拍号与帧号对不上的问题
        if r['offFrameMs'] > tol_ms:
            p.append(f'离整帧 {r["offFrameMs"]:.2f} ms')
        if r['offGridMs'] is not None and r['offGridMs'] > tol_ms:
            p.append(f'离网格 {r["offGridMs"]:.2f} ms')
        if r['timelineMs'] > tol_ms:
            p.append(f'离时间线 {r["timelineMs"]:.2f} ms')
        if r['musicMs'] is not None and r['musicMs'] > tol_ms:
            p.append(f'离音乐起音 {r["musicMs"]:.2f} ms')
        if r['key'] and r['musicMs'] is None:
            p.append('关键事件没有同拍的音乐起音')
        if p:
            r['status'] = 'fail'


def _report(film, input_path, rows, sync_rows, sil_rows, ok, tol_ms, grid, tempo_src, early, late, keyset):
    def chk(id_, title, items, value, expected):
        bad = [i for i in items if i['status'] == 'fail']
        warn = [i for i in items if i['status'] == 'warn']
        return {'id': id_, 'group': 'sync', 'title': title, 'severity': 'hard', 'status': 'fail' if bad else ('warn' if warn else 'pass'),
                'value': value, 'expected': expected, 'evidence': {'items': items},
                'message': '；'.join(f"{i['id']}：{'；'.join(i.get('problems', []))}" for i in (bad + warn)[:5])}
    checks = []
    if rows:
        checks.append(chk('cuecheck.hits', '画面打点：整帧、网格、时间线、音乐起音', rows,
                          f'{len(rows)} 个打点，最大偏差 {max(max(r["offFrameMs"], r["offGridMs"] or 0, r["timelineMs"], r["musicMs"] or 0) for r in rows):.3f} ms',
                          f'≤ {tol_ms} ms（网格 1/{grid:g} 拍{"，" + tempo_src if tempo_src else "，没有节拍表"}）'))
    if keyset:
        ks = [r for r in rows if r['key']]
        checks.append(chk('cuecheck.keys', '关键事件都有同拍的音乐起音', ks, f'{len(ks)} 个关键事件', f'每个都有 ≤ {tol_ms} ms 的音乐起音'))
    hard_sync = [abs(s['deltaMs']) for s in sync_rows if s['kind'] == 'declared' and s.get('sync') != 'soft' and s['deltaMs'] is not None]
    if sync_rows:
        checks.append(chk('cuecheck.sync', '声音表时刻对画面结果帧（同步容差）', sync_rows,
                          f'{len(sync_rows)} 条' + (f'，硬门最大 |Δ| {max(hard_sync):.2f} ms' if hard_sync else ''),
                          f'声音晚 0–{late * 1e3:.1f} ms、早不超过 {early * 1e3:.1f} ms'))
    if sil_rows:
        checks.append(chk('cuecheck.silence', '静默段：没有音符起音、确实安静', sil_rows, f'{len(sil_rows)} 段', '段内 0 个起音、RMS 比全片低够'))
    if not checks:
        checks.append({'id': 'cuecheck.hits', 'group': 'sync', 'title': '画面打点', 'severity': 'soft', 'status': 'warn', 'value': '没有可核对的事件',
                       'expected': '至少一个画面打点或声音同步事件', 'evidence': {'notRun': True}, 'message': '未执行：没有可核对的事件'})
    sha = sha256_file(input_path) if input_path and os.path.exists(input_path) else None
    ev = [{'id': r['id'], 'plannedFrame': r['frame'], 'pictureFrame': r['frame'], 't': r['t'], 'address': r['address'],
           'offFrameMs': round(r['offFrameMs'], 4), 'offGridMs': None if r['offGridMs'] is None else round(r['offGridMs'], 4),
           'musicOnsetMs': None if r['musicMs'] is None else round(r['musicMs'], 4), 'key': r['key'], 'status': r['status']} for r in rows]
    devs = [d for r in rows for d in (r['offFrameMs'], r['offGridMs'] or 0, r['timelineMs'], r['musicMs'] or 0)] + hard_sync
    return {'schemaVersion': 1, 'tool': {'name': 'beiming-cuecheck', 'version': '2.2.0'},
            'film': {'id': film['id'], 'title': film['title'], 'route': film['route'], 'file': _rel(film['file']), 'frameCount': film['frameCount']} if film else None,
            'input': {'path': _rel(input_path), 'sha256': sha} if sha else None,
            'profile': {'id': (film or {}).get('profile') or 'n/a', 'source': 'film.json'},
            'groups': ['sync'], 'skipped': [], 'checks': checks,
            'summary': {s: sum(1 for c in checks if c['status'] == s) for s in ('pass', 'fail', 'warn', 'waived')},
            'ok': ok, 'events': ev, 'sync': sync_rows, 'silences': sil_rows, 'maxDeltaMs': round(max(devs), 4) if devs else None,
            'grid': grid, 'tolMs': tol_ms, 'tempo': tempo_src, 'keys': sorted(keyset)}


def check(film_dir, tol_ms=None, grid=None, silences=None, quiet_db=None, out=print, **kw):
    """旧接口：打印核对表，返回是否通过（缺输入时打印原因并返回 False）"""
    try:
        return run_check(film_dir, tol_ms=tol_ms, grid=grid, silences=silences, quiet_db=quiet_db, out=out, **kw)['ok']
    except CliError as e:
        out(f'CUECHECK FAIL（{e.message}）')
        return False


def make_parser():
    p = ArgumentParser(prog='python -m engine.audio.cuecheck', description='声画拍点核对：退出码 0 通过、4 超差、2 用法错误、3 缺输入')
    p.add_argument('film', help='作品目录（读 events.json、timeline.json、film.json、out/score_onsets.json、out/mix.wav）')
    p.add_argument('--tol-ms', type=float, help='打点对整帧 / 网格 / 时间线 / 音乐起音的容差（毫秒；默认 film.json 的 cuecheck.tolMs，再缺省 0.5）')
    p.add_argument('--grid', type=float, help='一拍细分：2 八分、3 三连、4 十六分……（默认 film.json 的 cuecheck.grid，再缺省 2）')
    p.add_argument('--keys', default='', help='关键事件集合：事件类型或 cue / id，逗号分隔（另认 film.json 的 cuecheck.keys）')
    p.add_argument('--silence', help='要求安静的段落 id（节拍表的段落），逗号分隔（默认 film.json 的 cuecheck.silence）')
    p.add_argument('--quiet-db', type=float, help='静默段至少比全片 RMS 低多少 dB（默认 film.json 的 cuecheck.quietDb，再缺省 15）')
    p.add_argument('--breath', action='store_true', default=None, help='静默段按作曲悬停呼吸段口径判（排除弱起引子窗、对比基准取全片与后一段的较大值；默认 film.json 的 cuecheck.breath，再缺省关）')
    p.add_argument('--film-json', dest='film_json', help='film.json（默认 <作品>/film.json）')
    p.add_argument('--events', help='events.json（默认 <作品>/events.json）')
    p.add_argument('--timeline', help='timeline.json（默认 <作品>/timeline.json）')
    p.add_argument('--onsets', help='score_onsets.json（默认 <作品>/out/score_onsets.json）')
    p.add_argument('--mix', help='混音（--measure 与 --silence 用；默认 <作品>/out/mix.wav）')
    p.add_argument('--measure', action='store_true', help='在混音里实测声音事件的起音，按同步容差再判一遍')
    p.add_argument('--early-ms', type=float, help='声音最多可以比画面早多少毫秒（默认 0.25 帧）')
    p.add_argument('--late-frames', type=float, default=1.0, help='声音最多可以比画面晚几帧（默认 1；sync: "lip" 的事件按 2）')
    p.add_argument('--report', help='把报告写成 JSON（附录 C8 的 checks + 逐事件明细）')
    return p


def main_cli(args, ctx):
    if args.grid is not None and args.grid <= 0:
        raise CliError('usage.bad-value', f'--grid 要正数，收到 {args.grid}')
    if not os.path.isdir(args.film):
        raise CliError('env.film-missing', f'作品目录不存在：{args.film}')
    lines = []
    rep = run_check(args.film, tol_ms=args.tol_ms, grid=args.grid, silences=None if args.silence is None else [s for s in args.silence.split(',') if s],
                    quiet_db=args.quiet_db, keys=args.keys or None, film_json=args.film_json, events=args.events, timeline=args.timeline,
                    onsets=args.onsets, mix=args.mix, measure=args.measure, early_ms=args.early_ms, late_frames=args.late_frames,
                    breath=args.breath, out=lines.append)
    for ln in lines:
        ctx.out(ln)
    outputs = []
    if args.report:
        p = os.path.abspath(args.report)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'w', encoding='utf-8', newline='\n') as f:
            json.dump({k: v for k, v in rep.items() if not k.startswith('_')}, f, ensure_ascii=False, indent=1)
            f.write('\n')
        outputs.append({'path': _rel(p), 'sha256': sha256_file(p), 'kind': 'cuecheck'})
    data = {k: rep[k] for k in ('ok', 'summary', 'maxDeltaMs', 'grid', 'tolMs', 'tempo', 'keys')}
    # 不通过与告警的逐条原因（--json 时表格不打印，给调用方看这里）
    data['problems'] = ([{'kind': 'hit', 'id': r['id'], 'status': r['status'], 'problems': r['problems']} for r in rep['_rows'] if r['status'] != 'pass']
                        + [{'kind': 'sync', 'id': r['id'], 'audio': r['audio'], 'status': r['status'], 'deltaMs': r.get('deltaMs'), 'problems': r['problems']}
                           for r in rep['sync'] if r['status'] != 'pass']
                        + [{'kind': 'silence', 'id': r['id'], 'status': r['status'], 'problems': r.get('problems', [])} for r in rep['silences'] if r['status'] != 'pass'])
    if not rep['ok']:
        bad = [c['id'] for c in rep['checks'] if c['status'] == 'fail']
        return {'data': data, 'outputs': outputs, 'error': {'code': 'contract.cuecheck', 'message': '声画拍点核对不通过：' + '、'.join(bad),
                                                           'hint': '逐条偏差见上表（或 --report 的 events / sync）；改时间表的打点或声音脚本的起音'}}
    return {'data': data, 'outputs': outputs}


def main(argv=None):
    return run_cli(main_cli, make_parser(), argv=argv, command='audio:cuecheck')


if __name__ == '__main__':
    sys.exit(main())
