#!/usr/bin/env python3
"""Antigravity Stop mechanical gate for beiming-engine (Item #726)."""
from __future__ import annotations

import contextlib
import errno
import glob
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from typing import Any, Iterator

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]

try:
    import msvcrt
except ImportError:  # pragma: no cover - POSIX 无 msvcrt
    msvcrt = None  # type: ignore[assignment]

TTL_SECONDS = 6 * 3600
MAX_ROUNDS = 2
CHECK_TIMEOUT_SECONDS = 20
REAP_TIMEOUT_SECONDS = 2
GIT_TIMEOUT_SECONDS = 5
TASKKILL_TIMEOUT_SECONDS = 2
# 状态锁只包住毫秒级的读改写（不含 20s 快检）；被别的会话占着时有界等待，超时抛错走 fail-open
LOCK_WAIT_SECONDS = 5
LOCK_POLL_MAX_SECONDS = 0.05
STATE_FILENAME = "agy-stop-gate-state.json"
READONLY_PROFILE_FILENAME = "readonly-review-profile.json"
WORKER_STOPLOSS_FILENAME = "worker-stoploss.json"
# 只有这些 errno 表示"锁被别的句柄占着"，值得稍后重试；其余 OSError 是真故障（EBADF / ENOLCK / EIO …）
_LOCK_CONTENTION_ERRNOS = frozenset(
    code for name in ("EACCES", "EAGAIN", "EWOULDBLOCK", "EDEADLK", "EDEADLOCK")
    if (code := getattr(errno, name, None)) is not None
)

READONLY_MARKERS = (
    "s-review",
    "s审",
    "neon-review",
    "blind-judge",
    "pr-review-pool",
    "blind-review",
)

_RE_ISO_TS = re.compile(
    r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b"
)
_RE_CLOCK = re.compile(r"\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b")
_RE_DUR = re.compile(
    r"(?<![A-Za-z0-9_.])\d+(?:\.\d+)?\s*(?:ms|us|µs|ns|sec|secs|min|mins|s)\b",
    re.IGNORECASE,
)
_RE_HEX = re.compile(r"\b0x[0-9a-fA-F]+\b")
_RE_TMP = re.compile(r"/(?:private/)?(?:tmp|var/folders)/[^\s\"'<>()\[\]]+")
_RE_PID = re.compile(r"\b(?:pid|ppid)\s*[:=#]?\s*\d+\b", re.IGNORECASE)
_RE_WS = re.compile(r"\s+")


def emit(obj: dict[str, Any]) -> int:
    sys.stdout.write(json.dumps(obj, separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


def allow() -> int:
    return emit({"decision": ""})


def write_stderr(msg: str) -> None:
    """诊断告警只走 stderr，写不出去就地丢弃：stderr 缺失或管道断开都不能污染 stdout、拖垮 fail-open。

    print(..., file=sys.stderr) 在 sys.stderr is None 时（如 `python3 stop-gate.py 2>&-`）会回落到 stdout，
    读者已退出时 write / flush 抛 BrokenPipeError；两者都会破坏 stdout 恒为单行 JSON、exit 恒为 0 的契约。
    """
    if sys.stderr is None:
        return
    try:
        sys.stderr.write(msg + "\n")
        sys.stderr.flush()
    except OSError:
        # 这条 stderr 已断：一并摘掉。解释器收尾时还会对它 flush 一次，失败会把 exit 0 改成 120
        sys.stderr = None


def safe_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def read_json_nofollow(path: str) -> dict[str, Any] | None:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = -1
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 1024 * 1024:
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            fd = -1
            parsed = json.load(f)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def load_state(state_path: str, now: float) -> dict[str, dict[str, Any]]:
    raw = read_json_nofollow(state_path)
    if not raw:
        return {}
    clean: dict[str, dict[str, Any]] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, dict):
            continue
        updated_at = v.get("updated_at")
        if not isinstance(updated_at, (int, float)) or isinstance(updated_at, bool):
            continue
        if now - float(updated_at) > TTL_SECONDS:
            continue
        clean[k] = v
    return clean


def write_state_atomic(state_path: str, state: dict[str, dict[str, Any]]) -> None:
    parent = os.path.dirname(state_path)
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix="agy-stop-gate-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, separators=(",", ":"), ensure_ascii=False)
            f.write("\n")
        os.replace(tmp_path, state_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


class StateLockTimeout(RuntimeError):
    """状态锁等了 LOCK_WAIT_SECONDS 还没拿到：不带着旧快照落盘，交给 fail-open。"""


class LockBudget:
    """一次门禁里多次加锁共用的等锁总预算：只扣实际等锁花掉的时间，两次加锁之间做的事（如快检）不占额度。"""

    __slots__ = ("remaining",)

    def __init__(self, seconds: float | None = None):
        self.remaining = LOCK_WAIT_SECONDS if seconds is None else seconds


class GitBudget:
    """一次门禁里串行 run_git 共用的显式等待总预算：只扣实际等 git 花掉的时间，两次调用之间做的事不占额度。"""

    __slots__ = ("remaining",)

    def __init__(self, seconds: float | None = None):
        self.remaining = GIT_TIMEOUT_SECONDS if seconds is None else seconds


def try_lock_exclusive(fd: int) -> bool | None:
    """非阻塞给锁文件加排它锁：拿到 True、被别的句柄占着 False、本平台没有锁原语 None。

    POSIX 用 flock；Windows 没有 fcntl，改用 msvcrt 字节锁——锁的是 fd 当前偏移起的 1 字节，所以先回到偏移 0。
    两者都随进程退出自动释放，不会留死锁。
    只有锁竞争（errno 在 _LOCK_CONTENTION_ERRNOS 里）算"被占着"；其余 OSError 是真故障，原样上抛。
    回到偏移 0 这一步放在锁竞争判定之外：它抛出的 OSError 一律原样上抛，不重试。
    """
    if fcntl is None:
        if msvcrt is None:
            return None
        os.lseek(fd, 0, os.SEEK_SET)
    try:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    except OSError as err:
        if err.errno not in _LOCK_CONTENTION_ERRNOS:
            raise
        return False
    return True


def release_lock_exclusive(fd: int) -> None:
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_UN)
    elif msvcrt is not None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)


def acquire_state_lock(fd: int, state_path: str, budget: LockBudget | None = None) -> None:
    """有界等待拿锁。互斥由锁本身保证；这里的等待只决定何时重新尝试加锁，不靠时长凑巧避让。

    budget 是同一次门禁里多次加锁共用的等锁总预算：本次以 budget.remaining 为上限，只扣实际等锁花掉的时间，
    两次加锁之间做的事（如快检）不占额度；缺省时本次独享一份 LOCK_WAIT_SECONDS。
    额度用尽后睡眠为零：只做手上这一次非阻塞尝试，被占当场超时。
    """
    wait = 0.001
    allowance = LOCK_WAIT_SECONDS if budget is None else max(0.0, budget.remaining)
    started = time.monotonic()
    try:
        while True:
            locked = try_lock_exclusive(fd)
            if locked is not False:
                if locked is None:
                    write_stderr("[beiming-stop-gate] 当前平台没有 flock / msvcrt 锁原语，状态读改写退化为无锁")
                return
            remaining = allowance - (time.monotonic() - started)
            if remaining <= 0:
                raise StateLockTimeout(f"state lock busy for >{LOCK_WAIT_SECONDS}s: {state_path}.lock")
            time.sleep(min(wait, remaining))
            wait = min(wait * 2, LOCK_POLL_MAX_SECONDS)
    finally:
        if budget is not None:
            budget.remaining = max(0.0, budget.remaining - max(0.0, time.monotonic() - started))


@contextlib.contextmanager
def state_lock(state_path: str, budget: LockBudget | None = None) -> Iterator[None]:
    parent = os.path.dirname(state_path)
    os.makedirs(parent, exist_ok=True)
    lock_path = f"{state_path}.lock"
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(lock_path, flags, 0o600)
    try:
        acquire_state_lock(fd, state_path, budget)
        try:
            yield
        finally:
            with contextlib.suppress(OSError):
                release_lock_exclusive(fd)
    finally:
        os.close(fd)


def read_conv_snapshot(
    state_path: str, conv_id: str, now: float, budget: LockBudget | None = None
) -> dict[str, Any]:
    with state_lock(state_path, budget):
        state = load_state(state_path, now)
        entry = state.get(conv_id)
        return dict(entry) if isinstance(entry, dict) else {}


def clear_conv_state(state_path: str, conv_id: str, now: float, budget: LockBudget | None = None) -> None:
    with state_lock(state_path, budget):
        latest = load_state(state_path, now)
        remaining = {k: v for k, v in latest.items() if k != conv_id}
        if not remaining:
            try:
                os.unlink(state_path)
            except FileNotFoundError:
                pass
            except OSError:
                pass
        else:
            write_state_atomic(state_path, remaining)


def save_conv_state(
    state_path: str, conv_id: str, entry: dict[str, Any], now: float, budget: LockBudget | None = None
) -> None:
    with state_lock(state_path, budget):
        latest = load_state(state_path, now)
        latest[conv_id] = entry
        write_state_atomic(state_path, latest)


def run_git(args: list[str], cwd: str, budget: GitBudget | None = None) -> subprocess.CompletedProcess[str]:
    remaining = GIT_TIMEOUT_SECONDS if budget is None else max(0.0, budget.remaining)
    if remaining <= 0:
        return subprocess.CompletedProcess(["git", *args], 124, "", "")
    started = time.monotonic()
    try:
        return subprocess.run(
            ["git", *args],
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=remaining,
            check=False,
        )
    finally:
        if budget is not None:
            budget.remaining = max(0.0, budget.remaining - (time.monotonic() - started))


def resolve_git_context(work_dir: str, budget: GitBudget | None = None) -> tuple[str, str, str] | None:
    res = run_git(["rev-parse", "--git-dir", "--show-toplevel"], work_dir, budget)
    if res.returncode != 0:
        return None
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    if len(lines) < 2:
        return None
    git_dir = os.path.abspath(os.path.join(work_dir, lines[0]))
    repo_root = os.path.abspath(os.path.join(work_dir, lines[1]))

    branch_name = ""
    sym = run_git(["symbolic-ref", "--short", "HEAD"], repo_root, budget)
    if sym.returncode == 0 and sym.stdout.strip():
        branch_name = sym.stdout.strip()
    else:
        ab = run_git(["rev-parse", "--abbrev-ref", "HEAD"], repo_root, budget)
        if ab.returncode == 0:
            branch_name = ab.stdout.strip()

    return git_dir, repo_root, branch_name


def is_ignored_status_path(raw_path: str) -> bool:
    p = raw_path.strip()
    if p.startswith('"') and p.endswith('"') and len(p) >= 2:
        p = p[1:-1]
    p = p.replace("\\", "/").rstrip("/")
    if not p:
        return True
    parts = [seg for seg in p.split("/") if seg]
    if not parts:
        return True
    if ".orca" in parts or ".factory" in parts or "__pycache__" in parts:
        return True
    base = parts[-1]
    if base == ".DS_Store":
        return True
    if base.endswith(".log") or base.endswith(".tmp"):
        return True
    return False


def has_real_dirty_files(status_stdout: str) -> bool:
    for line in status_stdout.splitlines():
        if len(line) < 4:
            continue
        xy = line[:2]
        rest = line[3:]
        if (xy[0] in ("R", "C") or xy[1] in ("R", "C")) and " -> " in rest:
            paths = rest.split(" -> ", 1)
        else:
            paths = [rest]
        if any(not is_ignored_status_path(p) for p in paths):
            return True
    return False


def build_extended_path(base_path: str) -> str:
    parts = [p for p in base_path.split(os.pathsep) if p] if base_path else []
    candidates = [
        os.path.expanduser("~/.local/share/mise/shims"),
        *sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin")), reverse=True),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    seen = set(parts)
    for c in candidates:
        if c not in seen and os.path.isdir(c):
            parts.append(c)
            seen.add(c)
    return os.pathsep.join(parts)


def normalize_tail_fingerprint(lines: list[str]) -> str:
    tail20 = lines[-20:]
    norm_lines: list[str] = []
    for ln in tail20:
        s = _RE_ISO_TS.sub("<TS>", ln)
        s = _RE_CLOCK.sub("<TIME>", s)
        s = _RE_DUR.sub("<DUR>", s)
        s = _RE_HEX.sub("<HEX>", s)
        s = _RE_TMP.sub("<TMP>", s)
        s = _RE_PID.sub("<PID>", s)
        s = _RE_WS.sub(" ", s).strip()
        norm_lines.append(s)
    payload = "\n".join(norm_lines).encode("utf-8")
    return hashlib.sha1(payload).hexdigest()[:12]


def run_pre_push_check(repo_root: str) -> tuple[int, str, bool] | None:
    check_script = os.path.join(repo_root, "tools", "pre-push-check.mjs")
    if not os.path.isfile(check_script):
        return None
    ext_path = build_extended_path(os.environ.get("PATH", ""))
    node_bin = shutil.which("node", path=ext_path)
    if not node_bin:
        return None

    child_env = dict(os.environ)
    child_env["PATH"] = ext_path
    proc = subprocess.Popen(
        [node_bin, check_script],
        cwd=repo_root,
        env=child_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=os.name != "nt",
    )
    timed_out = False
    try:
        out, err = proc.communicate(timeout=CHECK_TIMEOUT_SECONDS)
        rc = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            if os.name == "nt":
                # SystemRoot 为空串时回落到默认安装目录，否则拼出的是相对路径
                taskkill = os.path.join(os.environ.get("SystemRoot") or r"C:\Windows", "System32", "taskkill.exe")
                subprocess.run([taskkill, "/PID", str(proc.pid), "/T", "/F"],
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=TASKKILL_TIMEOUT_SECONDS, check=True)
            elif hasattr(os, "killpg"):
                os.killpg(proc.pid, signal.SIGKILL)
            else:
                proc.kill()
        except (OSError, subprocess.SubprocessError):
            if proc.poll() is None:
                proc.kill()
        try:
            out, err = proc.communicate(timeout=REAP_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            # 进程树杀不掉、管道还被占着：丢下残缺输出并关管道，门禁自己不悬挂
            out = err = ""
            for stream in (proc.stdout, proc.stderr):
                with contextlib.suppress(OSError):
                    stream.close()
        rc = 124

    parts = []
    if out:
        parts.append(out.rstrip("\n"))
    if err:
        parts.append(err.rstrip("\n"))
    if timed_out:
        parts.append(
            f"[beiming-stop-gate] pre-push-check timed out after {CHECK_TIMEOUT_SECONDS}s (process tree)"
        )
    combined = "\n".join(p for p in parts if p)
    return rc, combined, timed_out


def run_gate() -> int:
    # 护栏 1：严格触发条件
    raw = sys.stdin.read()
    if not raw or not raw.strip():
        return allow()
    data = json.loads(raw)
    if not isinstance(data, dict):
        return allow()
    if data.get("terminationReason") != "NO_TOOL_CALL" or data.get("fullyIdle") is not True:
        return allow()

    # 护栏 2：只读 / 熔断 / 无脏改动豁免
    if os.environ.get("ORCA_READ_ONLY") == "1":
        return allow()

    raw_cwd = data.get("cwd")
    work_dir = (
        raw_cwd
        if isinstance(raw_cwd, str) and raw_cwd and os.path.isdir(raw_cwd)
        else os.getcwd()
    )

    git_budget = GitBudget()
    git_ctx = resolve_git_context(work_dir, git_budget)
    if git_ctx is None:
        return allow()
    git_dir, repo_root, branch_name = git_ctx

    ro_profile = read_json_nofollow(os.path.join(git_dir, READONLY_PROFILE_FILENAME))
    if (
        ro_profile is not None
        and ro_profile.get("mode") == "read_only_review"
        and ro_profile.get("disable_user_hooks") is True
    ):
        return allow()

    for target in (work_dir, repo_root, branch_name):
        low = target.lower()
        if any(marker in low for marker in READONLY_MARKERS):
            return allow()

    stoploss = read_json_nofollow(os.path.join(git_dir, WORKER_STOPLOSS_FILENAME))
    if stoploss is not None and stoploss.get("tripped") is True:
        return allow()

    status_res = run_git(
        ["-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
        repo_root,
        git_budget,
    )
    if status_res.returncode != 0 or not has_real_dirty_files(status_res.stdout):
        return allow()

    # 护栏 4：2 轮硬封顶（不依赖实测失灵的 continuationActive）
    now = time.time()
    state_path = os.path.join(git_dir, STATE_FILENAME)
    conv_id = str(data.get("conversationId") or "default")
    # 读状态、写状态各拿一次锁，两次共用下面这一份等锁预算：只扣等锁花掉的时间，快检耗时不占额度
    lock_budget = LockBudget()
    conv_state = read_conv_snapshot(state_path, conv_id, now, lock_budget)
    prev_count = safe_int(conv_state.get("count"), 0)
    exec_num = safe_int(data.get("executionNum"), 0)
    if exec_num >= MAX_ROUNDS or prev_count >= MAX_ROUNDS:
        clear_conv_state(state_path, conv_id, now, lock_budget)
        return allow()

    # 护栏 3：秒级快检（tools/pre-push-check.mjs）
    check_res = run_pre_push_check(repo_root)
    if check_res is None:
        return allow()
    rc, combined, timed_out = check_res
    if rc == 0 and not timed_out:
        clear_conv_state(state_path, conv_id, now, lock_budget)
        return allow()

    # 护栏 5：Same-SAW 同错指纹熔断
    all_lines = [ln for ln in combined.splitlines() if ln.strip()]
    if not all_lines:
        all_lines = [f"(no output, exit code {rc})"]
    fp = normalize_tail_fingerprint(all_lines)
    prev_fp = conv_state.get("last_fingerprint")
    prev_streak = safe_int(conv_state.get("same_err_streak"), 0)
    streak = max(prev_streak, 1) + 1 if prev_fp == fp else 1
    if streak >= 2:
        clear_conv_state(state_path, conv_id, now, lock_budget)
        write_stderr(
            f"[beiming-stop-gate] SAME_ERROR_BREAKER fingerprint={fp} streak={streak}: "
            "连续命中相同失败指纹，放行结束；请按 STOP_LOSS_TRIGGERED 上报根因假设、缺口清单与 EXPECTED vs SAW。"
        )
        return allow()

    # 护栏 6：拦停续跑，单行 JSON 输出
    new_count = prev_count + 1
    save_conv_state(
        state_path,
        conv_id,
        {
            "count": new_count,
            "last_fingerprint": fp,
            "same_err_streak": streak,
            "updated_at": time.time(),
        },
        now,
        lock_budget,
    )

    tail25 = "\n".join(all_lines[-25:])
    reason = (
        f"[beiming-stop-gate {new_count}/{MAX_ROUNDS}] 机械门禁检查未通过："
        f"命令 `node tools/pre-push-check.mjs` 失败（rc={rc}）。"
        "请在修复问题并重新运行 `node tools/pre-push-check.mjs` 通过后再结束：\n"
        f"{tail25}"
    )
    return emit({"decision": "continue", "reason": reason})


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        return run_gate()
    except Exception as exc:
        # fail-open 是约定，但内部异常（锁超时、落盘失败等）不能静默：留一行 stderr 便于定位
        write_stderr(f"[beiming-stop-gate] 内部异常，fail-open 放行：{type(exc).__name__}: {exc}")
        return allow()


if __name__ == "__main__":
    raise SystemExit(main())
