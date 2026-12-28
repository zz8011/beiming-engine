# -*- coding: utf-8 -*-
"""L2 守卫：`engine/` 与 `tools/` 下全部 Python 源码（外加 package.json files 里的 .py 条目）必须能在 Python 3.9 上运行。

本文件自身也会在 CI 的 Python 3.9 腿里被执行，所以只能用 3.9 可解析、可求值的写法。
Ruff 的 target-version=py39 不拦 PEP 604，因此以 AST 全量扫描（feature_version=(3, 9)）加真实 3.9 解释器两道防线兜底。
"""
from __future__ import annotations

import ast
import importlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

SCAN_DIRS = ('engine', 'tools')
SKIP_DIRS = frozenset({'__pycache__', '.venv', 'venv', 'node_modules', '.git', 'site-packages', '.mypy_cache', '.ruff_cache'})

# 运行期（from-import 或属性访问）在 3.9 上不存在的成员：模块 -> 成员名。
UNAVAILABLE_ON_39 = {
    'typing': frozenset({
        'Self', 'Never', 'assert_never', 'TypeAlias', 'ParamSpec', 'Concatenate', 'TypeGuard', 'NotRequired',
        'Required', 'Unpack', 'LiteralString', 'override', 'dataclass_transform', 'TypeVarTuple',
    }),
    'enum': frozenset({'StrEnum', 'ReprEnum', 'EnumCheck', 'global_enum', 'verify', 'FlagBoundary', 'EnumType', 'member', 'nonmember'}),
    'itertools': frozenset({'pairwise', 'batched'}),
}
# 3.9 标准库里还没有的模块（graphlib、zoneinfo 是 3.9 新增，不在此列）。
UNAVAILABLE_MODULES = frozenset({
    'tomllib', 'wsgiref.types', 'asyncio.taskgroups', 'asyncio.timeouts', 'asyncio.mixins', 'importlib.resources.abc',
})
DATACLASS_310_KWARGS = frozenset({'slots', 'kw_only', 'match_args'})
BUILTIN_TYPE_NAMES = frozenset({'int', 'str', 'float', 'bool', 'bytes', 'list', 'dict', 'set', 'tuple', 'object', 'type'})


class ScanError(RuntimeError):
    """扫描本身不成立（零样本、路径逃逸等）；一律按失败处理，不静默放行。"""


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


def _is_bitor(node: ast.AST) -> bool:
    return isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr)


def _collect_bitor(node: ast.AST) -> list[tuple[int, str]]:
    return [(getattr(sub, 'lineno', 0), ast.unparse(sub)) for sub in ast.walk(node) if _is_bitor(sub)]


def _collect_runtime_type_bitor(node: ast.AST) -> list[tuple[int, str]]:
    """isinstance/issubclass 第二参数中直接或元组嵌套的 `A | B`。"""
    if _is_bitor(node):
        return [(getattr(node, 'lineno', 0), ast.unparse(node))]
    if isinstance(node, ast.Tuple):
        return [hit for elt in node.elts for hit in _collect_runtime_type_bitor(elt)]
    return []


def _is_type_checking(test: ast.expr) -> bool:
    return (isinstance(test, ast.Name) and test.id == 'TYPE_CHECKING') or (
        isinstance(test, ast.Attribute) and test.attr == 'TYPE_CHECKING'
    )


def _runtime_walk(node: ast.AST, skip_annotations: bool):
    """只遍历运行期会被求值的节点：跳过 `if TYPE_CHECKING:` 主体；有 future 声明时再跳过注解。"""
    yield node
    for field, value in ast.iter_fields(node):
        if isinstance(node, ast.If) and field == 'body' and _is_type_checking(node.test):
            continue
        if skip_annotations and field in ('annotation', 'returns'):
            continue
        for child in value if isinstance(value, list) else [value]:
            if isinstance(child, ast.AST):
                yield from _runtime_walk(child, skip_annotations)


def _module_aliases(tree: ast.Module) -> dict[str, str]:
    """`import typing as t` -> {'t': 'typing'}；只记 UNAVAILABLE_ON_39 与 dataclasses 关心的模块。"""
    wanted = set(UNAVAILABLE_ON_39) | {'dataclasses'}
    aliases: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in wanted:
                    aliases[alias.asname or alias.name] = alias.name
    return aliases


def _is_type_like(node: ast.AST, typing_names: set[str], aliases: dict[str, str]) -> bool:
    """明确是类型对象的表达式：None、内建类型名、typing 成员，及它们的下标与联合。"""
    if isinstance(node, ast.Constant):
        return node.value is None
    if isinstance(node, ast.Name):
        return node.id in BUILTIN_TYPE_NAMES or node.id in typing_names
    if isinstance(node, ast.Attribute):
        return isinstance(node.value, ast.Name) and aliases.get(node.value.id) == 'typing'
    if isinstance(node, ast.Subscript):
        return _is_type_like(node.value, typing_names, aliases)
    if _is_bitor(node):
        return _is_type_like(node.left, typing_names, aliases) or _is_type_like(node.right, typing_names, aliases)
    return False


def _is_dataclass_call(func: ast.expr, aliases: dict[str, str]) -> bool:
    if isinstance(func, ast.Name):
        return func.id == 'dataclass'
    return isinstance(func, ast.Attribute) and func.attr == 'dataclass' and isinstance(func.value, ast.Name) \
        and aliases.get(func.value.id) == 'dataclasses'


def check_python39_compat(source: str, filename: str = '<string>') -> list[str]:
    """静态检查单个 Python 源码字符串在 Python 3.9 运行期的不兼容构造，返回错误列表。"""
    try:
        tree = ast.parse(source, filename=filename, feature_version=(3, 9))
    except (SyntaxError, ValueError) as exc:
        return [f'{filename}:{getattr(exc, "lineno", 0)}: Python 3.9 语法不兼容：{getattr(exc, "msg", exc)}']

    errors: list[str] = []
    future = has_future_annotations(tree)

    if not future:
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                args = list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
                args += [a for a in (node.args.vararg, node.args.kwarg) if a is not None]
                annotations = [('参数', a.annotation) for a in args] + [('返回', node.returns)]
            elif isinstance(node, ast.AnnAssign):
                annotations = [('变量', node.annotation)]
            else:
                continue
            for kind, annotation in annotations:
                if annotation is not None:
                    for lineno, expr in _collect_bitor(annotation):
                        errors.append(f'{filename}:{lineno}: 缺少 `from __future__ import annotations`，{kind}注解含 PEP 604 表达式 `{expr}`')

    aliases = _module_aliases(tree)
    typing_names = {a.asname or a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module == 'typing' for a in n.names}

    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ('isinstance', 'issubclass') and len(node.args) >= 2:
            for lineno, expr in _collect_runtime_type_bitor(node.args[1]):
                errors.append(f'{filename}:{lineno}: 运行期 `{node.func.id}(..., {expr})` 依赖 Python 3.10+ 联合类型求值')

    for node in _runtime_walk(tree, skip_annotations=future):
        lineno = getattr(node, 'lineno', 0)
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in UNAVAILABLE_MODULES:
                    errors.append(f'{filename}:{lineno}: 导入 Python 3.9 标准库没有的模块 `{alias.name}`')
        elif isinstance(node, ast.ImportFrom) and node.module:
            if node.module in UNAVAILABLE_MODULES:
                errors.append(f'{filename}:{lineno}: 导入 Python 3.9 标准库没有的模块 `{node.module}`')
            for alias in node.names:
                if f'{node.module}.{alias.name}' in UNAVAILABLE_MODULES:
                    errors.append(f'{filename}:{lineno}: 导入 Python 3.9 标准库没有的模块 `{node.module}.{alias.name}`')
                if alias.name in UNAVAILABLE_ON_39.get(node.module, ()):
                    errors.append(f'{filename}:{lineno}: `from {node.module} import {alias.name}` 在 Python 3.9 不存在（3.10+ 运行期 API）')
        elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            module = aliases.get(node.value.id)
            if module in UNAVAILABLE_ON_39 and node.attr in UNAVAILABLE_ON_39[module]:
                errors.append(f'{filename}:{lineno}: `{module}.{node.attr}` 在 Python 3.9 不存在（3.10+ 运行期 API）')
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id == 'zip' and any(k.arg == 'strict' for k in node.keywords):
                errors.append(f'{filename}:{lineno}: `zip(..., strict=...)` 是 Python 3.10+ 关键字参数')
            if _is_dataclass_call(node.func, aliases):
                for kw in node.keywords:
                    if kw.arg in DATACLASS_310_KWARGS:
                        errors.append(f'{filename}:{lineno}: `dataclass({kw.arg}=...)` 是 Python 3.10+ 关键字参数')
        elif _is_bitor(node) and (_is_type_like(node.left, typing_names, aliases) or _is_type_like(node.right, typing_names, aliases)):
            errors.append(f'{filename}:{lineno}: 运行期类型联合表达式 `{ast.unparse(node)}` 在 Python 3.9 求值即 TypeError')

    return errors


def packed_py_entries(root: Path) -> list[str]:
    pkg = json.loads((root / 'package.json').read_text(encoding='utf-8'))
    return [rel for rel in pkg.get('files', []) if isinstance(rel, str) and rel.endswith('.py')]


def collect_py_files(root: Path = ROOT) -> list[str]:
    """递归收集 SCAN_DIRS 下全部 .py（POSIX 相对路径，已排序）并并入打包清单里的 .py 条目。

    不跟随目录软链；指向仓库外的 .py 软链按逃逸处理，直接抛 ScanError。
    """
    root_real = root.resolve()
    found: set[str] = set()
    for scan_dir in SCAN_DIRS:
        base = root / scan_dir
        if not base.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for name in filenames:
                if not name.endswith('.py'):
                    continue
                path = Path(dirpath) / name
                if root_real not in Path(os.path.realpath(path)).parents:
                    raise ScanError(f'{path} 的真实路径逃出仓库根目录')
                found.add(path.relative_to(root).as_posix())
    found.update(Path(rel).as_posix() for rel in packed_py_entries(root))
    return sorted(found)


def scan_python39_compat(root: Path = ROOT) -> tuple[int, list[str]]:
    """返回 (扫描文件数, 错误列表)；零样本、缺文件、读不出来都算错误，绝不静默通过。"""
    files = collect_py_files(root)
    if not files:
        raise ScanError('未扫描到任何 .py 文件（零样本不得放行）')
    errors: list[str] = []
    for rel in files:
        path = root.joinpath(*rel.split('/'))
        try:
            source = path.read_text(encoding='utf-8')
        except (OSError, UnicodeDecodeError) as exc:
            errors.append(f'{rel}: 读取失败：{exc}')
            continue
        errors.extend(check_python39_compat(source, rel))
    return len(files), errors


class PackedPython39CompatTests(unittest.TestCase):
    def test_all_engine_and_tools_py_are_python39_compatible(self):
        count, errors = scan_python39_compat(ROOT)
        print(f'checked_py_files={count}')
        self.assertGreater(count, 0)
        self.assertEqual(errors, [], '发现 Python 3.9 不兼容项：\n' + '\n'.join(errors))

    def test_packed_py_entries_are_scanned(self):
        scanned = set(collect_py_files(ROOT))
        packed = packed_py_entries(ROOT)
        self.assertGreater(len(packed), 0, 'package.json files 中未发现任何 .py 条目')
        for rel in packed:
            self.assertTrue(ROOT.joinpath(*rel.split('/')).is_file(), f'打包清单中的 Python 文件缺失：{rel}')
            self.assertIn(rel, scanned)

    def test_stdlib_audio_modules_import_and_sfx_help_exit_zero(self):
        importlib.import_module('engine.audio._file_lock')
        importlib.import_module('engine.audio.sfx_library')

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


    # numpy>=2.2 的锁文件装不进 3.9，所以 CI 的 3.9 腿设 BEIMING_PY39_SMOKE=1 显式声明不装重型依赖，
    # 此项改由上面的全量 AST 扫描加 py_compile 兜底；其余环境（含 3.12 全量腿）必须真导入。
    @unittest.skipIf(os.environ.get('BEIMING_PY39_SMOKE') == '1', 'Python 3.9 冒烟腿不安装 numpy/scipy/soundfile')
    def test_sfx_judge_imports_with_third_party_deps(self):
        importlib.import_module('engine.audio.sfx_judge')


# 规则名 -> (必须被拦截的源码, 报错里必须出现的片段)
NEGATIVE_CASES = {
    'pep604-annotation-without-future': ('def f(s) -> tuple[int, int] | None:\n    return None\n', 'from __future__ import annotations'),
    'isinstance-union': ('from __future__ import annotations\ndef f(x):\n    return isinstance(x, int | str)\n', 'isinstance'),
    'issubclass-union': ('from __future__ import annotations\ndef f(c):\n    return issubclass(c, (int, str | bytes))\n', 'issubclass'),
    'match-statement': ('def f(x):\n    match x:\n        case 1:\n            return 1\n', '语法不兼容'),
    'typing-from-import': ('from typing import Self\n', 'typing import Self'),
    'typing-from-import-late-name': ('from typing import Optional, override\n', 'typing import override'),
    'typing-attribute': ('import typing\nx = typing.TypeAlias\n', 'typing.TypeAlias'),
    'typing-attribute-alias': ('import typing as t\nx = t.ParamSpec("P")\n', 'typing.ParamSpec'),
    'typing-attribute-despite-future': ('from __future__ import annotations\nimport typing\nx = typing.Never\n', 'typing.Never'),
    'typing-attribute-in-unfuture-annotation': ('import typing\ndef f() -> typing.Self:\n    pass\n', 'typing.Self'),
    'typing-in-type-checking-else': ('from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    pass\nelse:\n    from typing import Self\n', 'typing import Self'),
    'stdlib-tomllib': ('import tomllib\n', 'tomllib'),
    'stdlib-tomllib-from': ('from tomllib import loads\n', 'tomllib'),
    'stdlib-wsgiref-types': ('from wsgiref.types import WSGIApplication\n', 'wsgiref.types'),
    'stdlib-wsgiref-types-submodule': ('from wsgiref import types\n', 'wsgiref.types'),
    'enum-from-import': ('from enum import StrEnum\n', 'enum import StrEnum'),
    'enum-attribute': ('import enum\nclass A(enum.StrEnum):\n    pass\n', 'enum.StrEnum'),
    'enum-verify': ('from enum import verify, EnumCheck\n', 'enum import verify'),
    'itertools-pairwise': ('import itertools\nx = list(itertools.pairwise([1, 2]))\n', 'itertools.pairwise'),
    'zip-strict': ('def f(a, b):\n    return list(zip(a, b, strict=True))\n', 'zip'),
    'dataclass-slots': ('from dataclasses import dataclass\n@dataclass(slots=True)\nclass A:\n    x: int\n', 'dataclass(slots'),
    'dataclass-kw-only': ('from dataclasses import dataclass\n@dataclass(frozen=True, kw_only=True)\nclass A:\n    x: int\n', 'dataclass(kw_only'),
    'dataclasses-match-args': ('import dataclasses\n@dataclasses.dataclass(match_args=False)\nclass A:\n    x: int\n', 'dataclass(match_args'),
    'runtime-union-alias': ('X = int | str\n', '类型联合表达式'),
    'runtime-union-none-despite-future': ('from __future__ import annotations\nAlias = str | None\n', '类型联合表达式'),
    'runtime-union-in-function': ('def f():\n    T = list[int] | None\n    return T\n', '类型联合表达式'),
    'runtime-union-typing-name': ('from typing import Optional\nT = Optional[int] | str\n', '类型联合表达式'),
    'runtime-union-typing-attr': ('import typing\nT = typing.Any | None\n', '类型联合表达式'),
}

# 合法写法必须零误报。
POSITIVE_CASES = {
    'int-bitor': 'a = 1\nb = 2\nc = a | b\n',
    'flags-bitor': 'import os\nfd = os.open("x", os.O_RDONLY | os.O_NONBLOCK)\n',
    'future-annotation-union': 'from __future__ import annotations\ndef f(x: int | None) -> str | None:\n    y: int | None = x\n    return None\n',
    'type-checking-guard': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from typing import Self\n    X = int | str\n',
    'typing-ok-members': 'from typing import Optional, Union, Literal, Protocol, get_args\n',
    'graphlib-and-zoneinfo': 'import graphlib\nimport zoneinfo\n',
    'zip-plain': 'x = list(zip([1], [2]))\n',
    'dataclass-plain': 'from dataclasses import dataclass\n@dataclass(frozen=True, order=True)\nclass A:\n    x: int\n',
    'enum-plain': 'import enum\nclass A(enum.Enum):\n    X = 1\n',
    'isinstance-tuple': 'def f(x):\n    return isinstance(x, (int, str))\n',
    'future-annotation-typing-attr': 'from __future__ import annotations\nimport typing\ndef f() -> typing.Self:\n    pass\n',
}


class Python39GuardNegativeTests(unittest.TestCase):
    def test_every_rule_fails_red_on_bad_sample(self):
        for name, (source, needle) in NEGATIVE_CASES.items():
            with self.subTest(rule=name):
                errors = check_python39_compat(source, f'{name}.py')
                self.assertTrue(errors, f'{name} 必须被拦截')
                self.assertTrue(any(needle in e for e in errors), f'{name} 报错应含 {needle!r}：{errors}')

    def test_valid_code_has_no_false_positive(self):
        for name, source in POSITIVE_CASES.items():
            with self.subTest(sample=name):
                self.assertEqual(check_python39_compat(source, f'{name}.py'), [])

    def test_unreadable_or_corrupt_source_is_an_error_not_a_pass(self):
        self.assertTrue(check_python39_compat('x = 1\0\n', 'nul.py'))
        self.assertTrue(check_python39_compat('def (:\n', 'broken.py'))

    def test_zero_samples_must_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'engine').mkdir()
            (root / 'tools' / '__pycache__').mkdir(parents=True)
            (root / 'tools' / '__pycache__' / 'skipped.py').write_text('x = 1\n', encoding='utf-8')
            (root / 'package.json').write_text('{"files": []}', encoding='utf-8')
            with self.assertRaises(ScanError):
                scan_python39_compat(root)

    def test_full_scan_reports_bad_file_and_missing_packed_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'engine' / 'sub').mkdir(parents=True)
            (root / 'engine' / 'sub' / 'bad.py').write_text('import tomllib\n', encoding='utf-8')
            (root / 'tools').mkdir()
            (root / 'tools' / 'good.py').write_text('x = 1\n', encoding='utf-8')
            (root / 'tools' / 'latin1.py').write_bytes(b'# \xff\xfe\nx = 1\n')
            (root / 'package.json').write_text('{"files": ["tools/missing.py"]}', encoding='utf-8')
            count, errors = scan_python39_compat(root)
            self.assertEqual(count, 4)
            self.assertTrue(any('engine/sub/bad.py' in e and 'tomllib' in e for e in errors), errors)
            self.assertTrue(any('tools/missing.py' in e for e in errors), errors)
            self.assertTrue(any('tools/latin1.py' in e for e in errors), errors)
            self.assertFalse(any('tools/good.py' in e for e in errors), errors)

    def test_symlink_escaping_repo_root_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp)
            (root / 'engine').mkdir()
            (root / 'tools').mkdir()
            (root / 'package.json').write_text('{"files": []}', encoding='utf-8')
            target = Path(outside) / 'evil.py'
            target.write_text('x = 1\n', encoding='utf-8')
            try:
                os.symlink(target, root / 'engine' / 'evil.py')
            except (OSError, NotImplementedError):
                self.skipTest('当前平台不允许创建软链')
            with self.assertRaises(ScanError):
                collect_py_files(root)


if __name__ == '__main__':
    unittest.main()
