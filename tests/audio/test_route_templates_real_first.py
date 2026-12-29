# -*- coding: utf-8 -*-
"""四条路线声音模板（A/B/C/D）实录优先（BEIMING_AUDIO_LOCK / 本地 BYO）+ CI/离线程序化兜底端到端单测。"""
from __future__ import annotations

import hashlib, importlib, json, os, subprocess, sys, tempfile, unittest  # noqa: E401
from pathlib import Path
from unittest import mock

import numpy as np, soundfile as sf  # noqa: E401

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path: sys.path.insert(0, str(REPO_ROOT))

from engine.audio import AudioLock, AudioLockError, dsp, library, load_template_cue, meter, sfx_library  # noqa: E402
rmod = importlib.import_module('engine.audio.resolve_sfx')
SR = dsp.SR


def _clean_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    drop = {
        'BEIMING_AUDIO_LOCK', 'BEIMING_AUDIO_OUT', 'BEIMING_AUDIO_STEMS', 'BEIMING_FPS', 'BEIMING_FRAMES',
        'BEIMING_SFX_CONFIG', 'BEIMING_SFX_ROOT', 'BEIMING_SFX_CACHE', 'BEIMING_SFX_POLICY', 'BEIMING_SFX_OFFLINE',
        'BNE_FILM', 'BNE_DUR', 'BNE_OUT',
    }
    env = {k: v for k, v in os.environ.items() if k not in drop}
    env['PYTHONPATH'] = str(REPO_ROOT) + (os.pathsep + env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
    env['PYTHONUTF8'] = '1'
    if extra: env.update(extra)
    return env


def _make_signature_wav(path: Path, freq_hz: float, *, dur_s: float = 0.45, lead_s: float = 0.0, sr: int = SR) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    t = np.arange(int(round(dur_s * sr)), dtype=np.float64) / sr
    atk = np.minimum(1.0, t / 0.0015)
    body = (0.55 * np.sin(2.0 * np.pi * freq_hz * t) * np.exp(-t / 0.16)
            + 0.35 * np.sin(2.0 * np.pi * min(freq_hz * 2.0, 9000.0) * t) * np.exp(-t / 0.025)) * atk
    if lead_s > 0: body = np.concatenate([np.zeros(int(round(lead_s * sr)), dtype=np.float64), body])
    st = dsp.fade(dsp.stereo(body, 0.0), 0.0, 0.015)
    st[-1] = 0.0
    sf.write(str(path), st, sr, subtype='PCM_24')
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _write_lock(lock_path: Path, cache_dir: Path, cue_specs: dict[str, tuple[str, float, float]]) -> dict[str, Path]:
    entries, wav_paths = {}, {}
    for cid, (fname, freq_hz, dur_s) in cue_specs.items():
        rel = f'tier1_byo/{fname}'
        dst = cache_dir / rel
        entries[cid] = {
            'cache_path': rel, 'sha256': _make_signature_wav(dst, freq_hz, dur_s=dur_s), 'tier': 'tier1_byo',
            'source_id': f'byo:{cid}', 'license': 'cc0', 'policy': 'real_first', 'duration_s': dur_s, 'meta': {'title': cid},
        }
        wav_paths[cid] = dst
    AudioLock.save_lock(lock_path, {'schema': 'beiming.audio-lock/1', 'policy': 'real_first', 'entries': entries})
    return wav_paths


def _instantiate_route(route: str, base_dir: Path) -> tuple[Path, Path]:
    tpl_rel, script_name = {
        'a': ('routes/a-webgl/template', 'sound.py'), 'b': ('routes/b-native/template', 'sound.py'),
        'c': ('routes/c-style/template', 'mix.py'), 'd': ('routes/d-pathtrace/template', 'mix.py'),
    }[route]
    tpl_dir, film_dir = REPO_ROOT / tpl_rel, base_dir / f'film_{route}'
    film_dir.mkdir(parents=True, exist_ok=True)
    for fname in ('film.json', script_name):
        text = (tpl_dir / fname).read_text(encoding='utf-8').replace('{{NAME}}', f'demo-{route}').replace('{{TITLE}}', '实录样片')
        (film_dir / fname).write_text(text, encoding='utf-8')
    if route == 'c':
        (film_dir / 'timeline.json').write_text(json.dumps({
            'fps': 24, 'dur': 8, 'secs': [{'id': 'A', 't0': 0, 'bpm': 90, 'meter': 4}],
            'cues': {'touch': ['A', 1, 1], 's1': ['A', 1, 3], 's2': ['A', 1, 4], 's3': ['A', 2, 1], 'title': ['A', 3, 1], 'seal': ['A', 3, 2]},
            't': {'touch': 0, 's1': 1.333333, 's2': 2, 's3': 2.666667, 'title': 5.333333, 'seal': 6},
        }), encoding='utf-8')
        (film_dir / 'events.json').write_text(json.dumps({'dur': 8, 'ev': [
            {'t': 0, 'type': 'room', 't1': 8}, {'t': 0, 'type': 'touch', 'cue': 'touch', 'pan': -0.2},
            {'t': 0, 'type': 'stroke', 'id': 's1', 'dur': 1.333333, 'pan0': -0.2, 'pan1': -0.1, 'wet': 0},
            {'t': 1.333333, 'type': 'land', 'cue': 's1', 'pan': -0.1},
            {'t': 1.5, 'type': 'stroke', 'id': 's2', 'dur': 0.5, 'pan0': 0.0, 'pan1': 0.1, 'wet': 0},
            {'t': 2.0, 'type': 'land', 'cue': 's2', 'pan': 0.1},
            {'t': 2.166667, 'type': 'stroke', 'id': 's3', 'dur': 0.5, 'pan0': 0.0, 'pan1': 0.0, 'wet': 1},
            {'t': 2.666667, 'type': 'land', 'cue': 's3', 'pan': 0.0},
            {'t': 2.666667, 'type': 'mist', 't1': 4.0}, {'t': 4.0, 'type': 'breath', 't1': 4.666667},
            {'t': 4.666667, 'type': 'write', 'dur': 0.333333, 'pan': -0.1},
            {'t': 5.333333, 'type': 'title', 'cue': 'title', 'pan': -0.1},
            {'t': 6.0, 'type': 'seal', 'cue': 'seal', 'pan': 0.25},
        ]}), encoding='utf-8')
    return film_dir, film_dir / script_name


def _run_route_script(route: str, film_dir: Path, script_path: Path, out_wav: Path, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    env_over = dict(extra_env or {})
    if route == 'b':
        env_over.update({'BNE_FILM': str(film_dir), 'BNE_OUT': str(out_wav)})
        cmd = [sys.executable, str(script_path)]
    elif route == 'c':
        env_over['BEIMING_AUDIO_OUT'] = str(out_wav)
        cmd = [sys.executable, str(script_path)]
    else:
        cmd = [sys.executable, str(script_path), str(film_dir), '--out', str(out_wav)]
    return subprocess.run(cmd, cwd=str(film_dir), env=_clean_env(env_over), capture_output=True, text=True, timeout=60)


class RouteTemplatesRealFirstTest(unittest.TestCase):
    def test_load_template_cue_three_states_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # 态 3：无锁无 BYO -> 立即返回 None，零扫盘/零 resolve_sfx 与 BYO/BNE 调用
            with mock.patch.dict(os.environ, _clean_env(), clear=True), \
                    mock.patch.object(rmod, 'resolve_sfx', side_effect=AssertionError('CI 兜底态不得调用 resolve_sfx')), \
                    mock.patch.object(rmod, '_try_tier1_byo', side_effect=AssertionError('CI 兜底态不得调用 _try_tier1_byo')), \
                    mock.patch.object(rmod, '_try_tier1_bne', side_effect=AssertionError('CI 兜底态不得调用 _try_tier1_bne')):
                self.assertIsNone(load_template_cue('sun-break', 'bronze bell'))

            # 态 1：锁文件命中 tier1_byo、截尾淡出、未声明/tier3 回落且篡改必 Fail-Closed
            lock_p, cache_d = root / 'audio.lock.json', root / 'audio_cache'
            wavs = _write_lock(lock_p, cache_d, {'sun-break': ('bell.wav', 1850.0, 0.9)})
            proc_rel = 'tier3_procedural/proc_fallback.wav'
            lock_data = AudioLock.load_lock(lock_p).to_dict()
            lock_data['entries']['proc-cue'] = {
                'cache_path': proc_rel, 'sha256': _make_signature_wav(cache_d / proc_rel, 440.0, dur_s=0.3),
                'tier': 'tier3_procedural', 'source_id': 'proc:test', 'license': 'procedural-generated', 'policy': 'real_first', 'duration_s': 0.3,
            }
            AudioLock.save_lock(lock_p, lock_data)

            with mock.patch.dict(os.environ, _clean_env({'BEIMING_AUDIO_LOCK': str(lock_p)}), clear=True):
                w_m, anc_m = load_template_cue('sun-break', 'bronze bell', sr=SR, max_dur_s=0.25, mono=True)
                self.assertEqual((w_m.ndim, len(w_m)), (1, int(round(0.25 * SR))))
                self.assertTrue(0.0 <= anc_m < 0.05 and abs(float(w_m[-1])) < 1e-4)
                w_s, _ = load_template_cue('sun-break', 'bronze bell', sr=SR, mono=False)
                self.assertEqual((w_s.ndim, w_s.shape[1]), (2, 2))
                self.assertIsNone(load_template_cue('undeclared-cue', 'anything'))
                self.assertIsNone(load_template_cue('proc-cue', 'anything'))
                (cache_d / proc_rel).write_bytes(b'corrupted')
                with self.assertRaises(AudioLockError): load_template_cue('proc-cue', 'anything')
                wavs['sun-break'].write_bytes(wavs['sun-break'].read_bytes() + b'x')
                with self.assertRaises(AudioLockError): load_template_cue('sun-break', 'bronze bell')

            with self.assertRaises(AudioLockError): load_template_cue('sun-break', 'bronze bell', lock_path=root / 'missing.lock.json')
            bad_lock = root / 'broken.lock.json'; bad_lock.write_text('{invalid json', encoding='utf-8')
            with self.assertRaises(AudioLockError): load_template_cue('sun-break', 'bronze bell', lock_path=bad_lock)

            # 态 2：本地 BYO 检索（BEIMING_SFX_ROOT）且 BEIMING_SFX_OFFLINE=1 时跳过
            byo_dir, byo_cache = root / 'byo_lib', root / 'byo_cache'
            _make_signature_wav(byo_dir / 'Bells' / 'bronze_bell_gong_strike.wav', 1420.0, dur_s=0.4, lead_s=0.02)
            with mock.patch.dict(os.environ, _clean_env({'BEIMING_SFX_ROOT': str(byo_dir), 'BEIMING_SFX_CACHE': str(byo_cache)}), clear=True), \
                    mock.patch.object(sfx_library, 'default_config_path', return_value=root / 'no_cfg.json'):
                byo_hit = load_template_cue('sun-break', 'bronze bell gong strike', sr=SR, mono=True)
                self.assertIsNotNone(byo_hit); self.assertGreater(byo_hit[1], 0.015)
            with mock.patch.dict(os.environ, _clean_env({'BEIMING_SFX_ROOT': str(byo_dir), 'BEIMING_SFX_CACHE': str(byo_cache), 'BEIMING_SFX_OFFLINE': '1'}), clear=True):
                self.assertIsNone(load_template_cue('sun-break', 'bronze bell gong strike', sr=SR, mono=True))

    def test_template_sound_follows_edited_film_json(self):
        """照模版改镜头和事件：改成一镜照样出声；事件放不下时说是哪个事件，不甩程序报错。"""
        def edit(film_dir, shots=None, **frames):
            p = film_dir / 'film.json'
            film = json.loads(p.read_text(encoding='utf-8'))
            if shots: film['shots'] = film['shots'][:shots]
            film['events'] = [e for e in film['events'] if frames.get(e['id'], 0) is not None]
            for e in film['events']: e['frame'] = frames.get(e['id'], e['frame'])
            if not film['events']: del film['events']   # 一个事件都不要了，整项删掉也是一种写法
            p.write_text(json.dumps(film, ensure_ascii=False), encoding='utf-8')
        cases = [
            ('a', {'shots': 1, 'sun-break': 48, 'title-in': 60}, 0, ''),
            ('a', {'sun-break': 5}, 4, '事件 sun-break 在第 5 帧'),
            ('a', {'title-in': 188}, 4, '事件 title-in 在第 188 帧'),
            ('d', {'reveal-lock': 10 ** 6}, 4, '事件 reveal-lock'),
            ('b', {'title': None}, 1, '没有 title'),
            ('b', {'title': 107}, 1, '事件 title 在第 107 帧'),
        ]
        for route, change, code, said in cases:
            with self.subTest(route=route, change=change), tempfile.TemporaryDirectory() as td:
                film_dir, script_path = _instantiate_route(route, Path(td))
                edit(film_dir, **change)
                r = _run_route_script(route, film_dir, script_path, film_dir / 'out' / 'mix.wav')
                self.assertEqual(r.returncode, code, r.stderr)
                self.assertIn(said, r.stderr)
                self.assertNotIn('Traceback', r.stderr)

    def test_four_route_templates_fallback_real_first_and_fail_closed(self):
        route_cues = {
            'a': {'sun-break': ('a_bell.wav', 3100.0, 0.8), 'title-in': ('a_brush.wav', 4300.0, 0.3)},
            'b': {'title': ('b_glass.wav', 2750.0, 0.8)},
            'c': {'seal': ('c_seal.wav', 2900.0, 0.45)},
            'd': {'sweep-strike': ('d_sweep.wav', 3600.0, 0.45), 'reveal-lock': ('d_lock.wav', 3200.0, 0.65)},
        }
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for route, cue_specs in route_cues.items():
                with self.subTest(route=route):
                    film_dir, script_path = _instantiate_route(route, root)
                    wav_proc, wav_real = film_dir / 'out_proc' / 'mix.wav', film_dir / 'out_real' / 'mix.wav'
                    # 1. CI / 离线程序化兜底态
                    r_proc = _run_route_script(route, film_dir, script_path, wav_proc)
                    self.assertEqual(r_proc.returncode, 0, f'route={route} fallback: {r_proc.stderr}')
                    y_proc, sr_p = sf.read(str(wav_proc), dtype='float64', always_2d=True)
                    self.assertEqual((sr_p, y_proc.shape[1]), (SR, 2))
                    self.assertTrue(-15.5 <= float(meter.integrated(y_proc)) <= -12.5)
                    self.assertLessEqual(float(20.0 * np.log10(meter.true_peak(y_proc) + 1e-12)), -1.0)
                    # 2. BEIMING_AUDIO_LOCK 实录优先态
                    lock_p, cache_d = film_dir / 'audio.lock.json', film_dir / 'audio_cache'
                    wavs = _write_lock(lock_p, cache_d, cue_specs)
                    r_real = _run_route_script(route, film_dir, script_path, wav_real, {'BEIMING_AUDIO_LOCK': str(lock_p)})
                    self.assertEqual(r_real.returncode, 0, f'route={route} real_first: {r_real.stderr}')
                    y_real, sr_r = sf.read(str(wav_real), dtype='float64', always_2d=True)
                    self.assertEqual((sr_r, y_real.shape), (SR, y_proc.shape))
                    self.assertTrue(-15.5 <= float(meter.integrated(y_real)) <= -12.5)
                    self.assertLessEqual(float(20.0 * np.log10(meter.true_peak(y_real) + 1e-12)), -1.0)
                    self.assertGreater(float(np.max(np.abs(y_real - y_proc))), 1e-3)
                    if route in ('a', 'd'):
                        info = json.loads(r_real.stdout.strip().splitlines()[-1])
                        for ev_info in info['events'].values(): self.assertLessEqual(abs(ev_info['errFrames']), 1.0)
                    # 3. Fail-Closed 负向态（哈希篡改 + 锁 JSON 损坏）
                    first_wav = next(iter(wavs.values()))
                    first_wav.write_bytes(first_wav.read_bytes() + b'TAMPER')
                    r_t = _run_route_script(route, film_dir, script_path, film_dir / 'out_b1' / 'mix.wav', {'BEIMING_AUDIO_LOCK': str(lock_p)})
                    self.assertNotEqual(r_t.returncode, 0); self.assertIn('AudioLockError', r_t.stderr)
                    bad_lock = film_dir / 'corrupt.lock.json'; bad_lock.write_text('{not-json', encoding='utf-8')
                    r_c = _run_route_script(route, film_dir, script_path, film_dir / 'out_b2' / 'mix.wav', {'BEIMING_AUDIO_LOCK': str(bad_lock)})
                    self.assertNotEqual(r_c.returncode, 0); self.assertIn('AudioLockError', r_c.stderr)

    def test_max_dur_preserves_delayed_transient_and_adjusts_anchor(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            lock_p, cache_d = root / 'audio.lock.json', root / 'audio_cache'
            # 700ms 前导静音 + 450ms 打击（总长 1.15s），以及再追加 500ms 尾段（总长 1.65s，覆盖首尾双淡变）
            short_rel, long_rel = 'tier1_byo/delayed_short.wav', 'tier1_byo/delayed_long.wav'
            short_sha = _make_signature_wav(cache_d / short_rel, 3200.0, dur_s=0.45, lead_s=0.70)
            long_p = cache_d / long_rel
            _make_signature_wav(long_p, 3200.0, dur_s=0.45, lead_s=0.70)
            y_l, _ = sf.read(str(long_p), dtype='float64', always_2d=True)
            sf.write(str(long_p), np.concatenate([y_l, np.zeros((int(round(0.50 * SR)), 2), dtype=np.float64)]), SR, subtype='PCM_24')
            long_sha = hashlib.sha256(long_p.read_bytes()).hexdigest()
            AudioLock.save_lock(lock_p, {'schema': 'beiming.audio-lock/1', 'policy': 'real_first', 'entries': {
                'delayed-short': {'cache_path': short_rel, 'sha256': short_sha, 'tier': 'tier1_byo', 'source_id': 'byo:ds', 'license': 'cc0', 'policy': 'real_first', 'duration_s': 1.15},
                'delayed-long': {'cache_path': long_rel, 'sha256': long_sha, 'tier': 'tier1_byo', 'source_id': 'byo:dl', 'license': 'cc0', 'policy': 'real_first', 'duration_s': 1.65},
            }})
            with mock.patch.dict(os.environ, _clean_env({'BEIMING_AUDIO_LOCK': str(lock_p)}), clear=True):
                for cid, check_tail in (('delayed-short', False), ('delayed-long', True)):
                    w, anc = load_template_cue(cid, 'brush stroke paper', sr=SR, max_dur_s=0.6, mono=True)
                    self.assertEqual(len(w), int(round(0.6 * SR)))
                    self.assertGreater(float(np.max(np.abs(w))), 0.1)
                    self.assertTrue(0.0 <= anc < len(w) / float(SR))
                    onset_s = int(np.flatnonzero(np.abs(w) > 0.1)[0]) / float(SR)
                    self.assertLess(abs(anc - onset_s), 0.020)
                    self.assertLess(abs(anc - float(library.sync_anchor(w, sr=SR))), 0.020)
                    self.assertLess(abs(float(w[0])), 1e-4)
                    if check_tail:
                        self.assertLess(abs(float(w[-1])), 1e-4)

    def test_route_templates_auto_discover_film_local_lock_without_env(self):
        route_cues = {
            'a': {'sun-break': ('a_bell.wav', 3100.0, 0.8), 'title-in': ('a_brush.wav', 4300.0, 0.3)},
            'b': {'title': ('b_glass.wav', 2750.0, 0.8)},
            'c': {'seal': ('c_seal.wav', 2900.0, 0.45)},
            'd': {'sweep-strike': ('d_sweep.wav', 3600.0, 0.45), 'reveal-lock': ('d_lock.wav', 3200.0, 0.65)},
        }
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for route, cue_specs in route_cues.items():
                with self.subTest(route=route):
                    film_dir, script_path = _instantiate_route(route, root)
                    wav_proc, wav_auto = film_dir / 'out_proc' / 'mix.wav', film_dir / 'out_auto' / 'mix.wav'
                    self.assertEqual(_run_route_script(route, film_dir, script_path, wav_proc).returncode, 0)
                    y_proc, _ = sf.read(str(wav_proc), dtype='float64', always_2d=True)
                    # 仅在作品目录放 audio.lock.json，不设 BEIMING_AUDIO_LOCK（B 路线仅靠 BNE_FILM / BNE_OUT）
                    lock_p, cache_d = film_dir / 'audio.lock.json', film_dir / 'audio_cache'
                    wavs = _write_lock(lock_p, cache_d, cue_specs)
                    r_auto = _run_route_script(route, film_dir, script_path, wav_auto)
                    self.assertEqual(r_auto.returncode, 0, f'route={route} auto-lock: {r_auto.stderr}')
                    y_auto, _ = sf.read(str(wav_auto), dtype='float64', always_2d=True)
                    self.assertGreater(float(np.max(np.abs(y_auto - y_proc))), 1e-3)
                    # 显式 BEIMING_AUDIO_LOCK 仍优先于作品目录内 audio.lock.json
                    bad_env_lock = film_dir / 'override_bad.lock.json'; bad_env_lock.write_text('{bad', encoding='utf-8')
                    r_over = _run_route_script(route, film_dir, script_path, film_dir / 'out_ov' / 'mix.wav', {'BEIMING_AUDIO_LOCK': str(bad_env_lock)})
                    self.assertNotEqual(r_over.returncode, 0); self.assertIn('AudioLockError', r_over.stderr)
                    # 无 BEIMING_AUDIO_LOCK 时篡改锁定 WAV 或损坏本地锁仍严格 Fail-Closed
                    first_wav = next(iter(wavs.values()))
                    first_wav.write_bytes(first_wav.read_bytes() + b'TAMPER')
                    r_t = _run_route_script(route, film_dir, script_path, film_dir / 'out_t1' / 'mix.wav')
                    self.assertNotEqual(r_t.returncode, 0); self.assertIn('AudioLockError', r_t.stderr)
                    lock_p.write_text('{corrupt-local-lock', encoding='utf-8')
                    r_c = _run_route_script(route, film_dir, script_path, film_dir / 'out_t2' / 'mix.wav')
                    self.assertNotEqual(r_c.returncode, 0); self.assertIn('AudioLockError', r_c.stderr)

    def test_load_template_cue_byo_miss_writes_zero_procedural_cache(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            empty_byo, other_byo = root / 'empty_byo', root / 'other_byo'
            empty_byo.mkdir(parents=True, exist_ok=True)
            _make_signature_wav(other_byo / 'Ambience' / 'ocean_waves_gentle.wav', 520.0, dur_s=0.3)
            cache_dir = root / 'isolated_cache'
            no_cfg = root / 'no_cfg.json'
            for byo_root, pol, explicit_cache in (
                (empty_byo, 'real_first', cache_dir),
                (other_byo, 'real_first', cache_dir),
                (other_byo, 'gpu_bne_first', None),
            ):
                env = _clean_env({'BEIMING_SFX_ROOT': str(byo_root), 'BEIMING_SFX_CACHE': str(cache_dir), 'BEIMING_SFX_POLICY': pol})
                with mock.patch.dict(os.environ, env, clear=True), \
                        mock.patch.object(sfx_library, 'default_config_path', return_value=no_cfg), \
                        mock.patch.object(rmod, '_synthesize_procedural', side_effect=AssertionError('无锁 BYO 未命中不得触发 _synthesize_procedural')):
                    res = load_template_cue('sun-break', 'bronze bell gong strike', sr=SR, mono=True, cache_dir=explicit_cache)
                    self.assertIsNone(res)
            proc_dir = cache_dir / 'tier3_procedural'
            self.assertEqual(list(proc_dir.rglob('*.wav')) if proc_dir.exists() else [], [])


if __name__ == '__main__':
    unittest.main()
