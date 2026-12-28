import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'tools' / 'check_directing_docs.py'
spec = importlib.util.spec_from_file_location('check_directing_docs', SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def run_cli(*args):
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding='utf-8',
    )


class CheckDirectingDocsTests(unittest.TestCase):
    def test_help_prints_usage_and_exits_zero(self):
        for flag in ('-h', '--help'):
            with self.subTest(flag=flag):
                r = run_cli(flag)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertIn('用法', r.stdout)
                self.assertNotIn('问题数', r.stdout)

    def test_nonexistent_or_file_path_exits_two(self):
        with tempfile.TemporaryDirectory(prefix='directing-docs-test-') as tmp:
            base = Path(tmp)
            missing = base / 'does-not-exist'
            r = run_cli(str(missing))
            self.assertEqual(r.returncode, 2, f'stdout={r.stdout!r} stderr={r.stderr!r}')
            self.assertTrue(r.stderr.strip())

            single_file = base / 'doc.md'
            single_file.write_text('# 正常\n', encoding='utf-8')
            r_file = run_cli(str(single_file))
            self.assertEqual(r_file.returncode, 2, f'stdout={r_file.stdout!r} stderr={r_file.stderr!r}')
            self.assertTrue(r_file.stderr.strip())

            with self.assertRaises(OSError):
                mod.scan(missing)
            with self.assertRaises(OSError):
                mod.scan(single_file)

    def test_unknown_option_and_extra_arguments_exit_two(self):
        with tempfile.TemporaryDirectory(prefix='directing-docs-test-') as tmp:
            for argv in (('--no-such-option',), ('-x',), ('--self-test', tmp), (tmp, tmp)):
                with self.subTest(argv=argv):
                    r = run_cli(*argv)
                    self.assertEqual(r.returncode, 2, f'stdout={r.stdout!r} stderr={r.stderr!r}')
                    self.assertTrue(r.stderr.strip())

    def test_valid_directory_and_self_test(self):
        self.assertEqual(run_cli('--self-test').returncode, 0)
        with tempfile.TemporaryDirectory(prefix='directing-docs-test-') as tmp:
            base = Path(tmp)
            (base / 'clean.md').write_text('# 规范\n一切正常。\n', encoding='utf-8')
            ok = run_cli(str(base))
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn('问题数 0', ok.stdout)

            (base / 'bad.md').write_text('# 正文\n用 UTS 做测试\n', encoding='utf-8')
            bad = run_cli(str(base))
            self.assertEqual(bad.returncode, 1, bad.stderr)
            self.assertIn('问题数 1', bad.stdout)

    def test_stale_placeholder_card_guard(self):
        with tempfile.TemporaryDirectory(prefix='directing-cards-test-') as tmp:
            root = Path(tmp)
            repro = root / 'beiming' / 'cards' / 'post' / 'demo-repro'
            meas = root / 'beiming' / 'cards' / 'shading' / 'demo-meas'
            readonly = root / 'beiming' / 'cards' / 'delivery' / 'demo-read'
            for d, lvl in ((repro, 'reproduced'), (meas, 'measured'), (readonly, 'read')):
                d.mkdir(parents=True)
                (d / 'card.json').write_text(json.dumps({'status': [{'level': lvl}]}), encoding='utf-8')

            docs = root / 'routes' / 'directing'
            docs.mkdir(parents=True)
            (docs / 'ok.md').write_text(
                '# 正文\n已有[已落地工艺卡](../../beiming/cards/post/demo-repro/card.json)；未接入（[占位卡：待实现](../../beiming/cards/delivery/demo-read/card.json)，只读过，尚未接入渲染）\n',
                encoding='utf-8',
            )
            ok = run_cli(str(docs))
            self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
            self.assertIn('问题数 0', ok.stdout)

            (docs / 'stale_repro.md').write_text(
                '# 正文\n- 待建（占位卡：[风格卡](../../beiming/cards/post/demo-repro/card.json)，只读过，尚未接入渲染）\n',
                encoding='utf-8',
            )
            (docs / 'stale_meas.md').write_text(
                '# 正文\n详见（[测量卡](../../beiming/cards/shading/demo-meas/card.json)，只读过）\n',
                encoding='utf-8',
            )
            bad = run_cli(str(docs))
            self.assertEqual(bad.returncode, 1, bad.stdout + bad.stderr)
            self.assertIn('问题数 2', bad.stdout)
            self.assertIn('reproduced', bad.stdout)
            self.assertIn('measured', bad.stdout)


class OpenCoreLawsAndCatalogTests(unittest.TestCase):
    """四本导演法则与范例索引的确定性门禁：每条红线都有必红负测。"""

    def fixture(self, tmp):
        base = Path(tmp)
        mod.write_open_core_fixture(base)
        return base

    def assert_red(self, base, needle):
        r = run_cli(str(base))
        self.assertEqual(r.returncode, 1, f'应当必红：{needle}\nstdout={r.stdout!r} stderr={r.stderr!r}')
        self.assertIn(needle, r.stdout)

    def mutate_catalog(self, base, fn):
        f = base / mod.CATALOG_NAME
        doc = json.loads(f.read_text(encoding='utf-8'))
        fn(doc)
        f.write_text(json.dumps(doc, ensure_ascii=False), encoding='utf-8')

    def test_fixture_baseline_is_green(self):
        with tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
            r = run_cli(str(self.fixture(tmp)))
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn('问题数 0', r.stdout)

    def test_real_repo_laws_and_catalog_are_green(self):
        laws = ROOT / 'routes' / 'directing' / 'laws'
        for name, law_id in zip(mod.LAW_NAMES, mod.LAW_IDS):
            f = laws / f'{name}.md'
            self.assertTrue(f.is_file(), f'缺少 {f}')
            text = f.read_text(encoding='utf-8')
            self.assertLessEqual(text.count('\n'), mod.LAW_MAX_LINES, f'{f.name} 超过 {mod.LAW_MAX_LINES} 行')
            self.assertIn(law_id, text)
        r = run_cli(str(ROOT / 'routes' / 'directing'))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        catalog = json.loads((ROOT / 'routes' / 'directing' / mod.CATALOG_NAME).read_text(encoding='utf-8'))
        for e in catalog['entries']:
            self.assertTrue((ROOT / e['ref']).is_file(), f'范例引用不存在：{e["ref"]}')

    def test_law_over_120_lines_is_red_for_each_law(self):
        for name in mod.LAW_NAMES:
            with self.subTest(law=name), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                f = base / 'laws' / f'{name}.md'
                head = f.read_text(encoding='utf-8')
                f.write_text(head + '行\n' * (mod.LAW_MAX_LINES - head.count('\n') + 1), encoding='utf-8')
                self.assertEqual(f.read_text(encoding='utf-8').count('\n'), mod.LAW_MAX_LINES + 1)
                self.assert_red(base, f'法则超长：laws/{name}.md')
                f.write_text(head + '行\n' * (mod.LAW_MAX_LINES - head.count('\n')), encoding='utf-8')
                self.assertEqual(f.read_text(encoding='utf-8').count('\n'), mod.LAW_MAX_LINES)
                self.assertEqual(run_cli(str(base)).returncode, 0)

    def test_excluded_comparison_material_is_red_everywhere(self):
        terms = ('Apple Keynote', 'apple-keynote', 'OpenAI Sora', 'openai_sora', 'Sora')
        for term in terms:
            for heading in ('# 正文', '# 出处与许可'):
                with self.subTest(term=term, heading=heading), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                    base = self.fixture(tmp)
                    f = base / 'laws' / 'motion.md'
                    f.write_text(f.read_text(encoding='utf-8') + f'\n{heading}\n参考 {term}\n', encoding='utf-8')
                    self.assert_red(base, '库名出现在出处段之外')
        with tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
            doc = Path(tmp) / 'other.md'
            doc.write_text('# 正文\n对标 Apple Keynote 与 OpenAI Sora\n', encoding='utf-8')
            self.assert_red(Path(tmp), 'other.md')
        for word in ('Sorting', 'sorabji', 'Absorb'):
            with self.subTest(innocent=word), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                f = base / 'laws' / 'motion.md'
                f.write_text(f.read_text(encoding='utf-8') + f'\n{word}\n', encoding='utf-8')
                self.assertEqual(run_cli(str(base)).returncode, 0)

    def test_commercial_and_private_names_are_red_in_laws_and_catalog(self):
        names = ('万有戏', 'WonderX', 'Wonder X', '施尔丰', '美舒添', '格科微', 'beiming-commercial', 'fleet-media',
                 '.orca/bot-tools.json', '社会信用代码', 'Base 3')
        for name in names:
            with self.subTest(name=name, where='law'), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                f = base / 'laws' / 'screening.md'
                f.write_text(f.read_text(encoding='utf-8') + f'\n{name}\n', encoding='utf-8')
                self.assert_red(base, '开源中立红线')
            with self.subTest(name=name, where='catalog'), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                self.mutate_catalog(base, lambda d, n=name: d['entries'][0].update(why=f'见 {n}'))
                self.assert_red(base, '开源中立红线')

    def test_catalog_schema_violations_are_red(self):
        cases = {
            'law_id 非法': lambda d: d['entries'][0].update(law_id='beiming.law.nope@v1'),
            'law_id 版本非法': lambda d: d['entries'][0].update(law_id='beiming.law.motion@v2'),
            'grade 非法': lambda d: d['entries'][0].update(grade='private'),
            '多余字段': lambda d: d['entries'][0].update(url='https://example.com/x'),
            '缺字段': lambda d: d['entries'][0].pop('why'),
            '空字符串': lambda d: d['entries'][0].update(title=' '),
            'id 重复': lambda d: d['entries'][1].update(id=d['entries'][0]['id']),
            'id 非 kebab': lambda d: d['entries'][0].update(id='Bad_Id'),
            '绝对路径': lambda d: d['entries'][0].update(ref='/etc/passwd'),
            '上级目录': lambda d: d['entries'][0].update(ref='../outside/x.md'),
            '远程 URL': lambda d: d['entries'][0].update(ref='https://example.com/x.md'),
            '视频文件': lambda d: d['entries'][0].update(ref='media/demo.mp4'),
            '图片文件': lambda d: d['entries'][0].update(ref='media/demo.PNG'),
            'schema 错': lambda d: d.update(schema='other@v1'),
            'license 错': lambda d: d.update(license='proprietary'),
            'entries 为空': lambda d: d.update(entries=[]),
            '少覆盖一本法则': lambda d: d.update(entries=[e for e in d['entries'] if e['law_id'] != 'beiming.law.motion@v1']),
        }
        for label, fn in cases.items():
            with self.subTest(case=label), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                self.mutate_catalog(base, fn)
                r = run_cli(str(base))
                self.assertEqual(r.returncode, 1, f'{label} 应必红：{r.stdout}{r.stderr}')

    def test_catalog_not_json_or_not_object_is_red(self):
        for payload in ('{not json', '[]', '"x"'):
            with self.subTest(payload=payload), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                (base / mod.CATALOG_NAME).write_text(payload, encoding='utf-8')
                r = run_cli(str(base))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)

    def test_missing_pieces_are_red_not_silently_skipped(self):
        for name in mod.LAW_NAMES:
            with self.subTest(missing=name), tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
                base = self.fixture(tmp)
                (base / 'laws' / f'{name}.md').unlink()
                self.assert_red(base, f'法则缺失：laws/{name}.md')
        with tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
            base = self.fixture(tmp)
            (base / mod.CATALOG_NAME).unlink()
            self.assert_red(base, '范例索引缺失')
        with tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
            base = self.fixture(tmp)
            for f in (base / 'laws').iterdir():
                f.unlink()
            (base / 'laws').rmdir()
            self.assert_red(base, '法则缺失')
        with tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
            base = self.fixture(tmp)
            (base / 'laws' / 'screening.md').write_text('# 没有 ID\n', encoding='utf-8')
            self.assert_red(base, '法则缺 ID')

    def test_generic_directory_without_laws_stays_green(self):
        with tempfile.TemporaryDirectory(prefix='directing-laws-test-') as tmp:
            (Path(tmp) / 'a.md').write_text('# 规范\n正常\n', encoding='utf-8')
            self.assertEqual(run_cli(tmp).returncode, 0)


if __name__ == '__main__':
    unittest.main()
