# -*- coding: utf-8 -*-
"""audio/check.py 的回归测试：成片响度这一项跑不了（PATH 里没有 sh、sh 起不来）时，要把原因记进 problems、
其余各项照常测完、照常写出 audio/check/report.json，而不是带着 traceback 崩掉、连报告都没有（R47 门禁引入的回归）。

把 audio/、engine/audio/、engine/render/mux.sh 与它依赖的渲染器目录拷到临时目录，先跑一遍 mix.py 生成 out/mix.wav 和分轨，
再换不同的 PATH 跑 check.py（每次约 5 秒），不碰仓库里的产物。
用法（仓库根）：python -m unittest audio.test_check
需要 ffmpeg 与 ffprobe；用符号链接搭“只有 ffmpeg / ffprobe 的 PATH”，所以只在 POSIX 上跑。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SKIP = shutil.ignore_patterns('stems', 'check', 'samples', '__pycache__', 'test_*.py')


def copy_renderer_tree(dst):
    """mux.sh 转交的渲染器要带的路径：和 tests/render/helpers.mjs 读同一份清单（tests/render/partial-trees.json）"""
    with open(os.path.join(ROOT, 'tests', 'render', 'partial-trees.json'), encoding='utf-8') as f:
        paths = json.load(f)['renderer']
    for rel in paths:
        src, to = os.path.join(ROOT, *rel.split('/')), os.path.join(dst, *rel.split('/'))
        if os.path.isdir(src):
            shutil.copytree(src, to, ignore=SKIP, dirs_exist_ok=True)
        else:
            os.makedirs(os.path.dirname(to), exist_ok=True)
            shutil.copy(src, to)
FFMPEG, FFPROBE = shutil.which('ffmpeg'), shutil.which('ffprobe')


@unittest.skipUnless(os.name == 'posix' and FFMPEG and FFPROBE, '需要 POSIX 和 ffmpeg / ffprobe')
class TestCheckWhenMuxCannotRun(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.td = tempfile.mkdtemp(prefix='beiming-check-')
        shutil.copytree(HERE, os.path.join(cls.td, 'audio'), ignore=SKIP)
        os.makedirs(os.path.join(cls.td, 'engine', 'render'))
        shutil.copytree(os.path.join(ROOT, 'engine', 'audio'), os.path.join(cls.td, 'engine', 'audio'), ignore=SKIP)
        shutil.copy(os.path.join(ROOT, 'engine', 'render', 'mux.sh'), os.path.join(cls.td, 'engine', 'render'))
        # mux.sh 是 node engine/render/lib/mux.mjs 的薄壳（P04）：连同它 import 的几处一起拷
        copy_renderer_tree(cls.td)
        cls.env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1', PYTHONIOENCODING='utf-8')
        r = subprocess.run([sys.executable, os.path.join(cls.td, 'audio', 'mix.py')], cwd=cls.td, env=cls.env,
                           capture_output=True, encoding='utf-8', errors='replace')
        if r.returncode != 0:
            shutil.rmtree(cls.td, ignore_errors=True)
            raise RuntimeError(f'mix.py 没跑通：{r.stderr[-800:]}')

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.td, ignore_errors=True)

    def bin_dir(self):
        """只放 ffmpeg / ffprobe 的 PATH 目录：模拟 Windows 的 PowerShell / cmd 里直接跑 python audio/check.py"""
        d = tempfile.mkdtemp(dir=self.td, prefix='bin-')
        os.symlink(FFMPEG, os.path.join(d, 'ffmpeg'))
        os.symlink(FFPROBE, os.path.join(d, 'ffprobe'))
        return d

    def run_check(self, path):
        """用给定的 PATH 跑 check.py → (CompletedProcess, report 或 None)"""
        rep = os.path.join(self.td, 'audio', 'check', 'report.json')
        if os.path.exists(rep):
            os.remove(rep)
        r = subprocess.run([sys.executable, os.path.join(self.td, 'audio', 'check.py')], cwd=self.td,
                           env=dict(self.env, PATH=path), capture_output=True, encoding='utf-8', errors='replace')
        if not os.path.exists(rep):
            return r, None
        with open(rep, encoding='utf-8') as f:
            return r, json.load(f)

    def assert_reported(self, r, rep):
        self.assertNotIn('Traceback', r.stderr, r.stderr[-1500:])
        self.assertIsNotNone(rep, f'没有写出 audio/check/report.json：{r.stderr[-800:]}')
        self.assertEqual(r.returncode, 1, r.stderr[-800:])
        self.assertFalse(rep['ok'])
        self.assertFalse(rep['deliverable']['ok'])
        self.assertTrue(any(p.startswith('成片响度测不了：') for p in rep['problems']), rep['problems'])
        for k in ('format', 'ebur128', 'mux_loudnorm', 'band_rel_db', 'edges', 'stereo', 'stems', 'figures'):
            self.assertIn(k, rep, f'{k} 这一项没测')
        # 探针根本没跑成时，不拿 loudnorm 第一遍的测量偏差去“解释”成片不达标
        self.assertFalse(any('loudnorm' in w for w in rep['warnings']), rep['warnings'])

    def test_missing_sh_still_writes_report(self):
        """PATH 里只有 ffmpeg / ffprobe：成片响度记成“找不到 sh”，退出码 1，报告照常写出"""
        r, rep = self.run_check(self.bin_dir())
        self.assert_reported(r, rep)
        self.assertIn('找不到 sh', rep['deliverable']['error'])
        self.assertIn('找不到 sh', r.stderr)

    def test_sh_that_cannot_start_still_writes_report(self):
        """PATH 里的 sh 根本起不来（不是可执行格式）：同样记进 problems，不抛异常"""
        d = self.bin_dir()
        with open(os.path.join(d, 'sh'), 'wb') as f:
            f.write(b'\x00\x01\x02 not an executable\n')
        os.chmod(os.path.join(d, 'sh'), 0o755)
        r, rep = self.run_check(d)
        self.assert_reported(r, rep)
        self.assertIn('error', rep['deliverable'])

    @unittest.skipUnless(shutil.which('sh'), '需要 sh')
    def test_normal_path_runs_mux(self):
        """正常的 PATH：真的跑了 mux.sh 并测到成片响度；退出码与报告的 ok 一致"""
        r, rep = self.run_check(os.environ.get('PATH', os.defpath))
        self.assertNotIn('Traceback', r.stderr, r.stderr[-1500:])
        self.assertIsNotNone(rep, f'没有写出 audio/check/report.json：{r.stderr[-800:]}')
        self.assertNotIn('error', rep['deliverable'], rep['deliverable'].get('error'))
        self.assertIn('I_LUFS', rep['deliverable'])
        self.assertEqual(r.returncode, 0 if rep['ok'] else 1, rep['problems'])

    def test_strict_missing_stems_does_not_crash_and_fails_ui_snr_gate(self):
        """仅有 out/mix.wav 而缺少 audio/stems/ 时，画图不崩，门禁按规则将 audio.ui-snr 判失败并退出 4"""
        stems_dir = os.path.join(self.td, 'audio', 'stems')
        stems_bak = os.path.join(self.td, 'audio', 'stems.bak')
        overview = os.path.join(self.td, 'audio', 'check', 'overview.png')
        qa_path = os.path.join(self.td, 'audio', 'check', 'qa.json')
        rep_path = os.path.join(self.td, 'audio', 'check', 'report.json')
        for p in (overview, qa_path, rep_path):
            if os.path.exists(p):
                os.remove(p)
        os.rename(stems_dir, stems_bak)
        try:
            r = subprocess.run(
                [sys.executable, os.path.join(self.td, 'audio', 'check.py'), '--strict', '--json'],
                cwd=self.td,
                env=self.env,
                capture_output=True,
                encoding='utf-8',
                errors='replace',
            )
            self.assertNotIn('Traceback', r.stderr, r.stderr[-1500:])
            self.assertNotIn('LibsndfileError', r.stderr, r.stderr[-1500:])
            self.assertEqual(r.returncode, 4, r.stderr[-1500:])
            env = json.loads(r.stdout)
            self.assertEqual(env['schemaVersion'], 1)
            self.assertFalse(env['ok'])
            self.assertEqual(env['exitCode'], 4)
            self.assertEqual(env['command'], 'audio:check')
            self.assertEqual(env['error']['code'], 'contract.audio-check')
            self.assertIn('audio.ui-snr', env['data']['summary']['hardFailures'])
            self.assertTrue(os.path.exists(overview), '缺分轨时仍应生成 overview.png')
            self.assertTrue(os.path.exists(qa_path), '缺分轨时应写出门禁报告 qa.json')
            self.assertTrue(os.path.exists(rep_path), '缺分轨时应写出 report.json')
        finally:
            os.rename(stems_bak, stems_dir)


class TestCheckStrictJsonErrors(unittest.TestCase):
    """--strict --json 缺输入或缺少 ffmpeg 时也必须向 stdout 输出合法 JSON 信封并退出 3。"""

    def _make_minimal_tree(self, td):
        shutil.copytree(HERE, os.path.join(td, 'audio'), ignore=SKIP)
        shutil.copytree(os.path.join(ROOT, 'engine', 'audio'), os.path.join(td, 'engine', 'audio'), ignore=SKIP)
        shutil.copytree(os.path.join(ROOT, 'tools', 'lib'), os.path.join(td, 'tools', 'lib'), ignore=SKIP)
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1', PYTHONIOENCODING='utf-8')
        return env

    def test_strict_json_missing_mix_emits_envelope_and_exits_3(self):
        with tempfile.TemporaryDirectory(prefix='beiming-check-nomix-') as td:
            env = self._make_minimal_tree(td)
            r = subprocess.run(
                [sys.executable, os.path.join(td, 'audio', 'check.py'), '--strict', '--json'],
                cwd=td,
                env=env,
                capture_output=True,
                encoding='utf-8',
                errors='replace',
            )
            self.assertEqual(r.returncode, 3, r.stderr)
            obj = json.loads(r.stdout)
            self.assertEqual(obj['schemaVersion'], 1)
            self.assertFalse(obj['ok'])
            self.assertEqual(obj['exitCode'], 3)
            self.assertEqual(obj['command'], 'audio:check')
            self.assertTrue(obj['error']['code'].startswith('env.'), obj['error'])
            self.assertTrue(obj['error']['message'])

    def test_strict_json_missing_ffmpeg_emits_envelope_and_exits_3(self):
        import numpy as np
        import soundfile as sf

        with tempfile.TemporaryDirectory(prefix='beiming-check-noff-') as td:
            env = self._make_minimal_tree(td)
            os.makedirs(os.path.join(td, 'out'), exist_ok=True)
            sf.write(os.path.join(td, 'out', 'mix.wav'), np.zeros((4800, 2), dtype=np.float64), 48000, subtype='PCM_24')
            env['FFMPEG'] = os.path.join(td, 'no-such-ffmpeg')
            r = subprocess.run(
                [sys.executable, os.path.join(td, 'audio', 'check.py'), '--strict', '--json'],
                cwd=td,
                env=env,
                capture_output=True,
                encoding='utf-8',
                errors='replace',
            )
            self.assertEqual(r.returncode, 3, r.stderr)
            obj = json.loads(r.stdout)
            self.assertEqual(obj['schemaVersion'], 1)
            self.assertFalse(obj['ok'])
            self.assertEqual(obj['exitCode'], 3)
            self.assertEqual(obj['command'], 'audio:check')
            self.assertTrue(obj['error']['code'].startswith('env.'), obj['error'])
            self.assertTrue(obj['error']['message'])

    def test_check_reuses_cli_rel_without_startswith_dotdot(self):
        """audio/check.py 复用 engine.audio._cli.rel，不手写 startswith('..') 归一化"""
        with open(os.path.join(HERE, 'check.py'), encoding='utf-8') as f:
            src = f.read()
        self.assertIn('_cli.rel(', src)
        self.assertNotIn("os.path.relpath(QA_REPORT, ROOT)", src)
        sys.path.insert(0, ROOT)
        from engine.audio import _cli
        self.assertEqual(_cli.rel(ROOT), '.')
        self.assertEqual(_cli.rel(os.path.join(ROOT, '..foo', 'qa.json')), '..foo/qa.json')


class TestOrchestratedAudioIsolation(unittest.TestCase):
    """编排模式下（设置 BEIMING_AUDIO_OUT / BEIMING_AUDIO_STEMS），audio/mix.py 与 audio/build.py 全部写进运行目录，不覆盖本地 audio/stems、audio/CREDITS、audio/check 与 out/mix.wav。"""

    def _setup_tree(self, td):
        shutil.copytree(HERE, os.path.join(td, 'audio'), ignore=SKIP)
        shutil.copytree(os.path.join(ROOT, 'engine', 'audio'), os.path.join(td, 'engine', 'audio'), ignore=SKIP)
        os.makedirs(os.path.join(td, 'engine', 'render'), exist_ok=True)
        shutil.copy(os.path.join(ROOT, 'engine', 'render', 'mux.sh'), os.path.join(td, 'engine', 'render'))
        copy_renderer_tree(td)
        shutil.copytree(os.path.join(ROOT, 'tools', 'env'), os.path.join(td, 'tools', 'env'), ignore=SKIP, dirs_exist_ok=True)
        with open(os.path.join(td, 'package.json'), 'w', encoding='utf-8') as f:
            f.write('{"name": "beiming-orch-iso", "private": true, "type": "module"}\n')
        sentinels = {
            os.path.join(td, 'out', 'mix.wav'): b'SENTINEL-ROOT-MIX',
            os.path.join(td, 'audio', 'stems', 'amb.wav'): b'SENTINEL-STEM-AMB',
            os.path.join(td, 'audio', 'CREDITS'): b'SENTINEL-LOCAL-CREDITS\n',
            os.path.join(td, 'audio', 'check', 'render.json'): b'{"sentinel":"render"}\n',
            os.path.join(td, 'audio', 'check', 'report.json'): b'{"sentinel":"report"}\n',
            os.path.join(td, 'audio', 'check', 'qa.json'): b'{"sentinel":"qa"}\n',
        }
        for p, data in sentinels.items():
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, 'wb') as f:
                f.write(data)
        return sentinels

    def test_orchestrated_mix_preserves_repo_audio_files(self):
        """无 FFmpeg 环境也可常跑：编排模式直接跑 audio/mix.py 不覆写本地 audio/stems、audio/CREDITS、audio/check 与 out/mix.wav"""
        with tempfile.TemporaryDirectory(prefix='beiming-orch-mix-') as td:
            sentinels = self._setup_tree(td)
            run_audio = os.path.join(td, 'out', 'beiming', 'run1', 'audio')
            env = dict(
                os.environ,
                PYTHONDONTWRITEBYTECODE='1',
                PYTHONIOENCODING='utf-8',
                BEIMING_AUDIO_OUT=os.path.join(run_audio, 'mix.wav'),
                BEIMING_AUDIO_STEMS=os.path.join(run_audio, 'stems'),
            )
            r = subprocess.run([sys.executable, os.path.join(td, 'audio', 'mix.py')], cwd=td, env=env,
                               capture_output=True, encoding='utf-8', errors='replace')
            self.assertEqual(r.returncode, 0, r.stderr[-1500:])
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'mix.wav')))
            for k in ('amb', 'fx', 'kun', 'ui', 'music'):
                self.assertTrue(os.path.exists(os.path.join(run_audio, 'stems', f'{k}.wav')), f'缺少运行目录分轨 {k}.wav')
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'CREDITS')))
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'check', 'render.json')))
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'check', 'elements.npz')))
            for p, data in sentinels.items():
                with open(p, 'rb') as f:
                    self.assertEqual(f.read(), data, f'编排模式 mix.py 覆写了本地文件：{os.path.relpath(p, td)}')

    @unittest.skipUnless(FFMPEG and FFPROBE, '需要 ffmpeg / ffprobe')
    def test_orchestrated_build_preserves_repo_audio_files(self):
        """有 FFmpeg / ffprobe 时：编排模式跑 audio/build.py（含严格自检）全部隔离到运行目录，不覆写本地文件"""
        with tempfile.TemporaryDirectory(prefix='beiming-orch-build-') as td:
            sentinels = self._setup_tree(td)
            run_audio = os.path.join(td, 'out', 'beiming', 'run2', 'audio')
            env = dict(
                os.environ,
                PYTHONDONTWRITEBYTECODE='1',
                PYTHONIOENCODING='utf-8',
                BEIMING_AUDIO_OUT=os.path.join(run_audio, 'mix.wav'),
                BEIMING_AUDIO_STEMS=os.path.join(run_audio, 'stems'),
            )
            r = subprocess.run([sys.executable, os.path.join(td, 'audio', 'build.py')], cwd=td, env=env,
                               capture_output=True, encoding='utf-8', errors='replace')
            self.assertEqual(r.returncode, 0, r.stderr[-1500:])
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'mix.wav')))
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'check', 'report.json')))
            self.assertTrue(os.path.exists(os.path.join(run_audio, 'check', 'qa.json')))
            for p, data in sentinels.items():
                with open(p, 'rb') as f:
                    self.assertEqual(f.read(), data, f'编排模式 build.py 覆写了本地文件：{os.path.relpath(p, td)}')


if __name__ == '__main__':
    unittest.main()
