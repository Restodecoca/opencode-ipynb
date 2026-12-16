import io
import json
import sys
import ctypes
import errno
import struct

import pytest

import os
import subprocess
import threading
import time
import types
from types import SimpleNamespace

from python.ipynb_helper import (
    env,
    one_shot,
    outputs,
    processes,
    protocol,
    runtime,
    serve_request,
    validation,
)


def test_is_int_rejects_bool():
    assert protocol.is_int(1) and protocol.is_int(0)
    assert protocol.is_int(protocol.MAX_REQUEST_INT)
    assert protocol.is_int(-protocol.MAX_REQUEST_INT)
    assert not protocol.is_int(True)
    assert not protocol.is_int(False)
    assert not protocol.is_int(1.0)
    assert not protocol.is_int("1")
    assert not protocol.is_int(protocol.MAX_REQUEST_INT + 1)
    assert not protocol.is_int(-protocol.MAX_REQUEST_INT - 1)
    assert not protocol.is_int(10**400)


def test_require_positive_int():
    for field in ("timeoutMs", "maxOutputChars"):
        validation.require_positive_int({}, field)
        validation.require_positive_int({field: 1}, field)
        validation.require_positive_int(
            {field: protocol.MAX_REQUEST_INT}, field
        )
        for value in (0, -1, True, False, 1.5, "1", None):
            with pytest.raises(ValueError):
                validation.require_positive_int({field: value}, field)
        with pytest.raises(ValueError, match="positive integer"):
            validation.require_positive_int(
                {field: protocol.MAX_REQUEST_INT + 1}, field
            )
        with pytest.raises(ValueError, match="positive integer"):
            validation.require_positive_int({field: 10**400}, field)


def test_validate_request():
    validation.validate_request({"filePath": "n.ipynb", "mode": "env"})
    validation.validate_request(
        {"filePath": "n.ipynb", "mode": "all", "timeoutMs": 1, "maxOutputChars": 5}
    )
    for request_id in ("not-int", True, False, protocol.MAX_REQUEST_INT, -protocol.MAX_REQUEST_INT):
        validation.validate_request(
            {"filePath": "n.ipynb", "mode": "env", "id": request_id}
        )
    for req in (
        None,
        [],
        {"mode": "env"},
        {"filePath": "n.ipynb"},
        {"filePath": 1, "mode": "env"},
        {"filePath": "", "mode": "env"},
        {"filePath": "n.ipynb", "mode": "bogus"},
        {"filePath": "n.ipynb", "mode": "env", "timeoutMs": 0},
        {"filePath": "n.ipynb", "mode": "env", "maxOutputChars": True},
        {"filePath": "n.ipynb", "mode": "env", "id": protocol.MAX_REQUEST_INT + 1},
        {"filePath": "n.ipynb", "mode": "env", "id": 10**400},
        {"filePath": "n.ipynb", "mode": "env", "id": -protocol.MAX_REQUEST_INT - 1},
    ):
        with pytest.raises(ValueError):
            validation.validate_request(req)


def test_select_cell_indexes_basics():
    assert validation.select_cell_indexes({"mode": "all"}, 0) == []
    for mode in ("cell", "range", "from"):
        with pytest.raises(ValueError):
            validation.select_cell_indexes({"mode": mode}, 0)
    assert validation.select_cell_indexes({"mode": "all"}, 3) == [0, 1, 2]
    assert validation.select_cell_indexes({"mode": "cell", "cellIndex": 2}, 3) == [2]
    assert validation.select_cell_indexes(
        {"mode": "range", "start": 1, "end": 2}, 5
    ) == [1, 2]
    assert validation.select_cell_indexes(
        {"mode": "range", "start": 1, "end": 99}, 5
    ) == [1, 2, 3, 4]
    assert validation.select_cell_indexes({"mode": "from", "cellIndex": 2}, 4) == [2, 3]


def test_select_cell_indexes_rejects_invalid_values():
    for req in (
        {"mode": "cell"},
        {"mode": "cell", "cellIndex": True},
        {"mode": "cell", "cellIndex": -1},
        {"mode": "cell", "cellIndex": 3},
        {"mode": "cell", "cellIndex": protocol.MAX_REQUEST_INT + 1},
        {"mode": "cell", "cellIndex": 10**400},
        {"mode": "range", "start": 0},
        {"mode": "range", "start": True, "end": 1},
        {"mode": "range", "start": 0, "end": False},
        {"mode": "range", "start": -1, "end": 1},
        {"mode": "range", "start": 2, "end": 1},
        {"mode": "range", "start": 3, "end": 3},
        {"mode": "range", "start": 0, "end": 10**400},
        {"mode": "range", "start": -protocol.MAX_REQUEST_INT - 1, "end": 1},
        {"mode": "from"},
        {"mode": "from", "cellIndex": True},
        {"mode": "from", "cellIndex": -1},
        {"mode": "from", "cellIndex": 3},
        {"mode": "from", "cellIndex": protocol.MAX_REQUEST_INT + 1},
        {"mode": "from", "cellIndex": 10**400},
        {"mode": "other"},
    ):
        with pytest.raises(ValueError):
            validation.select_cell_indexes(req, 3)


def test_summarize_output_streams():
    assert outputs.summarize_output(
        {"output_type": "stream", "name": "stdout", "text": "hi"}
    ) == {"stdout": "hi"}
    assert outputs.summarize_output(
        {"output_type": "stream", "name": "stderr", "text": "e"}
    ) == {"stderr": "e"}
    assert outputs.summarize_output(
        {"output_type": "stream", "name": "stdout", "text": ["a", "b"]}
    ) == {"stdout": "ab"}
    assert outputs.summarize_output({"output_type": "stream"}) == {"stdout": ""}


def test_summarize_output_errors_and_display():
    error = outputs.summarize_output(
        {
            "output_type": "error",
            "ename": "E",
            "evalue": "bad",
            "traceback": ["a", 2],
        }
    )
    assert error == {
        "errors": [{"ename": "E", "evalue": "bad", "traceback": ["a", "2"]}]
    }
    assert outputs.summarize_output({"output_type": "error"}) == {
        "errors": [{"ename": "Error", "evalue": "", "traceback": []}]
    }
    display = outputs.summarize_output(
        {
            "output_type": "display_data",
            "data": {
                "text/plain": ["x", "y"],
                "image/png": "AAAA",
                "image/svg+xml": 5,
                "text/html": "<b>",
            },
        }
    )
    assert display == {
        "resultPreview": "xy",
        "displayData": [
            {"mime": "image/png", "sizeBytes": 3},
            {"mime": "image/svg+xml", "sizeBytes": 0},
        ],
    }
    assert outputs.summarize_output({"output_type": "execute_result", "data": []}) == {}
    assert outputs.summarize_output({"output_type": "unknown"}) == {}


def test_append_bounded_and_merge_summaries():
    assert outputs.append_bounded("a", "b", 2) == "ab"
    bounded = outputs.append_bounded("a", "b" * 100, 80)
    assert bounded.startswith("a")
    assert "truncated" in bounded
    assert outputs.append_bounded("a", "bcdef", 4).endswith(
        "use maxOutputChars to increase)"
    )
    assert outputs.append_bounded("", "abc", 1, suffix="!") == "!"
    target = {"stdout": "old"}
    outputs.merge_summaries(
        target, {"stdout": "new", "stderr": "e", "resultPreview": "p"}, 5
    )
    assert target["stdout"].endswith("use maxOutputChars to increase)")
    assert target["stderr"] == "e"
    assert target["resultPreview"] == "p"
    outputs.merge_summaries(
        target, {"displayData": [{"mime": f"m{i}"} for i in range(60)]}
    )
    assert len(target["displayData"]) == 50
    assert target["displayData"][0] == {"mime": "m10"}
    outputs.merge_summaries(target, {"errors": [{"ename": str(i)} for i in range(30)]})
    assert len(target["errors"]) == 20
    assert target["errors"][0] == {"ename": "10"}
    outputs.merge_summaries(target, {"ignored": 1})
    assert "ignored" not in target


def test_json_size_and_warning():
    assert outputs.json_size({"a": 1}) == 8
    stderr = io.StringIO()
    previous = sys.stderr
    sys.stderr = stderr
    try:
        assert outputs.json_size({1, 2}, fallback_size=99) == 99
    finally:
        sys.stderr = previous
    assert "measuring output size" in stderr.getvalue()


def test_build_cell_summary():
    empty = outputs.build_cell_summary(
        1,
        {
            "cell_type": "code",
            "outputs": [{"output_type": "stream", "text": "x"}],
            "execution_count": 7,
        },
        "ok",
        10,
        5,
    )
    assert empty == {
        "cellIndex": 1,
        "status": "ok",
        "durationMs": 5,
        "executionCount": 7,
        "stdout": "x",
    }
    skipped = outputs.build_cell_summary(
        0,
        {
            "cell_type": "code",
            "outputs": [{"output_type": "stream", "text": "stale"}],
            "execution_count": 3,
        },
        "skipped",
        10,
        9,
    )
    assert skipped == {"cellIndex": 0, "status": "skipped", "durationMs": 9}
    raw = outputs.build_cell_summary(
        0,
        {"cell_type": "code", "outputs": [{"output_type": "stream", "text": "raw"}]},
        "ok",
        100,
        0,
        include_raw=True,
    )
    assert raw["rawOutputs"] == [{"output_type": "stream", "text": "raw"}]
    error = outputs.build_cell_summary(
        2,
        {
            "cell_type": "code",
            "outputs": [
                {
                    "output_type": "error",
                    "ename": "E" * 20,
                    "evalue": "V" * 20,
                    "traceback": ["t" * 20, "u"],
                }
            ],
        },
        "ok",
        1000,
        0,
    )
    assert error["status"] == "error"
    err = error["errors"][0]
    assert len(err["ename"]) <= 8_000
    assert err["traceback"][0].startswith("t" * 20)
    short_error = outputs.build_cell_summary(
        0,
        {
            "cell_type": "code",
            "outputs": [
                {
                    "output_type": "error",
                    "ename": "E",
                    "evalue": "V",
                    "traceback": ["a", "b"],
                }
            ],
        },
        "ok",
        10,
        0,
    )
    assert short_error["errors"][0]["traceback"] == ["a", "b"]
    many = outputs.build_cell_summary(
        0,
        {
            "cell_type": "code",
            "outputs": [{"output_type": "error", "ename": "E", "evalue": "V"}] * 25,
        },
        "ok",
        10,
        0,
    )
    assert len(many["errors"]) == 20


def test_build_cell_summary_respects_raw_limits():
    raw = outputs.build_cell_summary(
        0,
        {"cell_type": "code", "outputs": [], "execution_count": None},
        "ok",
        10,
        0,
        include_raw=True,
    )
    assert "executionCount" not in raw
    big = outputs.build_cell_summary(
        0,
        {
            "cell_type": "code",
            "outputs": [{"output_type": "stream", "text": "x" * 100}],
        },
        "ok",
        10,
        0,
        include_raw=True,
        raw_output_limit=1,
    )
    assert big.get("rawOutputsOmitted") is True
    assert "rawOutputs" not in big and "executionCount" not in big


def test_resolve_kernel_name():
    assert outputs.resolve_kernel_name({"kernel": "k"}, None) == "k"
    nb = type("NB", (), {"metadata": {"kernelspec": {"name": "py"}}})()
    assert outputs.resolve_kernel_name({}, nb) == "py"
    bad = type("NB", (), {"metadata": {"kernelspec": {"name": 1}}})()
    assert outputs.resolve_kernel_name({}, bad) is None
    bad2 = type("NB", (), {"metadata": {"kernelspec": "x"}})()
    assert outputs.resolve_kernel_name({}, bad2) is None
    assert outputs.resolve_kernel_name({}, object()) is None


def test_cap_raw_outputs():
    outputs_list = [
        {"rawOutputs": "aaaa"},
        {},
        {"rawOutputs": "bbbb"},
    ]
    outputs.cap_raw_outputs(outputs_list, total_limit=10)
    assert outputs_list[0]["rawOutputs"] == "aaaa"
    assert outputs_list[1] == {}
    assert outputs_list[2].get("rawOutputsOmitted") is True
    assert "rawOutputs" not in outputs_list[2]


def test_cell_skip_reason():
    assert outputs.cell_skip_reason({"source": [" ", ""]}) == "empty"
    assert outputs.cell_skip_reason({"source": 5}) == "empty"
    assert outputs.cell_skip_reason({"source": "x"}) is None
    assert (
        outputs.cell_skip_reason(
            {"source": "x" * 2},
        )
        is None
    )
    assert (
        outputs.cell_skip_reason(
            {"source": "x", "metadata": {"tags": ["skip-execution"]}}
        )
        == "skip-execution"
    )
    assert (
        outputs.cell_skip_reason(
            {"source": "x", "metadata": {"tags": "skip-execution"}}
        )
        is None
    )
    assert outputs.cell_skip_reason({"source": ["a", "b"]}) is None


def test_timeout_seconds(capsys):
    assert outputs.timeout_seconds(1) == 1
    assert outputs.timeout_seconds(1001) == 2
    assert outputs.timeout_seconds("1500") == 2
    assert outputs.timeout_seconds("bad") == 120
    assert outputs.timeout_seconds(None) == 120
    assert outputs.timeout_seconds(-5) == 1
    capsys.readouterr()
    assert outputs.timeout_seconds(10**400) == (
        (protocol.MAX_REQUEST_INT + 999) // 1000
    )
    assert "timeoutMs" in capsys.readouterr().err


def test_protocol_stdin_and_stdout(monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", io.StringIO('{"a": 1}\nrest'))
    assert protocol.read_first_request() == {"a": 1}
    monkeypatch.setattr(sys, "stdin", io.StringIO('{\n "a": 1\n}\n'))
    assert protocol.read_first_request() == {"a": 1}
    for text in ("", "\n", "bad"):
        monkeypatch.setattr(sys, "stdin", io.StringIO(text))
        with pytest.raises((ValueError, json.JSONDecodeError)):
            protocol.read_first_request()
    monkeypatch.setattr(sys, "stdin", io.StringIO('{"a": 1}\n'))
    assert protocol.read_request_line() == {"a": 1}
    for text, exc in (("", EOFError), ("\n", ValueError)):
        monkeypatch.setattr(sys, "stdin", io.StringIO(text))
        with pytest.raises(exc):
            protocol.read_request_line()
    response = {"a": 1}
    protocol.write_response(response, "nonce")
    assert response["nonce"] == "nonce"
    out = capsys.readouterr().out
    assert out == '{"a": 1, "nonce": "nonce"}\n'
    protocol.write_response({"b": 2})
    assert capsys.readouterr().out == '{"b": 2}\n'


def test_error_response_and_warning(capsys):
    response = protocol.error_response(
        {"id": 3},
        0.0,
        "K",
        "E" * 20,
        "V" * 20,
        2,
        ["T" * 20, "u"],
        request_id=4,
    )
    assert response["id"] == 4
    assert response["success"] is False
    assert response["error"]["kind"] == "K"
    assert response["error"]["cellIndex"] == 2
    assert response["error"]["ename"] == "E" * 20
    assert response["error"]["traceback"] == ["T" * 20, "u"]
    truncated = protocol.error_response(
        None, 0.0, "K", "E", "V", -1, ["x" * 9000], request_id=True, max_error_text=10
    )
    assert truncated["error"]["ename"] == "E"
    assert truncated["error"]["evalue"] == "V"
    assert truncated["error"]["traceback"] == ["x" * 10]
    assert "id" not in truncated
    huge_id = protocol.error_response(
        None, 0.0, "K", "E", "V", -1, request_id=10**400
    )
    assert "id" not in huge_id
    many = protocol.error_response(None, 0.0, "K", "E", "V", -1, ["x"] * 205)
    assert len(many["error"]["traceback"]) == 200
    protocol.report_warning("scope", ValueError("bad"))
    err = capsys.readouterr().err
    assert err == "opencode-ipynb helper: scope: ValueError: bad\n"


def test_start_parent_watchdog_resolves_exit_at_call_time(monkeypatch):
    calls = []
    done = threading.Event()

    def fake_exit(code):
        calls.append(code)
        done.set()

    monkeypatch.setattr(os, "_exit", fake_exit)
    monkeypatch.setattr(runtime.os, "getppid", lambda: 123)
    runtime.start_parent_watchdog(
        watch_parent_fn=lambda parent: calls.append(parent),
        active_client_getter=lambda: None,
        kill_kernel_process_group_fn=lambda client: None,
        report_warning_fn=lambda *args: None,
    )
    assert done.wait(2)
    assert calls == [123, 0]


def test_cancel_ids_are_bounded():
    import io
    import threading

    lines = [json.dumps({"mode": "cancel", "id": i}) + "\n" for i in range(3000)]
    stream = io.StringIO("".join(lines))
    cancelled = set()
    closed = threading.Event()
    requests = runtime.start_request_reader(
        None,
        threading.Event(),
        cancelled,
        stdin=stream,
        stdin_closed=closed,
        is_int_fn=protocol.is_int,
        kill_kernel_process_group_fn=lambda client: None,
        report_warning_fn=lambda *args: None,
    )
    assert requests.get(timeout=2) is None
    assert closed.is_set()
    assert len(cancelled) <= 1024


def test_reader_discards_queued_request_and_kills_kernel_on_shutdown():
    stream = io.StringIO(
        json.dumps({"id": 1, "mode": "cell", "cellIndex": 0})
        + "\n"
        + json.dumps({"mode": "shutdown"})
        + "\n"
    )
    killed = []
    killed_event = threading.Event()

    def kill(client):
        killed.append(client)
        killed_event.set()

    client = object()
    requests = runtime.start_request_reader(
        client,
        threading.Event(),
        set(),
        stdin=stream,
        stdin_closed=threading.Event(),
        is_int_fn=protocol.is_int,
        kill_kernel_process_group_fn=kill,
        report_warning_fn=lambda *args: None,
    )
    assert killed_event.wait(2)
    assert killed == [client]
    assert requests.get(timeout=2) is None


def test_reader_discards_queued_request_and_kills_kernel_on_eof():
    stream = io.StringIO(json.dumps({"id": 1, "mode": "cell", "cellIndex": 0}) + "\n")
    killed = []
    killed_event = threading.Event()

    def kill(client):
        killed.append(client)
        killed_event.set()

    client = object()
    closed = threading.Event()
    requests = runtime.start_request_reader(
        client,
        threading.Event(),
        set(),
        stdin=stream,
        stdin_closed=closed,
        is_int_fn=protocol.is_int,
        kill_kernel_process_group_fn=kill,
        report_warning_fn=lambda *args: None,
    )
    assert killed_event.wait(2)
    assert closed.is_set()
    assert killed == [client]
    assert requests.get(timeout=2) is None


def test_pid_namespace_mapping_for_descendants_and_reported_kernel_pid(monkeypatch):
    monkeypatch.setattr(processes, "_host_self_pid", lambda: 500)
    monkeypatch.setattr(
        processes,
        "_proc_parent_map",
        lambda: {500: 400, 700: 500, 701: 700, 702: 700, 703: 701},
    )
    nspids = {
        500: [500, 1],
        700: [700, 3],
        701: [701, 4],
        702: [702, 5],
        703: [703, 6],
    }
    monkeypatch.setattr(
        processes, "_read_proc_nspid", lambda host_pid: nspids.get(host_pid)
    )
    monkeypatch.setattr(processes.os, "getpid", lambda: 1)
    assert set(processes.descendant_pids(3)) == {4, 5, 6}
    assert processes.descendant_pids(4) == [6]
    assert processes.descendant_pids(99) == []
    assert processes.reported_kernel_pid_for(3) == 700
    assert processes.reported_kernel_pid_for(1) == 500
    assert processes.reported_kernel_pid_for(99) is None
    assert processes.reported_kernel_pid_for(None) is None
    monkeypatch.setattr(processes, "_host_self_pid", lambda: None)
    assert set(processes.descendant_pids(700)) == {701, 702, 703}
    assert processes.reported_kernel_pid_for(700) == 700


def test_descendants_from_map_handles_parent_cycles():
    assert processes._descendants_from_map(1, {1: 2, 2: 1}) == [2]
    assert set(processes._descendants_from_map(1, {1: 3, 2: 1, 3: 2})) == {2, 3}


def test_report_pid_returns_none_when_namespace_mapping_unavailable(monkeypatch):
    monkeypatch.setattr(processes, "_host_self_pid", lambda: 500)
    monkeypatch.setattr(processes, "_read_proc_nspid", lambda host_pid: None)
    assert processes.reported_kernel_pid_for(3) is None


def test_watch_parent_tracks_host_parent_when_pid_namespace_parent_is_zero(monkeypatch):
    values = iter([100, 100, 101])
    sleeps = []
    monkeypatch.setattr(runtime, "_host_parent_pid", lambda: next(values))
    runtime.watch_parent(
        0,
        platform="linux",
        stdin_closed=threading.Event(),
        sleep_fn=sleeps.append,
    )
    assert sleeps == [0.25]


def _fake_nbclient_module(monkeypatch, client_cls):
    module = types.ModuleType("nbclient")
    module.NotebookClient = client_cls
    monkeypatch.setitem(sys.modules, "nbclient", module)
    return module


def _fake_nbformat_module(monkeypatch, cells, metadata=None, read_error=None):
    module = types.ModuleType("nbformat")
    calls = []

    def read(file_path, as_version):
        calls.append((file_path, as_version))
        if read_error is not None:
            raise read_error
        return SimpleNamespace(
            cells=cells,
            metadata={} if metadata is None else metadata,
        )

    module.read = read
    monkeypatch.setitem(sys.modules, "nbformat", module)
    return calls


class _SetupContext:
    def __init__(self, client):
        self.client = client

    def __enter__(self):
        return self.client

    def __exit__(self, exc_type, exc, tb):
        return False


def _summary_recorder():
    calls = []

    def build(**kwargs):
        calls.append(kwargs)
        return {
            "cellIndex": kwargs["cell_index"],
            "status": kwargs["status"],
            "durationMs": kwargs["duration_ms"],
            "maxOutputChars": kwargs["max_output_chars"],
            "includeRaw": kwargs["include_raw"],
        }

    return calls, build


def test_env_read_notebook_raw_and_errors(tmp_path):
    good = tmp_path / "good.ipynb"
    good.write_text(json.dumps({"cells": [], "metadata": {}}), encoding="utf-8")
    assert env.read_notebook_raw(str(good)) == {"cells": [], "metadata": {}}

    root_array = tmp_path / "array.ipynb"
    root_array.write_text("[]", encoding="utf-8")
    with pytest.raises(ValueError, match="notebook root must be a JSON object"):
        env.read_notebook_raw(str(root_array))

    invalid = tmp_path / "invalid.ipynb"
    invalid.write_text("{bad", encoding="utf-8")
    with pytest.raises(json.JSONDecodeError):
        env.read_notebook_raw(str(invalid))

    with pytest.raises(FileNotFoundError):
        env.read_notebook_raw(str(tmp_path / "missing.ipynb"))


def test_env_run_pip_freeze_uses_isolated_environment_and_filters(monkeypatch, capsys):
    monkeypatch.setenv("PYTHONPATH", "/should/be/removed")
    monkeypatch.setenv("PYTHONHOME", "/also/removed")
    monkeypatch.setenv("OPENCODE_TEST_KEEP", "keep")
    captured = {}

    def fake_check_output(cmd, **kwargs):
        captured["cmd"] = cmd
        captured.update(kwargs)
        assert os.path.isdir(kwargs["cwd"])
        assert os.path.basename(kwargs["cwd"]).startswith("opencode-ipynb-pip-")
        return b" package==1 \n\n   \nsecond==2\n\xff\n"

    monkeypatch.setattr(env.subprocess, "check_output", fake_check_output)
    lines = env.run_pip_freeze("/usr/bin/python3", timeout_s=7, code="print('x')")
    assert lines == ["package==1", "second==2", "\ufffd"]
    assert captured["cmd"] == ["/usr/bin/python3", "-E", "-c", "print('x')"]
    assert captured["timeout"] == 7
    assert captured["stderr"] is env.subprocess.PIPE
    assert captured["env"]["OPENCODE_TEST_KEEP"] == "keep"
    assert "PYTHONPATH" not in captured["env"]
    assert "PYTHONHOME" not in captured["env"]
    assert not os.path.isdir(captured["cwd"])

    def fake_default(cmd, **kwargs):
        captured["default_cmd"] = cmd
        captured["default_timeout"] = kwargs["timeout"]
        return b"ok==1\n"

    monkeypatch.setattr(env.subprocess, "check_output", fake_default)
    assert env.run_pip_freeze("python") == ["ok==1"]
    assert captured["default_cmd"] == ["python", "-E", "-c", env.PIP_FREEZE_CODE]
    assert "freeze" in captured["default_cmd"][3]
    assert "--local" in captured["default_cmd"][3]
    assert captured["default_timeout"] == 30

    def raise_called_process_error(*args, **kwargs):
        raise subprocess.CalledProcessError(2, ["python"])

    monkeypatch.setattr(env.subprocess, "check_output", raise_called_process_error)
    assert env.run_pip_freeze("python") == []
    assert (
        "opencode-ipynb helper: running pip freeze: CalledProcessError"
        in capsys.readouterr().err
    )

    def raise_timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(["python"], 2)

    monkeypatch.setattr(env.subprocess, "check_output", raise_timeout)
    with pytest.raises(subprocess.TimeoutExpired):
        env.run_pip_freeze("python", timeout_s=2)


def test_env_kernel_env_filters_extra_entries(monkeypatch):
    monkeypatch.setenv("OPENCODE_TEST_BASE", "base")
    result = env.kernel_env(
        {
            "kernelEnv": {
                "NEW": "value",
                "OPENCODE_TEST_BASE": "override",
                "NUM": 1,
                2: "x",
                "LIST": ["v"],
            }
        }
    )
    assert result["NEW"] == "value"
    assert result["OPENCODE_TEST_BASE"] == "override"
    assert "NUM" not in result and "LIST" not in result and 2 not in result
    result["ONLY_IN_COPY"] = "x"
    assert "ONLY_IN_COPY" not in os.environ
    for extra in (None, [], "x", 5):
        current = env.kernel_env({"kernelEnv": extra})
        assert current["OPENCODE_TEST_BASE"] == "base"
    assert env.kernel_env({})["OPENCODE_TEST_BASE"] == "base"


@pytest.mark.parametrize(
    ("notebook", "expected"),
    [
        ({}, (None, None, None)),
        ({"metadata": None}, (None, None, None)),
        ({"metadata": []}, (None, None, None)),
        ({"metadata": "text"}, (None, None, None)),
        ({"metadata": {"kernelspec": None, "language_info": None}}, (None, None, None)),
        ({"metadata": {"kernelspec": "x", "language_info": "y"}}, (None, None, None)),
        (
            {
                "metadata": {
                    "kernelspec": {"display_name": 1, "name": None},
                    "language_info": {"name": 2},
                }
            },
            (None, None, None),
        ),
        (
            {
                "metadata": {
                    "kernelspec": {"display_name": "Python 3", "name": "python3"},
                    "language_info": {"name": "python"},
                }
            },
            ("Python 3", "python3", "python"),
        ),
        (
            {
                "metadata": {
                    "kernelspec": {"name": "k"},
                    "language_info": {"name": "py"},
                }
            },
            (None, "k", "py"),
        ),
        (
            {"metadata": {"kernelspec": {"display_name": "d"}, "language_info": {}}},
            ("d", None, None),
        ),
    ],
)
def test_env_build_env_report_metadata(monkeypatch, notebook, expected):
    seen = []
    monkeypatch.setattr(env.time, "time", lambda: 5.25)
    report = env.build_env_report(
        "nb.ipynb",
        5.0,
        read_notebook_raw_fn=lambda path: notebook,
        run_pip_freeze_fn=lambda executable: seen.append(executable) or ["pkg==1"],
    )
    assert seen == [sys.executable]
    assert report["success"] is True
    assert report["executedCells"] == []
    assert report["outputs"] == []
    assert report["durationMs"] == 250
    assert report["env"] == {
        "kernelDisplayName": expected[0],
        "kernelName": expected[1],
        "language": expected[2],
        "pythonVersion": sys.version.split()[0],
        "pythonExecutable": sys.executable,
        "platform": sys.platform,
        "pipFreeze": ["pkg==1"],
    }


def test_env_build_env_report_read_errors(monkeypatch):
    monkeypatch.setattr(env.time, "time", lambda: 10.0)

    def raise_missing(path):
        raise FileNotFoundError(path)

    missing = env.build_env_report(
        "missing.ipynb",
        9.5,
        read_notebook_raw_fn=raise_missing,
        run_pip_freeze_fn=lambda executable: [],
    )
    assert missing["success"] is False
    assert "id" not in missing
    assert missing["error"]["kind"] == "PythonRunnerError"
    assert missing["error"]["ename"] == "FileNotFoundError"
    assert missing["error"]["evalue"] == "Notebook not found: missing.ipynb"
    assert missing["error"]["cellIndex"] == -1

    def raise_json(path):
        raise json.JSONDecodeError("bad token", "{", 1)

    bad_json = env.build_env_report(
        "bad.ipynb",
        9.5,
        read_notebook_raw_fn=raise_json,
        run_pip_freeze_fn=lambda executable: [],
    )
    assert bad_json["error"]["ename"] == "JSONDecodeError"
    assert bad_json["error"]["evalue"] == (
        "Notebook is not valid JSON (bad.ipynb): bad token at line 1 col 2"
    )
    assert bad_json["error"]["cellIndex"] == -1

    def raise_value(path):
        raise ValueError("boom")

    generic = env.build_env_report(
        "broken.ipynb",
        9.5,
        read_notebook_raw_fn=raise_value,
        run_pip_freeze_fn=lambda executable: [],
    )
    assert generic["error"]["ename"] == "ValueError"
    assert generic["error"]["evalue"] == "Failed to read notebook broken.ipynb: boom"
    assert any("ValueError: boom" in line for line in generic["error"]["traceback"])


def test_env_build_env_report_pip_errors():
    def raise_timeout(executable):
        raise subprocess.TimeoutExpired(["pip"], 12)

    timed_out = env.build_env_report(
        "nb.ipynb",
        time.time(),
        read_notebook_raw_fn=lambda path: {"metadata": {}},
        run_pip_freeze_fn=raise_timeout,
    )
    assert timed_out["success"] is False
    assert timed_out["error"]["ename"] == "TimeoutExpired"
    assert timed_out["error"]["evalue"] == "`pip freeze --local` timed out after 12s"
    assert timed_out["error"]["cellIndex"] == -1

    def raise_runtime(executable):
        raise RuntimeError("no pip")

    failed = env.build_env_report(
        "nb.ipynb",
        time.time(),
        read_notebook_raw_fn=lambda path: {"metadata": {}},
        run_pip_freeze_fn=raise_runtime,
    )
    assert failed["error"]["ename"] == "RuntimeError"
    assert failed["error"]["evalue"] == "Failed to run `pip freeze --local`: no pip"
    assert any("RuntimeError: no pip" in line for line in failed["error"]["traceback"])


def test_serve_request_mismatch_validation_and_env_branches(monkeypatch):
    nb = SimpleNamespace(cells=[], metadata={})
    client = SimpleNamespace()
    monkeypatch.setattr(serve_request.time, "time", lambda: 20.0)

    mismatch = serve_request.run_serve_request(
        {"id": 5, "filePath": "/tmp/other.ipynb", "mode": "all"},
        client,
        nb,
        "/tmp/actual.ipynb",
    )
    assert mismatch["id"] == 5
    assert mismatch["success"] is False
    assert mismatch["error"]["ename"] == "NotebookMismatch"
    assert mismatch["error"]["evalue"] == (
        "request names /tmp/other.ipynb, but this kernel serves /tmp/actual.ipynb"
    )
    assert mismatch["error"]["cellIndex"] == -1

    validated = []

    def fail_validation(req):
        validated.append(req)
        raise ValueError("bad request")

    invalid = serve_request.run_serve_request(
        {"id": "not-int", "mode": "all"},
        client,
        nb,
        "/tmp/actual.ipynb",
        validate_request_fn=fail_validation,
    )
    assert validated and validated[0]["filePath"] == "/tmp/actual.ipynb"
    assert "id" not in invalid
    assert invalid["error"]["ename"] == "ValueError"
    assert invalid["error"]["evalue"] == "bad request"
    assert invalid["error"]["cellIndex"] == -1

    env_calls = []

    def fake_env_report(path, started):
        env_calls.append((path, started))
        return {"success": True, "env": {}}

    env_response = serve_request.run_serve_request(
        {"id": 9, "filePath": "/tmp/actual.ipynb", "mode": "env"},
        client,
        nb,
        "/tmp/actual.ipynb",
        build_env_report_fn=fake_env_report,
    )
    assert env_response == {"success": True, "env": {}, "id": 9}
    assert env_calls == [("/tmp/actual.ipynb", 20.0)]

    env_no_id = serve_request.run_serve_request(
        {"id": True, "filePath": "/tmp/actual.ipynb", "mode": "env"},
        client,
        nb,
        "/tmp/actual.ipynb",
        build_env_report_fn=fake_env_report,
    )
    assert "id" not in env_no_id

    env_calls.clear()
    huge_id = serve_request.run_serve_request(
        {"id": 10**400, "filePath": "/tmp/actual.ipynb", "mode": "env"},
        client,
        nb,
        "/tmp/actual.ipynb",
        build_env_report_fn=fake_env_report,
    )
    assert huge_id["success"] is False
    assert huge_id["error"]["ename"] == "ValueError"
    assert "id" not in huge_id
    assert env_calls == []

    _fake_nbformat_module(monkeypatch, cells=[])
    huge_range = serve_request.run_serve_request(
        {"id": 10, "filePath": "/tmp/actual.ipynb", "mode": "range", "start": 0, "end": 10**400},
        client,
        nb,
        "/tmp/actual.ipynb",
        select_cell_indexes_fn=validation.select_cell_indexes,
    )
    assert huge_range["success"] is False
    assert huge_range["id"] == 10
    assert huge_range["error"]["ename"] == "ValueError"


def test_serve_request_reload_errors_and_serve_mode(monkeypatch):
    nb = SimpleNamespace(cells=[], metadata={})
    client = SimpleNamespace()
    monkeypatch.setattr(serve_request.time, "time", lambda: 30.0)

    monkeypatch.setitem(sys.modules, "nbformat", None)
    missing = serve_request.run_serve_request(
        {"id": 4, "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
    )
    assert missing["id"] == 4
    assert missing["error"]["ename"] == "ModuleNotFoundError"
    assert "Failed to reload notebook n.ipynb:" in missing["error"]["evalue"]
    assert missing["error"]["cellIndex"] == -1
    assert missing["error"]["traceback"]

    calls = _fake_nbformat_module(
        monkeypatch, cells=[], metadata={"k": "v"}, read_error=RuntimeError("broken")
    )
    failed = serve_request.run_serve_request(
        {"id": "x", "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
    )
    assert calls == [("n.ipynb", 4)]
    assert "id" not in failed
    assert failed["error"]["ename"] == "RuntimeError"
    assert failed["error"]["evalue"] == "Failed to reload notebook n.ipynb: broken"
    assert any("RuntimeError: broken" in line for line in failed["error"]["traceback"])

    fresh_cells = [{"cell_type": "markdown", "source": "hi"}]
    fresh_metadata = {"meta": 1}
    calls = _fake_nbformat_module(
        monkeypatch, cells=fresh_cells, metadata=fresh_metadata
    )
    serve_mode = serve_request.run_serve_request(
        {"id": 8, "filePath": "n.ipynb", "mode": "serve"},
        client,
        nb,
        "n.ipynb",
    )
    assert calls == [("n.ipynb", 4)]
    assert nb.cells == fresh_cells and nb.metadata == fresh_metadata
    assert serve_mode["id"] == 8
    assert serve_mode["error"]["ename"] == "InvalidRequest"
    assert "only valid as the first request" in serve_mode["error"]["evalue"]

    zero = serve_request.run_serve_request(
        {"id": "bad", "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [],
    )
    assert "id" not in zero
    assert zero["success"] is True
    assert zero["executedCells"] == [] and zero["outputs"] == []
    monkeypatch.setattr(serve_request.time, "time", iter([31.5, 33.0]).__next__)
    zero_timed = serve_request.run_serve_request(
        {"id": 12, "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [],
    )
    assert zero_timed["id"] == 12
    assert zero_timed["durationMs"] == 1500


def test_serve_request_selection_and_non_code_early_responses(monkeypatch):
    nb = SimpleNamespace(cells=[], metadata={})
    client = SimpleNamespace()
    _fake_nbformat_module(
        monkeypatch, cells=[{"cell_type": "markdown", "source": "text"}]
    )

    def raise_selection(req, total):
        raise ValueError("bad selection")

    bad = serve_request.run_serve_request(
        {"id": 3, "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=raise_selection,
    )
    assert bad["id"] == 3
    assert bad["error"]["ename"] == "ValueError"
    assert bad["error"]["evalue"] == "bad selection"
    assert bad["error"]["cellIndex"] == -1

    non_code = serve_request.run_serve_request(
        {"id": 6, "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0],
    )
    assert non_code == {
        "success": True,
        "executedCells": [],
        "durationMs": non_code["durationMs"],
        "outputs": [],
        "id": 6,
    }
    assert isinstance(non_code["durationMs"], int)
    non_code_no_id = serve_request.run_serve_request(
        {"id": "x", "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0],
    )
    assert "id" not in non_code_no_id


@pytest.mark.parametrize(
    ("extra_req", "expected_include_raw"),
    [
        ({}, False),
        ({"save": True}, True),
        ({"includeRawOutputs": True}, True),
        ({"save": False, "includeRawOutputs": True}, True),
    ],
)
def test_serve_request_all_skipped_cells_builds_summaries(
    monkeypatch, extra_req, expected_include_raw
):
    cells = [
        {"cell_type": "code", "source": " ", "metadata": {}},
        {"cell_type": "markdown", "source": "# title"},
        {
            "cell_type": "code",
            "source": "x = 1",
            "metadata": {"tags": ["skip-execution"]},
        },
    ]
    _fake_nbformat_module(monkeypatch, cells=cells)
    nb = SimpleNamespace(cells=[], metadata={})
    client = SimpleNamespace()
    summary_calls, build_summary = _summary_recorder()
    cap_calls = []
    monkeypatch.setattr(
        serve_request.time, "time", iter([10.0, 10.25, 20.0, 20.5, 30.0, 30.5]).__next__
    )

    response = serve_request.run_serve_request(
        {
            "id": 2,
            "filePath": "n.ipynb",
            "mode": "all",
            "maxOutputChars": 555,
            **extra_req,
        },
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 1, 2],
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
    )
    assert response["success"] is True
    assert response["executedCells"] == []
    assert response["id"] == 2
    assert response["durationMs"] == 250
    assert [call["cell_index"] for call in summary_calls] == [0, 2]
    assert [call["status"] for call in summary_calls] == ["skipped", "skipped"]
    assert [call["duration_ms"] for call in summary_calls] == [0, 0]
    assert [call["max_output_chars"] for call in summary_calls] == [555, 555]
    assert [call["include_raw"] for call in summary_calls] == [expected_include_raw] * 2
    assert cap_calls == [response["outputs"]]

    summary_calls.clear()
    cap_calls.clear()
    no_code = serve_request.run_serve_request(
        {"id": 2, "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [1],
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
    )
    assert summary_calls == [] and cap_calls == []
    assert no_code["outputs"] == []
    skipped_no_id = serve_request.run_serve_request(
        {"id": "x", "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 2],
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
    )
    assert "id" not in skipped_no_id
    assert len(skipped_no_id["outputs"]) == 2


@pytest.mark.parametrize(
    ("extra_req", "expected_include_raw"),
    [
        ({}, False),
        ({"save": True}, True),
        ({"includeRawOutputs": True}, True),
        ({"save": False, "includeRawOutputs": False}, False),
    ],
)
def test_serve_request_executes_executable_cells(
    monkeypatch, extra_req, expected_include_raw
):
    cells = [
        {"cell_type": "code", "source": "a = 1", "metadata": {}},
        {"cell_type": "markdown", "source": "text"},
        {"cell_type": "code", "source": " ", "metadata": {}},
        {"cell_type": "code", "source": "b = 2", "metadata": {}},
    ]
    _fake_nbformat_module(monkeypatch, cells=cells)
    nb = SimpleNamespace(cells=[], metadata={})
    executed = []
    timeouts = []

    class Client:
        def __init__(self):
            self._timeout = None

        @property
        def timeout(self):
            return self._timeout

        @timeout.setter
        def timeout(self, value):
            self._timeout = value
            timeouts.append(value)

        def execute_cell(self, cell, idx):
            executed.append((idx, cell))

    client = Client()
    summary_calls, build_summary = _summary_recorder()
    cap_calls = []
    kill_calls = []
    teardown_calls = []
    monkeypatch.setattr(serve_request.time, "time", iter([100.0, 101.5]).__next__)
    monkeypatch.setattr(
        serve_request.time, "monotonic", iter([5.0, 5.25, 6.0, 6.5]).__next__
    )

    response = serve_request.run_serve_request(
        {
            "id": 11,
            "filePath": "n.ipynb",
            "mode": "all",
            "timeoutMs": 2500,
            **extra_req,
        },
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 1, 2, 3],
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
        teardown_client_fn=lambda target: teardown_calls.append(target),
    )
    assert executed == [(0, cells[0]), (3, cells[3])]
    assert timeouts == [3]
    assert response["success"] is True
    assert response["executedCells"] == [0, 3]
    assert response["durationMs"] == 1500
    assert response["id"] == 11
    assert [call["cell_index"] for call in summary_calls] == [0, 2, 3]
    assert [call["status"] for call in summary_calls] == ["ok", "skipped", "ok"]
    assert [call["duration_ms"] for call in summary_calls] == [250, 0, 500]
    assert [call["max_output_chars"] for call in summary_calls] == [
        12_000,
        12_000,
        12_000,
    ]
    assert [call["include_raw"] for call in summary_calls] == [expected_include_raw] * 3
    assert cap_calls == [response["outputs"]]
    assert kill_calls == [] and teardown_calls == []


def test_serve_request_reports_timeout_seconds_and_timeout_setter_failures(
    monkeypatch, capsys
):
    cells = [{"cell_type": "code", "source": "x", "metadata": {}}]
    _fake_nbformat_module(monkeypatch, cells=cells)
    nb = SimpleNamespace(cells=[], metadata={})
    executed = []

    class Client:
        def execute_cell(self, cell, idx):
            executed.append(idx)

        @property
        def timeout(self):
            return None

        @timeout.setter
        def timeout(self, value):
            raise RuntimeError("cannot set timeout")

    timeout_calls = []
    response = serve_request.run_serve_request(
        {"filePath": "n.ipynb", "mode": "all"},
        Client(),
        nb,
        "n.ipynb",
        timeout_seconds_fn=lambda ms: timeout_calls.append(ms) or 77,
        select_cell_indexes_fn=lambda req, total: [0],
    )
    assert executed == [0]
    assert timeout_calls == [120_000]
    assert (
        "opencode-ipynb helper: setting kernel timeout: RuntimeError: cannot set timeout"
        in capsys.readouterr().err
    )
    assert response["success"] is True
    assert "id" not in response


def test_serve_request_cell_failure_index_and_kernel_teardown(monkeypatch):
    cells = [
        {"cell_type": "code", "source": "first", "metadata": {}},
        {"cell_type": "code", "source": ["sec", "ond"], "metadata": {}},
        {"cell_type": "code", "source": "third", "metadata": {}},
    ]
    _fake_nbformat_module(monkeypatch, cells=cells)
    nb = SimpleNamespace(cells=[], metadata={})
    kill_calls = []
    teardown_calls = []
    monkeypatch.setattr(serve_request.time, "time", lambda: 50.0)

    class Boom(Exception):
        pass

    class ListSourceClient:
        def __init__(self):
            self.timeout = None

        def execute_cell(self, cell, idx):
            raise Boom("failed during second cell")

    client = ListSourceClient()
    response = serve_request.run_serve_request(
        {"id": 21, "filePath": "n.ipynb", "mode": "all"},
        client,
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 1, 2],
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
        teardown_client_fn=lambda target: teardown_calls.append(target),
    )
    assert response["error"]["ename"] == "Boom"
    assert response["error"]["cellIndex"] == 1
    assert response["id"] == 21
    assert kill_calls == [] and teardown_calls == []

    class NegativeIndexClient:
        def __init__(self):
            self.timeout = None

        def execute_cell(self, cell, idx):
            error = Boom("boom in third source")
            error.cell_index = -2
            raise error

    response = serve_request.run_serve_request(
        {"id": 22, "filePath": "n.ipynb", "mode": "all"},
        NegativeIndexClient(),
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 1, 2],
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
        teardown_client_fn=lambda target: teardown_calls.append(target),
    )
    assert response["error"]["cellIndex"] == 2
    assert response["id"] == 22
    assert kill_calls == [] and teardown_calls == []

    class ValidIndexError(Exception):
        pass

    class IndexedClient:
        def __init__(self):
            self.timeout = None

        def execute_cell(self, cell, idx):
            error = ValidIndexError("explicit cell")
            error.cell_index = 2
            raise error

    response = serve_request.run_serve_request(
        {"id": 23, "filePath": "n.ipynb", "mode": "all"},
        IndexedClient(),
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 1, 2],
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert response["error"]["cellIndex"] == 2
    assert response["id"] == 23

    fallback_nb = SimpleNamespace(
        cells=[
            {"cell_type": "code", "source": "alpha", "metadata": {}},
            {"cell_type": "code", "source": "beta", "metadata": {}},
        ],
        metadata={},
    )
    _fake_nbformat_module(monkeypatch, cells=fallback_nb.cells)

    class UnrelatedFailureClient:
        def __init__(self):
            self.timeout = None

        def execute_cell(self, cell, idx):
            raise Boom("nothing matches")

    response = serve_request.run_serve_request(
        {"id": 24, "filePath": "n.ipynb", "mode": "all"},
        UnrelatedFailureClient(),
        fallback_nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [1, 0],
    )
    assert response["error"]["ename"] == "Boom"
    assert response["error"]["cellIndex"] == 1
    assert response["id"] == 24


def test_serve_request_kernel_broken_and_timeout_exceptions(monkeypatch):
    cells = [{"cell_type": "code", "source": "x = 1", "metadata": {}}]
    _fake_nbformat_module(monkeypatch, cells=cells)
    nb = SimpleNamespace(cells=[], metadata={})

    class DeadKernelError(Exception):
        pass

    class KernelRestartRequired(Exception):
        pass

    class CellTimeoutError(Exception):
        pass

    for exc_type, message in (
        (DeadKernelError, "kernel died during execution"),
        (KernelRestartRequired, "kernel died during execution"),
        (CellTimeoutError, "kernel stopped after a cell timeout"),
    ):

        class Client:
            def __init__(self):
                self.timeout = None

            def execute_cell(self, cell, idx):
                raise exc_type("cell exploded")

        client = Client()
        kill_calls = []
        teardown_calls = []
        with pytest.raises(serve_request.KernelBroken, match=message) as info:
            serve_request.run_serve_request(
                {"id": 31, "filePath": "n.ipynb", "mode": "all"},
                client,
                nb,
                "n.ipynb",
                select_cell_indexes_fn=lambda req, total: [0],
                kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
                teardown_client_fn=lambda target: teardown_calls.append(target),
            )
        assert str(info.value) == message
        assert kill_calls == [(client,)]
        assert teardown_calls == [client]


def test_serve_request_timeout_argument_defaults(monkeypatch):
    cells = [{"cell_type": "code", "source": "x", "metadata": {}}]
    _fake_nbformat_module(monkeypatch, cells=cells)
    nb = SimpleNamespace(cells=[], metadata={})
    calls = []

    class Client:
        def __init__(self):
            self._timeout = None

        @property
        def timeout(self):
            return self._timeout

        @timeout.setter
        def timeout(self, value):
            self._timeout = value
            calls.append(value)

        def execute_cell(self, cell, idx):
            if idx == 0:
                raise ValueError("first")
            raise AssertionError("unexpected")

    response = serve_request.run_serve_request(
        {"filePath": "n.ipynb", "mode": "all"},
        Client(),
        nb,
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0],
        timeout_seconds_fn=lambda ms: calls.append(ms) or 9,
    )
    assert calls == [120_000, 9]
    assert response["error"]["cellIndex"] == 0


def test_one_shot_selection_and_empty_responses(monkeypatch):
    _fake_nbclient_module(monkeypatch, object)
    nb = SimpleNamespace(cells=[{"cell_type": "code", "source": "x", "metadata": {}}])

    def raise_selection(req, total):
        raise ValueError("cannot select")

    failed = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=raise_selection,
    )
    assert failed["success"] is False
    assert failed["error"]["kind"] == "PythonRunnerError"
    assert failed["error"]["ename"] == "ValueError"
    assert failed["error"]["evalue"] == "cannot select"
    assert failed["error"]["cellIndex"] == -1

    monkeypatch.setattr(one_shot.time, "time", lambda: 10.5)
    empty = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        10.0,
        select_cell_indexes_fn=lambda req, total: [],
    )
    assert empty == {
        "success": True,
        "executedCells": [],
        "durationMs": 500,
        "saved": False,
        "outputs": [],
    }


@pytest.mark.parametrize(
    ("extra_req", "expected_include_raw"),
    [
        ({}, False),
        ({"save": True}, True),
        ({"includeRawOutputs": True}, True),
        ({"save": False, "includeRawOutputs": True}, True),
    ],
)
def test_one_shot_executes_cells_and_builds_summaries(
    monkeypatch, extra_req, expected_include_raw
):
    cells = [
        {"cell_type": "code", "source": "a = 1", "metadata": {}},
        {"cell_type": "markdown", "source": "text"},
        {"cell_type": "code", "source": " ", "metadata": {}},
        {"cell_type": "code", "source": "b = 2", "metadata": {}},
    ]
    nb = SimpleNamespace(cells=cells, metadata={})
    created = []
    executed = []
    setups = []

    class Client:
        def __init__(self, *args, **kwargs):
            self.args = args
            self.kwargs = kwargs
            created.append(self)
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            setups.append((self, env))
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            executed.append((idx, cell))

    _fake_nbclient_module(monkeypatch, Client)
    summary_calls, build_summary = _summary_recorder()
    cap_calls = []
    kill_calls = []
    active_calls = []
    timeout_calls = []
    kernel_name_calls = []
    env_calls = []
    clock = iter([100.0, 108.0, 108.0, 108.25, 108.5, 109.0, 109.5])
    monkeypatch.setattr(one_shot.time, "time", lambda: 200.75)
    monkeypatch.setattr(one_shot.time, "monotonic", clock.__next__)

    response = one_shot.run_nbclient(
        {
            "mode": "all",
            "timeoutMs": 2000,
            "maxOutputChars": 321,
            "kernelEnv": {"K": "V"},
            **extra_req,
        },
        nb,
        "dir/n.ipynb",
        200.0,
        select_cell_indexes_fn=lambda req, total: [0, 1, 2, 3],
        timeout_seconds_fn=lambda ms: timeout_calls.append(ms) or 2,
        resolve_kernel_name_fn=lambda req, notebook: (
            kernel_name_calls.append((req, notebook)) or "python"
        ),
        kernel_env_fn=lambda req: env_calls.append(req) or {"KERNEL": "ENV"},
        get_kernel_pid_fn=lambda client: 4321,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
        set_active_client_fn=lambda client: active_calls.append(client),
    )
    # monotonic values: deadline calc 100; cell0 check 108 (== deadline), start108, end108.25; cell3 check108.5, start109, end109.5
    assert response["success"] is True
    assert response["executedCells"] == [0, 3]
    assert response["durationMs"] == 750
    assert response["saved"] is False
    assert response["outputs"] == [
        {
            "cellIndex": 0,
            "status": "ok",
            "durationMs": 250,
            "maxOutputChars": 321,
            "includeRaw": expected_include_raw,
        },
        {
            "cellIndex": 2,
            "status": "skipped",
            "durationMs": 0,
            "maxOutputChars": 321,
            "includeRaw": expected_include_raw,
        },
        {
            "cellIndex": 3,
            "status": "ok",
            "durationMs": 500,
            "maxOutputChars": 321,
            "includeRaw": expected_include_raw,
        },
    ]
    assert timeout_calls == [2000]
    assert kernel_name_calls and kernel_name_calls[0][1] is nb
    assert env_calls == [
        {
            "mode": "all",
            "timeoutMs": 2000,
            "maxOutputChars": 321,
            "kernelEnv": {"K": "V"},
            **extra_req,
        }
    ]
    assert len(created) == 1
    client = created[0]
    assert client.args == (nb,)
    assert client.kwargs == {
        "timeout": 2,
        "kernel_name": "python",
        "resources": {
            "metadata": {"path": os.path.dirname(os.path.abspath("dir/n.ipynb"))}
        },
    }
    assert setups == [(client, {"KERNEL": "ENV"})]
    assert active_calls == [client]
    assert executed == [(0, cells[0]), (3, cells[3])]
    assert kill_calls == [(client, 4321)]
    assert [call["cell_index"] for call in summary_calls] == [0, 2, 3]
    assert [call["status"] for call in summary_calls] == ["ok", "skipped", "ok"]
    assert [call["duration_ms"] for call in summary_calls] == [250, 0, 500]
    assert [call["max_output_chars"] for call in summary_calls] == [321, 321, 321]
    assert [call["include_raw"] for call in summary_calls] == [expected_include_raw] * 3
    assert cap_calls == [response["outputs"]]


def test_one_shot_deadline_equality_is_not_a_timeout(monkeypatch):
    cells = [{"cell_type": "code", "source": "x", "metadata": {}}]
    nb = SimpleNamespace(cells=cells, metadata={})
    executed = []
    kill_calls = []

    class Client:
        def __init__(self, *args, **kwargs):
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            executed.append(idx)

    _fake_nbclient_module(monkeypatch, Client)
    # timeoutMs=0 -> budget 5.003; base 100 => deadline 105.003; check equal proceeds.
    monkeypatch.setattr(
        one_shot.time, "monotonic", iter([100.0, 105.003, 105.003, 105.503]).__next__
    )
    response = one_shot.run_nbclient(
        {"mode": "all", "timeoutMs": 0},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0],
        timeout_seconds_fn=lambda ms: 1,
        get_kernel_pid_fn=lambda client: 555,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert executed == [0]
    assert response["success"] is True
    assert response["executedCells"] == [0]
    assert kill_calls[0][1] == 555


def test_one_shot_defaults_kernel_name_resource_path_and_no_executable(monkeypatch):
    cells = [
        {"cell_type": "code", "source": " ", "metadata": {}},
        {"cell_type": "markdown", "source": "md"},
    ]
    nb = SimpleNamespace(cells=cells, metadata={})
    created = []
    kill_calls = []

    class Client:
        def __init__(self, *args, **kwargs):
            created.append((args, kwargs))
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            raise AssertionError("no executable cells")

    _fake_nbclient_module(monkeypatch, Client)
    summary_calls, build_summary = _summary_recorder()
    cap_calls = []
    monkeypatch.setattr(one_shot.time, "time", lambda: 12.5)
    monkeypatch.setattr(one_shot.time, "monotonic", lambda: 0.0)
    monkeypatch.setattr(one_shot.os.path, "abspath", lambda path: "file.ipynb")

    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "file.ipynb",
        12.0,
        select_cell_indexes_fn=lambda req, total: [0, 1],
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
    )
    assert created == []
    assert kill_calls == []
    assert response["success"] is True
    assert response["executedCells"] == []
    assert response["durationMs"] == 500
    assert response["outputs"] == [
        {
            "cellIndex": 0,
            "status": "skipped",
            "durationMs": 0,
            "maxOutputChars": 12_000,
            "includeRaw": False,
        }
    ]
    assert len(summary_calls) == 1
    assert summary_calls[0]["status"] == "skipped"
    assert summary_calls[0]["duration_ms"] == 0
    assert cap_calls == [response["outputs"]]

    executable_cells = [{"cell_type": "code", "source": "x", "metadata": {}}]
    nb.cells = executable_cells
    created_clients = []
    created_instances = []
    envs = []

    class ExecClient:
        def __init__(self, *args, **kwargs):
            created_clients.append((args, kwargs))
            created_instances.append(self)
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            envs.append(env)
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            pass

    _fake_nbclient_module(monkeypatch, ExecClient)
    monkeypatch.setattr(one_shot.time, "monotonic", iter([0.0, 1.0, 1.0, 1.5]).__next__)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "file.ipynb",
        12.0,
        select_cell_indexes_fn=lambda req, total: [0],
        resolve_kernel_name_fn=lambda req, notebook: None,
        kernel_env_fn=lambda req: {"FROM": "REQ"},
        get_kernel_pid_fn=lambda client: None,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
        build_cell_summary_fn=build_summary,
        cap_raw_outputs_fn=cap_calls.append,
    )
    assert len(created_clients) == 1
    assert created_clients[0][1] == {
        "timeout": 120,
        "kernel_name": "python3",
        "resources": {"metadata": {"path": "."}},
    }
    assert envs == [{"FROM": "REQ"}]
    assert kill_calls == [(created_instances[0], None)]
    assert response["success"] is True and response["durationMs"] == 500


def test_one_shot_deadline_timeout_kills_kernel(monkeypatch):
    cells = [
        {"cell_type": "code", "source": "a", "metadata": {}},
        {"cell_type": "code", "source": "b", "metadata": {}},
    ]
    nb = SimpleNamespace(cells=cells, metadata={})
    executed = []
    kill_calls = []

    class Client:
        def __init__(self, *args, **kwargs):
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            executed.append(idx)

    _fake_nbclient_module(monkeypatch, Client)
    # timeoutMs=0 -> max(0.001, 0)*3 + 5 = 5.003; base 100 => deadline 105.003
    # cell 0: check 100.5 (ok), start 100.5, end 101.0; cell 1: check 106 (> deadline)
    clock = iter([100.0, 100.5, 100.5, 101.0, 106.0])
    monkeypatch.setattr(one_shot.time, "monotonic", clock.__next__)
    response = one_shot.run_nbclient(
        {"mode": "all", "timeoutMs": 0},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0, 1],
        timeout_seconds_fn=lambda ms: 1,
        get_kernel_pid_fn=lambda client: 777,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert executed == [0]
    assert len(kill_calls) == 1
    assert len(kill_calls[0]) == 2 and kill_calls[0][1] == 777
    assert response["error"]["kind"] == "CellExecutionError"
    assert response["error"]["ename"] == "CellTimeoutError"
    assert (
        response["error"]["evalue"]
        == "the one-shot request exceeded its total deadline"
    )
    assert response["error"]["cellIndex"] == 1


def test_one_shot_error_index_resolution_and_kill_paths(monkeypatch):
    cells = [
        {"cell_type": "code", "source": "first", "metadata": {}},
        {"cell_type": "code", "source": ["sec", "ond"], "metadata": {}},
        {"cell_type": "code", "source": "   ", "metadata": {}},
    ]
    nb = SimpleNamespace(cells=cells, metadata={})
    kill_calls = []
    created = []

    class Client:
        def __init__(self, *args, **kwargs):
            created.append(self)
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            raise RuntimeError("boom second unit failed")

    _fake_nbclient_module(monkeypatch, Client)
    monkeypatch.setattr(one_shot.time, "monotonic", lambda: 0.0)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0, 1, 2],
        get_kernel_pid_fn=lambda client: 888,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    # whitespace source must not match empty zone; "second" matches cell 1
    assert response["error"]["ename"] == "RuntimeError"
    assert response["error"]["cellIndex"] == 1
    assert response["error"]["traceback"]
    client = created[0]
    assert kill_calls == [(client, 888), (client,)]
    assert "id" not in response

    class IndexedError(Exception):
        pass

    class IndexedClient(Client):
        def execute_cell(self, cell, idx):
            error = IndexedError("explicit")
            error.cell_index = 2
            raise error

    kill_calls.clear()
    _fake_nbclient_module(monkeypatch, IndexedClient)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0, 1, 2],
        get_kernel_pid_fn=lambda client: 999,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert response["error"]["cellIndex"] == 2
    assert kill_calls[-1][0] is not None and len(kill_calls) == 2

    class FallbackClient(Client):
        def execute_cell(self, cell, idx):
            raise RuntimeError("no source matches")

    fallback_nb = SimpleNamespace(
        cells=[
            {"cell_type": "code", "source": "alpha", "metadata": {}},
            {"cell_type": "code", "source": "beta", "metadata": {}},
        ],
        metadata={},
    )
    kill_calls.clear()
    _fake_nbclient_module(monkeypatch, FallbackClient)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        fallback_nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [1, 0],
        get_kernel_pid_fn=lambda client: None,
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert response["error"]["cellIndex"] == 1

    class SetupFailureClient(Client):
        def setup_kernel(self, env=None, **kwargs):
            raise RuntimeError("setup failed")

    kill_calls.clear()
    _fake_nbclient_module(monkeypatch, SetupFailureClient)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0],
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert response["error"]["ename"] == "RuntimeError"
    assert response["error"]["cellIndex"] == 0
    assert (
        len(kill_calls) == 1
        and kill_calls[0][0] is not None
        and len(kill_calls[0]) == 1
    )

    kill_calls.clear()

    class ConstructorFailureClient(Client):
        def __init__(self, *args, **kwargs):
            raise RuntimeError("constructor failed")

    _fake_nbclient_module(monkeypatch, ConstructorFailureClient)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0],
        kill_kernel_process_group_fn=lambda *args: kill_calls.append(args),
    )
    assert response["error"]["ename"] == "RuntimeError"
    assert response["error"]["cellIndex"] == 0
    assert kill_calls == [(None,)]


class _FakeLibproc:
    def __init__(
        self,
        pids,
        parents,
        *,
        missing=(),
        denied=(),
        bad_sizes=None,
        list_negative=False,
        write_overflow=0,
    ):
        self.pids = list(pids)
        self.parents = parents
        self.missing = set(missing)
        self.denied = set(denied)
        self.bad_sizes = dict(bad_sizes or {})
        self.list_negative = list_negative
        self.write_overflow = write_overflow
        self.list_calls = []
        self.info_calls = []

    def proc_listpids(self, type_, typeinfo, buffer, buffersize):
        self.list_calls.append((type_, typeinfo, buffer, buffersize))
        assert type_ == 1 and typeinfo == 0
        if self.list_negative and buffer is None:
            return -1
        total_bytes = len(self.pids) * 4
        if buffer is None:
            return total_bytes
        if buffersize < 4:
            ctypes.set_errno(errno.EINVAL)
            return 0
        count = min(len(self.pids), buffersize // 4)
        raw = struct.pack(f"<{count}i", *self.pids[:count]) if count else b""
        if raw:
            ctypes.memmove(buffer.value, raw, len(raw))
        if self.write_overflow:
            return buffersize + self.write_overflow
        return count * 4

    def proc_pidinfo(self, pid, flavor, arg, buffer, buffersize):
        self.info_calls.append((pid, flavor, arg, buffersize))
        assert flavor == 13 and arg == 0
        ctypes.set_errno(0)
        if pid in self.missing:
            ctypes.set_errno(errno.ESRCH)
            return 0
        if pid in self.denied:
            ctypes.set_errno(errno.EPERM)
            return 0
        if pid in self.bad_sizes:
            return self.bad_sizes[pid]
        raw = bytearray(buffersize)
        if len(raw) >= 8:
            struct.pack_into("<II", raw, 0, pid, self.parents.get(pid, 0))
        ctypes.memmove(buffer.value, bytes(raw), buffersize)
        return buffersize


def test_libproc_parent_map_parses_proc_bsdinfo(monkeypatch):
    warnings = []
    monkeypatch.setattr(
        processes, "report_warning", lambda scope, exc: warnings.append((scope, exc))
    )
    libproc = _FakeLibproc(
        [1, 10, 11, 12, 0, -7],
        {1: 0, 10: 1, 11: 10, 12: 10},
    )
    assert processes._darwin_libproc_parent_map(libproc) == {
        1: 0,
        10: 1,
        11: 10,
        12: 10,
    }
    assert warnings == []
    assert all(call[3] == 64 for call in libproc.info_calls)
    assert all(call[1] == 13 for call in libproc.info_calls)
    assert [call[0] for call in libproc.info_calls] == [1, 10, 11, 12]


def test_libproc_parent_map_skips_missing_and_aggregates_permission_warnings(
    monkeypatch,
):
    warnings = []
    monkeypatch.setattr(
        processes, "report_warning", lambda scope, exc: warnings.append((scope, exc))
    )
    libproc = _FakeLibproc(
        [1, 2, 3, 4, 5, 6],
        {1: 0, 2: 1, 4: 1, 5: 1},
        missing={2},
        denied={3, 6},
        bad_sizes={4: -1, 5: 10},
    )
    assert processes._darwin_libproc_parent_map(libproc) == {1: 0}
    assert len(warnings) == 3
    assert (
        sum(scope == "reading process table entry via libproc" for scope, _ in warnings)
        == 2
    )
    aggregate = [
        exc
        for scope, exc in warnings
        if scope == "reading process table entries via libproc"
    ]
    assert len(aggregate) == 1
    assert "permission denied for 2 processes" in str(aggregate[0])


def test_darwin_parent_map_falls_back_to_ps_with_warning(monkeypatch):
    warnings = []
    monkeypatch.setattr(
        processes, "report_warning", lambda scope, exc: warnings.append((scope, exc))
    )

    def missing_libproc():
        raise OSError("libproc missing")

    monkeypatch.setattr(processes, "_load_darwin_libproc", missing_libproc)
    calls = []

    def fake_ps():
        calls.append(True)
        return "1 0\n10 1\nbad data\n"

    monkeypatch.setattr(processes, "_bounded_ps_output", fake_ps)
    assert processes._darwin_parent_map() == {1: 0, 10: 1}
    assert calls == [True]
    assert any("libproc" in scope for scope, _ in warnings)
    assert any(scope == "parsing process table entry" for scope, _ in warnings)


def test_darwin_parent_map_handles_negative_libproc_count(monkeypatch):
    warnings = []
    monkeypatch.setattr(
        processes, "report_warning", lambda scope, exc: warnings.append((scope, exc))
    )
    libproc = _FakeLibproc([1], {1: 0}, list_negative=True)
    monkeypatch.setattr(processes, "_load_darwin_libproc", lambda: libproc)
    monkeypatch.setattr(processes, "_bounded_ps_output", lambda: "1 0\n")
    assert processes._darwin_parent_map() == {1: 0}
    assert any(
        isinstance(exc, OSError) and "proc_listpids returned -1" in str(exc)
        for _, exc in warnings
    )


def test_libproc_parent_map_bounds_process_count_and_clamps_overflow(monkeypatch):
    warnings = []
    monkeypatch.setattr(
        processes, "report_warning", lambda scope, exc: warnings.append((scope, exc))
    )
    monkeypatch.setattr(processes, "_DARWIN_MAX_PROCESSES", 2)
    libproc = _FakeLibproc(
        [1, 2, 3, 4],
        {1: 0, 2: 1, 3: 2, 4: 3},
        write_overflow=64,
    )
    assert processes._darwin_libproc_parent_map(libproc) == {1: 0, 2: 1}
    assert libproc.list_calls[1][3] == 8
    assert len(warnings) == 2
    assert any("exceeds limit 2" in str(exc) for _, exc in warnings)
    assert any("proc_listpids returned" in str(exc) for _, exc in warnings)


def test_libproc_parent_map_rejects_invalid_pid_buffer_size(monkeypatch):
    class TinyLibproc:
        def proc_listpids(self, *args):
            return 3

    with pytest.raises(OSError):
        processes._darwin_libproc_parent_map(TinyLibproc())


def test_proc_parent_map_dispatches_darwin_to_libproc(monkeypatch):
    monkeypatch.setattr(processes.sys, "platform", "darwin")
    monkeypatch.setattr(processes, "_darwin_parent_map", lambda: {1: 0, 2: 1})
    assert processes._proc_parent_map() == {1: 0, 2: 1}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX ps/select only")
def test_bounded_ps_output_limits_bytes_and_timeout():
    with pytest.raises(ValueError, match="ps output exceeded"):
        processes._bounded_ps_output(timeout_s=5, limit_bytes=1)
    with pytest.raises(subprocess.TimeoutExpired):
        processes._bounded_ps_output(timeout_s=0, limit_bytes=1024)


def test_windows_parent_job_name_is_consumed_once(monkeypatch):
    monkeypatch.setenv(processes._WINDOWS_PARENT_JOB_ENV, "Local\\test-job")
    assert processes._take_windows_parent_job_name() == "Local\\test-job"
    assert processes._take_windows_parent_job_name() is None
    monkeypatch.setenv(processes._WINDOWS_PARENT_JOB_ENV, "")
    assert processes._take_windows_parent_job_name() is None


class _FakeWinFunction:
    def __init__(self, result):
        self.result = result
        self.calls = []

    def __call__(self, *args):
        self.calls.append(args)
        return self.result


class _FakeKernel32:
    def __init__(self, open_result=5, assign_result=True):
        self.OpenJobObjectW = _FakeWinFunction(open_result)
        self.AssignProcessToJobObject = _FakeWinFunction(assign_result)
        self.GetCurrentProcess = _FakeWinFunction(9)
        self.CloseHandle = _FakeWinFunction(True)


def test_attach_windows_parent_job_assigns_and_closes_handle(monkeypatch):
    monkeypatch.setenv(processes._WINDOWS_PARENT_JOB_ENV, "Local\\job")
    kernel32 = _FakeKernel32()
    wintypes = types.SimpleNamespace(
        DWORD=object(), BOOL=object(), LPCWSTR=object(), HANDLE=object()
    )
    assert processes._attach_windows_parent_job(kernel32, wintypes, ctypes) is True
    assert kernel32.OpenJobObjectW.calls == [(0x001F001F, False, "Local\\job")]
    assert kernel32.AssignProcessToJobObject.calls == [(5, 9)]
    assert kernel32.CloseHandle.calls == [(5,)]
    assert processes._WINDOWS_PARENT_JOB_ENV not in os.environ


def test_attach_windows_parent_job_raises_when_open_fails(monkeypatch):
    monkeypatch.setenv(processes._WINDOWS_PARENT_JOB_ENV, "Local\\job")
    kernel32 = _FakeKernel32(open_result=0)
    wintypes = types.SimpleNamespace(
        DWORD=object(), BOOL=object(), LPCWSTR=object(), HANDLE=object()
    )
    monkeypatch.setattr(ctypes, "get_last_error", lambda: 5, raising=False)
    with pytest.raises(OSError):
        processes._attach_windows_parent_job(kernel32, wintypes, ctypes)


@pytest.mark.skipif(not sys.platform.startswith("darwin"), reason="macOS APIs only")
def test_real_darwin_libproc_and_kqueue_parent_exit():
    libproc = processes._load_darwin_libproc()
    mapping = processes._darwin_libproc_parent_map(libproc)
    assert mapping.get(os.getpid()) == os.getppid()
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.25)"])
    try:
        warnings = []
        result = runtime._watch_parent_kqueue(
            child.pid,
            stdin_closed=threading.Event(),
            report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
            select_module=runtime._load_select_module(),
        )
        assert result is True
        assert warnings == []
    finally:
        child.wait(timeout=5)


class _FakeKqueue:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []
        self.closed = False

    def control(self, changelist, max_events, timeout=None):
        self.calls.append((changelist, max_events, timeout))
        return self.handler(changelist, max_events, timeout, len(self.calls))

    def close(self):
        self.closed = True


class _FakeSelect:
    KQ_FILTER_PROC = -2
    KQ_EV_ADD = 1
    KQ_EV_ENABLE = 2
    KQ_EV_ONESHOT = 4
    KQ_EV_ERROR = 0x4000
    KQ_NOTE_EXIT = 0x80000000

    def __init__(self, kqueue_factory):
        self.kqueue_factory = kqueue_factory
        self.events = []

    def kqueue(self):
        return self.kqueue_factory()

    def kevent(self, ident, filter=None, flags=None, fflags=0, data=0, udata=0):
        event = types.SimpleNamespace(
            ident=ident,
            filter=filter,
            flags=flags,
            fflags=fflags,
            data=data,
            udata=udata,
        )
        self.events.append(event)
        return event


def test_watch_parent_darwin_kqueue_wakes_on_parent_exit(monkeypatch):
    parent = 42
    stdin_closed = threading.Event()

    def handler(changelist, max_events, timeout, call_index):
        if changelist is not None:
            return []
        return [
            types.SimpleNamespace(
                ident=parent,
                flags=0,
                fflags=_FakeSelect.KQ_NOTE_EXIT,
                data=0,
            )
        ]

    kq = _FakeKqueue(handler)
    fake_select = _FakeSelect(lambda: kq)
    sleeps = []
    warnings = []
    monkeypatch.setattr(runtime, "_load_select_module", lambda: fake_select)
    runtime.watch_parent(
        parent,
        platform="darwin",
        stdin_closed=stdin_closed,
        sleep_fn=sleeps.append,
        report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
    )
    assert sleeps == []
    assert warnings == []
    assert kq.closed
    assert len(kq.calls) == 2
    assert kq.calls[0][1] == 1 and kq.calls[0][2] == 0
    assert kq.calls[1][0] is None
    assert kq.calls[1][1] == 1
    assert kq.calls[1][2] == runtime._PARENT_WATCH_TIMEOUT_SECONDS
    event = fake_select.events[0]
    assert event.ident == parent
    assert event.filter == _FakeSelect.KQ_FILTER_PROC
    assert event.fflags == _FakeSelect.KQ_NOTE_EXIT
    flags = _FakeSelect.KQ_EV_ADD | _FakeSelect.KQ_EV_ENABLE | _FakeSelect.KQ_EV_ONESHOT
    assert event.flags & flags == flags


def test_watch_parent_darwin_kqueue_timeout_notices_stdin_closure(monkeypatch):
    stdin_closed = threading.Event()

    def handler(changelist, max_events, timeout, call_index):
        if changelist is not None:
            return []
        stdin_closed.set()
        return []

    kq = _FakeKqueue(handler)
    fake_select = _FakeSelect(lambda: kq)
    sleeps = []
    warnings = []
    monkeypatch.setattr(runtime, "_load_select_module", lambda: fake_select)
    runtime.watch_parent(
        42,
        platform="darwin",
        stdin_closed=stdin_closed,
        sleep_fn=sleeps.append,
        report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
    )
    assert sleeps == []
    assert warnings == []
    assert kq.closed
    assert len(kq.calls) == 2
    assert kq.calls[1][2] == runtime._PARENT_WATCH_TIMEOUT_SECONDS


def test_watch_parent_darwin_kqueue_honors_preclosed_stdin(monkeypatch):
    stdin_closed = threading.Event()
    stdin_closed.set()
    kq = _FakeKqueue(lambda *args: [])
    fake_select = _FakeSelect(lambda: kq)
    sleeps = []
    warnings = []
    monkeypatch.setattr(runtime, "_load_select_module", lambda: fake_select)
    runtime.watch_parent(
        42,
        platform="darwin",
        stdin_closed=stdin_closed,
        sleep_fn=sleeps.append,
        report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
    )
    assert len(kq.calls) == 1
    assert kq.closed
    assert sleeps == []
    assert warnings == []


def test_watch_parent_darwin_kqueue_setup_failure_falls_back_to_polling(monkeypatch):
    def fail_kqueue():
        raise OSError(errno.ENOSYS, "kqueue unavailable")

    fake_select = _FakeSelect(fail_kqueue)
    sleeps = []
    warnings = []
    ppids = iter([42, 42, 1])
    monkeypatch.setattr(runtime, "_load_select_module", lambda: fake_select)
    monkeypatch.setattr(runtime.os, "getppid", lambda: next(ppids))
    runtime.watch_parent(
        42,
        platform="darwin",
        stdin_closed=threading.Event(),
        sleep_fn=sleeps.append,
        report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
    )
    assert sleeps == [0.25, 0.25]
    assert len(warnings) == 1
    assert "kqueue" in warnings[0][0]


def test_watch_parent_darwin_kqueue_registration_error_falls_back(monkeypatch):
    def handler(changelist, max_events, timeout, call_index):
        return [
            types.SimpleNamespace(
                ident=42,
                flags=_FakeSelect.KQ_EV_ERROR,
                fflags=0,
                data=errno.ESRCH,
            )
        ]

    kq = _FakeKqueue(handler)
    fake_select = _FakeSelect(lambda: kq)
    sleeps = []
    warnings = []
    ppids = iter([1])
    monkeypatch.setattr(runtime, "_load_select_module", lambda: fake_select)
    monkeypatch.setattr(runtime.os, "getppid", lambda: next(ppids))
    runtime.watch_parent(
        42,
        platform="darwin",
        stdin_closed=threading.Event(),
        sleep_fn=sleeps.append,
        report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
    )
    assert kq.closed
    assert sleeps == []
    assert len(warnings) == 1
    assert "kqueue" in warnings[0][0]


def test_watch_parent_darwin_kqueue_wait_error_falls_back(monkeypatch):
    def handler(changelist, max_events, timeout, call_index):
        if changelist is not None:
            return []
        raise OSError(errno.EIO, "kqueue wait failed")

    kq = _FakeKqueue(handler)
    fake_select = _FakeSelect(lambda: kq)
    sleeps = []
    warnings = []
    ppids = iter([42, 1])
    monkeypatch.setattr(runtime, "_load_select_module", lambda: fake_select)
    monkeypatch.setattr(runtime.os, "getppid", lambda: next(ppids))
    runtime.watch_parent(
        42,
        platform="darwin",
        stdin_closed=threading.Event(),
        sleep_fn=sleeps.append,
        report_warning_fn=lambda scope, exc: warnings.append((scope, exc)),
    )
    assert kq.closed
    assert sleeps == [0.25]
    assert len(warnings) == 1
    assert "kqueue" in warnings[0][0]


def test_whitespace_only_cell_does_not_match_every_error_message(monkeypatch):
    cells = [
        {"cell_type": "code", "source": "first", "metadata": {}},
        {"cell_type": "code", "source": "   ", "metadata": {}},
    ]
    nb = SimpleNamespace(cells=list(cells), metadata={})
    created = []

    class Client:
        def __init__(self, *args, **kwargs):
            created.append(self)
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            return _SetupContext(self)

        def execute_cell(self, cell, idx):
            raise RuntimeError("unrelated failure")

    _fake_nbclient_module(monkeypatch, Client)
    monkeypatch.setattr(one_shot.time, "monotonic", lambda: 0.0)
    response = one_shot.run_nbclient(
        {"mode": "all"},
        nb,
        "n.ipynb",
        1.0,
        select_cell_indexes_fn=lambda req, total: [0, 1],
        get_kernel_pid_fn=lambda client: 888,
        kill_kernel_process_group_fn=lambda *args: None,
    )
    assert response["error"]["cellIndex"] == 0

    def client_side_effect(cell, idx):
        raise RuntimeError("unrelated failure")

    _fake_nbformat_module(monkeypatch, list(cells))
    client = SimpleNamespace(timeout=None, execute_cell=client_side_effect)
    response = serve_request.run_serve_request(
        {"mode": "all", "id": 1},
        client,
        SimpleNamespace(cells=list(cells), metadata={}),
        "n.ipynb",
        select_cell_indexes_fn=lambda req, total: [0, 1],
        kill_kernel_process_group_fn=lambda *args: None,
        teardown_client_fn=lambda *args: None,
    )
    assert response["error"]["cellIndex"] == 0
