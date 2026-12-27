import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

import pytest

from python.ipynb_helper import processes
from python.ipynb_helper import shared_kernel
from python.ipynb_helper.shared_kernel import _connection_file


def test_windows_managed_interrupt_awaits_async_manager(monkeypatch):
    calls = []

    class Manager:
        async def interrupt_kernel(self):
            calls.append("managed")

    client = SimpleNamespace(
        _ipynb_external=False,
        km=Manager(),
        _ipynb_control_info={},
    )
    monkeypatch.setattr(shared_kernel.os, "name", "nt")
    shared_kernel.interrupt_kernel(client)
    assert calls == ["managed"]


def test_connection_file_accepts_canonical_path_and_rejects_symlink_alias(tmp_path):
    data = {
        "transport": "tcp",
        "ip": "127.0.0.1",
        "key": "",
        "shell_port": 3000,
        "iopub_port": 3001,
        "stdin_port": 3002,
        "control_port": 3003,
        "hb_port": 3004,
    }
    path = tmp_path / "kernel.json"
    path.write_text(json.dumps(data))
    alias = tmp_path / "kernel-alias.json"
    try:
        alias.symlink_to(path)
    except OSError:
        pytest.skip("symlinks are unavailable on this platform")
    assert _connection_file(str(path)) == data
    with pytest.raises(ValueError, match="changed after approval"):
        _connection_file(str(alias))


def test_connection_file_identity_rejects_replacement(tmp_path):
    path = tmp_path / "kernel.json"
    data = {
        "transport": "tcp",
        "ip": "127.0.0.1",
        "key": "",
        "shell_port": 3000,
        "iopub_port": 3001,
        "stdin_port": 3002,
        "control_port": 3003,
        "hb_port": 3004,
    }
    path.write_text(json.dumps(data))
    approved = path.stat()
    data["shell_port"] = 4000
    replacement = tmp_path / "replacement.json"
    replacement.write_text(json.dumps(data))
    replacement.replace(path)
    with pytest.raises(ValueError, match="changed after approval"):
        _connection_file(
            str(path),
            {"dev": str(approved.st_dev), "ino": str(approved.st_ino)},
        )


def test_external_client_teardown_only_stops_its_channels():
    calls = []

    class Channels:
        def stop_channels(self):
            calls.append("stop")

    client = SimpleNamespace(
        _ipynb_external=True,
        kc=Channels(),
        shutdown_kernel=lambda: calls.append("shutdown"),
        cleanup_kernel=lambda: calls.append("cleanup"),
    )

    processes.teardown_client(client)

    assert calls == ["stop"]


def test_external_client_never_reports_a_kernel_pid():
    client = SimpleNamespace(
        _ipynb_external=True,
        km=SimpleNamespace(kernel_pid=123, provisioner=SimpleNamespace(pid=456)),
    )

    assert processes.get_kernel_pid(client) is None


def test_attached_connection_file_must_be_absolute_and_json():
    with pytest.raises(ValueError):
        _connection_file("relative.json")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as stream:
        json.dump({"ip": "127.0.0.1"}, stream)
        stream.flush()
        with pytest.raises(ValueError):
            _connection_file(os.path.abspath(stream.name))


def test_tearing_down_attached_client_leaves_external_kernel_alive(tmp_path):
    from jupyter_client import AsyncKernelClient, KernelManager
    from nbclient.util import run_sync

    manager = KernelManager()
    manager.start_kernel(cwd=str(tmp_path))
    try:
        attached = AsyncKernelClient()
        attached.load_connection_file(manager.connection_file)
        attached.start_channels()

        async def wait_ready():
            await attached.wait_for_ready(timeout=10)

        run_sync(wait_ready)()
        processes.teardown_client(SimpleNamespace(_ipynb_external=True, kc=attached))
        assert manager.is_alive()
    finally:
        manager.shutdown_kernel(now=True)


class HelperSession:
    def __init__(self, request):
        self.process = subprocess.Popen(
            [
                sys.executable,
                "-u",
                os.path.join(os.path.dirname(__file__), "..", "ipynb_runner.py"),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        self.lines = queue.Queue()
        self.reader = threading.Thread(
            target=lambda: [self.lines.put(line) for line in self.process.stdout],
            daemon=True,
        )
        self.reader.start()
        self.send(request)
        self.ready = self.read()

    def send(self, value):
        self.process.stdin.write(json.dumps(value) + "\n")
        self.process.stdin.flush()

    def read(self, timeout=20):
        return json.loads(self.lines.get(timeout=timeout))

    def close(self):
        if self.process.poll() is None:
            self.send({"mode": "shutdown"})
            self.process.wait(timeout=10)


def _write_notebook(path, source):
    import nbformat

    notebook = nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell(source)])
    nbformat.write(notebook, path)


def test_helper_protocol_managed_kernel_starts_executes_and_reports_identity(tmp_path):
    notebook = tmp_path / "managed.ipynb"
    _write_notebook(notebook, "40 + 2")
    session = HelperSession({"mode": "serve", "filePath": str(notebook), "id": 1})
    try:
        assert session.ready.get("ready") is True, session.ready
        assert session.ready["kernelSession"]
        assert session.ready["language"] == "python"
        session.send(
            {
                "mode": "cell",
                "filePath": str(notebook),
                "cellIndex": 0,
                "id": 2,
                "nonce": "exec",
            }
        )
        result = session.read()
        assert result["id"] == 2 and result["nonce"] == "exec"
        assert result["success"] is True
        assert result["outputs"][0]["resultPreview"] == "42"
    finally:
        session.close()


@pytest.mark.skipif(
    os.name == "nt",
    reason="external kernel interrupts are not supported on Windows",
)
def test_helper_protocol_attaches_executes_observes_interrupts_and_detaches(tmp_path):
    from jupyter_client import KernelManager

    notebook = tmp_path / "attached.ipynb"
    _write_notebook(
        notebook,
        "if globals().get('external_flag'):\n    import time, pathlib\n    pathlib.Path('running').touch()\n    time.sleep(30)\n1 + 1",
    )
    manager = KernelManager()
    manager.start_kernel(cwd=str(tmp_path))
    session = None
    try:
        session = HelperSession(
            {
                "mode": "serve",
                "filePath": str(notebook),
                "id": 10,
                "connection": {
                    "kind": "attached",
                    "connectionFile": os.path.realpath(manager.connection_file),
                },
            }
        )
        assert session.ready.get("ready") is True, session.ready
        assert session.ready["kernelSession"]
        session.send(
            {"mode": "cell", "filePath": str(notebook), "cellIndex": 0, "id": 11}
        )
        execution = session.read()
        assert execution["success"] is True

        observer = manager.client()
        observer.start_channels()
        try:
            observer.wait_for_ready(timeout=10)
            reply = observer.execute("external_flag = True", reply=True, timeout=5)
            assert reply["content"]["status"] == "ok"
        finally:
            observer.stop_channels()
        observed = []
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            event = session.read(timeout=2)
            if event.get("event") == "kernel" and event.get("status") == "external":
                observed.append(event)
            if observed and event.get("status") == "idle":
                break
        assert observed and observed[0]["externalCount"] >= 1

        observer = manager.client()
        observer.start_channels()
        try:
            observer.wait_for_ready(timeout=10)
            observer.execute("silent_flag = True", silent=True, reply=True, timeout=5)
            while True:
                event = session.read(timeout=3)
                if event.get("status") == "idle":
                    assert event["externalCount"] == observed[0]["externalCount"] + 1
                    break
        finally:
            observer.stop_channels()

        session.send(
            {"mode": "cell", "filePath": str(notebook), "cellIndex": 0, "id": 12}
        )
        deadline = time.monotonic() + 5
        while not (tmp_path / "running").exists():
            assert time.monotonic() < deadline
            time.sleep(0.02)
        session.send(
            {
                "mode": "runtime",
                "runtime": {"action": "interrupt"},
                "id": 13,
                "nonce": "interrupt",
            }
        )
        interrupted = session.read(timeout=20)
        assert interrupted["id"] == 13 and interrupted["nonce"] == "interrupt"
        assert interrupted["success"] is True
        cell = session.read(timeout=5)
        assert cell["id"] == 12 and not cell["success"]
        assert "KeyboardInterrupt" in cell["error"]["evalue"]
    finally:
        try:
            if session is not None:
                session.close()
            assert manager.is_alive()
            survivor = manager.client()
            survivor.start_channels()
            try:
                survivor.wait_for_ready(timeout=5)
            finally:
                survivor.stop_channels()
        finally:
            manager.shutdown_kernel(now=True)


def test_attached_local_kernel_death_emits_disconnected(tmp_path):
    from jupyter_client import KernelManager

    notebook = tmp_path / "death.ipynb"
    _write_notebook(notebook, "1 + 1")
    manager = KernelManager()
    manager.start_kernel(cwd=str(tmp_path))
    session = None
    try:
        session = HelperSession(
            {
                "mode": "serve",
                "filePath": str(notebook),
                "id": 30,
                "connection": {
                    "kind": "attached",
                    "connectionFile": os.path.realpath(manager.connection_file),
                },
            }
        )
        assert session.ready.get("ready") is True
        session.send(
            {"mode": "cell", "filePath": str(notebook), "cellIndex": 0, "id": 31}
        )
        assert session.read()["success"] is True
        manager.shutdown_kernel(now=True)
        observed = False
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                event = session.read(timeout=1)
            except queue.Empty:
                continue
            if event.get("event") == "kernel" and event.get("status") == "disconnected":
                observed = True
                break
        assert observed, "observer did not report external kernel death"
    finally:
        if session is not None:
            session.close()
        try:
            manager.shutdown_kernel(now=True)
        except Exception:
            pass
