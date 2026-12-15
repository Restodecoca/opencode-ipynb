import json
import math
from typing import Any, Dict, List, Optional

from .protocol import MAX_ERROR_TEXT, report_warning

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


def append_bounded(existing: str, addition: str, limit: int) -> str:
    combined = existing + addition
    if len(combined) <= limit:
        return combined
    keep = max(0, limit - len(OUTPUT_TRUNCATION_SUFFIX))
    return combined[:keep] + OUTPUT_TRUNCATION_SUFFIX


def merge_summaries(
    target: Dict[str, Any],
    addition: Dict[str, Any],
    max_output_chars: Optional[int] = None,
) -> None:
    for key, value in addition.items():
        if key in ("stdout", "stderr", "resultPreview"):
            combined = (target.get(key, "") or "") + (value or "")
            if max_output_chars is not None:
                combined = append_bounded("", combined, max_output_chars)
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


def json_size(value: Any) -> int:
    try:
        return len(json.dumps(value).encode("utf-8"))
    except Exception as exc:
        report_warning("measuring output size", exc)
        return MAX_RAW_OUTPUT_TOTAL_BYTES + 1


def build_cell_summary(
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
        if json_size(raw_outputs) <= MAX_RAW_OUTPUT_BYTES:
            summary["rawOutputs"] = raw_outputs
        else:
            summary["rawOutputsOmitted"] = True
    for out in raw_outputs:
        addition = summarize_output(out)
        merge_summaries(summary, addition, max_output_chars)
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


def cap_raw_outputs(outputs: List[Dict[str, Any]]) -> None:
    remaining = MAX_RAW_OUTPUT_TOTAL_BYTES
    for summary in outputs:
        raw = summary.get("rawOutputs")
        if raw is None:
            continue
        size = json_size(raw)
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
    except (TypeError, ValueError) as exc:
        report_warning("parsing timeoutMs", exc)
        milliseconds = 120_000
    return max(1, math.ceil(max(1, milliseconds) / 1000))
