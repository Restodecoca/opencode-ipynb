import ctypes
import errno
import io
import json
import struct
import subprocess
import sys
import types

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


def test_libproc_parent_map_skips_missing_and_aggregates_permission_warnings(monkeypatch):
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
    assert sum(
        scope == "reading process table entry via libproc" for scope, _ in warnings
    ) == 2
    aggregate = [exc for scope, exc in warnings if scope == "reading process table entries via libproc"]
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
