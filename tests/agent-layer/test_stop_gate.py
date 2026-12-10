"""覆盖停止门禁在 Windows 上的超时回收分支：taskkill 路径的回落，以及回收后的二次等待有界。"""
import importlib.util
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock, patch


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


if __name__ == "__main__":
    unittest.main()
