# -*- coding: utf-8 -*-
"""E-P0-1：Python 音频响度/真峰值/母带链路对 NaN/+Inf/−Inf 样本 Fail-Closed（对齐 JS packages/audio/master.mjs 契约）。

审计反例：3.0 s 48 kHz 立体声，前 1.0 s 为 0.2·sin(1 kHz)，后 2.0 s 为 np.nan。
修复前：IEEE-754 比较语义静默掩码 NaN 块（lz > −70 为 False），meter.integrated 凭前半段
算出正常 LUFS（如 −13.97），max(0.0, nan) 把峰值清零报 0.0；修复后全部入口立即抛
ValueError("non-finite audio sample")。正常有限音频（含全零静音）零回归。

纯标准库 unittest（CI 的 requirements.lock 不装 pytest，tools/run-tests.mjs 用
unittest.TestLoader 收集）；结尾打印真实样本分母 pos_cases / neg_cases，0 样本判 FAIL。
"""
import os
import sys
import unittest

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from engine.audio import meter, mixing, stream  # noqa: E402

SR = 48000
NEG_MSG = 'non-finite audio sample'

POS_CASES = 0
NEG_CASES = 0


def audit_case():
    """审计原反例：前 1 s 正常正弦，后 2 s NaN。"""
    n = int(3.0 * SR)
    x = np.zeros((n, 2))
    k = int(1.0 * SR)
    t = np.arange(k) / SR
    x[:k, 0] = x[:k, 1] = 0.2 * np.sin(2 * np.pi * 1000 * t)
    x[k:] = np.nan
    return x


def polluted(value, pos='mid', right_only=False):
    """单个坏样本注入：pos ∈ head/mid/tail，right_only 只污染右声道。"""
    n = int(0.5 * SR)
    x = np.full((n, 2), 0.1)
    i = {'head': 0, 'mid': n // 2, 'tail': n - 1}[pos]
    x[i, 1 if right_only else 0] = value
    return x


def finite_sine():
    n = int(1.0 * SR)
    t = np.arange(n) / SR
    return np.stack([0.2 * np.sin(2 * np.pi * 1000 * t)] * 2, axis=1)


def count_pos():
    global POS_CASES
    POS_CASES += 1


def count_neg():
    global NEG_CASES
    NEG_CASES += 1


class NonFiniteFailClosed(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        print(f'\npos_cases={POS_CASES} neg_cases={NEG_CASES}')
        if POS_CASES == 0 or NEG_CASES == 0:
            raise AssertionError('ZERO-SAMPLE DENOMINATOR：正负测分母不能为 0')

    def assert_rejects(self, fn, where=''):
        """入口必须抛 ValueError("non-finite audio sample")，静默吞掉即失败。"""
        count_neg()
        with self.assertRaises(ValueError) as cm:
            fn()
        self.assertIn(NEG_MSG, str(cm.exception), f'{where} 抛了 ValueError 但消息不符')

    # ———— 负测：审计反例全入口 ————

    def test_audit_example_all_entries_raise(self):
        x = audit_case()
        entries = [
            ('meter.integrated', lambda: meter.integrated(x)),
            ('meter.true_peak', lambda: meter.true_peak(x)),
            ('stream.measure', lambda: stream.measure(x)),
            ('mixing.loudness_to', lambda: mixing.loudness_to(x.copy(), -14.0, -1.5)),
            ('stream.loudness_to', lambda: stream.loudness_to(x.copy(), -14.0, -1.5)),
            ('mixing.master_chain', lambda: mixing.master_chain(x.copy())),
            ('stream.master_chain', lambda: stream.master_chain(x.copy())),
        ]
        for name, fn in entries:
            with self.subTest(entry=name):
                self.assert_rejects(fn, name)

    def test_single_sample_pollution_meter(self):
        for value in (np.nan, np.inf, -np.inf):
            for pos in ('head', 'mid', 'tail'):
                for right_only in (False, True):
                    tag = f'{value} @{pos}{" 右声道" if right_only else ""}'
                    with self.subTest(case=tag):
                        x = polluted(value, pos, right_only)
                        self.assert_rejects(lambda: meter.integrated(x), f'meter.integrated {tag}')
                        self.assert_rejects(lambda: meter.true_peak(x), f'meter.true_peak {tag}')
                        self.assert_rejects(lambda: meter.momentary_max(x), f'meter.momentary_max {tag}')

    def test_single_sample_pollution_streaming(self):
        for value in (np.nan, np.inf, -np.inf):
            with self.subTest(value=str(value)):
                x = polluted(value, 'tail')
                self.assert_rejects(lambda: stream.measure(x), 'stream.measure')
                self.assert_rejects(lambda: mixing.loudness_to(x.copy(), -14.0, -1.5), 'mixing.loudness_to')
        # 注：bus_glue_compress 刻意按 IEEE-754 传播 NaN/±Inf（与整段算法同解，见 test_audio_stream
        # 的 NaN 侧链等价用例），不属于本 Fail-Closed 清单的计量/母带增益入口，不在此断言。

    def test_streaming_chunk_boundary_nan(self):
        """chunk 1 正常，chunk 2 尾部仅 1 个 NaN：分块 feed 也要 Fail-Closed。"""
        n1, n2 = int(1.0 * SR), int(1.0 * SR)
        c1 = np.full((n1, 2), 0.1)
        c2 = np.full((n2, 2), 0.1)
        c2[-1, 0] = np.nan

        def feed_loudness():
            L = stream.Loudness()
            L.feed(c1)
            L.feed(c2)

        def feed_true_peak():
            tp = stream.TruePeak()
            tp.feed(c1)
            tp.feed(c2)

        self.assert_rejects(feed_loudness, 'Loudness.feed 跨块')
        self.assert_rejects(feed_true_peak, 'TruePeak.feed 跨块')
        self.assert_rejects(lambda: stream.measure(np.concatenate([c1, c2], axis=0), chunk_s=1.0),
                            'stream.measure 跨块')
        self.assert_rejects(lambda: stream.master_chain(np.concatenate([c1, c2], axis=0)),
                            'stream.master_chain 跨块')

    def test_filter_overflow_defensive(self):
        """有限但极大的输入经 K 加权/过采样溢出成 Inf 也不能静默穿过聚合。"""
        x = np.full((int(0.5 * SR), 2), 1e200)
        self.assert_rejects(lambda: meter.integrated(x), 'meter.integrated 溢出')
        self.assert_rejects(lambda: stream.measure(x), 'stream.measure 溢出')

    # ———— 正测：零回归 ————

    def test_finite_sine_no_regression(self):
        x = finite_sine()
        count_pos()
        self.assertLess(abs(meter.integrated(x) - (-13.97)), 0.1)
        count_pos()
        m = stream.measure(x, chunk_s=0.3)
        self.assertLess(abs(m['integrated'] - (-13.97)), 0.1)
        self.assertTrue(0.19 < m['samplePeak'] < 0.21 and 0.19 < m['truePeak'] < 0.21)
        count_pos()
        out, _g, _gr = mixing.loudness_to(x.copy(), -14.0, -1.5)
        self.assertTrue(np.isfinite(out).all())
        self.assertLess(abs(-14.0 - meter.integrated(out)), 0.1)
        count_pos()
        x2 = x.copy()
        stream.loudness_to(x2, -14.0, -1.5, chunk_s=0.3)
        self.assertTrue(np.isfinite(x2).all())
        self.assertLess(abs(-14.0 - meter.integrated(x2)), 0.1)

    def test_silence_still_minus_inf(self):
        x = np.zeros((int(0.5 * SR), 2))
        count_pos()
        self.assertEqual(meter.integrated(x), -np.inf)
        count_pos()
        self.assertEqual(stream.measure(x, chunk_s=0.2)['integrated'], -np.inf)


if __name__ == '__main__':
    unittest.main()
