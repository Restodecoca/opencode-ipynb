"""Attach a jupyter_client-shaped interface to a Jupyter Server kernel."""

import asyncio
import json
import queue
import struct
import threading
import time
from urllib.parse import urlsplit

from jupyter_client.jsonutil import extract_dates, json_default
from jupyter_client.session import Session
from tornado.httpclient import HTTPRequest
from tornado.websocket import websocket_connect

_QUEUE_LIMIT = 256
_MAX_BINARY_BUFFERS = 1024
_MAX_BINARY_HEADER_BYTES = 64 * 1024


def _deserialize_binary_message(raw):
    if len(raw) < 8:
        raise ValueError("binary Jupyter frame is too small")
    nbufs = struct.unpack("!I", raw[:4])[0]
    if nbufs < 1 or nbufs > _MAX_BINARY_BUFFERS:
        raise ValueError("binary Jupyter frame has an invalid buffer count")
    header_bytes = 4 * (nbufs + 1)
    if len(raw) < header_bytes:
        raise ValueError("binary Jupyter frame has an invalid header")
    offsets = list(struct.unpack("!" + "I" * nbufs, raw[4:header_bytes]))
    if offsets[0] != header_bytes:
        raise ValueError("binary Jupyter frame has an invalid first offset")
    bounds = offsets + [len(raw)]
    if any(left >= right for left, right in zip(bounds, bounds[1:], strict=False)):
        raise ValueError("binary Jupyter frame has invalid buffer offsets")
    buffers = [raw[left:right] for left, right in zip(bounds, bounds[1:], strict=False)]
    if len(buffers[0]) > _MAX_BINARY_HEADER_BYTES:
        raise ValueError("binary Jupyter frame JSON is too large")
    message = json.loads(buffers[0].decode("utf-8"))
    if not isinstance(message, dict) or not isinstance(message.get("header"), dict):
        raise ValueError("binary Jupyter frame is not a kernel message")
    message["header"] = extract_dates(message["header"])
    message["parent_header"] = extract_dates(message.get("parent_header", {}))
    message["buffers"] = buffers[1:]
    return message


class _Channel:
    def __init__(self, client, name):
        self.client, self.name = client, name

    async def get_msg(self, timeout=None):
        return await self.client._get(self.name, timeout)

    def send(self, message):
        message = dict(message)
        message["channel"] = self.name
        return self.client._send(message)


class ServerKernelClient:
    """A small AsyncKernelClient-compatible client for existing server kernels."""

    def __init__(self, connection, *, observer=None):
        if not isinstance(connection, dict) or connection.get("kind") != "server":
            raise ValueError("expected a server connection")
        raw = connection.get("serverUrl")
        kernel_id = connection.get("kernelId")
        if (
            not isinstance(raw, str)
            or not isinstance(kernel_id, str)
            or not kernel_id
            or any(c in kernel_id for c in "/?#")
            or any(ord(c) < 32 for c in kernel_id)
        ):
            raise ValueError("serverUrl and kernelId are required")
        parsed = urlsplit(raw)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("invalid server URL")
        self.kernel_id = kernel_id
        self.session = Session()
        self._token = connection.get("token") or ""
        base = parsed.path.rstrip("/")
        ws_scheme = "wss" if parsed.scheme == "https" else "ws"
        self._url = (
            f"{ws_scheme}://{parsed.netloc}{base}/api/kernels/{kernel_id}/channels"
        )
        self._queues = {n: [] for n in ("shell", "iopub", "control")}
        self.shell_channel = _Channel(self, "shell")
        self.iopub_channel = _Channel(self, "iopub")
        self.control_channel = _Channel(self, "control")
        self._closed = threading.Event()
        self._ready = threading.Event()
        self._thread = None
        self._loop = None
        self._ws = None
        self._fatal_error = None
        self._lock = threading.Lock()
        self._waiters = set()
        self._interrupt_ids = set()
        self._observer = observer
        self._executions = set()
        self._space = asyncio.Event()

    def start_channels(self):
        if self._thread and self._thread.is_alive():
            return
        self._closed.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self):
        asyncio.run(self._connect_loop())

    async def _connect_loop(self):
        self._loop = asyncio.get_running_loop()
        try:
            headers = {"Authorization": "token " + self._token} if self._token else {}
            request = HTTPRequest(
                self._url,
                headers=headers,
                follow_redirects=False,
                request_timeout=10,
                connect_timeout=10,
            )
            self._ws = await websocket_connect(request)
            self._ready.set()
            while not self._closed.is_set():
                raw = await self._ws.read_message()
                if raw is None:
                    break
                if isinstance(raw, bytes):
                    try:
                        msg = _deserialize_binary_message(raw)
                    except (
                        TypeError,
                        ValueError,
                        UnicodeError,
                        json.JSONDecodeError,
                    ) as exc:
                        self._fatal_error = RuntimeError(
                            "invalid binary Jupyter websocket frame"
                        )
                        self._fatal_error.__cause__ = exc
                        break
                else:
                    try:
                        msg = json.loads(raw)
                    except (TypeError, ValueError):
                        continue
                channel = msg.get("channel")
                if channel in self._queues:
                    if channel == "iopub":
                        if self._observer is not False:
                            # Pause this dedicated socket rather than lose observer events.
                            with self._lock:
                                full = len(self._queues[channel]) >= _QUEUE_LIMIT
                                if full:
                                    self._space.clear()
                            if full:
                                await self._space.wait()
                                if self._closed.is_set():
                                    break
                        if self._observer is False and not self._execution_output(msg):
                            continue
                    header = msg["header"]
                    msg["msg_type"] = header["msg_type"]
                    msg["msg_id"] = header["msg_id"]
                    msg["header"] = extract_dates(header)
                    msg["parent_header"] = extract_dates(msg.get("parent_header", {}))
                    with self._lock:
                        if len(self._queues[channel]) >= _QUEUE_LIMIT:
                            self._fatal_error = RuntimeError(
                                f"{channel} message queue capacity exceeded"
                            )
                            break
                        self._queues[channel].append(msg)
                        self._notify()
        except Exception:  # noqa: BLE001 - redact all transport errors at the thread boundary
            # Do not propagate Tornado's exception text; it can contain request headers.
            self._fatal_error = RuntimeError(
                "server kernel websocket connection failed"
            )
        finally:
            with self._lock:
                self._closed.set()
                self._notify()
            self._ready.set()
            if self._ws:
                self._ws.close()

    def _execution_output(self, msg):
        # Only visible executions have an IOPub consumer. Silent probes and
        # kernel_info requests await shell replies only, even after idle.
        parent = msg.get("parent_header", {})
        msg_id = parent.get("msg_id")
        kind = msg["header"]["msg_type"]
        with self._lock:
            if kind == "debug_event" and self._executions:
                return (
                    parent.get("session", self.session.session) == self.session.session
                )
            if msg_id not in self._executions:
                return False
            if kind == "status" and msg["content"].get("execution_state") == "idle":
                self._executions.remove(msg_id)
            return True

    def stop_channels(self):
        # Detach only: never send a shutdown request to the shared kernel.
        self._closed.set()
        if self._loop and self._ws and not self._loop.is_closed():
            try:
                self._loop.call_soon_threadsafe(self._space.set)
                self._loop.call_soon_threadsafe(self._ws.close)
            except RuntimeError:
                pass
        if self._thread and self._thread is not threading.current_thread():
            self._thread.join(timeout=2)

    async def wait_for_ready(self, timeout=None):
        await asyncio.to_thread(self._ready.wait, timeout)
        if not self._ready.is_set() or self._closed.is_set():
            raise RuntimeError(
                "server kernel websocket did not become ready"
            ) from self._fatal_error

    def is_alive(self):
        return bool(
            self._thread and self._thread.is_alive() and not self._closed.is_set()
        )

    def _notify(self):
        # The WebSocket runs on a separate loop from notebook consumers.
        for loop, event in self._waiters:
            loop.call_soon_threadsafe(event.set)

    async def _get(self, channel, timeout=None, parent=None):
        loop = asyncio.get_running_loop()
        event = asyncio.Event()
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            with self._lock:
                messages = self._queues[channel]
                for index, msg in enumerate(messages):
                    msg_parent = msg["parent_header"].get("msg_id")
                    if (
                        channel == "control"
                        and parent is None
                        and msg_parent in self._interrupt_ids
                    ):
                        continue
                    if parent is None or msg_parent == parent:
                        if (
                            self._observer is not False
                            and channel == "iopub"
                            and len(messages) == _QUEUE_LIMIT
                        ):
                            self._loop.call_soon_threadsafe(self._space.set)
                        return messages.pop(index)
                if self._fatal_error:
                    raise RuntimeError(str(self._fatal_error)) from self._fatal_error
                if self._closed.is_set():
                    raise RuntimeError("server kernel websocket closed")
                event.clear()
                self._waiters.add((loop, event))
            try:
                remaining = None if deadline is None else deadline - time.monotonic()
                await asyncio.wait_for(event.wait(), remaining)
            except TimeoutError:
                raise queue.Empty from None
            finally:
                with self._lock:
                    self._waiters.discard((loop, event))

    async def get_shell_msg(self, timeout=None):
        return await self.shell_channel.get_msg(timeout)

    async def get_control_msg(self, timeout=None):
        return await self.control_channel.get_msg(timeout)

    async def interrupt(self, timeout=5):
        # The reader thread must not share the execution session's message counter.
        request = Session().msg("interrupt_request")
        msg_id = request["msg_id"]
        with self._lock:
            self._interrupt_ids.add(msg_id)
        try:
            self.control_channel.send(request)
            reply = await self._wait_for_reply(msg_id, "control", timeout)
            if (
                reply["msg_type"] != "interrupt_reply"
                or reply["content"].get("status") != "ok"
            ):
                raise RuntimeError("kernel rejected interrupt")
        finally:
            with self._lock:
                self._interrupt_ids.discard(msg_id)

    async def get_iopub_msg(self, timeout=None):
        return await self.iopub_channel.get_msg(timeout)

    def _send(self, message):
        if not self._loop or not self._ws or self._closed.is_set():
            raise RuntimeError("server kernel websocket is not connected")

        async def write():
            # Receive-only clients observe all broadcasts. The serve loop's
            # execution connection identifies itself by sending kernel_info.
            if self._observer is None:
                with self._lock:
                    self._observer = False
                    self._queues["iopub"].clear()
                self._space.set()
            await self._ws.write_message(json.dumps(message, default=json_default))

        future = asyncio.run_coroutine_threadsafe(write(), self._loop)
        future.result(timeout=10)

    def kernel_info(self, reply=False, timeout=None):
        msg = self._new_message("kernel_info_request", "shell")
        self._send(msg)
        if not reply:
            return msg["msg_id"]
        return self._wait_for_reply(msg["msg_id"], "shell", timeout)

    def execute(self, code, reply=False, **kwargs):
        content = {
            "code": code,
            "silent": kwargs.get("silent", False),
            "store_history": kwargs.get("store_history", True),
            "user_expressions": kwargs.get("user_expressions", {}),
            "allow_stdin": kwargs.get("allow_stdin", False),
            "stop_on_error": kwargs.get("stop_on_error", True),
        }
        msg = self._new_message("execute_request", "shell", content)
        msg_id = msg["msg_id"]
        if not content["silent"]:
            with self._lock:
                self._executions.add(msg_id)
        try:
            self._send(msg)
        except Exception:
            with self._lock:
                self._executions.discard(msg_id)
            raise
        if not reply:
            return msg_id
        return self._wait_for_reply(msg_id, "shell", kwargs.get("timeout"))

    async def _wait_for_reply(self, msg_id, channel, timeout):
        try:
            return await self._get(channel, timeout, parent=msg_id)
        except queue.Empty:
            raise TimeoutError("Timed out waiting for kernel reply") from None

    def _new_message(self, msg_type, channel, content=None):
        msg = self.session.msg(msg_type, content)
        msg["channel"] = channel
        return msg
