# -*- coding: utf-8 -*-
"""engine.audio._file_lock 确定性回归单测：Windows msvcrt.locking 语义、重入防自死锁与 Fail-Closed 超时。"""
from __future__ import annotations

import errno
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

if str(REPO_ROOT := Path(__file__).resolve().parents[2]) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.audio import _file_lock  # noqa: E402


class _FakeNtOs:
    """只覆写 os.name='nt'，其余调用透传真实 os 模块。"""

    name = 'nt'

    def __getattr__(self, attr):
        return getattr(os, attr)


class FileLockWindowsSemanticsTest(unittest.TestCase):
    def test_windows_retries_permission_error_eacces_then_succeeds_and_pairs_seek_unlock(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            ops: list[tuple[int, int, int, int]] = []
            failures = [
                PermissionError(errno.EACCES, 'Permission denied'),
                PermissionError(errno.EACCES, 'Permission denied'),
                PermissionError(errno.EACCES, 'Permission denied'),
                BlockingIOError(errno.EAGAIN, 'Resource temporarily unavailable'),
                OSError(errno.EDEADLK, 'Resource deadlock avoided'),
            ]

            def locking(fd, operation, length):
                pos = os.lseek(fd, 0, os.SEEK_CUR)
                size = os.fstat(fd).st_size
                ops.append((operation, pos, length, size))
                if operation == crt.LK_NBLCK and failures:
                    os.lseek(fd, 7, os.SEEK_SET)
                    raise failures.pop(0)
                if operation == crt.LK_NBLCK:
                    os.lseek(fd, 3, os.SEEK_SET)

            crt.locking.side_effect = locking
            sleeps: list[float] = []
            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(_file_lock.time, 'sleep', side_effect=sleeps.append),
            ):
                with _file_lock._lock_file(root / 'index.sqlite', timeout=5.0):
                    self.assertEqual(len(ops), 6)

            self.assertEqual(len(sleeps), 5)
            self.assertTrue(all(s > 0 for s in sleeps))
            self.assertEqual(
                ops,
                [(crt.LK_NBLCK, 0, 1, 0)] * 6 + [(crt.LK_UNLCK, 0, 1, 0)],
            )

    def test_windows_timeout_fail_closed_raises_timeout_error_without_unlock(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            ops: list[int] = []

            def always_busy(fd, operation, length):
                ops.append(operation)
                raise PermissionError(errno.EACCES, 'Permission denied')

            crt.locking.side_effect = always_busy
            now = [100.0]

            def fake_monotonic():
                return now[0]

            def fake_sleep(dt):
                now[0] += max(dt, 0.05)

            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(_file_lock.time, 'monotonic', side_effect=fake_monotonic),
                mock.patch.object(_file_lock.time, 'sleep', side_effect=fake_sleep),
            ):
                with self.assertRaises(TimeoutError) as ctx:
                    with _file_lock._lock_file(root / 'index.sqlite', timeout=0.2):
                        self.fail('超时后绝不能进入临界区')

            self.assertIsInstance(ctx.exception.__cause__, PermissionError)
            self.assertEqual(ctx.exception.__cause__.errno, errno.EACCES)
            self.assertGreaterEqual(len(ops), 2)
            self.assertTrue(all(op == crt.LK_NBLCK for op in ops))
            self.assertNotIn(crt.LK_UNLCK, ops)
            self.assertEqual(vars(_file_lock._HELD).get('paths', set()), set())
            self.assertEqual(vars(_file_lock._HELD).get('ids', set()), set())

    def test_open_permission_error_is_never_retried_or_swallowed(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            open_calls = 0

            def deny_open(*args, **kwargs):
                nonlocal open_calls
                open_calls += 1
                raise PermissionError(errno.EACCES, 'Read-only directory denied')

            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(Path, 'open', side_effect=deny_open),
                mock.patch.object(_file_lock.time, 'sleep') as sleep_mock,
            ):
                with self.assertRaises(PermissionError) as ctx:
                    with _file_lock._lock_file(root / 'readonly' / 'index.sqlite', timeout=5.0):
                        self.fail('open() 权限拒绝绝不能进入临界区')

            self.assertEqual(ctx.exception.errno, errno.EACCES)
            self.assertEqual(open_calls, 1)
            crt.locking.assert_not_called()
            sleep_mock.assert_not_called()

    def test_windows_non_contention_oserror_fails_immediately_without_retry(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            crt.locking.side_effect = OSError(errno.EBADF, 'Bad file descriptor')

            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(_file_lock.time, 'sleep') as sleep_mock,
            ):
                with self.assertRaises(OSError) as ctx:
                    with _file_lock._lock_file(root / 'index.sqlite', timeout=5.0):
                        self.fail('非锁竞争错误绝不能进入临界区')

            self.assertEqual(ctx.exception.errno, errno.EBADF)
            self.assertEqual(crt.locking.call_count, 1)
            sleep_mock.assert_not_called()

    def test_windows_reentrant_extended_prefix_race_does_not_self_deadlock(self):
        """复现 CI #840 根因：并发 mkdir 使首次 resolve 保留 \\\\?\\ 前缀而重入 resolve 去掉前缀时绝不自死锁。"""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / 'byo_index_deadbeef' / 'index.sqlite'
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            held_flag = [False]
            ops: list[int] = []

            def strict_single_holder_locking(fd, operation, length):
                ops.append(operation)
                if operation == crt.LK_NBLCK:
                    if held_flag[0]:
                        raise PermissionError(errno.EACCES, 'Permission denied')
                    held_flag[0] = True
                elif operation == crt.LK_UNLCK:
                    held_flag[0] = False

            crt.locking.side_effect = strict_single_holder_locking
            ext = r'\\?' + '\\'
            drive_upper = 'C:' + r'\work\temp\byo_index_deadbeef\index.sqlite.lock'
            drive_lower = 'c:' + r'\WORK\Temp\byo_index_deadbeef\index.sqlite.lock'
            resolved_seq = iter([
                ext + drive_upper,
                drive_lower,
                ext + r'UNC\server\share\byo_index_deadbeef\index.sqlite.lock',
                r'\\SERVER\share\byo_index_deadbeef\index.sqlite.lock',
            ])

            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(Path, 'resolve', side_effect=resolved_seq),
            ):
                with _file_lock._lock_file(target, timeout=0.05):
                    with _file_lock._lock_file(target, timeout=0.05):
                        self.assertTrue(held_flag[0])
                self.assertFalse(held_flag[0])

                # UNC \\?\UNC\ 与 \\ 同样归并为同一锁键
                with _file_lock._lock_file(target, timeout=0.05):
                    with _file_lock._lock_file(target, timeout=0.05):
                        self.assertTrue(held_flag[0])
                self.assertFalse(held_flag[0])

            self.assertEqual(ops, [crt.LK_NBLCK, crt.LK_UNLCK, crt.LK_NBLCK, crt.LK_UNLCK])

    def test_reentrant_same_file_identity_via_hardlink_does_not_self_deadlock(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            a_target = root / 'a.sqlite'
            b_target = root / 'b.sqlite'
            a_lock = root / 'a.sqlite.lock'
            b_lock = root / 'b.sqlite.lock'
            a_lock.write_bytes(b'')
            os.link(a_lock, b_lock)

            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            held_flag = [False]
            ops: list[int] = []

            def strict_locking(fd, operation, length):
                ops.append(operation)
                if operation == crt.LK_NBLCK:
                    if held_flag[0]:
                        raise PermissionError(errno.EACCES, 'Permission denied')
                    held_flag[0] = True
                elif operation == crt.LK_UNLCK:
                    held_flag[0] = False

            crt.locking.side_effect = strict_locking
            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
            ):
                with _file_lock._lock_file(a_target, timeout=0.05):
                    with _file_lock._lock_file(b_target, timeout=0.05):
                        self.assertTrue(held_flag[0])
                self.assertFalse(held_flag[0])

            self.assertEqual(ops, [crt.LK_NBLCK, crt.LK_UNLCK])

    def test_unlock_error_does_not_mask_body_exception_and_cleans_held_state(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            ops: list[int] = []

            def locking(fd, operation, length):
                ops.append(operation)
                if operation == crt.LK_UNLCK:
                    raise OSError(errno.EACCES, 'unlock error')

            crt.locking.side_effect = locking
            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
            ):
                with self.assertRaisesRegex(RuntimeError, '业务异常'):
                    with _file_lock._lock_file(root / 'index.sqlite', timeout=1.0):
                        raise RuntimeError('业务异常')
                # 退出后线程本地状态已彻底清空，可再次正常加锁
                with _file_lock._lock_file(root / 'index.sqlite', timeout=1.0):
                    pass

            self.assertEqual(ops, [crt.LK_NBLCK, crt.LK_UNLCK, crt.LK_NBLCK, crt.LK_UNLCK])

    def test_rejects_symlink_and_invalid_timeout(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            real = root / 'real.lock'
            real.write_bytes(b'')
            sym_lock = root / 'index.sqlite.lock'
            sym_lock.symlink_to(real)
            with self.assertRaises(ValueError):
                with _file_lock._lock_file(root / 'index.sqlite'):
                    pass

            for bad in (-1.0, float('nan'), float('inf'), True, '5'):
                with self.assertRaises(ValueError):
                    with _file_lock._lock_file(root / 'other.sqlite', timeout=bad):
                        pass


if __name__ == '__main__':
    unittest.main()
