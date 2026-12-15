import os
import pathlib
import signal
import subprocess
import sys
from typing import Any, Dict, List, Optional

from .protocol import report_warning


def teardown_client(client: Any) -> None:
    for name in (
        "_cleanup_kernel",
        "cleanup_kernel",
        "cleanup_resources",
        "shutdown_kernel",
    ):
        method = getattr(client, name, None)
        if callable(method):
            try:
                method()
            except Exception as exc:
                report_warning(f"tearing down client via {name}", exc)


def get_kernel_pid(client: Any) -> Optional[int]:
    km = getattr(client, "km", None)
    provisioner = getattr(km, "provisioner", None)
    pid = getattr(provisioner, "pid", None)
    if not isinstance(pid, int):
        pid = getattr(km, "kernel_pid", None)
    return pid if isinstance(pid, int) and pid > 0 else None


def descendant_pids(root_pid: int) -> List[int]:
    parent_of: Dict[int, int] = {}
    proc = pathlib.Path("/proc")
    if proc.is_dir():
        for entry in proc.iterdir():
            if not entry.name.isdigit():
                continue
            try:
                stat = (entry / "stat").read_text()
                pid = int(entry.name)
                rest = stat[stat.rfind(")") + 2 :].split()
                parent_of[pid] = int(rest[1])
            except (FileNotFoundError, ProcessLookupError):
                continue
            except (OSError, ValueError, IndexError) as exc:
                report_warning("reading process table entry", exc)
                continue
    else:
        try:
            output = subprocess.check_output(
                ["ps", "-eo", "pid=,ppid="], text=True, timeout=5
            )
            for line in output.splitlines():
                parts = line.split()
                if len(parts) == 2:
                    parent_of[int(parts[0])] = int(parts[1])
        except Exception as exc:
            report_warning("listing descendant processes", exc)
            return []
    children: Dict[int, List[int]] = {}
    for pid, parent in parent_of.items():
        children.setdefault(parent, []).append(pid)
    found: List[int] = []
    stack = list(children.get(root_pid, []))
    while stack:
        pid = stack.pop()
        found.append(pid)
        stack.extend(children.get(pid, []))
    return found


def become_subreaper() -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(36, 1, 0, 0, 0)
    except Exception as exc:
        report_warning("enabling child subreaper", exc)


def kill_kernel_process_group(
    client: Any,
    kernel_pid: Optional[int] = None,
    *,
    get_kernel_pid_fn: Any = get_kernel_pid,
    descendant_pids_fn: Any = descendant_pids,
) -> None:
    pid = kernel_pid if kernel_pid is not None else get_kernel_pid_fn(client)
    if pid is None:
        return
    kill_signal = getattr(signal, "SIGKILL", signal.SIGTERM)
    descendants = list(descendant_pids_fn(pid))
    helper_pid = os.getpid()
    if helper_pid != pid:
        extra = [
            child
            for child in descendant_pids_fn(helper_pid)
            if child != helper_pid and child != pid and child not in descendants
        ]
        descendants.extend(extra)
    for child in reversed(descendants):
        try:
            os.kill(child, kill_signal)
        except ProcessLookupError:
            continue
        except OSError as exc:
            report_warning("killing kernel descendant", exc)
    try:
        if hasattr(os, "killpg") and hasattr(os, "getpgid"):
            os.killpg(os.getpgid(pid), kill_signal)
        else:
            os.kill(pid, kill_signal)
    except ProcessLookupError:
        return
    except Exception as exc:
        report_warning("killing kernel process group", exc)
        try:
            os.kill(pid, kill_signal)
        except ProcessLookupError:
            return
        except Exception as fallback_exc:
            report_warning("killing kernel process", fallback_exc)
