# -*- coding: utf-8 -*-
"""长片音频 engine/audio/stream.py：分块的测量与母带与整段算法一致，float32 稀疏总线的误差在 1e-7 量级，内存随片长近似不涨。

  · 分块积分响度 / 真峰值 = meter 的整段计算（差 < 1e-9）；块大小随便切（7.3 秒、1 秒、不整除）结果都一样；
  · 分块限制器 = dsp.tp_limit（逐样本差 < 1e-10，实测约 1e-12：分块只改变均值滤波的求和顺序）；分块 loudness_to = mixing.loudness_to（总增益差 < 1e-6 dB，样本差 < 1e-9）；
    释放尾巴 v < 1.0 的状态跨块带过瞬时增益恒为 1.0 的安静平台，平台段照常与整段一致；
  · 流式粘合压缩 = mixing.bus_glue_compress：侧链混进 NaN 时两边同解（NaN 自坏样本起传到结尾，不被当成零衰减）；
  · Bus.place（float64 总线）与 mixing.at 逐样本相同；float32 总线与 float64 的差 ≤ 1e-7（说明：float32 有 24 位尾数，
    满幅附近一个最低位约 6e-8，比 24 bit PCM 的量化步长 1.2e-7 还小）；
  · bed 长底层确定（同种子同结果），交叉处总功率不塌（等功率交叉，白噪声底层的交叉段与两侧差 < 0.5 dB）；
  · 内存：tests/audio/longmix_probe.py 合成整条混音（三层底层、几百个音效、旁白让路、分块母带、写盘），60 秒与 180 秒两次的峰值
    内存差按秒算的斜率 × 600 秒加上 180 秒的读数要 < 1.5 GB；设 BEIMING_TEST_SLOW=1 时另外真跑 600 秒（约 30 秒、临时写约 0.9 GB）。
"""
import contextlib
import io
import json
import os
import shutil
import unittest

import numpy as np

import _audiotest as H
from engine.audio import dsp, meter as M, mixing, stream as S

GB = 1024.0


def probe(seconds):
    td = H.tmpdir('longmix')
    try:
        r = H.run(['python', os.path.join(H.HERE, 'longmix_probe.py'), td, str(seconds)], timeout=1800)
        if r.returncode != 0:
            raise AssertionError(f'longmix_probe 退出码 {r.returncode}：{r.stderr[-1500:]}')
        return json.loads(r.stdout.strip().splitlines()[-1])
    finally:
        shutil.rmtree(td, ignore_errors=True)


class Equivalence(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.x = H.music_like(25.3, seed=11) * 0.4

    def test_loudness_and_true_peak_in_any_chunking(self):
        whole_i, whole_tp = M.integrated(self.x), M.true_peak(self.x)
        for size in (H.N(7.3), H.N(1.0), 12345):
            L, tp = S.Loudness(), S.TruePeak(4)
            for a in range(0, len(self.x), size):
                L.feed(self.x[a:a + size])
                tp.feed(self.x[a:a + size])
            tp.finish()
            self.assertAlmostEqual(L.integrated(), whole_i, delta=1e-9, msg=f'块 {size}')
            self.assertAlmostEqual(tp.value, whole_tp, delta=1e-12, msg=f'块 {size}')
        m = S.measure(self.x, chunk_s=3.7)
        self.assertAlmostEqual(m['integrated'], whole_i, delta=1e-9)

    def test_limiter_matches_tp_limit(self):
        hot = self.x * 4.0
        ref, _ = dsp.tp_limit(hot.copy(), -1.0, look=0.004, rel=0.10)
        y = hot.copy()
        S.limit(y, -1.0, look=0.004, rel=0.10, chunk_s=3.3)
        self.assertLess(float(np.abs(y - ref).max()), 1e-10)      # 分块只改变均值滤波的求和顺序（实测约 1e-12）

    def test_loudness_to_says_when_the_loudest_hit_is_pushed_back(self):
        """整段很轻、只有一下很响：定响度会把那一下压回去一大截，两种混音写法都要说一声；平稳的声音不出声。"""
        SR = dsp.SR
        n = SR * 4
        quiet = 0.01 * np.random.default_rng(1).standard_normal((n, 2))
        quiet[2 * SR:2 * SR + 2400] += 0.9 * np.exp(-np.arange(2400) / 400.0)[:, None]
        even = 0.2 * np.sin(2 * np.pi * 300 * np.arange(n) / SR)[:, None] * np.ones((1, 2))
        for name, to in (('mixing', mixing.loudness_to), ('stream', S.loudness_to)):
            said = []
            for x in (quiet, even):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    to(x.copy(), -14.0, -1.5)
                said.append(err.getvalue())
            self.assertRegex(said[0], r'\[提醒\] .*被压回 \d+\.\d dB', name)
            self.assertEqual(said[1], '', name)

    def test_limiter_release_state_carries_over_quiet_plateaus(self):
        """稀疏响声之间的安静平台（瞬时增益恒为 1.0）：释放尾巴 v < 1.0 跨块带过去，平台段从这份状态继续释放，
        与整段 tp_limit 逐样本一致；块长取非整数倍，让块边界落进平台里"""
        x = H.music_like(7.9, seed=5) * 0.05                   # 底噪远低于上限：响声之外瞬时增益恒为 1.0
        t = np.arange(H.N(0.004)) / H.SR
        click = 1.6 * np.sin(2 * np.pi * 3100.0 * t) * np.exp(-t / 0.0008)
        for t0 in (0.5, 2.3, 4.1, 5.9):
            s = H.N(t0)
            x[s:s + len(click)] += click[:, None]
        pk = S.peak_envelope(x, 4)
        ref, g_ref = dsp.tp_limit(x.copy(), -1.0, look=0.004, rel=0.10)
        for chunk_s in (0.6, 1.7, 3.3):
            a = H.N(chunk_s)
            self.assertEqual(min(1.0, dsp.undb(-1.0) / pk[a]), 1.0, f'块长 {chunk_s}：第一个块边界落在瞬时增益为 1.0 的平台上')
            self.assertLess(g_ref[a], 1.0, f'块长 {chunk_s}：第一个块边界上包络还在释放中（v < 1.0）')
            y = x.copy()
            S.limit(y, -1.0, look=0.004, rel=0.10, chunk_s=chunk_s)
            self.assertLess(float(np.abs(y - ref).max()), 1e-10, f'块长 {chunk_s}')

    def test_release_from_resumes_on_exact_unit_plateaus(self):
        """_release_from 直调：瞬时增益恰为 1.0 的平台段（不经均值滤波，没有 ±1 ULP 舍入）从传入的释放状态继续释放，
        闭式解 1 − a^(j+1)·(1 − v)；下陷把状态压到 0.4 之后的尾段平台、开头的前导平台、全程平台各接各的状态"""
        a = float(np.exp(-1.0 / (0.10 * H.SR)))
        j = np.arange(1500)
        y, v = S._release_from(np.concatenate([np.ones(700), [0.5, 0.4], np.ones(1500)]), a, 0.9)
        self.assertLess(float(np.abs(y[:700] - (1.0 - 0.1 * a ** (j[:700] + 1))).max()), 1e-12, '前导平台')
        self.assertEqual(y[700:702].tolist(), [0.5, 0.4])
        self.assertLess(float(np.abs(y[702:] - (1.0 - 0.6 * a ** (j + 1))).max()), 1e-12, '下陷后的尾段平台')
        self.assertLess(abs(v - (1.0 - 0.6 * a ** 1500)), 1e-12, '尾段末尾交回的状态')
        y, _ = S._release_from(np.ones(300), a, 0.9)
        self.assertLess(float(np.abs(y - (1.0 - 0.1 * a ** (j[:300] + 1))).max()), 1e-12, '全程平台')

    def test_bus_glue_nan_sidechain_matches_whole_segment(self):
        """侧链混进 NaN：流式粘合压缩与整段算法同解——自第一个坏样本起衰减量是 NaN、一路传到结尾，
        不被向量化快路当成零衰减放行成"没压缩"；坏样本之前照常，块长不影响结果"""
        kw = dict(threshold_db=-18.0, ratio=2.0, sc_hpf_hz=110.0)
        x = H.music_like(9.1, seed=23) * 0.01                # 整段低于门限：没有坏样本时衰减量恒为 0
        k = H.N(5.0)
        x[k, 0] = np.nan
        ref, gr_ref = mixing.bus_glue_compress(x.copy(), **kw)
        self.assertTrue(np.isfinite(gr_ref[:k]).all() and np.isnan(gr_ref[k:]).all(), '整段参考：NaN 自坏样本起传到结尾')
        for chunk_s in (1.3, 2.7, 10.0):
            y, gr = S.bus_glue_compress(x.copy(), chunk_s=chunk_s, **kw)
            self.assertTrue(np.array_equal(np.isnan(gr), np.isnan(gr_ref)), f'块长 {chunk_s}：衰减量的 NaN 位置')
            self.assertTrue(np.array_equal(np.isnan(y), np.isnan(ref)), f'块长 {chunk_s}：样本的 NaN 位置')
            self.assertLess(float(np.abs(gr[:k] - gr_ref[:k]).max()), 1e-9, f'块长 {chunk_s}：坏样本之前的衰减量')
            self.assertLess(float(np.abs(y[:k] - ref[:k]).max()), 1e-9, f'块长 {chunk_s}：坏样本之前的样本')

    def test_knee_raw_propagates_nonfinite(self):
        """瞬时增益缩减对 NaN / ±Inf 按 IEEE-754 传播：硬膝与整段算法同一写法，NaN 不被比较静默归零"""
        over = np.array([-30.0, -1.0, 0.0, 1.0, 30.0, np.nan, np.inf, -np.inf])
        for knee, want in ((0.0, [0.0, 0.0, 0.0, 0.5, 15.0]), (6.0, [0.0, 1.0 / 6.0, 0.375, 2.0 / 3.0, 15.0])):
            raw = S._knee_raw(over, 0.5, knee, 0.5 * knee, 1.0 / (2.0 * knee) if knee > 1e-6 else 0.0)
            np.testing.assert_allclose(raw, want + [np.nan, np.inf, 0.0], rtol=1e-15, atol=0.0, equal_nan=True)

    def test_det_pow_chunk_nonfinite_in_any_chunking(self):
        """检测器功率平滑的逐项递推在 ±Inf / NaN 上同样块长无关：Inf 之后仍是 Inf（不当成 NaN），NaN 之后恒为 NaN；
        同流再遇异号 Inf 或 NaN 时自相遇那项起恒为 NaN，相遇处落在块内、块尾或隔着块边界都一样"""
        a_det = float(np.exp(-1.0 / (0.004 * H.SR)))
        sc = 0.01 * np.random.default_rng(5).uniform(0.2, 1.0, 600)

        def kind(z):                    # 非有限值的种类：NaN / +Inf / −Inf，有限值记 0
            return np.where(np.isnan(z), 1, np.where(z == np.inf, 2, np.where(z == -np.inf, 3, 0)))

        # 坏样本序列：单个坏样本各取块内 / 块尾 / 第二块；同流两个坏样本——异号 Inf 相遇（块内、块尾与下一块相接、隔块）、
        # Inf 后接 NaN（含 Inf 落在块尾、NaN 开下一块）、NaN 之后再遇 Inf 仍是 NaN
        seqs = [[(k, bad)] for bad in (np.inf, -np.inf, np.nan) for k in (63, 127, 300)]
        seqs += [[(63, np.inf), (127, -np.inf)], [(63, -np.inf), (127, np.inf)], [(63, np.inf), (300, -np.inf)],
                 [(63, np.inf), (64, np.nan)], [(127, np.nan), (200, np.inf)]]
        for seq in seqs:
            s = sc.copy()
            for k, bad in seq:
                s[k] = bad
            st, ref = 0.0, []
            for v in s:
                st = a_det * st + (1 - a_det) * float(v)
                ref.append(st)
            ref = np.asarray(ref)
            tag = ' '.join(f'{bad} @ {k}' for k, bad in seq)
            for size in (64, 128, 600):
                st, parts = 0.0, []
                for a in range(0, len(s), size):
                    y, st = S._det_pow_chunk(s[a:a + size], a_det, st)
                    parts.append(y)
                y = np.concatenate(parts)
                self.assertTrue(np.array_equal(kind(y), kind(ref)), f'{tag} 块 {size}：非有限值的种类或位置')
                self.assertEqual(kind(st), kind(ref[-1]), f'{tag} 块 {size}：交回的状态')
                fin = np.isfinite(ref)
                self.assertLess(float(np.abs(y[fin] - ref[fin]).max()), 1e-15, f'{tag} 块 {size}：坏样本之前')

    def test_bus_glue_nonfinite_without_hpf_matches_whole_segment(self):
        """不带侧链高通、块长以样本计：混进 NaN 或 ±Inf 时各块长都与整段算法同解——自坏样本起衰减量是 Inf（其后静音）
        或 NaN，不因坏样本落在块内还是块尾而变"""
        kw = dict(threshold_db=-18.0, ratio=2.0, sc_hpf_hz=0)
        base = (H.music_like(0.9, seed=31) * 0.3).astype(np.float32)
        for knee in (6.0, 0.0):
            for bad in (np.nan, np.inf, -np.inf):
                k = 63                                   # 64 样本块的块尾、128 样本块的块内
                x = base.copy()
                x[k, 0] = bad
                ref, gr_ref = mixing.bus_glue_compress(x.copy(), knee_db=knee, **kw)
                self.assertTrue(((gr_ref[k:] == np.inf) | np.isnan(gr_ref[k:])).all(), f'整段参考 knee={knee} {bad}：坏样本起的衰减量')
                for block in (64, 128, 257, H.N(10.0)):
                    y, gr = S.bus_glue_compress(x.copy(), knee_db=knee, chunk_s=block / H.SR, **kw)
                    for tag, got, want in (('样本', y, ref), ('衰减量', gr, gr_ref)):
                        same = np.array_equal(np.isnan(got), np.isnan(want)) and np.array_equal(got == np.inf, want == np.inf)
                        self.assertTrue(same, f'knee={knee} {bad} 块 {block}：{tag}的非有限值位置')
                        fin = np.isfinite(want)
                        self.assertLess(float(np.abs(got[fin] - want[fin]).max()), 1e-9, f'knee={knee} {bad} 块 {block}：坏样本之前的{tag}')

    def test_loudness_to_matches_mixing(self):
        ref, g_ref, _ = mixing.loudness_to(self.x.copy(), -14.0, -1.0)
        y = self.x.copy()
        g, st = S.loudness_to(y, -14.0, -1.0, chunk_s=4.1)
        self.assertAlmostEqual(g, g_ref, delta=1e-6)
        self.assertLess(float(np.abs(y - ref).max()), 1e-9)
        self.assertAlmostEqual(M.integrated(y), -14.0, delta=0.03)
        self.assertLessEqual(20 * np.log10(M.true_peak(y)), -1.0 + 0.01)

    def test_sparse_place_matches_mixing_at(self):
        n = H.N(12.0)
        from engine.audio.synth import glass_tone
        clips = [(glass_tone(440 * (1 + i / 7), 1.0, 0.3) * 0.3, 0.37 + i * 1.13, (i % 5 - 2) / 3) for i in range(9)]
        ref = np.zeros((n, 2))
        for x, t, pan in clips:
            ref += mixing.at(dsp.stereo(x, pan), t, n)
        b64 = S.Bus(n, dtype=np.float64)
        b32 = S.Bus(n)
        for x, t, pan in clips:
            b64.place(x, t, pan=pan)
            b32.place(x, t, pan=pan)
        self.assertEqual(float(np.abs(b64.buf - ref).max()), 0.0)
        self.assertLessEqual(float(np.abs(b32.buf.astype(np.float64) - ref).max()), 1e-7)
        self.assertEqual(b32.buf.dtype, np.float32)

    def test_bed_deterministic_and_seamless(self):
        n = H.N(50.0)

        def make(d, seed):                # 白噪声：0.25 秒的电平本身很稳（±0.1 dB），交叉处塌不塌看得清
            return dsp.rng(seed).standard_normal((H.N(d), 2)) * 0.1
        b1, b2 = S.Bus(n), S.Bus(n)
        S.bed(b1, make, 0, 50, seg=20, xf=1.0, seed=3)
        S.bed(b2, make, 0, 50, seg=20, xf=1.0, seed=3)
        self.assertTrue(np.array_equal(b1.buf, b2.buf))
        x = b1.buf.astype(np.float64)
        rms = [float(np.sqrt(np.mean(x[a:a + H.N(0.25)] ** 2))) for a in range(H.N(1), n - H.N(1.25), H.N(0.25))]
        self.assertLess(20 * np.log10(max(rms) / min(rms)), 1.0, '0.25 秒电平起伏（含交叉处）')
        seams = [19.0, 38.0]              # 第二段从 19 秒起交叉、第三段从 38 秒起
        for s in seams:
            a, b = H.N(s), H.N(s + 1.0)
            mid = float(np.sqrt(np.mean(x[a:b] ** 2)))
            around = float(np.sqrt(np.mean(np.concatenate([x[a - H.N(2):a], x[b:b + H.N(2)]]) ** 2)))
            self.assertLess(abs(20 * np.log10(mid / around)), 0.5, f'{s} 秒处的交叉')


class Memory(unittest.TestCase):
    def test_ten_minute_mix_memory_budget(self):
        a, b = probe(60), probe(180)
        for p in (a, b):
            self.assertAlmostEqual(p['integrated'], -14.0, delta=0.05)
            self.assertLessEqual(p['truePeakDb'], -1.0 + 0.01)
        slope = max(0.0, (b['peakRssMb'] - a['peakRssMb']) / 120.0)          # MB / 秒
        est = b['peakRssMb'] + slope * 420.0
        self.assertLess(est, 1.5 * GB, f'按 60 / 180 秒推到 600 秒约 {est:.0f} MB（{a["peakRssMb"]} → {b["peakRssMb"]} MB）')

    @unittest.skipUnless(os.environ.get('BEIMING_TEST_SLOW') == '1', '真跑 10 分钟混音：设 BEIMING_TEST_SLOW=1')
    def test_ten_minute_mix_real(self):
        p = probe(600)
        self.assertLess(p['peakRssMb'], 1.5 * GB, p)
        self.assertAlmostEqual(p['integrated'], -14.0, delta=0.05)


if __name__ == '__main__':
    unittest.main()
