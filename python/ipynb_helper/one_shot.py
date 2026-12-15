import os
import time
import traceback
from typing import Any, Dict, List, Optional

from .env import kernel_env
from .outputs import (
    build_cell_summary,
    cap_raw_outputs,
    cell_skip_reason,
    resolve_kernel_name,
    timeout_seconds,
)
from .processes import get_kernel_pid, kill_kernel_process_group
from .protocol import error_response
from .state import set_active_client
from .validation import select_cell_indexes


def run_nbclient(
    req: Dict[str, Any],
    nb: Any,
    file_path: str,
    started: float,
) -> Dict[str, Any]:
    from nbclient import NotebookClient  # type: ignore

    try:
        cell_indexes = select_cell_indexes(req, len(nb.cells))
    except Exception as exc:
        return error_response(
            req,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            str(exc),
            -1,
        )

    if not cell_indexes:
        return {
            "success": True,
            "executedCells": [],
            "durationMs": int((time.time() - started) * 1000),
            "saved": False,
            "outputs": [],
        }

    target_code_cells: List[int] = []
    executable_cells: List[int] = []
    skipped_cells: Dict[int, str] = {}
    for i in cell_indexes:
        cell = nb.cells[i]
        if cell.get("cell_type") != "code":
            continue
        target_code_cells.append(i)
        reason = cell_skip_reason(cell)
        if reason is None:
            executable_cells.append(i)
        else:
            skipped_cells[i] = reason

    timeout_ms = req.get("timeoutMs", 120_000)
    timeout_s = timeout_seconds(timeout_ms)
    total_budget_s = max(0.001, float(timeout_ms) / 1000) * 3 + 5
    deadline = time.monotonic() + total_budget_s
    kernel_name = resolve_kernel_name(req, nb) or "python3"
    durations_ms: Dict[int, int] = {}
    client: Any = None
    if executable_cells:
        try:
            client = NotebookClient(
                nb,
                timeout=timeout_s,
                kernel_name=kernel_name,
                resources={
                    "metadata": {
                        "path": os.path.dirname(os.path.abspath(file_path)) or "."
                    }
                },
            )

            set_active_client(client)
            kernel_pid: Optional[int] = None
            with client.setup_kernel(env=kernel_env(req)):
                kernel_pid = get_kernel_pid(client)
                try:
                    for idx in executable_cells:
                        if time.monotonic() > deadline:
                            kill_kernel_process_group(client, kernel_pid)
                            return error_response(
                                req,
                                started,
                                "CellExecutionError",
                                "CellTimeoutError",
                                "the one-shot request exceeded its total deadline",
                                idx,
                            )
                        cell_start = time.monotonic()
                        client.execute_cell(nb.cells[idx], idx)
                        durations_ms[idx] = int((time.monotonic() - cell_start) * 1000)
                    kill_kernel_process_group(client, kernel_pid)
                except Exception:
                    kill_kernel_process_group(client, kernel_pid)
                    raise
        except Exception as exc:
            kill_kernel_process_group(client)
            failing_cell_index = getattr(exc, "cell_index", None)
            if not isinstance(failing_cell_index, int) or failing_cell_index < 0:
                msg = str(exc)
                for idx in target_code_cells:
                    cell = nb.cells[idx]
                    src = cell.get("source", "")
                    if isinstance(src, list):
                        src = "".join(src)
                    if src and src.strip() in msg:
                        failing_cell_index = idx
                        break
                else:
                    failing_cell_index = (
                        target_code_cells[0] if target_code_cells else -1
                    )
            return error_response(
                req,
                started,
                "CellExecutionError",
                type(exc).__name__,
                str(exc),
                failing_cell_index,
                traceback.format_exception(exc),
            )
    outputs: List[Dict[str, Any]] = []
    for i in cell_indexes:
        cell = nb.cells[i]
        if cell.get("cell_type") != "code":
            continue
        skipped = i in skipped_cells
        outputs.append(
            build_cell_summary(
                cell_index=i,
                cell=cell,
                status="skipped" if skipped else "ok",
                max_output_chars=int(req.get("maxOutputChars", 12_000)),
                duration_ms=0 if skipped else durations_ms.get(i, 0),
                include_raw=bool(
                    req.get("save", False) or req.get("includeRawOutputs", False)
                ),
            )
        )

    cap_raw_outputs(outputs)
    return {
        "success": True,
        "executedCells": executable_cells,
        "durationMs": int((time.time() - started) * 1000),
        "saved": False,
        "outputs": outputs,
    }
