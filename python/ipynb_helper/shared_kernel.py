"""Attach a NotebookClient to an already-running Jupyter kernel."""

from __future__ import annotations

import asyncio
import json
import os
import queue
import stat
import threading
import time
from concurrent.futures import Future
from typing import Any


def _connection_file(value: Any, expected: Any = None) -> dict[str, Any]:
    if not isinstance(value, str) or not os.path.isabs(value):
        raise ValueError("attached connectionFile must be an absolute path")
    path = os.path.realpath(value)
    if os.path.normcase(path) != os.path.normcase(os.path.abspath(value)):
        raise ValueError("connection path changed after approval")
    approved = os.stat(path, follow_symlinks=False)
    if not stat.S_ISREG(approved.st_mode):
        raise ValueError("attached connectionFile must be a regular file")
    flags = os.O_RDONLY
    flags |= getattr(os, "O_NOFOLLOW", 0)
    flags |= getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not os.path.samestat(approved, info):
            raise ValueError("connection file changed during open")
        if expected is not None:
            if not isinstance(expected, dict):
                raise ValueError("invalid connection file identity")
            try:
                dev = int(expected.get("dev"))
                ino = int(expected.get("ino"))
            except (TypeError, ValueError):
                raise ValueError("invalid connection file identity") from None
            if (info.st_dev, info.st_ino) != (dev, ino):
                raise ValueError("connection file changed after approval")
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("attached connectionFile must be a regular file")
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            raw = stream.read(65537)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(raw) > 65536:
        raise ValueError("connection file is too large")
    data = json.loads(raw)
    ports = ("shell_port", "iopub_port", "stdin_port", "control_port", "hb_port")
    if (
        not isinstance(data, dict)
        or data.get("transport", "tcp") != "tcp"
        or data.get("ip") not in ("127.0.0.1", "::1", "localhost")
        or not isinstance(data.get("key"), str)
        or any(type(data.get(k)) is not int or not 0 < data[k] <= 65535 for k in ports)
    ):
        raise ValueError("invalid attached connection file")
    return data


def attach_client(client: Any, connection: dict[str, Any]) -> Any:
    kind = connection.get("kind")
    if kind == "attached":
        from jupyter_client import AsyncKernelClient

        info = _connection_file(
            connection.get("connectionFile"),
            connection.get("connectionIdentity"),
        )
        kc = AsyncKernelClient()
        kc.load_connection_info(info)
    elif kind == "server":
        from .server_kernel import ServerKernelClient

        kc = ServerKernelClient(connection, observer=False)
    else:
        raise ValueError("unknown external kernel connection kind")
    client.km = None
    client.kc = kc
    client._ipynb_external = True
    client._ipynb_external_count = 0
    client._ipynb_foreign_busy = False
    client._ipynb_probe_sessions = set()
    client._ipynb_connection = dict(connection)
    kc.start_channels()
    kc.allow_stdin = False
    return kc


async def kernel_identity(kc: Any, timeout: float = 10) -> dict[str, Any]:
    reply = await kc.kernel_info(reply=True, timeout=timeout)
    content = reply.get("content", {})
    header = reply.get("header", {})
    return {
        "implementation": content.get("implementation"),
        "kernelSession": header.get("session"),
        "languageInfo": content.get("language_info", {}),
    }


def interrupt_kernel(client: Any) -> None:
    if os.name == "nt" and not getattr(client, "_ipynb_external", False):
        manager = getattr(client, "km", None)
        interrupt = getattr(manager, "interrupt_kernel", None)
        if callable(interrupt):
            result = interrupt()
            if hasattr(result, "__await__"):

                async def wait() -> None:
                    await result

                asyncio.run(wait())
            return
    if os.name == "nt":
        raise RuntimeError("external kernel interrupts are not supported on Windows")
    if not hasattr(client, "_ipynb_control_info"):
        interrupt = getattr(client.kc, "interrupt", None)
        if not callable(interrupt):
            raise RuntimeError("kernel client does not support interrupt")
        result = interrupt()
        if hasattr(result, "__await__"):

            async def wait() -> None:
                await result

            asyncio.run(wait())
        return

    from jupyter_client import BlockingKernelClient

    # The reader thread must not touch the execution thread's ZMQ sockets.
    control = BlockingKernelClient()
    control.load_connection_info(client._ipynb_control_info)
    try:
        control.start_channels(shell=False, iopub=False, stdin=False, hb=False)
        request = control.session.msg("interrupt_request")
        control.control_channel.send(request)
        reply = control.get_control_msg(timeout=5)
        if (
            reply["parent_header"]["msg_id"] != request["msg_id"]
            or reply["content"].get("status") != "ok"
        ):
            raise RuntimeError("kernel rejected interrupt")
    finally:
        control.stop_channels()


def probe_foreign_idle(client: Any) -> None:
    connection = client._ipynb_connection
    try:
        if connection.get("kind") == "attached":
            from jupyter_client import BlockingKernelClient

            control = BlockingKernelClient()
            control.load_connection_info(client._ipynb_control_info)
            control.start_channels(
                shell=True, iopub=False, stdin=False, hb=False, control=False
            )
            try:
                client._ipynb_probe_sessions.add(control.session.session)
                request = control.execute(
                    "", silent=True, store_history=False, allow_stdin=False
                )
                reply = control.get_shell_msg(timeout=60)
                if reply["parent_header"].get("msg_id") == request:
                    client._ipynb_foreign_busy = False
            finally:
                control.stop_channels()
            return
        if connection.get("kind") == "server":
            from .server_kernel import ServerKernelClient

            control = ServerKernelClient(connection, observer=False)
            control.start_channels()
            try:
                asyncio.run(control.wait_for_ready(timeout=10))
                client._ipynb_probe_sessions.add(control.session.session)
                asyncio.run(
                    control.execute(
                        "", reply=True, silent=True, store_history=False, timeout=60
                    )
                )
                client._ipynb_foreign_busy = False
            finally:
                control.stop_channels()
    except Exception:
        return


def start_observer(client: Any, emit: Any) -> None:
    """Own the subscriber and its sockets entirely on the observer thread."""
    connection = client._ipynb_connection
    stop = client._ipynb_observer_stop = threading.Event()
    ready: Future[None] = Future()
    own_session = client.kc.session.session

    def mark_disconnected() -> None:
        client._ipynb_foreign_busy = False
        debugger = getattr(client, "_ipynb_debug", None)
        if debugger is not None:
            debugger.invalidate()
            client._ipynb_debug = None
        if not stop.is_set():
            emit({"event": "kernel", "status": "disconnected"})

    async def observer_alive(observer: Any) -> bool:
        probe = getattr(observer, "_async_is_alive", None)
        if callable(probe):
            try:
                return bool(await probe())
            except Exception:
                return False
        probe = getattr(observer, "is_alive", None)
        if callable(probe):
            try:
                return bool(probe())
            except Exception:
                return False
        return True

    async def wait_alive(observer: Any, timeout: float = 1.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not stop.is_set():
            if await observer_alive(observer):
                return True
            await asyncio.sleep(0.1)
        return stop.is_set()

    async def observe() -> bool:
        if connection.get("kind") == "attached":
            from jupyter_client import AsyncKernelClient

            info = client._ipynb_control_info
            connection_file = connection.get("connectionFile")
            if isinstance(connection_file, str):
                info = _connection_file(
                    connection_file,
                    connection.get("connectionIdentity"),
                )
                client._ipynb_control_info = info
            observer = AsyncKernelClient()
            observer.load_connection_info(info)
        else:
            from .server_kernel import ServerKernelClient

            observer = ServerKernelClient(connection, observer=True)
        try:
            observer.start_channels()
            if connection.get("kind") == "server":
                await observer.wait_for_ready(timeout=10)
            if not ready.done():
                ready.set_result(None)
            last_execution = None
            while not stop.is_set():
                try:
                    msg = await observer.get_iopub_msg(timeout=0.25)
                except (queue.Empty, TimeoutError):
                    if not await wait_alive(observer):
                        raise RuntimeError("external kernel heartbeat lost") from None
                    continue
                session = msg.get("header", {}).get("session")
                if session and session != client._ipynb_kernel_session:
                    debugger = getattr(client, "_ipynb_debug", None)
                    if debugger is not None:
                        debugger.invalidate()
                        client._ipynb_debug = None
                    last_execution = None
                    client._ipynb_foreign_busy = False
                    client._ipynb_kernel_session = session
                    emit(
                        {"event": "kernel", "status": "idle", "kernelSession": session}
                    )
                parent = msg.get("parent_header", {})
                parent_session = parent.get("session")
                if parent_session == own_session or parent_session in getattr(
                    client, "_ipynb_probe_sessions", ()
                ):
                    continue
                kind = msg.get("msg_type")
                if kind == "execute_input":
                    state = "external"
                elif kind == "status" and parent.get("msg_type") == "execute_request":
                    state = msg.get("content", {}).get("execution_state")
                    if state not in ("busy", "idle"):
                        continue
                else:
                    continue
                # Silent executions emit busy/idle but no execute_input.
                request_id = parent.get("msg_id")
                if state == "idle":
                    last_execution = None
                    client._ipynb_foreign_busy = False
                elif state == "external" or state == "busy":
                    client._ipynb_foreign_busy = True
                if state != "idle" and (not request_id or request_id != last_execution):
                    client._ipynb_external_count += 1
                    last_execution = request_id
                emit(
                    {
                        "event": "kernel",
                        "status": state,
                        "kernelSession": client._ipynb_kernel_session,
                        "externalCount": client._ipynb_external_count,
                    }
                )
        finally:
            observer.stop_channels()
        return True

    def watch() -> None:
        failures = 0
        while not stop.is_set():
            try:
                if asyncio.run(observe()):
                    return
                return
            except Exception as exc:
                if not ready.done():
                    ready.set_exception(exc)
                    return
                if stop.is_set():
                    return
                failures += 1
                if failures >= 3:
                    mark_disconnected()
                    return
                client._ipynb_foreign_busy = True
                threading.Thread(
                    target=probe_foreign_idle,
                    args=(client,),
                    name="foreign-idle-probe",
                    daemon=True,
                ).start()
                time.sleep(0.5)

    thread = client._ipynb_observer = threading.Thread(
        target=watch, name="external-kernel-observer", daemon=True
    )
    thread.start()
    ready.result(timeout=15)
