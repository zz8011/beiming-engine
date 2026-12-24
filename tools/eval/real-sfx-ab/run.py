#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""A/B 基准：旧合成音效 / 无闪避混音 baseline 对比 engine/audio/real-sfx（Real-SFX Cue Matcher）。

  python tools/eval/real-sfx-ab/run.py --synthetic-fixture --out <目录>            # 无音效库的自测
  python tools/eval/real-sfx-ab/run.py --sample-vo <含中文旁白的样片.wav> --timeline-vo <它的 FilmIR|OTIO.json> \\
      --sample-motion <纯卡点样片.wav> --timeline-motion <它的 FilmIR|OTIO.json> --out <目录>

--sfx-index / --sfx-root 默认读 BEIMING_SFX_INDEX / BEIMING_SFX_ROOT；--beats-vo / --beats-motion 给 librosa 风格的 beats_ms。
实测五项：声画对齐误差、-14 ± 1 LUFS / ≤ -1.0 dBTP、300Hz–3.5kHz 旁白掩蔽冲突、两次运行的 WAV SHA-256、0-GPL 扫描。
real-sfx 任一项不达标或真实样本分母为 0 → 退出 1。合成夹具的数字只证明链路跑通，不代表真样片。
"""
import argparse
import ast
import hashlib
import importlib.util
import json
import re
import sys
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[3]
_SPEC = importlib.util.spec_from_file_location('_rs_main', REPO / 'engine/audio/real-sfx/__main__.py')
rs_main = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(rs_main)
rs = rs_main.load_package()
BANNED_IMPORTS = ('fluidsynth', 'pyfluidsynth', 'lilypond', 'remotion', 'gsap', 'hyperframes', 'hyperframes_py', 'pygsap')
LICENSE_GPL = re.compile(r'\b(a?gpl|lgpl)\b', re.I)
G = rs.render.__globals__            # render 所在模块的名字：采样率与写 WAV 的实现只用这一份
SR = G['SR']


def make_fixture(d):
    """合成夹具：18 条"真实录音"替身（确定性噪声与敲击）、两条时间线、一段 300Hz–3.5kHz 的旁白替身。只用于链路自测。"""
    lib = d / 'lib'
    lib.mkdir(parents=True)
    items = []
    names = ([f'impact_hit_{i}' for i in range(4)] + [f'punch_thud_{i}' for i in range(2)] + [f'whoosh_transition_{i}' for i in range(4)]
             + [f'swipe_riser_{i}' for i in range(2)] + [f'ui_click_{i}' for i in range(3)] + [f'room_ambience_{i}' for i in range(3)])
    for i, name in enumerate(names, 1):
        dur = 8.0 if 'ambience' in name else (0.3 if 'ui' in name else 0.6 + 0.2 * (i % 4))
        t = np.arange(int(dur * SR)) / SR
        noise = np.random.default_rng(i).standard_normal((len(t), 2))          # 固定种子：夹具可复现
        if 'ui' in name:
            x = 0.2 * noise * np.exp(-300 * t[:, None])
        elif 'hit' in name or 'thud' in name:
            x = 0.15 * noise * np.exp(-8 * (t % 0.4))[:, None]
        else:
            x = 0.08 * (noise + np.sin(2 * np.pi * (200 + 40 * i) * t)[:, None] * np.exp(-2 * t)[:, None])
        G['_write_wav'](lib / f'{name}.wav', x[:len(t)])
        items.append({'idx': i, 'id': f'sfx{i:03d}', 'rel_path': f'{name}.wav', 'license': 'CC0', 'cat': name.split('_')[0], 'norm_cat': name,
                      'fts_stem': name.replace('_', ' '), 'desc': name, 'file': f'{name}.wav', 'dir': '.', 'dur': dur})
    (d / 'index.json').write_text(json.dumps(items), encoding='utf-8')
    spec = {'vo': {'seconds': 30.0, 'impacts': [0.5, 3.0, 6.5, 10.0, 14.25, 18.0, 21.5, 25.0, 28.5], 'cuts': [2.0, 5.0, 9.0, 13.0, 17.0, 20.0, 24.0, 27.0],
                   'ui': [4.0, 12.0, 16.5, 23.0], 'voice': [(0.8, 2.6), (3.2, 5.4), (7.0, 9.0), (10.5, 12.4), (14.5, 16.4), (18.6, 20.4), (22.0, 23.6), (25.4, 27.0)]},
            'motion': {'seconds': 30.0, 'impacts': [0.75, 4.0, 8.5, 12.0, 16.75, 20.0, 24.5, 28.0], 'cuts': [1.5, 3.0, 6.0, 10.0, 14.0, 18.0, 22.0, 26.0], 'ui': [], 'voice': []}}
    for key, sp in spec.items():
        (d / f'timeline-{key}.json').write_text(json.dumps({'duration': sp['seconds'], 'impacts': [{'t': t} for t in sp['impacts']],
                                                            'cuts': [{'t': t} for t in sp['cuts']], 'ui': [{'t': t} for t in sp['ui']]}), encoding='utf-8')
        beat = [i * 0.5 for i in range(int(sp['seconds'] * 2))][: int(sp['seconds'] * 2)]   # 120 BPM：有的卡在拍上，有的差很多
        (d / f'beats-{key}.json').write_text(json.dumps({'beats_ms': [b * 1000 for b in beat], 'downbeats_ms': [b * 1000 for b in beat[::4]]}), encoding='utf-8')
        t = np.arange(int(sp['seconds'] * SR)) / SR
        voice = np.zeros(len(t))
        for a, b in sp['voice']:
            voice[int(a * SR):int(b * SR)] = 1.0                                  # 台词段；50 ms 淡入淡出免爆音
        k = int(0.05 * SR)
        voice = np.convolve(voice, np.ones(k) / k, mode='same')
        harm = sum(amp * np.sin(2 * np.pi * f * t) for f, amp in ((440, 0.05), (1320, 0.03), (2200, 0.02)))
        G['_write_wav'](d / f'sample-{key}.wav', np.repeat((harm * voice)[:, None], 2, axis=1))
    return {'vo': (d / 'sample-vo.wav', d / 'timeline-vo.json', d / 'beats-vo.json'),
            'motion': (d / 'sample-motion.wav', d / 'timeline-motion.json', d / 'beats-motion.json')}


def baseline_stem(plan, events):
    """旧做法：每个事件一条程序合成的短促"塑料音"（1 kHz 正弦 + 泛音，20 ms 起音），不做闪避。"""
    n = int(round(plan['duration_s'] * SR))
    stem = np.zeros((n, 2))
    for i, c in enumerate(plan['events']):
        t = np.arange(int(0.35 * SR)) / SR
        f = 1000.0 + 150.0 * (i % 3)
        tone = np.sin(2 * np.pi * f * t) + 0.5 * np.sin(2 * np.pi * f * 2 * t) + 0.25 * np.sin(2 * np.pi * f * 3 * t)
        tone *= np.minimum(1.0, t / 0.02) * np.exp(-9 * t) * 10 ** (c['gain_db'] / 20.0)
        a = int(round(c['t_event'] * SR))
        stem[a:a + len(tone)] += tone[:, None]
    return stem


ONSET_FLOOR = 1e-5  # 低于 16-bit PCM 1 LSB（≈3e-5）视为静音/无有效起音，fail-closed


def onset_errors(build_stem, plan):
    """每条 cue 单独成一条干声（重叠的邻 cue 会干扰检测）：从落点前 5 ms 起找第一次超过峰值 -40 dB 的采样，减去事件时间 → ms。"""
    out = []
    for c in plan['events']:
        if c['t_plan'] < 0 or c['t_event'] < 0:
            out.append((None, False, False))
            continue
        stem = build_stem(dict(plan, events=[c]))
        a = max(0, int((c['t_plan'] - 0.005) * SR))
        b = min(len(stem), int((c['t_plan'] + 0.04) * SR))
        if b <= a:
            out.append((None, False, False))
            continue
        seg = np.abs(stem[a:b]).max(1)
        peak = float(seg.max()) if seg.size else 0.0
        if not np.isfinite(peak) or peak <= ONSET_FLOOR:
            out.append((None, False, False))
            continue
        k = int(np.argmax(seg > peak * 10 ** (-40 / 20)))
        err = ((a + k) / SR - c['t_event']) * 1000.0
        lim = 25.0 if c['strong'] else (40.0 if err >= 0 else 60.0)      # 常规 +40 / -60 ms，强打击 < 25 ms
        ok = abs(err) < lim
        out.append((round(err, 2), ok, bool(c['strong']) and ok))
    return out


def run_case(name, lib, timeline, beats, voice_path, out):
    events, duration = rs.read_timeline(timeline)
    b, db = rs.read_beats(beats)
    plan = rs.build_plan(events, duration, lib, seed=42, beats=b, downbeats=db)
    voice = rs.decode(voice_path) if voice_path else None
    spans = rs.voice_active(voice) if voice is not None else []
    stem = baseline_stem(plan, events)
    G['render_stem'](plan, lib)                                   # 先解码一遍：缺文件在这里就 fail-closed
    rows = []
    for label in ('baseline', 'real-sfx'):
        if label == 'real-sfx':
            d1, d2 = out / f'{name}-real-1', out / f'{name}-real-2'
            r1 = rs.render(lib, plan, d1, voice_path=voice_path)
            rs.render(lib, plan, d2, voice_path=voice_path)
            wav, loud = d1 / 'mix.wav', (r1['lufs'], r1['dbtp'])
            same = (hashlib.sha256(wav.read_bytes()).hexdigest() == hashlib.sha256((d2 / 'mix.wav').read_bytes()).hexdigest()
                    and (d1 / 'sfx-plan.json').read_bytes() == (d2 / 'sfx-plan.json').read_bytes())
            conflicts = r1['mask_conflicts']
        else:
            wav = out / f'{name}-baseline.wav'
            pre = out / f'{name}-baseline-pre.wav'
            try:
                G['_write_wav'](pre, stem + (voice[:len(stem)] if voice is not None else 0))
                m = rs.measure(pre)
                G['_write_wav'](wav, (stem + (voice[:len(stem)] if voice is not None else 0)) * 10 ** ((rs.TARGET_LUFS - m['I_LUFS']) / 20.0))
                fm = rs.measure(wav)
                loud = (fm['I_LUFS'], fm['TP_dBTP'])
                conflicts = rs.mask_conflicts(voice, stem, spans)[0]
                same = None
            finally:
                pre.unlink(missing_ok=True)
        builders = {'baseline': lambda pl: baseline_stem(pl, events), 'real-sfx': lambda pl: G['render_stem'](pl, lib)[0]}
        errs = onset_errors(builders[label], plan)
        rows.append({'arm': label, 'cues': len(errs), 'strong_cues': sum(c['strong'] for c in plan['events']),
                     'align_ms': [e[0] for e in errs], 'align_in_tol': sum(e[1] for e in errs), 'strong_in_tol': sum(e[2] for e in errs),
                     'lufs': loud[0], 'dbtp': loud[1], 'mask_conflicts': conflicts,
                     'voice_windows': rs.mask_conflicts(voice, stem, spans)[1] if voice is not None else 0,
                     'bit_identical_two_runs': same, 'wav_sha256': hashlib.sha256(wav.read_bytes()).hexdigest()})
    return rows


def source_offenders(text):
    """按依赖判，不按字面 grep：import 到的顶层包在禁用名单里，或文件头写了 GPL/LGPL 的 SPDX。"""
    hits = []
    for node in ast.walk(ast.parse(text)):
        names = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or ''] if isinstance(node, ast.ImportFrom) else []
        hits += [n for n in names if n.split('.')[0].casefold() in BANNED_IMPORTS]
    m = re.search(re.escape('SPDX-License-' + 'Identifier:') + r'\s*(\S+)', text)
    if m and LICENSE_GPL.search(m.group(1)):
        hits.append(f'SPDX {m.group(1)}')
    return hits


def gpl_scan(index):
    files = sorted((REPO / 'engine/audio/real-sfx').glob('*.py')) + [Path(__file__).resolve()]
    hits = [f'{p.relative_to(REPO)}: {h}' for p in files for h in source_offenders(p.read_text(encoding='utf-8'))]
    lic = sorted({str(it.get('license') or '') for it in index.items})
    hits += [f'index license {x!r}' for x in lic if LICENSE_GPL.search(x)]
    return {'files_scanned': len(files), 'hits': hits, 'index_licenses': lic, 'ok': not hits}


def verdict(rows, scan):
    real = [r for r in rows if r['arm'] == 'real-sfx']
    checks = {
        'samples_nonzero': all(r['cues'] > 0 for r in real) and sum(r['voice_windows'] for r in real) > 0,
        'align_100pct_in_tolerance': all(r['align_in_tol'] == r['cues'] for r in real),
        'strong_under_25ms': all(r['strong_in_tol'] == r['strong_cues'] for r in real) and sum(r['strong_cues'] for r in real) > 0,
        'loudness_-14±1': all(-15.0 <= r['lufs'] <= -13.0 for r in real),
        'true_peak_≤-1.0dBTP': all(r['dbtp'] <= -1.0 for r in real),
        'mask_conflicts_zero': all(r['mask_conflicts'] == 0 for r in real),
        'bit_identical_two_runs': all(r['bit_identical_two_runs'] for r in real),
        'zero_gpl': scan['ok'],
    }
    return checks


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--sfx-index'), p.add_argument('--sfx-root')
    p.add_argument('--sample-vo'), p.add_argument('--timeline-vo'), p.add_argument('--beats-vo')
    p.add_argument('--sample-motion'), p.add_argument('--timeline-motion'), p.add_argument('--beats-motion')
    p.add_argument('--synthetic-fixture', action='store_true', help='没有音效库/样片时：现场生成夹具，只验证链路')
    p.add_argument('--out', required=True)
    a = p.parse_args(argv)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    cases, index, root = [], a.sfx_index, a.sfx_root
    if a.synthetic_fixture:
        fx = make_fixture(out / 'fixture')
        index, root = out / 'fixture' / 'index.json', out / 'fixture' / 'lib'
        cases = [('vo', *fx['vo']), ('motion', *fx['motion'])]
    else:
        for key, sample in (('vo', a.sample_vo), ('motion', a.sample_motion)):
            tl = getattr(a, f'timeline_{key}')
            if not (sample and tl):
                print(f'{key} 样片缺 --sample-{key} 或 --timeline-{key}；没有真库请加 --synthetic-fixture', file=sys.stderr)
                return 2
            cases.append((key, Path(sample), Path(tl), getattr(a, f'beats_{key}')))
    try:
        lib = rs.SfxLibrary(index, root)
        rows = [r for name, sample, tl, beats in cases for r in run_case(name, lib, tl, beats, sample, out)]
        scan = gpl_scan(lib)
        checks = verdict(rows, scan)
    except rs.SfxError as e:
        print(str(e), file=sys.stderr)
        return 3
    report = {'fixture': 'synthetic' if a.synthetic_fixture else 'real', 'index_items': len(lib.items), 'rows': rows, 'gpl_scan': scan, 'checks': checks}
    (out / 'ab-report.json').write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding='utf-8')
    print(f"mode={'synthetic fixture' if a.synthetic_fixture else 'REAL SAMPLES'}  index_items={len(lib.items)}  licenses={scan['index_licenses']}")
    print(f"{'case':7} {'arm':9} {'cues':>4} {'in-tol':>7} {'LUFS':>7} {'dBTP':>7} {'conflicts':>9} {'bit-ident':>9}")
    for name, r in zip([n for n, *_ in cases for _ in (0, 1)], rows):
        print(f"{name:7} {r['arm']:9} {r['cues']:4d} {r['align_in_tol']:7d} {r['lufs']:7.2f} {r['dbtp']:7.2f} {r['mask_conflicts']:9d} {str(r['bit_identical_two_runs']):>9}")
    print('checks:', json.dumps(checks))
    return 0 if all(checks.values()) else 1


if __name__ == '__main__':
    sys.exit(main())
