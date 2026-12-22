from typing import Any, Dict, List

from .protocol import MAX_REQUEST_INT, is_int


def require_positive_int(req: Dict[str, Any], field: str) -> None:
    if field not in req:
        return
    value = req[field]
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{field} must be a positive integer, got {value!r}")
    if value > MAX_REQUEST_INT:
        raise ValueError(
            f"{field} must be a positive integer no greater than {MAX_REQUEST_INT}, got {value!r}"
        )


def validate_request(
    req: Dict[str, Any], *, require_positive_int_fn: Any = require_positive_int
) -> None:
    if not isinstance(req, dict):
        raise ValueError("request must be a JSON object")
    required = {"filePath", "mode"}
    missing = required - req.keys()
    if missing:
        raise ValueError(f"missing required fields: {sorted(missing)}")
    if not isinstance(req["filePath"], str) or not req["filePath"]:
        raise ValueError("filePath must be a non-empty string")
    if req["mode"] not in {"cell", "range", "all", "from", "env", "serve", "runtime"}:
        raise ValueError(f"invalid mode: {req['mode']!r}")
    if req["mode"] == "runtime":
        runtime = req.get("runtime")
        actions = {
            "variables",
            "eval",
            "state",
            "profile",
            "watch",
            "history",
            "debug",
            "status",
        }
        if not isinstance(runtime, dict) or runtime.get("action") not in actions:
            raise ValueError("mode='runtime' requires runtime.action")
        if runtime["action"] == "eval" and (
            not isinstance(runtime.get("code"), str) or not runtime["code"].strip()
        ):
            raise ValueError("runtime eval requires non-empty code")
        if runtime["action"] == "watch" and (
            not isinstance(runtime.get("expression"), str)
            or not runtime["expression"].strip()
        ):
            raise ValueError("runtime watch requires expression")
        require_positive_int_fn(runtime, "limit")
        if runtime.get("limit", 1) > 200:
            raise ValueError("limit must be at most 200")
        if "name" in runtime and not isinstance(runtime["name"], str):
            raise ValueError("name must be a string")
        for field in ("cellIndex", "start", "end", "frameId", "variablesReference"):
            if field in runtime and (not is_int(runtime[field]) or runtime[field] < 0):
                raise ValueError(f"{field} must be a non-negative integer")
        if runtime["action"] == "debug":
            operation = runtime.get("operation")
            if operation not in {
                "postmortem",
                "start",
                "stop",
                "status",
                "breakpoints",
                "stack",
                "variables",
                "next",
                "stepIn",
                "stepOut",
                "continue",
            }:
                raise ValueError("invalid debug operation")
            if operation in {"start", "breakpoints"} and "cellIndex" not in runtime:
                raise ValueError("debug operation requires cellIndex")
            lines = runtime.get("lines", [])
            if (
                not isinstance(lines, list)
                or len(lines) > 200
                or any(not is_int(line) or line < 1 for line in lines)
            ):
                raise ValueError("lines must contain at most 200 positive integers")
    request_id = req.get("id")
    if (
        isinstance(request_id, int)
        and not isinstance(request_id, bool)
        and abs(request_id) > MAX_REQUEST_INT
    ):
        raise ValueError(
            f"id must be an integer no greater than {MAX_REQUEST_INT} in absolute value"
        )
    require_positive_int_fn(req, "timeoutMs")
    require_positive_int_fn(req, "maxOutputChars")


def select_cell_indexes(
    req: Dict[str, Any], total: int, *, is_int_fn: Any = is_int
) -> List[int]:
    mode = req["mode"]
    if total <= 0:
        if mode == "all":
            return []
        raise ValueError("notebook has no cells")
    if mode == "all":
        return list(range(total))
    if mode == "cell":
        idx = req.get("cellIndex")
        if not is_int_fn(idx):
            raise ValueError("mode='cell' requires integer cellIndex")
        if idx < 0 or idx >= total:
            raise ValueError(
                f"cellIndex {idx} out of range (notebook has {total} cells)"
            )
        return [idx]
    if mode == "range":
        start = req.get("start")
        end = req.get("end")
        if not is_int_fn(start) or not is_int_fn(end):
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
        if not is_int_fn(idx):
            raise ValueError("mode='from' requires integer cellIndex")
        if idx < 0 or idx >= total:
            raise ValueError(
                f"cellIndex {idx} out of range (notebook has {total} cells)"
            )
        return list(range(idx, total))
    raise ValueError(f"unsupported mode: {mode!r}")
