# -*- coding: utf-8 -*-
"""engine/audio 的回归测试（只用合成信号和临时文件，不需要采样库）。

用法（仓库根）：python -m unittest engine.audio.test_audio
需要 numpy / scipy / soundfile / soxr；示波图那几条要 pillow；用到 ffmpeg 的几条在找不到 ffmpeg 时跳过。
"""
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import warnings
from unittest import mock

import numpy as np

from engine.audio import dsp, meter, mixing, sampler, scope, stream
from engine.audio.dsp import SR, N, undb, tp_limit

HAS_FFMPEG = shutil.which('ffmpeg') is not None


def _noise(sec, seed):
    return np.random.default_rng(seed).standard_normal((N(sec), 2))


def _block_lufs(x):
    """K 加权后整段的均方响度（不门限），用来把测试信号校准到指定 LUFS"""
    k = meter.kweight(x)
    return -0.691 + 10 * np.log10(np.sum(np.mean(k ** 2, axis=0)))


def _at_lufs(x, lufs):
    return x * undb(lufs - _block_lufs(x))


def _ref_integrated(st):
    """BS.1770-4 参考实现：400 ms 块、75% 重叠，块要同时高于 −70 绝对门限与相对门限"""
    k = meter.kweight(st)
    p = np.sum(k ** 2, axis=1)
    W, H = N(0.4), N(0.1)
    z = np.array([p[s:s + W].mean() for s in range(0, len(p) - W + 1, H)])
    lz = -0.691 + 10 * np.log10(z + 1e-12)
    za = z[lz > -70]
    rel = -0.691 + 10 * np.log10(za.mean()) - 10
    return -0.691 + 10 * np.log10(z[(lz > -70) & (lz > rel)].mean())


class TestIntegratedGate(unittest.TestCase):
    """R53：相对门限之外还要同时满足 −70 绝对门限"""

    def test_weak_signal_uses_both_gates(self):
        x = np.concatenate([_at_lufs(_noise(2, 1), -64.0), _at_lufs(_noise(8, 2), -72.0)])
        got, ref = meter.integrated(x), _ref_integrated(x)
        self.assertAlmostEqual(ref, -64.28, delta=0.05)
        self.assertAlmostEqual(got, ref, delta=0.01, msg=f'integrated={got:.2f}，BS.1770-4 应为 {ref:.2f}')

    def test_normal_levels_unchanged(self):
        x = np.concatenate([_at_lufs(_noise(4, 3), -20.0), _at_lufs(_noise(6, 4), -28.0)])
        self.assertAlmostEqual(meter.integrated(x), _ref_integrated(x), delta=0.01)

    def test_silence_is_minus_inf(self):
        self.assertEqual(meter.integrated(np.zeros((N(2), 2))), -np.inf)


class TestMatchLevel(unittest.TestCase):
    """R48：测量区间里没有信号时给出看得懂的 ValueError，不再算出 ±inf 增益、把总线变成 NaN"""

    def test_win_on_silence_raises(self):
        st = np.zeros((N(3), 2))
        st[N(2.5):] = _noise(0.5, 5)[:N(3) - N(2.5)] * 0.1          # 信号在 2.5 s 之后，测量区间 0.5–2.0 s 是静音
        with self.assertRaisesRegex(ValueError, '没有可测的信号'):
            mixing.match_level(st, -30.0, 'win', 0.5, 2.0)

    def test_win_too_short_raises(self):
        with self.assertRaisesRegex(ValueError, '短于 0.4 s'):
            mixing.match_level(_noise(2, 6) * 0.1, -30.0, 'win', 1.0, 1.3)

    def test_mom_without_full_window_raises(self):
        with self.assertRaisesRegex(ValueError, '0.4 s'):
            mixing.match_level(_noise(0.3, 7) * 0.1, -30.0, 'mom')

    def test_peak_on_zeros_raises(self):
        with self.assertRaisesRegex(ValueError, '全是 0'):
            mixing.match_level(np.zeros((N(1), 2)), -17.0, 'peak')

    def test_normal_case_unchanged(self):
        st = _noise(2, 8) * 0.1
        out, cur, g = mixing.match_level(st, -30.0, 'win', 0.2, 1.8)
        self.assertTrue(np.isfinite(out).all())
        self.assertAlmostEqual(meter.integrated(out[N(0.2):N(1.8)]), -30.0, delta=0.01)
        self.assertAlmostEqual(g, -30.0 - cur, places=12)


class TestLoudnessTo(unittest.TestCase):
    """R54：返回的总增益就是作用在返回音频上的那一个；不收敛给 RuntimeWarning；iters < 1 报错。R48：静音输入报错"""

    def _sine(self, amp=0.5, sec=4.0):
        t = np.arange(N(sec)) / SR
        return np.stack([amp * np.sin(2 * np.pi * 220 * t)] * 2, 1)

    def test_returned_gain_matches_applied_when_not_converged(self):
        mix = self._sine()
        with self.assertWarns(RuntimeWarning):
            lim, g, gr = mixing.loudness_to(mix, -2.0, -1.7)         # 正弦被限制器钉死，−2 LUFS 达不到
        lim2, _ = tp_limit(mix * undb(g), -1.7, look=0.005, rel=0.12)
        self.assertTrue(np.array_equal(lim, lim2), '返回的 g 和实际作用在 lim 上的增益不一致')

    def test_converged_case(self):
        mix = _noise(4, 9) * 0.05
        with warnings.catch_warnings():
            warnings.simplefilter('error')
            lim, g, gr = mixing.loudness_to(mix, -20.0, -1.0)
        self.assertLess(abs(meter.integrated(lim) + 20.0), 0.03)
        self.assertTrue(np.array_equal(lim, tp_limit(mix * undb(g), -1.0, look=0.005, rel=0.12)[0]))

    def test_iters_zero_raises(self):
        with self.assertRaises(ValueError):
            mixing.loudness_to(_noise(2, 10) * 0.1, -14.0, -1.7, iters=0)

    def test_silence_raises(self):
        with self.assertRaisesRegex(ValueError, '没有可测的信号'):
            mixing.loudness_to(np.zeros((N(2), 2)), -14.0, -1.7)


class TestSamplerVelocity(unittest.TestCase):
    """R46：音名 F2/F3/F4 小写后是 f2…，不能被当成力度记号 f（forte）"""

    LIB = {
        'vsco2ce/Strings/Cello Section/susvib': ['susvib_A2_v1_1', 'susvib_A2_v3_1', 'susvib_F2_v1_1', 'susvib_F2_v3_1',
                                                'susvib_F4_v1_1', 'susvib_F4_v3_1', 'susvib_D4_v1_1', 'susvib_D4_v3_1'],
        'vsco2ce/Strings/Viola Section/susvib': ['ViolaEns_susvib_F3_v1_1', 'ViolaEns_susvib_F3_v2_1', 'ViolaEns_susvib_A3_v2_1'],
        'vcsl/Chordophones/Composite Chordophones/Concert Harp': ['KSHarp_A2_f1', 'KSHarp_A2_mf1', 'KSHarp_F4_f1', 'KSHarp_F4_mf1'],
    }

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='beiming-samples-')
        for rel, names in self.LIB.items():
            os.makedirs(os.path.join(self.tmp, rel))
            for n in names:
                open(os.path.join(self.tmp, rel, n + '.flac'), 'wb').close()     # _zones 只看文件名
        self._root, self._cache = sampler.ROOT, dict(sampler._cache)
        sampler.ROOT = self.tmp
        sampler._cache.clear()

    def tearDown(self):
        sampler.ROOT = self._root
        sampler._cache.clear()
        sampler._cache.update(self._cache)
        shutil.rmtree(self.tmp)

    def test_parse_stem(self):
        self.assertEqual(sampler._parse_stem('KSHarp_F4_mf1'), ('F4', 6.0))
        self.assertEqual(sampler._parse_stem('KSHarp_F4_f1'), ('F4', 7.5))
        self.assertEqual(sampler._parse_stem('KSHarp_A2_f1'), ('A2', 7.5))
        self.assertEqual(sampler._parse_stem('ViolaEns_susvib_F3_v1_1'), ('F3', 1))
        self.assertEqual(sampler._parse_stem('susvib_F4_v3_1'), ('F4', 3))
        self.assertEqual(sampler._parse_stem('susvib_F#4_v3_1'), ('F#4', 3))

    def zones(self, inst):
        return {os.path.basename(z['file'])[:-5]: z['vel'] for z in sampler._zones(inst)}

    def test_cello_layers(self):
        v = self.zones('cellos')
        for n in ['A2', 'F2', 'F4', 'D4']:
            self.assertEqual(v[f'susvib_{n}_v1_1'], 0.0, n)
            self.assertEqual(v[f'susvib_{n}_v3_1'], 1.0, n)

    def test_viola_layers(self):
        v = self.zones('violas')
        self.assertEqual(v['ViolaEns_susvib_F3_v1_1'], 0.0)
        self.assertEqual(v['ViolaEns_susvib_F3_v2_1'], 1.0)

    def test_harp_f_above_mf(self):
        v = self.zones('harp')
        self.assertEqual(v['KSHarp_F4_mf1'], 0.0)
        self.assertEqual(v['KSHarp_F4_f1'], 1.0)
        self.assertEqual(v['KSHarp_A2_mf1'], 0.0)
        self.assertEqual(v['KSHarp_A2_f1'], 1.0)

    def test_pick_soft_layer_for_low_velocity(self):
        z = sampler._zones('cellos')
        soft, loud = sampler._pick(z, sampler.midi('F2'), 0.3), sampler._pick(z, sampler.midi('F2'), 0.85)
        self.assertTrue(soft['file'].endswith('susvib_F2_v1_1.flac'), soft['file'])
        self.assertTrue(loud['file'].endswith('susvib_F2_v3_1.flac'), loud['file'])


def _write_tone(path, sec=3.0):
    import soundfile as sf
    t = np.arange(N(sec)) / SR
    sf.write(path, np.stack([0.2 * np.sin(2 * np.pi * 440 * t)] * 2, 1), SR, subtype='PCM_24')


@unittest.skipUnless(HAS_FFMPEG, '没有 ffmpeg')
class TestFfmpegMeasurement(unittest.TestCase):
    """R57：ffmpeg 输出按 UTF-8 解码（Windows 英文区域 cp1252 下中文路径不再崩），ffmpeg 失败时报出它自己的错误"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='beiming-ff-')
        self.dir = os.path.join(self.tmp, '桌面', '北冥 引擎', 'out')
        os.makedirs(self.dir)
        self.wav = os.path.join(self.dir, 'mix.wav')
        _write_tone(self.wav)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def test_chinese_path_under_cp1252_locale(self):
        real = subprocess.run

        def windows_cp1252(args, **kw):
            # 模拟 Windows 英文区域：text=True 而没给 encoding 时，按 cp1252 严格解码（与 subprocess 在那里的行为一致）
            enc, err = kw.pop('encoding', None), kw.pop('errors', None) or 'strict'
            text = kw.pop('text', False) or kw.pop('universal_newlines', False) or enc is not None
            r = real(args, **kw)
            if text:
                enc = enc or 'cp1252'
                r.stdout = r.stdout.decode(enc, err) if r.stdout is not None else None
                r.stderr = r.stderr.decode(enc, err) if r.stderr is not None else None
            return r

        with mock.patch.object(meter.subprocess, 'run', windows_cp1252):
            e = meter.ebur128(self.wav)
        self.assertLess(abs(e['I_LUFS'] - meter.integrated(np.stack([0.2 * np.sin(2 * np.pi * 440 * np.arange(N(3.0)) / SR)] * 2, 1))), 0.15)

    def test_missing_file_reports_ffmpeg_error(self):
        with self.assertRaisesRegex(RuntimeError, 'ffmpeg'):
            meter.ebur128(os.path.join(self.dir, 'nope.wav'))
        with self.assertRaisesRegex(RuntimeError, 'ffmpeg'):
            meter.loudnorm_linear(os.path.join(self.dir, 'nope.wav'))


class TestFfmpegInputFormat(unittest.TestCase):
    """只有本程序自己写的 WAV 才写明 -f wav；外部给的音频（有的别种格式也用 RIFF/WAVE 文件头，例如 G.729 录音）交给 FFmpeg 自动识别"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='beiming-ff-fmt-')
        self.act = os.path.join(self.tmp, 'voice.act')
        head = bytearray(44)
        head[0:16] = b'RIFFxxxxWAVEfmt '
        head[20:22] = (0x0133).to_bytes(2, 'little')
        with open(self.act, 'wb') as f:
            f.write(bytes(head))

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def _args(self, **kw):
        seen = []

        def fake_run(args, **_):
            seen.append(list(args))
            return subprocess.CompletedProcess(args, 0, '', 'Summary:\n I: -20.0 LUFS\n LRA: 1.0 LU\n LRA low: -21.0 LUFS\n'
                                                            ' LRA high: -19.0 LUFS\n Peak: -3.0 dBFS\n')
        with mock.patch.object(meter, '_run', fake_run):
            meter.ebur128(self.act, **kw)
        return seen[0]

    def test_external_input_is_probed_by_ffmpeg(self):
        args = self._args()
        self.assertNotIn('-f', args[:args.index('-i')])

    def test_own_wav_names_the_format(self):
        args = self._args(own_wav=True)
        i = args.index('-i')
        self.assertEqual(args[i - 2:i + 2], ['-f', 'wav', '-i', self.act])


class TestScopeFont(unittest.TestCase):
    """R58：没有中文字体、Pillow 又早于 10.1（load_default 不收字号）时不崩；BEIMING_CJK_FONT 能指定字体"""

    def test_fallback_without_size_parameter(self):
        from PIL import ImageFont
        def old_load_default():          # Pillow 10.0.x 的签名
            return 'default-font'
        with mock.patch.object(scope, 'FONT_CANDS', []), mock.patch.dict(os.environ, {'BEIMING_CJK_FONT': ''}), \
                mock.patch.object(ImageFont, 'load_default', old_load_default), \
                mock.patch.object(scope, '_WARNED', [1], create=True):
            self.assertEqual(scope.font(24), 'default-font')

    def test_env_font(self):
        cand = next((p for p in ['/System/Library/Fonts/STHeiti Medium.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc',
                                 'C:/Windows/Fonts/msyh.ttc', '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc']
                     if os.path.exists(p)), None)
        if cand is None:
            self.skipTest('本机没有可用的中文字体文件')
        with mock.patch.object(scope, 'FONT_CANDS', []), mock.patch.dict(os.environ, {'BEIMING_CJK_FONT': cand}):
            self.assertEqual(scope.font(24).path, cand)


# ———— 去 numba 核的标量参考（纯 Python 逐项，运算顺序与原 numba 版一致） ————

def _ref_svf(x, fc, q, mode, sr):
    y, ic1, ic2 = [], 0.0, 0.0
    for i in range(len(x)):
        f = max(min(float(fc[i]), 0.45 * sr), 5.0)
        g = math.tan(math.pi * f / sr)
        k = 1.0 / float(q[i])
        a1 = 1.0 / (1.0 + g * (g + k)); a2 = g * a1; a3 = g * a2
        v3 = float(x[i]) - ic2
        v1 = a1 * ic1 + a2 * v3
        v2 = ic2 + a2 * ic1 + a3 * v3
        ic1, ic2 = 2.0 * v1 - ic1, 2.0 * v2 - ic2
        y.append(v2 if mode == 0 else k * v1 if mode == 1 else float(x[i]) - k * v1 - v2)
    return np.asarray(y, dtype=float)


def _ref_hermite(x, d):
    n = len(x); y = np.zeros(n)
    for i in range(n):
        p = i - d
        if p < 0.0 or p >= n:
            continue
        if p >= n - 1:
            y[i] = x[n - 1]; continue
        k = int(math.floor(p)); f = p - k
        x0, x1 = x[max(k - 1, 0)], x[k]
        x2, x3 = x[min(k + 1, n - 1)], x[min(k + 2, n - 1)]
        c1 = 0.5 * (x2 - x0)
        c2 = x0 - 2.5 * x1 + 2.0 * x2 - 0.5 * x3
        c3 = 0.5 * (x3 - x0) + 1.5 * (x1 - x2)
        y[i] = ((c3 * f + c2) * f + c1) * f + x1
    return y


def _ref_follow(x, att, rel):
    e, y = 0.0, []
    for v in x:
        c = att if v > e else rel
        e = c * e + (1 - c) * float(v)
        y.append(e)
    return np.asarray(y, dtype=float)


def _ref_release(g, a, v0=1.0):
    v, y = v0, []
    for gi in g:
        v = float(gi) if gi < v else a * v + (1 - a) * float(gi)
        y.append(v)
    return np.asarray(y, dtype=float), v


def _ref_raw(lvl, thr, slope, knee):
    over = lvl - thr
    if knee > 1e-6:
        if over <= -knee / 2:
            return 0.0
        if over >= knee / 2:
            return slope * over
        d = over + knee / 2
        return slope * d * d * (1.0 / (2.0 * knee))
    return slope * over if over > 0.0 else 0.0


class TestPilLazyImport(unittest.TestCase):
    """击杀 M2 变异（scope 顶层 import PIL 回潮）必红：核心模块导入不触发 Pillow；屏蔽 PIL 时绘图入口抛清晰 ImportError"""
    ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

    def _py(self, code):
        r = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True, cwd=self.ROOT, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr[-1200:])

    def test_core_imports_do_not_load_pil(self):
        self._py('import sys\n'
                 'from engine.audio import dsp, stream, mixing, meter, scope\n'
                 "assert 'PIL' not in sys.modules, [m for m in sys.modules if m.startswith('PIL')]\n")

    def test_drawing_entry_without_pil_raises_clear_importerror(self):
        self._py('import sys\n'
                 'class NoPIL:\n'
                 '    def find_spec(self, name, path=None, target=None):\n'
                 "        if name == 'PIL' or name.startswith('PIL.'): raise ImportError('PIL blocked')\n"
                 'sys.meta_path.insert(0, NoPIL())\n'
                 'import numpy as np\n'
                 'from engine.audio import scope\n'
                 "assert 'PIL' not in sys.modules\n"
                 'try:\n'
                 '    scope.waveform(np.zeros((4800, 2)), 0.0, 0.1, 64, 32)\n'
                 'except ImportError as e:\n'
                 "    assert 'Pillow' in str(e), str(e)\n"
                 'else:\n'
                 "    raise AssertionError('缺 Pillow 时绘图入口没有抛 ImportError')\n")


class TestNumbaFreeKernels(unittest.TestCase):
    """去 numba 的 8 个数值核与标量参考一致（<= 1e-13）：n=0/1、_delay_line 边界、Hermite c1 斜率（M3 变异 c1=0 必红）、
    knee_db=0、非零初态分块接缝都在断言里"""

    def close(self, a, b, msg=''):
        np.testing.assert_allclose(np.asarray(a, dtype=float), np.asarray(b, dtype=float), rtol=1e-13, atol=1e-13, err_msg=msg)

    def test_svf_matches_scalar_reference(self):
        r = np.random.default_rng(7)
        x = r.normal(size=257)
        fc = np.clip(r.normal(1200, 900, 257), 1.0, 30000.0)   # 含 <5 与 >0.45*SR 的越界值，考钳位
        q = r.uniform(0.3, 2.0, 257)
        for mode, name in ((0, 'lp'), (1, 'bp'), (2, 'hp')):
            self.close(dsp.svf(x, fc, q, name), _ref_svf(x, fc, q, mode, float(SR)), name)
        for n in (0, 1):
            self.close(dsp.svf(x[:n], 1000.0), _ref_svf(x[:n], np.full(n, 1000.0), np.full(n, 0.707), 1, float(SR)), f'n={n}')

    def test_delay_line_ramp_kills_c1_mutation(self):
        # 线性斜坡上 Hermite 应精确重建线性函数（c2=c3=0，斜率全由 c1 承担）；c1 置 0 退化成阶梯，这条必红
        x = np.arange(200) * 0.1
        y = dsp._delay_line(x, 2.3)
        want = (np.arange(200) - 2.3) * 0.1
        self.close(y[:3], np.zeros(3))
        self.close(y[4:], want[4:], 'Hermite c1 斜率')   # i=3（k=0）的 x0 被钳位到 x[0]，属边界行为，由参考对照测试覆盖

    def test_delay_line_boundaries_and_reference(self):
        x = np.random.default_rng(11).normal(size=64)
        for d in (0.0, 0.5, 3.25, 63.5, 64.0, 70.0):
            self.close(dsp._delay_line(x, d), _ref_hermite(x, d), f'delay={d}')
        self.close(dsp._delay_line(np.array([0.7]), 0.0), [0.7])          # n=1
        self.assertEqual(dsp._delay_line(np.zeros(0), 1.5).shape, (0,))   # n=0

    def test_follow_release_match_reference(self):
        r = np.random.default_rng(3)
        p = np.abs(r.normal(size=300)) * 0.5
        att, rel = np.exp(-1 / (0.012 * SR)), np.exp(-1 / (0.18 * SR))    # np.float64 标量：考入口 float 强转
        self.close(dsp._follow(p, att, rel), _ref_follow(p, float(att), float(rel)))
        g = r.uniform(0.2, 1.0, 300)
        a = np.exp(-1 / (0.1 * SR))
        self.close(dsp._release(g, a), _ref_release(g, float(a))[0])
        y, v = stream._release_from(g, a, 0.6)
        ref, rv = _ref_release(g, float(a), 0.6)
        self.close(y, ref); self.assertAlmostEqual(v, rv, delta=1e-13)
        self.assertEqual(dsp._follow(np.zeros(0), att, rel).shape, (0,))
        self.close(dsp._follow(p[:1], att, rel), _ref_follow(p[:1], float(att), float(rel)))
        self.close(dsp._release(g[:1], a), _ref_release(g[:1], float(a))[0])

    def test_det_pow_chunk_seams_nonzero_state(self):
        sc = np.abs(np.random.default_rng(5).normal(size=500)) * 0.3
        a_det = float(np.exp(-1 / (0.004 * SR)))
        ref, st = [], 0.02
        for v in sc:
            st = a_det * st + (1 - a_det) * float(v)
            ref.append(st)
        y1, s1 = stream._det_pow_chunk(sc[:200], a_det, 0.02)
        y2, s2 = stream._det_pow_chunk(sc[200:], a_det, s1)
        self.close(np.concatenate([y1, y2]), ref, '非零初态分块接缝')
        self.assertAlmostEqual(s2, ref[-1], delta=1e-13)
        e, s0 = stream._det_pow_chunk(np.zeros(0), a_det, 0.7)
        self.assertEqual((e.shape, s0), ((0,), 0.7))

    def test_glue_env_chunk_reference_knee_and_seams(self):
        sc = np.abs(np.random.default_rng(9).normal(size=400)) * 0.4
        a_det = float(np.exp(-1 / (0.004 * SR)))
        a_att = float(np.exp(-1 / (0.010 * SR)))
        a_rel = float(np.exp(-1 / (0.25 * SR)))
        for knee in (6.0, 0.0):
            det, env, ref = 0.03, 1.5, []
            for v in sc:
                det = a_det * det + (1 - a_det) * float(v)
                raw = _ref_raw(10.0 * math.log10(det + 1e-24), -20.0, 0.5, knee)
                env = a_att * env + (1 - a_att) * raw if raw > env else a_rel * env + (1 - a_rel) * raw
                ref.append(min(env, 4.0))
            g1, d1, e1 = stream._glue_env_chunk(sc[:150], -20.0, 0.5, knee, 4.0, a_det, a_att, a_rel, 0.03, 1.5)
            g2, d2, e2 = stream._glue_env_chunk(sc[150:], -20.0, 0.5, knee, 4.0, a_det, a_att, a_rel, d1, e1)
            self.close(np.concatenate([g1, g2]), ref, f'knee={knee} 非零初态分块接缝')
            self.assertAlmostEqual(e2, env, delta=1e-13)
        g0, d0, e0 = stream._glue_env_chunk(np.zeros(0), -20.0, 0.5, 6.0, 4.0, a_det, a_att, a_rel, 0.9, 2.0)
        self.assertEqual((g0.shape, d0, e0), ((0,), 0.9, 2.0))

    def test_max_gr_from_lvl_reference(self):
        lvl = np.random.default_rng(13).uniform(-40.0, 0.0, 600)
        a_att, a_rel = 0.9, 0.995
        for knee in (6.0, 0.0):
            env, mx = 0.0, 0.0
            for l in lvl:
                raw = _ref_raw(float(l), -18.0, 0.6, knee)
                env = a_att * env + (1 - a_att) * raw if raw > env else a_rel * env + (1 - a_rel) * raw
                mx = max(mx, env)
            self.assertAlmostEqual(stream._max_gr_from_lvl(lvl, -18.0, 0.6, knee, a_att, a_rel), mx, delta=1e-13)
        self.assertEqual(stream._max_gr_from_lvl(np.zeros(0), -18.0, 0.6, 6.0, a_att, a_rel), 0.0)


if __name__ == '__main__':
    unittest.main()
