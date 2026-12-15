"""Real notebook runner for the opencode-ipynb plugin.

Reads a JSON request from stdin and writes a JSON response to stdout. Modes:

- ``cell`` / ``range`` / ``all`` / ``from``: execute notebook cells via
  ``nbformat`` + ``nbclient.NotebookClient`` and return a per-cell summary.
- ``env``: read the notebook's kernelspec / language_info, dump the
  current Python interpreter version + executable + platform, and run
  ``pip freeze --local``. Does NOT require nbformat / nbclient.
- ``serve`` (warm-kernel mode): enter a long-lived loop. The first
  request carries ``filePath`` (and optional ``kernel`` / ``timeoutMs``);
  subsequent requests are normal ``cell`` / ``all`` / ``range`` / ``from``
  / ``env`` requests. Each request has an integer ``id``; the response
  echoes the same ``id``. The request ``{"id": N, "mode": "shutdown"}``
  triggers a clean kernel teardown and exit 0.

The plugin does NOT install Python dependencies. The wrapper (TypeScript)
verifies the interpreter and the four required deps before spawning this
script for the execution modes; if anything is missing it returns a clear
error without ever calling us. We re-check here defensively so a wrong
venv still produces a structured error instead of a traceback.
"""

from __future__ import annotations

MAX_ERROR_TEXT = 8_000
MAX_RAW_OUTPUT_BYTES = 32 * 1024 * 1024
MAX_RAW_OUTPUT_TOTAL_BYTES = 48 * 1024 * 1024
MAX_SUMMARY_DISPLAY_ITEMS = 50
MAX_SUMMARY_ERRORS = 20
OUTPUT_TRUNCATION_SUFFIX = "\n... (truncated, use maxOutputChars to increase)"

import json
import math
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import queue
import threading
import time
import traceback
from typing import Any, Dict, Iterable, List, Optional, TypeGuard


PROBE_DEPS = ("nbformat", "nbclient", "jupyter_client", "ipykernel")

# Windows redirected stdio often uses the locale code page; requests and
# responses are UTF-8 JSON, so force it explicitly.
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="strict")
    except Exception:
        pass


def _is_int(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool)


def _read_first_request() -> Dict[str, Any]:
    """Read the first line of stdin. Used by the main dispatcher to decide
    between one-shot and serve mode without consuming the rest of stdin.
    A pretty-printed one-shot request is accepted by reading the remaining
    lines after the first line fails to parse standalone.
    """
    line = sys.stdin.readline()
    if not line:
        raise ValueError("empty stdin; expected JSON request")
    stripped = line.strip()
    if not stripped:
        raise ValueError("empty first line; expected JSON request")
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        rest = sys.stdin.read()
        combined = (line + rest).strip()
        if not combined:
            raise ValueError("empty stdin; expected JSON request")
        return json.loads(combined)


def _read_request_line() -> Dict[str, Any]:
    """Read a single JSON line from stdin (used by the serve loop)."""
    line = sys.stdin.readline()
    if not line:
        raise EOFError("stdin closed")
    line = line.strip()
    if not line:
        raise ValueError("empty request line")
    return json.loads(line)


def _write_response(response: Dict[str, Any], nonce: Optional[str] = None) -> None:
    if nonce is not None:
        response["nonce"] = nonce
    sys.stdout.write(json.dumps(response))
    sys.stdout.write("\n")
    sys.stdout.flush()


def _read_notebook_raw(file_path: str) -> Dict[str, Any]:
    """Read the notebook JSON without going through nbformat. Used by the
    ``env`` mode which does not need to validate cells or imports.
    """
    with open(file_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError("notebook root must be a JSON object")
    return data


PIP_FREEZE_CODE = (
    "import sys; "
    "sys.path[:] = [p for p in sys.path if p not in ('', '.')]; "
    "from pip._internal.cli.main import main; "
    "raise SystemExit(main(['freeze', '--local']))"
)


def _run_pip_freeze(python_executable: str, timeout_s: int = 30) -> List[str]:
    """Run ``pip freeze --local`` without importing project files.

    ``python -m pip`` puts the current directory first on sys.path, so a
    repository-supplied ``pip.py`` would execute during a read-only report.
    Use ``-c`` plus explicit sys.path sanitation instead of ``-m``: this
    keeps user-site pip available (unlike ``-I``) while removing the cwd
    entries before pip is imported. ``-E`` drops PYTHONPATH/PYTHONHOME.
    """
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONHOME", None)
    try:
        with tempfile.TemporaryDirectory(prefix="opencode-ipynb-pip-") as private_cwd:
            raw = subprocess.check_output(
                [python_executable, "-E", "-c", PIP_FREEZE_CODE],
                cwd=private_cwd,
                env=env,
                stderr=subprocess.PIPE,
                timeout=timeout_s,
            )
    except subprocess.CalledProcessError:
        # A venv created with --without-pip (or a bare interpreter) can still
        # run notebooks; the package list is diagnostic, so report it as empty
        # instead of failing the whole env report.
        return []
    text = raw.decode("utf-8", errors="replace")
    return [line.strip() for line in text.splitlines() if line.strip()]


def _teardown_client(client: Any) -> None:
    """Release whatever the installed nbclient version exposes."""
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
            except Exception:
                pass


def _kernel_pid(client: Any) -> Optional[int]:
    km = getattr(client, "km", None)
    provisioner = getattr(km, "provisioner", None)
    pid = getattr(provisioner, "pid", None)
    if not isinstance(pid, int):
        pid = getattr(km, "kernel_pid", None)
    return pid if isinstance(pid, int) and pid > 0 else None


def _descendant_pids(root_pid: int) -> List[int]:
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
            except (OSError, ValueError, IndexError):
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
        except Exception:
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


def _become_subreaper() -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(36, 1, 0, 0, 0)
    except Exception:
        pass


def _kill_kernel_process_group(client: Any, kernel_pid: Optional[int] = None) -> None:
    """Kill the kernel and every process it started.

    Jupyter starts the kernel in its own session, so killing the helper's
    process group is not enough. Descendants that call setsid() leave even
    the kernel's group, so walk the process tree and kill those PIDs too.
    ``kernel_pid`` keeps the identity available after nbclient has cleared
    ``client.km`` during its context-manager cleanup.
    """
    pid = kernel_pid if kernel_pid is not None else _kernel_pid(client)
    if pid is None:
        return
    kill_signal = getattr(signal, "SIGKILL", signal.SIGTERM)
    descendants = list(_descendant_pids(pid))
    helper_pid = os.getpid()
    if helper_pid != pid:
        extra = [
            child
            for child in _descendant_pids(helper_pid)
            if child != helper_pid and child != pid and child not in descendants
        ]
        descendants.extend(extra)
    for child in reversed(descendants):
        try:
            os.kill(child, kill_signal)
        except Exception:
            pass
    try:
        if hasattr(os, "killpg") and hasattr(os, "getpgid"):
            os.killpg(os.getpgid(pid), kill_signal)
        else:
            os.kill(pid, kill_signal)
    except ProcessLookupError:
        pass
    except Exception:
        try:
            os.kill(pid, kill_signal)
        except Exception:
            pass


_ACTIVE_CLIENT: Any = None
_STDIN_CLOSED = threading.Event()


def _handle_sigterm(signum: int, frame: Any) -> None:
    """Best-effort cleanup when the wrapper aborts a one-shot/serve run."""
    try:
        if _ACTIVE_CLIENT is not None:
            _kill_kernel_process_group(_ACTIVE_CLIENT)
    finally:
        os._exit(143)


signal.signal(signal.SIGTERM, _handle_sigterm)


def _kernel_env(req: Dict[str, Any]) -> Dict[str, str]:
    """Environment for the notebook kernel only.

    The helper process itself runs with PYTHONPATH/PYTHONHOME removed so a
    project cannot shadow stdlib imports. The original values are carried in
    the request and restored for the kernel, where user code is expected to
    run with the environment the user configured.
    """
    env = {key: value for key, value in os.environ.items()}
    extra = req.get("kernelEnv")
    if isinstance(extra, dict):
        for key, value in extra.items():
            if isinstance(key, str) and isinstance(value, str):
                env[key] = value
    return env


def _build_env_report(
    file_path: str,
    started: float,
) -> Dict[str, Any]:
    """Build the env report for the ``env`` mode. Returns a response dict
    in the standard shape (may be a success or error response).
    """
    try:
        nb = _read_notebook_raw(file_path)
    except FileNotFoundError:
        return _error_response(
            None,
            started,
            "PythonRunnerError",
            "FileNotFoundError",
            f"Notebook not found: {file_path}",
            -1,
        )
    except json.JSONDecodeError as exc:
        return _error_response(
            None,
            started,
            "PythonRunnerError",
            "JSONDecodeError",
            f"Notebook is not valid JSON ({file_path}): {exc.msg} at line {exc.lineno} col {exc.colno}",
            -1,
        )
    except Exception as exc:
        return _error_response(
            None,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            f"Failed to read notebook {file_path}: {exc}",
            -1,
            traceback.format_exception(exc),
        )

    kernel_display_name: Optional[str] = None
    kernel_name: Optional[str] = None
    language: Optional[str] = None
    metadata = nb.get("metadata") or {}
    if isinstance(metadata, dict):
        ks = metadata.get("kernelspec") or {}
        if isinstance(ks, dict):
            dn = ks.get("display_name")
            if isinstance(dn, str):
                kernel_display_name = dn
            kn = ks.get("name")
            if isinstance(kn, str):
                kernel_name = kn
        li = metadata.get("language_info") or {}
        if isinstance(li, dict):
            ln = li.get("name")
            if isinstance(ln, str):
                language = ln

    python_executable = sys.executable
    try:
        pip_freeze = _run_pip_freeze(python_executable)
    except subprocess.TimeoutExpired as exc:
        return _error_response(
            None,
            started,
            "PythonRunnerError",
            "TimeoutExpired",
            f"`pip freeze --local` timed out after {exc.timeout}s",
            -1,
        )
    except Exception as exc:
        return _error_response(
            None,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            f"Failed to run `pip freeze --local`: {exc}",
            -1,
            traceback.format_exception(exc),
        )

    return {
        "success": True,
        "executedCells": [],
        "durationMs": int((time.time() - started) * 1000),
        "outputs": [],
        "env": {
            "kernelDisplayName": kernel_display_name,
            "kernelName": kernel_name,
            "language": language,
            "pythonVersion": sys.version.split()[0],
            "pythonExecutable": python_executable,
            "platform": sys.platform,
            "pipFreeze": pip_freeze,
        },
    }


def _require_positive_int(req: Dict[str, Any], field: str) -> None:
    if field not in req:
        return
    value = req[field]
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{field} must be a positive integer, got {value!r}")


def _validate_request(req: Dict[str, Any]) -> None:
    if not isinstance(req, dict):
        raise ValueError("request must be a JSON object")
    required = {"filePath", "mode"}
    missing = required - req.keys()
    if missing:
        raise ValueError(f"missing required fields: {sorted(missing)}")
    if not isinstance(req["filePath"], str) or not req["filePath"]:
        raise ValueError("filePath must be a non-empty string")
    if req["mode"] not in {"cell", "range", "all", "from", "env", "serve"}:
        raise ValueError(f"invalid mode: {req['mode']!r}")
    _require_positive_int(req, "timeoutMs")
    _require_positive_int(req, "maxOutputChars")


def _select_cell_indexes(req: Dict[str, Any], total: int) -> List[int]:
    """Return the cell indexes (across the WHOLE notebook) the caller wants to run."""
    mode = req["mode"]
    if total <= 0:
        if mode == "all":
            return []
        raise ValueError("notebook has no cells")
    if mode == "all":
        return list(range(total))
    if mode == "cell":
        idx = req.get("cellIndex")
        if not _is_int(idx):
            raise ValueError("mode='cell' requires integer cellIndex")
        if idx < 0 or idx >= total:
            raise ValueError(
                f"cellIndex {idx} out of range (notebook has {total} cells)"
            )
        return [idx]
    if mode == "range":
        start = req.get("start")
        end = req.get("end")
        if not _is_int(start) or not _is_int(end):
            raise ValueError("mode='range' requires integer start and end")
        if start < 0 or end < 0 or start > end:
            raise ValueError(f"invalid range start={start} end={end}")
        if start >= total:
            raise ValueError(
                f"range start {start} out of range (notebook has {total} cells)"
            )
        return list(range(start, min(end, total - 1) + 1))
    if mode == "from":
        idx = req.get("cellIndex")
        if not _is_int(idx):
            raise ValueError("mode='from' requires integer cellIndex")
        if idx < 0 or idx >= total:
            raise ValueError(
                f"cellIndex {idx} out of range (notebook has {total} cells)"
            )
        return list(range(idx, total))
    raise ValueError(f"unsupported mode: {mode!r}")


def _summarize_output(out: Dict[str, Any]) -> Dict[str, Any]:
    """Translate one Jupyter output into the plugin's CellExecutionSummary shape."""
    ot = out.get("output_type")
    summary: Dict[str, Any] = {}
    if ot == "stream":
        name = out.get("name") or "stdout"
        text = out.get("text")
        if isinstance(text, list):
            text = "".join(str(t) for t in text)
        if name == "stderr":
            summary["stderr"] = str(text or "")
        else:
            summary["stdout"] = str(text or "")
        return summary
    if ot == "error":
        ename = str(out.get("ename") or "Error")
        evalue = str(out.get("evalue") or "")
        tb = out.get("traceback")
        if not isinstance(tb, list):
            tb = []
        summary.setdefault("errors", []).append(
            {"ename": ename, "evalue": evalue, "traceback": [str(t) for t in tb]}
        )
        return summary
    if ot in ("execute_result", "display_data"):
        data = out.get("data") or {}
        if isinstance(data, dict):
            if "text/plain" in data:
                plain = data["text/plain"]
                if isinstance(plain, list):
                    plain = "".join(str(t) for t in plain)
                summary["resultPreview"] = str(plain)
            for mime, value in data.items():
                if mime.startswith("image/"):
                    if isinstance(value, str):
                        size_bytes = max(0, (len(value) * 3) // 4)
                    else:
                        size_bytes = 0
                    summary.setdefault("displayData", []).append(
                        {"mime": mime, "sizeBytes": size_bytes}
                    )
    return summary


def _append_bounded(existing: str, addition: str, limit: int) -> str:
    combined = existing + addition
    if len(combined) <= limit:
        return combined
    keep = max(0, limit - len(OUTPUT_TRUNCATION_SUFFIX))
    return combined[:keep] + OUTPUT_TRUNCATION_SUFFIX


def _merge_summaries(
    target: Dict[str, Any],
    addition: Dict[str, Any],
    max_output_chars: Optional[int] = None,
) -> None:
    """Merge a per-output summary into the per-cell accumulator."""
    for key, value in addition.items():
        if key in ("stdout", "stderr", "resultPreview"):
            combined = (target.get(key, "") or "") + (value or "")
            if max_output_chars is not None:
                combined = _append_bounded("", combined, max_output_chars)
            target[key] = combined
        elif key == "displayData":
            target.setdefault("displayData", []).extend(value)
            if len(target["displayData"]) > MAX_SUMMARY_DISPLAY_ITEMS:
                target["displayData"] = target["displayData"][
                    -MAX_SUMMARY_DISPLAY_ITEMS:
                ]
        elif key == "errors":
            target.setdefault("errors", []).extend(value)
            if len(target["errors"]) > MAX_SUMMARY_ERRORS:
                target["errors"] = target["errors"][-MAX_SUMMARY_ERRORS:]


def _json_size(value: Any) -> int:
    try:
        return len(json.dumps(value).encode("utf-8"))
    except Exception:
        return MAX_RAW_OUTPUT_TOTAL_BYTES + 1


def _build_cell_summary(
    cell_index: int,
    cell: Dict[str, Any],
    status: str,
    max_output_chars: int,
    duration_ms: int,
    include_raw: bool = False,
) -> Dict[str, Any]:
    summary: Dict[str, Any] = {
        "cellIndex": cell_index,
        "status": status,
        "durationMs": duration_ms,
    }
    raw_outputs = [] if status == "skipped" else list(cell.get("outputs", []) or [])
    if "execution_count" in cell and status != "skipped":
        ec = cell.get("execution_count")
        if ec is not None:
            summary["executionCount"] = int(ec)
    if raw_outputs and include_raw:
        if _json_size(raw_outputs) <= MAX_RAW_OUTPUT_BYTES:
            summary["rawOutputs"] = raw_outputs
        else:
            summary["rawOutputsOmitted"] = True
    for out in raw_outputs:
        addition = _summarize_output(out)
        _merge_summaries(summary, addition, max_output_chars)
    if "errors" in summary and summary["errors"]:
        summary["status"] = "error"
    for err in summary.get("errors") or []:
        for key in ("ename", "evalue"):
            value = str(err.get(key) or "")
            if len(value) > MAX_ERROR_TEXT:
                err[key] = value[:MAX_ERROR_TEXT] + "\n... (truncated)"
            else:
                err[key] = value
        tb = [str(line) for line in (err.get("traceback") or [])]
        joined = "\n".join(tb)
        if len(joined) > MAX_ERROR_TEXT:
            err["traceback"] = [joined[:MAX_ERROR_TEXT] + "\n... (truncated)"]
        else:
            err["traceback"] = tb
    return summary


def _error_response(
    req: Optional[Dict[str, Any]],
    started: float,
    kind: str,
    ename: str,
    evalue: str,
    cell_index: int,
    traceback_lines: Optional[Iterable[str]] = None,
    request_id: Optional[int] = None,
) -> Dict[str, Any]:
    response: Dict[str, Any] = {
        "success": False,
        "executedCells": [],
        "durationMs": int((time.time() - started) * 1000),
        "saved": False,
        "outputs": [],
        "error": {
            "kind": kind,
            "cellIndex": cell_index,
            "ename": str(ename)[:MAX_ERROR_TEXT],
            "evalue": str(evalue)[:MAX_ERROR_TEXT],
            "traceback": [
                line[:MAX_ERROR_TEXT] for line in list(traceback_lines or [])[:200]
            ],
        },
    }
    if _is_int(request_id):
        response["id"] = request_id
    return response


def _resolve_kernel_name(req: Dict[str, Any], nb: Any) -> Optional[str]:
    kernel = req.get("kernel")
    if kernel:
        return kernel
    if nb is not None and hasattr(nb, "metadata"):
        ks = nb.metadata.get("kernelspec") or {}
        if isinstance(ks, dict):
            kn = ks.get("name")
            if isinstance(kn, str):
                return kn
    return None


def _cap_raw_outputs(outputs: List[Dict[str, Any]]) -> None:
    remaining = MAX_RAW_OUTPUT_TOTAL_BYTES
    for summary in outputs:
        raw = summary.get("rawOutputs")
        if raw is None:
            continue
        size = _json_size(raw)
        if size > remaining:
            summary.pop("rawOutputs", None)
            summary["rawOutputsOmitted"] = True
        else:
            remaining -= size


def _cell_skip_reason(cell: Dict[str, Any]) -> Optional[str]:
    source = cell.get("source", "")
    if isinstance(source, list):
        source = "".join(str(part) for part in source)
    if not isinstance(source, str) or not source.strip():
        return "empty"
    tags = (cell.get("metadata") or {}).get("tags") or []
    if isinstance(tags, list) and "skip-execution" in tags:
        return "skip-execution"
    return None


def _timeout_seconds(timeout_ms: Any) -> int:
    try:
        milliseconds = int(timeout_ms)
    except (TypeError, ValueError):
        milliseconds = 120_000
    return max(1, math.ceil(max(1, milliseconds) / 1000))


def _run_nbclient(
    req: Dict[str, Any],
    nb: Any,
    file_path: str,
    started: float,
) -> Dict[str, Any]:
    """Run the request through nbclient. Shared by the one-shot path and
    the serve path. The notebook object is mutated in place (outputs are
    populated); the caller decides whether to save the result.

    ``nb`` may be either an ``nbformat.NotebookNode`` (one-shot) or the
    cached one held by the serve loop. Both expose ``.cells`` /
    ``.metadata`` and accept ``NotebookClient``'s constructor.
    """
    from nbclient import NotebookClient  # type: ignore

    try:
        cell_indexes = _select_cell_indexes(req, len(nb.cells))
    except Exception as exc:
        return _error_response(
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
        reason = _cell_skip_reason(cell)
        if reason is None:
            executable_cells.append(i)
        else:
            skipped_cells[i] = reason

    timeout_ms = req.get("timeoutMs", 120_000)
    timeout_s = _timeout_seconds(timeout_ms)
    total_budget_s = max(0.001, float(timeout_ms) / 1000) * 3 + 5
    deadline = time.monotonic() + total_budget_s
    kernel_name = _resolve_kernel_name(req, nb) or "python3"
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
            # nbclient 0.11's `execute(cells=...)` accidentally leaks the kwarg
            # into the kernel subprocess Popen call. Execute the selected cells
            # explicitly so mode=cell/range/from never runs cells outside the
            # requested slice.
            global _ACTIVE_CLIENT
            _ACTIVE_CLIENT = client
            kernel_pid: Optional[int] = None
            with client.setup_kernel(env=_kernel_env(req)):
                kernel_pid = _kernel_pid(client)
                try:
                    for idx in executable_cells:
                        if time.monotonic() > deadline:
                            _kill_kernel_process_group(client, kernel_pid)
                            return _error_response(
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
                    _kill_kernel_process_group(client, kernel_pid)
                except Exception:
                    # Kill descendants while the kernel is still alive: after
                    # nbclient's cleanup they are reparented and the walk misses
                    # detached (setsid) children.
                    _kill_kernel_process_group(client, kernel_pid)
                    raise
        except Exception as exc:
            _kill_kernel_process_group(client)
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
            return _error_response(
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
            _build_cell_summary(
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

    _cap_raw_outputs(outputs)
    return {
        "success": True,
        "executedCells": executable_cells,
        "durationMs": int((time.time() - started) * 1000),
        "saved": False,
        "outputs": outputs,
    }


class KernelBroken(Exception):
    """Raised when a timed-out cell requires a fresh kernel."""


def _run_serve_request(
    req: Dict[str, Any],
    client: Any,
    nb: Any,
    file_path: str,
) -> Dict[str, Any]:
    """Process one request inside the serve loop, using the already-warm
    kernel. Errors are returned to the caller but the kernel is kept alive.
    """
    started = time.time()
    req_id_value = req.get("id")
    req_id = req_id_value if _is_int(req_id_value) else None

    # Validate the request up front so the caller gets a structured error
    # (not a traceback) on malformed input. The serve loop already knows
    # the filePath (from the init), so we inject it when the request
    # omits it — keep the wire format terse for the hot path.
    if "filePath" not in req and isinstance(file_path, str):
        req["filePath"] = file_path
    requested_path = req.get("filePath")
    if (
        isinstance(requested_path, str)
        and isinstance(file_path, str)
        and os.path.realpath(requested_path) != os.path.realpath(file_path)
    ):
        # One serve process owns one kernel for one notebook. Executing a
        # different notebook would silently run against the init document.
        return _error_response(
            req,
            started,
            "PythonRunnerError",
            "NotebookMismatch",
            f"request names {requested_path}, but this kernel serves {file_path}",
            -1,
            request_id=req_id,
        )
    try:
        _validate_request(req)
    except Exception as exc:
        return _error_response(
            req,
            started,
            "PythonRunnerError",
            type(exc).__name__,
            str(exc),
            -1,
            request_id=req_id,
        )

    if req.get("mode") == "env":
        response = _build_env_report(req.get("filePath", file_path), started)
        if req_id is not None:
            response["id"] = req_id
        return response

    # A warm kernel keeps Python state, but the notebook source must follow
    # edits on disk. Reload the cells before every request; the kernel client
    # keeps its process and namespace, while the NotebookNode is refreshed.
    try:
        import nbformat  # type: ignore

        fresh = nbformat.read(file_path, as_version=4)
        nb.cells = fresh.cells
        nb.metadata = fresh.metadata
    except Exception as exc:
        return _error_response(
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
        return _error_response(
            req,
            started,
            "PythonRunnerError",
            "InvalidRequest",
            "mode='serve' is only valid as the first request of a session",
            -1,
            request_id=req_id,
        )

    try:
        cell_indexes = _select_cell_indexes(req, len(nb.cells))
    except Exception as exc:
        return _error_response(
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
        reason = _cell_skip_reason(cell)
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
            _build_cell_summary(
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
        _cap_raw_outputs(outputs)
        response = {
            "success": True,
            "executedCells": [],
            "durationMs": int((time.time() - started) * 1000),
            "outputs": outputs,
        }
        if req_id is not None:
            response["id"] = req_id
        return response

    # nbclient's timeout is per cell; the caller's budget covers the whole
    # request, so the request-level wall clock lives in the TypeScript layer
    # (KernelManager arms it when the payload is written). Giving each cell the
    # full budget here only bounds a runaway single cell.
    timeout_s = _timeout_seconds(req.get("timeoutMs", 120_000))
    try:
        client.timeout = timeout_s
    except Exception:
        pass
    # Per-cell durations: capture start/end around each `execute_cell` call so
    # the `cell_duration_ms` field reflects what actually happened, not the
    # batch total attributed to the first cell.
    cell_durations_ms: Dict[int, int] = {}
    try:
        # Run each target cell through the existing kernel via execute_cell.
        # We pass the kernel client explicitly so the kernel stays warm.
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
                if src and src.strip() in msg:
                    failing_cell_index = idx
                    break
            else:
                failing_cell_index = target_code_cells[0] if target_code_cells else -1
        response = _error_response(
            req,
            started,
            "CellExecutionError",
            type(exc).__name__,
            str(exc),
            failing_cell_index,
            traceback.format_exception(exc),
            request_id=req_id,
        )
        # A kernel that died under nbclient leaves the client bound to a dead
        # process; tear it down so the next request starts a fresh kernel
        # instead of failing until an explicit restart.
        if type(exc).__name__ in ("DeadKernelError", "KernelRestartRequired"):
            _kill_kernel_process_group(client)
            _teardown_client(client)
            raise KernelBroken("kernel died during execution") from exc
        if type(exc).__name__ == "CellTimeoutError":
            # nbclient leaves the cell running. Kill the kernel and its
            # descendants so the next request starts clean instead of
            # queueing behind a runaway cell.
            _kill_kernel_process_group(client)
            _teardown_client(client)
            raise KernelBroken("kernel stopped after a cell timeout") from exc
        return response

    outputs: List[Dict[str, Any]] = []
    for i in cell_indexes:
        cell = nb.cells[i]
        if cell.get("cell_type") != "code":
            continue
        outputs.append(
            _build_cell_summary(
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

    _cap_raw_outputs(outputs)
    response = {
        "success": True,
        "executedCells": executable_cells,
        "durationMs": int((time.time() - started) * 1000),
        "outputs": outputs,
    }
    if req_id is not None:
        response["id"] = req_id
    return response


def _start_request_reader(
    client: Any,
    preempt: threading.Event,
    cancelled: "set[int]",
) -> "queue.Queue[Optional[Dict[str, Any]]]":
    """Read requests on one thread so a queued shutdown can preempt a cell.

    The serve loop executes cells synchronously; if it also owned the read,
    a ``shutdown`` sent during a long cell would only be seen afterwards. The
    reader enqueues requests in order and, on ``shutdown`` (or EOF), kills the
    kernel group before delivering the sentinel so the in-flight cell raises.
    """
    requests: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()

    def stop_if_busy() -> None:
        if preempt.is_set():
            try:
                _kill_kernel_process_group(client)
            except Exception:
                pass

    def read() -> None:
        while True:
            try:
                line = sys.stdin.readline()
            except Exception:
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
                # Kill only if the loop is busy with a cell; the loop clears the
                # event the moment it starts waiting for the next request, so a
                # shutdown that is already queued ahead of finished work does
                # not tear down the kernel mid-run.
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
                        pass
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
        except Exception:
            pass
        client = _ACTIVE_CLIENT
        if client is not None:
            try:
                _kill_kernel_process_group(client)
            except Exception:
                pass
        os._exit(0)

    thread = threading.Thread(target=watch, name="parent-watchdog", daemon=True)
    thread.start()


def _serve_mode(init_req: Dict[str, Any]) -> int:
    """Warm-kernel loop. Initializes one kernel and serves NDJSON
    requests until ``{"mode": "shutdown"}`` or EOF on stdin.
    """
    file_path = init_req.get("filePath")
    if not isinstance(file_path, str) or not file_path:
        _write_response(
            _error_response(
                init_req,
                time.time(),
                "PythonRunnerError",
                "InvalidRequest",
                "mode='serve' requires filePath",
                -1,
            )
        )
        return 0

    timeout_s = _timeout_seconds(init_req.get("timeoutMs", 120_000))
    kernel_name = init_req.get("kernel")
    if not isinstance(kernel_name, str):
        kernel_name = None

    try:
        import nbformat  # type: ignore
        from nbclient import NotebookClient  # type: ignore
    except ImportError as exc:
        _write_response(
            _error_response(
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
        _write_response(
            _error_response(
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
        kernel_name = _resolve_kernel_name(init_req, nb) or "python3"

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
        # Start the kernel once for the whole serve loop. We deliberately do
        # NOT use ``setup_kernel`` (a context manager) because we want the
        # kernel to outlive the first request — subsequent requests reuse
        # the same kernel client via ``client.execute_cell``.
        global _ACTIVE_CLIENT
        _ACTIVE_CLIENT = client
        client.km = client.create_kernel_manager()
        client.start_new_kernel(env=_kernel_env(init_req))
        client.start_new_kernel_client()
    except Exception as exc:
        # A kernel may already be running even though the client failed.
        # Jupyter starts it in its own session, so the parent cannot reap it
        # from the helper's process group.
        try:
            _kill_kernel_process_group(client)
        except Exception:
            pass
        try:
            _teardown_client(client)
        except Exception:
            pass
        _ACTIVE_CLIENT = None
        _write_response(
            _error_response(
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
        "kernelPid": _kernel_pid(client),
        "kernelName": kernel_name,
        "durationMs": int((time.time() - started) * 1000),
    }
    if _is_int(init_req.get("id")):
        ready_response["id"] = init_req["id"]
    _write_response(ready_response)

    busy = threading.Event()
    cancelled: "set[int]" = set()
    incoming = _start_request_reader(client, busy, cancelled)
    requests_handled = 0
    try:
        while True:
            req = incoming.get()
            if req is None:
                break
            if "__invalid_json__" in req:
                _write_response(
                    _error_response(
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
                _write_response(
                    _error_response(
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
            if _is_int(req_id_value) and req_id_value in cancelled:
                cancelled.discard(req_id_value)
                continue
            request_nonce = req.get("nonce")
            if not isinstance(request_nonce, str):
                request_nonce = None

            busy.set()
            try:
                response = _run_serve_request(req, client, nb, file_path)
            except KernelBroken as exc:
                req_id_raw = req.get("id")
                req_id = req_id_raw if _is_int(req_id_raw) else None
                _write_response(
                    _error_response(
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
                req_id = req_id_raw if _is_int(req_id_raw) else None
                response = _error_response(
                    req,
                    time.time(),
                    "PythonRunnerError",
                    type(exc).__name__,
                    f"unexpected error in serve loop: {exc}",
                    -1,
                    traceback.format_exception(exc),
                    request_id=req_id,
                )

            cancelled_while_running = (
                _is_int(req_id_value) and req_id_value in cancelled
            )
            if _is_int(req_id_value):
                cancelled.discard(req_id_value)
            busy.clear()
            if not cancelled_while_running:
                _write_response(response, request_nonce)
                requests_handled += 1
    except KeyboardInterrupt:
        return 0
    finally:
        _kill_kernel_process_group(client)
        _teardown_client(client)
    return 0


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
        # _serve_mode handles validation itself so it can produce structured
        # errors that include the request id. Any exception falls through to
        # a single error response.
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
