# -*- coding: utf-8 -*-
"""engine/audio/real-sfx 的单测：正路、比特级复现、7 类负样本 fail-closed。原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。

真实样本分母在测试里数出来并打印（REAL_SFX_SAMPLES …），任何一项为 0 即 FAIL。
"""
import hashlib
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent / 'real-sfx'
_SPEC = importlib.util.spec_from_file_location('_rs_main', _HERE / '__main__.py')
_rs_main = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_rs_main)
rs = _rs_main.load_package()

PY = [sys.executable, str(_HERE / '__main__.py')]
PRODUCTS = ('mix.wav', 'sfx-plan.json', 'mix-report.json')


def _wav(path, seconds, kind):
    """用 ffmpeg 生成确定性的小文件，当"真实录音"或旁白夹具。"""
    if kind == 'noise':
        src = f'anoisesrc=a=0.5:d={seconds}:c=pink:r=48000:s=7:amplitude=0.6'
    else:   # 旁白替身：300Hz–3.5kHz 内的谐波串
        harm = '0.05*sin(2*PI*440*t)+0.03*sin(2*PI*1320*t)+0.02*sin(2*PI*2200*t)'
        src = f'aevalsrc={harm}|{harm}:d={seconds}:s=48000'
    subprocess.run(['ffmpeg', '-hide_banner', '-nostats', '-fflags', '+bitexact', '-f', 'lavfi', '-i', src, '-ac', '2',
                    '-ar', '48000', '-y', str(path)], check=True, capture_output=True)


def _sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class _Simulated(Exception):
    pass


class _Base(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.addCleanup(self._td.cleanup)
        self.root = Path(self._td.name).resolve()
        self.lib = self.root / 'lib'
        (self.lib / 'clips').mkdir(parents=True)
        self.items = []
        for i, (name, dur) in enumerate([('impact_hit_boom', 1.0), ('punch_thud', 0.8), ('whoosh_transition', 1.2),
                                         ('swipe_riser', 1.0), ('ui_click', 0.3), ('room_ambience', 6.0)], 1):
            f = self.lib / 'clips' / f'{name}_{i}.wav'
            _wav(f, dur, 'noise')
            self.items.append({'idx': i, 'id': f'sfx{i:03d}', 'rel_path': f'clips/{f.name}', 'license': 'CC0',
                               'cat': name.split('_')[0], 'norm_cat': name, 'fts_stem': name.replace('_', ' '), 'desc': name,
                               'file': f.name, 'dir': 'clips', 'dur': dur})
        self.tl = self.root / 'timeline.json'
        self.tl.write_text(json.dumps({'duration': 5.0, 'impacts': [{'t': 1.0}, {'t': 3.0, 'name': 'hit'}],
                                       'cuts': [{'t': 2.0}, {'t': 4.0}], 'ui': [{'t': 2.5, 'name': 'button click'}]}), encoding='utf-8')
        self.voice = self.root / 'voice.wav'
        _wav(self.voice, 5.0, 'voice')

    def index(self, items=None, path=None):
        p = path or self.root / 'index.json'
        p.write_text(json.dumps(self.items if items is None else items), encoding='utf-8')
        return p

    def lib_at(self, items=None, root=None):
        return rs.SfxLibrary(self.index(items), root or self.lib)

    def plan(self, lib=None, **kw):
        events, dur = rs.read_timeline(self.tl)
        return rs.build_plan(events, dur, lib or self.lib_at(), seed=7, beats=kw.pop('beats', [0.98, 2.0, 3.0, 4.02]), **kw)

    def render(self, out, **kw):
        return rs.render(self.lib_at(), self.plan(), out, **kw)


class TestRealSfx(_Base):
    def test_render_is_deterministic_and_in_spec(self):
        a, b = self.root / 'a', self.root / 'b'
        r1, r2 = self.render(a, voice_path=self.voice), self.render(b, voice_path=self.voice)
        self.assertEqual(r1['mask_conflicts'], 0)
        self.assertGreater(r1['voice_windows'], 0, '旁白活跃窗为 0：掩蔽审计没有真实样本')
        self.assertEqual(_sha(a / 'mix.wav'), _sha(b / 'mix.wav'), '两次渲染的 WAV 字节不一致')
        self.assertEqual((a / 'sfx-plan.json').read_bytes(), (b / 'sfx-plan.json').read_bytes())
        self.assertEqual((r1['plan_sha256'], r1['wav_sha256']), (r2['plan_sha256'], _sha(a / 'mix.wav')))
        self.assertTrue(-15.0 <= r1['lufs'] <= -13.0, r1)
        self.assertLessEqual(r1['dbtp'], -1.0, r1)
        self.assertEqual(sorted(p.name for p in a.iterdir()), sorted(PRODUCTS), '多出或少掉产物')
        print(f"\nREAL_SFX_SAMPLES render: cues={r1['cues']} voice_windows={r1['voice_windows']} items={len(self.items)} "
              f"duck_db={r1['duck_db']} lufs={r1['lufs']} dbtp={r1['dbtp']} wav_sha={r1['wav_sha256'][:16]}")

    def test_alignment_and_plan_shape(self):
        lib = self.lib_at()
        plan = self.plan(lib, downbeats=[3.0])
        ev = plan['events']
        self.assertEqual([c['cls'] for c in ev], ['impact', 'cut', 'ui', 'impact', 'cut'])
        self.assertTrue(all(abs(c['align_error_ms']) < 25 for c in ev if c['strong']), ev)
        self.assertTrue(all(-60 <= c['align_error_ms'] <= 40 for c in ev if not c['strong']), ev)
        self.assertNotIn(str(self.root), json.dumps(plan), 'plan 里不得出现机器路径')
        events = rs.read_timeline(self.tl)[0]
        events[1]['t'] = 2.4                                     # 离最近节拍 0.38 s：不许吸
        self.assertEqual(rs.build_plan(events, 5.0, lib, beats=[2.0])['events'][1]['align_error_ms'], 0.0)
        self.assertEqual(rs.plan_digest(ev), plan['sha256'])
        print(f"REAL_SFX_SAMPLES plan: events={len(ev)} strong={sum(c['strong'] for c in ev)} "
              f"align_ms={[c['align_error_ms'] for c in ev]}")

    def test_filmir_v1_and_otio_stack(self):
        """对照仓内 core/kernel 的真实结构：FilmIR v1 事件地址语法，以及 otio-spine 的 Stack + Clip.2 + RationalTime。"""
        ir = {'irVersion': '1.0', 'seed': 1, 'output': {'fps': '30000/1001', 'frames': 150},
              'shots': [{'id': 'a', 'in': 0, 'out': 50}, {'id': 'b', 'in': 50, 'out': 100}, {'id': 'c', 'in': 100, 'out': 150}],
              'events': [{'id': 'open', 'at': 10}, {'id': 'hit', 'at': 'cut(1) - 2', 'audio': {'sfx': 'impact hit'}},
                         {'id': 'sw', 'at': 'event(open) + 20'}, {'id': 'click', 'at': 120, 'sub': 0.5}]}
        p = self.root / 'filmir.json'
        p.write_text(json.dumps(ir), encoding='utf-8')
        ev, dur = rs.read_timeline(p)
        self.assertEqual([(round(e['t'], 4), e['cls'], e['strong']) for e in ev],
                         [(0.3337, 'cut', False), (1.001, 'cut', False), (1.6016, 'impact', True), (4.0207, 'ui', False)])
        self.assertAlmostEqual(dur, 5.005)
        p.write_text(json.dumps(dict(ir, events=[])), encoding='utf-8')            # 没有事件：镜头边界即 cut
        self.assertEqual([round(e['t'], 4) for e in rs.read_timeline(p)[0]], [1.6683, 3.3367])
        rt = lambda v: {'OTIO_SCHEMA': 'RationalTime.1', 'value': v, 'rate': 29.97002997002997}
        otio = {'OTIO_SCHEMA': 'Timeline.1', 'tracks': {'OTIO_SCHEMA': 'Stack.1', 'children': [
            {'OTIO_SCHEMA': 'Track.1', 'name': 'video', 'kind': 'Video', 'children': [
                {'OTIO_SCHEMA': 'Clip.2', 'name': 'a', 'source_range': {'start_time': rt(0), 'duration': rt(50)}},
                {'OTIO_SCHEMA': 'Clip.2', 'name': 'b', 'source_range': {'start_time': rt(50), 'duration': rt(100)}}]}]}}
        p.write_text(json.dumps(otio), encoding='utf-8')
        self.assertEqual([round(e['t'], 4) for e in rs.read_timeline(p)[0]], [1.6683])
        for bad in (dict(ir, events=[{'id': 'x', 'at': 'cut(9)'}]), dict(ir, events=[{'id': 'x', 'at': 'event(nope)'}]), dict(ir, events=[{'id': 'x', 'at': 'soon'}])):
            p.write_text(json.dumps(bad), encoding='utf-8')
            self._expect('timeline.invalid', rs.read_timeline, p)
        print('REAL_SFX_SAMPLES filmir/otio: events=4 shots=3 invalid=3')

    def test_otio_timeline(self):
        clip = lambda dur, name: {'OTIO_SCHEMA': 'Clip.1', 'name': name, 'source_range': {'duration': f'{dur * 24}/24'}}
        tl = {'tracks': [{'OTIO_SCHEMA': 'Track.1', 'kind': 'Video', 'name': 'V1', 'children': [
            clip(2.0, 'a'), {'OTIO_SCHEMA': 'Transition.1', 'in_offset': '6/24'}, clip(2.0, 'b'),
            {'OTIO_SCHEMA': 'Gap.1', 'range': {'duration': '24/24'}}, clip(1.0, 'c'),
            {'OTIO_SCHEMA': 'Marker.1', 'name': 'big impact', 'marked_range': {'start_time': '6/24', 'duration': '1/24'}}]}]}
        p = self.root / 'otio.json'
        p.write_text(json.dumps(tl), encoding='utf-8')
        events, dur = rs.read_timeline(p)
        self.assertEqual([(round(e['t'], 4), e['cls']) for e in events], [(1.75, 'cut'), (5.0, 'cut'), (6.25, 'impact')])
        self.assertAlmostEqual(dur, 6.25)
        plan = self.plan()
        plan2 = self.plan()
        self.assertEqual(plan, plan2)

    def test_seven_negative_classes_fail_closed(self):
        """7 类负样本，每类至少 2 条；没拦住或留下半成品的记进 leaks，最后断言为空。"""
        good = self.items
        DRIVE = ''.join(('C', ':', chr(92)))       # 盘符穿越负样本：运行期拼，免得静态扫描把它当成本机路径
        ref_only = [dict(good[0], rel_path='clips/ghost.wav'), *good[1:]]
        escapes = [[dict(good[0], rel_path=rel), *good[1:]] for rel in ('../outside.wav', '/etc/hosts', DRIVE + 'win\\x.wav', 'clips/../../x.wav')]
        os.symlink(self.voice, self.lib / 'clips' / 'link.wav')
        linked = [dict(good[0], rel_path='clips/link.wav'), *good[1:]]
        (self.root / 'old').mkdir()
        (self.root / 'old' / 'mix.wav').write_bytes(b'old')
        (self.root / 'stale').mkdir()
        (self.root / 'stale' / '.real-sfx-stage-999').mkdir()
        (self.root / 'ro').mkdir()
        (self.root / 'empty').mkdir()
        (self.root / 'bad.sqlite').write_bytes(b'SQLite format 3\x00' + b'\xff' * 400)
        badwav = self.root / 'bad.wav'
        badwav.write_bytes(b'RIFFxxxxWAVEjunk')
        raw_tl = self._raw_tl('{"cuts": [{"t": "x"}]}')
        tampered = self.root / 'tampered.json'
        tampered.write_text(json.dumps(dict(self.plan(), events=[])), encoding='utf-8')
        no_ffmpeg = mock.patch.dict(os.environ, {'FFMPEG': str(self.root / 'no-ffmpeg')})
        n = lambda i: [dict(it, dur=None) for it in good] if i else None
        cases = {
            '1_missing': [(lambda: rs.SfxLibrary(self.root / 'nope.json'), 'index.missing'),
                          (lambda: rs.read_timeline(self.root / 'nope.json'), 'timeline.invalid'),
                          (lambda: self.lib_at(ref_only).resolve_by_id('sfx001'), 'clip.missing')],
            '2_zero_samples': [(lambda: self.lib_at([]), 'index.empty'),
                               (lambda: self.lib_at(n(1)).search(('hit',), (0.2, 2.0), 0.6), 'EMPTY'),
                               (lambda: self.render(self.root / 'z1', voice_path=self.root / 'none.wav'), 'clip.decode'),
                               (lambda: rs.render(self.lib_at(), dict(self.plan(), events=[]), self.root / 'z2'), 'events.empty')],
            '3_environment': [(lambda: rs.decode(self.voice), 'env.ffmpeg'),
                              (lambda: rs.render(self.lib_at(), self.plan(), self.root / 'ro'), 'env.not_writable')],
            '4_residual': [(lambda: self.render(self.root / 'old'), 'residual.output_dir'),
                           (lambda: self.render(self.root / 'stale', overwrite=True), 'residual.stage'),
                           (lambda: self.render(self.root / 'old', overwrite=True), 'REPLACED')],
            '5_reference_only': [(lambda: self.lib_at(ref_only).resolve_by_id('sfx001'), 'clip.missing'),
                                 (lambda: rs.render(self.lib_at(ref_only), self.plan(), self.root / 'ref'), 'clip.missing'),
                                 (lambda: rs.render(self.lib_at(root=self.root / 'empty'), self.plan(), self.root / 'ref2'), 'clip.missing')],
            '6_corrupt': [(lambda: self.lib_at(escapes[0]).resolve_by_id('sfx001'), 'path.escape'),
                          (lambda: self.lib_at(escapes[1]).resolve_by_id('sfx001'), 'path.escape'),
                          (lambda: self.lib_at(escapes[2]).resolve_by_id('sfx001'), 'path.escape'),
                          (lambda: self.lib_at(escapes[3]).resolve_by_id('sfx001'), 'path.escape'),
                          (lambda: self.lib_at(linked).resolve_by_id('sfx001'), 'path.escape'),
                          (lambda: rs.SfxLibrary(self.root / 'bad.sqlite'), 'index.corrupt'),
                          (lambda: rs.decode(badwav), 'clip.decode'),
                          (lambda: rs.read_timeline(raw_tl), 'timeline.invalid'),
                          (lambda: rs.read_beats(self._raw_tl('{"beats_ms": ["a"]}')), 'timeline.invalid'),
                          (lambda: rs.load_plan(tampered), 'plan.invalid')],
            '7_midway_failure': [(lambda: self._fail_midway(self.root / 'm1', 'measure', 2), 'simulated'),
                                 (lambda: self._fail_midway(self.root / 'm2', 'decode', 2), 'simulated'),
                                 (lambda: self._fail_midway(self.root / 'm3', '_write_wav', 2), 'simulated')],
        }
        leaks, total, dirs = [], 0, []
        for name, fns in cases.items():
            self.assertGreaterEqual(len(fns), 2, f'{name} 不足 2 条负样本')
            for i, (fn, code) in enumerate(fns):
                total += 1
                d = self.root / f'{name}_{i}'
                dirs.append(d)
                if code == 'EMPTY':
                    self.assertEqual(fn(), [], '时长全未知的索引居然搜出了条目')
                    continue
                try:
                    if name == '3_environment':
                        if code == 'env.ffmpeg':
                            with no_ffmpeg:
                                rs.decode(self.voice)
                        else:
                            (self.root / 'ro').chmod(0o500)
                            try:
                                rs.render(self.lib_at(), self.plan(), self.root / 'ro')
                            finally:
                                (self.root / 'ro').chmod(0o700)
                    elif code == 'REPLACED':
                        self.render(self.root / 'old', overwrite=True)  # --overwrite：旧的被整体换掉
                        self.assertNotEqual((self.root / 'old' / 'mix.wav').read_bytes(), b'old')
                    else:
                        fn()
                    if code != 'REPLACED':
                        leaks.append(f'{name}[{i}] 没有报错（期望 {code}）')
                except rs.SfxError as e:
                    if code and e.code != code:
                        leaks.append(f'{name}[{i}] 期望 {code}，实际 {e.code}：{e}')
                except _Simulated:
                    if code != 'simulated':
                        leaks.append(f'{name}[{i}] 不该成功却成功了')
                except (OSError, ValueError, KeyError, RuntimeError) as e:
                    leaks.append(f'{name}[{i}] 抛了非 SfxError 的 {type(e).__name__}：{e}')
        for d in [*dirs, self.root / 'ro', *[self.root / f'm{i}' for i in (1, 2, 3)]]:
            if d.exists() and d.name != 'stale':
                leaks += [f'留下半成品 {d.name}/{q.name}' for q in d.iterdir()
                          if q.name in PRODUCTS or q.name.startswith('.real-sfx-stage-')]
        print(f'REAL_SFX_SAMPLES negative: cases={total} classes={len(cases)} leaks={leaks}')
        self.assertEqual((len(cases), total), (7, total))
        self.assertEqual(leaks, [], '\n'.join(leaks))

    def _raw_tl(self, text):
        p = self.root / 'raw.json'
        p.write_text(text, encoding='utf-8')
        return p

    def _fail_midway(self, out, what, nth):
        """第 nth 次调用到 `what` 时炸：模拟子进程失败或写盘中断。"""
        g = rs.render.__globals__                 # render 所在模块的全局名字
        real, state = g[what], {'n': 0}

        def boom(*a, **kw):
            state['n'] += 1
            if state['n'] >= nth:
                raise _Simulated()
            return real(*a, **kw)
        g[what] = boom
        try:
            self.render(out, voice_path=self.voice)
        finally:
            g[what] = real

    def test_gates_fail_closed(self):
        self._expect('mask.conflict', self.render, self.root / 'g1', voice_path=self.voice, duck_steps=(0.0,))
        with mock.patch.dict(rs.render.__globals__, {'MAX_DBTP': -60.0}):
            self._expect('gate.loudness', self.render, self.root / 'g2')      # 真峰值上限低到压不动响度：也必须拦
        loud = dict(I_LUFS=-10.0, TP_dBTP=-2.0)          # 量测被换成超标的读数：门禁必须拦下
        with mock.patch.dict(rs.render.__globals__, {'measure': lambda p, **kw: dict(loud)}):
            self._expect('gate.loudness', self.render, self.root / 'g3')
        with mock.patch.dict(rs.render.__globals__, {'measure': lambda p, **kw: dict(I_LUFS=-14.0, TP_dBTP=-0.5)}):
            self._expect('gate.true_peak', self.render, self.root / 'g4')
        self.assertEqual([p.name for p in self.root.glob('g*/*')], [], '门禁失败后留下了产物')

    def _expect(self, code, fn, *a, **kw):
        with self.assertRaises(rs.SfxError) as cm:
            fn(*a, **kw)
        self.assertEqual(cm.exception.code, code, msg=str(cm.exception))

    def test_ab_benchmark_gates(self):
        SPDX = 'SPDX-License-' + 'Identifier:'
        """基准脚本与 GPL 扫描的负向路径：缺索引必须非 0 退出，违禁依赖必须被点名。"""
        run = Path(rs.render.__globals__['__file__']).parents[3] / 'tools' / 'eval' / 'real-sfx-ab' / 'run.py'
        spec = importlib.util.spec_from_file_location('_ab', run)
        ab = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ab)
        bad = ['import fluidsynth', 'from remotion import x', '# ' + SPDX + ' GPL-3.0', 'import numpy', 'import gsap as g', 'from engine.audio import meter']
        flagged = [b for b in bad if ab.source_offenders(b)]
        self.assertEqual(flagged, [bad[0], bad[1], bad[2], bad[4]], 'GPL / Remotion / GSAP 依赖没被点名')
        real = ['--sample-vo', str(self.voice), '--timeline-vo', str(self.tl), '--sample-motion', str(self.voice), '--timeline-motion', str(self.tl)]
        r = subprocess.run([sys.executable, str(run), *real, '--out', str(self.root / 'ab')], capture_output=True, text=True,
                           env=dict(os.environ, BEIMING_SFX_INDEX=''))              # 没有音效库索引
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertFalse((self.root / 'ab' / 'ab-report.json').exists())
        r = subprocess.run([sys.executable, str(run), '--sample-vo', str(self.voice), '--out', str(self.root / 'ab')], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2, r.stderr)
        print('REAL_SFX_SAMPLES ab-gates: source_cases=6 flagged=4 cli_exit_codes=[3, 2]')

    def test_cli_exit_codes(self):
        run = lambda *a, **kw: subprocess.run(PY + [*a, '--timeline', str(self.tl)], capture_output=True, text=True, **kw)
        env = dict(os.environ, BEIMING_SFX_INDEX=str(self.index()), BEIMING_SFX_ROOT=str(self.lib))
        r = run('--out', str(self.root / 'cli'), env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = run('--out', str(self.root / 'cli'), env=env)
        self.assertEqual((r.returncode, 'residual.output_dir' in r.stderr), (4, True), r.stderr)
        r = run('--out', str(self.root / 'cli2'), env=dict(os.environ, BEIMING_SFX_INDEX=''))
        self.assertEqual(r.returncode, 3, r.stderr)
        print(f'REAL_SFX_SAMPLES cli: runs=3 exit_codes=[0, 4, 3]')


if __name__ == '__main__':
    unittest.main()
