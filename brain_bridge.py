import base64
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
        self._send_lock = threading.Lock()
        self._stop = threading.Event()
        self._sock: socket.socket | None = None
        self.connected = False
        self.last_error: str = ""
        self._send_timeouts: int = 0
        self.last_brain_state: dict[str, Any] = {}
        self.pending_modulator_actions: list[dict[str, Any]] = []
        self.pending_node_actions: list[dict[str, Any]] = []
        self.pending_ui_updates: dict[str, Any] = {}
        self.smoothed_weight_deltas: dict[str, float] = {}
        self.pending_cable_actions: list[dict[str, Any]] = []
        self.master_gain_trim: float = 0.0
        self.engine_bias: float = 0.0
        self.engine_biases: dict[str, float] = {}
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
            sock = self._sock
            self._sock = None
            self.connected = False
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass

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

    @staticmethod
    def _encode_client_frame(payload: bytes, opcode: int = 0x1) -> bytes:
        mask = os.urandom(4)
        header = bytearray([0x80 | (opcode & 0x0F)])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", n))
        header.extend(mask)
        masked = bytes(payload[i] ^ mask[i % 4] for i in range(n))
        return bytes(header) + masked

    def send_json(self, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        frame = self._encode_client_frame(raw, opcode=0x1)

        with self._lock:
            sock = self._sock
            ok = self.connected
        if not ok or sock is None:
            return

        with self._send_lock:
            try:
                sock.settimeout(5.0)
                sock.sendall(frame)
                with self._lock:
                    self._send_timeouts = 0
            except TimeoutError as exc:
                with self._lock:
                    self._send_timeouts += 1
                    self.last_error = f"send_json: {type(exc).__name__}: {exc} (#{self._send_timeouts})"
                    if self._send_timeouts >= 3:
                        self.connected = False
                        cur = self._sock
                        self._sock = None
                        if cur is not None:
                            try:
                                cur.close()
                            except Exception:
                                pass
            except Exception as exc:
                with self._lock:
                    self.connected = False
                    self.last_error = f"send_json: {type(exc).__name__}: {exc}"
                    cur = self._sock
                    self._sock = None
                if cur is not None:
                    try:
                        cur.close()
                    except Exception:
                        pass

    def get_control_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "connected": self.connected,
                "last_error": self.last_error,
                "goal_profile": self.goal_profile,
                "mode": self.mode,
                "edge_weight_deltas": dict(self.smoothed_weight_deltas),
                "cable_actions": list(self.pending_cable_actions),
                "modulator_actions": list(self.pending_modulator_actions),
                "node_actions": list(self.pending_node_actions),
                "ui_updates": dict(self.pending_ui_updates),
                "master_gain_trim": self.master_gain_trim,
                "engine_bias": self.engine_bias,
                "engine_biases": dict(self.engine_biases),
                "brain_state": dict(self.last_brain_state),
            }

    def _apply_control(self, msg: dict[str, Any]) -> None:
        raw_deltas = msg.get("edge_weight_deltas") or {}
        raw_cable_actions = msg.get("cable_actions") or []
        raw_mod_actions = msg.get("modulator_actions") or msg.get("modulators") or []
        raw_node_actions = msg.get("node_actions") or msg.get("nodes") or []
        raw_ui_updates = (
            msg.get("ui_updates")
            or msg.get("param_updates")
            or msg.get("params")
            or msg.get("ui_state")
            or {}
        )
        trim = float(msg.get("master_gain_trim", 0.0) or 0.0)
        trim = max(-0.5, min(0.2, trim))
        eng_bias = float(msg.get("engine_bias", 0.0) or 0.0)
        eng_bias = max(-0.25, min(0.25, eng_bias))
        raw_eng_biases = msg.get("engine_biases") or {}
        alpha = self.slew_alpha

        with self._lock:
            if msg.get("goal_profile"):
                self.goal_profile = str(msg["goal_profile"])
            if msg.get("mode"):
                self.mode = str(msg["mode"])
            if isinstance(raw_cable_actions, list) and raw_cable_actions:
                self.pending_cable_actions = [a for a in raw_cable_actions if isinstance(a, dict)][-24:]
            if isinstance(raw_mod_actions, list) and raw_mod_actions:
                self.pending_modulator_actions.extend([a for a in raw_mod_actions if isinstance(a, dict)][-24:])
                self.pending_modulator_actions = self.pending_modulator_actions[-32:]
            if isinstance(raw_node_actions, list) and raw_node_actions:
                self.pending_node_actions.extend([a for a in raw_node_actions if isinstance(a, dict)][-16:])
                self.pending_node_actions = self.pending_node_actions[-24:]
            if isinstance(raw_ui_updates, dict) and raw_ui_updates:
                self.pending_ui_updates.update(raw_ui_updates)
            if "macro_mod" in msg and msg["macro_mod"] is not None:
                self.pending_ui_updates["macro_mod"] = msg["macro_mod"]
            self.master_gain_trim = round(self.master_gain_trim * (1.0 - alpha) + trim * alpha, 4)
            self.engine_bias = round(self.engine_bias * (1.0 - alpha) + eng_bias * alpha, 4)
            if isinstance(raw_eng_biases, dict):
                cleaned_biases: dict[str, float] = {}
                for eng_name, val in raw_eng_biases.items():
                    try:
                        clamped = max(-0.25, min(0.25, float(val)))
                    except (TypeError, ValueError):
                        continue
                    prev_b = float(self.engine_biases.get(str(eng_name), 0.0))
                    cleaned_biases[str(eng_name)] = round(prev_b * (1.0 - alpha) + clamped * alpha, 4)
                self.engine_biases = cleaned_biases
            for k, v in raw_deltas.items():
                target = max(-0.25, min(0.25, float(v)))
                prev = float(self.smoothed_weight_deltas.get(k, 0.0))
                self.smoothed_weight_deltas[k] = round(prev * (1.0 - alpha) + target * alpha, 4)

    def _connect_ws(self) -> socket.socket:
        sock = socket.create_connection((self.ws_host, self.ws_port), timeout=2.5)
        sock.settimeout(2.0)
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
        buf = bytearray()
        while b"\r\n\r\n" not in buf and not self._stop.is_set():
            chunk = sock.recv(2048)
            if not chunk:
                sock.close()
                raise ConnectionResetError("WS Handshake EOF")
            buf.extend(chunk)
        resp = bytes(buf).decode("utf-8", errors="replace")
        first_line = resp.splitlines()[0] if resp.splitlines() else ""
        if "101" not in first_line:
            sock.close()
            raise RuntimeError(f"WS Handshake fehlgeschlagen: {first_line[:120]}")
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
            sock: socket.socket | None = None
            try:
                sock = self._connect_ws()
                with self._lock:
                    self._sock = sock
                    self.connected = True
                    self.last_error = ""
                    self._send_timeouts = 0
                self.send_json({"type": "hello", "component": "synapsNeuro", "ts": time.time()})

                while not self._stop.is_set():
                    try:
                        sock.settimeout(1.0)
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
                        pong = self._encode_client_frame(body, opcode=0xA)
                        with self._send_lock:
                            sock.settimeout(5.0)
                            sock.sendall(pong)
                        continue
                    if opcode == 0x1:
                        msg = json.loads(body.decode("utf-8"))
                        mtype = msg.get("type")
                        if mtype == "control":
                            self._apply_control(msg)
                        elif mtype in {"brain_state", "brain_command", "command"}:
                            b_cables = msg.get("cable_actions")
                            b_mods = msg.get("modulator_actions") or msg.get("modulators")
                            b_nodes = msg.get("node_actions") or msg.get("nodes")
                            b_ui = msg.get("ui_updates") or msg.get("param_updates") or msg.get("params") or msg.get("ui_state")
                            with self._lock:
                                if mtype == "brain_state":
                                    self.last_brain_state = msg
                                if msg.get("goal_profile"):
                                    self.goal_profile = str(msg["goal_profile"])
                                if msg.get("mode"):
                                    self.mode = str(msg["mode"])
                                if isinstance(b_cables, list) and b_cables:
                                    self.pending_cable_actions = [a for a in b_cables if isinstance(a, dict)][-24:]
                                if isinstance(b_mods, list) and b_mods:
                                    self.pending_modulator_actions.extend([a for a in b_mods if isinstance(a, dict)][-24:])
                                    self.pending_modulator_actions = self.pending_modulator_actions[-32:]
                                if isinstance(b_nodes, list) and b_nodes:
                                    self.pending_node_actions.extend([a for a in b_nodes if isinstance(a, dict)][-16:])
                                    self.pending_node_actions = self.pending_node_actions[-24:]
                                if isinstance(b_ui, dict) and b_ui:
                                    self.pending_ui_updates.update(b_ui)
                                if "macro_mod" in msg and msg["macro_mod"] is not None:
                                    self.pending_ui_updates["macro_mod"] = msg["macro_mod"]
            except Exception as exc:
                with self._lock:
                    self.last_error = f"{type(exc).__name__}: {exc}"
            finally:
                with self._lock:
                    cur = self._sock
                    self._sock = None
                    self.connected = False
                if cur is not None:
                    try:
                        cur.close()
                    except Exception:
                        pass
            if not self._stop.is_set():
                time.sleep(2.0)
