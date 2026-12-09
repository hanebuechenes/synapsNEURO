import json
import socket
from typing import Any


class UdpJsonTransport:
    """Leichtgewichtiger UDP/JSON-Transport für Hardware-Knoten im lokalen Netz."""

    def __init__(self, host: str, port: int) -> None:
        self.host = host
        self.port = port
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self._sock.settimeout(0.2)

    def send(self, payload: dict[str, Any]) -> bool:
        try:
            raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
            self._sock.sendto(raw, (self.host, self.port))
            return True
        except Exception:
            return False

    def close(self) -> None:
        try:
            self._sock.close()
        except Exception:
            pass
