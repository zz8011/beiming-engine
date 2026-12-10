"""以稳定的旁路文件串行化资产锁和索引的跨进程读改写。"""
import contextlib
import errno
import math
import os
import random
import threading
import time
import weakref
from pathlib import Path


_PATH_LOCKS = weakref.WeakValueDictionary()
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


@contextlib.contextmanager
def _lock_file(path, *, timeout: float = _DEFAULT_TIMEOUT_S):
    if (
        isinstance(timeout, bool)
        or not isinstance(timeout, (int, float))
        or not math.isfinite(timeout)
        or timeout < 0
    ):
        raise ValueError(f'锁超时须为非负有限数：{timeout!r}')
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
    with _GUARD:
        mutex = _PATH_LOCKS.setdefault(key, threading.Lock())
    with mutex:
        sidecar.parent.mkdir(parents=True, exist_ok=True)
        with sidecar.open('a+b') as stream:
            file_id = _file_identity(stream)
            if file_id is not None and file_id in held_ids:
                yield
                return
            locked = False
            if os.name == 'nt':
                import msvcrt
                # 字节锁可跨过 EOF，写入占位字节会与其他进程的锁冲突。
                deadline = time.monotonic() + float(timeout)
                delay = 0.01
                while True:
                    stream.seek(0)
                    try:
                        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                        locked = True
                        break
                    except OSError as exc:
                        if not _is_win_lock_busy(exc):
                            raise
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise TimeoutError(f'等待文件锁超时（{timeout:g}s）：{sidecar}') from exc
                        time.sleep(min(remaining, random.uniform(delay / 2, delay)))
                        delay = min(0.2, delay * 2)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
                locked = True
            held_paths.add(key)
            if file_id is not None:
                held_ids.add(file_id)
            try:
                yield
            finally:
                held_paths.discard(key)
                if file_id is not None:
                    held_ids.discard(file_id)
                if locked and os.name == 'nt':
                    with contextlib.suppress(OSError):
                        stream.seek(0)
                        msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
