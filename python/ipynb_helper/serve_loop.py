import os
import threading
import time
import traceback
from typing import Any, Dict

from .env import kernel_env
from .outputs import resolve_kernel_name, timeout_seconds
from .processes import get_kernel_pid, kill_kernel_process_group, teardown_client
from .protocol import error_response, is_int, report_warning, write_response
from .serve_request import KernelBroken, run_serve_request
from .state import set_active_client


def serve_mode(init_req: Dict[str, Any], start_request_reader: Any) -> int:
    file_path = init_req.get("filePath")
    if not isinstance(file_path, str) or not file_path:
        write_response(
            error_response(
                init_req,
                time.time(),
                "PythonRunnerError",
                "InvalidRequest",
                "mode='serve' requires filePath",
                -1,
            )
        )
        return 0

    timeout_s = timeout_seconds(init_req.get("timeoutMs", 120_000))
    kernel_name = init_req.get("kernel")
    if not isinstance(kernel_name, str):
        kernel_name = None

    try:
        import nbformat  # type: ignore
        from nbclient import NotebookClient  # type: ignore
    except ImportError as exc:
        write_response(
            error_response(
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
        write_response(
            error_response(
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
        kernel_name = resolve_kernel_name(init_req, nb) or "python3"

    started = time.time()
    client: Any = None
    try:
        client = NotebookClient(
            nb,
            timeout=timeout_s,
            kernel_name=kernel_name,
            resources={
                "metadata": {"path": os.path.dirname(os.path.abspath(file_path)) or "."}
            },
        )
        set_active_client(client)
        client.km = client.create_kernel_manager()
        client.start_new_kernel(env=kernel_env(init_req))
        client.start_new_kernel_client()
    except Exception as exc:
        try:
            kill_kernel_process_group(client)
        except Exception as cleanup_exc:
            report_warning("killing failed kernel", cleanup_exc)
        try:
            teardown_client(client)
        except Exception as cleanup_exc:
            report_warning("tearing down failed kernel", cleanup_exc)
        set_active_client(None)
        write_response(
            error_response(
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
        "kernelPid": get_kernel_pid(client),
        "kernelName": kernel_name,
        "durationMs": int((time.time() - started) * 1000),
    }
    if is_int(init_req.get("id")):
        ready_response["id"] = init_req["id"]
    write_response(ready_response)

    busy = threading.Event()
    cancelled: "set[int]" = set()
    incoming = start_request_reader(client, busy, cancelled)
    try:
        while True:
            req = incoming.get()
            if req is None:
                break
            if "__invalid_json__" in req:
                write_response(
                    error_response(
                        None,
                        time.time(),
                        "PythonRunnerError",
                        "InvalidJSON",
                        "could not parse request",
                        -1,
                    )
                )
                continue

            if not isinstance(req, dict):
                write_response(
                    error_response(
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
            if is_int(req_id_value) and req_id_value in cancelled:
                cancelled.discard(req_id_value)
                continue
            request_nonce = req.get("nonce")
            if not isinstance(request_nonce, str):
                request_nonce = None

            busy.set()
            try:
                response = run_serve_request(req, client, nb, file_path)
            except KernelBroken as exc:
                req_id_raw = req.get("id")
                req_id = req_id_raw if is_int(req_id_raw) else None
                write_response(
                    error_response(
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
                req_id = req_id_raw if is_int(req_id_raw) else None
                response = error_response(
                    req,
                    time.time(),
                    "PythonRunnerError",
                    type(exc).__name__,
                    f"unexpected error in serve loop: {exc}",
                    -1,
                    traceback.format_exception(exc),
                    request_id=req_id,
                )

            cancelled_while_running = is_int(req_id_value) and req_id_value in cancelled
            if is_int(req_id_value):
                cancelled.discard(req_id_value)
            busy.clear()
            if not cancelled_while_running:
                write_response(response, request_nonce)
    except KeyboardInterrupt:
        return 0
    finally:
        kill_kernel_process_group(client)
        teardown_client(client)
    return 0
