"""Physical ownership is required before recycling native discovery capacity."""

import multiprocessing
import os
import socket
import time
from types import SimpleNamespace

import pytest

from src.domain.catalog.models import DiscoveryFailed
from src.domain.ml import CapacityExceeded
from src.infrastructure.catalog import native_runtime
from src.infrastructure.catalog.native_runtime import NativeRuntime


def successful_metadata(deadline):
    return {"items": ["authorized"]}


def slow_metadata(deadline):
    time.sleep(30)
    return {}


def abnormal_exit(deadline):
    os._exit(3)


def malformed_reply(sock, fetch, deadline):
    with sock:
        sock.sendall(b"private malformed fixture")


def test_native_join_failure_does_not_release_a_live_workers_slot(monkeypatch):
    context = multiprocessing.get_context("spawn")
    children = []

    def child_process(**kwargs):
        child = context.Process(**kwargs)
        children.append((child, child.join, child.is_alive))

        class UnconfirmedProcess:
            def join(self, timeout):
                raise OSError("private cleanup detail")

            def __getattr__(self, name):
                return getattr(child, name)

        return UnconfirmedProcess()

    monkeypatch.setattr(
        native_runtime.multiprocessing,
        "get_context",
        lambda method: SimpleNamespace(Process=child_process),
    )
    runtime = NativeRuntime(timeout=0.3, capacity=1)
    try:
        with pytest.raises(DiscoveryFailed) as failure:
            runtime.run(slow_metadata, lambda: False)
        assert "private cleanup detail" not in str(failure.value)
        assert children[0][2]()
        with pytest.raises(CapacityExceeded):
            runtime.run(successful_metadata, lambda: False)
        assert len(children) == 1
    finally:
        for child, join, alive in children:
            if alive():
                child.kill()
                join(timeout=3)
            child.close()


@pytest.mark.parametrize("fault", ["startup", "exit", "malformed"])
def test_native_process_failures_close_sockets_and_allow_recovery(monkeypatch, fault):
    opened = []

    def tracked_pair():
        pair = socket.socketpair()
        opened.extend(pair)
        return pair

    monkeypatch.setattr(native_runtime, "socket", SimpleNamespace(socketpair=tracked_pair))
    runtime = NativeRuntime(timeout=4, capacity=1)
    initial = {child.pid for child in multiprocessing.active_children()}
    with monkeypatch.context() as broken:
        if fault == "startup":

            def fail_start(process):
                raise OSError("private spawn detail")

            broken.setattr(multiprocessing.get_context("spawn").Process, "start", fail_start)
        if fault == "malformed":
            broken.setattr(native_runtime, "_child", malformed_reply)
        with pytest.raises(DiscoveryFailed) as failure:
            runtime.run(abnormal_exit if fault == "exit" else successful_metadata, lambda: False)
        assert "private" not in str(failure.value)
    assert {child.pid for child in multiprocessing.active_children()} == initial
    assert opened and all(sock.fileno() == -1 for sock in opened)
    assert runtime.run(successful_metadata, lambda: False) == {"items": ["authorized"]}
    assert all(sock.fileno() == -1 for sock in opened)


def hold_until_disconnect(marker, deadline):
    marker.touch()
    time.sleep(30)
    return {}


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["oracle", "s3"])
async def test_native_http_disconnect_reclaims_worker_and_leaves_event_loop_responsive(
    tmp_path, provider
):
    import asyncio
    from functools import partial

    from starlette.requests import Request

    from src.api.catalog.native import _run

    marker = tmp_path / provider
    initial = {child.pid for child in multiprocessing.active_children()}
    runtime = NativeRuntime(timeout=8, capacity=1)
    disconnect = asyncio.Event()

    async def receive():
        if disconnect.is_set():
            return {"type": "http.disconnect"}
        await disconnect.wait()
        return {"type": "http.disconnect"}

    request = Request({"type": "http"}, receive)

    def browse(cancelled):
        return runtime.run(partial(hold_until_disconnect, marker), cancelled)

    task = asyncio.create_task(_run(request, browse))
    try:
        async with asyncio.timeout(5):
            while not marker.exists():
                await asyncio.sleep(0.02)
        assert not task.done()  # The ASGI event loop can still service another request.
        with pytest.raises(CapacityExceeded):
            runtime.run(successful_metadata, lambda: False)
    finally:
        disconnect.set()
        with pytest.raises(DiscoveryFailed, match="cancelled"):
            await asyncio.wait_for(task, timeout=3)
    assert {child.pid for child in multiprocessing.active_children()} == initial
    assert runtime.run(successful_metadata, lambda: False) == {"items": ["authorized"]}
