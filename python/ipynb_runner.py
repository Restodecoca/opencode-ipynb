from __future__ import annotations

import json
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from typing import Any, Dict, Optional

_RUNNER_DIR = os.path.dirname(os.path.abspath(__file__))
if _RUNNER_DIR not in sys.path:
    sys.path.insert(0, _RUNNER_DIR)

from ipynb_helper.env import (
    PIP_FREEZE_CODE,
    build_env_report as _build_env_report,
    run_pip_freeze as _run_pip_freeze,
)
from ipynb_helper.one_shot import run_nbclient as _run_nbclient
from ipynb_helper.outputs import (
    MAX_ERROR_TEXT,
    MAX_RAW_OUTPUT_BYTES,
    MAX_RAW_OUTPUT_TOTAL_BYTES,
    MAX_SUMMARY_DISPLAY_ITEMS,
    MAX_SUMMARY_ERRORS,
    OUTPUT_TRUNCATION_SUFFIX,
    build_cell_summary as _build_cell_summary,
    merge_summaries as _merge_summaries,
)
from ipynb_helper.processes import (
    become_subreaper as _become_subreaper,
    kill_kernel_process_group as _kill_kernel_process_group,
    teardown_client as _teardown_client,
)
from ipynb_helper.protocol import (
    error_response as _error_response,
    is_int as _is_int,
    read_first_request as _read_first_request,
    report_warning,
)
from ipynb_helper.serve_loop import serve_mode
from ipynb_helper.state import STDIN_CLOSED, active_client
from ipynb_helper.validation import (
    select_cell_indexes as _select_cell_indexes,
    validate_request as _validate_request,
)

__all__ = [
    "MAX_ERROR_TEXT",
    "MAX_RAW_OUTPUT_BYTES",
    "MAX_RAW_OUTPUT_TOTAL_BYTES",
    "MAX_SUMMARY_DISPLAY_ITEMS",
    "MAX_SUMMARY_ERRORS",
    "OUTPUT_TRUNCATION_SUFFIX",
    "PIP_FREEZE_CODE",
    "PROBE_DEPS",
    "subprocess",
    "tempfile",
    "_build_cell_summary",
    "_merge_summaries",
    "_run_pip_freeze",
    "_select_cell_indexes",
    "_teardown_client",
]


PROBE_DEPS = ("nbformat", "nbclient", "jupyter_client", "ipykernel")

for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="strict")
    except Exception as exc:
        report_warning("configuring stdio encoding", exc)


_STDIN_CLOSED = STDIN_CLOSED


def _handle_sigterm(signum: int, frame: Any) -> None:
    try:
        client = active_client()
        if client is not None:
            _kill_kernel_process_group(client)
    finally:
        os._exit(143)


signal.signal(signal.SIGTERM, _handle_sigterm)


def _start_request_reader(
    client: Any,
    preempt: threading.Event,
    cancelled: "set[int]",
) -> "queue.Queue[Optional[Dict[str, Any]]]":
    requests: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()

    def stop_if_busy() -> None:
        if preempt.is_set():
            try:
                _kill_kernel_process_group(client)
            except Exception as exc:
                report_warning("stopping kernel on shutdown request", exc)

    def read() -> None:
        while True:
            try:
                line = sys.stdin.readline()
            except Exception as exc:
                report_warning("reading request from stdin", exc)
                _STDIN_CLOSED.set()
                stop_if_busy()
                requests.put(None)
                return
            if line == "":
                _STDIN_CLOSED.set()
                stop_if_busy()
                requests.put(None)
                return
            try:
                req = json.loads(line)
            except Exception:
                requests.put({"__invalid_json__": line})
                continue
            if isinstance(req, dict) and req.get("mode") == "cancel":
                req_id = req.get("id")
                if _is_int(req_id):
                    cancelled.add(req_id)
                continue
            if isinstance(req, dict) and req.get("mode") == "shutdown":
                stop_if_busy()
                requests.put(None)
                return
            if isinstance(req, dict):
                requests.put(req)
            else:
                requests.put({"__invalid_request__": True})

    threading.Thread(target=read, name="request-reader", daemon=True).start()
    return requests


def _watch_parent(parent: int) -> None:
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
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
            error = ctypes.get_last_error()
            if error == 87 or _STDIN_CLOSED.is_set():
                return
            time.sleep(0.25)
    else:
        while os.getppid() == parent:
            time.sleep(0.25)


def _start_parent_watchdog() -> None:
    def watch() -> None:
        try:
            _watch_parent(os.getppid())
        except Exception as exc:
            report_warning("watching parent process", exc)
        client = active_client()
        if client is not None:
            try:
                _kill_kernel_process_group(client)
            except Exception as exc:
                report_warning("cleaning up kernel after parent exit", exc)
        os._exit(0)

    thread = threading.Thread(target=watch, name="parent-watchdog", daemon=True)
    thread.start()


def _serve_mode(init_req: Dict[str, Any]) -> int:
    return serve_mode(init_req, _start_request_reader)


def _run() -> int:
    _become_subreaper()
    started = time.time()
    try:
        req = _read_first_request()
    except Exception as exc:
        sys.stdout.write(
            json.dumps(
                _error_response(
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

    _start_parent_watchdog()

    if isinstance(req, dict) and req.get("mode") == "serve":
        try:
            return _serve_mode(req)
        except Exception as exc:
            sys.stdout.write(
                json.dumps(
                    _error_response(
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
        _validate_request(req)
    except Exception as exc:
        sys.stdout.write(
            json.dumps(
                _error_response(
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
            response = _build_env_report(req["filePath"], started)
        except Exception as exc:
            response = _error_response(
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
                _error_response(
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
                _error_response(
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

    response = _run_nbclient(req, nb, file_path, started)
    saved = bool(req.get("save", False))
    if saved and response.get("success"):
        try:
            import nbformat  # type: ignore

            nbformat.write(nb, file_path)
            response["saved"] = True
        except Exception as exc:
            sys.stdout.write(
                json.dumps(
                    _error_response(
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


if __name__ == "__main__":
    raise SystemExit(_run())
