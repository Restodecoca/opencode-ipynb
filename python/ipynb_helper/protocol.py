import json
import sys
import time
from typing import Any, Dict, Iterable, Optional, TypeGuard

MAX_ERROR_TEXT = 8_000
MAX_REQUEST_INT = 9_007_199_254_740_991


def report_warning(scope: str, error: BaseException) -> None:
    sys.stderr.write(
        f"opencode-ipynb helper: {scope}: {type(error).__name__}: {error}\n"
    )
    sys.stderr.flush()


def is_int(value: Any) -> TypeGuard[int]:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and abs(value) <= MAX_REQUEST_INT
    )


def read_first_request() -> Dict[str, Any]:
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
            raise ValueError("empty stdin; expected JSON request") from None
        return json.loads(combined)


def read_request_line() -> Dict[str, Any]:
    line = sys.stdin.readline()
    if not line:
        raise EOFError("stdin closed")
    line = line.strip()
    if not line:
        raise ValueError("empty request line")
    return json.loads(line)


def write_response(response: Dict[str, Any], nonce: Optional[str] = None) -> None:
    if nonce is not None:
        response["nonce"] = nonce
    sys.stdout.write(json.dumps(response))
    sys.stdout.write("\n")
    sys.stdout.flush()


def error_response(
    req: Optional[Dict[str, Any]],
    started: float,
    kind: str,
    ename: str,
    evalue: str,
    cell_index: int,
    traceback_lines: Optional[Iterable[str]] = None,
    request_id: Optional[int] = None,
    *,
    is_int_fn: Any = is_int,
    max_error_text: int = MAX_ERROR_TEXT,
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
            "ename": str(ename)[:max_error_text],
            "evalue": str(evalue)[:max_error_text],
            "traceback": [
                line[:max_error_text] for line in list(traceback_lines or [])[:200]
            ],
        },
    }
    if is_int_fn(request_id):
        response["id"] = request_id
    return response
