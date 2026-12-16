import json
import math
from typing import Any, Dict, List, Optional

from .protocol import MAX_ERROR_TEXT, MAX_REQUEST_INT, report_warning

MAX_RAW_OUTPUT_BYTES = 32 * 1024 * 1024
MAX_RAW_OUTPUT_TOTAL_BYTES = 48 * 1024 * 1024
MAX_SUMMARY_DISPLAY_ITEMS = 50
MAX_SUMMARY_ERRORS = 20
OUTPUT_TRUNCATION_SUFFIX = "\n... (truncated, use maxOutputChars to increase)"


def summarize_output(out: Dict[str, Any]) -> Dict[str, Any]:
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


def append_bounded(
    existing: str,
    addition: str,
    limit: int,
    *,
    suffix: str = OUTPUT_TRUNCATION_SUFFIX,
) -> str:
    combined = existing + addition
    if len(combined) <= limit:
        return combined
    keep = max(0, limit - len(suffix))
    return combined[:keep] + suffix


def merge_summaries(
    target: Dict[str, Any],
    addition: Dict[str, Any],
    max_output_chars: Optional[int] = None,
    *,
    append_bounded_fn: Any = append_bounded,
    display_limit: int = MAX_SUMMARY_DISPLAY_ITEMS,
    error_limit: int = MAX_SUMMARY_ERRORS,
) -> None:
    for key, value in addition.items():
        if key in ("stdout", "stderr", "resultPreview"):
            combined = (target.get(key, "") or "") + (value or "")
            if max_output_chars is not None:
                combined = append_bounded_fn("", combined, max_output_chars)
            target[key] = combined
        elif key == "displayData":
            target.setdefault("displayData", []).extend(value)
            if len(target["displayData"]) > display_limit:
                target["displayData"] = target["displayData"][-display_limit:]
        elif key == "errors":
            target.setdefault("errors", []).extend(value)
            if len(target["errors"]) > error_limit:
                target["errors"] = target["errors"][-error_limit:]


def json_size(
    value: Any, *, fallback_size: int = MAX_RAW_OUTPUT_TOTAL_BYTES + 1
) -> int:
    try:
        return len(json.dumps(value).encode("utf-8"))
    except Exception as exc:
        report_warning("measuring output size", exc)
        return fallback_size


def build_cell_summary(
    cell_index: int,
    cell: Dict[str, Any],
    status: str,
    max_output_chars: int,
    duration_ms: int,
    include_raw: bool = False,
    *,
    summarize_output_fn: Any = summarize_output,
    merge_summaries_fn: Any = merge_summaries,
    json_size_fn: Any = json_size,
    error_text_limit: int = MAX_ERROR_TEXT,
    raw_output_limit: int = MAX_RAW_OUTPUT_BYTES,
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
        if json_size_fn(raw_outputs) <= raw_output_limit:
            summary["rawOutputs"] = raw_outputs
        else:
            summary["rawOutputsOmitted"] = True
    for out in raw_outputs:
        addition = summarize_output_fn(out)
        merge_summaries_fn(summary, addition, max_output_chars)
    if "errors" in summary and summary["errors"]:
        summary["status"] = "error"
    for err in summary.get("errors") or []:
        for key in ("ename", "evalue"):
            value = str(err.get(key) or "")
            if len(value) > error_text_limit:
                err[key] = value[:error_text_limit] + "\n... (truncated)"
            else:
                err[key] = value
        tb = [str(line) for line in (err.get("traceback") or [])]
        joined = "\n".join(tb)
        if len(joined) > error_text_limit:
            err["traceback"] = [joined[:error_text_limit] + "\n... (truncated)"]
        else:
            err["traceback"] = tb
    return summary


def resolve_kernel_name(req: Dict[str, Any], nb: Any) -> Optional[str]:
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


def cap_raw_outputs(
    outputs: List[Dict[str, Any]],
    *,
    json_size_fn: Any = json_size,
    total_limit: int = MAX_RAW_OUTPUT_TOTAL_BYTES,
) -> None:
    remaining = total_limit
    for summary in outputs:
        raw = summary.get("rawOutputs")
        if raw is None:
            continue
        size = json_size_fn(raw)
        if size > remaining:
            summary.pop("rawOutputs", None)
            summary["rawOutputsOmitted"] = True
        else:
            remaining -= size


def cell_skip_reason(cell: Dict[str, Any]) -> Optional[str]:
    source = cell.get("source", "")
    if isinstance(source, list):
        source = "".join(str(part) for part in source)
    if not isinstance(source, str) or not source.strip():
        return "empty"
    tags = (cell.get("metadata") or {}).get("tags") or []
    if isinstance(tags, list) and "skip-execution" in tags:
        return "skip-execution"
    return None


def timeout_seconds(timeout_ms: Any) -> int:
    try:
        milliseconds = int(timeout_ms)
    except (TypeError, ValueError, OverflowError) as exc:
        report_warning("parsing timeoutMs", exc)
        milliseconds = 120_000
    if milliseconds > MAX_REQUEST_INT:
        report_warning(
            "parsing timeoutMs",
            ValueError(f"timeoutMs exceeds the supported maximum {MAX_REQUEST_INT}"),
        )
        milliseconds = MAX_REQUEST_INT
    return max(1, math.ceil(max(1, milliseconds) / 1000))
