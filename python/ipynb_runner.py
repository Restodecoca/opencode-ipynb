from __future__ import annotations

import os
import queue
import signal
import sys
import threading
import time
from typing import Any, Dict, Optional

_RUNNER_DIR = os.path.dirname(os.path.abspath(__file__))
if _RUNNER_DIR not in sys.path:
    sys.path.insert(0, _RUNNER_DIR)

from ipynb_helper import env as _env
from ipynb_helper import one_shot as _one_shot
from ipynb_helper import processes as _processes
from ipynb_helper import protocol as _protocol
from ipynb_helper import runtime as _runtime
from ipynb_helper import serve_loop as _serve_loop
from ipynb_helper import state as _state
from ipynb_helper import validation as _validation

for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="strict")
    except Exception as exc:
        _protocol.report_warning("configuring stdio encoding", exc)


def _handle_sigterm(signum: int, frame: Any) -> None:
    try:
        client = _state.active_client()
        if client is not None:
            _processes.kill_kernel_process_group(client)
    finally:
        os._exit(143)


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
        stdin_closed=_state.STDIN_CLOSED,
        is_int_fn=_protocol.is_int,
        kill_kernel_process_group_fn=_processes.kill_kernel_process_group,
        report_warning_fn=_protocol.report_warning,
    )


def _watch_parent(parent: int) -> None:
    _runtime.watch_parent(
        parent,
        platform=sys.platform,
        stdin_closed=_state.STDIN_CLOSED,
        sleep_fn=time.sleep,
        report_warning_fn=_protocol.report_warning,
    )


def _start_parent_watchdog() -> None:
    _runtime.start_parent_watchdog(
        watch_parent_fn=_watch_parent,
        active_client_getter=_state.active_client,
        kill_kernel_process_group_fn=_processes.kill_kernel_process_group,
        report_warning_fn=_protocol.report_warning,
    )


def _serve_mode(init_req: Dict[str, Any]) -> int:
    return _serve_loop.serve_mode(init_req, _start_request_reader)


def _run() -> int:
    return _runtime.run(
        become_subreaper_fn=_processes.become_subreaper,
        read_first_request_fn=_protocol.read_first_request,
        error_response_fn=_protocol.error_response,
        start_parent_watchdog_fn=_start_parent_watchdog,
        serve_mode_fn=_serve_mode,
        validate_request_fn=_validation.validate_request,
        build_env_report_fn=_env.build_env_report,
        run_nbclient_fn=_one_shot.run_nbclient,
    )


signal.signal(signal.SIGTERM, _handle_sigterm)

if __name__ == "__main__":
    raise SystemExit(_run())
