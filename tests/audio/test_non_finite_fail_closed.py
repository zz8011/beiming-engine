# -*- coding: utf-8 -*-
"""E-P0-1：Python 音频响度/真峰值/母带链路对 NaN/+Inf/−Inf 样本 Fail-Closed（对齐 JS packages/audio/master.mjs 契约）。

审计反例：3.0 s 48 kHz 立体声，前 1.0 s 为 0.2·sin(1 kHz)，后 2.0 s 为 np.nan。
修复前：IEEE-754 比较语义静默掩码 NaN 块（lz > −70 为 False），meter.integrated 凭前半段
算出正常 LUFS（如 −13.97），max(0.0, nan) 把峰值清零报 0.0；修复后全部入口立即抛
ValueError("non-finite audio sample")。正常有限音频（含全零静音）零回归。
"""
import os
import sys

import numpy as np
import pytest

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


# ———— 负测：审计反例全入口 ————

def test_audit_example_all_entries_raise():
    x = audit_case()
    for name, fn in [
        ('meter.integrated', lambda: meter.integrated(x)),
        ('meter.true_peak', lambda: meter.true_peak(x)),
        ('stream.measure', lambda: stream.measure(x)),
        ('mixing.loudness_to', lambda: mixing.loudness_to(x.copy(), -14.0, -1.5)),
        ('stream.loudness_to', lambda: stream.loudness_to(x.copy(), -14.0, -1.5)),
        ('mixing.master_chain', lambda: mixing.master_chain(x.copy())),
        ('stream.master_chain', lambda: stream.master_chain(x.copy())),
    ]:
        count_neg()
        try:
            fn()
        except ValueError as e:
            assert NEG_MSG in str(e), f'{name} 抛了 ValueError 但消息不符：{e}'
        else:
            pytest.fail(f'{name} 未拒绝非有限样本（静默吞掉 NaN）')


@pytest.mark.parametrize('value', [np.nan, np.inf, -np.inf])
@pytest.mark.parametrize('pos', ['head', 'mid', 'tail'])
@pytest.mark.parametrize('right_only', [False, True])
def test_single_sample_pollution_meter(value, pos, right_only):
    x = polluted(value, pos, right_only)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        meter.integrated(x)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        meter.true_peak(x)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        meter.momentary_max(x)


@pytest.mark.parametrize('value', [np.nan, np.inf, -np.inf])
def test_single_sample_pollution_streaming(value):
    x = polluted(value, 'tail')
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        stream.measure(x)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        mixing.loudness_to(x.copy(), -14.0, -1.5)
    # 注：bus_glue_compress 刻意按 IEEE-754 传播 NaN/±Inf（与整段算法同解，见 test_audio_stream
    # 的 NaN 侧链等价用例），不属于本 Fail-Closed 清单的计量/母带增益入口，不在此断言。


def test_streaming_chunk_boundary_nan():
    """chunk 1 正常，chunk 2 尾部仅 1 个 NaN：分块 feed 也要 Fail-Closed。"""
    n1, n2 = int(1.0 * SR), int(1.0 * SR)
    c1 = np.full((n1, 2), 0.1)
    c2 = np.full((n2, 2), 0.1)
    c2[-1, 0] = np.nan
    count_neg()
    L = stream.Loudness()
    L.feed(c1)
    with pytest.raises(ValueError, match=NEG_MSG):
        L.feed(c2)
    count_neg()
    tp = stream.TruePeak()
    tp.feed(c1)
    with pytest.raises(ValueError, match=NEG_MSG):
        tp.feed(c2)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        stream.measure(np.concatenate([c1, c2], axis=0), chunk_s=1.0)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        stream.master_chain(np.concatenate([c1, c2], axis=0))


def test_filter_overflow_defensive():
    """有限但极大的输入经 K 加权/过采样溢出成 Inf 也不能静默穿过聚合。"""
    x = np.full((int(0.5 * SR), 2), 1e200)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        meter.integrated(x)
    count_neg()
    with pytest.raises(ValueError, match=NEG_MSG):
        stream.measure(x)


# ———— 正测：零回归 ————

def test_finite_sine_no_regression():
    x = finite_sine()
    count_pos()
    assert abs(meter.integrated(x) - (-13.97)) < 0.1
    count_pos()
    m = stream.measure(x, chunk_s=0.3)
    assert abs(m['integrated'] - (-13.97)) < 0.1
    assert 0.19 < m['samplePeak'] < 0.21 and 0.19 < m['truePeak'] < 0.21
    count_pos()
    out, _g, _gr = mixing.loudness_to(x.copy(), -14.0, -1.5)
    assert np.isfinite(out).all() and abs(-14.0 - meter.integrated(out)) < 0.1
    count_pos()
    x2 = x.copy()
    _g2, _st2 = stream.loudness_to(x2, -14.0, -1.5, chunk_s=0.3)
    assert np.isfinite(x2).all() and abs(-14.0 - meter.integrated(x2)) < 0.1


def test_silence_still_minus_inf():
    x = np.zeros((int(0.5 * SR), 2))
    count_pos()
    assert meter.integrated(x) == -np.inf
    count_pos()
    assert stream.measure(x, chunk_s=0.2)['integrated'] == -np.inf


if __name__ == '__main__':
    fns = [v for k, v in sorted(globals().items()) if k.startswith('test_') and callable(v)]
    failed = 0
    for fn in fns:
        try:
            fn()
            print(f'PASS {fn.__name__}')
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f'FAIL {fn.__name__}: {type(e).__name__}: {e}')
    print(f'pos_cases={POS_CASES} neg_cases={NEG_CASES}')
    if POS_CASES == 0 or NEG_CASES == 0:
        print('ZERO-SAMPLE DENOMINATOR: FAIL')
        raise SystemExit(1)
    raise SystemExit(1 if failed else 0)
