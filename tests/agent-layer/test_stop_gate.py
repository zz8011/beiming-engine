"""覆盖停止门禁的跨平台分支：Windows 上的超时回收（taskkill 路径的回落、回收后的二次等待有界），
以及 Windows 形态下的跨会话状态锁——没有 fcntl 时读改写仍必须互斥，两会话并发失败互不覆盖、不丢键。"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None


spec = importlib.util.spec_from_file_location(
    "stop_gate", Path(__file__).resolve().parents[2] / ".agents" / "stop-gate.py"
)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class WindowsTimeoutTest(unittest.TestCase):
    def run_timeout(self, error=None, env=None, reap=("", "")):
        proc = Mock(pid=42)
        proc.poll.return_value = None
        proc.communicate.side_effect = [subprocess.TimeoutExpired("node", 20), reap]
        with (patch.object(gate.os, "name", "nt"),
              patch.dict(gate.os.environ, env or {}),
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
        with open(self.state, encoding="utf-8") as f:
            return json.load(f)

    def run_sessions(self, *targets):
        threads = [threading.Thread(target=target, name=name) for name, target in targets]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=self.JOIN_TIMEOUT)
        self.assertEqual([t.is_alive() for t in threads], [False] * len(threads), "会话线程没有结束：锁死或等锁超时")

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

        with (windows_like(),
              patch.object(gate, "load_state", load_state_holding_a)):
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

    def test_lock_timeout_raises_instead_of_writing_stale_snapshot(self):
        gate.save_conv_state(self.state, "conv-earlier", self.entry(1), self.now)
        before = Path(self.state).read_text(encoding="utf-8")
        with (windows_like(),
              patch.object(gate, "LOCK_WAIT_SECONDS", 0.2),
              gate.state_lock(self.state)):  # 另一个会话一直占着锁
            with self.assertRaises(gate.StateLockTimeout):
                gate.save_conv_state(self.state, "conv-late", self.entry(1), self.now)
        self.assertEqual(Path(self.state).read_text(encoding="utf-8"), before, "等锁超时后不得带着旧快照落盘")

    def test_internal_error_fails_open_without_swallowing(self):
        out, err = io.StringIO(), io.StringIO()
        with (patch.object(gate, "run_gate", side_effect=OSError("replace denied")),
              patch("sys.stdout", out),
              patch("sys.stderr", err)):
            self.assertEqual(gate.main(), 0)
        self.assertEqual(out.getvalue(), '{"decision":""}\n')
        self.assertIn("fail-open", err.getvalue())
        self.assertIn("replace denied", err.getvalue())


if __name__ == "__main__":
    unittest.main()
