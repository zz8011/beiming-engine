"""以稳定的旁路文件串行化资产锁和索引的跨进程读改写。"""
from __future__ import annotations

import contextlib
import errno
import math
import os
import random
import threading
import time
import weakref
from pathlib import Path


_MUTEXES = weakref.WeakValueDictionary()
_GUARD = threading.Lock()
_HELD = threading.local()

_DEFAULT_TIMEOUT_S = 30.0
_WIN_BUSY_ERRNOS = frozenset(
    code
    for code in (
        errno.EACCES,
        errno.EAGAIN,
        getattr(errno, 'EWOULDBLOCK', errno.EAGAIN),
        errno.EDEADLK,
        getattr(errno, 'EDEADLOCK', errno.EDEADLK),
    )
)
_WIN_BUSY_WINERRORS = frozenset((32, 33))


def _is_link_or_junction(p: Path) -> bool:
    return p.is_symlink() or bool(getattr(p, 'is_junction', lambda: False)())


def _canonical_lock_key(sidecar: Path) -> str:
    """规范化跨重入锁键，避免 Windows ntpath.realpath 并发创建目录时保留 \\\\?\\ 前缀导致自死锁。"""
    s = str(sidecar.resolve())
    if os.name == 'nt':
        if len(s) > 8 and s[:8].upper() == '\\\\?\\UNC\\':
            s = '\\\\' + s[8:]
        elif len(s) >= 7 and s.startswith('\\\\?\\') and s[4].isascii() and s[4].isalpha() and s[5:7] == ':\\':
            s = s[4:]
        return s.replace('/', '\\').lower()
    return s


def _file_identity(stream) -> tuple[int, int] | None:
    """提取已打开句柄的 (st_dev, st_ino) 内核身份，作为路径别名重入的兜底防自死锁依据。"""
    try:
        st = os.fstat(stream.fileno())
    except OSError:
        return None
    dev = getattr(st, 'st_dev', None)
    ino = getattr(st, 'st_ino', None)
    if (
        isinstance(dev, int)
        and not isinstance(dev, bool)
        and isinstance(ino, int)
        and not isinstance(ino, bool)
        and ino != 0
    ):
        return (dev, ino)
    return None


def _is_win_lock_busy(exc: OSError) -> bool:
    return (
        isinstance(exc, BlockingIOError)
        or exc.errno in _WIN_BUSY_ERRNOS
        or getattr(exc, 'winerror', None) in _WIN_BUSY_WINERRORS
    )


def _remaining_timeout(deadline: float, max_timeout: float) -> float:
    """计算剩余等待时长并严格钳位到 [0.0, max_timeout]，防止同刻度 IEEE-754 ULP 上溢。"""
    return min(max_timeout, max(0.0, deadline - time.monotonic()))


@contextlib.contextmanager
def _kernel_lock(stream, deadline, timeout_message, max_timeout):
    windows = os.name == 'nt'
    if windows:
        import msvcrt
    else:
        import fcntl

    fd = stream.fileno()
    delay = 0.01
    while True:
        if windows:
            stream.seek(0)
        try:
            if windows:
                # 字节锁可跨过 EOF，写入占位字节会与其他进程的锁冲突。
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError as exc:
            if windows:
                busy = _is_win_lock_busy(exc)
            else:
                busy = isinstance(exc, BlockingIOError) or exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK)
            if not busy:
                raise
            remaining = _remaining_timeout(deadline, max_timeout)
            if remaining <= 0:
                raise TimeoutError(timeout_message) from exc
            time.sleep(min(remaining, random.uniform(delay / 2, delay)))
            delay = min(0.2, delay * 2)

    owner_pid = None if windows else os.getpid()
    try:
        yield
    finally:
        with contextlib.suppress(OSError):
            if windows:
                stream.seek(0)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            elif os.getpid() == owner_pid:
                fcntl.flock(fd, fcntl.LOCK_UN)


@contextlib.contextmanager
def _lock_file(path, *, timeout: float = _DEFAULT_TIMEOUT_S):
    if (
        isinstance(timeout, bool)
        or not isinstance(timeout, (int, float))
        or not math.isfinite(timeout)
        or timeout < 0
    ):
        raise ValueError(f'锁超时须为非负有限数：{timeout!r}')
    timeout = float(timeout)
    deadline = time.monotonic() + timeout
    target = Path(path).expanduser().absolute()
    sidecar = target.with_name(target.name + '.lock')
    if _is_link_or_junction(target) or _is_link_or_junction(sidecar):
        raise ValueError('锁文件不能是符号链接')
    key = _canonical_lock_key(sidecar)
    held_paths = vars(_HELD).setdefault('paths', set())
    held_ids = vars(_HELD).setdefault('ids', set())
    if key in held_paths:
        yield
        return
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.ExitStack() as cleanup, sidecar.open('a+b') as stream:
        file_id = _file_identity(stream)
        if file_id is not None and file_id in held_ids:
            stream.close()
            cleanup.callback(held_paths.discard, key)
            held_paths.add(key)
            yield
            return

        lock_key = ('id', file_id) if file_id is not None else ('path', key)
        with _GUARD:
            mutex = _MUTEXES.setdefault(lock_key, threading.Lock())
        timeout_message = f'等待文件锁超时（{timeout:g}s）：{sidecar}'
        while True:
            remaining = _remaining_timeout(deadline, timeout)
            if mutex.acquire(timeout=min(remaining, threading.TIMEOUT_MAX)):
                break
            if remaining <= threading.TIMEOUT_MAX:
                raise TimeoutError(timeout_message)
        cleanup.callback(mutex.release)

        with _kernel_lock(stream, deadline, timeout_message, timeout):
            cleanup.callback(held_paths.discard, key)
            held_paths.add(key)
            if file_id is not None:
                cleanup.callback(held_ids.discard, file_id)
                held_ids.add(file_id)
            yield
