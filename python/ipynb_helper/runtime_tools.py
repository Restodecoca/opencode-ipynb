"""Runtime-only operations executed through a live Jupyter kernel client."""

import ast
import json
import time
from typing import Any

from .tracking import tracker_for

_PROBE_NAME = "__opencode_ipynb_probe"


def _kernel_value(client: Any, expression: str, timeout_ms: int = 10_000) -> Any:
    """Evaluate a bounded probe in the kernel and decode its JSON result."""
    kc = getattr(client, "kc", None)
    if kc is None:
        raise RuntimeError("runtime tools require an attached live kernel")
    from nbclient.util import ensure_async, run_sync

    reply = run_sync(ensure_async)(
        kc.execute(
            "",
            reply=True,
            timeout=timeout_ms / 1000,
            silent=True,
            store_history=False,
            user_expressions={_PROBE_NAME: f"__import__('json').dumps({expression})"},
            allow_stdin=False,
        )
    )
    item = reply.get("content", {}).get("user_expressions", {}).get(_PROBE_NAME)
    if not isinstance(item, dict) or item.get("status") != "ok":
        raise RuntimeError(
            item.get("evalue", "kernel runtime probe failed")
            if isinstance(item, dict)
            else "kernel runtime probe returned no result"
        )
    text = item.get("data", {}).get("text/plain")
    if not isinstance(text, str):
        raise TypeError("kernel runtime probe returned no text result")
    try:
        return json.loads(ast.literal_eval(text))
    except (ValueError, SyntaxError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"could not decode kernel runtime probe: {exc}") from exc


def _kernel_repr(value: str, max_chars: int = 500) -> str:
    return str(value)[:max_chars]


def _execute_cell(client: Any, cell: Any, index: int, timeout_ms: int) -> None:
    # NotebookClient.timeout accepts only whole seconds; the per-cell hook
    # supplies the precise deadline without changing subsequent notebook runs.
    previous = client.timeout_func
    try:
        client.timeout_func = lambda _: timeout_ms / 1000
        client.execute_cell(cell, index)
    finally:
        client.timeout_func = previous


def runtime_request(
    client: Any,
    nb: Any,
    options: dict[str, Any],
    *,
    timeout_ms: int = 120_000,
    max_output_chars: int = 12_000,
) -> dict[str, Any]:
    action = options.get("action")
    tracker = tracker_for(client)
    limit = options.get("limit", 100)
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ValueError("limit must be a positive integer")
    if action == "status":
        return {"status": "ready"}
    paused = bool(getattr(getattr(client, "_ipynb_debug", None), "paused", False))
    if paused and (
        action != "debug" or options.get("operation") in {"postmortem", "start"}
    ):
        raise ValueError("kernel is paused in debugger; use debug or status")
    if action == "variables":
        name = options.get("name")
        expression = (
            "[{'name': k, 'type': type(v).__name__, "
            "'shape': list(v.shape) if isinstance(getattr(v, 'shape', None), tuple) else None, "
            "'preview': __import__('reprlib').repr(v)[:500]} "
            "for k in __import__('itertools').islice("
            "(key for key in get_ipython().run_line_magic('who_ls', '') "
            f"if {name or ''!r} in key), {min(limit, 200)}) "
            "for v in [globals()[k]]]"
        )
        values = _kernel_value(client, expression, timeout_ms)
        return {"variables": values if isinstance(values, list) else []}
    if action == "state":
        return tracker.state(nb)
    if action == "history":
        return {"history": list(tracker.history)[-min(limit, 500) :]}
    if action == "profile":
        rows = list(tracker.profile)[-min(limit, 500) :]
        return {
            "cells": rows,
            "totalDurationMs": sum(row["durationMs"] for row in rows),
        }
    if action == "eval":
        code = options.get("code")
        if not isinstance(code, str) or not code.strip():
            raise ValueError("eval requires non-empty code")
        import nbformat

        scratch = nbformat.v4.new_code_cell(code)
        started = time.monotonic()
        try:
            index = len(nb.cells)
            nb.cells.append(scratch)
            try:
                _execute_cell(client, scratch, index, timeout_ms)
            finally:
                nb.cells.pop()
            duration = int((time.monotonic() - started) * 1000)
            outputs = []
            result = None
            for output in scratch.get("outputs", []):
                item = {"output_type": output.get("output_type")}
                if "text" in output:
                    item["text"] = _kernel_repr(output["text"], max_output_chars)
                if "data" in output:
                    item["data"] = {
                        key: _kernel_repr(value, max_output_chars)
                        for key, value in list(output["data"].items())[:8]
                        if isinstance(value, (str, list))
                    }
                outputs.append(item)
                if output.get("output_type") == "execute_result":
                    result = output.get("data", {}).get("text/plain")
            tracker.record(-1, scratch, duration, "ok", kind="eval")
            return {
                "result": _kernel_repr(result, min(max_output_chars, 4000))
                if result is not None
                else None,
                "outputs": outputs[:50],
                "durationMs": duration,
                "executionCount": scratch.get("execution_count"),
            }
        except Exception:
            tracker.record(
                -1,
                scratch,
                int((time.monotonic() - started) * 1000),
                "error",
                kind="eval",
            )
            raise
    if action == "watch":
        expression = options.get("expression")
        if not isinstance(expression, str) or not expression:
            raise ValueError("watch requires expression")
        compile(expression, "<runtime-watch>", "eval")
        start, end = options.get("start", 0), options.get("end", len(nb.cells) - 1)
        if (
            not isinstance(start, int)
            or isinstance(start, bool)
            or not isinstance(end, int)
            or isinstance(end, bool)
            or start < 0
            or start > end
            or end >= len(nb.cells)
        ):
            raise ValueError("invalid watch range")
        executed, matched = [], None
        for index in range(start, end + 1):
            cell = nb.cells[index]
            if cell.get("cell_type") != "code":
                continue
            from .outputs import cell_skip_reason

            if cell_skip_reason(cell) is not None:
                continue
            before = time.monotonic()
            try:
                _execute_cell(client, cell, index, timeout_ms)
            except Exception:
                tracker.record(
                    index,
                    cell,
                    int((time.monotonic() - before) * 1000),
                    "error",
                )
                raise
            tracker.record(
                index,
                cell,
                int((time.monotonic() - before) * 1000),
                "ok",
            )
            executed.append(index)
            try:
                matched_now = _kernel_value(
                    client, f"bool((\n{expression}\n))", timeout_ms
                )
            except TimeoutError:
                raise
            except Exception as exc:
                raise ValueError(
                    f"watch expression failed after cell {index}: {exc}"
                ) from exc
            if matched_now:
                matched = index
                break
        return {"executedCells": executed, "matchedCell": matched}
    if action == "debug":
        if options.get("operation") == "postmortem":
            return postmortem(client, options, limit, timeout_ms)
        from .runtime_debug import DebugSession

        if getattr(client, "_ipynb_debug", None) is None:
            client._ipynb_debug = DebugSession(client)
        return client._ipynb_debug.request(options, nb, timeout_ms, max_output_chars)
    raise ValueError(f"unsupported runtime action: {action!r}")


def postmortem(
    client: Any, options: dict[str, Any], limit: int, timeout_ms: int = 10_000
) -> dict[str, Any]:
    tracker = tracker_for(client)
    requested = options.get("cellIndex")
    recent = tracker.last_error
    if recent is None or (requested is not None and recent["cellIndex"] != requested):
        raise ValueError("no relevant recent Python error is available for postmortem")
    expression = (
        "[{'filename': info.filename, 'line': info.lineno, "
        "'function': info.function, 'locals': "
        "{k: __import__('reprlib').repr(v)[:500] for k, v in list(info.frame.f_locals.items())[:50]}} "
        "for info in __import__('inspect').getinnerframes("
        "__import__('sys').last_traceback)[-"
        f"{min(limit, 50)}:]]"
    )
    frames = _kernel_value(client, expression, timeout_ms)
    return {"operation": "postmortem", "frames": frames}
