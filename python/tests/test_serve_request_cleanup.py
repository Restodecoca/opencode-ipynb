import asyncio

from python.ipynb_helper import serve_request


def test_interrupt_external_calls_interrupt(monkeypatch):
    calls = []
    monkeypatch.setattr(
        serve_request, "interrupt_kernel", lambda client: calls.append(client)
    )
    client = object()
    serve_request._interrupt_external(client)
    assert calls == [client]


def test_interrupt_external_reports_failure(monkeypatch):
    warnings = []

    def fail(_client):
        raise RuntimeError("interrupt failed")

    monkeypatch.setattr(serve_request, "interrupt_kernel", fail)
    monkeypatch.setattr(
        serve_request,
        "report_warning",
        lambda message, error: warnings.append((message, error)),
    )
    serve_request._interrupt_external(object())
    assert len(warnings) == 1
    assert warnings[0][0] == "interrupting the external kernel after a timeout"
    assert isinstance(warnings[0][1], RuntimeError)


def test_cancel_nbclient_pollers_cancels_only_pollers():
    async def scenario():
        async def _async_poll():
            await asyncio.sleep(60)

        async def unrelated():
            await asyncio.sleep(60)

        poller = asyncio.create_task(_async_poll())
        other = asyncio.create_task(unrelated())
        await asyncio.sleep(0)
        await serve_request._cancel_nbclient_pollers()
        assert poller.cancelled()
        assert not other.done()
        other.cancel()
        await asyncio.gather(other, return_exceptions=True)

    asyncio.run(scenario())


def test_cleanup_transport_tasks_runs_without_pollers():
    serve_request._cleanup_transport_tasks()


def test_cleanup_transport_tasks_reports_failure(monkeypatch):
    warnings = []

    def fail(_callback):
        raise RuntimeError("cleanup failed")

    monkeypatch.setattr("jupyter_core.utils.run_sync", fail)
    monkeypatch.setattr(
        serve_request,
        "report_warning",
        lambda message, error: warnings.append((message, error)),
    )
    serve_request._cleanup_transport_tasks()
    assert len(warnings) == 1
    assert warnings[0][0] == "cleaning up timed-out kernel polling tasks"
    assert isinstance(warnings[0][1], RuntimeError)
