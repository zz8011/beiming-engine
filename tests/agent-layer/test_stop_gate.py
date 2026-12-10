"""覆盖停止门禁在 Windows 上的超时回收分支。"""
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
    def run_timeout(self, error=None):
        proc = Mock(pid=42)
        proc.poll.return_value = None
        proc.communicate.side_effect = [subprocess.TimeoutExpired("node", 20), ("", "")]
        with (patch.object(gate.os, "name", "nt"),
              patch.object(gate.os.path, "isfile", return_value=True),
              patch.object(gate.shutil, "which", return_value="node.exe"),
              patch.object(gate.subprocess, "Popen", return_value=proc) as popen,
              patch.object(gate.subprocess, "run", side_effect=error) as taskkill):
            rc, _, timed_out = gate.run_pre_push_check("repo")
        self.assertEqual((rc, timed_out), (124, True))
        self.assertFalse(popen.call_args.kwargs["start_new_session"])
        cmd, = taskkill.call_args.args
        self.assertEqual(Path(cmd[0]).name, "taskkill.exe")
        self.assertEqual(cmd[1:], ["/PID", "42", "/T", "/F"])
        return proc

    def test_timeout_reaps_tree(self):
        self.run_timeout().kill.assert_not_called()

    def test_unavailable_taskkill_reaps_parent(self):
        self.run_timeout(FileNotFoundError()).kill.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
