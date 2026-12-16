import os
import time
import traceback
from typing import Any, Dict, List

from .env import build_env_report
from .outputs import (
    build_cell_summary,
    cap_raw_outputs,
    cell_skip_reason,
    timeout_seconds,
)
from .processes import kill_kernel_process_group, teardown_client
from .protocol import error_response, is_int, report_warning
from .validation import select_cell_indexes, validate_request


class KernelBroken(Exception):
    pass


def run_serve_request(
    req: Dict[str, Any],
    client: Any,
    nb: Any,
    file_path: str,
    *,
    is_int_fn: Any = is_int,
    error_response_fn: Any = error_response,
    validate_request_fn: Any = validate_request,
    build_env_report_fn: Any = build_env_report,
    select_cell_indexes_fn: Any = select_cell_indexes,
    cell_skip_reason_fn: Any = cell_skip_reason,
    build_cell_summary_fn: Any = build_cell_summary,
    cap_raw_outputs_fn: Any = cap_raw_outputs,
    timeout_seconds_fn: Any = timeout_seconds,
    kill_kernel_process_group_fn: Any = kill_kernel_process_group,
    teardown_client_fn: Any = teardown_client,
) -> Dict[str, Any]:
    started = time.time()
    req_id_value = req.get("id")
    req_id = req_id_value if is_int_fn(req_id_value) else None

    if "filePath" not in req and isinstance(file_path, str):
        req["filePath"] = file_path
    requested_path = req.get("filePath")
    if (
        isinstance(requested_path, str)
        and isinstance(file_path, str)
        and os.path.realpath(requested_path) != os.path.realpath(file_path)
    ):
        return error_response_fn(
            req,
            started,
            "PythonRunnerError",
            "NotebookMismatch",
            f"request names {requested_path}, but this kernel serves {file_path}",
            -1,
            request_id=req_id,
        )
    try:
        validate_request_fn(req)
    except Exception as exc:
        return error_response_fn(
            req,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            str(exc),
            -1,
            request_id=req_id,
        )

    if req.get("mode") == "env":
        response = build_env_report_fn(req.get("filePath", file_path), started)
        if req_id is not None:
            response["id"] = req_id
        return response

    try:
        import nbformat  # type: ignore

        fresh = nbformat.read(file_path, as_version=4)
        nb.cells = fresh.cells
        nb.metadata = fresh.metadata
    except Exception as exc:
        return error_response_fn(
            req,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            f"Failed to reload notebook {file_path}: {exc}",
            -1,
            traceback.format_exception(exc),
            request_id=req_id,
        )

    if req["mode"] == "serve":
        return error_response_fn(
            req,
            started,
            "PythonRunnerError",
            "InvalidRequest",
            "mode='serve' is only valid as the first request of a session",
            -1,
            request_id=req_id,
        )

    try:
        cell_indexes = select_cell_indexes_fn(req, len(nb.cells))
    except Exception as exc:
        return error_response_fn(
            req,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            str(exc),
            -1,
            request_id=req_id,
        )

    if not cell_indexes:
        response = {
            "success": True,
            "executedCells": [],
            "durationMs": int((time.time() - started) * 1000),
            "outputs": [],
        }
        if req_id is not None:
            response["id"] = req_id
        return response

    target_code_cells: List[int] = []
    executable_cells: List[int] = []
    skipped_cells: Dict[int, str] = {}
    for i in cell_indexes:
        cell = nb.cells[i]
        if cell.get("cell_type") != "code":
            continue
        target_code_cells.append(i)
        reason = cell_skip_reason_fn(cell)
        if reason is None:
            executable_cells.append(i)
        else:
            skipped_cells[i] = reason

    if not target_code_cells:
        response = {
            "success": True,
            "executedCells": [],
            "durationMs": int((time.time() - started) * 1000),
            "outputs": [],
        }
        if req_id is not None:
            response["id"] = req_id
        return response

    if not executable_cells:
        outputs = [
            build_cell_summary_fn(
                cell_index=i,
                cell=nb.cells[i],
                status="skipped",
                max_output_chars=int(req.get("maxOutputChars", 12_000)),
                duration_ms=0,
                include_raw=bool(
                    req.get("save", False) or req.get("includeRawOutputs", False)
                ),
            )
            for i in target_code_cells
        ]
        cap_raw_outputs_fn(outputs)
        response = {
            "success": True,
            "executedCells": [],
            "durationMs": int((time.time() - started) * 1000),
            "outputs": outputs,
        }
        if req_id is not None:
            response["id"] = req_id
        return response

    timeout_s = timeout_seconds_fn(req.get("timeoutMs", 120_000))
    try:
        client.timeout = timeout_s
    except Exception as exc:
        report_warning("setting kernel timeout", exc)
    cell_durations_ms: Dict[int, int] = {}
    try:
        for idx in executable_cells:
            cell = nb.cells[idx]
            cell_start = time.monotonic()
            client.execute_cell(cell, idx)
            cell_durations_ms[idx] = int((time.monotonic() - cell_start) * 1000)
    except Exception as exc:
        failing_cell_index = getattr(exc, "cell_index", None)
        if not isinstance(failing_cell_index, int) or failing_cell_index < 0:
            msg = str(exc)
            for idx in target_code_cells:
                cell = nb.cells[idx]
                src = cell.get("source", "")
                if isinstance(src, list):
                    src = "".join(src)
                stripped = src.strip() if isinstance(src, str) else ""
                if stripped and stripped in msg:
                    failing_cell_index = idx
                    break
            else:
                failing_cell_index = target_code_cells[0] if target_code_cells else -1
        response = error_response_fn(
            req,
            started,
            "CellExecutionError",
            type(exc).__name__,
            str(exc),
            failing_cell_index,
            traceback.format_exception(exc),
            request_id=req_id,
        )
        if type(exc).__name__ in ("DeadKernelError", "KernelRestartRequired"):
            kill_kernel_process_group_fn(client)
            teardown_client_fn(client)
            raise KernelBroken("kernel died during execution") from exc
        if type(exc).__name__ == "CellTimeoutError":
            kill_kernel_process_group_fn(client)
            teardown_client_fn(client)
            raise KernelBroken("kernel stopped after a cell timeout") from exc
        return response

    outputs: List[Dict[str, Any]] = []
    for i in cell_indexes:
        cell = nb.cells[i]
        if cell.get("cell_type") != "code":
            continue
        outputs.append(
            build_cell_summary_fn(
                cell_index=i,
                cell=cell,
                status="skipped" if i in skipped_cells else "ok",
                max_output_chars=int(req.get("maxOutputChars", 12_000)),
                duration_ms=0 if i in skipped_cells else cell_durations_ms.get(i, 0),
                include_raw=bool(
                    req.get("save", False) or req.get("includeRawOutputs", False)
                ),
            )
        )

    cap_raw_outputs_fn(outputs)
    response = {
        "success": True,
        "executedCells": executable_cells,
        "durationMs": int((time.time() - started) * 1000),
        "outputs": outputs,
    }
    if req_id is not None:
        response["id"] = req_id
    return response
