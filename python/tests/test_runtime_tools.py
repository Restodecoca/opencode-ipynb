import nbformat
import pytest
from nbclient import NotebookClient

from python.ipynb_helper.serve_request import KernelBroken, run_serve_request


def test_runtime_tools_use_live_kernel_and_preserve_notebook(tmp_path):
    path = tmp_path / "runtime.ipynb"
    nb = nbformat.v4.new_notebook(
        cells=[
            nbformat.v4.new_code_cell("x = 10"),
            nbformat.v4.new_code_cell(
                "def fail():\n    x = 'failed-local'\n    1 / 0\nfail()"
            ),
            nbformat.v4.new_code_cell("x = x + 1"),
        ]
    )
    nbformat.write(nb, path)
    original_bytes = path.read_bytes()
    client = NotebookClient(nb, timeout=20)
    kernel_context = client.setup_kernel()
    kernel_context.__enter__()
    try:

        def request(mode, runtime=None, **extra):
            req = {"filePath": str(path), "mode": mode, **extra}
            if runtime is not None:
                req["runtime"] = runtime
            return run_serve_request(req, client, nb, str(path))

        first = request("cell", cellIndex=0)
        assert first["success"] is True, first
        evaluated = request(
            "runtime",
            {
                "action": "eval",
                "code": "scratch_x = x + 1; print('evaluated'); scratch_x",
            },
        )
        assert evaluated["success"] is True, evaluated
        assert len(nb.cells) == 3
        assert evaluated["runtime"]["result"] == "11"
        assert "evaluated" in evaluated["runtime"]["outputs"][0]["text"]
        variables = request("runtime", {"action": "variables", "name": "scratch_x"})
        assert variables["runtime"]["variables"][0]["preview"] == "11"

        watched = request("runtime", {"action": "watch", "expression": "x == 10"})
        assert watched["success"] is True
        assert watched["executedCells"] == [0]
        assert watched["runtime"]["matchedCell"] == 0

        failed = request("cell", cellIndex=1)
        assert failed["success"] is False
        postmortem = request(
            "runtime", {"action": "debug", "operation": "postmortem", "cellIndex": 1}
        )
        assert postmortem["success"] is True
        assert any(
            frame["locals"].get("x") == "'failed-local'"
            for frame in postmortem["runtime"]["frames"]
        )

        recovered = request("cell", cellIndex=2)
        assert recovered["success"] is True
        stale_debug = request(
            "runtime", {"action": "debug", "operation": "postmortem", "cellIndex": 1}
        )
        assert stale_debug["success"] is False
        history = request("runtime", {"action": "history"})
        assert any(item.get("kind") == "eval" for item in history["runtime"]["history"])
        assert [
            row["status"]
            for row in request("runtime", {"action": "state"})["runtime"]["cells"]
        ] == ["ok", "error", "ok"]
        profile = request("runtime", {"action": "profile", "limit": 2})["runtime"]
        assert [row["cellIndex"] for row in profile["cells"]] == [1, 2]
        assert profile["totalDurationMs"] == sum(
            row["durationMs"] for row in profile["cells"]
        )
        debug = request("runtime", {"action": "debug", "operation": "status"})
        assert debug["runtime"]["status"] == "idle"
        try:
            started = request(
                "runtime",
                {"action": "debug", "operation": "start", "cellIndex": 2, "lines": []},
                timeoutMs=20000,
            )
            assert started["runtime"]["finished"], started
            assert (
                request("runtime", {"action": "eval", "code": "x"})["runtime"]["result"]
                == "12"
            )
        finally:
            request("runtime", {"action": "debug", "operation": "stop"})
        assert not request("runtime", {"action": "debug", "operation": "unknown"})[
            "success"
        ]
        assert path.read_bytes() == original_bytes

        edited = nbformat.read(path, as_version=4)
        edited.cells[0].source = "x = 99"
        nbformat.write(edited, path)
        state = request("runtime", {"action": "state"})
        assert state["runtime"]["cells"][0]["status"] == "stale"
        assert path.read_bytes() != original_bytes
    finally:
        kernel_context.__exit__(None, None, None)


@pytest.mark.parametrize(
    "runtime",
    [
        {"action": "eval", "code": "import time; time.sleep(0.8)"},
        {"action": "watch", "expression": "__import__('time').sleep(3)"},
    ],
)
def test_runtime_timeout(tmp_path, runtime):
    path = tmp_path / "timeout.ipynb"
    nb = nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell("x = 1")])
    nbformat.write(nb, path)
    client = NotebookClient(nb, timeout=20)
    with client.setup_kernel(), pytest.raises(KernelBroken, match="timeout"):
        run_serve_request(
            {"mode": "runtime", "runtime": runtime, "timeoutMs": 500},
            client,
            nb,
            str(path),
            kill_kernel_process_group_fn=lambda _: None,
            teardown_client_fn=lambda _: None,
        )
