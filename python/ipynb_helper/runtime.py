import json
import os
import pathlib
import queue
import sys
import threading
import time
import traceback
from collections import deque
from typing import Any, Callable, Optional

from .protocol import report_warning
from .shared_kernel import interrupt_kernel

_PARENT_WATCH_TIMEOUT_SECONDS = 0.25


def start_request_reader(
    client: Any,
    preempt: threading.Event,
    cancelled: "set[int]",
    active: Optional[dict[str, Any]] = None,
    *,
    stdin: Any,
    stdin_closed: threading.Event,
    is_int_fn: Callable[[Any], bool],
    kill_kernel_process_group_fn: Callable[[Any], None],
    report_warning_fn: Callable[[str, BaseException], None],
) -> "queue.Queue[Optional[dict[str, Any]]]":
    requests: "queue.Queue[Optional[dict[str, Any]]]" = queue.Queue()
    if active is None:
        active = getattr(client, "_ipynb_active_request", None)

    def stop_kernel() -> None:
        while True:
            try:
                requests.get_nowait()
            except queue.Empty:
                break
        try:
            client._ipynb_stop_waiting.set()
        except Exception:
            pass
        try:
            kill_kernel_process_group_fn(client)
        except Exception as exc:
            report_warning_fn("stopping kernel on shutdown request", exc)

    cancel_order: "deque[int]" = deque()

    def record_cancel(req_id: int) -> None:
        if req_id in cancelled:
            return
        cancelled.add(req_id)
        cancel_order.append(req_id)
        while len(cancel_order) > 1024:
            oldest = cancel_order.popleft()
            cancelled.discard(oldest)

    def read() -> None:
        while True:
            try:
                line = stdin.readline()
            except Exception as exc:
                report_warning_fn("reading request from stdin", exc)
                stdin_closed.set()
                stop_kernel()
                requests.put(None)
                return
            if line == "":
                stdin_closed.set()
                stop_kernel()
                requests.put(None)
                return
            try:
                req = json.loads(line)
            except Exception:
                requests.put({"__invalid_json__": line})
                continue
            if isinstance(req, dict) and req.get("mode") == "cancel":
                req_id = req.get("id")
                if is_int_fn(req_id) and isinstance(req_id, int):
                    record_cancel(req_id)
                    if (
                        preempt.is_set()
                        and active is not None
                        and active.get("id") == req_id
                    ):
                        try:
                            interrupt_kernel(client)
                        except Exception as exc:
                            report_warning_fn("interrupting the active request", exc)
                continue
            if isinstance(req, dict) and req.get("mode") == "shutdown":
                stop_kernel()
                requests.put(None)
                return
            if isinstance(req, dict):
                if (
                    req.get("mode") == "runtime"
                    and isinstance(req.get("runtime"), dict)
                    and req["runtime"].get("action") == "interrupt"
                ):
                    try:
                        interrupt_kernel(client)
                        response = {
                            "id": req.get("id"),
                            "success": True,
                            "durationMs": 0,
                            "executedCells": [],
                            "outputs": [],
                            "runtime": {"action": "interrupt"},
                        }
                    except Exception as exc:
                        response = {
                            "id": req.get("id"),
                            "success": False,
                            "durationMs": 0,
                            "executedCells": [],
                            "outputs": [],
                            "error": {
                                "kind": "PythonRunnerError",
                                "cellIndex": -1,
                                "ename": type(exc).__name__,
                                "evalue": str(exc),
                                "traceback": [],
                            },
                        }
                    client._ipynb_send(response, req.get("nonce"))
                    continue
                requests.put(req)
            else:
                requests.put({"__invalid_request__": True})

    threading.Thread(target=read, name="request-reader", daemon=True).start()
    return requests


def _host_parent_pid() -> Optional[int]:
    try:
        stat = pathlib.Path("/proc/self/stat").read_text()
    except OSError:
        return None
    close = stat.rfind(")")
    if close < 0:
        return None
    parts = stat[close + 2 :].split()
    if len(parts) < 2:
        return None
    try:
        return int(parts[1])
    except ValueError:
        return None


def _load_select_module() -> Any:
    import select

    return select


def _watch_parent_kqueue(
    parent: int,
    *,
    stdin_closed: threading.Event,
    report_warning_fn: Callable[[str, BaseException], None],
    select_module: Any,
) -> bool:
    kq: Any = None
    immediate_exit = False
    try:
        kq = select_module.kqueue()
        event = select_module.kevent(
            parent,
            filter=select_module.KQ_FILTER_PROC,
            flags=select_module.KQ_EV_ADD
            | select_module.KQ_EV_ENABLE
            | select_module.KQ_EV_ONESHOT,
            fflags=select_module.KQ_NOTE_EXIT,
        )
        registered = kq.control([event], 1, 0)
        for received in registered or []:
            flags = getattr(received, "flags", 0)
            if flags & select_module.KQ_EV_ERROR:
                raise OSError(
                    getattr(received, "data", 0),
                    "kqueue cannot watch the parent process",
                )
            if getattr(received, "fflags", 0) & select_module.KQ_NOTE_EXIT:
                immediate_exit = True
    except Exception as exc:
        if kq is not None:
            try:
                kq.close()
            except Exception as close_exc:
                report_warning_fn("closing the parent watchdog kqueue", close_exc)
        report_warning_fn("watching parent process with kqueue", exc)
        return False
    try:
        if immediate_exit:
            return True
        while not stdin_closed.is_set():
            try:
                events = kq.control(None, 1, _PARENT_WATCH_TIMEOUT_SECONDS)
            except InterruptedError:
                continue
            if not events:
                continue
            for received in events:
                flags = getattr(received, "flags", 0)
                if flags & select_module.KQ_EV_ERROR:
                    raise OSError(
                        getattr(received, "data", 0),
                        "kqueue reported an error watching the parent process",
                    )
                if getattr(received, "fflags", 0) & select_module.KQ_NOTE_EXIT:
                    return True
        return True
    except Exception as exc:
        report_warning_fn("watching parent process with kqueue", exc)
        return False
    finally:
        try:
            kq.close()
        except Exception as close_exc:
            report_warning_fn("closing the parent watchdog kqueue", close_exc)


def watch_parent(
    parent: int,
    *,
    platform: str,
    stdin_closed: threading.Event,
    sleep_fn: Callable[[float], None],
    report_warning_fn: Optional[Callable[[str, BaseException], None]] = None,
) -> None:
    warn = report_warning_fn if report_warning_fn is not None else report_warning
    if platform == "win32":
        import ctypes
        from ctypes import wintypes

        win_dll = getattr(ctypes, "WinDLL")
        get_last_error = getattr(ctypes, "get_last_error")
        kernel32 = win_dll("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [
            wintypes.DWORD,
            wintypes.BOOL,
            wintypes.DWORD,
        ]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        while True:
            handle = kernel32.OpenProcess(0x00100000, False, parent)
            if handle:
                try:
                    while kernel32.WaitForSingleObject(handle, 500) == 0x102:
                        continue
                finally:
                    kernel32.CloseHandle(handle)
                return
            error = get_last_error()
            if error == 87 or stdin_closed.is_set():
                return
            sleep_fn(0.25)
    else:
        if platform == "darwin" and parent > 0:
            try:
                select_module = _load_select_module()
            except Exception as exc:
                warn("loading kqueue support for the parent watchdog", exc)
                select_module = None
            if select_module is not None and _watch_parent_kqueue(
                parent,
                stdin_closed=stdin_closed,
                report_warning_fn=warn,
                select_module=select_module,
            ):
                return
        if parent == 0:
            baseline = _host_parent_pid()
            if baseline is None:
                while not stdin_closed.is_set():
                    sleep_fn(_PARENT_WATCH_TIMEOUT_SECONDS)
                return
            while True:
                current = _host_parent_pid()
                if stdin_closed.is_set() or current is None or current != baseline:
                    return
                sleep_fn(_PARENT_WATCH_TIMEOUT_SECONDS)
        while os.getppid() == parent:
            sleep_fn(_PARENT_WATCH_TIMEOUT_SECONDS)


def start_parent_watchdog(
    *,
    watch_parent_fn: Callable[[int], None],
    active_client_getter: Callable[[], Any],
    kill_kernel_process_group_fn: Callable[[Any], None],
    report_warning_fn: Callable[[str, BaseException], None],
    exit_fn: Callable[[int], None] | None = None,
) -> None:
    def watch() -> None:
        try:
            watch_parent_fn(os.getppid())
        except Exception as exc:
            report_warning_fn("watching parent process", exc)
        client = active_client_getter()
        if client is not None:
            try:
                kill_kernel_process_group_fn(client)
            except Exception as exc:
                report_warning_fn("cleaning up kernel after parent exit", exc)
        (exit_fn if exit_fn is not None else os._exit)(0)

    thread = threading.Thread(target=watch, name="parent-watchdog", daemon=True)
    thread.start()


def run(
    *,
    become_subreaper_fn: Callable[[], None],
    read_first_request_fn: Callable[[], Any],
    error_response_fn: Callable[..., dict[str, Any]],
    start_parent_watchdog_fn: Callable[[], None],
    serve_mode_fn: Callable[[dict[str, Any]], int],
    validate_request_fn: Callable[[Any], None],
    build_env_report_fn: Callable[[str, float], dict[str, Any]],
    run_nbclient_fn: Callable[[dict[str, Any], Any, str, float], dict[str, Any]],
) -> int:
    become_subreaper_fn()
    started = time.time()
    try:
        req = read_first_request_fn()
    except Exception as exc:
        sys.stdout.write(
            json.dumps(
                error_response_fn(
                    None,
                    started,
                    "PythonRunnerError",
                    type(exc).__name__,
                    str(exc),
                    -1,
                    traceback.format_exception(exc),
                )
            )
        )
        sys.stdout.write("\n")
        return 0

    start_parent_watchdog_fn()

    if isinstance(req, dict) and req.get("mode") == "serve":
        try:
            return serve_mode_fn(req)
        except Exception as exc:
            sys.stdout.write(
                json.dumps(
                    error_response_fn(
                        req,
                        time.time(),
                        "PythonRunnerError",
                        type(exc).__name__,
                        f"failed to start serve mode: {exc}",
                        -1,
                        traceback.format_exception(exc),
                    )
                )
            )
            sys.stdout.write("\n")
            return 0

    try:
        validate_request_fn(req)
    except Exception as exc:
        sys.stdout.write(
            json.dumps(
                error_response_fn(
                    req if isinstance(req, dict) else None,
                    started,
                    "PythonRunnerError",
                    type(exc).__name__,
                    str(exc),
                    -1,
                    traceback.format_exception(exc),
                )
            )
        )
        sys.stdout.write("\n")
        return 0

    if req["mode"] == "env":
        try:
            response = build_env_report_fn(req["filePath"], started)
        except Exception as exc:
            response = error_response_fn(
                req,
                started,
                "PythonRunnerError",
                type(exc).__name__,
                str(exc),
                -1,
                traceback.format_exception(exc),
            )
        sys.stdout.write(json.dumps(response))
        sys.stdout.write("\n")
        return 0

    try:
        import nbformat  # type: ignore
        from nbclient import NotebookClient  # type: ignore  # noqa: F401
    except ImportError as exc:
        sys.stdout.write(
            json.dumps(
                error_response_fn(
                    req,
                    started,
                    "PythonRunnerError",
                    "DependencyError",
                    (
                        f"Missing Python dependency: {exc.name}. Install with "
                        f"`uv pip install nbformat nbclient jupyter_client ipykernel`."
                    ),
                    -1,
                    traceback.format_exception(exc),
                )
            )
        )
        sys.stdout.write("\n")
        return 0

    file_path = req["filePath"]
    try:
        nb = nbformat.read(file_path, as_version=4)
    except Exception as exc:
        sys.stdout.write(
            json.dumps(
                error_response_fn(
                    req,
                    started,
                    "PythonRunnerError",
                    type(exc).__name__,
                    f"Failed to read notebook {file_path}: {exc}",
                    -1,
                    traceback.format_exception(exc),
                )
            )
        )
        sys.stdout.write("\n")
        return 0

    response = run_nbclient_fn(req, nb, file_path, started)
    saved = bool(req.get("save", False))
    if saved and response.get("success"):
        try:
            import nbformat  # type: ignore

            nbformat.write(nb, file_path)
            response["saved"] = True
        except Exception as exc:
            sys.stdout.write(
                json.dumps(
                    error_response_fn(
                        req,
                        started,
                        "PythonRunnerError",
                        type(exc).__name__,
                        f"Failed to save notebook {file_path}: {exc}",
                        -1,
                        traceback.format_exception(exc),
                    )
                )
            )
            sys.stdout.write("\n")
            return 0
    elif saved:
        response["saved"] = False

    sys.stdout.write(json.dumps(response))
    sys.stdout.write("\n")
    return 0
