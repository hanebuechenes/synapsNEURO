import base64
import hashlib
import json
import os
import socket
import struct
import threading
import time
from typing import Any


class SynapsBrainBridge:
    """Verbindet synapsNeuro mit synapsBrain über WebSocket (Telemetrie raus, Control rein)."""

    def __init__(
        self,
        ws_host: str = "127.0.0.1",
        ws_port: int = 8765,
        slew_alpha: float = 0.25,
    ) -> None:
        self.ws_host = ws_host
        self.ws_port = ws_port
        self.slew_alpha = max(0.01, min(1.0, slew_alpha))
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._sock: socket.socket | None = None
        self.connected = False
        self.last_brain_state: dict[str, Any] = {}
        self.smoothed_weight_deltas: dict[str, float] = {}
        self.master_gain_trim: float = 0.0
        self.goal_profile: str = "balanced"
        self.mode: str = "co-pilot"
        self._thread = threading.Thread(target=self._run_loop, daemon=True, name="synaps-neuro-bridge")

    def start(self) -> None:
        if not self._thread.is_alive():
            self._stop.clear()
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            if self._sock is not None:
                try:
                    self._sock.close()
                except Exception:
                    pass
                self._sock = None
                self.connected = False

    def set_goal(self, goal_profile: str) -> None:
        with self._lock:
            self.goal_profile = goal_profile
        self.send_json({"type": "control", "ts": time.time(), "goal_profile": goal_profile})

    def set_mode(self, mode: str) -> None:
        with self._lock:
            self.mode = mode
        self.send_json({"type": "control", "ts": time.time(), "mode": mode})

    def send_telemetry(
        self,
        audio_out: dict[str, Any],
        node_local: list[dict[str, Any]],
        edge_weights: dict[str, float],
        param_values: dict[str, Any],
    ) -> None:
        with self._lock:
            goal = self.goal_profile
            mode = self.mode
        msg = {
            "type": "telemetry",
            "ts": time.time(),
            "audio_out": audio_out,
            "node_local": node_local,
            "weights_and_params": {
                "edge_weights": edge_weights,
                "param_values": param_values,
                "mode": mode,
                "goal_profile": goal,
            },
        }
        self.send_json(msg)

    def send_json(self, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        mask = os.urandom(4)
        header = bytearray([0x81])
        n = len(raw)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", n))
        header.extend(mask)
        frame = bytes(header) + bytes(raw[i] ^ mask[i % 4] for i in range(n))

        with self._lock:
            sock = self._sock
            ok = self.connected
        if not ok or sock is None:
            return
        try:
            sock.sendall(frame)
        except Exception:
            with self._lock:
                self.connected = False

    def get_control_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "connected": self.connected,
                "goal_profile": self.goal_profile,
                "mode": self.mode,
                "edge_weight_deltas": dict(self.smoothed_weight_deltas),
                "master_gain_trim": self.master_gain_trim,
                "brain_state": dict(self.last_brain_state),
            }

    def _apply_control(self, msg: dict[str, Any]) -> None:
        raw_deltas = msg.get("edge_weight_deltas") or {}
        trim = float(msg.get("master_gain_trim", 0.0) or 0.0)
        trim = max(-0.5, min(0.2, trim))
        alpha = self.slew_alpha

        with self._lock:
            if msg.get("goal_profile"):
                self.goal_profile = str(msg["goal_profile"])
            if msg.get("mode"):
                self.mode = str(msg["mode"])
            self.master_gain_trim = round(self.master_gain_trim * (1.0 - alpha) + trim * alpha, 4)
            for k, v in raw_deltas.items():
                target = max(-0.25, min(0.25, float(v)))
                prev = float(self.smoothed_weight_deltas.get(k, 0.0))
                self.smoothed_weight_deltas[k] = round(prev * (1.0 - alpha) + target * alpha, 4)

    def _connect_ws(self) -> socket.socket:
        sock = socket.create_connection((self.ws_host, self.ws_port), timeout=2.5)
        sock.settimeout(1.0)
        sec_key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            "GET /ws HTTP/1.1\r\n"
            f"Host: {self.ws_host}:{self.ws_port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {sec_key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        sock.sendall(req.encode("ascii"))
        resp = sock.recv(2048).decode("utf-8", errors="replace")
        if "101" not in resp.splitlines()[0]:
            sock.close()
            raise RuntimeError(f"WS Handshake fehlgeschlagen: {resp[:120]}")
        return sock

    def _recv_exact(self, sock: socket.socket, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n and not self._stop.is_set():
            try:
                chunk = sock.recv(n - len(buf))
                if not chunk:
                    raise ConnectionResetError("WS EOF")
                buf.extend(chunk)
            except socket.timeout:
                continue
        return bytes(buf)

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            try:
                sock = self._connect_ws()
                with self._lock:
                    self._sock = sock
                    self.connected = True
                self.send_json({"type": "hello", "component": "synapsNeuro", "ts": time.time()})

                while not self._stop.is_set():
                    try:
                        hdr = sock.recv(2)
                    except socket.timeout:
                        continue
                    if not hdr:
                        break
                    if len(hdr) < 2:
                        hdr += self._recv_exact(sock, 2 - len(hdr))
                    opcode = hdr[0] & 0x0F
                    length = hdr[1] & 0x7F
                    if length == 126:
                        length = struct.unpack("!H", self._recv_exact(sock, 2))[0]
                    elif length == 127:
                        length = struct.unpack("!Q", self._recv_exact(sock, 8))[0]
                    body = self._recv_exact(sock, length) if length > 0 else b""

                    if opcode == 0x8:
                        break
                    if opcode == 0x9:
                        sock.sendall(bytes([0x8A, len(body)]) + body)
                        continue
                    if opcode == 0x1:
                        msg = json.loads(body.decode("utf-8"))
                        mtype = msg.get("type")
                        if mtype == "control":
                            self._apply_control(msg)
                        elif mtype == "brain_state":
                            with self._lock:
                                self.last_brain_state = msg
            except Exception:
                pass
            finally:
                with self._lock:
                    if self._sock is not None:
                        try:
                            self._sock.close()
                        except Exception:
                            pass
                        self._sock = None
                    self.connected = False
            if not self._stop.is_set():
                time.sleep(2.0)
