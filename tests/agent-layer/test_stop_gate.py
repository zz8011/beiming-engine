"""覆盖停止门禁的跨平台分支：Windows 上的超时回收（taskkill 路径的回落、回收后的二次等待有界），
以及 Windows 形态下的跨会话状态锁——没有 fcntl 时读改写仍必须互斥，两会话并发失败互不覆盖、不丢键；
另有 stderr 缺失或写不出去时的受保护告警：stdout 恒为单行 JSON、exit 恒为 0。"""
import contextlib
import errno
import fractions
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None


spec = importlib.util.spec_from_file_location("stop_gate", Path(__file__).resolve().parents[2] / ".agents" / "stop-gate.py")
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class WindowsTimeoutTest(unittest.TestCase):
    def run_timeout(self, error=None, env=None, reap=("", "")):
        proc = Mock(pid=42)
        proc.poll.return_value = None
        proc.communicate.side_effect = [subprocess.TimeoutExpired("node", 20), reap]
        with (patch.object(gate.os, "name", "nt"), patch.dict(gate.os.environ, env or {}),
              patch.object(gate.os.path, "isfile", return_value=True),
              patch.object(gate.shutil, "which", return_value="node.exe"),
              patch.object(gate.subprocess, "Popen", return_value=proc) as popen,
              patch.object(gate.subprocess, "run", side_effect=error) as taskkill):
            rc, out, timed_out = gate.run_pre_push_check("repo")
        self.assertEqual((rc, timed_out), (124, True))
        self.assertIn("timed out", out)
        self.assertFalse(popen.call_args.kwargs["start_new_session"])
        cmd, = taskkill.call_args.args
        self.assertEqual(Path(cmd[0]).name, "taskkill.exe")
        self.assertEqual(cmd[1:], ["/PID", "42", "/T", "/F"])
        waits = [call.kwargs.get("timeout", 0) for call in proc.communicate.call_args_list]
        self.assertEqual(len(waits), 2)
        self.assertTrue(0 < waits[1] <= gate.CHECK_TIMEOUT_SECONDS, f"回收后的等待必须是有限超时：{waits}")
        return proc, cmd

    def test_timeout_reaps_tree(self):
        proc, _ = self.run_timeout()
        proc.kill.assert_not_called()

    def test_unavailable_taskkill_reaps_parent(self):
        proc, _ = self.run_timeout(FileNotFoundError())
        proc.kill.assert_called_once_with()

    def test_empty_systemroot_falls_back_to_default_dir(self):
        _, cmd = self.run_timeout(env={"SystemRoot": ""})
        self.assertEqual(cmd[0], str(Path(r"C:\Windows") / "System32" / "taskkill.exe"))

    def test_stuck_child_after_kill_does_not_hang_gate(self):
        proc, _ = self.run_timeout(FileNotFoundError(), reap=subprocess.TimeoutExpired("node", 2))
        proc.stdout.close.assert_called_once_with()
        proc.stderr.close.assert_called_once_with()


class _FakeMsvcrt:
    """POSIX 上如实模拟 msvcrt.locking 的独占字节锁契约：按句柄（fd）互斥，区域被别的句柄占着时抛 OSError。"""

    LK_NBLCK = 2
    LK_UNLCK = 0

    @staticmethod
    def locking(fd, mode, nbytes):
        if nbytes != 1:
            raise AssertionError(f"字节锁只应锁 1 字节，实际 {nbytes}")
        offset = os.lseek(fd, 0, os.SEEK_CUR)
        if offset != 0:
            raise AssertionError(f"msvcrt 锁的是 fd 当前偏移起的字节：偏移停在 {offset} 时加解锁会锁错区间，应先回到 0")
        if mode == _FakeMsvcrt.LK_NBLCK:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        elif mode == _FakeMsvcrt.LK_UNLCK:
            fcntl.flock(fd, fcntl.LOCK_UN)
        else:
            raise AssertionError(f"意外的加锁模式 {mode}")


@contextlib.contextmanager
def windows_like():
    """把门禁切到 Windows 形态：没有 fcntl，字节锁走 msvcrt（真 Windows 用真模块，POSIX 用 flock 模拟）。"""
    msvcrt_mod = gate.msvcrt if gate.msvcrt is not None else _FakeMsvcrt
    with (patch.object(gate, "fcntl", None),
          patch.object(gate, "msvcrt", msvcrt_mod)):
        yield


class _FakeClock:
    """time 桩：读数是精确到微秒的有理数，sleep 只按整微秒推进虚拟时钟并记下时长。等锁退避不真等，
    门禁里的减法也没有浮点残差，到期边界上不会多出一次睡眠。"""

    def __init__(self):
        self.ticks = 0
        self.sleeps = []

    def monotonic(self):
        return fractions.Fraction(self.ticks, 1_000_000)

    def time(self):
        return 1700000000.0

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.ticks += round(seconds * 1_000_000)

    def advance(self, seconds):
        """没人在等锁的时间照常过去（如快检在跑）：只推进时钟，不记进等锁时长。"""
        self.ticks += round(seconds * 1_000_000)


@contextlib.contextmanager
def writable_gate_env():
    """摘掉宿主给门禁的只读豁免，否则用例测不到自己要测的分支：环境变量 ORCA_READ_ONLY 让门禁直接放行；
    宿主临时目录自己带只读标记（如 …/blind-review…）时用例目录会误中路径豁免，只摘掉命中的那几条标记。"""
    with (patch.dict(os.environ),
          patch.object(gate, "READONLY_MARKERS", [m for m in gate.READONLY_MARKERS if m not in tempfile.gettempdir().lower()])):
        os.environ.pop("ORCA_READ_ONLY", None)
        yield


class StateLockConcurrencyTest(unittest.TestCase):
    JOIN_TIMEOUT = gate.LOCK_WAIT_SECONDS + 10

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="beiming-stop-gate-lock-")
        self.addCleanup(tmp.cleanup)
        self.state = os.path.join(tmp.name, gate.STATE_FILENAME)
        self.now = time.time()

    def entry(self, count):
        return {"count": count, "last_fingerprint": "fp", "same_err_streak": 1, "updated_at": self.now}

    def saved(self):
        return json.loads(Path(self.state).read_text(encoding="utf-8"))

    def run_sessions(self, *targets):
        failures = []

        def guarded(name, target):
            try:
                target()
            except BaseException as exc:  # 线程里的失败一律带到主线程重抛，留给 threading.excepthook 打印了事等于没断言
                failures.append((name, exc))

        threads = [threading.Thread(target=guarded, args=(name, target), name=name) for name, target in targets]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=self.JOIN_TIMEOUT)
        self.assertEqual([t.is_alive() for t in threads], [False] * len(threads), "会话线程没有结束：锁死或等锁超时")
        failed = {name for name, _ in failures}
        if failed:
            raise AssertionError(f"会话线程失败：{', '.join(sorted(failed))}") from failures[0][1]

    def test_session_failures_fail_the_test(self):
        """会话线程里的异常必须让用例变红：线程只打印 traceback 不算断言，临界区里的失败不能被吞成绿。"""

        def fail():
            raise RuntimeError("会话内部失败")

        with self.assertRaises(AssertionError) as raised:
            self.run_sessions(("conv-a", fail), ("conv-b", fail))
        self.assertEqual(str(raised.exception), "会话线程失败：conv-a, conv-b")
        self.assertIsInstance(raised.exception.__cause__, RuntimeError)

    def check_critical_sections_exclude_each_other(self):
        both_inside = threading.Barrier(2)  # 只有锁失效时两个会话才能同时到达
        overlap = []

        def session():
            with gate.state_lock(self.state):
                try:
                    both_inside.wait(timeout=0.5)
                    overlap.append(threading.current_thread().name)
                except threading.BrokenBarrierError:
                    pass  # 对方被锁挡在门外（期望）：等到超时才继续

        self.run_sessions(("conv-1", session), ("conv-2", session))
        self.assertEqual(overlap, [], "两个会话同时进入了状态临界区：状态锁没有互斥")

    def test_native_lock_excludes_critical_sections(self):
        self.check_critical_sections_exclude_each_other()

    def test_windows_like_lock_excludes_critical_sections(self):
        with windows_like():
            self.check_critical_sections_exclude_each_other()

    def test_windows_like_slow_session_does_not_overwrite_peer_key(self):
        """故障注入：会话 A 读完旧状态被挂起、会话 B 完整写入后 A 才落盘——无锁时 A 用旧快照覆盖掉 B 的键。"""
        a_has_read = threading.Event()
        b_has_written = threading.Event()
        real_load_state = gate.load_state

        def load_state_holding_a(path, now):
            latest = real_load_state(path, now)
            if threading.current_thread().name == "conv-a":
                a_has_read.set()
                # 有锁时 B 被挡在门外，这里只会等到超时；无锁时 B 早已写完
                b_has_written.wait(timeout=0.5)
            return latest

        def session_a():
            gate.save_conv_state(self.state, "conv-a", self.entry(1), self.now)

        def session_b():
            self.assertTrue(a_has_read.wait(timeout=self.JOIN_TIMEOUT), "会话 A 没有读到状态")
            try:
                gate.save_conv_state(self.state, "conv-b", self.entry(1), self.now)
            finally:
                b_has_written.set()

        with windows_like(), patch.object(gate, "load_state", load_state_holding_a):
            self.run_sessions(("conv-a", session_a), ("conv-b", session_b))
        saved = self.saved()
        counts = {k: v.get("count") for k, v in saved.items()}
        self.assertEqual(counts, {"conv-a": 1, "conv-b": 1}, "并发失败互相覆盖导致丢键")

    def check_high_frequency_writers_keep_every_key(self):
        sessions, rounds = 8, 20

        def session(index):
            for n in range(1, rounds + 1):
                with gate.state_lock(self.state):
                    latest = gate.load_state(self.state, self.now)
                    latest[f"conv-{index}"] = self.entry(n)
                    gate.write_state_atomic(self.state, latest)

        self.run_sessions(*[(f"conv-{i}", lambda i=i: session(i)) for i in range(sessions)])
        counts = {k: v.get("count") for k, v in self.saved().items()}
        self.assertEqual(counts, {f"conv-{i}": rounds for i in range(sessions)}, "读改写被并发覆盖")

    def test_native_high_frequency_writers_keep_every_key(self):
        self.check_high_frequency_writers_keep_every_key()

    def test_windows_like_high_frequency_writers_keep_every_key(self):
        with windows_like():
            self.check_high_frequency_writers_keep_every_key()

    def test_windows_like_locks_the_first_byte_whatever_the_offset(self):
        """msvcrt 锁的是 fd 当前偏移起的字节：偏移停在哪里并不要紧，但加锁与解锁前都得回到偏移 0（否则锁的是别的字节），
        加锁返回 True，每一步做完偏移仍停在 0。"""
        fd = os.open(f"{self.state}.lock", os.O_CREAT | os.O_RDWR, 0o600)
        self.addCleanup(os.close, fd)
        with windows_like():
            for step, result in ((gate.try_lock_exclusive, True), (gate.release_lock_exclusive, None)):
                os.lseek(fd, 7, os.SEEK_SET)
                self.assertIs(step(fd), result)
                self.assertEqual(os.lseek(fd, 0, os.SEEK_CUR), 0)

    def test_lock_timeout_raises_instead_of_writing_stale_snapshot(self):
        gate.save_conv_state(self.state, "conv-earlier", self.entry(1), self.now)
        before = Path(self.state).read_text(encoding="utf-8")
        with (windows_like(), patch.object(gate, "LOCK_WAIT_SECONDS", 0.2),
              gate.state_lock(self.state)):  # 另一个会话一直占着锁
            with self.assertRaises(gate.StateLockTimeout):
                gate.save_conv_state(self.state, "conv-late", self.entry(1), self.now)
        self.assertEqual(Path(self.state).read_text(encoding="utf-8"), before, "等锁超时后不得带着旧快照落盘")

    def test_internal_error_fails_open_without_swallowing(self):
        out, err = io.StringIO(), io.StringIO()
        with (patch.object(gate, "run_gate", side_effect=OSError("replace denied")), patch("sys.stdout", out),
              patch("sys.stderr", err)):
            self.assertEqual(gate.main(), 0)
        self.assertEqual(out.getvalue(), '{"decision":""}\n')
        self.assertIn("fail-open", err.getvalue())
        self.assertIn("replace denied", err.getvalue())


class LockContentionTest(unittest.TestCase):
    """加锁只把"锁被别的句柄占着"当成可重试：其余 OSError 是真故障，第一次就原样上抛，不忙等、不吞根因。"""

    PRIMITIVES = ("flock", "msvcrt.locking")
    REAL_FAULTS = (OSError(errno.EIO, "Input/output error"), OSError(errno.EBADF, "Bad file descriptor"),
                   OSError(errno.ENOSPC, "No space left on device"))
    CONTENTION = (BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable"),
                  PermissionError(errno.EACCES, "Permission denied"), OSError(errno.EWOULDBLOCK, "Operation would block"),
                  OSError(errno.EDEADLK, "Resource deadlock avoided"))

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="beiming-stop-gate-contention-")
        self.addCleanup(tmp.cleanup)
        self.fd = os.open(os.path.join(tmp.name, "state.lock"), os.O_CREAT | os.O_RDWR, 0o600)
        self.addCleanup(os.close, self.fd)

    def patched(self, primitive, side_effect):
        """门禁切到指定的假锁原语（flock 或 msvcrt.locking，每次调用按 side_effect 抛错或成功）与虚拟时钟。"""
        lock = Mock(side_effect=side_effect)
        clock = _FakeClock()
        if primitive == "flock":
            return lock, clock, patch.multiple(gate, time=clock, fcntl=SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=lock), msvcrt=None)
        return lock, clock, patch.multiple(gate, time=clock, fcntl=None, msvcrt=SimpleNamespace(LK_NBLCK=2, locking=lock))

    def test_real_fault_is_raised_on_the_first_attempt(self):
        for primitive in self.PRIMITIVES:
            for error in self.REAL_FAULTS:
                lock, clock, patched = self.patched(primitive, error)
                with self.subTest(primitive=primitive, errno=error.errno), patched:
                    with self.assertRaises(type(error)) as raised:
                        gate.acquire_state_lock(self.fd, "state.json")
                    self.assertIs(raised.exception, error, "真故障必须原样上抛")
                    self.assertEqual(lock.call_count, 1, "非锁竞争的 OSError 不重试")
                    self.assertEqual(clock.sleeps, [], "非锁竞争的 OSError 不忙等")

    def test_contention_is_retried_until_the_lock_is_free(self):
        for primitive in self.PRIMITIVES:
            for error in self.CONTENTION:
                lock, clock, patched = self.patched(primitive, [error, error, None])
                with self.subTest(primitive=primitive, errno=error.errno), patched:
                    gate.acquire_state_lock(self.fd, "state.json")
                    self.assertEqual(lock.call_count, 3)
                    self.assertEqual([round(s, 6) for s in clock.sleeps], [0.001, 0.002])

    def test_contention_is_retried_until_the_budget_runs_out(self):
        for primitive in self.PRIMITIVES:
            for error in self.CONTENTION:
                lock, clock, patched = self.patched(primitive, error)
                with self.subTest(primitive=primitive, errno=error.errno), patched:
                    with self.assertRaises(gate.StateLockTimeout):
                        gate.acquire_state_lock(self.fd, "state.json")
                    self.assertGreater(lock.call_count, 2, "锁竞争必须重试到超时")
                    self.assertAlmostEqual(sum(clock.sleeps), gate.LOCK_WAIT_SECONDS, places=6)

    def test_windows_seek_fault_is_raised_before_any_lock_attempt(self):
        """Windows 形态下回到偏移 0 这一步就失败（如 EACCES / ESPIPE）是真故障：第一次就原样上抛，
        不当锁竞争重试或忙等，也不转成等锁超时。"""
        for error in (OSError(errno.EACCES, "Permission denied"), OSError(errno.ESPIPE, "Illegal seek")):
            lock, clock, patched = self.patched("msvcrt.locking", None)
            with (self.subTest(errno=error.errno), patched,
                  patch.object(gate.os, "lseek", side_effect=error) as seek):
                with self.assertRaises(OSError) as raised:
                    gate.acquire_state_lock(self.fd, "state.json")
                self.assertIs(raised.exception, error, "定位失败必须原样上抛")
                self.assertEqual((seek.call_count, lock.call_count, clock.sleeps), (1, 0, []), "不重试、不加锁、不忙等")


class SharedLockDeadlineTest(unittest.TestCase):
    """拦停路径上读状态、写状态各拿一次锁，两次共用一份等锁预算：只扣实际等锁的时间，中间的快检耗时不占额度；
    走到清理旧状态的出口时，那次加锁同样只享有剩下的预算。"""

    BUDGET = fractions.Fraction(12, 1000)  # 12ms：几步退避就走完，又是精确的整微秒
    # 三条清理出口各自的（旧状态里本会话的条目, executionNum, 快检 rc）：轮数封顶不发快检，同错熔断要旧状态里存着这次的失败指纹。
    # 这个指纹是固定基线字面量：快检输出只有 "CHECK_FAIL" 一行时 normalize_tail_fingerprint 的 12 位取值，刻意不借生产函数现算
    # （自引用夹具会跟着实现一起漂）：指纹的长度或格式一变，字面量就对不上，熔断出口走不通，下面的清理用例当场变红。
    CLEARS = {
        "check-passes": ({"count": 1}, 0, 0),
        "round-cap": ({"count": 1}, gate.MAX_ROUNDS, 4),
        "same-error-breaker": (
            {"count": 1, "last_fingerprint": "f184bca9835a", "same_err_streak": 1}, 0, 4
        ),
    }

    def setUp(self):
        self.fresh()

    def fresh(self):
        """新目录、新虚拟时钟：同一个用例里的每个子场景各跑一遍，互不残留。"""
        tmp = tempfile.TemporaryDirectory(prefix="beiming-stop-gate-deadline-")
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.state = os.path.join(tmp.name, gate.STATE_FILENAME)
        self.clock = _FakeClock()
        self.out = io.StringIO()
        self.attempts = 0
        self.write_started = 0.0

    def saved_count(self):
        return json.loads(Path(self.state).read_text(encoding="utf-8"))["conv-budget"]["count"]

    def scripted_lock(self, *outcomes):
        """前 len(outcomes) 次加锁依次返回这些结果，之后锁一直被占。"""
        def try_lock(_fd):
            self.attempts += 1
            return outcomes[self.attempts - 1] if self.attempts <= len(outcomes) else False

        return try_lock

    def stop_with_lock(self, try_lock, check_seconds=0.0, held_for=0.0, lock_wait=gate.LOCK_WAIT_SECONDS, clear=None):
        """工作区脏时停一次：各次加锁的结果由 try_lock(fd) 给出；快检让虚拟时钟走 check_seconds 秒，
        走完把锁交给别的会话占到 held_for 秒之后。读锁、之后那次加锁各自的等锁时长记在 read_waited / write_waited。
        clear 选一条清理出口：旧状态按 CLEARS 事先落盘，快检按表里的 rc 通过或失败。"""
        stale, execution_num, check_rc = self.CLEARS[clear] if clear else (None, 0, 4)
        if stale:
            Path(self.state).write_text(json.dumps({"conv-budget": dict(stale, updated_at=self.clock.time())}), encoding="utf-8")
        dirty = subprocess.CompletedProcess(("git", "status"), 0, stdout=" M app.mjs\n")
        payload = json.dumps({"terminationReason": "NO_TOOL_CALL", "fullyIdle": True, "cwd": self.tmp,
                              "conversationId": "conv-budget", "executionNum": execution_num})

        def run_check(_repo_root):
            self.read_waited = self.clock.monotonic()
            self.clock.advance(check_seconds)
            self.write_started = self.clock.monotonic()
            self.held_until = float(self.write_started) + held_for
            return check_rc, "CHECK_FAIL", False

        try:
            with (writable_gate_env(),
                  patch.object(gate, "time", self.clock),
                  patch.object(gate, "LOCK_WAIT_SECONDS", lock_wait),
                  patch.object(gate, "resolve_git_context", return_value=(self.tmp, self.tmp, "main")),
                  patch.object(gate, "run_git", return_value=dirty),
                  patch.object(gate, "run_pre_push_check", side_effect=run_check),
                  patch.object(gate, "try_lock_exclusive", side_effect=try_lock),
                  patch("sys.stdin", io.StringIO(payload)), patch("sys.stdout", self.out),
                  patch("sys.stderr", io.StringIO())):
                return gate.run_gate()
        finally:
            self.write_waited = self.clock.monotonic() - self.write_started

    def stop_with_lock_held(self, read_wait, check_seconds, held_for):
        """停一次：别的会话在 [0, read_wait) 与 [快检结束, 快检结束 + held_for) 占着锁。"""
        self.held_until = read_wait
        # 留 1ns 容差：浮点加法的舍入不能决定"正好这一刻"谁拿到锁
        return self.stop_with_lock(lambda _fd: self.clock.monotonic() >= self.held_until - 1e-9, check_seconds, held_for)

    def test_free_locks_block_and_save_the_round(self):
        rc = self.stop_with_lock(self.scripted_lock(True, True), lock_wait=self.BUDGET)
        self.assertEqual(rc, 0)
        self.assertEqual([json.loads(line)["decision"] for line in self.out.getvalue().splitlines()], ["continue"])
        self.assertEqual(self.saved_count(), 1)

    def test_write_lock_only_gets_what_the_read_lock_left(self):
        """读锁被占 3 次、等掉 7ms 才拿到：写锁只剩 5ms，最后一次退避按余额截断，睡满即超时，不落盘。"""
        with self.assertRaises(gate.StateLockTimeout):
            self.stop_with_lock(self.scripted_lock(False, False, False, True), lock_wait=self.BUDGET)
        self.assertEqual([float(s) for s in self.clock.sleeps], [0.001, 0.002, 0.004, 0.001, 0.002, 0.002])
        self.assertFalse(os.path.exists(self.state), "等锁预算用尽后不得落盘")

    def test_exhausted_budget_costs_no_sleep(self):
        """读锁把预算等光后才拿到：写锁只做手上那一次非阻塞尝试，被占当场超时，睡眠为零。"""
        with self.assertRaises(gate.StateLockTimeout):
            self.stop_with_lock(self.scripted_lock(False, False, False, False, True), lock_wait=self.BUDGET)
        self.assertEqual([float(s) for s in self.clock.sleeps], [0.001, 0.002, 0.004, 0.005])
        self.assertEqual(self.attempts, 6, "额度用尽的写锁只试一次")

    def test_check_time_does_not_eat_the_lock_budget(self):
        """快检耗时不占额度：读锁等了 read_wait、快检再走 check 秒，写锁仍有扣掉读锁等待后剩的整份额度，
        遇竞争照常重试落盘。"""
        for read_wait, check_seconds in ((0.0, 6.0), (1.5, 20.0)):
            for held_for in (0.007, gate.LOCK_WAIT_SECONDS - read_wait - 0.02):  # 瞬时竞争；差 20ms 等满余额的长竞争
                with self.subTest(read_wait=read_wait, check_seconds=check_seconds, held_for=held_for):
                    self.fresh()
                    self.assertEqual(self.stop_with_lock_held(read_wait, check_seconds, held_for), 0)
                    self.assertEqual([json.loads(line)["decision"] for line in self.out.getvalue().splitlines()], ["continue"])
                    self.assertEqual(self.saved_count(), 1)
                    self.assertTrue(read_wait <= self.read_waited <= read_wait + gate.LOCK_POLL_MAX_SECONDS, self.read_waited)
                    # 瞬时竞争在对方放手的那次轮询拿到；长竞争把余额用完才拿到
                    expected = 0.007 if held_for == 0.007 else gate.LOCK_WAIT_SECONDS - self.read_waited
                    self.assertAlmostEqual(self.write_waited, expected, places=6)

    def test_total_wait_never_exceeds_one_budget_whatever_the_check_takes(self):
        """总等锁预算守恒：读锁耗去约 3s、快检走 10s，写锁持续被占时把剩下的额度（约 2s）等完即超时，不落盘。"""
        with self.assertRaises(gate.StateLockTimeout):
            self.stop_with_lock_held(read_wait=3.0, check_seconds=10.0, held_for=float("inf"))
        self.assertTrue(3.0 <= self.read_waited <= 3.0 + gate.LOCK_POLL_MAX_SECONDS, self.read_waited)
        self.assertAlmostEqual(self.read_waited + self.write_waited, gate.LOCK_WAIT_SECONDS, places=6)
        self.assertFalse(os.path.exists(self.state), "预算用尽后不得落盘")

    def test_clearing_old_state_only_gets_the_remaining_budget(self):
        """清理旧状态的那次加锁（快检通过 / 轮数封顶 / 同错熔断三条出口）同样只享有读锁剩下的预算：快检推进时钟不占额度，
        清理锁遇竞争照常退避、最后一步按余额截断，等满余额才拿到锁，随后清掉旧状态文件放行。"""
        for clear in self.CLEARS:
            with self.subTest(clear=clear):
                self.fresh()
                self.assertEqual(self.stop_with_lock(self.scripted_lock(False, False, True, False, False, False, False, True),
                                                     check_seconds=20.0, lock_wait=self.BUDGET, clear=clear), 0)
                self.assertEqual([float(s) for s in self.clock.sleeps], [0.001, 0.002, 0.001, 0.002, 0.004, 0.002])
                self.assertEqual(self.out.getvalue(), '{"decision":""}\n')
                self.assertFalse(os.path.exists(self.state), "旧状态没有清掉")


class SharedGitBudgetTest(unittest.TestCase):
    """resolve_git_context 的多步 git 与 git status 共用同一份 GitBudget：只扣实际等 git 花掉的时间；
    先序慢 git 把预算吃光后，后续 run_git 只拿剩余预算、余额<=0 直接按超时 fail-open，不叠加成 4×5s=20s。"""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="beiming-stop-gate-gitbudget-")
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.clock = _FakeClock()
        self.out = io.StringIO()
        self.timeouts = []
        self.costs = []
        self.spawned = 0
        self.real_run = subprocess.run

    def slow_git(self, args, *rest, **kwargs):
        """每次 git 调用推进虚拟时钟 2s 就返回（detached HEAD 的分支探测返回失败），不真起子进程；
        taskkill 等其他 subprocess.run 转给真模块。"""
        if not args or args[0] != "git":
            return self.real_run(args, *rest, **kwargs)
        timeout = kwargs.get("timeout")
        self.assertIsNotNone(timeout)
        self.timeouts.append(float(timeout))
        self.spawned += 1
        cost = min(float(timeout), 2.0)
        self.costs.append(cost)
        self.clock.advance(cost)
        cmd = args[1] if len(args) > 1 else ""
        if cmd == "symbolic-ref":
            return subprocess.CompletedProcess(args, 1, "", "HEAD detached")
        if cmd == "rev-parse":
            if len(args) > 2 and args[2] == "--abbrev-ref":
                return subprocess.CompletedProcess(args, 0, "HEAD\n", "")
            return subprocess.CompletedProcess(args, 0, ".git\n.\n", "")
        return subprocess.CompletedProcess(args, 0, "", "")

    def stop_with_slow_git(self):
        payload = json.dumps({"terminationReason": "NO_TOOL_CALL", "fullyIdle": True, "cwd": self.tmp,
                              "conversationId": "conv-gitbudget", "executionNum": 0})
        with (writable_gate_env(),
              patch.object(gate, "time", self.clock),
              patch.object(gate.subprocess, "run", side_effect=self.slow_git),
              patch("sys.stdin", io.StringIO(payload)), patch("sys.stdout", self.out),
              patch("sys.stderr", io.StringIO())):
            return gate.run_gate()

    def test_serial_slow_git_shares_one_budget_and_fails_open(self):
        """detached HEAD 4 次串行 git：rev-parse(5s) + symbolic-ref(3s) + abbrev-ref(1s) 就吃光 5s 预算，
        第 4 次 git status 余额<=0 不再起子进程直接按超时 fail-open，输出仍是单行 JSON。"""
        self.assertEqual(self.stop_with_slow_git(), 0)
        self.assertEqual(self.timeouts, [5.0, 3.0, 1.0])
        self.assertEqual(self.spawned, 3, "第 4 次串行 git 不应再起子进程")
        self.assertAlmostEqual(sum(self.costs), gate.GIT_TIMEOUT_SECONDS, places=6)
        self.assertEqual(self.out.getvalue(), '{"decision":""}\n')

    def test_exhausted_git_budget_returns_without_spawning(self):
        budget = gate.GitBudget(seconds=0)
        with patch.object(gate.subprocess, "run") as run:
            res = gate.run_git(["status"], self.tmp, budget)
        run.assert_not_called()
        self.assertEqual(res.returncode, 124)
        self.assertEqual((res.stdout, res.stderr), ("", ""))


class _BrokenPipeStderr:
    """stderr 的读者已经退出：写入与刷新都抛 BrokenPipeError（管道写端遇 EPIPE 的如实写照）。"""

    def write(self, _text):
        raise BrokenPipeError(32, "Broken pipe")

    def flush(self):
        raise BrokenPipeError(32, "Broken pipe")


class ProtectedStderrTest(unittest.TestCase):
    """stderr 缺失或写不出去时，诊断告警只能丢弃：不得混进 stdout、不得抛出未捕获异常，
    门禁恒 exit 0 且 stdout 严格等于单行 {"decision":""}。三处告警（内部异常、无锁原语降级、同错熔断）一并覆盖。"""
    ALLOW = '{"decision":""}\n'
    BROKEN_JSON = "{broken"
    GATE = spec.origin
    NO_STDERR = (None, _BrokenPipeStderr())

    def main_with(self, stderr, payload):
        out = io.StringIO()
        with (patch("sys.stdin", io.StringIO(payload)), patch("sys.stdout", out),
              patch("sys.stderr", stderr)):
            rc = gate.main()
        return rc, out.getvalue()

    def run_child(self, proc):
        """给已拉起的门禁子进程喂坏 JSON、等它退出，返回 (rc, stdout 文本)；卡住就强杀，不让用例挂死。"""
        watchdog = threading.Timer(60, proc.kill)
        watchdog.start()
        try:
            with contextlib.suppress(BrokenPipeError):  # 子进程启动即死时管道已断：留给 rc 断言报真相
                proc.stdin.write(self.BROKEN_JSON.encode())
                proc.stdin.close()
            out = proc.stdout.read()
            rc = proc.wait(timeout=90)
        finally:
            watchdog.cancel()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:  # 没接管道的一路（如 fd 2 已关闭）是 None
                    with contextlib.suppress(OSError):
                        stream.close()
        # Windows 上子进程的管道 stdout 是文本模式，"\n" 写出即 "\r\n"：只规范行尾、不 strip，多行 / 孤立 \r / 告警行泄漏照旧被全等断言拦下
        return rc, out.decode("utf-8").replace("\r\n", "\n")

    def test_missing_stderr_keeps_stdout_single_line_json(self):
        """sys.stderr is None 时 print(file=None) 会回落到 stdout：内部异常告警不得借道泄漏。"""
        rc, stdout = self.main_with(None, self.BROKEN_JSON)
        self.assertEqual((rc, stdout), (0, self.ALLOW), "无 stderr 时内部异常告警泄漏到了 stdout")

    def test_broken_stderr_pipe_keeps_stdout_single_line_json(self):
        """stderr 读者已退出：内部异常告警写不出去，fail-open 仍输出单行 JSON 且 exit 0，不以异常崩溃。"""
        rc, stdout = self.main_with(_BrokenPipeStderr(), self.BROKEN_JSON)
        self.assertEqual((rc, stdout), (0, self.ALLOW), "stderr 管道断开时 fail-open 崩溃或 stdout 被污染")

    def test_child_with_closed_stderr_reader_exits_zero(self):
        """真子进程：stderr 管道的读端在门禁写之前就已关闭，往 stderr 写即 EPIPE。"""
        proc = subprocess.Popen([sys.executable, self.GATE], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        proc.stderr.close()  # 读者先走；门禁读完 stdin 才会写 stderr，先后次序是确定的
        self.assertEqual(self.run_child(proc), (0, self.ALLOW))

    def test_child_started_with_fd2_closed_exits_zero(self):
        """真子进程 `python3 stop-gate.py 2>&-`：fd 2 在解释器启动前就已关闭，sys.stderr 是 None。"""
        if os.name != "posix":
            self.skipTest("启动前关闭 fd 2（2>&-）只有 POSIX 有等价写法；Windows 由进程内 sys.stderr=None 用例覆盖")
        proc = subprocess.Popen([sys.executable, self.GATE], stdin=subprocess.PIPE, stdout=subprocess.PIPE, preexec_fn=lambda: os.close(2))
        self.assertEqual(self.run_child(proc), (0, self.ALLOW))

    def test_lock_fallback_warning_stays_off_stdout(self):
        """无锁原语降级告警：平台既无 flock 也无 msvcrt 时，告警写不出去也照常读完状态。"""
        with tempfile.TemporaryDirectory(prefix="beiming-stop-gate-nolock-") as tmp:
            state_path = os.path.join(tmp, gate.STATE_FILENAME)
            for stderr in self.NO_STDERR:
                out = io.StringIO()
                with (patch.object(gate, "fcntl", None), patch.object(gate, "msvcrt", None),
                      patch("sys.stdout", out), patch("sys.stderr", stderr)):
                    snapshot = gate.read_conv_snapshot(state_path, "conv", time.time())
                self.assertEqual(snapshot, {}, f"stderr={stderr!r} 时无锁读状态失败")
                self.assertEqual(out.getvalue(), "", f"stderr={stderr!r} 时无锁降级告警泄漏到了 stdout")

    def test_same_error_breaker_warning_stays_off_stdout(self):
        """同错熔断：同一失败指纹连中两次，第二次先告警再放行，stdout 只有两次各自的 JSON。"""
        dirty = subprocess.CompletedProcess(("git", "status"), 0, stdout=" M app.mjs\n")
        for stderr in self.NO_STDERR:
            with tempfile.TemporaryDirectory(prefix="beiming-stop-gate-breaker-") as tmp:
                payload = json.dumps({"terminationReason": "NO_TOOL_CALL", "fullyIdle": True, "cwd": tmp,
                                      "conversationId": "conv-stderr"})
                out = io.StringIO()
                with (writable_gate_env(),
                      patch.object(gate, "resolve_git_context", return_value=(tmp, tmp, "main")),
                      patch.object(gate, "run_git", return_value=dirty),
                      patch.object(gate, "run_pre_push_check", return_value=(4, "CHECK_FAIL", False)),
                      patch("sys.stdout", out), patch("sys.stderr", stderr)):
                    for _ in range(2):
                        with patch("sys.stdin", io.StringIO(payload)):
                            rc = gate.main()
                self.assertEqual(rc, 0, f"stderr={stderr!r} 时同错熔断没有放行")
                lines = out.getvalue().splitlines()
                self.assertEqual([json.loads(line)["decision"] for line in lines], ["continue", ""],
                                 f"stderr={stderr!r} 时 stdout 不是两次决策各一行：{out.getvalue()!r}")


if __name__ == "__main__":
    unittest.main()
