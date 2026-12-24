# -*- coding: utf-8 -*-
"""Real-SFX Cue Matcher：从 FilmIR / OTIO 时间线与节拍时间线抽 cue moment，确定性地选真实录音。

原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。

对齐：事件先落到最近的节拍，但只在不超容差时才吸（常规事件 +40 ms / -60 ms，强打击 < 25 ms），
超了就留在原时间点。cue 的起音（第一次超过自身峰值 -40 dB 的采样）对齐到 `t_plan`。
同样的事件、索引、种子、节拍 → 同一份 plan（固定排序、固定随机序列、浮点保留 3 位）。
"""
import hashlib
import json
import math
import random
import re
from pathlib import Path

from .errors import SfxError

SR = 48000
IMPACT_WORDS = ('impact', 'hit', 'punch', 'thud', 'boom', 'slam', 'stab', 'accent', 'emphasis')
UI_WORDS = ('ui', 'click', 'button', 'beep', 'notify')
AMB_WORDS = ('ambience', 'ambient', 'atmos', 'room', 'bed', 'loop')
KEYWORDS = {
    'impact': ('impact', 'hit', 'punch', 'thud', 'boom', 'slam', 'stab'),
    'cut': ('whoosh', 'swish', 'swipe', 'swoosh', 'transition', 'riser'),
    'ui': ('click', 'beep', 'ui', 'tick', 'button'),
    'ambience': AMB_WORDS,
}
DUR_WINDOW = {'impact': (0.2, 2.0), 'cut': (0.3, 2.5), 'ui': (0.05, 1.0), 'ambience': (5.0, 600.0)}
GAIN_DB = {'impact': -6.0, 'cut': -9.0, 'ui': -12.0, 'ambience': -18.0}
TOL_STRONG_MS = 25.0
TOL_LATE_MS, TOL_EARLY_MS = 40.0, 60.0
TIME_KEYS = ('t', 'at', 'time', 'start', 'start_s', 'start_time', 't_start', 'tc')
DUR_KEYS = ('dur', 'duration', 'd', 'len', 'length')


def _num(v):
    """数值、'N/D'、数值串，或 OTIO RationalTime（{value, rate}）→ 秒。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, dict):
        val, rate = _num(v.get('value')), _num(v.get('rate'))
        return val / rate if val is not None and rate else None
    if isinstance(v, (int, float)):
        return float(v)
    if not isinstance(v, str):
        return None
    try:
        a, b = v.split('/')
        return float(a) / float(b) if float(b) else None
    except (ValueError, ZeroDivisionError):
        pass
    try:
        return float(v)
    except ValueError:
        return None


def _time(d):
    for k in TIME_KEYS:
        v = _num(d.get(k))
        if v is not None:
            return v
    if 'frame' in d:
        fps = _num(d.get('fps')) or 24.0
        return _num(d['frame']) / fps if fps else None
    return None


def _dur(d):
    for k in DUR_KEYS:
        v = _num(d.get(k))
        if v is not None:
            return v
    if (end := next((k for k in ('end', 't_end', 'end_s') if _num(d.get(k)) is not None), None)) and _time(d) is not None:
        return _num(d[end]) - _time(d)
    return None


def _class(name, default='cut'):
    n = str(name or '').casefold()
    if any(w in n for w in IMPACT_WORDS):
        return 'impact'
    if any(w in n for w in UI_WORDS):
        return 'ui'
    if any(w in n for w in AMB_WORDS):
        return 'ambience'
    return default


def _otio_events(tl):
    """OTIO 0.x：tracks 是 Stack（children 为 Track）或 Track 数组；Clip.2 用 source_range，时间按帧值 / rate。"""
    events, duration = [], 0.0
    tracks = tl['tracks']
    tracks = tracks.get('children', []) if isinstance(tracks, dict) else tracks

    def add(t, cls, name, d=None):
        if t is None or not math.isfinite(t) or t < 0:
            raise SfxError('timeline.invalid', f'OTIO 事件没有合法时间：{name!r} ({t!r})')
        events.append({'t': t, 'cls': cls, 'name': str(name or ''), 'dur': d})
        nonlocal duration
        duration = max(duration, t + (d or 0.0))

    for tr in tracks:
        if not isinstance(tr, dict):
            raise SfxError('timeline.invalid', 'OTIO 轨道不是对象')
        name = str(tr.get('name', ''))
        default = _class(name, 'cut')
        pos, seen_clip, after_cut = 0.0, False, False
        for ch in tr.get('children', []):
            if not isinstance(ch, dict):
                raise SfxError('timeline.invalid', 'OTIO 轨道子项不是对象')
            schema = str(ch.get('OTIO_SCHEMA', 'Clip.1')).rsplit('.', 1)[0]
            rng = ch.get('marked_range') or ch.get('range') or {}
            if schema == 'Gap':
                pos += _dur(rng) or 0.0
            elif schema == 'Transition':
                io = _num(ch.get('in_offset'))
                add(pos - io if io is not None else _time(rng), 'cut', name or 'transition')
                after_cut = True          # 转场已代表这次切口：下一条片段的开头不再重复报 cut
            elif schema == 'Marker':
                add(pos + (_num(rng.get('start_time')) or 0.0), _class(ch.get('name'), default), ch.get('name'))
            else:
                if seen_clip and not after_cut:
                    add(pos, default, name)
                seen_clip, after_cut = True, False
                pos += _dur(ch.get('source_range') or rng) or 0.0
        duration = max(duration, pos)
    return events, duration


def _filmir_events(tl):
    """FilmIR v1（core/kernel/film-ir.mjs）：整数帧事件 at = 帧号 | 'cut(N) [+-] K' | 'event(id) [+-] K'；没有事件时镜头边界即 cut。"""
    fps = _num((tl.get('output') or {}).get('fps'))
    if not fps or not isinstance(tl.get('shots'), list):
        raise SfxError('timeline.invalid', 'FilmIR 缺 output.fps 或 shots')
    shots, resolved, events = tl['shots'], {}, []

    def shot_time(n):
        if not isinstance(n, int) or isinstance(n, bool) or not 0 <= n <= len(shots):
            raise SfxError('timeline.invalid', f'FilmIR 事件引用了不存在的镜头 cut({n})')
        if not shots:
            raise SfxError('timeline.invalid', 'FilmIR shots 为空')
        # cut(len(shots)) 对应全片末尾开区间终点（shots[-1]['out']），与 FilmIR eventNode 契约一致
        return (shots[-1]['out'] if n == len(shots) else shots[n]['in']) / fps

    evs = tl.get('events') or []
    if not isinstance(evs, list):
        raise SfxError('timeline.invalid', 'FilmIR events 应是数组')
    def address(e):
        """一条事件的秒数；依赖还没解析出来时返回 None。"""
        if not isinstance(e, dict) or 'at' not in e:
            raise SfxError('timeline.invalid', f'FilmIR 事件缺 at：{e!r}')
        at = e['at']
        m = re.fullmatch(r'\s*(cut\((\d+)\)|event\(([^)]+)\))\s*([+-]\s*\d+)?\s*', str(at)) if isinstance(at, str) else None
        if m:
            t = shot_time(int(m.group(2))) if m.group(2) is not None else resolved.get(m.group(3))
            if t is None:
                return None
            return t + (float(m.group(4).replace(' ', '')) if m.group(4) else 0.0) / fps
        frame, sub = _num(at), _num(e.get('sub')) if e.get('sub') is not None else 0.0
        if frame is None or sub is None:
            raise SfxError('timeline.invalid', f'FilmIR 事件 at 不合法：{at!r}')
        return (frame + sub) / fps

    while True:                                     # 多轮解析：event(id) 依赖与数组书写顺序无关
        todo = [e for e in evs if e.get('id') not in resolved]
        if not todo:
            break
        before = len(resolved)
        for e in todo:
            t = address(e)
            if t is not None:
                resolved[e.get('id')] = t
        if len(resolved) == before:
            raise SfxError('timeline.invalid', f'FilmIR 事件依赖成环或引用了不存在的事件：{[e.get("id") for e in todo]!r}')
    for e in evs:
        t = resolved[e.get('id')]
        if not math.isfinite(t) or t < 0:
            raise SfxError('timeline.invalid', f'FilmIR 事件时间为负数或非法：{e.get("id")!r} ({t!r})')
        sfx = (e.get('audio') or {}).get('sfx') or ''
        events.append({'t': t, 'cls': _class(sfx, _class(e.get('id'), 'cut')), 'name': sfx or str(e.get('id', '')), 'dur': None})
    if not events:
        events = [{'t': sh['in'] / fps, 'cls': 'cut', 'name': str(sh.get('id', '')), 'dur': None} for sh in shots[1:]]
    frames = _num((tl.get('output') or {}).get('frames'))
    return events, (frames / fps if frames else (max(sh['out'] for sh in shots) / fps if shots else 0.0))


def _flat_events(tl):
    events, duration = [], float(_num(tl.get('duration') or tl.get('duration_s')) or 0.0)
    for key, val in tl.items():
        if not isinstance(val, list) or key == 'tracks':
            continue
        cls = _class(key)
        for e in val:
            if not isinstance(e, dict):
                raise SfxError('timeline.invalid', f'{key} 里的条目不是对象')
            t = _time(e)
            if t is None or not math.isfinite(t) or t < 0:
                raise SfxError('timeline.invalid', f'{key} 里的事件没有合法时间：{e!r}')
            name = e.get('name', e.get('id', key))
            resolved_cls = _class(name, cls)
            events.append({'t': t, 'cls': resolved_cls, 'name': str(name), 'dur': _dur(e),
                           'strong': resolved_cls == 'impact' or bool(e.get('impact'))})
            duration = max(duration, t + (_dur(e) or 0.0))
    if not events:
        raise SfxError('events.empty', '时间线里 0 个事件')
    if not _num(tl.get('duration') or tl.get('duration_s')):
        duration += max(DUR_WINDOW[e['cls']][1] for e in events)   # 没写总长：末条 cue 的最长时长要放得下
    return events, duration


def read_timeline(path):
    """读 FilmIR v1、OTIO JSON 或扁平的按类数组（impacts / cuts / ui / ambience，条目带 t/time/start…）→ (events, duration_s)。"""
    try:
        tl = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise SfxError('timeline.invalid', f'读不了时间线 {path}：{e}') from None
    if not isinstance(tl, dict):
        raise SfxError('timeline.invalid', f'时间线应是一个 JSON 对象：{path}')
    reader = _filmir_events if 'irVersion' in tl else _otio_events if 'tracks' in tl else _flat_events
    events, duration = reader(tl)
    if not events:
        raise SfxError('events.empty', f'时间线里 0 个事件：{path}')
    for e in events:
        if not math.isfinite(e['t']) or e['t'] < 0:
            raise SfxError('timeline.invalid', f'时间线事件时间为负数或非法：{e!r}')
    events.sort(key=lambda e: e['t'])             # 固定按时间排序：同类数组的书写顺序不影响 plan
    for e in events:
        e.setdefault('strong', e['cls'] == 'impact')
    if duration <= 0:                                 # 读者给不出总长（按理不会）：最长 cue 的时长留足
        duration = max(e['t'] + (e.get('dur') or 0.0) for e in events) + 1.0
    return events, duration


def read_beats(path):
    """节拍文件：{"beats_ms": [...], "downbeats_ms": [...]}（如 librosa 输出）；不给返回空。"""
    if not path:
        return [], []
    try:
        d = json.loads(Path(path).read_text(encoding='utf-8'))
        beats, down = d['beats_ms'], d.get('downbeats_ms') or []
        ok = [isinstance(v, (int, float)) and not isinstance(v, bool) for v in beats + down]
        if not isinstance(beats, list) or not isinstance(down, list) or not all(ok):
            raise ValueError('beats_ms / downbeats_ms 应是数值数组')
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        raise SfxError('timeline.invalid', f'读不了节拍文件 {path}：{e}') from None
    return [v / 1000.0 for v in beats], [v / 1000.0 for v in down]


def _snap(t, strong, beats, downbeats):
    """返回 (t_plan, 对齐误差 ms)。强打击先找下拍，下拍里没有容差内的点再找普通节拍。"""
    for cands, tol in ([(downbeats, TOL_STRONG_MS)] if strong and downbeats else []) + ([(beats, TOL_STRONG_MS)] if strong else [(beats, None)]):
        if not cands:
            continue
        b = min(cands, key=lambda b: (abs(b - t), b))
        err = (b - t) * 1000.0
        if (abs(err) < TOL_STRONG_MS if tol else -TOL_EARLY_MS <= err <= TOL_LATE_MS):
            return b, err
    return t, 0.0


def plan_digest(events):
    return hashlib.sha256(json.dumps(events, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest()


def build_plan(events, duration, lib, seed=0, beats=(), downbeats=(), cooldown_s=1.5):
    """events 来自 read_timeline；每条事件按类别、时长窗、冷却去重与种子选一条真实录音。"""
    rng = random.Random(f'real-sfx:{seed}')
    cues = []

    def cooled(uid, t):
        return any(abs(t - c['t_plan']) < cooldown_s for c in cues if c['item_id'] == uid)

    for i, e in enumerate(events):
        if not math.isfinite(e['t']) or e['t'] < 0:
            raise SfxError('timeline.invalid', f'事件 {i} 时间为负数或非法：{e["t"]!r}')
        cls = e['cls']
        pref = e.get('dur') or {'impact': 0.6, 'cut': 0.8, 'ui': 0.3, 'ambience': duration}[cls]
        skip = [c['item_id'] for c in cues if abs(e['t'] - c['t_plan']) < cooldown_s]
        hits = [it for it in lib.search(KEYWORDS[cls], DUR_WINDOW[cls], pref, skip_ids=skip) if not cooled(it['id'], e['t'])]
        if not hits:
            raise SfxError('cue.no_match', f'事件 {i}（{cls} @ {e["t"]:.3f}s，{e.get("name", "")!r}）在索引里没有可用的真实录音'
                                            f'（0 条命中或都在冷却窗内）')
        t_plan, err_ms = _snap(e['t'], e['strong'], beats, downbeats)
        # 仅跳过未落盘条目（clip.missing）；路径越界与符号链接逃逸必须立即 fail-closed 上抛
        on_disk, skipped = [], []
        for cand in hits:
            try:
                lib.resolve(cand)
            except SfxError as exc:
                if exc.code == 'clip.missing':
                    skipped.append(cand['id'])
                    continue
                raise
            on_disk.append(cand)
        if not on_disk:
            raise SfxError('clip.missing', f'事件 {i}（{cls} @ {e["t"]:.3f}s）的 {len(hits)} 条候选在当前音效库根目录下都没有真实录音文件'
                                           '（只有索引条目）：补全本地缓存、换 --sfx-root，或放宽关键词')
        it = on_disk[rng.randrange(len(on_disk))]    # on_disk 已定序 → 同种子、同磁盘状态 → 同选择
        take = min(float(it['dur']), pref if e.get('dur') else DUR_WINDOW[cls][1])
        cues.append({'event': i, 'cls': cls, 'strong': bool(e['strong']), 't_event': round(e['t'], 6), 't_plan': round(t_plan, 6),
                     'align_error_ms': round(err_ms, 3), 'item_id': it['id'], 'rel_path': it['rel_path'],
                     'take_s': round(take, 3), 'gain_db': GAIN_DB[cls], 'skipped_missing': len(skipped)})
    return {'schema': 'real-sfx-plan/1', 'seed': seed, 'duration_s': round(duration, 6), 'events': cues, 'sha256': plan_digest(cues)}


def load_plan(path):
    """读回 plan 并校验摘要；被改过或写坏的一律拒用。"""
    try:
        plan = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise SfxError('plan.invalid', f'读不了 sfx-plan {path}：{e}') from None
    if not isinstance(plan, dict) or plan.get('sha256') != plan_digest(plan.get('events')):
        raise SfxError('plan.invalid', f'sfx-plan 摘要不符（被改动或写坏）：{path}')
    return plan
