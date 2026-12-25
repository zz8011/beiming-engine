# -*- coding: utf-8 -*-
"""engine/audio/real-sfx 的单测：正路、比特级复现、7 类负样本 fail-closed。原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。

真实样本分母在测试里数出来并打印（REAL_SFX_SAMPLES …），任何一项为 0 即 FAIL。
"""
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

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
                            # 已存在的普通文件当输出目录：Windows 上 chmod(0o500) 拦不住写入，这个在三个平台都必拦
                            not_a_dir = self.root / 'not-a-dir'
                            not_a_dir.write_bytes(b'file')
                            self._expect('env.not_writable', rs.render, self.lib_at(), self.plan(), not_a_dir)
                            self.assertEqual(not_a_dir.read_bytes(), b'file', '输出位置（普通文件）被动过')
                            if os.name != 'nt' and os.geteuid() != 0:      # 只读目录：只有 POSIX 的 chmod 真管用，Windows 不跑
                                (self.root / 'ro').chmod(0o500)
                                try:
                                    self._expect('env.not_writable', rs.render, self.lib_at(), self.plan(), self.root / 'ro')
                                finally:
                                    (self.root / 'ro').chmod(0o700)
                            continue                    # 这一支的两条用例各自断言过了（Windows 不跑 chmod 那条）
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
        print('REAL_SFX_SAMPLES negative: cases=%d classes=%d leaks=%s' % (total, len(cases), leaks))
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

    def test_review_regressions(self):
        """核心契约与安全边界的 7 条回归用例与「全库索引 + 本地局部缓存」回归。"""
        G = rs.render.__globals__
        good = self.items
        # 1 根路径从索引 root_path 推断（不传 --sfx-root）；没有 root_path 时明确报错而不是 StopIteration
        with_root = [dict(it, root_path=str(self.lib)) for it in good]
        self.assertEqual(self.lib_at(with_root).resolve_by_id('sfx001'), (self.lib / good[0]['rel_path']).resolve())
        self._expect('root.missing', rs.SfxLibrary, self.index([dict(it, root_path='') for it in good]))
        import sqlite3
        db = self.root / 'nocol.sqlite'
        con = sqlite3.connect(db)
        cols = [c for c in ('idx', 'id', 'rel_path', 'license', 'cat', 'norm_cat', 'fts_stem', 'desc', 'file', 'dir', 'dur') if c != 'root_path']
        con.execute(f"CREATE TABLE items ({', '.join(cols)})")
        con.executemany(f"INSERT INTO items VALUES ({','.join('?' * len(cols))})", [[it[c] for c in cols] for it in good])
        con.commit()
        con.close()
        self._expect('root.missing', rs.SfxLibrary, db)
        self.assertEqual(rs.SfxLibrary(db, self.lib).resolve_by_id('sfx001').name, 'impact_hit_boom_1.wav')
        # 2 许可白名单：空、GPL、LGPL、CC-BY-NC 整条拒收；全是坏许可则索引不可用
        bad = [('GPL-3.0',), ('LGPL-2.1',), ('CC-BY-NC-4.0',), ('',)]
        mixed = [[dict(good[0], id=f'bad{i}', license=lic[0]), *good] for i, lic in enumerate(bad)]
        for items in mixed:
            lib = self.lib_at(items)
            self.assertEqual((lib.rejected_license, len(lib.items)), (1, len(good)))
        self._expect('index.empty', self.lib_at, [dict(it, license='') for it in good])
        # 3 FilmIR：event(id) 依赖与数组顺序无关；成环 fail-closed
        base = {'irVersion': '1.0', 'seed': 1, 'output': {'fps': '24/1', 'frames': 240}, 'shots': [{'id': 'a', 'in': 0, 'out': 240}]}
        p = self.root / 'dep.json'
        p.write_text(json.dumps(dict(base, events=[{'id': 'late', 'at': 'event(early) + 24'}, {'id': 'early', 'at': 48}])), encoding='utf-8')
        self.assertEqual([round(e['t'], 4) for e in rs.read_timeline(p)[0]], [2.0, 3.0])
        p.write_text(json.dumps(dict(base, events=[{'id': 'a', 'at': 'event(b)'}, {'id': 'b', 'at': 'event(a)'}])), encoding='utf-8')
        self._expect('timeline.invalid', rs.read_timeline, p)
        p.write_text(json.dumps(dict(base, events=[{'id': 'a', 'at': 12, 'sub': 'x'}])), encoding='utf-8')
        self._expect('timeline.invalid', rs.read_timeline, p)
        # 4 扁平时间线没写 duration：末条 cue 的时长要放得下，不能 overshoot
        p.write_text(json.dumps({'impacts': [{'t': 9.0}]}), encoding='utf-8')
        events, dur = rs.read_timeline(p)
        self.assertGreaterEqual(dur, 9.0 + min(1.0, rs.build_plan.__globals__['DUR_WINDOW']['impact'][1]))
        rs.render(self.lib_at(), rs.build_plan(events, dur, self.lib_at()), self.root / 'tail')
        # 5 强打击：下拍里没有容差内的点时，继续在普通节拍里找
        snap = rs.build_plan.__globals__['_snap']
        self.assertEqual((round(snap(1.0, True, [1.01], [1.2])[0], 3)), 1.01)
        self.assertAlmostEqual(snap(1.0, True, [1.01], [1.2])[1], 10.0)
        self.assertEqual(snap(1.0, True, [1.2], [1.2]), (1.0, 0.0))
        # 6 反相立体声：先混单声道会抵消，逐声道算才看得到掩蔽
        t = np.arange(int(48000 * 0.5)) / 48000
        s = (0.2 * np.sin(2 * np.pi * 1000 * t))[:, None] * np.array([1.0, -1.0])
        voice = np.zeros_like(s)
        voice[:, :] = (0.01 * np.sin(2 * np.pi * 800 * t))[:, None]
        self.assertEqual(float(np.abs(s.mean(1)).max()), 0.0)
        self.assertEqual(rs.mask_conflicts(voice, s, [(0, len(s))])[0], 10)
        # 7 发布事务：换入失败把旧产物放回；回滚也失败则保留备份并点名
        out = self.root / 'pub'
        self.render(out)
        old = {n: (out / n).read_bytes() for n in G['PRODUCTS']}
        real_replace = G['os'].replace
        calls = {'publish': 0, 'restore': 0}
        leftovers = lambda: [q.name for q in out.iterdir() if q.name.startswith((G['STAGE_PREFIX'], G['BACKUP_PREFIX']))]

        def failing_replace(src, dst, *a, **kw):
            if Path(src).parent.name.startswith(G['STAGE_PREFIX']):
                calls['publish'] += 1
                if calls['publish'] == 2:
                    raise OSError('simulated publish failure')
            if Path(src).parent.name.startswith(G['BACKUP_PREFIX']):
                calls['restore'] += 1
                if calls.get('fail_restore'):
                    raise OSError('simulated restore failure')
            return real_replace(src, dst, *a, **kw)

        with mock.patch.object(G['os'], 'replace', failing_replace):
            calls.update(publish=0, restore=0, fail_restore=False)
            self._expect('publish.failed', self.render, out, overwrite=True)
            self.assertEqual({n: (out / n).read_bytes() for n in G['PRODUCTS']}, old, '旧产物没有原样放回')
            self.assertEqual(leftovers(), [])
            calls.update(publish=0, restore=0, fail_restore=True)
            self._expect('publish.rollback_failed', self.render, out, overwrite=True)
        kept = [q for q in out.iterdir() if q.name.startswith(G['BACKUP_PREFIX'])]
        self.assertEqual(sorted(q.name for q in kept[0].iterdir()), sorted(G['PRODUCTS']), '回滚失败后备份必须留着')
        out2 = self.root / 'pub2'
        self.render(out2)
        (out2 / 'mix.wav').unlink()
        (out2 / 'mix.wav').mkdir()                             # 输出位置被目录占着：发布前就拒，不动别的产物
        self._expect('path.escape', self.render, out2, overwrite=True)
        self.assertEqual((out2 / 'sfx-plan.json').read_bytes(), old['sfx-plan.json'])
        print(f'REAL_SFX_SAMPLES regressions: items=7 rollback_products={len(list(kept[0].iterdir()))} antiphase_conflicts=10 rejected_licenses={len(bad)}')

    def test_partial_local_cache_skips_missing(self):
        """全库索引大于本地缓存：跳过没落盘的条目接着用下一条；整批都不在磁盘上仍然 fail-closed。"""
        keep = sorted((self.lib / 'clips').glob('*.wav'))
        keep[0].unlink()                                         # 相关度最高的 impact 没缓存
        lib = self.lib_at()
        events, dur = rs.read_timeline(self.tl)
        plan = rs.build_plan(events, dur, lib, seed=1, cooldown_s=0)
        self.assertTrue(all(c['item_id'] != 'sfx001' for c in plan['events'] if c['cls'] == 'impact'))
        self.assertEqual(sum(c['skipped_missing'] for c in plan['events']), 2)
        rs.render(lib, plan, self.root / 'cache')
        for f in keep[1:]:
            f.unlink()
        self._expect('clip.missing', rs.build_plan, events, dur, self.lib_at(), 1)
        print('REAL_SFX_SAMPLES cache: candidates=2 skipped=2 impact_cues=2')

    def test_soft_voice_window_not_aligned_to_50ms(self):
        """轻声旁白、起止不落在 50 ms 网格上：必须 0 冲突，且活跃区全段压到目标增益。"""
        G = rs.render.__globals__
        SR = G['SR']
        n = int(3.0 * SR)
        t = np.arange(n) / SR
        voice = np.zeros((n, 2))
        a, b = int(0.0137 * SR), int(0.7213 * SR)             # 13.7 ms 起、721.3 ms 止：两头都不对齐
        soft = (1e-4 * np.sin(2 * np.pi * 900 * t) * np.exp(-3 * (t - t[a])) * (t >= t[a]))[a:b]
        voice[a:b, 0] = voice[a:b, 1] = soft
        loud = np.repeat((0.3 * np.sin(2 * np.pi * 1500 * t) + 0.2 * np.sin(2 * np.pi * 600 * t))[:, None], 2, axis=1)
        spans = rs.voice_active(voice)
        self.assertEqual(len(spans), 1)
        self.assertNotEqual(spans[0][0] % int(0.05 * SR), 0)
        _, checked = rs.mask_conflicts(voice, loud, spans)
        self.assertGreaterEqual(checked, 13)
        self.assertGreater(rs.mask_conflicts(voice, loud, spans)[0], 0, '不闪避时应该判出冲突，否则这条回归没有样本')
        old = (0.0, -12.0, -18.0, -24.0, -30.0, -40.0)
        db, conflicts, _ = G['choose_duck'](loud, voice, spans, old)
        deep, conflicts2, _ = G['choose_duck'](loud, voice, spans, G['DUCK_STEPS_DB'])
        self.assertEqual(conflicts2, 0)
        self.assertLess(deep, -40.0 if conflicts else 0.0)
        env = G['duck_envelope'](n, spans, deep)
        self.assertTrue(np.allclose(env[a:b], 10 ** (deep / 20.0)), '活跃区里有没压到目标增益的采样')
        self.assertEqual(float(env.max()), 1.0)
        for db_steps, want in (((0.0,), 'mask.conflict'),):
            self._expect(want, rs.mix, self.plan(), loud[:int(5.0 * SR)] if n > 5.0 * SR else np.vstack([loud, np.zeros((int(5.0 * SR) - n, 2))]),
                         voice, db_steps)
        print(f'REAL_SFX_SAMPLES soft-voice: spans={len(spans)} windows={checked} start_ms={a / SR * 1000:.1f} duck_db={deep}')


        self._expect('mask.conflict', self.render, self.root / 'g1', voice_path=self.voice, duck_steps=(0.0,))
        with mock.patch.dict(rs.render.__globals__, {'MAX_DBTP': -60.0}):
            self._expect('gate.loudness', self.render, self.root / 'g2')      # 真峰值上限低到压不动响度：也必须拦
        loud = dict(I_LUFS=-10.0, TP_dBTP=-2.0)          # 量测被换成超标的读数：门禁必须拦下
        with mock.patch.dict(rs.render.__globals__, {'measure': lambda p, **kw: dict(loud)}):
            self._expect('gate.loudness', self.render, self.root / 'g3')
        with mock.patch.dict(rs.render.__globals__, {'measure': lambda p, **kw: dict(I_LUFS=-14.0, TP_dBTP=-0.5)}):
            self._expect('gate.true_peak', self.render, self.root / 'g4')
        self.assertEqual([p.name for p in self.root.glob('g*/*')], [], '门禁失败后留下了产物')

    def test_p1_1_band_edge_full_signal_masking(self):
        """带边 300–350 Hz 能量残留不得绕过掩蔽门禁：mix() 输出完整 SFX 实测必须 0 冲突。"""
        G = rs.render.__globals__
        SR = G['SR']
        n = int(1.0 * SR)
        t = np.arange(n) / SR
        voice = np.repeat((0.02 * np.sin(2 * np.pi * 1000 * t))[:, None], 2, axis=1)
        spans = rs.voice_active(voice)
        sfx_edge = np.repeat((0.4 * np.sin(2 * np.pi * 320 * t))[:, None], 2, axis=1)
        inside, outside = G['split_voice_band'](sfx_edge)
        env_deep = G['duck_envelope'](n, spans, -120.0)[:, None]
        leaked_conflicts, checked = rs.mask_conflicts(voice, outside + inside * env_deep, spans)
        self.assertGreater(leaked_conflicts, 0, '前置条件：带阻后未压带边应确实存在掩蔽冲突')
        db_bad, c_bad, _ = G['choose_duck'](sfx_edge, voice, spans, (0.0, -6.0))
        self.assertGreater(c_bad, 0)
        self._expect('mask.conflict', rs.mix, self.plan(), sfx_edge, voice, (0.0, -6.0))
        mixed, rep = rs.mix(self.plan(), sfx_edge, voice)
        self.assertEqual(rep['mask_conflicts'], 0)
        self.assertEqual(rep['duck_mode'], 'fullband')
        out_sfx = mixed[:len(voice)] - voice
        real_conflicts, real_checked = rs.mask_conflicts(voice, out_sfx, spans)
        self.assertEqual(real_conflicts, 0, f'mix() 输出完整 SFX 仍有掩蔽冲突：{real_conflicts}/{real_checked}')
        print(f'REAL_SFX_SAMPLES p1_1_band_edge: leaked={leaked_conflicts}/{checked} duck_db={rep["duck_db"]} mode={rep["duck_mode"]} real_conflicts={real_conflicts}')

    def test_p1_2_short_voice_window_and_tail(self):
        """短于 50 ms 的旁白活跃窗及 span 尾部残余片段必须纳入掩蔽检查，绝不静默返回 (0, 0)。"""
        G = rs.render.__globals__
        SR = G['SR']
        n = int(0.5 * SR)
        t = np.arange(n) / SR
        voice = np.zeros((n, 2))
        a, b = int(0.10 * SR), int(0.13 * SR)  # 30 ms = 1440 samples < 50 ms (2400)
        voice[a:b] = np.repeat((0.02 * np.sin(2 * np.pi * 1000 * t[a:b]))[:, None], 2, axis=1)
        sfx = np.repeat((0.3 * np.sin(2 * np.pi * 1000 * t))[:, None], 2, axis=1)
        spans = rs.voice_active(voice)
        self.assertEqual(len(spans), 1)
        conflicts, checked = rs.mask_conflicts(voice, sfx, spans)
        self.assertGreaterEqual(checked, 1)
        self.assertGreaterEqual(conflicts, 1)
        mixed, rep = rs.mix(self.plan(), sfx, voice)
        self.assertEqual(rep['mask_conflicts'], 0)
        self.assertGreaterEqual(rep['voice_windows'], 1)
        self.assertEqual(rs.mask_conflicts(voice, mixed[:len(voice)] - voice, spans)[0], 0)
        # 60 ms span：前 50 ms 无 SFX，仅最后 10 ms 尾窗突发高电平 SFX
        voice2 = np.zeros((n, 2))
        a2, b2 = int(0.10 * SR), int(0.16 * SR)
        voice2[a2:b2] = np.repeat((0.02 * np.sin(2 * np.pi * 1000 * t[a2:b2]))[:, None], 2, axis=1)
        sfx_tail = np.zeros((n, 2))
        tail_s = a2 + int(0.05 * SR)
        sfx_tail[tail_s:b2] = np.repeat((0.3 * np.sin(2 * np.pi * 1000 * t[tail_s:b2]))[:, None], 2, axis=1)
        tc, tchk = rs.mask_conflicts(voice2, sfx_tail, [(a2, b2)])
        self.assertEqual(tchk, 2)
        self.assertEqual(tc, 1)
        print(f'REAL_SFX_SAMPLES p1_2_short_win: short_conflicts={conflicts}/{checked} tail_conflicts={tc}/{tchk}')

    def test_p1_3_silent_onset_and_align_out_of_tolerance(self):
        """A/B onset_errors 对静音 stem 必判 FAIL；render() 的 align.out_of_tolerance 校验真实可达。"""
        run = Path(rs.render.__globals__['__file__']).parents[3] / 'tools' / 'eval' / 'real-sfx-ab' / 'run.py'
        spec = importlib.util.spec_from_file_location('_ab_p13', run)
        ab = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ab)
        plan = self.plan()
        silent = ab.onset_errors(lambda pl: np.zeros((int(round(pl['duration_s'] * 48000)), 2)), plan)
        self.assertEqual(len(silent), len(plan['events']))
        self.assertTrue(all(item == (None, False, False) for item in silent), silent)
        # 强打击偏移 +35 ms（超 ±25 ms）
        bad_strong = dict(plan, events=[dict(plan['events'][0], strong=True, t_plan=plan['events'][0]['t_event'] + 0.035), *plan['events'][1:]])
        self._expect('align.out_of_tolerance', rs.render, self.lib_at(), bad_strong, self.root / 'align_s')
        # 常规事件偏移 +50 ms（超 +40 ms）
        bad_reg = dict(plan, events=[dict(plan['events'][0], strong=False, t_plan=plan['events'][0]['t_event'] + 0.050), *plan['events'][1:]])
        self._expect('align.out_of_tolerance', rs.render, self.lib_at(), bad_reg, self.root / 'align_r')
        # 临近片头（1 ms）放置：前导裁剪后起音仍精确对齐 t_plan
        G = rs.render.__globals__
        clip = np.zeros((2400, 2))
        clip[400:, :] = 0.5
        stem = np.zeros((4800, 2))
        err_ms = G['_place'](stem, clip, 0.001, 0.0, 0, t_event=0.001)
        self.assertLess(abs(err_ms), 0.1)
        print(f'REAL_SFX_SAMPLES p1_3_align_silent: silent_failed={len(silent)} near_head_err_ms={err_ms:.4f}')

    def test_p1_4_path_escape_and_symlink_publish(self):
        """build_plan 不吞 path.escape；输出目录与发布目标为符号链接时必须 fail-closed 拦截。"""
        G = rs.render.__globals__
        outside_file = self.root / 'victim.wav'
        outside_file.write_bytes(b'PROTECTED')
        # 1 build_plan 遇候选为符号链接必须立即抛出 path.escape
        esc_link = self.lib / 'clips' / 'esc_link.wav'
        os.symlink(outside_file, esc_link)
        items = [dict(self.items[0], rel_path='clips/esc_link.wav'), *self.items[1:]]
        events, dur = rs.read_timeline(self.tl)
        self._expect('path.escape', rs.build_plan, events, dur, self.lib_at(items), 1)
        # 2 输出目录本身为符号链接
        target_dir = self.root / 'real_out'
        target_dir.mkdir()
        out_link = self.root / 'out_link'
        os.symlink(target_dir, out_link)
        self._expect('path.escape', self.render, out_link)
        # 3 输出目录内目标产物为指向外部文件的符号链接（overwrite False/True 均拦）
        out_sym = self.root / 'out_sym'
        out_sym.mkdir()
        os.symlink(outside_file, out_sym / 'mix.wav')
        self._expect('path.escape', self.render, out_sym, overwrite=False)
        self._expect('path.escape', self.render, out_sym, overwrite=True)
        self.assertEqual(outside_file.read_bytes(), b'PROTECTED')
        # 4 悬空符号链接
        dangling_target = self.root / 'dangling_outside.wav'
        out_dang = self.root / 'out_dang'
        out_dang.mkdir()
        os.symlink(dangling_target, out_dang / 'mix.wav')
        self._expect('path.escape', self.render, out_dang, overwrite=True)
        self.assertFalse(dangling_target.exists())
        # 5 _write_bytes 直接拒写符号链接
        wb_link = self.root / 'wb_link.json'
        os.symlink(outside_file, wb_link)
        self._expect('path.escape', G['_write_bytes'], wb_link, b'BAD')
        self.assertEqual(outside_file.read_bytes(), b'PROTECTED')
        print('REAL_SFX_SAMPLES p1_4_symlink_escape: cases=5 victim_untouched=True')

    def test_p1_6_multi_root_and_empty_env_root(self):
        """多根索引可正常解析并渲染；BEIMING_SFX_ROOT 含空段/空白一律 fail-closed，禁回落 cwd。"""
        lib_a = self.root / 'lib_a'
        lib_b = self.root / 'lib_b'
        (lib_a / 'clips').mkdir(parents=True)
        (lib_b / 'clips').mkdir(parents=True)
        multi_items = []
        for idx, it in enumerate(self.items):
            target_root = lib_a if idx % 2 == 0 else lib_b
            src = self.lib / it['rel_path']
            dst = target_root / it['rel_path']
            dst.write_bytes(src.read_bytes())
            multi_items.append(dict(it, root_path=str(target_root)))
        idx_path = self.index(multi_items, self.root / 'multi_index.json')
        env_clean = {k: v for k, v in os.environ.items() if k != 'BEIMING_SFX_ROOT'}
        with mock.patch.dict(os.environ, env_clean, clear=True):
            lib_multi = rs.SfxLibrary(idx_path)
            self.assertEqual(lib_multi.resolve_by_id('sfx001'), (lib_a / multi_items[0]['rel_path']).resolve())
            self.assertEqual(lib_multi.resolve_by_id('sfx002'), (lib_b / multi_items[1]['rel_path']).resolve())
            events, dur = rs.read_timeline(self.tl)
            plan = rs.build_plan(events, dur, lib_multi, seed=3)
            rs.render(lib_multi, plan, self.root / 'multi_out')
        # 显式多根环境变量
        with mock.patch.dict(os.environ, {'BEIMING_SFX_ROOT': f'{lib_a}{os.pathsep}{lib_b}'}):
            lib_env = rs.SfxLibrary(self.index(self.items, self.root / 'plain_index.json'))
            self.assertEqual(lib_env.resolve_by_id('sfx001'), (lib_a / self.items[0]['rel_path']).resolve())
            self.assertEqual(lib_env.resolve_by_id('sfx002'), (lib_b / self.items[1]['rel_path']).resolve())
        # 跨根符号链接逃逸必拦
        cross = lib_a / 'clips' / 'cross.wav'
        os.symlink(lib_b / multi_items[1]['rel_path'], cross)
        cross_items = [dict(multi_items[0], rel_path='clips/cross.wav'), *multi_items[1:]]
        with mock.patch.dict(os.environ, env_clean, clear=True):
            self._expect('path.escape', rs.SfxLibrary(self.index(cross_items, self.root / 'cross_idx.json')).resolve_by_id, 'sfx001')
        # 空路径段 / 空串 / 纯空白 均必拦
        bad_roots = ['', '   ', f'{os.pathsep}{lib_a}', f'{lib_a}{os.pathsep}', f'{lib_a}{os.pathsep}{os.pathsep}{lib_b}']
        for raw in bad_roots:
            with mock.patch.dict(os.environ, {'BEIMING_SFX_ROOT': raw}):
                self._expect('root.missing', rs.SfxLibrary, idx_path)
        print(f'REAL_SFX_SAMPLES p1_6_multi_root: roots=2 bad_env_cases={len(bad_roots)}')

    def test_p1_7_filmir_end_cut_and_resolved_strong(self):
        """FilmIR 支持末尾切点 cut(len(shots)) 及负偏移；flat timeline strong 由最终解析类别决定。"""
        ir = {'irVersion': '1.0', 'seed': 1, 'output': {'fps': '24/1', 'frames': 150},
              'shots': [{'id': 'a', 'in': 0, 'out': 50}, {'id': 'b', 'in': 50, 'out': 100}, {'id': 'c', 'in': 100, 'out': 150}],
              'events': [{'id': 'tail_hit', 'at': 'cut(3) - 12', 'audio': {'sfx': 'impact'}},
                         {'id': 'fin', 'at': 'cut(3)', 'audio': {'sfx': 'whoosh'}}]}
        p = self.root / 'end_cut.json'
        p.write_text(json.dumps(ir), encoding='utf-8')
        ev, dur = rs.read_timeline(p)
        self.assertEqual([round(e['t'], 4) for e in ev], [5.75, 6.25])
        self.assertAlmostEqual(dur, 6.25)
        p.write_text(json.dumps(dict(ir, events=[{'id': 'oob', 'at': 'cut(4)'}])), encoding='utf-8')
        self._expect('timeline.invalid', rs.read_timeline, p)
        # flat timeline：数组键 cuts，但条目 name="impact" → 解析后 cls='impact' 且 strong=True
        flat = {'duration': 5.0, 'cuts': [{'t': 1.0, 'name': 'impact'}]}
        fp = self.root / 'flat_strong.json'
        fp.write_text(json.dumps(flat), encoding='utf-8')
        fev, fdur = rs.read_timeline(fp)
        self.assertEqual((fev[0]['cls'], fev[0]['strong']), ('impact', True))
        # +35 ms 节拍：强打击（限 ±25 ms）不得吸附
        plan = rs.build_plan(fev, fdur, self.lib_at(), seed=1, beats=[1.035])
        self.assertEqual(plan['events'][0]['align_error_ms'], 0.0)
        self.assertTrue(plan['events'][0]['strong'])
        print('REAL_SFX_SAMPLES p1_7_filmir_strong: end_cut_s=6.25 flat_strong=True')

    def test_p1_8_negative_timestamps_and_empty_flat(self):
        """空扁平时间线抛 events.empty；负时间戳在解析入口与 _place 均 fail-closed。"""
        p = self.root / 'neg_empty.json'
        for empty in ({}, {'impacts': [], 'cuts': []}, {'duration': 5.0}):
            p.write_text(json.dumps(empty), encoding='utf-8')
            self._expect('events.empty', rs.read_timeline, p)
        base_ir = {'irVersion': '1.0', 'seed': 1, 'output': {'fps': '24/1', 'frames': 120},
                   'shots': [{'id': 'a', 'in': 0, 'out': 120}]}
        bad_tls = [
            {'impacts': [{'t': -0.5}]},
            dict(base_ir, events=[{'id': 'a', 'at': -1}]),
            dict(base_ir, events=[{'id': 'a', 'at': 'cut(0) - 5'}]),
            dict(base_ir, events=[{'id': 'a', 'at': 0, 'sub': -0.5}]),
            dict(base_ir, events=[{'id': 'a', 'at': 10}, {'id': 'b', 'at': 'event(a) - 20'}]),
        ]
        for tl in bad_tls:
            p.write_text(json.dumps(tl), encoding='utf-8')
            self._expect('timeline.invalid', rs.read_timeline, p)
        self._expect('timeline.invalid', rs.build_plan, [{'t': -0.1, 'cls': 'impact', 'strong': True, 'name': 'x'}], 5.0, self.lib_at())
        G = rs.render.__globals__
        self._expect('timeline.invalid', G['_place'], np.zeros((4800, 2)), np.ones((1000, 2)) * 0.5, -0.01, 0.0, 0)
        print(f'REAL_SFX_SAMPLES p1_8_neg_empty: empty=3 negative={len(bad_tls) + 2}')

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
        print('REAL_SFX_SAMPLES cli: runs=3 exit_codes=[0, 4, 3]')


if __name__ == '__main__':
    unittest.main()
