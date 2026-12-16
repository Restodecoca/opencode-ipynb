import queue
import subprocess
import sys
import time
import types
from types import SimpleNamespace

from python.ipynb_helper import one_shot, serve_loop


class _SetupContext:
    def __init__(self, client):
        self.client = client

    def __enter__(self):
        return self.client

    def __exit__(self, exc_type, exc, tb):
        return False


def test_one_shot_redirects_kernel_stdout_and_stderr(monkeypatch):
    setups = []

    class Client:
        def __init__(self, nb, **kwargs):
            self.nb = nb
            self.timeout = None

        def setup_kernel(self, env=None, **kwargs):
            setups.append((env, kwargs))
            return _SetupContext(self)

        def execute_cell(self, cell, index):
            return None

    nbclient = types.ModuleType("nbclient")
    nbclient.NotebookClient = Client
    monkeypatch.setitem(sys.modules, "nbclient", nbclient)

    nb = SimpleNamespace(
        cells=[{"cell_type": "code", "source": "x = 1", "metadata": {}}],
        metadata={},
    )
    response = one_shot.run_nbclient(
        {"mode": "all", "timeoutMs": 5000},
        nb,
        "n.ipynb",
        time.time(),
        resolve_kernel_name_fn=lambda req, notebook: "python3",
        kernel_env_fn=lambda req: {"K": "V"},
        get_kernel_pid_fn=lambda client: None,
        kill_kernel_process_group_fn=lambda *args: None,
        set_active_client_fn=lambda client: None,
    )
    assert response["success"] is True
    assert setups == [
        (
            {"K": "V"},
            {
                "stdout": subprocess.DEVNULL,
                "stderr": subprocess.DEVNULL,
            },
        )
    ]


def test_serve_mode_redirects_kernel_stdout_and_stderr(monkeypatch):
    starts = []
    client_ref = {}

    class Client:
        def __init__(self, nb, **kwargs):
            self.nb = nb
            self.kwargs = kwargs
            self.timeout = None
            client_ref["client"] = self

        def create_kernel_manager(self):
            self.km = SimpleNamespace()
            return self.km

        def start_new_kernel(self, env=None, **kwargs):
            starts.append((env, kwargs))

        def start_new_kernel_client(self):
            return None

    nbformat = types.ModuleType("nbformat")
    nbformat.read = lambda file_path, as_version=4: SimpleNamespace(
        cells=[{"cell_type": "code", "source": "x = 1", "metadata": {}}],
        metadata={},
    )
    nbclient = types.ModuleType("nbclient")
    nbclient.NotebookClient = Client
    monkeypatch.setitem(sys.modules, "nbformat", nbformat)
    monkeypatch.setitem(sys.modules, "nbclient", nbclient)

    responses = []
    incoming = queue.Queue()
    incoming.put({"__invalid_request__": True})
    incoming.put(None)
    reads = []

    def start_request_reader(client, busy, cancelled):
        reads.append((client, busy, cancelled))
        return incoming

    result = serve_loop.serve_mode(
        {
            "mode": "serve",
            "filePath": "n.ipynb",
            "timeoutMs": 5000,
            "kernel": "python3",
        },
        start_request_reader,
        write_response_fn=responses.append,
        kernel_env_fn=lambda req: {"K": "V"},
        get_kernel_pid_fn=lambda client: None,
        kill_kernel_process_group_fn=lambda *args: None,
        teardown_client_fn=lambda *args: None,
        set_active_client_fn=lambda client: None,
    )
    assert result == 0
    assert starts == [
        (
            {"K": "V"},
            {
                "stdout": subprocess.DEVNULL,
                "stderr": subprocess.DEVNULL,
            },
        )
    ]
    assert responses and responses[0]["ready"] is True
    assert len(responses) == 2
    assert responses[1]["error"]["ename"] == "InvalidRequest"
    assert reads == [(client_ref["client"], reads[0][1], reads[0][2])]
