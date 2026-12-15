import { describe, expect, it } from "bun:test"
import * as path from "node:path"

const python = "python"
const runnerPath = path.resolve("python/ipynb_runner.py")

const runPython = (source: string): { code: number; stdout: string; stderr: string } => {
  const prelude = `
import importlib.util
spec = importlib.util.spec_from_file_location("ipynb_runner", ${JSON.stringify(runnerPath)})
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
`
  const result = Bun.spawnSync([python, "-c", prelude + source], {
    cwd: process.cwd(),
    env: { ...process.env, PYTHONPATH: "", PYTHONHOME: "" },
    stdout: "pipe",
    stderr: "pipe"
  })
  return {
    code: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString()
  }
}

const expectPython = (source: string): void => {
  const result = runPython(source)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
}

describe("python runner runtime regressions", () => {
  it("rejects malformed request fields and boolean cell indexes", () => {
    expectPython(`
for req in (
    None,
    {"mode": "env"},
    {"filePath": 123, "mode": "env"},
    {"filePath": "", "mode": "env"},
):
    try:
        runner._validate_request(req)
    except ValueError:
        pass
    else:
        raise AssertionError(f"accepted {req!r}")
for req in (
    {"mode": "cell", "cellIndex": True},
    {"mode": "range", "start": True, "end": 1},
    {"mode": "range", "start": 0, "end": False},
    {"mode": "from", "cellIndex": True},
):
    try:
        runner._select_cell_indexes(req, 1)
    except ValueError:
        pass
    else:
        raise AssertionError(f"accepted {req!r}")
`)
  })

  it("bounds stream summaries while outputs are merged", () => {
    expectPython(`
target = {}
for _ in range(100):
    runner._merge_summaries(target, {"stdout": "x" * 1000}, 10)
assert len(target["stdout"]) <= 10 + len("\\n... (truncated, use maxOutputChars to increase)")
assert target["stdout"].count("truncated") == 1
`)
  })

  it("bounds display and error lists while outputs are merged", () => {
    expectPython(`
target = {}
for index in range(200):
    runner._merge_summaries(target, {
        "displayData": [{"mime": "image/png", "sizeBytes": index}],
        "errors": [{"ename": "E", "evalue": str(index), "traceback": []}],
    }, 100)
assert len(target["displayData"]) <= 50
assert len(target["errors"]) <= 20
`)
  })

  it("tears down through the nbclient cleanup API", () => {
    expectPython(`
calls = []
class Client:
    shutdown_kernel = "immediate"
    def _cleanup_kernel(self):
        calls.append("cleanup")
runner._teardown_client(Client())
assert calls == ["cleanup"], calls
`)
  })

  it("caps outputs when building a cell summary", () => {
    expectPython(`
cell = {
    "cell_type": "code",
    "metadata": {},
    "outputs": [{"output_type": "stream", "name": "stdout", "text": "x" * 10_000}],
    "source": "1",
}
summary = runner._build_cell_summary(0, cell, "ok", 100, 0)
assert summary["status"] == "ok", summary
assert len(summary["stdout"]) <= 100 + len("\\n... (truncated, use maxOutputChars to increase)"), summary
assert summary["stdout"].startswith("x" * 10), summary
`)
  })

  it("reports skip-execution cells as skipped instead of executed", () => {
    expectPython(`
import contextlib
import sys
import types

class CellTimeoutError(Exception):
    pass

class Client:
    def __init__(self, nb, **kwargs):
        self.nb = nb
        self.timeout = kwargs["timeout"]
        self.executed = []
    @contextlib.contextmanager
    def setup_kernel(self, **kwargs):
        yield
    def execute_cell(self, cell, index):
        if "skip-execution" in (cell.get("metadata") or {}).get("tags", []):
            return
        self.executed.append(index)

nbclient = types.ModuleType("nbclient")
nbclient.NotebookClient = Client
exceptions = types.ModuleType("nbclient.exceptions")
exceptions.CellTimeoutError = CellTimeoutError
sys.modules["nbclient"] = nbclient
sys.modules["nbclient.exceptions"] = exceptions

cells = [
    {"cell_type": "code", "metadata": {"tags": ["skip-execution"]}, "outputs": [{"output_type": "stream", "name": "stdout", "text": "STALE\\n"}, {"output_type": "error", "ename": "ValueError", "evalue": "boom", "traceback": ["boom"]}], "source": "raise RuntimeError()", "execution_count": 7},
    {"cell_type": "code", "metadata": {}, "outputs": [], "source": "1", "execution_count": 1},
]
nb = types.SimpleNamespace(cells=cells, metadata={})
response = runner._run_nbclient({"mode": "all", "timeoutMs": 1000, "maxOutputChars": 100}, nb, "n.ipynb", runner.time.time())
assert response["success"] is True, response
assert response["executedCells"] == [1], response
assert [item["status"] for item in response["outputs"]] == ["skipped", "ok"], response
skipped = response["outputs"][0]
assert skipped.get("stdout") is None, skipped
assert not skipped.get("errors"), skipped
assert "executionCount" not in skipped, skipped
`)
  })

  it("preserves fractional timeout seconds", () => {
    expectPython(`
import contextlib
import sys
import types

seen = []
class Client:
    def __init__(self, nb, **kwargs):
        seen.append(kwargs["timeout"])
    @contextlib.contextmanager
    def setup_kernel(self, **kwargs):
        yield
    def execute_cell(self, cell, index):
        pass

nbclient = types.ModuleType("nbclient")
nbclient.NotebookClient = Client
sys.modules["nbclient"] = nbclient
nb = types.SimpleNamespace(cells=[{"cell_type": "code", "metadata": {}, "outputs": [], "source": "1"}], metadata={})
runner._run_nbclient({"mode": "all", "timeoutMs": 1500}, nb, "n.ipynb", runner.time.time())
assert seen == [2], seen
`)
  })

  it("enforces one total deadline across all one-shot cells", () => {
    expectPython(`
import contextlib
import sys
import types

class CellTimeoutError(Exception):
    pass
now = [0.0]
runner.time.monotonic = lambda: now[0]

class Client:
    def __init__(self, nb, **kwargs):
        self.timeout = kwargs["timeout"]
    @contextlib.contextmanager
    def setup_kernel(self, **kwargs):
        yield
    def execute_cell(self, cell, index):
        now[0] += 2.0

nbclient = types.ModuleType("nbclient")
nbclient.NotebookClient = Client
exceptions = types.ModuleType("nbclient.exceptions")
exceptions.CellTimeoutError = CellTimeoutError
sys.modules["nbclient"] = nbclient
sys.modules["nbclient.exceptions"] = exceptions
nb = types.SimpleNamespace(cells=[{"cell_type": "code", "metadata": {}, "outputs": [], "source": "1"} for _ in range(8)], metadata={})
response = runner._run_nbclient({"mode": "all", "timeoutMs": 100}, nb, "n.ipynb", runner.time.time())
assert response["success"] is False, response
assert response["error"]["ename"] == "CellTimeoutError", response
`)
  })

  it.skipIf(process.platform === "win32")("kills descendants that escaped the kernel process group with setsid", () => {
    expectPython(`
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import types

with tempfile.TemporaryDirectory() as directory:
    pid_file = pathlib.Path(directory) / "escaped.pid"
    child_code = "import os, subprocess, sys, time; p = subprocess.Popen(['sleep', '30'], start_new_session=True); open(sys.argv[1], 'w').write(str(p.pid)); time.sleep(30)"
    root = subprocess.Popen([sys.executable, "-c", child_code, str(pid_file)], start_new_session=True)
    escaped = None
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not pid_file.exists():
            time.sleep(0.01)
        assert pid_file.exists(), "child did not start"
        escaped = int(pid_file.read_text())
        client = types.SimpleNamespace(km=types.SimpleNamespace(provisioner=types.SimpleNamespace(pid=root.pid)))
        runner._kill_kernel_process_group(client)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            alive = []
            for pid in (root.pid, escaped):
                try:
                    os.kill(pid, 0)
                    stat = pathlib.Path(f"/proc/{pid}/stat").read_text()
                    state = stat[stat.rfind(")") + 2:stat.rfind(")") + 3]
                    if state not in ("Z", "X"):
                        alive.append(pid)
                except (ProcessLookupError, FileNotFoundError):
                    pass
            if not alive:
                break
            time.sleep(0.02)
        assert not alive, alive
    finally:
        for pid in (escaped, root.pid):
            if pid is not None:
                try:
                    os.kill(pid, 9)
                except ProcessLookupError:
                    pass
        root.wait(timeout=5)
`)
  })

  it("treats stdin EOF as shutdown and preempts a busy kernel", () => {
    expectPython(`
import io
import threading

killed = []
class Client:
    pass

client = Client()
runner._kill_kernel_process_group = lambda c: killed.append(c)
runner._STDIN_CLOSED.clear()
runner.sys.stdin = io.StringIO("")
preempt = threading.Event()
preempt.set()
incoming = runner._start_request_reader(client, preempt, set())
assert incoming.get(timeout=2) is None
assert killed == [client], killed
assert runner._STDIN_CLOSED.is_set()
`)
  })

  it("returns from the Windows watchdog when OpenProcess reports a dead parent", () => {
    expectPython(`
import sys
import types

calls = []
configured = []
class Callable:
    def __init__(self, fn):
        self.fn = fn
        self.argtypes = None
        self.restype = None
        configured.append(self)
    def __call__(self, *args):
        return self.fn(*args)

class Kernel32:
    def __init__(self):
        self.OpenProcess = Callable(self._open)
        self.WaitForSingleObject = Callable(self._wait)
        self.CloseHandle = Callable(self._close)
    def _open(self, access, inherit, pid):
        calls.append(("open", pid))
        return 0
    def _wait(self, handle, timeout):
        raise AssertionError("unexpected wait")
    def _close(self, handle):
        raise AssertionError("unexpected close")

fake = types.SimpleNamespace(
    WinDLL=lambda name, use_last_error=False: Kernel32(),
    get_last_error=lambda: 87,
    wintypes=types.SimpleNamespace(DWORD=object, BOOL=object, HANDLE=object),
)
previous = sys.modules.get("ctypes")
previous_platform = runner.sys.platform
runner.sys.platform = "win32"
runner._STDIN_CLOSED.clear()
sys.modules["ctypes"] = fake
try:
    runner._watch_parent(1234)
finally:
    runner.sys.platform = previous_platform
    if previous is None:
        sys.modules.pop("ctypes", None)
    else:
        sys.modules["ctypes"] = previous
assert calls == [("open", 1234)], calls
assert all(entry.argtypes is not None and entry.restype is not None for entry in configured)
`)
  })

  it("retries a failed OpenProcess handle and exits when the parent signals", () => {
    expectPython(`
import sys
import types

opens = [0, 77]
waits = [0x102, 0]
closed = []
sleeps = []
errors = [5]

class Callable:
    def __init__(self, fn):
        self.fn = fn
        self.argtypes = None
        self.restype = None
    def __call__(self, *args):
        return self.fn(*args)

class Kernel32:
    def __init__(self):
        self.OpenProcess = Callable(self._open)
        self.WaitForSingleObject = Callable(self._wait)
        self.CloseHandle = Callable(self._close)
    def _open(self, access, inherit, pid):
        return opens.pop(0)
    def _wait(self, handle, timeout):
        return waits.pop(0)
    def _close(self, handle):
        closed.append(handle)

def get_last_error():
    return errors.pop(0) if errors else 5

fake = types.SimpleNamespace(
    WinDLL=lambda name, use_last_error=False: Kernel32(),
    get_last_error=get_last_error,
    wintypes=types.SimpleNamespace(DWORD=object, BOOL=object, HANDLE=object),
)
previous = sys.modules.get("ctypes")
previous_platform = runner.sys.platform
previous_sleep = runner.time.sleep
runner.sys.platform = "win32"
runner._STDIN_CLOSED.clear()
runner.time.sleep = lambda seconds: sleeps.append(seconds)
sys.modules["ctypes"] = fake
try:
    runner._watch_parent(4321)
finally:
    runner.sys.platform = previous_platform
    runner.time.sleep = previous_sleep
    if previous is None:
        sys.modules.pop("ctypes", None)
    else:
        sys.modules["ctypes"] = previous
assert sleeps == [0.25], sleeps
assert closed == [77], closed
assert opens == [] and waits == [], (opens, waits)
`)
  })

  it("starts the parent watchdog for one-shot requests too", () => {
    expectPython(`
calls = []
runner._start_parent_watchdog = lambda: calls.append("watchdog")
runner._read_first_request = lambda: {"filePath": "unused.ipynb", "mode": "env"}
runner._build_env_report = lambda file_path, started: {"success": True, "executedCells": [], "durationMs": 0, "outputs": []}
assert runner._run() == 0
assert calls == ["watchdog"], calls
`)
  })

  it("runs pip freeze in a private directory instead of the caller temp directory", () => {
    expectPython(`
import pathlib
import sys
import tempfile

with tempfile.TemporaryDirectory() as caller_temp:
    observed = {}
    runner.tempfile.gettempdir = lambda: caller_temp
    def check_output(*args, **kwargs):
        cwd = pathlib.Path(kwargs["cwd"])
        observed["cwd"] = cwd
        observed["exists"] = cwd.is_dir()
        return b""
    runner.subprocess.check_output = check_output
    assert runner._run_pip_freeze(sys.executable) == []
    assert observed["exists"] is True
    assert observed["cwd"] != pathlib.Path(caller_temp)
    assert observed["cwd"].exists() is False
`)
  })
  it("preserves runner-level monkeypatch points across the helper package", () => {
    expectPython(`
import contextlib
import json
import pathlib
import tempfile
import types
import sys

required = [
    "_ACTIVE_CLIENT", "_kernel_pid", "_descendant_pids", "_summarize_output",
    "_write_response", "_read_request_line", "_run_serve_request",
    "KernelBroken", "_kernel_env", "_read_notebook_raw",
    "_require_positive_int", "_resolve_kernel_name", "_cap_raw_outputs",
    "_cell_skip_reason", "_timeout_seconds", "_json_size", "_append_bounded",
]
missing = [name for name in required if not hasattr(runner, name)]
assert missing == [], missing

with tempfile.TemporaryDirectory() as directory:
    path = pathlib.Path(directory) / "n.ipynb"
    path.write_text(json.dumps({
        "metadata": {"kernelspec": {"name": "python3"}},
        "cells": [{"cell_type": "code", "metadata": {}, "outputs": [], "source": "1"}],
        "nbformat": 4,
        "nbformat_minor": 5,
    }))
    calls = []
    runner._run_pip_freeze = lambda exe, timeout=30: calls.append("pip") or ["pkg"]
    report = runner._build_env_report(str(path), runner.time.time())
    assert calls == ["pip"], calls
    assert report["env"]["pipFreeze"] == ["pkg"]

class Client:
    def __init__(self, nb, **kwargs):
        self.nb = nb
    @contextlib.contextmanager
    def setup_kernel(self, **kwargs):
        yield
    def execute_cell(self, cell, index):
        pass

nbclient = types.ModuleType("nbclient")
nbclient.NotebookClient = Client
sys.modules["nbclient"] = nbclient
calls.clear()
runner._select_cell_indexes = lambda req, total: calls.append("select") or [0]
runner._kill_kernel_process_group = lambda client, pid=None: calls.append("kill")
nb = types.SimpleNamespace(
    cells=[{"cell_type": "code", "metadata": {}, "outputs": [], "source": "1"}],
    metadata={},
)
response = runner._run_nbclient({"mode": "all", "timeoutMs": 1000}, nb, "n.ipynb", runner.time.time())
assert response["success"] is True, response
assert calls == ["select", "kill"], calls
`)
  })

  it("reports a stdio reconfigure failure without aborting runner import", () => {
    const script = `
import importlib.util
import io
import sys
class NoReconfigure(io.StringIO):
    def reconfigure(self, *args, **kwargs):
        raise OSError("no reconfigure")
sys.stdin = NoReconfigure("")
spec = importlib.util.spec_from_file_location("ipynb_runner", ${JSON.stringify(runnerPath)})
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
`
    const result = Bun.spawnSync([python, "-c", script], {
      cwd: process.cwd(),
      env: { ...process.env, PYTHONPATH: "", PYTHONHOME: "" },
      stdout: "pipe",
      stderr: "pipe"
    })
    expect(result.exitCode).toBe(0)
    expect(result.stderr.toString()).toContain("configuring stdio encoding")
    expect(result.stderr.toString()).not.toContain("Traceback")
  })

})
