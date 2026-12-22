import json
from copy import deepcopy
from unittest.mock import Mock

import nbformat

from python.ipynb_helper.runtime_debug import DebugSession
from python.ipynb_helper.tracking import tracker_for


class _Client:
    kc = object()


def test_unsupported_debugger_returns_bounded_error():
    session = DebugSession(_Client())

    result = session.request(
        {"action": "debug", "operation": "status"},
        nb=None,
        timeout_ms=100,
        max_chars=100,
    )

    assert result["status"] == "idle"
    assert result["success"] is False
    assert "error" in result


def test_idle_status_does_not_require_running_kernel():
    session = DebugSession(_Client())
    session._supported = True

    result = session.request(
        {"action": "debug", "operation": "status"},
        nb=None,
        timeout_ms=100,
        max_chars=100,
    )

    assert result == {"status": "idle", "success": True}


def test_debug_responses_respect_max_chars():
    session = DebugSession(_Client())
    result = session._result(True, "debugging", data="x" * 1000, max_chars=160)

    assert len(json.dumps(result, separators=(",", ":"))) <= 160
    assert result["truncated"] is True
    result = session._result(
        True,
        "debugging",
        variables=[{"name": "total"}, {"value": "💡" * 500}],
        max_chars=160,
    )
    assert result["variables"] == [{"name": "total"}]
    assert len(json.dumps(result, separators=(",", ":"))) <= 160


def test_live_kernel_executes_debugged_cell_without_breakpoints():
    from nbclient import NotebookClient

    nb = nbformat.v4.new_notebook(
        cells=[nbformat.v4.new_code_cell("debug_live_value = 42")]
    )
    client = NotebookClient(nb, kernel_name="python3", timeout=20)

    with client.setup_kernel():
        debugger = DebugSession(client)
        try:
            result = debugger.request(
                {"action": "debug", "operation": "start", "cellIndex": 0, "lines": []},
                nb,
                20000,
                2000,
            )
            assert result["success"], result
            assert result["status"] == "idle"
            assert result["finished"] is True
        finally:
            debugger.close()


def _debug_cell_source():
    return """def normalizar(valores):
    total=sum(valores)
    primeiro=valores[0]
    return primeiro/total
normalizar([8, 2])"""


def _run_in_kernel(body):
    from nbclient import NotebookClient

    nb = nbformat.v4.new_notebook(
        cells=[nbformat.v4.new_code_cell(_debug_cell_source())]
    )
    client = NotebookClient(nb, kernel_name="python3", timeout=30)
    with client.setup_kernel():
        debugger = DebugSession(client)
        try:
            return body(debugger, client, nb)
        finally:
            debugger.close()


def _request(debugger, operation, nb, **options):
    return debugger.request(
        {"action": "debug", "operation": operation, **options}, nb, 30000, 5000
    )


def test_live_dap_breakpoint_stack_variables_step_and_continue():
    def scenario(debugger, client, nb):
        result = _request(debugger, "start", nb, cellIndex=0, lines=[3])
        assert result["success"], result
        assert result["status"] == "debugging", result
        assert debugger.paused

        stack = _request(debugger, "stack", nb)
        assert stack["success"], stack
        frame = next(
            frame for frame in stack["stackFrames"] if frame["name"] == "normalizar"
        )
        assert frame["line"] == 3

        variables = _request(debugger, "variables", nb, frameId=frame["id"])
        assert variables["success"], variables
        assert any(
            v["name"] == "total" and v["value"] == "10" for v in variables["variables"]
        )

        updated = _request(debugger, "breakpoints", nb, cellIndex=0, lines=[])
        assert updated["breakpoints"] == []
        stepped = _request(debugger, "next", nb)
        assert stepped["success"], stepped
        assert stepped["status"] == "debugging", stepped
        stack = _request(debugger, "stack", nb)
        frame = next(
            frame for frame in stack["stackFrames"] if frame["name"] == "normalizar"
        )
        assert frame["line"] == 4
        locals_now = _request(debugger, "variables", nb)
        assert any(
            v["name"] == "primeiro" and v["value"] == "8"
            for v in locals_now["variables"]
        )

        finished = _request(debugger, "continue", nb)
        assert finished["success"], finished
        assert finished["status"] == "idle"
        tracker = tracker_for(client)
        assert len(tracker.history) == 1
        assert tracker.cells[0]["status"] == "ok"
        assert tracker.cells[0]["executionCount"] > 0
        assert nb.cells[0].execution_count is None
        _check_kernel(client, nb)
        return finished

    _run_in_kernel(scenario)


def test_stop_while_paused_disconnects_and_keeps_kernel_usable():
    def scenario(debugger, client, nb):
        result = _request(debugger, "start", nb, cellIndex=0, lines=[3])
        assert result["success"], result
        assert result["status"] == "debugging", result
        stopped = _request(debugger, "stop", nb)
        assert stopped == {"status": "idle", "success": True}
        assert not debugger.paused
        _check_kernel(client, nb)
        return stopped

    _run_in_kernel(scenario)


def _check_kernel(client, nb):
    cell = nbformat.v4.new_code_cell("normalizar([8, 2])")
    nb.cells.append(cell)
    client.execute_cell(cell, len(nb.cells) - 1)
    assert cell.outputs[-1].data["text/plain"] == "0.8"


def test_restart_forgets_paused_session_without_disconnect():
    debugger = DebugSession(Mock())
    debugger._started = debugger._paused = debugger._active_execution = True
    debugger._execution_msg_id = "old"
    debugger._event({"event": "stopped"})
    debugger.invalidate()
    debugger.close()
    debugger.kc.control_channel.send.assert_not_called()
    assert not debugger.paused
    assert not debugger._active_execution and not debugger._pending_events
    assert debugger._execution_msg_id is None
    assert not _request(debugger, "continue", None)["success"]


def test_debug_error_matches_shell_reply_and_tracks_original_cell_without_writing():
    def scenario(debugger, client, nb):
        client.kc.execute("unrelated = 1")
        nb.cells[
            0
        ].source = "def fail():\n    raise ValueError('debug failure')\nfail()"
        original = deepcopy(nb)
        paused = _request(debugger, "start", nb, cellIndex=0, lines=[3])
        assert paused["status"] == "debugging"
        assert not tracker_for(client).history
        result = _request(debugger, "continue", nb)
        assert not result["success"], result
        assert "ValueError: debug failure" in result["error"]
        assert result["finished"] and result["status"] == "idle"
        tracker = tracker_for(client)
        assert len(tracker.history) == 1
        assert tracker.last_error == tracker.cells[0]
        assert tracker.last_error["executionCount"] == 2
        assert tracker.state(nb)["cells"][0]["status"] == "error"
        assert nb == original

    _run_in_kernel(scenario)
