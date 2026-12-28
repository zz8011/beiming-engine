import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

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

            docs = root / 'routes' / 'spec'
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


# ---- 独立 Oracle：下面的常量与夹具全部手写字面量，不读 mod 里的同名常量，免得被测代码改了阈值测试跟着改 ----
LAWS = ('direction', 'motion', 'performance', 'screening')
LAW_IDS = ('beiming.law.direction@v1', 'beiming.law.motion@v1', 'beiming.law.performance@v1', 'beiming.law.screening@v1')
CATALOG = 'exemplars.catalog.json'
SYN_CN = '虚构合成词甲乙'  # 合成占位词，不对应任何真实组织、客户或仓库
SYN_EN = 'Zzqx-Synthetic-Term'


def write_fixture(base):
    """base 充当仓根；返回导演目录 base/routes/directing。目录已含合规法则、索引与索引引用的仓内文件。"""
    base = Path(base)
    (base / 'package.json').write_text('{}\n', encoding='utf-8')
    d = base / 'routes' / 'directing'
    (d / 'laws').mkdir(parents=True)
    (base / 'tools').mkdir()
    entries = []
    for name, law_id in zip(LAWS, LAW_IDS):
        (d / 'laws' / f'{name}.md').write_text(f'# 法则\n\nID：`{law_id}`\n', encoding='utf-8')
        (base / 'tools' / f'{name}.mjs').write_text('export {};\n', encoding='utf-8')
        entries.append({'id': f'ex-{name}', 'law_id': law_id, 'craft': '示例', 'grade': 'template', 'title': '示例',
                        'ref': f'tools/{name}.mjs', 'why': '示例'})
    doc = {'schema': 'beiming.directing.exemplars@v1', 'license': 'MIT', 'entries': entries}
    (d / CATALOG).write_text(json.dumps(doc), encoding='utf-8')  # 默认 ensure_ascii=True，中文全是 \\u 转义
    return d


def law_text(law_id, total_lines):
    return f'ID：`{law_id}`\n' + '行\n' * (total_lines - 1)


def mutate_catalog(d, fn):
    f = d / CATALOG
    doc = json.loads(f.read_text(encoding='utf-8'))
    fn(doc)
    f.write_text(json.dumps(doc), encoding='utf-8')


def try_symlink(link, target, is_dir=False):
    try:
        os.symlink(target, link, target_is_directory=is_dir)
        return True
    except (OSError, NotImplementedError):
        return False


class DirectingFixtureCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='directing-laws-test-')
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.d = write_fixture(self.base)

    def scan(self, root=None, **kw):
        kw.setdefault('repo_root', self.base)
        return mod.scan(root or self.d, **kw)[0]

    def assertRed(self, needle, root=None, **kw):
        problems = self.scan(root, **kw)
        self.assertTrue(any(needle in p for p in problems), f'应报「{needle}」：{problems}')
        return problems

    def cli(self, *args):
        return run_cli(*args)

    def words_file(self, *terms):
        f = self.base / 'private-terms.txt'
        f.write_text('# 仓外词表\n' + '\n'.join(terms) + '\n', encoding='utf-8')
        return str(f)


class LawLineCapTests(DirectingFixtureCase):
    def test_baseline_and_exact_boundaries(self):
        self.assertEqual(self.scan(), [])
        for name, law_id in zip(LAWS, LAW_IDS):
            f = self.d / 'laws' / f'{name}.md'
            f.write_text(law_text(law_id, 120), encoding='utf-8')
            self.assertEqual(self.scan(), [], f'{name} 恰 120 行应通过')
            f.write_text(law_text(law_id, 121), encoding='utf-8')
            self.assertRed(f'法则超长：laws/{name}.md')
            self.assertEqual(self.cli(str(self.d)).returncode, 1)
            f.write_text(law_text(law_id, 3), encoding='utf-8')

    def test_extra_law_files_in_subdirectories_are_capped_too(self):
        (self.d / 'laws' / 'sub').mkdir()
        (self.d / 'laws' / 'sub' / 'extra.md').write_text('行\n' * 121, encoding='utf-8')
        self.assertRed('法则超长：laws/sub/extra.md')

    def test_real_repo_laws_catalog_and_gate_are_green(self):
        directing = ROOT / 'routes' / 'directing'
        for name, law_id in zip(LAWS, LAW_IDS):
            text = (directing / 'laws' / f'{name}.md').read_text(encoding='utf-8')
            self.assertLessEqual(text.count('\n'), 120, f'{name}.md 超过 120 行')
            self.assertIn(law_id, text)
        catalog = json.loads((directing / CATALOG).read_text(encoding='utf-8'))
        self.assertEqual({e['law_id'] for e in catalog['entries']}, set(LAW_IDS))
        for e in catalog['entries']:
            self.assertTrue((ROOT / e['ref']).is_file(), f'范例引用不存在：{e["ref"]}')
        r = run_cli(str(directing))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('问题数 0', r.stdout)


class NeutralityTests(DirectingFixtureCase):
    def test_excluded_comparison_material_is_red_in_any_case_and_any_heading(self):
        for term in ('Apple Keynote', 'apple keynote', 'APPLE-KEYNOTE', 'apple_keynote', 'OpenAI Sora', 'openai sora',
                     'OPEN AI SORA', 'Sora', 'sora', 'SORA'):
            for heading in ('# 正文', '# 出处与许可'):
                with self.subTest(term=term, heading=heading):
                    f = self.d / 'laws' / 'motion.md'
                    f.write_text(law_text(LAW_IDS[1], 3) + f'\n{heading}\n参考 {term}\n', encoding='utf-8')
                    self.assertRed('库名出现在出处段之外')
        (self.d / 'laws' / 'motion.md').write_text(law_text(LAW_IDS[1], 3) + '\nSorting sorabji Absorb\n', encoding='utf-8')
        self.assertEqual(self.scan(), [])

    def test_excluded_material_outside_laws_is_red_outside_source_sections(self):
        (self.d / 'other.md').write_text('# 正文\n对标 apple keynote\n', encoding='utf-8')
        self.assertRed('库名出现在出处段之外')
        (self.d / 'other.md').write_text('# 出处与许可\napple keynote\n', encoding='utf-8')
        self.assertEqual(self.scan(), [])

    def test_unicode_variants_cannot_dodge_the_redlines(self):
        variants = {
            '全角': 'Ａｐｐｌｅ Ｋｅｙｎｏｔｅ',
            '零宽插入': 'App\u200ble Key\u200dnote',
            'BOM 插入': 'Open\ufeffAI Sora',
        }
        for label, text in variants.items():
            with self.subTest(label=label):
                (self.d / 'laws' / 'screening.md').write_text(law_text(LAW_IDS[3], 3) + text + '\n', encoding='utf-8')
                self.assertRed('库名出现在出处段之外')

    def test_credentials_and_host_paths_are_red_without_exemption(self):
        for label, text in {
            '私钥头': '-' * 5 + 'BEGIN RSA PRIVATE KEY' + '-' * 5,
            '云访问密钥': 'AKIA' + 'ABCDEFGHIJKLMNOP',
            '令牌': 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2',
            '赋值式密钥': 'api_key = "' + 'abcd1234efgh5678ijkl' + '"',
            '大写宿主路径': '/HOME/someone/x',
        }.items():
            with self.subTest(label=label):
                (self.d / 'other.md').write_text(f'# 出处与许可\n{text}\n', encoding='utf-8')
                problems = self.scan()
                self.assertTrue(any(('疑似凭据' in p or '本机绝对路径' in p) for p in problems), problems)

    def test_private_terms_come_only_from_outside_the_repo(self):
        # 默认词表里没有任何组织专有词：合成词在没注入时必须是绿的，证明公仓没有硬编码
        (self.d / 'laws' / 'direction.md').write_text(law_text(LAW_IDS[0], 3) + f'{SYN_CN} {SYN_EN}\n', encoding='utf-8')
        self.assertEqual(self.scan(), [])
        self.assertEqual(self.cli(str(self.d)).returncode, 0)
        self.assertRed('仓外禁用词命中', extra_terms=[SYN_CN])
        self.assertRed('仓外禁用词命中', extra_terms=[SYN_EN.lower()])

    def test_external_term_file_works_and_never_echoes_the_term(self):
        (self.d / 'other.md').write_text(f'# 正文\n含 {SYN_CN} 与 {SYN_EN}\n', encoding='utf-8')
        for label, args in {
            '空格写法': ('--extra-forbidden-file', self.words_file(SYN_CN)),
            '等号写法': (f'--extra-forbidden-file={self.words_file(SYN_EN)}',),
            '逗号分隔': ('--extra-forbidden-file', self.words_file('无关词,' + SYN_EN)),
        }.items():
            with self.subTest(label=label):
                r = self.cli(str(self.d), *args)
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn('仓外禁用词命中', r.stdout)
                self.assertNotIn(SYN_CN, r.stdout)
                self.assertNotIn(SYN_EN, r.stdout)

    def test_unreadable_or_invalid_external_term_file_is_usage_error(self):
        bad_utf8 = self.base / 'bad.txt'
        bad_utf8.write_bytes(b'\xff\xfe\x00')
        for label, r in {
            '文件不存在': self.cli(str(self.d), '--extra-forbidden-file', str(self.base / 'missing.txt')),
            '非法 UTF-8': self.cli(str(self.d), '--extra-forbidden-file', str(bad_utf8)),
            '选项缺值': self.cli(str(self.d), '--extra-forbidden-file'),
            '仓根不是目录': self.cli(str(self.d), '--repo-root', str(self.base / 'missing')),
            '仓根缺值': self.cli(str(self.d), '--repo-root'),
        }.items():
            with self.subTest(label=label):
                self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
                self.assertTrue(r.stderr.strip())


class RedactionTests(DirectingFixtureCase):
    """外部私词绝不能出现在任何诊断里，哪怕同一行还有别的内置命中。"""

    def fullwidth(self, text):
        return ''.join(chr(ord(c) + 0xFEE0) if '!' <= c <= '~' else c for c in text)

    def assertNoLeak(self, outputs, *forms):
        for out in outputs:
            for form in forms:
                self.assertNotIn(form, out)

    def test_builtin_hit_on_the_same_line_does_not_echo_the_private_term(self):
        (self.d / 'other.md').write_text(f'# 正文\nUTS {SYN_EN}\n', encoding='utf-8')
        problems, notes = mod.scan(self.d, repo_root=self.base, extra_terms=[SYN_EN])
        self.assertTrue(any('禁用名' in p for p in problems), problems)
        self.assertTrue(any('仓外禁用词命中' in p for p in problems), problems)
        self.assertNoLeak(problems + notes, SYN_EN, SYN_EN.lower())
        r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(SYN_EN))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('禁用名', r.stdout)
        self.assertNoLeak([r.stdout, r.stderr], SYN_EN, SYN_EN.lower())

    def test_every_diagnostic_kind_is_scrubbed(self):
        host = '/home/someone/' + SYN_EN
        (self.d / 'laws' / 'direction.md').write_text(law_text(LAW_IDS[0], 3) + f'Apple Keynote {SYN_EN}\n{host}\nRAEA {SYN_EN}\n', encoding='utf-8')
        (self.d / 'laws' / 'meta.json').write_text(json.dumps({SYN_EN: 'UTS ' + SYN_EN}), encoding='utf-8')
        (self.d / f'{SYN_EN}.md').write_text('# 正文\nUTS\n', encoding='utf-8')
        mutate_catalog(self.d, lambda doc: doc['entries'][0].update(ref=f'tools/{SYN_EN}.mjs'))
        problems, notes = mod.scan(self.d, repo_root=self.base, extra_terms=[SYN_EN])
        kinds = '\n'.join(problems)
        for kind in ('禁用名', '库名出现在出处段之外', '本机绝对路径', '范例 ref 无效'):
            self.assertIn(kind, kinds)
        self.assertTrue(notes, '应当仍有 RAEA 核对提示可供检查脱敏')
        self.assertNoLeak(problems + notes, SYN_EN, SYN_EN.lower())

    def test_obfuscated_private_term_forms_are_scrubbed_too(self):
        for label, form in {'全角': self.fullwidth(SYN_EN), '零宽插入': 'Zzqx\u200b-Syn\u200dthetic-Term'}.items():
            with self.subTest(label=label):
                (self.d / 'other.md').write_text(f'# 正文\nUTS {form}\n', encoding='utf-8')
                problems, notes = mod.scan(self.d, repo_root=self.base, extra_terms=[SYN_EN])
                self.assertTrue(any('禁用名' in p for p in problems), problems)
                self.assertNoLeak(problems + notes, form, SYN_EN)
                r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(SYN_EN))
                self.assertNoLeak([r.stdout, r.stderr], form, SYN_EN)

    def test_without_external_terms_excerpts_are_unchanged(self):
        (self.d / 'other.md').write_text(f'# 正文\nUTS {SYN_EN}\n', encoding='utf-8')
        problems, _ = mod.scan(self.d, repo_root=self.base)
        self.assertTrue(any(SYN_EN in p for p in problems), problems)

    def test_json_unicode_escape_with_builtin_hit_does_not_leak_term(self):
        escaped_cn = json.dumps(SYN_CN)[1:-1]
        self.assertIn('\\u', escaped_cn)
        (self.d / 'laws' / 'k.json').write_text(json.dumps({'note': f'UTS {SYN_CN}'}), encoding='utf-8')
        r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(SYN_CN))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('禁用名', r.stdout)
        self.assertIn('仓外禁用词命中', r.stdout)
        self.assertNoLeak([r.stdout, r.stderr], SYN_CN, escaped_cn)

        astral_term = '秘\U00020bb7词'
        escaped_astral = json.dumps(astral_term)[1:-1].upper().replace('\\U', '\\u')
        variants = {
            '代理对+大写hex': ('/home/someone/a ' + escaped_astral, astral_term, '本机绝对路径'),
            '全角+零宽+大小写': (
                'Apple Keynote \\uFF3A\\u007a\\u200b\\u0071\\u0078-synthetic-term',
                SYN_EN,
                '库名出现在出处段之外',
            ),
        }
        for label, (payload, secret, kind) in variants.items():
            with self.subTest(label=label):
                (self.d / 'laws' / 'k.json').write_text(
                    '{"note": "' + payload + '"}',
                    encoding='utf-8',
                )
                r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(secret))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn(kind, r.stdout)
                self.assertNoLeak([r.stdout, r.stderr], secret, secret.lower(), escaped_astral)
                self.assertNotIn('\\uFF3A', r.stdout)

        # _scrub 兜底路径同样不能回显 \u 转义写法
        scrubbed = mod._scrub(
            f'禁用名：laws/k.json:1: {{"note": "UTS {escaped_cn}"}}',
            mod._compile_extra([SYN_CN]),
        )
        self.assertNoLeak([scrubbed], SYN_CN, escaped_cn)

    def test_non_sensitive_json_escape_preserves_normal_excerpt(self):
        (self.d / 'laws' / 'ok_diag.json').write_text('{"note": "UTS safe \\u006f\\u006b"}', encoding='utf-8')
        r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(SYN_CN))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('禁用名', r.stdout)
        self.assertIn('UTS safe', r.stdout)


class RequiredFilesMustBeRegularFilesTests(DirectingFixtureCase):
    def replace_with_directory(self, path):
        path.unlink()
        path.mkdir()

    def test_required_law_replaced_by_same_name_directory_is_red(self):
        for name in LAWS:
            with self.subTest(law=name):
                f = self.d / 'laws' / f'{name}.md'
                saved = f.read_text(encoding='utf-8')
                self.replace_with_directory(f)
                self.assertRed(f'法则必须是常规文件：laws/{name}.md')
                self.assertEqual(self.cli(str(self.d)).returncode, 1)
                f.rmdir()
                f.write_text(saved, encoding='utf-8')
        self.assertEqual(self.scan(), [])

    def test_catalog_replaced_by_same_name_directory_is_red(self):
        f = self.d / CATALOG
        self.replace_with_directory(f)
        self.assertRed('范例索引必须是常规文件')
        r = self.cli(str(self.d))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('范例索引必须是常规文件', r.stdout)

    def test_laws_path_itself_being_a_file_is_red(self):
        for f in (self.d / 'laws').iterdir():
            f.unlink()
        (self.d / 'laws').rmdir()
        (self.d / 'laws').write_text('x', encoding='utf-8')
        self.assertRed('法则缺失：laws/ 目录不存在')


class JsonDecodeRescanTests(DirectingFixtureCase):
    def test_escaped_synthetic_term_in_catalog_is_red(self):
        mutate_catalog(self.d, lambda doc: doc['entries'][0].update(why=f'见 {SYN_CN}'))
        raw = (self.d / CATALOG).read_text(encoding='utf-8')
        self.assertIn('\\u', raw)
        self.assertNotIn(SYN_CN, raw)  # 原文里只有转义，逐行正则看不见
        r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(SYN_CN))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('仓外禁用词命中', r.stdout)
        self.assertIn('$.entries[0].why', r.stdout)

    def test_escaped_host_path_and_excluded_names_in_catalog_values_and_keys_are_red(self):
        mutate_catalog(self.d, lambda doc: doc['entries'][0].update(why='see HOMEPLACEHOLDER'))
        f = self.d / CATALOG
        f.write_text(f.read_text(encoding='utf-8').replace('HOMEPLACEHOLDER', '\\u002fhome\\u002fsomeone\\u002fx'), encoding='utf-8')
        self.assertNotIn('/home/', f.read_text(encoding='utf-8'))
        r = self.cli(str(self.d))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('本机绝对路径', r.stdout)
        (self.d / 'laws' / 'meta.json').write_text('{"\\u0041pple Keynote": ["\\u004fpenAI \\u0053ora", {"k": "x"}]}', encoding='utf-8')
        # 原文里没有这两个词，只有转义；键与嵌套列表里的值各报一条
        problems = [p for p in self.scan() if 'meta.json' in p]
        self.assertEqual(len(problems), 2, problems)
        self.assertTrue(any('<key>' in p for p in problems), problems)
        self.assertTrue(any('$.Apple Keynote[0]' in p for p in problems), problems)

    def test_invalid_json_is_red(self):
        (self.d / 'laws' / 'meta.json').write_text('{not json', encoding='utf-8')
        self.assertRed('JSON 解析失败')

    def test_lone_surrogate_in_json_does_not_crash_the_cli(self):
        (self.d / 'laws' / 'meta.json').write_text('{"k": "\\ud800 ' + SYN_EN + '"}', encoding='utf-8')
        r = self.cli(str(self.d), '--extra-forbidden-file', self.words_file(SYN_EN))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertNotIn('Traceback', r.stderr)


class FailClosedTraversalTests(DirectingFixtureCase):
    def test_unreadable_subdirectory_is_red_mocked_walk(self):
        real_walk = os.walk

        def walk_with_denied_dir(top, onerror=None, followlinks=False):
            yield from real_walk(top, onerror=onerror, followlinks=followlinks)
            self.assertIsNotNone(onerror, 'scan 必须给 os.walk 传 onerror，否则不可读目录会被静默跳过')
            onerror(PermissionError(13, 'Permission denied', str(Path(top) / 'locked-dir')))

        with mock.patch.object(mod.os, 'walk', walk_with_denied_dir):
            self.assertRed('目录不可读')

    def test_unreadable_subdirectory_is_red_real_permissions_when_enforced(self):
        locked = self.d / 'locked-dir'
        locked.mkdir()
        (locked / 'x.md').write_text('# 正文\n', encoding='utf-8')
        os.chmod(locked, 0)
        try:
            if os.access(locked, os.R_OK | os.X_OK):
                return  # root 或不执行权限位的平台：上面的 mock 用例已经覆盖同一分支
            self.assertRed('目录不可读')
            self.assertEqual(self.cli(str(self.d)).returncode, 1)
        finally:
            os.chmod(locked, 0o755)

    def test_unreadable_file_is_red_and_other_files_still_scanned(self):
        (self.d / 'locked.md').write_text('# 正文\n', encoding='utf-8')
        (self.d / 'later.md').write_text('# 正文\n用 UTS 做\n', encoding='utf-8')
        original = Path.read_bytes

        def read_bytes(path_self):
            if path_self.name == 'locked.md':
                raise PermissionError(13, 'Permission denied')
            return original(path_self)

        with mock.patch.object(Path, 'read_bytes', read_bytes):
            problems = self.scan()
        self.assertTrue(any('文件不可读：locked.md' in p for p in problems), problems)
        self.assertTrue(any('later.md' in p and '禁用名' in p for p in problems), problems)

    def test_unreadable_file_is_red_real_permissions_when_enforced(self):
        locked = self.d / 'locked.md'
        locked.write_text('# 正文\n', encoding='utf-8')
        os.chmod(locked, 0)
        try:
            if os.access(locked, os.R_OK):
                return
            self.assertRed('文件不可读：locked.md')
        finally:
            os.chmod(locked, 0o644)

    def test_invalid_utf8_is_red_and_does_not_stop_the_scan(self):
        (self.d / 'a-bad.md').write_bytes(b'# \xff\xfe\x00 bad')
        (self.d / 'z-later.md').write_text('# 正文\n用 UTS 做\n', encoding='utf-8')
        (self.d / 'laws' / 'meta.json').write_bytes(b'{"k": "\xc3("}')
        problems = self.scan()
        self.assertEqual(sum('文件不是合法 UTF-8' in p for p in problems), 2, problems)
        self.assertTrue(any('z-later.md' in p and '禁用名' in p for p in problems), problems)
        r = self.cli(str(self.d))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertNotIn('Traceback', r.stderr)

    def test_non_regular_file_is_refused_instead_of_opened(self):
        (self.d / 'pipe.md').write_text('# 正文\n', encoding='utf-8')
        with mock.patch.object(mod, '_is_regular', lambda p: Path(p).name != 'pipe.md'):
            self.assertRed('不是常规文件')

    def test_symlink_classification_with_mocks(self):
        root = str(self.base)
        with mock.patch.object(mod.os.path, 'islink', lambda p: True), \
                mock.patch.object(mod.os.path, 'exists', lambda p: False):
            self.assertIn('悬空软链', mod._symlink_problem('x', 'x', root))
        with mock.patch.object(mod.os.path, 'islink', lambda p: True), \
                mock.patch.object(mod.os.path, 'exists', lambda p: True), \
                mock.patch.object(mod.os.path, 'realpath', lambda p: str(self.base.parent / 'elsewhere')):
            self.assertIn('软链逃出扫描根', mod._symlink_problem('x', 'x', root))
        with mock.patch.object(mod.os.path, 'islink', lambda p: True), \
                mock.patch.object(mod.os.path, 'exists', lambda p: True), \
                mock.patch.object(mod.os.path, 'realpath', lambda p: str(self.base / 'tools' / 'motion.mjs')):
            self.assertIsNone(mod._symlink_problem('x', 'x', root))
        self.assertIsNone(mod._symlink_problem(str(self.d / 'laws' / 'motion.md'), 'x', str(self.base)))

    def test_dangling_and_escaping_symlinks_are_red_for_real(self):
        outside = self.base.parent / (self.base.name + '-outside.md')
        outside.write_text('# 正文\n', encoding='utf-8')
        self.addCleanup(lambda: outside.unlink() if outside.exists() else None)
        if try_symlink(self.d / 'dangling.md', self.base / 'no-such-target.md'):
            self.assertRed('悬空软链')
        if try_symlink(self.d / 'escape.md', outside):
            self.assertRed('软链逃出扫描根')
        if try_symlink(self.d / 'dir-link', self.d / 'laws', is_dir=True):
            self.assertRed('目录软链不被跟随')
        r = self.cli(str(self.d))
        self.assertEqual(r.returncode, 1 if (self.d / 'dangling.md').is_symlink() or (self.d / 'escape.md').is_symlink() else 0, r.stdout)

    def test_empty_directory_and_directory_without_scannable_files_are_red(self):
        with tempfile.TemporaryDirectory(prefix='directing-empty-') as tmp:
            for label, setup in {'空目录': lambda p: None, '只有不相干文件': lambda p: (p / 'a.txt').write_text('x', encoding='utf-8')}.items():
                with self.subTest(label=label):
                    setup(Path(tmp))
                    r = self.cli(tmp)
                    self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                    self.assertIn('没有任何', r.stdout)


class RefHardeningTests(DirectingFixtureCase):
    def set_ref(self, ref):
        mutate_catalog(self.d, lambda doc: doc['entries'][0].update(ref=ref))

    def test_bad_refs_are_all_red(self):
        for ref in ('HTTPS://example.com/x.md', 'http://example.com/x.md', 'FILE:///etc/passwd', 'javascript:alert(1)',
                    'C:/x/y.md', '\\\\server\\share\\a.md', '//server/share/a.md', '/etc/passwd', '~/x.md',
                    ' tools/direction.mjs', 'tools/direction.mjs ', 'tools/direction.mjs\n', 'tools/direction.mjs\u200b',
                    'tools/direction.mjs?raw=1', 'tools/direction.mjs#L1', '../outside.md', 'tools/../tools/direction.mjs',
                    './tools/direction.mjs', 'tools//direction.mjs', 'tools\\direction.mjs', 'ｔｏｏｌｓ／．．／x.md'):
            with self.subTest(ref=ref):
                self.set_ref(ref)
                self.assertRed('范例 ref 非法')
                self.assertEqual(self.cli(str(self.d)).returncode, 1)

    def test_media_refs_are_red_with_media_reason_even_when_disguised(self):
        for ref in ('demo.mp4?raw=1', 'clip.MP4 ', 'clip.mov#t=1', 'a/b/c.WAV', 'x.PnG', 'img.jpeg?x#y', 'ｃｌｉｐ．ｍｐ４'):
            with self.subTest(ref=ref):
                self.set_ref(ref)
                self.assertRed('指向媒体或二进制文件')

    def test_refs_must_exist_and_be_regular_files_inside_the_repo(self):
        self.set_ref('tools/no-such-file.mjs')
        self.assertRed('仓内不存在')
        self.set_ref('tools')
        self.assertRed('不是常规文件')
        self.set_ref('tools/direction.mjs')
        self.assertEqual(self.scan(), [])
        outside = self.base.parent / (self.base.name + '-outside.mjs')
        outside.write_text('x', encoding='utf-8')
        self.addCleanup(lambda: outside.unlink() if outside.exists() else None)
        if try_symlink(self.base / 'tools' / 'link.mjs', outside):
            self.set_ref('tools/link.mjs')
            self.assertRed('软链逃出仓根')
        with mock.patch.object(mod.os.path, 'realpath', lambda p: str(self.base.parent / 'elsewhere.mjs') if str(p).endswith('motion.mjs') else str(p)):
            self.assertEqual(mod._ref_target_problem(self.base, 'tools/motion.mjs'), '软链逃出仓根')

    def test_repo_root_is_autodetected_and_missing_root_is_fail_closed(self):
        self.assertEqual(self.cli(str(self.d)).returncode, 0)  # package.json 在 base，自动定位
        self.assertEqual(self.cli(str(self.d), '--repo-root', str(self.base)).returncode, 0)
        (self.base / 'package.json').unlink()
        with tempfile.TemporaryDirectory(prefix='directing-norepo-') as tmp:
            d = write_fixture(Path(tmp))
            (Path(tmp) / 'package.json').unlink()
            if not any((p / '.git').exists() or (p / 'package.json').is_file() for p in d.parents):
                r = self.cli(str(d))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn('无法定位仓根', r.stdout)
            wrong = self.cli(str(d), '--repo-root', str(Path(tmp) / 'tools'))
            self.assertEqual(wrong.returncode, 1, wrong.stdout + wrong.stderr)
            self.assertIn('仓内不存在', wrong.stdout)

    def test_schema_violations_are_red(self):
        cases = {
            'law_id 非法': lambda d: d['entries'][0].update(law_id='beiming.law.nope@v1'),
            'law_id 版本非法': lambda d: d['entries'][0].update(law_id='beiming.law.direction@v2'),
            'grade 非法': lambda d: d['entries'][0].update(grade='private'),
            '多余字段': lambda d: d['entries'][0].update(url='https://example.com/x'),
            '缺字段': lambda d: d['entries'][0].pop('why'),
            '空字符串': lambda d: d['entries'][0].update(title=' '),
            'id 重复': lambda d: d['entries'][1].update(id=d['entries'][0]['id']),
            'id 非 kebab': lambda d: d['entries'][0].update(id='Bad_Id'),
            'schema 错': lambda d: d.update(schema='other@v1'),
            'license 错': lambda d: d.update(license='proprietary'),
            'entries 为空': lambda d: d.update(entries=[]),
            '少覆盖一本法则': lambda d: d.update(entries=[e for e in d['entries'] if e['law_id'] != 'beiming.law.motion@v1']),
        }
        for label, fn in cases.items():
            with self.subTest(case=label):
                write_fixture_text = (self.d / CATALOG).read_text(encoding='utf-8')
                mutate_catalog(self.d, fn)
                self.assertTrue(self.scan(), f'{label} 应必红')
                (self.d / CATALOG).write_text(write_fixture_text, encoding='utf-8')
        for payload in ('{not json', '[]', '"x"'):
            with self.subTest(payload=payload):
                (self.d / CATALOG).write_text(payload, encoding='utf-8')
                self.assertTrue(self.scan(), payload)


class ScopeAndRequiredPiecesTests(DirectingFixtureCase):
    def test_missing_pieces_and_double_delete_are_red(self):
        for name in LAWS:
            with self.subTest(missing=name):
                f = self.d / 'laws' / f'{name}.md'
                saved = f.read_text(encoding='utf-8')
                f.unlink()
                self.assertRed(f'法则缺失：laws/{name}.md')
                f.write_text(saved, encoding='utf-8')
        saved = (self.d / CATALOG).read_text(encoding='utf-8')
        (self.d / CATALOG).unlink()
        self.assertRed('范例索引缺失')
        (self.d / CATALOG).write_text(saved, encoding='utf-8')
        (self.d / 'laws' / 'screening.md').write_text('# 没有 ID\n', encoding='utf-8')
        self.assertRed('法则缺 ID')

    def test_directing_root_with_neither_laws_nor_catalog_is_red(self):
        for f in (self.d / 'laws').iterdir():
            f.unlink()
        (self.d / 'laws').rmdir()
        (self.d / CATALOG).unlink()
        (self.d / 'README.md').write_text('# 规范\n正常\n', encoding='utf-8')  # 还有别的文件，不是"空目录"那条在兜底
        problems = self.scan()
        self.assertTrue(any('法则缺失：laws/ 目录不存在' in p for p in problems), problems)
        self.assertTrue(any('范例索引缺失' in p for p in problems), problems)
        r = self.cli(str(self.d))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)

    def test_require_open_core_flag_forces_the_pieces_on_any_directory(self):
        with tempfile.TemporaryDirectory(prefix='directing-generic-') as tmp:
            (Path(tmp) / 'a.md').write_text('# 规范\n正常\n', encoding='utf-8')
            self.assertEqual(self.cli(tmp).returncode, 0)
            r = self.cli(tmp, '--require-open-core', '--repo-root', tmp)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn('法则缺失', r.stdout)

    def test_suffix_match_is_case_insensitive_and_recursive_under_laws(self):
        (self.d / 'laws' / 'sub').mkdir()
        cases = {
            'laws/UPPER.MD': '# 正文\nApple Keynote\n',
            'laws/sub/extra.md': '# 正文\nOpenAI Sora\n',
            'laws/meta.json': '{"k": "Apple Keynote"}',
            'laws/sub/Meta.JSON': '{"k": "apple keynote"}',
            'plain.MD': '# 正文\n用 UTS 做\n',
            'plain.JSON': '{"k": "苔藓巨人"}',
        }
        for rel, text in cases.items():
            with self.subTest(rel=rel):
                f = self.d / rel
                f.write_text(text, encoding='utf-8')
                self.assertTrue(any(rel in p for p in self.scan()), rel)
                f.unlink()

    def test_scanning_laws_directory_or_parents_still_runs_the_gates(self):
        self.assertEqual(self.scan(self.d / 'laws'), [])
        (self.d / 'laws' / 'direction.md').write_text(law_text(LAW_IDS[0], 121) + 'Apple Keynote\n', encoding='utf-8')
        for label, root in {'laws 目录': self.d / 'laws', '导演目录': self.d, 'routes 目录': self.d.parent, '仓根': self.base}.items():
            with self.subTest(root=label):
                problems = self.scan(root)
                self.assertTrue(any('法则超长' in p for p in problems), problems)
                self.assertTrue(any('库名出现在出处段之外' in p for p in problems), problems)
                self.assertEqual(self.cli(str(root), '--repo-root', str(self.base)).returncode, 1)
        (self.d / 'laws' / 'direction.md').write_text(law_text(LAW_IDS[0], 3), encoding='utf-8')
        saved = (self.d / 'laws' / 'motion.md')
        saved.unlink()
        for root in (self.d.parent, self.base):
            self.assertTrue(any('法则缺失：laws/motion.md' in p for p in self.scan(root)), root)

    def test_generic_directory_without_laws_stays_green(self):
        with tempfile.TemporaryDirectory(prefix='directing-generic-') as tmp:
            (Path(tmp) / 'a.md').write_text('# 规范\n正常\n', encoding='utf-8')
            self.assertEqual(self.cli(tmp).returncode, 0)


if __name__ == '__main__':
    unittest.main()
