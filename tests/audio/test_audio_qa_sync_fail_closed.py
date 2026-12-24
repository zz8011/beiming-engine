# -*- coding: utf-8 -*-
"""E-P1-1 / E-P1-2：audio/qa.py 分轨与 sync_kernel.py 同步核 Fail-Closed（item:2817）。

审计反例（修复前 → 修复后）：
  ① 44.1 kHz 硬削波 vo.wav + 48 kHz mix.wav        → audio.dialogue 静默不产出 → status='fail'
  ② 48 kHz vo/amb + 44.1 kHz 强掩蔽 music.wav      → music 被静默丢弃、判 pass → status='fail'
  ③ 损坏字节 / 截断 / 采样率失配的 music.wav        → check_masking 补零后照常出结论 → status='fail'
  ④ sync_kernel 全零静音 / NaN / 低相关峰            → ok=True, status='warn' 假通过 → ok=False, status='fail'（NaN 抛 ValueError）
  ⑤ +600 ms 失步落在 0.35 s 搜索窗外                → 窗内噪声峰假通过 → status='fail'
  ⑥ _probe_video_fps 文件不存在 / ffprobe 失败      → 静默回退 24.0 → 显式抛错

纯标准库 unittest（CI 不保证装 pytest）；结尾打印真实样本分母 pos_cases / neg_cases，0 样本判 FAIL。
"""
import json
import os
import shutil
import subprocess
import unittest

import numpy as np

import _audiotest as H
from engine.audio import dsp as D
from engine.audio import qa as QA
from engine.audio import sync_kernel as SK
from test_sync_kernel import _build_synthetic_sync_scene, _shift_audio

SR = D.SR
POS_CASES = 0
NEG_CASES = 0


def _pos():
    global POS_CASES
    POS_CASES += 1


def _neg():
    global NEG_CASES
    NEG_CASES += 1


def _write(path, x, sr=SR, subtype='PCM_24'):
    import soundfile as sf
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    sf.write(path, x, sr, subtype=subtype)
    return path


from engine.audio import mixing as MX


def _vo(dur=3.0, spans=((0.3, 1.5), (1.7, 2.7)), seed=11):
    """模拟对白：带音节包络的共振峰谐波（能量集中在 0.3–3.4 kHz），句间严格 0。"""
    r = np.random.default_rng(seed)
    n = D.N(dur)
    out = np.zeros(n)
    tt_all = np.arange(n) / SR
    for t0, t1 in spans:
        m0, m1 = D.N(t0), min(n, D.N(t1))
        tt = tt_all[:m1 - m0]
        syl = 0.35 + 0.65 * (np.sin(2 * np.pi * 3.5 * tt) > -0.3)
        ph = 2 * np.pi * 140.0 * tt + 0.6 * np.sin(2 * np.pi * 1.7 * tt)
        v = sum(a * np.sin(h * ph) for h, a in ((1, 0.5), (3, 1.0), (8, 0.9), (14, 0.7), (22, 0.4)))
        v += D.bp(r.standard_normal(len(tt)), 1800.0, 5200.0, 2) * 0.12
        out[m0:m1] = v * syl * np.hanning(len(tt)) ** 0.2
    out *= 0.25 / max(1e-9, float(np.max(np.abs(out))))
    return MX.stereo(out)


def _music(dur=3.0, seed=5, level=0.02, band=(300.0, 6000.0)):
    r = np.random.default_rng(seed)
    n = int(round(dur * SR))
    return MX.stereo(D.bp(r.standard_normal(n), band[0], band[1], 2) * level)


def _masking_scene(d, music, fx, mix):
    events = [{'id': 'slash', 'frame': 96, 'shot': 'S1', 'audio': 'slash', 'domain': 'sfx'}]
    H.film_json(d, frames=240, fps=24, cuts=(120,), events=events)
    _write(os.path.join(d, 'out', 'stems', 'music.wav'), music)
    _write(os.path.join(d, 'out', 'stems', 'fx.wav'), fx)
    return _write(os.path.join(d, 'out', 'mix.wav'), mix)


def _masking_signals():
    from engine.audio import mixing as MX
    rng = np.random.default_rng(77)
    n, ln, i0 = H.N(10.0), H.N(0.16), H.N(96 / 24.0)
    music = MX.stereo(D.lp(rng.standard_normal(n), 950.0, 3) * 0.22)
    fx = np.zeros((n, 2))
    fx[i0:i0 + ln] = MX.stereo(D.hp(D.lp(rng.standard_normal(ln), 7200.0, 2), 2100.0, 2) * np.hanning(ln) * 0.36)
    mix, _, _ = MX.loudness_to(D.fade(music + fx, 0.02, 0.05), -14.0, -1.5)
    mix[0] = mix[-1] = 0.0
    return music, fx, mix


class StemFailClosed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.td = H.tmpdir('qa-stem-failclosed')

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.td, ignore_errors=True)

    def dialogue(self, name, vo, vo_sr=SR, **stems):
        """stems：48 kHz 伴奏分轨（按文件名）；vo_sr=44100 时 vo 按 44.1 kHz 写。"""
        d = os.path.join(self.td, name)
        _write(os.path.join(d, 'out', 'stems', 'vo.wav'), vo, sr=vo_sr)
        for k, x in stems.items():
            _write(os.path.join(d, 'out', 'stems', f'{k}.wav'), x)
        mix = vo + sum(stems.values()) if vo_sr == SR else np.zeros((len(vo), 2))
        return QA._check_dialogue(_write(os.path.join(d, 'out', 'mix.wav'), mix), None, SR)

    def test_neg_44k1_hard_clipped_vo_plus_48k_mix_fails(self):
        """① vo 是 44.1 kHz 且满幅削波，混音 48 kHz：不能再 return None 跳过 audio.dialogue。"""
        vo44 = _vo()
        vo44[2000:2600] = 1.0
        _neg()
        res = self.dialogue('vo44', vo44, vo_sr=44100)
        self.assertIsNotNone(res, '采样率失配的 vo 把 audio.dialogue 整项吞掉了')
        self.assertEqual(res['status'], 'fail', res)
        self.assertEqual(res['severity'], 'hard')
        self.assertIn('44100', res['evidence']['stemError'])

    def test_neg_48k_vo_amb_with_44k1_masking_music_fails(self):
        """② 只有 music 是 44.1 kHz 且压过对白：不能丢掉 music 后拿 vo 对 amb 判 pass。"""
        _neg()
        d = os.path.join(self.td, 'music44')
        loud = _music(level=0.5, seed=3, band=(800.0, 4000.0))
        _write(os.path.join(d, 'out', 'stems', 'vo.wav'), _vo())
        _write(os.path.join(d, 'out', 'stems', 'amb.wav'), _music(level=0.001, seed=9, band=(80.0, 400.0)))
        _write(os.path.join(d, 'out', 'stems', 'music.wav'), loud[:int(len(loud) * 44100 / SR)], sr=44100)
        _write(os.path.join(d, 'out', 'mix.wav'), np.zeros((D.N(3.0), 2)))
        res = QA._check_dialogue(os.path.join(d, 'out', 'mix.wav'), None, SR)
        self.assertIsNotNone(res)
        self.assertEqual(res['status'], 'fail', res)
        self.assertIn('music.wav', res['evidence']['stemError'])
        self.assertEqual(res['evidence']['accompanimentSource'], 'stems')

    def test_neg_vo_with_nan_fails(self):
        vo = _vo()
        vo[40000, 0] = np.nan
        _neg()
        res = self._dialogue_float(vo)
        self.assertEqual(res['status'], 'fail', res)

    def _dialogue_float(self, vo):
        d = os.path.join(self.td, 'vo-nan')
        _write(os.path.join(d, 'out', 'stems', 'vo.wav'), vo, subtype='FLOAT')
        return QA._check_dialogue(_write(os.path.join(d, 'out', 'mix.wav'), vo), None, SR)

    def _truncate(self, path, keep=0.6):
        with open(path, 'rb') as f:
            raw = f.read()
        with open(path, 'wb') as f:
            f.write(raw[:int(len(raw) * keep)])

    def _cli_json(self, *args):
        r = H.run(['python', '-m', 'engine.audio.qa', *args, '--json'])
        env = json.loads(r.stdout,
                         parse_constant=lambda c: (_ for _ in ()).throw(AssertionError(f'非法 JSON 常量 {c}')))
        return r, env

    def test_neg_non_tail_nan_in_accompaniment_stem_fails_with_valid_json(self):
        """P1-1：float music.wav 在第 40000 个样本（远离尾部 256）有 1 个 NaN，原来 -9.38 dB 硬失败被翻成 +nan dB / exit 0。"""
        loud = _music(level=0.5, seed=3, band=(800.0, 4000.0))
        loud[40000, 1] = np.nan
        d = os.path.join(self.td, 'music-nan-mid')
        _write(os.path.join(d, 'out', 'stems', 'vo.wav'), _vo())
        _write(os.path.join(d, 'out', 'stems', 'music.wav'), loud, subtype='FLOAT')
        mix = H.mastered(3.0, lufs=-14.0, tp=-1.5, seed=3)
        wav = _write(os.path.join(d, 'out', 'mix.wav'), mix)
        H.film_json(d, frames=72, fps=24, cuts=(36,))
        _neg()
        res = QA._check_dialogue(wav, None, SR)
        self.assertEqual(res['status'], 'fail', res)
        self.assertIn('music.wav', res['evidence']['stemError'])
        json.dumps(res, allow_nan=False)
        _neg()
        r, env = self._cli_json('--wav', wav, '--film', d)
        self.assertEqual(r.returncode, 4, env)
        self.assertEqual({c['id']: c['status'] for c in env['data']['checks']}['audio.dialogue'], 'fail')

    def test_neg_non_tail_nan_in_vo_fails_with_valid_json(self):
        d = os.path.join(self.td, 'vo-nan-mid')
        vo = _vo()
        vo[40000, 0] = np.nan
        _write(os.path.join(d, 'out', 'stems', 'vo.wav'), vo, subtype='FLOAT')
        _write(os.path.join(d, 'out', 'stems', 'music.wav'), _music(level=0.004))
        mix = H.mastered(3.0, lufs=-14.0, tp=-1.5, seed=3)
        wav = _write(os.path.join(d, 'out', 'mix.wav'), mix)
        H.film_json(d, frames=72, fps=24, cuts=(36,))
        _neg()
        r, env = self._cli_json('--wav', wav, '--film', d)
        self.assertEqual(r.returncode, 4, env)
        self.assertEqual({c['id']: c['status'] for c in env['data']['checks']}['audio.dialogue'], 'fail')
        _pos()
        clean = os.path.join(self.td, 'vo-nan-mid-ok')
        H.film_json(clean, frames=72, fps=24, cuts=(36,))
        _write(os.path.join(clean, 'out', 'stems', 'vo.wav'), _vo())
        _write(os.path.join(clean, 'out', 'stems', 'music.wav'), _music(level=0.004))
        r, env = self._cli_json('--wav', _write(os.path.join(clean, 'out', 'mix.wav'), mix), '--film', clean)
        self.assertEqual(r.returncode, 0, env)

    def test_neg_truncated_stem_or_mix_fails_dialogue(self):
        """P1-2：截短的 music.wav / vo.wav / 作为伴奏来源的混音（单轨模式），原来补零后 +60 dB / exit 0。"""
        for victim in ('music.wav', 'vo.wav'):
            d = os.path.join(self.td, f'trunc-{victim}')
            _write(os.path.join(d, 'out', 'stems', 'vo.wav'), _vo())
            _write(os.path.join(d, 'out', 'stems', 'music.wav'), _music(level=0.004))
            wav = _write(os.path.join(d, 'out', 'mix.wav'), H.mastered(3.0, lufs=-14.0, tp=-1.5, seed=3))
            self._truncate(os.path.join(d, 'out', 'stems', victim))
            _neg()
            res = QA._check_dialogue(wav, None, SR)
            self.assertEqual(res['status'], 'fail', f'{victim}: {res}')
            self.assertIn(victim, res['evidence']['stemError'])
        d = os.path.join(self.td, 'trunc-mix')
        _write(os.path.join(d, 'out', 'stems', 'vo.wav'), _vo())  # 没有伴奏分轨 → 伴奏取 mix − vo
        wav = _write(os.path.join(d, 'out', 'mix.wav'), H.mastered(3.0, lufs=-14.0, tp=-1.5, seed=3))
        self._truncate(wav)
        _neg()
        res = QA._check_dialogue(wav, None, SR)
        self.assertEqual(res['status'], 'fail', res)
        self.assertEqual(res['evidence']['accompanimentSource'], 'mix_minus_vo')

    def test_neg_non_tail_nan_in_fx_window_fails_masking(self):
        """P1-3：事件窗内 fx.wav 有 NaN、bed 静音，原来跳过或 +60.0 dB 假通过。"""
        music, fx, mix = _masking_signals()
        fx[240000, 0] = np.nan            # 5.0 s，落在 slash 事件窗（4.0 s 起 235 ms）之外的中段
        fx[195500, 1] = np.nan            # 约 4.07 s，事件窗内
        d = os.path.join(self.td, 'fx-nan-mid')
        wav = _masking_scene(d, music * 0.0, fx, mix)
        _write(os.path.join(d, 'out', 'stems', 'fx.wav'), fx, subtype='FLOAT')
        _neg()
        res = QA.check_masking(wav, d)
        self.assertEqual((res['id'], res['status']), ('audio.stems', 'fail'), res)
        self.assertEqual(res['evidence']['stemProblems'][0]['stem'], 'fx')
        json.dumps(res, allow_nan=False)

    def test_pos_matching_stems_pass_and_real_masking_still_fails(self):
        _pos()
        ok = self.dialogue('vo-ok', _vo(), music=_music(level=0.004))
        self.assertIsNotNone(ok)
        self.assertEqual(ok['status'], 'pass', ok)
        _pos()
        real = self.dialogue('vo-masked', _vo(), music=_music(level=0.5, band=(800.0, 4000.0)))
        self.assertEqual(real['status'], 'fail', real)
        _neg()
        clip = _vo()
        clip[30000:30100] = 1.0
        self.assertEqual(self.dialogue('vo-clip', clip)['status'], 'fail')

    def test_neg_corrupt_mismatched_and_truncated_stem_fails_masking(self):
        """③ check_masking：坏分轨不能补零后照常出结论。"""
        music, fx, mix = _masking_signals()
        _pos()
        good = QA.check_masking(_masking_scene(os.path.join(self.td, 'ok'), music, fx, mix), os.path.join(self.td, 'ok'))
        self.assertEqual((good['id'], good['status']), ('audio.masking', 'pass'), good)

        with open(_masking_scene(os.path.join(self.td, 'src'), music, fx, mix), 'rb') as f:
            raw = f.read()
        variants = {
            'junk': b'RIFFxxxxWAVEjunk' + os.urandom(4096),
            'trunc': raw[:int(len(raw) * 0.6)],
        }
        for name, blob in variants.items():
            d = os.path.join(self.td, f'bad-{name}')
            wav = _masking_scene(d, music, fx, mix)
            mp = os.path.join(d, 'out', 'stems', 'music.wav')
            os.remove(mp)
            with open(mp, 'wb') as f:
                f.write(blob)
            _neg()
            res = QA.check_masking(wav, d)
            self.assertIsNotNone(res, name)
            self.assertEqual((res['id'], res['status']), ('audio.stems', 'fail'), f'{name}: {res}')
            self.assertEqual(res['evidence']['stemProblems'][0]['stem'], 'music')

        d = os.path.join(self.td, 'bad-rate')
        music_n = len(music)
        m44 = np.zeros((int(music_n * 44100 / SR), 2))
        m44[:] = music[:len(m44)]
        wav = _masking_scene(d, music, fx, mix)
        _write(os.path.join(d, 'out', 'stems', 'music.wav'), m44, sr=44100)
        _neg()
        res = QA.check_masking(wav, d)
        self.assertEqual((res['id'], res['status']), ('audio.stems', 'fail'), res)

    def test_neg_stem_failure_reaches_report_ok_false(self):
        """坏分轨经 analyze() 汇入报告：ok=False、all_pass=False（退出码 4 的来源）。"""
        music, fx, mix = _masking_signals()
        d = os.path.join(self.td, 'report')
        wav = _masking_scene(d, music, fx, mix)
        os.remove(os.path.join(d, 'out', 'stems', 'music.wav'))
        with open(os.path.join(d, 'out', 'stems', 'music.wav'), 'wb') as f:
            f.write(b'RIFF..WAVEfmt ' + b'\xff' * 2048)
        _neg()
        r = H.run(['python', '-m', 'engine.audio.qa', '--wav', wav, '--film', d, '--json'])
        env = H.envelope(r)
        self.assertEqual(r.returncode, 4, env)
        by_id = {c['id']: c for c in env['data']['checks']}
        self.assertFalse(env['data']['ok'])
        self.assertEqual(by_id['audio.stems']['status'], 'fail')
        self.assertNotIn('audio.masking', by_id)


class SyncFailClosed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.td = H.tmpdir('sync-failclosed')
        cls.kin, cls.frames, cls.sfx = _build_synthetic_sync_scene()
        cls.kin_path = os.path.join(cls.td, 'kinematics.json')
        import json
        with open(cls.kin_path, 'w', encoding='utf-8') as f:
            json.dump(cls.kin, f)
        cls.mix = H.mastered(10.0, lufs=-14.0, tp=-1.5, seed=3)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.td, ignore_errors=True)

    def ev(self, sig, **kw):
        return SK.evaluate_sync(sig, sr=SR, kinematics=self.kin, input_track='sfx', **kw)

    def test_neg_silence_nan_inf_and_low_confidence_fail(self):
        """④ 全零静音 / NaN / ±Inf / 无瞬态特征的白噪声。"""
        _neg()
        sil = self.ev(np.zeros_like(self.sfx))
        self.assertEqual((sil['status'], sil['ok'], sil['valid']), ('fail', False, False))
        for bad in (np.nan, np.inf, -np.inf):
            x = self.sfx.copy()
            x[1234] = bad
            _neg()
            with self.assertRaises(ValueError) as cm:
                self.ev(x)
            self.assertIn('non-finite audio sample', str(cm.exception))
        x = self.sfx.copy()
        x[-1] = np.nan
        _neg()
        with self.assertRaises(ValueError):
            SK.evaluate_sync(x, sr=SR, motion=SK.video_motion_curves(self.frames)[0], fps=24.0)
        _neg()
        low = self.ev(np.random.default_rng(1).standard_normal(len(self.sfx)) * 0.1)
        self.assertEqual((low['status'], low['ok']), ('fail', False), low)

    def test_pos_stereo_input_matches_mono(self):
        """立体声 (N, 2) 与同内容的单声道 (N,) 必须得到同一 onset flux 与同一偏移（Codex P2：展平会交错左右声道）。"""
        _pos()
        stereo = np.column_stack([self.sfx, self.sfx])
        self.assertTrue(np.allclose(SK.onset_flux(stereo, SR, fps=24.0), SK.onset_flux(self.sfx, SR, fps=24.0)))
        a = self.ev(self.sfx)
        _pos()
        b = self.ev(stereo)
        self.assertEqual((a['offset_frames'], a['status'], b['status']), (b['offset_frames'], 'pass', 'pass'), (a, b))
        _neg()
        self.assertEqual(self.ev(_shift_audio(stereo, 3.0))['status'], 'fail')

    def test_neg_600ms_desync_outside_search_window_fails(self):
        """⑤ +600 ms = 14.4 帧，远在 0.35 s（8.4 帧）搜索窗外。"""
        for frames in (14.4, -14.4):
            _neg()
            res = self.ev(_shift_audio(self.sfx, frames))
            self.assertEqual(res['status'], 'fail', f'{frames}f: {res}')
            self.assertFalse(res['ok'])
            self.assertGreaterEqual(abs(res['offset_ms']), 500.0, res)

    def test_pos_in_sync_and_small_drift_unchanged(self):
        _pos()
        ok = self.ev(self.sfx)
        self.assertEqual((ok['status'], ok['ok']), ('pass', True), ok)
        _pos()
        for k in (1, -1):
            res = self.ev(_shift_audio(self.sfx, k))
            self.assertNotEqual(res['status'], 'fail', res)
            self.assertLess(abs(res['offset_frames'] - k), 1.0, res)

    def test_neg_silent_track_through_qa_check_sync_is_hard_fail(self):
        _neg()
        wav = _write(os.path.join(self.td, 'out', 'mix.wav'), np.zeros_like(self.mix))
        chk = QA.check_sync(wav, kinematics=self.kin_path, sync_fps_mode='24fps', fps=24.0)
        self.assertEqual((chk['id'], chk['status'], chk['severity']), ('audio.sync', 'fail', 'hard'), chk)
        _neg()
        nan_mix = self.mix.copy()
        nan_mix[5000, 0] = np.nan
        wav = _write(os.path.join(self.td, 'out', 'nan.wav'), nan_mix, subtype='FLOAT')
        with self.assertRaises(Exception) as cm:
            QA.check_sync(wav, kinematics=self.kin_path, fps=24.0)
        self.assertEqual(getattr(cm.exception, 'code', None) or getattr(cm.exception, 'err', None), 'contract.sync-input')

    def test_probe_video_fps_never_falls_back_to_24(self):
        """⑥ 不存在 / 非视频 / ffprobe 缺失都抛错，不静默返回 24.0。"""
        _neg()
        with self.assertRaises((RuntimeError, FileNotFoundError)):
            SK._probe_video_fps('/nonexistent.mp4')
        junk = os.path.join(self.td, 'junk.mp4')
        with open(junk, 'wb') as f:
            f.write(b'not a video at all' * 64)
        _neg()
        with self.assertRaises(RuntimeError) as cm:
            SK._probe_video_fps(junk)
        self.assertIn('junk.mp4', str(cm.exception))
        real = SK._env.ffprobe
        SK._env.ffprobe = lambda *a, **k: ''
        try:
            _neg()
            with self.assertRaises(RuntimeError):
                SK._probe_video_fps(junk)
        finally:
            SK._env.ffprobe = real
        ff = SK._resolve_bin(SK._env.ffmpeg())
        if not ff:
            self.skipTest('无 ffmpeg，正例跳过')
        mp4 = os.path.join(self.td, 'c30.mp4')
        subprocess.run([ff, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=30', '-pix_fmt', 'yuv420p', mp4], check=True)
        _pos()
        self.assertAlmostEqual(SK._probe_video_fps(mp4), 30.0, places=3)


def tearDownModule():
    print(f'\npos_cases={POS_CASES} neg_cases={NEG_CASES}')
    if POS_CASES == 0 or NEG_CASES == 0:
        raise AssertionError('ZERO-SAMPLE DENOMINATOR：正负测分母不能为 0')


if __name__ == '__main__':
    unittest.main(verbosity=2)
