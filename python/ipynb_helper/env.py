import json
import os
import subprocess
import sys
import tempfile
import time
import traceback
from typing import Any, Dict, List, Optional

from .protocol import error_response, report_warning


def read_notebook_raw(file_path: str) -> Dict[str, Any]:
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


def run_pip_freeze(
    python_executable: str, timeout_s: int = 30, *, code: str = PIP_FREEZE_CODE
) -> List[str]:
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONHOME", None)
    try:
        with tempfile.TemporaryDirectory(prefix="opencode-ipynb-pip-") as private_cwd:
            raw = subprocess.check_output(
                [python_executable, "-E", "-c", code],
                cwd=private_cwd,
                env=env,
                stderr=subprocess.PIPE,
                timeout=timeout_s,
            )
    except subprocess.CalledProcessError as exc:
        report_warning("running pip freeze", exc)
        return []
    text = raw.decode("utf-8", errors="replace")
    return [line.strip() for line in text.splitlines() if line.strip()]


def kernel_env(req: Dict[str, Any]) -> Dict[str, str]:
    env = {key: value for key, value in os.environ.items()}
    extra = req.get("kernelEnv")
    if isinstance(extra, dict):
        for key, value in extra.items():
            if isinstance(key, str) and isinstance(value, str):
                env[key] = value
    return env


def build_env_report(
    file_path: str,
    started: float,
    *,
    read_notebook_raw_fn: Any = read_notebook_raw,
    run_pip_freeze_fn: Any = run_pip_freeze,
    error_response_fn: Any = error_response,
) -> Dict[str, Any]:
    try:
        nb = read_notebook_raw_fn(file_path)
    except FileNotFoundError:
        return error_response_fn(
            None,
            started,
            "PythonRunnerError",
            "FileNotFoundError",
            f"Notebook not found: {file_path}",
            -1,
        )
    except json.JSONDecodeError as exc:
        return error_response_fn(
            None,
            started,
            "PythonRunnerError",
            "JSONDecodeError",
            f"Notebook is not valid JSON ({file_path}): {exc.msg} at line {exc.lineno} col {exc.colno}",
            -1,
        )
    except Exception as exc:
        return error_response_fn(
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
        pip_freeze = run_pip_freeze_fn(python_executable)
    except subprocess.TimeoutExpired as exc:
        return error_response_fn(
            None,
            started,
            "PythonRunnerError",
            "TimeoutExpired",
            f"`pip freeze --local` timed out after {exc.timeout}s",
            -1,
        )
    except Exception as exc:
        return error_response_fn(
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
