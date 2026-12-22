import os
import subprocess
import threading
import time
import traceback
from typing import Any, Dict

from .env import kernel_env
from .outputs import resolve_kernel_name, timeout_seconds
from .processes import (
    get_kernel_pid,
    kill_kernel_process_group,
    reported_kernel_pid_for,
    teardown_client,
)
from .protocol import error_response, is_int, report_warning, write_response
from .serve_request import KernelBroken, run_serve_request
from .shared_kernel import (
    attach_client,
    kernel_identity,
    probe_foreign_idle,
    start_observer,
)
from .state import set_active_client
from .validation import validate_request


def _attached_kernel_alive(client: Any, timeout: float = 3.0) -> bool:
    hb = getattr(getattr(client, "kc", None), "_hb_channel", None)
    if hb is None:
        return True
    time.sleep(min(1.2, timeout))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if hb.is_beating():
                return True
        except Exception:
            return False
        time.sleep(0.1)
    return False


def serve_mode(
    init_req: Dict[str, Any],
    start_request_reader: Any,
    *,
    write_response_fn: Any = write_response,
    error_response_fn: Any = error_response,
    is_int_fn: Any = is_int,
    timeout_seconds_fn: Any = timeout_seconds,
    resolve_kernel_name_fn: Any = resolve_kernel_name,
    kernel_env_fn: Any = kernel_env,
    get_kernel_pid_fn: Any = get_kernel_pid,
    kill_kernel_process_group_fn: Any = kill_kernel_process_group,
    teardown_client_fn: Any = teardown_client,
    run_serve_request_fn: Any = run_serve_request,
    set_active_client_fn: Any = set_active_client,
    validate_request_fn: Any = validate_request,
) -> int:
    file_path = init_req.get("filePath")
    if not isinstance(file_path, str) or not file_path:
        write_response_fn(
            error_response_fn(
                init_req,
                time.time(),
                "PythonRunnerError",
                "InvalidRequest",
                "mode='serve' requires filePath",
                -1,
            )
        )
        return 0

    try:
        validate_request_fn(init_req)
    except Exception as exc:
        write_response_fn(
            error_response_fn(
                init_req,
                time.time(),
                "PythonRunnerError",
                type(exc).__name__,
                str(exc),
                -1,
            )
        )
        return 0

    timeout_s = timeout_seconds_fn(init_req.get("timeoutMs", 120_000))
    kernel_name = init_req.get("kernel")
    if not isinstance(kernel_name, str):
        kernel_name = None

    try:
        import nbformat  # type: ignore
        from nbclient import NotebookClient  # type: ignore
    except ImportError as exc:
        write_response_fn(
            error_response_fn(
                init_req,
                time.time(),
                "PythonRunnerError",
                "DependencyError",
                f"Missing Python dependency: {exc.name}",
                -1,
            )
        )
        return 0

    try:
        nb = nbformat.read(file_path, as_version=4)
    except Exception as exc:
        write_response_fn(
            error_response_fn(
                init_req,
                time.time(),
                "PythonRunnerError",
                type(exc).__name__,
                f"Failed to read notebook {file_path}: {exc}",
                -1,
                traceback.format_exception(exc),
            )
        )
        return 0

    if kernel_name is None:
        kernel_name = resolve_kernel_name_fn(init_req, nb) or "python3"

    started = time.time()
    client: Any = None
    probe_busy = False
    try:
        client = NotebookClient(
            nb,
            timeout=timeout_s,
            kernel_name=kernel_name,
            resources={
                "metadata": {"path": os.path.dirname(os.path.abspath(file_path)) or "."}
            },
        )
        set_active_client_fn(client)
        connection = init_req.get("connection")
        if isinstance(connection, dict):
            attach_client(client, connection)
            from nbclient.util import run_sync

            if connection.get("kind") == "server":
                run_sync(client.kc.wait_for_ready)(timeout=timeout_s)
            elif not _attached_kernel_alive(client):
                raise RuntimeError("attached kernel is not responding")
            kc = getattr(client, "kc", None)
            if kc is not None:
                # A busy kernel queues shell requests behind the running cell. Probe
                # identity briefly, but never fail an otherwise healthy attach.
                try:
                    info = run_sync(kernel_identity)(kc, min(timeout_s, 2))
                except Exception as exc:
                    report_warning(
                        "attached kernel is busy; continuing without kernel identity",
                        exc,
                    )
                    client._ipynb_foreign_busy = True
                    info = None
                    probe_busy = True
                if info is not None:
                    client._ipynb_kernel_session = info["kernelSession"]
                    client._ipynb_language_info = info["languageInfo"]
                    client._ipynb_kernel_name = info["implementation"] or kernel_name
                if hasattr(kc, "get_connection_info"):
                    client._ipynb_control_info = kc.get_connection_info()
                if probe_busy:
                    threading.Thread(
                        target=probe_foreign_idle,
                        args=(client,),
                        name="foreign-idle-probe",
                        daemon=True,
                    ).start()
        else:
            client.km = client.create_kernel_manager()
            client.start_new_kernel(
                env=kernel_env_fn(init_req),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            client.start_new_kernel_client()
            kc = getattr(client, "kc", None)
            if kc is not None:
                from nbclient.util import run_sync

                info = run_sync(kernel_identity)(kc, timeout_s)
                client._ipynb_kernel_session = info["kernelSession"]
                client._ipynb_language_info = info["languageInfo"]
                client._ipynb_kernel_name = info["implementation"] or kernel_name
                if hasattr(kc, "get_connection_info"):
                    client._ipynb_control_info = kc.get_connection_info()

        # A response spans multiple stdout writes. Serialize all three writers.
        writer = write_response_fn
        lock = threading.Lock()

        def send(*args: Any) -> None:
            with lock:
                writer(*args)

        write_response_fn = client._ipynb_send = send
        if getattr(client, "_ipynb_external", False):
            start_observer(client, write_response_fn)
    except Exception as exc:
        try:
            kill_kernel_process_group_fn(client)
        except Exception as cleanup_exc:
            report_warning("killing failed kernel", cleanup_exc)
        try:
            teardown_client_fn(client)
        except Exception as cleanup_exc:
            report_warning("tearing down failed kernel", cleanup_exc)
        set_active_client_fn(None)
        write_response_fn(
            error_response_fn(
                init_req,
                started,
                "PythonRunnerError",
                type(exc).__name__,
                f"Failed to start kernel for {file_path}: {exc}",
                -1,
                traceback.format_exception(exc),
            )
        )
        return 0

    ready_response: Dict[str, Any] = {
        "ready": True,
        "nonceVersion": 1,
        "pid": os.getpid(),
        "kernelPid": reported_kernel_pid_for(get_kernel_pid_fn(client)),
        "kernelName": kernel_name,
        "durationMs": int((time.time() - started) * 1000),
        "kernelSession": getattr(client, "_ipynb_kernel_session", None),
        "language": getattr(client, "_ipynb_language_info", {}).get("name"),
        "languageVersion": getattr(client, "_ipynb_language_info", {}).get("version"),
    }
    if is_int_fn(init_req.get("id")):
        ready_response["id"] = init_req["id"]
    write_response_fn(ready_response)

    busy = threading.Event()
    cancelled: "set[int]" = set()
    active: Dict[str, Any] = {"id": None}
    stop_waiting = threading.Event()
    try:
        client._ipynb_active_request = active
        client._ipynb_stop_waiting = stop_waiting
    except Exception:
        pass
    incoming = start_request_reader(client, busy, cancelled)
    try:
        while True:
            req = incoming.get()
            if req is None:
                break
            if "__invalid_json__" in req:
                write_response_fn(
                    error_response_fn(
                        None,
                        time.time(),
                        "PythonRunnerError",
                        "InvalidJSON",
                        "could not parse request",
                        -1,
                    )
                )
                continue

            if "__invalid_request__" in req:
                write_response_fn(
                    error_response_fn(
                        None,
                        time.time(),
                        "PythonRunnerError",
                        "InvalidRequest",
                        "request must be a JSON object",
                        -1,
                    )
                )
                continue

            if not isinstance(req, dict):
                write_response_fn(
                    error_response_fn(
                        None,
                        time.time(),
                        "PythonRunnerError",
                        "InvalidRequest",
                        "request must be a JSON object",
                        -1,
                    )
                )
                continue

            mode = req.get("mode")
            if mode == "shutdown":
                break
            req_id_value = req.get("id")
            if is_int_fn(req_id_value) and req_id_value in cancelled:
                cancelled.discard(req_id_value)
                continue
            request_nonce = req.get("nonce")
            if not isinstance(request_nonce, str):
                request_nonce = None

            skipped_wait = False
            wait_seconds = timeout_seconds_fn(req.get("timeoutMs", 120_000))
            wait_deadline = time.monotonic() + max(0.1, float(wait_seconds))
            while getattr(client, "_ipynb_foreign_busy", False):
                if stop_waiting.is_set():
                    break
                if is_int_fn(req_id_value) and req_id_value in cancelled:
                    skipped_wait = True
                    break
                if time.monotonic() >= wait_deadline:
                    write_response_fn(
                        error_response_fn(
                            req,
                            time.time(),
                            "PythonRunnerError",
                            "TimeoutError",
                            "request timed out while the shared kernel was busy",
                            -1,
                            request_id=req_id_value
                            if is_int_fn(req_id_value)
                            else None,
                        ),
                        request_nonce,
                    )
                    skipped_wait = True
                    break
                time.sleep(0.05)
            if stop_waiting.is_set():
                break
            if skipped_wait:
                if is_int_fn(req_id_value):
                    cancelled.discard(req_id_value)
                continue
            if is_int_fn(req_id_value) and req_id_value in cancelled:
                cancelled.discard(req_id_value)
                continue
            busy.set()
            if is_int_fn(req_id_value):
                active["id"] = req_id_value
            try:
                response = run_serve_request_fn(req, client, nb, file_path)
            except KernelBroken as exc:
                req_id_raw = req.get("id")
                req_id = req_id_raw if is_int_fn(req_id_raw) else None
                write_response_fn(
                    error_response_fn(
                        req,
                        time.time(),
                        "PythonRunnerError",
                        "KernelRestartRequired",
                        str(exc),
                        -1,
                        request_id=req_id,
                    ),
                    request_nonce,
                )
                break
            except Exception as exc:
                req_id_raw = req.get("id")
                req_id = req_id_raw if is_int_fn(req_id_raw) else None
                response = error_response_fn(
                    req,
                    time.time(),
                    "PythonRunnerError",
                    type(exc).__name__,
                    f"unexpected error in serve loop: {exc}",
                    -1,
                    traceback.format_exception(exc),
                    request_id=req_id,
                )
            finally:
                active["id"] = None

            cancelled_while_running = (
                is_int_fn(req_id_value) and req_id_value in cancelled
            )
            if is_int_fn(req_id_value):
                cancelled.discard(req_id_value)
            busy.clear()
            if not cancelled_while_running:
                write_response_fn(response, request_nonce)
    except KeyboardInterrupt:
        return 0
    finally:
        kill_kernel_process_group_fn(client)
        teardown_client_fn(client)
        set_active_client_fn(None)
    return 0
