# -*- coding: utf-8 -*-
"""L2 守卫：校验发行包（package.json files）内全部 Python 文件的 Python 3.9 运行期兼容性。"""
from __future__ import annotations

import ast
import importlib
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def has_future_annotations(tree: ast.Module) -> bool:
    """检查模块顶部是否声明了 `from __future__ import annotations`。"""
    for node in tree.body:
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            continue
        if isinstance(node, ast.ImportFrom) and node.module == '__future__':
            if any(alias.name == 'annotations' for alias in node.names):
                return True
            continue
        break
    return False


def _collect_bitor(node: ast.AST) -> list[tuple[int, str]]:
    hits: list[tuple[int, str]] = []
    for sub in ast.walk(node):
        if isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.BitOr):
            hits.append((getattr(sub, 'lineno', 0), ast.unparse(sub) if hasattr(ast, 'unparse') else '|'))
    return hits


def _collect_runtime_type_bitor(node: ast.AST) -> list[tuple[int, str]]:
    """检查 isinstance/issubclass 第二参数中直接或元组嵌套的 PEP 604 `A | B` 表达式。"""
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return [(getattr(node, 'lineno', 0), ast.unparse(node) if hasattr(ast, 'unparse') else 'A | B')]
    if isinstance(node, ast.Tuple):
        hits: list[tuple[int, str]] = []
        for elt in node.elts:
            hits.extend(_collect_runtime_type_bitor(elt))
        return hits
    return []


def check_python39_compat(source: str, filename: str = '<string>') -> list[str]:
    """静态检查单个 Python 源码字符串是否在 Python 3.9 运行期存在不兼容构造。"""
    errors: list[str] = []
    try:
        tree = ast.parse(source, filename=filename, feature_version=(3, 9))
    except SyntaxError as exc:
        errors.append(f'{filename}:{exc.lineno}: Python 3.9 语法不兼容：{exc.msg}')
        return errors

    if not has_future_annotations(tree):
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                args = list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
                if node.args.vararg is not None:
                    args.append(node.args.vararg)
                if node.args.kwarg is not None:
                    args.append(node.args.kwarg)
                for arg in args:
                    if arg.annotation is not None:
                        for lineno, expr in _collect_bitor(arg.annotation):
                            errors.append(
                                f'{filename}:{lineno}: 缺少 `from __future__ import annotations`，参数注解含 PEP 604 表达式 `{expr}`'
                            )
                if node.returns is not None:
                    for lineno, expr in _collect_bitor(node.returns):
                        errors.append(
                            f'{filename}:{lineno}: 缺少 `from __future__ import annotations`，返回注解含 PEP 604 表达式 `{expr}`'
                        )
            elif isinstance(node, ast.AnnAssign) and node.annotation is not None:
                for lineno, expr in _collect_bitor(node.annotation):
                    errors.append(
                        f'{filename}:{lineno}: 缺少 `from __future__ import annotations`，变量注解含 PEP 604 表达式 `{expr}`'
                    )

    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ('isinstance', 'issubclass'):
            if len(node.args) >= 2:
                for lineno, expr in _collect_runtime_type_bitor(node.args[1]):
                    errors.append(
                        f'{filename}:{lineno}: 运行期 `{node.func.id}(..., {expr})` 依赖 Python 3.10+ 联合类型求值'
                    )

    return errors


def load_packed_py_files(root: Path = ROOT) -> list[str]:
    pkg = json.loads((root / 'package.json').read_text(encoding='utf-8'))
    return [rel for rel in pkg.get('files', []) if isinstance(rel, str) and rel.endswith('.py')]


class PackedPython39CompatTests(unittest.TestCase):
    def test_packed_py_files_are_python39_compatible(self):
        py_files = load_packed_py_files(ROOT)
        print(f'checked_py_files={len(py_files)}')
        self.assertGreater(len(py_files), 0, 'package.json files 中未扫描到任何 .py 文件')

        all_errors: list[str] = []
        for rel in py_files:
            file_path = ROOT.joinpath(*rel.split('/'))
            self.assertTrue(file_path.is_file(), f'打包清单中的 Python 文件缺失：{rel}')
            source = file_path.read_text(encoding='utf-8')
            all_errors.extend(check_python39_compat(source, rel))

        self.assertEqual(all_errors, [], '发现 Python 3.9 不兼容项：\n' + '\n'.join(all_errors))

    def test_audio_modules_import_and_sfx_help_exit_zero(self):
        importlib.import_module('engine.audio._file_lock')
        importlib.import_module('engine.audio.sfx_judge')

        sfx_script = ROOT / 'tools' / 'sfx_library.py'
        direct = subprocess.run(
            [sys.executable, str(sfx_script), '--help'],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            encoding='utf-8',
            timeout=30,
        )
        self.assertEqual(direct.returncode, 0, f'sfx_library.py --help 失败：stderr={direct.stderr}')
        self.assertIn('sfx_library', direct.stdout)

        node_bin = shutil.which('node')
        if node_bin:
            env = dict(os.environ)
            env['BEIMING_PYTHON'] = sys.executable
            cli_res = subprocess.run(
                [node_bin, str(ROOT / 'tools' / 'cli.mjs'), 'audio', 'sfx', '--help'],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
                encoding='utf-8',
                timeout=30,
            )
            self.assertEqual(cli_res.returncode, 0, f'beiming audio sfx --help 失败：stderr={cli_res.stderr}')
            self.assertIn('sfx_library', cli_res.stdout)

    def test_negative_samples_must_fail_guard(self):
        bad_pep604_no_future = (
            '"""sample"""\n'
            'def _file_identity(stream) -> tuple[int, int] | None:\n'
            '    return None\n'
        )
        errs_1 = check_python39_compat(bad_pep604_no_future, 'sample_pep604.py')
        self.assertTrue(errs_1, '缺少 from __future__ import annotations 的 PEP 604 注解必须被拦截')
        self.assertTrue(any('from __future__ import annotations' in e for e in errs_1), errs_1)

        bad_runtime_isinstance = (
            'from __future__ import annotations\n'
            'def check(x):\n'
            '    return isinstance(x, int | str)\n'
        )
        errs_2 = check_python39_compat(bad_runtime_isinstance, 'sample_isinstance.py')
        self.assertTrue(errs_2, '运行期 isinstance(x, int | str) 必须被拦截')
        self.assertTrue(any('isinstance' in e for e in errs_2), errs_2)

        bad_runtime_issubclass = (
            'from __future__ import annotations\n'
            'def check_cls(cls):\n'
            '    return issubclass(cls, (int, str | bytes))\n'
        )
        errs_3 = check_python39_compat(bad_runtime_issubclass, 'sample_issubclass.py')
        self.assertTrue(errs_3, '运行期 issubclass(cls, (int, str | bytes)) 必须被拦截')
        self.assertTrue(any('issubclass' in e for e in errs_3), errs_3)

        bad_py310_match = (
            'def handle(x):\n'
            '    match x:\n'
            '        case 1:\n'
            '            return 1\n'
            '    return 0\n'
        )
        errs_4 = check_python39_compat(bad_py310_match, 'sample_match.py')
        self.assertTrue(errs_4, 'Python 3.10+ match/case 语法必须被 feature_version=(3, 9) 拦截')


if __name__ == '__main__':
    unittest.main()
