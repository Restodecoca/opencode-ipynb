"""Bounded in-memory execution history for a warm notebook kernel."""

import hashlib
from collections import deque
from typing import Any


def _source(cell: Any) -> str:
    source = cell.get("source", "") if hasattr(cell, "get") else ""
    return "".join(source) if isinstance(source, list) else str(source)


class RuntimeTracker:
    def __init__(self, max_history: int = 200) -> None:
        self.history: deque[dict[str, Any]] = deque(maxlen=max(1, max_history))
        self.cells: dict[int, dict[str, Any]] = {}
        self.profile: deque[dict[str, Any]] = deque(maxlen=max(1, max_history))
        self._external = 0
        self._session = ""
        self.last_error: dict[str, Any] | None = None

    def synchronize(self, client: Any) -> None:
        external = getattr(client, "_ipynb_external_count", 0)
        session = getattr(client, "_ipynb_kernel_session", "")
        if external != self._external or session != self._session:
            self.cells.clear()
            self.profile.clear()
            self.last_error = None
            if session != self._session or external != self._external:
                self.history.clear()
            self._external, self._session = external, session

    def record(
        self,
        index: int,
        cell: Any,
        duration_ms: int,
        status: str,
        *,
        kind: str = "cell",
    ) -> None:
        source = _source(cell)
        item = {
            "kind": kind,
            "executionCount": cell.get("execution_count"),
            "cellIndex": index,
            "sourceHash": hashlib.sha256(source.encode()).hexdigest(),
            "cellId": cell.get("id") if hasattr(cell, "get") else None,
            "status": status,
            "durationMs": duration_ms,
        }
        self.last_error = item if status == "error" else None
        self.history.append(item)
        if kind == "cell":
            self.cells[index] = item
            self.profile.append(item)

    def state(self, nb: Any) -> dict[str, Any]:
        rows = []
        prior_stale = False
        for index, cell in enumerate(nb.cells):
            if cell.get("cell_type") != "code":
                continue
            item = self.cells.get(index)
            current_hash = hashlib.sha256(_source(cell).encode()).hexdigest()
            stale = prior_stale or (
                item is not None and item["sourceHash"] != current_hash
            )
            if stale:
                prior_stale = True
            status = "stale" if stale else (item["status"] if item else "not-run")
            rows.append(
                {
                    "cellIndex": index,
                    "status": status,
                    "durationMs": item.get("durationMs") if item else None,
                }
            )
        return {"cells": rows}


def tracker_for(client: Any) -> RuntimeTracker:
    tracker = getattr(client, "_ipynb_runtime_tracker", None)
    if tracker is None:
        tracker = RuntimeTracker()
        client._ipynb_runtime_tracker = tracker
    tracker.synchronize(client)
    return tracker
