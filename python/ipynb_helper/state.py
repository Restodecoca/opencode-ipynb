import threading
from typing import Any

_ACTIVE_CLIENT: Any = None
STDIN_CLOSED = threading.Event()


def set_active_client(client: Any) -> None:
    global _ACTIVE_CLIENT
    _ACTIVE_CLIENT = client


def active_client() -> Any:
    return _ACTIVE_CLIENT
