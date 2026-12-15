import io
import json
import sys

import pytest

import os
import threading

from python.ipynb_helper import outputs, processes, protocol, runtime, validation


def test_is_int_rejects_bool():
    assert protocol.is_int(1) and protocol.is_int(0)
    assert not protocol.is_int(True)
    assert not protocol.is_int(False)
    assert not protocol.is_int(1.0)
    assert not protocol.is_int("1")


def test_require_positive_int():
    validation.require_positive_int({}, "timeoutMs")
    validation.require_positive_int({"timeoutMs": 1}, "timeoutMs")
    for value in (0, -1, True, False, 1.5, "1", None):
        with pytest.raises(ValueError):
            validation.require_positive_int({"timeoutMs": value}, "timeoutMs")


def test_validate_request():
    validation.validate_request({"filePath": "n.ipynb", "mode": "env"})
    validation.validate_request(
        {"filePath": "n.ipynb", "mode": "all", "timeoutMs": 1, "maxOutputChars": 5}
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
    assert validation.select_cell_indexes({"mode": "range", "start": 1, "end": 2}, 5) == [1, 2]
    assert validation.select_cell_indexes({"mode": "range", "start": 1, "end": 99}, 5) == [1, 2, 3, 4]
    assert validation.select_cell_indexes({"mode": "from", "cellIndex": 2}, 4) == [2, 3]


def test_select_cell_indexes_rejects_invalid_values():
    for req in (
        {"mode": "cell"},
        {"mode": "cell", "cellIndex": True},
        {"mode": "cell", "cellIndex": -1},
        {"mode": "cell", "cellIndex": 3},
        {"mode": "range", "start": 0},
        {"mode": "range", "start": True, "end": 1},
        {"mode": "range", "start": 0, "end": False},
        {"mode": "range", "start": -1, "end": 1},
        {"mode": "range", "start": 2, "end": 1},
        {"mode": "range", "start": 3, "end": 3},
        {"mode": "from"},
        {"mode": "from", "cellIndex": True},
        {"mode": "from", "cellIndex": -1},
        {"mode": "from", "cellIndex": 3},
        {"mode": "other"},
    ):
        with pytest.raises(ValueError):
            validation.select_cell_indexes(req, 3)


def test_summarize_output_streams():
    assert outputs.summarize_output({"output_type": "stream", "name": "stdout", "text": "hi"}) == {
        "stdout": "hi"
    }
    assert outputs.summarize_output({"output_type": "stream", "name": "stderr", "text": "e"}) == {
        "stderr": "e"
    }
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
    assert outputs.append_bounded("a", "bcdef", 4).endswith("use maxOutputChars to increase)")
    assert outputs.append_bounded("", "abc", 1, suffix="!") == "!"
    target = {"stdout": "old"}
    outputs.merge_summaries(target, {"stdout": "new", "stderr": "e", "resultPreview": "p"}, 5)
    assert target["stdout"].endswith("use maxOutputChars to increase)")
    assert target["stderr"] == "e"
    assert target["resultPreview"] == "p"
    outputs.merge_summaries(target, {"displayData": [{"mime": f"m{i}"} for i in range(60)]})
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
        {"cell_type": "code", "outputs": [{"output_type": "stream", "text": "x"}], "execution_count": 7},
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
        {"cell_type": "code", "outputs": [{"output_type": "stream", "text": "stale"}], "execution_count": 3},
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
        {"cell_type": "code", "outputs": [{"output_type": "error", "ename": "E", "evalue": "V", "traceback": ["a", "b"]}]},
        "ok",
        10,
        0,
    )
    assert short_error["errors"][0]["traceback"] == ["a", "b"]
    many = outputs.build_cell_summary(
        0,
        {"cell_type": "code", "outputs": [{"output_type": "error", "ename": "E", "evalue": "V"}] * 25},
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
        {"cell_type": "code", "outputs": [{"output_type": "stream", "text": "x" * 100}]},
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
    assert outputs.cell_skip_reason({"source": "x" * 2}, ) is None
    assert outputs.cell_skip_reason(
        {"source": "x", "metadata": {"tags": ["skip-execution"]}}
    ) == "skip-execution"
    assert outputs.cell_skip_reason({"source": "x", "metadata": {"tags": "skip-execution"}}) is None
    assert outputs.cell_skip_reason({"source": ["a", "b"]}) is None


def test_timeout_seconds():
    assert outputs.timeout_seconds(1) == 1
    assert outputs.timeout_seconds(1001) == 2
    assert outputs.timeout_seconds("1500") == 2
    assert outputs.timeout_seconds("bad") == 120
    assert outputs.timeout_seconds(None) == 120
    assert outputs.timeout_seconds(-5) == 1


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

def test_pid_namespace_mapping_for_descendants_and_reported_kernel_pid(monkeypatch):
    monkeypatch.setattr(processes, "_host_self_pid", lambda: 500)
    monkeypatch.setattr(processes, "_proc_parent_map", lambda: {500: 400, 700: 500, 701: 700, 702: 700, 703: 701})
    nspids = {
        500: [500, 1],
        700: [700, 3],
        701: [701, 4],
        702: [702, 5],
        703: [703, 6],
    }
    monkeypatch.setattr(processes, "_read_proc_nspid", lambda host_pid: nspids.get(host_pid))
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

