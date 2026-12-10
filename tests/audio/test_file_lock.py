# -*- coding: utf-8 -*-
"""engine.audio._file_lock 确定性回归单测：Windows msvcrt.locking 语义、重入防自死锁与 Fail-Closed 超时。"""
from __future__ import annotations

import errno
import multiprocessing
import os
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import Future, ProcessPoolExecutor
from contextlib import ExitStack
from pathlib import Path, PureWindowsPath
from unittest import mock

if str(REPO_ROOT := Path(__file__).resolve().parents[2]) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from engine.audio import _file_lock  # noqa: E402


def _start_thread(fn):
    """把断言和异常传回测试线程，死锁回归由 result(timeout=...) 限时判定。"""
    result = Future()

    def run():
        try:
            result.set_result(fn())
        except BaseException as exc:
            result.set_exception(exc)

    threading.Thread(target=run, daemon=True).start()
    return result


class _FakeNtOs:
    """只覆写 os.name='nt'，其余调用透传真实 os 模块。"""

    name = 'nt'

    def __getattr__(self, attr):
        return getattr(os, attr)


class FileLockWindowsSemanticsTest(unittest.TestCase):
    def test_windows_canonical_lock_key_strips_extended_prefixes(self):
        sidecar = Path('a.lock')
        drive_path = PureWindowsPath('C:/', 'foo', 'bar.lock')
        for extended, plain in (
            (rf'\\?\{drive_path}', str(drive_path).swapcase()),
            (r'\\?\UNC\srv\share\a.lock', r'\\SRV\Share\a.lock'),
        ):
            with self.subTest(extended=extended), mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.object(Path, 'resolve', side_effect=[extended, plain]):
                self.assertEqual(_file_lock._canonical_lock_key(sidecar), _file_lock._canonical_lock_key(sidecar))

    def test_windows_retries_permission_error_eacces_then_succeeds_and_pairs_seek_unlock(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
            ops: list[tuple[int, int, int, int]] = []
            failures = [
                PermissionError(errno.EACCES, 'Permission denied'), PermissionError(errno.EACCES, 'Permission denied'),
                PermissionError(errno.EACCES, 'Permission denied'), BlockingIOError(errno.EAGAIN, 'Resource temporarily unavailable'),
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
            with mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}), mock.patch.object(_file_lock.time, 'sleep', side_effect=sleeps.append):
                with _file_lock._lock_file(root / 'index.sqlite', timeout=5.0):
                    self.assertEqual(len(ops), 6)

            self.assertEqual(len(sleeps), 5)
            self.assertTrue(all(s > 0 for s in sleeps))
            self.assertEqual(ops, [(crt.LK_NBLCK, 0, 1, 0)] * 6 + [(crt.LK_UNLCK, 0, 1, 0)])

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
                now[0] += dt

            def wait_for_mutex(*, timeout):
                self.assertAlmostEqual(timeout, 0.2)
                now[0] += 0.15
                return True

            mutex = mock.Mock()
            mutex.acquire.side_effect = wait_for_mutex
            with (
                mock.patch.object(_file_lock, '_MUTEXES', **{'setdefault.return_value': mutex}),
                mock.patch.object(_file_lock, 'os', _FakeNtOs()),
                mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(_file_lock.time, 'monotonic', side_effect=fake_monotonic),
                mock.patch.object(_file_lock.time, 'sleep', side_effect=fake_sleep),
            ):
                with self.assertRaises(TimeoutError) as ctx:
                    with _file_lock._lock_file(root / 'index.sqlite', timeout=0.2):
                        self.fail('超时后绝不能进入临界区')

            self.assertAlmostEqual(now[0], 100.2)
            mutex.release.assert_called_once()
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
                mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(Path, 'open', side_effect=deny_open), mock.patch.object(_file_lock.time, 'sleep') as sleep_mock,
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

            with mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}), mock.patch.object(_file_lock.time, 'sleep') as sleep_mock:
                with self.assertRaises(OSError) as ctx:
                    with _file_lock._lock_file(root / 'index.sqlite', timeout=5.0):
                        self.fail('非锁竞争错误绝不能进入临界区')

            self.assertEqual(ctx.exception.errno, errno.EBADF)
            self.assertEqual(crt.locking.call_count, 1)
            sleep_mock.assert_not_called()

    def test_windows_reentrant_extended_prefix_race_does_not_self_deadlock(self):
        """并发 mkdir 后，带扩展前缀和普通拼写的路径共用重入快路径。"""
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
                ext + drive_upper, drive_lower,
                ext + r'UNC\server\share\byo_index_deadbeef\index.sqlite.lock', r'\\SERVER\share\byo_index_deadbeef\index.sqlite.lock',
            ])
            with (
                mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}),
                mock.patch.object(Path, 'resolve', side_effect=resolved_seq), mock.patch.object(Path, 'open', autospec=True, side_effect=Path.open) as opened,
            ):
                with _file_lock._lock_file(target, timeout=0.05):
                    with _file_lock._lock_file(target, timeout=0.05):
                        self.assertTrue(held_flag[0])
                self.assertFalse(held_flag[0])

                opened.assert_called_once()
                opened.reset_mock()
                # UNC \\?\UNC\ 与 \\ 同样归并为同一锁键
                with _file_lock._lock_file(target, timeout=0.05):
                    with _file_lock._lock_file(target, timeout=0.05):
                        self.assertTrue(held_flag[0])
                self.assertFalse(held_flag[0])
                opened.assert_called_once()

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

            def enter_aliases():
                with _file_lock._lock_file(a_target, timeout=0.05):
                    with _file_lock._lock_file(b_target, timeout=0.05):
                        with _file_lock._lock_file(b_target, timeout=0.05):
                            self.assertTrue(held_flag[0])
                    self.assertTrue(held_flag[0])

            crt.locking.side_effect = strict_locking
            with mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}):
                _start_thread(enter_aliases).result(timeout=2)
                self.assertFalse(held_flag[0])
                with _file_lock._lock_file(b_target, timeout=0):
                    self.assertTrue(held_flag[0])

            self.assertEqual(ops, [crt.LK_NBLCK, crt.LK_UNLCK] * 2)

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
            with mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}):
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


def _acquire_without_waiting(target):
    try:
        with _file_lock._lock_file(target, timeout=0.0):
            return 'acquired'
    except TimeoutError:
        return 'contended'


def _shutdown_contender(contender, *, force: bool):
    if force:
        kill_workers = getattr(contender, 'kill_workers', None)
        if callable(kill_workers):
            kill_workers()
        for proc in list((getattr(contender, '_processes', None) or {}).values()):
            if proc.is_alive():
                proc.kill()
            proc.join(timeout=2.0)
    contender.shutdown(wait=not force, cancel_futures=True)


class FileLockContentionTest(unittest.TestCase):
    @unittest.skipIf(os.name == 'nt', 'POSIX flock fork semantics')
    def test_fork_child_exiting_context_preserves_parent_lock(self):
        contender = ProcessPoolExecutor(max_workers=1, mp_context=multiprocessing.get_context('spawn'))
        failed = False
        try:
            with tempfile.TemporaryDirectory() as td:
                target = Path(td) / 'index'
                with ExitStack() as owner:
                    owner.enter_context(_file_lock._lock_file(target))
                    child_pid = os.fork()
                    if child_pid == 0:
                        try:
                            owner.close()
                        except BaseException:
                            os._exit(1)
                        os._exit(0)
                    self.assertEqual(os.waitpid(child_pid, 0), (child_pid, 0))
                    self.assertEqual(contender.submit(_acquire_without_waiting, target).result(timeout=10.0), 'contended')
                self.assertEqual(contender.submit(_acquire_without_waiting, target).result(timeout=10.0), 'acquired')
        except BaseException:
            failed = True
            raise
        finally:
            _shutdown_contender(contender, force=failed)

    def test_reverse_alias_order_serializes_threads(self):
        with tempfile.TemporaryDirectory() as td:
            a, b = Path(td) / 'a', Path(td) / 'b'
            a.with_suffix('.lock').touch()
            os.link(a.with_suffix('.lock'), b.with_suffix('.lock'))
            attempting_b = threading.Event()
            entered_b = threading.Event()
            order = []
            identity = _file_lock._file_identity

            def observe_open(stream):
                if Path(stream.name) == b.with_suffix('.lock'):
                    attempting_b.set()
                return identity(stream)

            def reverse_order():
                with _file_lock._lock_file(b, timeout=1):
                    entered_b.set()
                    order.append('B')
                    with _file_lock._lock_file(a, timeout=0):
                        order.append('BA')

            def forward_order():
                with _file_lock._lock_file(a, timeout=1):
                    order.append('A')
                    other = _start_thread(reverse_order)
                    self.assertTrue(attempting_b.wait(1))
                    self.assertFalse(entered_b.wait(0.05))
                    with _file_lock._lock_file(b, timeout=0):
                        order.append('AB')
                    order.append('退出 A')
                other.result(timeout=2)

            # 内核锁始终成功，只有进程内物理身份互斥才能阻止重叠。
            with mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': mock.Mock()}), mock.patch.object(_file_lock, '_file_identity', side_effect=observe_open):
                _start_thread(forward_order).result(timeout=4)
            self.assertEqual(order, ['A', 'AB', '退出 A', 'B', 'BA'])

    def test_contended_thread_timeout(self):
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / 'index'
            for timeout in (0, 0.05):
                with self.subTest(timeout=timeout):
                    held = threading.Event()
                    release = threading.Event()
                    released = threading.Event()
                    acquire_timeouts: list[float] = []

                    class _RecordingLock:
                        def __init__(self): self._lock = threading.Lock()
                        def acquire(self, blocking=True, timeout=-1):
                            acquire_timeouts.append(timeout)
                            return self._lock.acquire(blocking, timeout)
                        def release(self): return self._lock.release()

                    class _TrackingMutexMap(dict):
                        def setdefault(self, key, default=None):
                            if key not in self:
                                self[key] = _RecordingLock()
                            return self[key]

                    def hold(held_ev=held, release_ev=release, released_ev=released):
                        try:
                            with _file_lock._lock_file(target):
                                held_ev.set()
                                self.assertTrue(release_ev.wait(5), '持锁线程超时前未收到释放信号')
                        finally:
                            released_ev.set()

                    with mock.patch.object(_file_lock, '_MUTEXES', _TrackingMutexMap()):
                        owner = _start_thread(hold)
                        try:
                            self.assertTrue(held.wait(2))
                            acquire_timeouts.clear()
                            start = time.monotonic()
                            with self.assertRaises(TimeoutError), _file_lock._lock_file(target, timeout=timeout):
                                self.fail('竞争线程进入了临界区')
                            elapsed = time.monotonic() - start
                            self.assertGreaterEqual(elapsed, timeout * 0.9)
                            self.assertFalse(released.is_set(), '竞争线程应在持锁方释放前超时返回')
                            self.assertFalse(owner.done(), '竞争线程超时返回时持锁线程应仍在临界区内')
                            self.assertEqual(len(acquire_timeouts), 1)
                            self.assertGreaterEqual(acquire_timeouts[0], 0.0)
                            self.assertLessEqual(acquire_timeouts[0], timeout)
                        finally:
                            release.set()
                        owner.result(timeout=2)
                        with _file_lock._lock_file(target, timeout=0):
                            pass

    @unittest.skipIf(os.name == 'nt', 'POSIX flock 语义')
    def test_posix_kernel_contention_respects_deadline_and_propagates_ebadf(self):
        import fcntl

        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / 'index'
            with target.with_suffix('.lock').open('a+b') as holder:
                fcntl.flock(holder, fcntl.LOCK_EX)
                flock = fcntl.flock

                def nonblocking_flock(fd, flags):
                    self.assertEqual(flags, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    flock(fd, flags)

                for timeout in (0, 0.05):
                    now = [100.0]
                    sleeps: list[float] = []

                    def fake_monotonic(clock=now):
                        return clock[0]

                    def fake_sleep(dt, clock=now, recorded=sleeps):
                        self.assertGreater(dt, 0)
                        recorded.append(dt)
                        clock[0] += dt

                    with (
                        self.subTest(timeout=timeout),
                        mock.patch.object(fcntl, 'flock', side_effect=nonblocking_flock) as acquire,
                        mock.patch.object(_file_lock.time, 'monotonic', side_effect=fake_monotonic),
                        mock.patch.object(_file_lock.time, 'sleep', side_effect=fake_sleep) as sleep,
                    ):
                        with self.assertRaises(TimeoutError) as ctx, _file_lock._lock_file(target, timeout=timeout):
                            self.fail('内核仍持有互斥锁')
                        self.assertIsInstance(ctx.exception.__cause__, OSError)
                        self.assertAlmostEqual(now[0] - 100.0, timeout)
                        if timeout == 0:
                            acquire.assert_called_once()
                            sleep.assert_not_called()
                        else:
                            self.assertGreaterEqual(acquire.call_count, 2)
                            self.assertTrue(sleep.called)
                            self.assertAlmostEqual(sum(sleeps), timeout)

            bad_fd = OSError(errno.EBADF, 'Bad file descriptor')
            with (
                mock.patch.object(fcntl, 'flock', side_effect=bad_fd) as acquire,
                mock.patch.object(time, 'sleep') as sleep,
                self.assertRaises(OSError) as ctx,
                _file_lock._lock_file(target),
            ):
                self.fail('EBADF 后进入了临界区')
            self.assertIs(ctx.exception, bad_fd)
            acquire.assert_called_once()
            sleep.assert_not_called()

    def test_same_tick_monotonic_ulp_overshoot_is_clamped_to_timeout(self):
        """Windows 低分辨率 monotonic() 同刻度返回时，remaining 不得因 IEEE-754 1 ULP 舍入上溢超过 timeout。"""
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / 'index'
            for t0, timeout in ((200.0, 0.05), (100.0, 0.2), (100.0, 0.001)):
                with self.subTest(stage='mutex', t0=t0, timeout=timeout):
                    self.assertGreater((t0 + timeout) - t0, timeout)
                    acquire_timeouts: list[float] = []
                    mutex = mock.Mock()

                    def fail_acquire(*, timeout):
                        acquire_timeouts.append(timeout)
                        return False

                    mutex.acquire.side_effect = fail_acquire
                    with mock.patch.object(_file_lock, '_MUTEXES', **{'setdefault.return_value': mutex}), mock.patch.object(_file_lock.time, 'monotonic', return_value=t0):
                        with self.assertRaises(TimeoutError), _file_lock._lock_file(target, timeout=timeout):
                            self.fail('同刻度互斥超时后不应进入临界区')

                    self.assertEqual(len(acquire_timeouts), 1)
                    self.assertGreaterEqual(acquire_timeouts[0], 0.0)
                    self.assertLessEqual(acquire_timeouts[0], timeout)
                    self.assertEqual(acquire_timeouts[0], timeout)
                    mutex.release.assert_not_called()

            # 内核锁重试分支在同刻度返回且 timeout < delay/2 时，sleep 时长同样严格满足 0 < dt <= timeout。
            t0, timeout = 100.0, 0.001
            with self.subTest(stage='kernel_sleep', t0=t0, timeout=timeout):
                self.assertGreater((t0 + timeout) - t0, timeout)
                crt = mock.Mock(LK_NBLCK=2, LK_UNLCK=0)
                crt.locking.side_effect = PermissionError(errno.EACCES, 'Permission denied')
                now = [t0]
                sleeps: list[float] = []

                def fake_sleep(dt):
                    sleeps.append(dt)
                    now[0] += dt

                with (
                    mock.patch.object(_file_lock, 'os', _FakeNtOs()), mock.patch.dict(sys.modules, {'msvcrt': crt}),
                    mock.patch.object(_file_lock.time, 'monotonic', side_effect=lambda: now[0]), mock.patch.object(_file_lock.time, 'sleep', side_effect=fake_sleep),
                ):
                    with self.assertRaises(TimeoutError), _file_lock._lock_file(target, timeout=timeout):
                        self.fail('内核锁超时后不应进入临界区')

                self.assertEqual(len(sleeps), 1)
                self.assertGreater(sleeps[0], 0.0)
                self.assertLessEqual(sleeps[0], timeout)
                self.assertEqual(sleeps[0], timeout)

    def test_async_interrupt_around_held_registration_leaves_no_leak(self):
        class _InterruptSet(set):
            def __init__(self, mode=None, trigger_after=0):
                super().__init__()
                self.mode, self.trigger_after, self.calls = mode, trigger_after, 0

            def add(self, value):
                self.calls += 1
                if self.mode == 'before' and self.calls > self.trigger_after:
                    raise KeyboardInterrupt('before add')
                super().add(value)
                if self.mode == 'after' and self.calls > self.trigger_after:
                    raise KeyboardInterrupt('after add')

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            a_target, b_target = root / 'a.sqlite', root / 'b.sqlite'
            a_lock, b_lock = root / 'a.sqlite.lock', root / 'b.sqlite.lock'
            a_lock.write_bytes(b'')
            os.link(a_lock, b_lock)
            for target_set in ('paths', 'ids', 'alias_paths'):
                for mode in ('before', 'after'):
                    with self.subTest(target_set=target_set, mode=mode):
                        paths = _InterruptSet(mode if target_set in ('paths', 'alias_paths') else None, 1 if target_set == 'alias_paths' else 0)
                        ids = _InterruptSet(mode if target_set == 'ids' else None)
                        prev = (vars(_file_lock._HELD).get('paths'), vars(_file_lock._HELD).get('ids'))
                        _file_lock._HELD.paths, _file_lock._HELD.ids = paths, ids
                        try:
                            with self.assertRaises(KeyboardInterrupt):
                                if target_set == 'alias_paths':
                                    with _file_lock._lock_file(a_target, timeout=1.0), _file_lock._lock_file(b_target, timeout=1.0):
                                        self.fail('中断后不应进入临界区')
                                else:
                                    with _file_lock._lock_file(a_target, timeout=1.0):
                                        self.fail('中断后不应进入临界区')
                            self.assertEqual((paths, ids), (set(), set()))
                        finally:
                            for attr, old in (('paths', prev[0]), ('ids', prev[1])):
                                if old is None:
                                    vars(_file_lock._HELD).pop(attr, None)
                                else:
                                    setattr(_file_lock._HELD, attr, old)
            with _file_lock._lock_file(a_target, timeout=0.0):
                pass


if __name__ == '__main__':
    unittest.main()
