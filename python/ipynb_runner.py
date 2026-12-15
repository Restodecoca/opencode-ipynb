from __future__ import annotations

import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Dict, Optional

_RUNNER_DIR = os.path.dirname(os.path.abspath(__file__))
if _RUNNER_DIR not in sys.path:
    sys.path.insert(0, _RUNNER_DIR)

from ipynb_helper import env as _env
from ipynb_helper import one_shot as _one_shot
from ipynb_helper import outputs as _outputs
from ipynb_helper import processes as _processes
from ipynb_helper import protocol as _protocol
from ipynb_helper import runtime as _runtime
from ipynb_helper import serve_loop as _serve_loop
from ipynb_helper import serve_request as _serve_request
from ipynb_helper import validation as _validation
from ipynb_helper.state import set_active_client as _state_set_active_client

MAX_ERROR_TEXT = _protocol.MAX_ERROR_TEXT
MAX_RAW_OUTPUT_BYTES = _outputs.MAX_RAW_OUTPUT_BYTES
MAX_RAW_OUTPUT_TOTAL_BYTES = _outputs.MAX_RAW_OUTPUT_TOTAL_BYTES
MAX_SUMMARY_DISPLAY_ITEMS = _outputs.MAX_SUMMARY_DISPLAY_ITEMS
MAX_SUMMARY_ERRORS = _outputs.MAX_SUMMARY_ERRORS
OUTPUT_TRUNCATION_SUFFIX = _outputs.OUTPUT_TRUNCATION_SUFFIX
PIP_FREEZE_CODE = _env.PIP_FREEZE_CODE
PROBE_DEPS = ("nbformat", "nbclient", "jupyter_client", "ipykernel")

for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="strict")
    except Exception as exc:
        _protocol.report_warning("configuring stdio encoding", exc)


_ACTIVE_CLIENT: Any = None
_STDIN_CLOSED = threading.Event()


def _set_active_client(client: Any) -> None:
    global _ACTIVE_CLIENT
    _ACTIVE_CLIENT = client
    _state_set_active_client(client)


_is_int = _protocol.is_int
_read_first_request = _protocol.read_first_request
_read_request_line = _protocol.read_request_line
_write_response = _protocol.write_response


def _error_response(
    req: Optional[Dict[str, Any]],
    started: float,
    kind: str,
    ename: str,
    evalue: str,
    cell_index: int,
    traceback_lines: Any = None,
    request_id: Optional[int] = None,
) -> Dict[str, Any]:
    return _protocol.error_response(
        req,
        started,
        kind,
        ename,
        evalue,
        cell_index,
        traceback_lines,
        request_id,
        is_int_fn=_is_int,
        max_error_text=MAX_ERROR_TEXT,
    )


_read_notebook_raw = _env.read_notebook_raw
_kernel_env = _env.kernel_env


def _run_pip_freeze(python_executable: str, timeout_s: int = 30) -> Any:
    return _env.run_pip_freeze(python_executable, timeout_s, code=PIP_FREEZE_CODE)


def _build_env_report(file_path: str, started: float) -> Dict[str, Any]:
    return _env.build_env_report(
        file_path,
        started,
        read_notebook_raw_fn=_read_notebook_raw,
        run_pip_freeze_fn=_run_pip_freeze,
        error_response_fn=_error_response,
    )


_require_positive_int = _validation.require_positive_int


def _validate_request(req: Dict[str, Any]) -> None:
    _validation.validate_request(req, require_positive_int_fn=_require_positive_int)


def _select_cell_indexes(req: Dict[str, Any], total: int) -> Any:
    return _validation.select_cell_indexes(req, total, is_int_fn=_is_int)


_summarize_output = _outputs.summarize_output


def _append_bounded(existing: str, addition: str, limit: int) -> str:
    return _outputs.append_bounded(
        existing, addition, limit, suffix=OUTPUT_TRUNCATION_SUFFIX
    )


def _merge_summaries(
    target: Dict[str, Any],
    addition: Dict[str, Any],
    max_output_chars: Optional[int] = None,
) -> None:
    _outputs.merge_summaries(
        target,
        addition,
        max_output_chars,
        append_bounded_fn=_append_bounded,
        display_limit=MAX_SUMMARY_DISPLAY_ITEMS,
        error_limit=MAX_SUMMARY_ERRORS,
    )


def _json_size(value: Any) -> int:
    return _outputs.json_size(value, fallback_size=MAX_RAW_OUTPUT_TOTAL_BYTES + 1)


def _build_cell_summary(
    cell_index: int,
    cell: Dict[str, Any],
    status: str,
    max_output_chars: int,
    duration_ms: int,
    include_raw: bool = False,
) -> Dict[str, Any]:
    return _outputs.build_cell_summary(
        cell_index,
        cell,
        status,
        max_output_chars,
        duration_ms,
        include_raw,
        summarize_output_fn=_summarize_output,
        merge_summaries_fn=_merge_summaries,
        json_size_fn=_json_size,
        error_text_limit=MAX_ERROR_TEXT,
        raw_output_limit=MAX_RAW_OUTPUT_BYTES,
    )


_resolve_kernel_name = _outputs.resolve_kernel_name


def _cap_raw_outputs(outputs: Any) -> None:
    _outputs.cap_raw_outputs(
        outputs,
        json_size_fn=_json_size,
        total_limit=MAX_RAW_OUTPUT_TOTAL_BYTES,
    )


_cell_skip_reason = _outputs.cell_skip_reason
_timeout_seconds = _outputs.timeout_seconds

_teardown_client = _processes.teardown_client
_kernel_pid = _processes.get_kernel_pid
_descendant_pids = _processes.descendant_pids
_become_subreaper = _processes.become_subreaper


def _kill_kernel_process_group(client: Any, kernel_pid: Optional[int] = None) -> None:
    _processes.kill_kernel_process_group(
        client,
        kernel_pid,
        get_kernel_pid_fn=_kernel_pid,
        descendant_pids_fn=_descendant_pids,
    )


def _run_nbclient(
    req: Dict[str, Any], nb: Any, file_path: str, started: float
) -> Dict[str, Any]:
    return _one_shot.run_nbclient(
        req,
        nb,
        file_path,
        started,
        select_cell_indexes_fn=_select_cell_indexes,
        error_response_fn=_error_response,
        cell_skip_reason_fn=_cell_skip_reason,
        timeout_seconds_fn=_timeout_seconds,
        resolve_kernel_name_fn=_resolve_kernel_name,
        kernel_env_fn=_kernel_env,
        get_kernel_pid_fn=_kernel_pid,
        kill_kernel_process_group_fn=_kill_kernel_process_group,
        build_cell_summary_fn=_build_cell_summary,
        cap_raw_outputs_fn=_cap_raw_outputs,
        set_active_client_fn=_set_active_client,
    )


KernelBroken = _serve_request.KernelBroken


def _run_serve_request(
    req: Dict[str, Any], client: Any, nb: Any, file_path: str
) -> Dict[str, Any]:
    return _serve_request.run_serve_request(
        req,
        client,
        nb,
        file_path,
        is_int_fn=_is_int,
        error_response_fn=_error_response,
        validate_request_fn=_validate_request,
        build_env_report_fn=_build_env_report,
        select_cell_indexes_fn=_select_cell_indexes,
        cell_skip_reason_fn=_cell_skip_reason,
        build_cell_summary_fn=_build_cell_summary,
        cap_raw_outputs_fn=_cap_raw_outputs,
        timeout_seconds_fn=_timeout_seconds,
        kill_kernel_process_group_fn=_kill_kernel_process_group,
        teardown_client_fn=_teardown_client,
    )


def _serve_mode(init_req: Dict[str, Any]) -> int:
    return _serve_loop.serve_mode(
        init_req,
        _start_request_reader,
        write_response_fn=_write_response,
        error_response_fn=_error_response,
        is_int_fn=_is_int,
        timeout_seconds_fn=_timeout_seconds,
        resolve_kernel_name_fn=_resolve_kernel_name,
        kernel_env_fn=_kernel_env,
        get_kernel_pid_fn=_kernel_pid,
        kill_kernel_process_group_fn=_kill_kernel_process_group,
        teardown_client_fn=_teardown_client,
        run_serve_request_fn=_run_serve_request,
        set_active_client_fn=_set_active_client,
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
    "_is_int",
    "_read_first_request",
    "_read_request_line",
    "_write_response",
    "_read_notebook_raw",
    "_run_pip_freeze",
    "_kernel_env",
    "_build_env_report",
    "_require_positive_int",
    "_validate_request",
    "_select_cell_indexes",
    "_summarize_output",
    "_append_bounded",
    "_merge_summaries",
    "_json_size",
    "_build_cell_summary",
    "_error_response",
    "_resolve_kernel_name",
    "_cap_raw_outputs",
    "_cell_skip_reason",
    "_timeout_seconds",
    "_teardown_client",
    "_kernel_pid",
    "_descendant_pids",
    "_become_subreaper",
    "_kill_kernel_process_group",
    "_ACTIVE_CLIENT",
    "_STDIN_CLOSED",
    "_handle_sigterm",
    "_run_nbclient",
    "KernelBroken",
    "_run_serve_request",
    "_start_request_reader",
    "_watch_parent",
    "_start_parent_watchdog",
    "_serve_mode",
    "_run",
]


def _handle_sigterm(signum: int, frame: Any) -> None:
    try:
        if _ACTIVE_CLIENT is not None:
            _kill_kernel_process_group(_ACTIVE_CLIENT)
    finally:
        os._exit(143)


signal.signal(signal.SIGTERM, _handle_sigterm)


def _start_request_reader(
    client: Any,
    preempt: threading.Event,
    cancelled: "set[int]",
) -> "queue.Queue[Optional[Dict[str, Any]]]":
    return _runtime.start_request_reader(
        client,
        preempt,
        cancelled,
        stdin=sys.stdin,
        stdin_closed=_STDIN_CLOSED,
        is_int_fn=_is_int,
        kill_kernel_process_group_fn=_kill_kernel_process_group,
        report_warning_fn=_protocol.report_warning,
    )


def _watch_parent(parent: int) -> None:
    _runtime.watch_parent(
        parent,
        platform=sys.platform,
        stdin_closed=_STDIN_CLOSED,
        sleep_fn=time.sleep,
    )


def _start_parent_watchdog() -> None:
    _runtime.start_parent_watchdog(
        watch_parent_fn=_watch_parent,
        active_client_getter=lambda: _ACTIVE_CLIENT,
        kill_kernel_process_group_fn=_kill_kernel_process_group,
        report_warning_fn=_protocol.report_warning,
    )


def _run() -> int:
    return _runtime.run(
        become_subreaper_fn=_become_subreaper,
        read_first_request_fn=_read_first_request,
        error_response_fn=_error_response,
        start_parent_watchdog_fn=_start_parent_watchdog,
        serve_mode_fn=_serve_mode,
        validate_request_fn=_validate_request,
        build_env_report_fn=_build_env_report,
        run_nbclient_fn=_run_nbclient,
    )

if __name__ == "__main__":
    raise SystemExit(_run())
