import ipaddress
import socket

import pytest

pytest_plugins = ("tests.fixtures.live_profile", "tests.fixtures.frontend")


@pytest.fixture(autouse=True)
def loopback_only(monkeypatch: pytest.MonkeyPatch) -> None:
    connect = socket.socket.connect
    connect_ex = socket.socket.connect_ex
    resolve = socket.getaddrinfo

    def check(host: str) -> None:
        if host != "localhost":
            assert ipaddress.ip_address(host).is_loopback, f"禁止外调：{host}"

    def guarded_connect(sock, address):
        if isinstance(address, tuple):
            check(address[0])
        return connect(sock, address)

    def guarded_connect_ex(sock, address):
        if isinstance(address, tuple):
            check(address[0])
        return connect_ex(sock, address)

    def guarded_resolve(host, *args, **kwargs):
        if host is not None:
            check(host)
        return resolve(host, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", guarded_connect)
    monkeypatch.setattr(socket.socket, "connect_ex", guarded_connect_ex)
    monkeypatch.setattr(socket, "getaddrinfo", guarded_resolve)


@pytest.fixture
def registered_bundles(monkeypatch):
    from server.kernel.functions.trusted_registry import REGISTRY
    from tests.fixtures.trusted import BRANCH_BUNDLES

    reg = BRANCH_BUNDLES
    monkeypatch.setitem(REGISTRY, (reg.id, reg.version), reg)
    return reg
