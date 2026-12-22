import asyncio
import json
import os
import queue
import struct
import tempfile
from pathlib import Path

import pytest
from tornado.testing import AsyncHTTPTestCase, gen_test
from tornado.web import Application
from tornado.websocket import WebSocketHandler

from python.ipynb_helper.server_kernel import ServerKernelClient


def test_server_connection_rejects_url_credentials_query_and_fragment():

    for url in (
        "ftp://localhost/",
        "http://user:pass@localhost/",
        "http://localhost/?token=secret",
        "http://localhost/#fragment",
    ):
        with pytest.raises(ValueError):
            ServerKernelClient({"kind": "server", "serverUrl": url, "kernelId": "k"})


def test_server_connection_requires_kernel_and_safe_url():

    client = ServerKernelClient(
        {
            "kind": "server",
            "serverUrl": "https://localhost:8888/jupyter/",
            "kernelId": "abc",
            "token": "private",
        }
    )
    assert client.kernel_id == "abc"
    assert client.session.session
    client.stop_channels()


def test_server_connection_never_places_token_in_diagnostics_or_url():

    secret = "not-for-logs"
    client = ServerKernelClient(
        {
            "kind": "server",
            "serverUrl": "http://localhost:8888/base/",
            "kernelId": "abc",
            "token": secret,
        }
    )
    assert secret not in client._url
    assert client._url == "ws://localhost:8888/base/api/kernels/abc/channels"


class _KernelSocket(WebSocketHandler):
    authorization = None

    def check_origin(self, origin):
        return True

    def open(self):
        self.set_nodelay(True)
        self.application.settings["sockets"].append(self)

    def prepare(self):
        type(self).authorization = self.request.headers.get("Authorization")

    def on_message(self, raw):
        request = json.loads(raw)
        kind = request["header"]["msg_type"]
        channel = request["channel"]
        if kind == "disconnect_probe":
            self.close()
            return
        reply = {
            "header": {
                "msg_id": "reply-id",
                "msg_type": kind.replace("_request", "_reply"),
                "session": "server-session",
                "username": "test",
                "date": "2026-01-01T00:00:00Z",
                "version": "5.3",
            },
            "parent_header": request["header"],
            "metadata": {},
            "content": {"status": "ok", "implementation": "loopback"},
            "channel": channel,
            "buffers": [],
        }
        if kind == "interrupt_request" and self.application.settings.get("reject"):
            self.write_message({**reply, "parent_header": {"msg_id": "unrelated"}})
            reply["content"] = {"status": "error"}
        if request["content"].get("silent"):
            reply["content"]["user_expressions"] = {
                name: {"status": "ok", "data": {"text/plain": "'4'"}}
                for name in request["content"]["user_expressions"]
            }
            self.write_message(
                {
                    **reply,
                    "channel": "iopub",
                    "header": {**reply["header"], "msg_type": "status"},
                    "content": {"execution_state": "busy"},
                }
            )
        self.write_message(json.dumps(reply))
        if kind == "interrupt_request":
            self.write_message(
                {
                    **reply,
                    "header": {**reply["header"], "msg_type": "debug_reply"},
                    "parent_header": {"msg_id": "debug-id"},
                }
            )
        if kind == "execute_request" and not request["content"].get("silent"):
            self.write_message(
                {
                    "header": {**reply["header"], "msg_type": "stream"},
                    "parent_header": request["header"],
                    "metadata": {},
                    "content": {"name": "stdout", "text": "4\n"},
                    "channel": "iopub",
                }
            )
        if kind == "execute_request":
            self.write_message(
                json.dumps(
                    {
                        "header": {
                            **reply["header"],
                            "msg_id": "idle",
                            "msg_type": "status",
                        },
                        "parent_header": request["header"],
                        "metadata": {},
                        "content": {"execution_state": "idle"},
                        "channel": "iopub",
                        "buffers": [],
                    }
                )
            )


class _BinarySocket(WebSocketHandler):
    def check_origin(self, origin):
        return True

    def on_message(self, raw):
        request = json.loads(raw)
        parent = request.get("header", {})
        message = {
            "header": {
                "msg_id": "binary-reply",
                "msg_type": "binary_reply",
                "session": request.get("header", {}).get("session"),
            },
            "parent_header": parent,
            "metadata": {},
            "content": {"status": "ok"},
            "buffers": [b"buffer-one", b"buffer-two"],
            "channel": "shell",
        }
        self.write_message(_binary_frame(message), binary=True)


class _BadBinarySocket(WebSocketHandler):
    def check_origin(self, origin):
        return True

    def on_message(self, raw):
        self.write_message(b"\x00\x01not-json", binary=True)


def _binary_frame(message):
    payload = dict(message)
    buffers = list(payload.pop("buffers", []))
    payload["buffers"] = []
    buffers.insert(0, json.dumps(payload).encode("utf-8"))
    count = len(buffers)
    offsets = [4 * (count + 1)]
    for buffer in buffers[:-1]:
        offsets.append(offsets[-1] + len(buffer))
    header = struct.pack("!" + "I" * (count + 1), count, *offsets)
    return b"".join([header, *buffers])


class ServerKernelWebSocketTest(AsyncHTTPTestCase):
    def get_app(self):
        return Application(
            [
                (r"/api/kernels/test-kernel/channels", _KernelSocket),
                (r"/api/kernels/binary-kernel/channels", _BinarySocket),
                (r"/api/kernels/bad-binary-kernel/channels", _BadBinarySocket),
            ],
            sockets=[],
        )

    @gen_test
    async def test_kernel_info_execute_idle_control_auth_and_disconnect(self):

        secret = "header-only-secret"
        client = ServerKernelClient(
            {
                "kind": "server",
                "serverUrl": self.get_url("/"),
                "kernelId": "test-kernel",
                "token": secret,
            }
        )
        client.start_channels()
        try:
            await client.wait_for_ready(timeout=3)
            assert _KernelSocket.authorization == "token " + secret
            info = await client.kernel_info(reply=True, timeout=3)
            assert info["content"]["implementation"] == "loopback"
            assert info["header"]["msg_type"] == "kernel_info_reply"

            execution = await client.execute("2 + 2", reply=True, timeout=3)
            assert execution["header"]["msg_type"] == "execute_reply"
            assert (await client.get_iopub_msg(timeout=3))["content"]["text"] == "4\n"
            idle = await client.get_iopub_msg(timeout=3)
            assert (
                idle["parent_header"]["msg_id"] == execution["parent_header"]["msg_id"]
            )
            assert idle["content"]["execution_state"] == "idle"

            control = client.session.msg("control_probe")
            client.control_channel.send(control)
            control_reply = await client.get_control_msg(timeout=3)
            assert control_reply["channel"] == "control"
            client.control_channel.send(
                client._new_message("disconnect_probe", "control")
            )
            with pytest.raises(RuntimeError, match="closed"):
                await client.get_control_msg(timeout=3)
            assert not client.is_alive()
        finally:
            client.stop_channels()
        assert not client.is_alive()

    @gen_test
    async def test_nbclient_executes_cell(self):
        from nbclient import NotebookClient
        from nbformat.v4 import new_code_cell, new_notebook

        cell = new_code_cell("print(2 + 2)")
        notebook = NotebookClient(new_notebook(cells=[cell]), timeout=3)
        client = ServerKernelClient(
            {
                "kind": "server",
                "serverUrl": self.get_url("/"),
                "kernelId": "test-kernel",
            }
        )
        notebook.kc = client
        client.start_channels()
        try:
            await client.wait_for_ready(timeout=3)
            result = await notebook.async_execute_cell(cell, 0)
            assert result.outputs[0].text == "4\n"
            first = client.kernel_info()
            second = await client.kernel_info(reply=True, timeout=2)
            assert second["parent_header"]["msg_id"] != first
            assert (await client.get_shell_msg(timeout=1))["parent_header"][
                "msg_id"
            ] == first
        finally:
            await asyncio.to_thread(client.stop_channels)

    @gen_test(timeout=12)
    async def test_observer_preserves_burst_while_consumer_is_paused(self):
        observer = ServerKernelClient(
            {
                "kind": "server",
                "serverUrl": self.get_url("/"),
                "kernelId": "test-kernel",
            },
            observer=True,
        )
        observer.start_channels()
        try:
            await observer.wait_for_ready(timeout=3)
            socket = self._app.settings["sockets"][0]
            for i in range(600):
                await socket.write_message(
                    {
                        "channel": "iopub",
                        "header": {"msg_id": str(i), "msg_type": "stream"},
                        "parent_header": {"session": "other"},
                        "content": {"name": "stdout", "text": str(i)},
                    }
                )
            for i in range(600):
                msg = await observer.get_iopub_msg(timeout=2)
                assert msg["content"]["text"] == str(i)
        finally:
            await asyncio.to_thread(observer.stop_channels)

    @gen_test(timeout=12)
    async def test_sustained_idle_traffic_and_silent_probes(self):
        from types import SimpleNamespace

        from python.ipynb_helper.runtime_tools import _kernel_value

        client = ServerKernelClient(
            {
                "kind": "server",
                "serverUrl": self.get_url("/"),
                "kernelId": "test-kernel",
            }
        )
        client.start_channels()
        try:
            await client.wait_for_ready(timeout=3)
            await client.kernel_info(reply=True, timeout=2)
            socket = self._app.settings["sockets"][0]
            for i in range(600):
                await socket.write_message(
                    {
                        "channel": "iopub",
                        "header": {"msg_id": str(i), "msg_type": "stream"},
                        "parent_header": {"session": "other", "msg_id": "external"},
                        "content": {"name": "stdout", "text": "external"},
                    }
                )
            await client.kernel_info(reply=True, timeout=2)
            notebook = SimpleNamespace(kc=client)
            for _ in range(300):
                assert (
                    await asyncio.to_thread(_kernel_value, notebook, "2+2", 2000) == 4
                )
            execution = await client.execute("print(4)", reply=True, timeout=2)
            stream = await client.get_iopub_msg(timeout=2)
            assert stream["parent_header"] == execution["parent_header"]
            assert stream["content"]["text"] == "4\n"
            assert (await client.get_iopub_msg(timeout=2))["content"][
                "execution_state"
            ] == "idle"
        finally:
            await asyncio.to_thread(client.stop_channels)

    @pytest.mark.skipif(
        os.name == "nt",
        reason="external kernel interrupts are not supported on Windows",
    )
    @gen_test(timeout=12)
    async def test_serve_attach_observer_and_concurrent_interrupt(self):
        import nbformat

        from python.ipynb_helper.serve_loop import serve_mode
        from python.ipynb_helper.shared_kernel import interrupt_kernel

        loop = asyncio.get_running_loop()
        incoming = queue.Queue()
        responses = asyncio.Queue()
        clients = []

        def reader(client, busy, cancelled):
            clients.append(client)
            return incoming

        def emit(response, nonce=None):
            loop.call_soon_threadsafe(responses.put_nowait, response)

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "attach.ipynb"
            nbformat.write(nbformat.v4.new_notebook(), path)
            init = {
                "filePath": str(path),
                "mode": "serve",
                "timeoutMs": 3000,
                "connection": {
                    "kind": "server",
                    "serverUrl": self.get_url("/"),
                    "kernelId": "test-kernel",
                    "token": "observer-token",
                },
            }
            task = asyncio.create_task(
                asyncio.to_thread(serve_mode, init, reader, write_response_fn=emit)
            )
            try:
                ready = await asyncio.wait_for(responses.get(), 5)
                assert ready.get("ready"), ready
                assert ready["kernelSession"] == "server-session"
                primary, observer = self._app.settings["sockets"]
                for socket in (primary, observer):
                    assert (
                        socket.request.headers["Authorization"]
                        == "token observer-token"
                    )
                await observer.write_message(
                    {
                        "channel": "iopub",
                        "header": {"msg_id": "external", "msg_type": "execute_input"},
                        "parent_header": {
                            "session": "other",
                            "msg_type": "execute_request",
                        },
                        "content": {},
                    }
                )
                event = await asyncio.wait_for(responses.get(), 2)
                assert event == {
                    "event": "kernel",
                    "status": "external",
                    "externalCount": 1,
                    "kernelSession": "server-session",
                }
                client = clients[0]
                debug, _ = await asyncio.gather(
                    client.kc.get_control_msg(timeout=2),
                    asyncio.to_thread(interrupt_kernel, client),
                )
                assert debug["msg_type"] == "debug_reply"
                self._app.settings["reject"] = True
                with pytest.raises(RuntimeError, match="rejected interrupt"):
                    await asyncio.to_thread(interrupt_kernel, client)
                unrelated = await client.kc.get_control_msg(timeout=1)
                assert unrelated["parent_header"]["msg_id"] == "unrelated"
            finally:
                incoming.put(None)
                await task
            assert not client.kc.is_alive()
            assert not client._ipynb_observer.is_alive()

    @gen_test
    async def test_binary_frames_decode_jupyter_buffers(self):

        client = ServerKernelClient(
            {
                "kind": "server",
                "serverUrl": self.get_url("/"),
                "kernelId": "binary-kernel",
            }
        )
        client.start_channels()
        try:
            await client.wait_for_ready(timeout=3)
            client.shell_channel.send(client.session.msg("binary_probe"))
            reply = await client.get_shell_msg(timeout=3)
            assert reply["msg_type"] == "binary_reply"
            assert reply["buffers"] == [b"buffer-one", b"buffer-two"]
        finally:
            client.stop_channels()

    @gen_test
    async def test_invalid_binary_frame_fails_explicitly(self):

        client = ServerKernelClient(
            {
                "kind": "server",
                "serverUrl": self.get_url("/"),
                "kernelId": "bad-binary-kernel",
            }
        )
        client.start_channels()
        try:
            await client.wait_for_ready(timeout=3)
            client.shell_channel.send(client.session.msg("binary_probe"))
            with pytest.raises(RuntimeError, match="invalid binary"):
                await client.get_shell_msg(timeout=3)
        finally:
            client.stop_channels()
