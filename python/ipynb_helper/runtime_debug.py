"""Small synchronous facade for the Jupyter kernel's DAP debugger."""

from __future__ import annotations

import json
import time
from queue import Empty
from typing import Any

from .tracking import tracker_for

_DEBUG_ERRORS = (Empty, OSError, RuntimeError, LookupError, TypeError, ValueError)


class DebugSession:
    """Drive the kernel's DAP control channel without blocking while paused."""

    def __init__(self, client: Any):
        self.client = client
        self.kc = getattr(client, "kc", None)
        self._supported = bool(
            self.kc is not None
            and hasattr(self.kc, "session")
            and hasattr(self.kc, "control_channel")
            and hasattr(self.kc, "get_iopub_msg")
            and hasattr(self.kc, "get_control_msg")
            and hasattr(self.kc, "get_shell_msg")
        )
        self._started = False
        self._paused = False
        self._seq = 0
        self._pending_events: list[dict[str, Any]] = []
        self._active_execution = False
        self._execution_msg_id: str | None = None
        self._execution: tuple[int, dict[str, Any], float] | None = None
        self._thread_id: int | None = None
        self._max_chars = 6000

    @property
    def paused(self) -> bool:
        return self._paused

    def close(self) -> None:
        try:
            if self._started and self._supported:
                self._body(
                    "disconnect", {"restart": False, "terminateDebuggee": False}, 3000
                )
        finally:
            self.invalidate()

    def invalidate(self) -> None:
        """Forget local ownership without contacting a restarted kernel."""
        self._started = self._paused = self._active_execution = False
        self._execution = None
        self._pending_events.clear()
        self._thread_id = self._execution_msg_id = None

    def request(
        self, options: dict[str, Any], nb: Any, timeout_ms: int, max_chars: int
    ) -> dict[str, Any]:
        try:
            self._max_chars = max(2, int(max_chars))
        except (TypeError, ValueError):
            self._max_chars = 6000
        operation = options.get("operation")
        if not self._supported:
            return self._result(False, "idle", error="Kernel does not support DAP")
        if operation == "status":
            return self._result(True, "debugging" if self.paused else "idle")
        if operation == "stop":
            try:
                self.close()
            except _DEBUG_ERRORS as exc:
                return self._result(
                    False, self._state(), error=f"Disconnect failed: {exc!r}"
                )
            return self._result(True, "idle")
        if operation == "start":
            return self._start(options, nb, timeout_ms)
        if not self._started:
            return self._result(False, "idle", error="Debugger has not been started")
        try:
            if operation in ("breakpoints", "stack", "variables"):
                return self._inspect(operation, options, nb, timeout_ms)
            if operation in ("next", "stepIn", "stepOut", "continue"):
                reply = self._dap(operation, {"threadId": self._thread_id}, timeout_ms)
                if not reply.get("success", False):
                    return self._result(
                        False,
                        self._state(),
                        error=reply.get("message", "DAP request failed"),
                    )
                self._paused = False
                if self._active_execution:
                    return self._wait_execution(timeout_ms)
                return self._result(True, self._state(), response=reply.get("body", {}))
            return self._result(
                False, self._state(), error=f"Unknown debug operation: {operation}"
            )
        except _DEBUG_ERRORS as exc:
            return self._result(
                False, self._state(), error=f"{type(exc).__name__}: {exc}"
            )

    def _start(self, options: dict[str, Any], nb: Any, timeout: int) -> dict[str, Any]:
        if self._active_execution or self._paused:
            return self._result(
                False, self._state(), error="A debug execution is already active"
            )
        try:
            info = self._dap("debugInfo", {}, timeout)
            if info.get("success") and info.get("body", {}).get("isStarted"):
                return self._result(
                    False,
                    "idle",
                    error="Kernel debugger is already owned by another client",
                )
            initialize = self._dap(
                "initialize",
                {
                    "clientID": "opencode-ipynb",
                    "adapterID": "python",
                    "linesStartAt1": True,
                    "columnsStartAt1": True,
                    "pathFormat": "path",
                    "supportsVariableType": True,
                },
                timeout,
            )
            if not initialize.get("success", True):
                return self._result(
                    False,
                    "idle",
                    error=initialize.get("message", "DAP initialize failed"),
                )
            self._started = True
            attach = self._dap("attach", {"justMyCode": False}, timeout)
            if not attach.get("success", True):
                self.close()
                return self._result(
                    False, "idle", error=attach.get("message", "DAP attach failed")
                )
            index = options["cellIndex"]
            cell = nb.cells[index]
            code = cell.source
            self._breakpoints(code, options.get("lines", []), timeout)
            self._body("configurationDone", {}, timeout)
            self._active_execution = True
            self._execution = (
                index,
                {"source": code, "id": cell.get("id")},
                time.monotonic(),
            )
            self._execution_msg_id = self.kc.execute(
                code, allow_stdin=False, stop_on_error=True
            )
            return self._wait_execution(timeout)
        except _DEBUG_ERRORS as exc:
            try:
                self.close()
            except _DEBUG_ERRORS as cleanup:
                return self._result(
                    False, self._state(), error=f"{exc}; disconnect failed: {cleanup!r}"
                )
            return self._result(
                False, self._state(), error=f"{type(exc).__name__}: {exc}"
            )

    def _body(self, command: str, args: dict[str, Any], timeout: int) -> dict[str, Any]:
        reply = self._dap(command, args, timeout)
        if not reply.get("success"):
            raise RuntimeError(reply.get("message", f"DAP {command} failed"))
        return reply.get("body", {})

    def _breakpoints(self, code: str, lines: list[int], timeout: int) -> dict[str, Any]:
        source = self._body("dumpCell", {"code": code}, timeout)["sourcePath"]
        return self._body(
            "setBreakpoints",
            {
                "source": {"path": source},
                "breakpoints": [{"line": line} for line in lines],
                "sourceModified": False,
            },
            timeout,
        )

    def _inspect(
        self, operation: str, options: dict[str, Any], nb: Any, timeout: int
    ) -> dict[str, Any]:
        limit = min(200, options.get("limit", 100))
        if operation == "breakpoints":
            code = nb.cells[options["cellIndex"]].source
            body = self._breakpoints(code, options.get("lines", []), timeout)
        elif operation == "stack":
            body = self._body(
                "stackTrace", {"threadId": self._thread_id, "levels": limit}, timeout
            )
        else:
            reference = options.get("variablesReference")
            if reference is None:
                frame = options.get("frameId")
                if frame is None:
                    stack = self._body(
                        "stackTrace",
                        {"threadId": self._thread_id, "levels": 1},
                        timeout,
                    )
                    frame = stack["stackFrames"][0]["id"]
                scopes = self._body("scopes", {"frameId": frame}, timeout)["scopes"]
                local = next(
                    (scope for scope in scopes if scope["name"].startswith("Locals")),
                    None,
                )
                if not local:
                    raise RuntimeError("No locals scope for this frame")
                reference = local["variablesReference"]
            body = self._body(
                "variables", {"variablesReference": reference, "count": limit}, timeout
            )
            if len(body["variables"]) > limit:
                body["variables"] = body["variables"][:limit]
                body["truncated"] = True
        return self._result(True, self._state(), **body)

    def _dap(
        self, command: str, arguments: dict[str, Any], timeout: int
    ) -> dict[str, Any]:
        self._seq += 1
        message = {
            "seq": self._seq,
            "type": "request",
            "command": command,
            "arguments": arguments,
        }

        async def send() -> dict[str, Any]:
            self.kc.control_channel.send(self.kc.session.msg("debug_request", message))
            deadline = time.monotonic() + max(0.001, timeout / 1000)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"Timed out waiting for DAP {command}")
                msg = await self.kc.get_control_msg(timeout=remaining)
                content = msg.get("content", {})
                if content.get("type") == "event":
                    self._event(content)
                elif content.get("request_seq") == message["seq"]:
                    return content

        return self._run_sync(send())

    def _wait_execution(self, timeout: int) -> dict[str, Any]:
        async def wait() -> dict[str, Any]:
            deadline = time.monotonic() + max(0.001, timeout / 1000)
            while True:
                if self._pending_events:
                    event = self._pending_events.pop(0)
                    if event.get("event") == "stopped":
                        self._paused = True
                        self._thread_id = event.get("body", {}).get("threadId")
                        return self._result(
                            True,
                            "debugging",
                            reason=event.get("body", {}).get("reason"),
                            threadId=event.get("body", {}).get("threadId"),
                        )
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return self._result(
                        False,
                        self._state(),
                        error="Timed out waiting for execution or breakpoint",
                    )
                msg = await self.kc.get_iopub_msg(timeout=remaining)
                content = msg.get("content", {})
                if msg.get("msg_type") == "debug_event":
                    self._event(content)
                elif (
                    msg.get("msg_type") == "status"
                    and content.get("execution_state") == "idle"
                    and msg.get("parent_header", {}).get("msg_id")
                    == self._execution_msg_id
                ):
                    return await self._finish_execution(deadline)

        try:
            return self._run_sync(wait())
        finally:
            if not self._paused:
                self.close()

    async def _finish_execution(self, deadline: float) -> dict[str, Any]:
        # Idle only signals completion; the shell reply carries the outcome.
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out waiting for execute_reply")
            try:
                reply = await self.kc.get_shell_msg(timeout=remaining)
            except Empty as exc:
                raise TimeoutError("Timed out waiting for execute_reply") from exc
            if (
                reply.get("msg_type") == "execute_reply"
                and reply.get("parent_header", {}).get("msg_id")
                == self._execution_msg_id
            ):
                break
        if self._execution is None:
            raise RuntimeError("Debug execution was invalidated")
        index, snapshot, started = self._execution
        content = reply["content"]
        snapshot["execution_count"] = content.get("execution_count")
        ok = content.get("status") == "ok"
        tracker_for(self.client).record(
            index,
            snapshot,
            round((time.monotonic() - started) * 1000),
            "ok" if ok else "error",
        )
        self._active_execution = False
        if not ok:
            name = content.get("ename") or content.get("status") or "Execution failed"
            error = f"{name}: {content['evalue']}" if content.get("evalue") else name
            return self._result(False, "idle", finished=True, error=error)
        return self._result(True, "idle", finished=True)

    def _event(self, event: dict[str, Any]) -> None:
        if event.get("event") == "stopped":
            self._pending_events.append(event)

    @staticmethod
    def _run_sync(coro: Any) -> Any:
        from jupyter_core.utils import run_sync

        async def await_coro() -> Any:
            return await coro

        return run_sync(await_coro)()

    def _state(self) -> str:
        return "debugging" if self._paused else "idle"

    def _result(self, success: bool, status: str, **fields: Any) -> dict[str, Any]:
        max_chars = fields.pop("max_chars", self._max_chars)
        result = {"status": status, "success": success, **fields}

        def size(value: Any) -> int:
            return len(json.dumps(value, separators=(",", ":")))

        if size(result) <= max_chars:
            return result
        minimal = {"status": status, "success": success, "truncated": True}
        if size(minimal) > max_chars:
            return {"truncated": True} if max_chars >= 18 else {}
        for key in ("error", "stackFrames", "variables", "breakpoints"):
            if key not in fields:
                continue
            value = fields[key]
            # Keep the longest complete prefix that fits, including JSON escaping.
            low, high = 0, min(len(value), max_chars)
            while low <= high:
                mid = (low + high) // 2
                candidate = {**minimal, key: value[:mid]}
                if size(candidate) <= max_chars:
                    low = mid + 1
                else:
                    high = mid - 1
            if high >= 0:
                minimal[key] = value[:high]
            break
        return minimal
