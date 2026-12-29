# --- AUTONOMOUS_POOL_GUARD_START ---
import json as _ap_json, random as _ap_random
from pathlib import Path as _AP_Path

_AP_FILE = _AP_Path("/opt/synapsNEURO/autonomous_pool.json")
_AP_HISTORY = []

def load_autonomous_pool_modules(fallback=None):
    try:
        if _AP_FILE.exists():
            data = _ap_json.loads(_AP_FILE.read_text(encoding="utf-8"))
            mods = [m for m in (data.get("modules") or []) if isinstance(m, str) and m.endswith(".synapsdsp") and not _qf_is_quarantined(m)]
            if mods:
                return mods
    except Exception:
        pass
    return list(fallback or [])

def pick_next_autonomous_bundle(slot_id, current_slots_bundles, candidates, history_limit=24):
    pool = load_autonomous_pool_modules(candidates)
    if not pool:
        return None
    used = {b for sid, b in (current_slots_bundles or {}).items() if sid != slot_id and b}
    recent = set(_AP_HISTORY[-history_limit:])
    fresh = [m for m in pool if m not in used and m not in recent]
    if not fresh:
        fresh = [m for m in pool if m not in used] or list(pool)
    choice = _ap_random.choice(fresh)
    _AP_HISTORY.append(choice)
    if len(_AP_HISTORY) > 256:
        del _AP_HISTORY[:-128]
    return choice
# --- AUTONOMOUS_POOL_GUARD_END ---

# --- QUARANTINE_FEEDBACK_V1 ---
import hashlib as _qf_hashlib
_QF_STATE_PATH = _AP_Path("/opt/synapsNEURO/storage/quarantine_hashes.json")
_QF_MOD_ROOT = _AP_Path("/opt/synapsDSP/modules")

def _qf_bundle_sha(bundle_name: str) -> str:
    bdir = _QF_MOD_ROOT / bundle_name
    if not bdir.exists():
        return ""
    h = _qf_hashlib.sha256()
    for fp in sorted(bdir.rglob("*")):
        if fp.is_file() and fp.suffix in {".so", ".json", ".toml", ".yaml"}:
            h.update(fp.name.encode("utf-8"))
            h.update(fp.read_bytes())
    return h.hexdigest()[:16]

def _qf_is_quarantined(bundle_name: str) -> bool:
    try:
        if not _QF_STATE_PATH.exists():
            return False
        data = _ap_json.loads(_QF_STATE_PATH.read_text(encoding="utf-8"))
        entries = data.get("bundles") if isinstance(data, dict) else {}
        entry = entries.get(bundle_name) if isinstance(entries, dict) else None
        if not isinstance(entry, dict):
            return False
        pinned_sha = str(entry.get("sha256") or "")
        if not pinned_sha:
            return True
        return _qf_bundle_sha(bundle_name) == pinned_sha
    except Exception:
        return False
# --- /QUARANTINE_FEEDBACK_V1 ---




from neuro_tensor_controller import NeuroTensorController
from pathlib import Path
import asyncio
import json
import socket
import time
from collections import deque
from typing import Any

BRAIN_WS_URL = "ws://10.1.1.190:8765/ws"
BRAIN_HTTP_URL = "http://10.1.1.190:8766"
RENDERER_CTRL_ADDR = ("127.0.0.1", 18765)
OVERRIDE_STATE_PATH = Path("/opt/synapsNEURO/.slot_overrides.json")
RENDERER_TENSOR_ADDR = ("127.0.0.1", 18766)
UI_API_ADDR = ("127.0.0.1", 18767)


# --- SYNAPS_BRIDGE_GUARD_V1 ---
SCHEMA_STATE_PATH = Path("/opt/synapsNEURO/schema_v1.json")
CHAIN_EFFECT_BUNDLES = ("chain_saturator.synapsdsp",)
PERMANENT_BANNED_BUNDLES = ("reso_bleep.synapsdsp", "formant_choir_dub.synapsdsp", "bessel_caustic.synapsdsp")

def _load_schema_locks() -> tuple[str, dict[str, set[str]]]:
    try:
        if not SCHEMA_STATE_PATH.exists():
            return "autonomous", {}
        data = json.loads(SCHEMA_STATE_PATH.read_text(encoding="utf-8"))
        patch = data.get("patch") if isinstance(data, dict) else {}
        mode = ((patch or {}).get("neuro_params") or {}).get("mode", "autonomous")
        locks: dict[str, set[str]] = {}
        for s in ((patch or {}).get("slots") or []):
            if isinstance(s, dict) and s.get("slot_id"):
                locks[str(s["slot_id"])] = set(str(x) for x in (s.get("locks") or []))
        return str(mode), locks
    except Exception:
        return "autonomous", {}

def sanitize_renderer_cmd(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return payload
    if str(payload.get("param_id") or payload.get("param") or "") == "hydro_density":
        return {"blocked_param": "hydro_density"}
    if str(payload.get("bundle") or "") in PERMANENT_BANNED_BUNDLES:
        return {"blocked_by_ban": True}
    mode, locks = _load_schema_locks()
    out = dict(payload)
    if mode == "manual_override" and out.get("source") == "brain":
        out["blocked_by_override"] = True
        out["slots"] = []
        return out
    slots = out.get("slots")
    if isinstance(slots, list):
        filtered = []
        for s in slots:
            if not isinstance(s, dict):
                continue
            sid = str(s.get("slot_id") or "")
            bundle = str(s.get("bundle") or "")
            if bundle in CHAIN_EFFECT_BUNDLES or bundle in PERMANENT_BANNED_BUNDLES:
                continue
            slot_locks = locks.get(sid, set())
            if slot_locks and out.get("source") == "brain":
                s = {k: v for k, v in s.items() if k not in slot_locks}
            filtered.append(s)
        out["slots"] = filtered
    return out
# --- /SYNAPS_BRIDGE_GUARD_V1 ---


class ResilientBrainBridge:
    def __init__(self, max_buffer: int = 2048) -> None:
        self.tensor_ring: deque[dict[str, Any]] = deque(maxlen=max_buffer)
        self.mode: str = "autonomous"
        self.connected: bool = False
        self.last_brain_ts: float = 0.0
        self.ctrl_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.slot_overrides: dict[str, dict[str, Any]] = self._load_overrides()

    def _load_overrides(self) -> dict[str, dict[str, Any]]:
        try:
            if OVERRIDE_STATE_PATH.exists():
                data = json.loads(OVERRIDE_STATE_PATH.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return {str(k): dict(v) for k, v in data.items() if isinstance(v, dict)}
        except Exception:
            pass
        return {}

    def _save_overrides(self) -> None:
        try:
            OVERRIDE_STATE_PATH.write_text(json.dumps(self.slot_overrides), encoding="utf-8")
        except Exception:
            pass


    def push_renderer_cmd(self, payload: dict[str, Any]) -> None:
        payload = sanitize_renderer_cmd(payload)
        raw = json.dumps(payload).encode("utf-8")
        self.ctrl_sock.sendto(raw, RENDERER_CTRL_ADDR)

    def record_tensor(self, frame: dict[str, Any]) -> None:
        try:
            if not hasattr(self, '_tensor_ctrl'):
                self._tensor_ctrl = NeuroTensorController()
            if hasattr(self._tensor_ctrl, "cfg"):
                self._tensor_ctrl.cfg.control_mode = self.mode
                try:
                    _pol = json.loads(Path("/opt/synapsNEURO/.brain_policy.json").read_text(encoding="utf-8"))
                    if isinstance(_pol, dict):
                        if isinstance(_pol.get("policy"), str):
                            self._tensor_ctrl.cfg.policy = _pol["policy"]
                        if isinstance(_pol.get("cycle_interval_sec"), (int, float)):
                            self._tensor_ctrl.cfg.cycle_interval_sec = float(_pol["cycle_interval_sec"])
                        if isinstance(_pol.get("bundle_cooldown_sec"), (int, float)):
                            self._tensor_ctrl.cfg.bundle_cooldown_sec = float(_pol["bundle_cooldown_sec"])
                except Exception:
                    pass
            self._tensor_ctrl.evaluate_frame(frame)
        except Exception as exc:
            print(f"[brain_bridge] tensor_ctrl error: {exc}", flush=True)
        frame["ts"] = time.time()
        self.tensor_ring.append(frame)

    def snapshot(self) -> dict[str, Any]:
        try:
            if OVERRIDE_STATE_PATH.exists():
                mtime = OVERRIDE_STATE_PATH.stat().st_mtime
                if mtime != getattr(self, "_ov_mtime", None):
                    self.slot_overrides = self._load_overrides()
                    self._ov_mtime = mtime
        except Exception:
            pass
        frames = list(self.tensor_ring)[-32:]
        latest = frames[-1] if frames else None
        if isinstance(latest, dict) and self.slot_overrides:
            latest = dict(latest)
            slots = [dict(s) for s in (latest.get("slots") or [])]
            nested = self.slot_overrides.get("slots") if isinstance(self.slot_overrides.get("slots"), dict) else {}
            for s in slots:
                sid = s.get("slot_id", "")
                ov = {}
                if isinstance(self.slot_overrides.get(sid), dict):
                    ov.update(self.slot_overrides[sid])
                if isinstance(nested.get(sid), dict):
                    ov.update(nested[sid])
                if ov:
                    filtered_ov = {k: v for k, v in ov.items() if k != "bundle"}
                    s.update(filtered_ov)
            latest["slots"] = slots
        return {
            "connected": self.connected,
            "mode": self.mode,
            "buffer_len": len(self.tensor_ring),
            "last_brain_ts": self.last_brain_ts,
            "latest": latest,
            "history": frames,
        }

    async def tensor_udp_listener(self) -> None:
        loop = asyncio.get_running_loop()
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind(RENDERER_TENSOR_ADDR)
        sock.setblocking(False)
        while True:
            data, _ = await loop.sock_recvfrom(sock, 65536)
            try:
                frame = json.loads(data.decode("utf-8"))
                self.record_tensor(frame)
            except json.JSONDecodeError:
                continue

    async def ui_http_server(self) -> None:
        async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                req_line = await asyncio.wait_for(reader.readline(), timeout=2.0)
                if not req_line:
                    return
                parts = req_line.decode("utf-8", errors="replace").split(" ")
                method = parts[0] if parts else "GET"
                path = parts[1] if len(parts) > 1 else "/"

                headers = {}
                content_length = 0
                while True:
                    line = await reader.readline()
                    if not line or line == b"\r\n":
                        break
                    decoded = line.decode("utf-8", errors="replace").strip()
                    if ":" in decoded:
                        k, v = decoded.split(":", 1)
                        headers[k.lower().strip()] = v.strip()
                        if k.lower().strip() == "content-length":
                            content_length = int(v.strip() or "0")

                body = await reader.readexactly(content_length) if content_length > 0 else b""

                if method == "GET" and path.startswith("/api/neuro/state"):
                    now = time.monotonic()
                    cached = getattr(self, "_snap_cache", None)
                    if cached and (now - cached[0]) < 0.05:
                        payload = cached[1]
                    else:
                        payload = json.dumps(self.snapshot()).encode("utf-8")
                        self._snap_cache = (now, payload)
                    status = "200 OK"
                elif method == "POST" and path.startswith("/api/neuro/control"):
                    cmd = json.loads(body.decode("utf-8") or "{}")
                    mode = cmd.get("mode")
                    if mode in {"autonomous", "semi_autonomous", "autopilot", "manual_override", "brain"}:
                        self.mode = mode
                    slot_id = cmd.get("slot_id")
                    if isinstance(slot_id, str) and slot_id:
                        cur = dict(self.slot_overrides.get(slot_id, {}))
                        for k in ("gain", "mute", "solo", "send_sat", "send_space", "locked"):
                            if k in cmd:
                                cur[k] = cmd[k]
                        if cmd.get("cmd") == "set_mixer":
                            for k in ("gain", "mute", "solo", "send_sat", "send_space"):
                                if k in cmd:
                                    cur[k] = cmd[k]
                        self.slot_overrides[slot_id] = cur
                    if cmd.get("panic_mute"):
                        for k in list(self.slot_overrides.keys()):
                            self.slot_overrides[k]["mute"] = True
                    self._save_overrides()
                    self.push_renderer_cmd(cmd)
                    payload = json.dumps({"ok": True, "mode": self.mode}).encode("utf-8")
                    status = "200 OK"
                else:
                    payload = json.dumps({"error": "not_found"}).encode("utf-8")
                    status = "404 Not Found"

                writer.write(
                    f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                    f"Access-Control-Allow-Origin: *\r\nContent-Length: {len(payload)}\r\n"
                    f"Connection: close\r\n\r\n".encode("utf-8") + payload
                )
                await writer.drain()
            except Exception:
                pass
            finally:
                writer.close()
                try:
                    await writer.wait_closed()
                except Exception:
                    pass

        server = await asyncio.start_server(handle_client, UI_API_ADDR[0], UI_API_ADDR[1], backlog=256)
        async with server:
            await server.serve_forever()

    async def brain_sync_loop(self) -> None:
        try:
            import websockets  # type: ignore
        except ImportError:
            while True:
                self.connected = False
                await asyncio.sleep(3.0)

        while True:
            try:
                async with websockets.connect(BRAIN_WS_URL, open_timeout=2.0) as ws:
                    self.connected = True
                    while True:
                        batch = list(self.tensor_ring)[-16:]
                        if batch:
                            await ws.send(json.dumps({
                                "type": "neuro_tensor_batch",
                                "mode": self.mode,
                                "frames": batch,
                            }))
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=0.5)
                            cmd = json.loads(raw)
                            self.last_brain_ts = time.time()
                            if cmd.get("type") == "brain_control":
                                mode = cmd.get("mode", self.mode)
                                if mode in {"autonomous", "semi_autonomous", "autopilot", "manual_override", "brain"}:
                                    self.mode = mode
                                    self.push_renderer_cmd({"mode": mode, "params": cmd.get("params", {})})
                        except asyncio.TimeoutError:
                            pass
            except Exception:
                self.connected = False
                await asyncio.sleep(2.0)

    async def run(self) -> None:
        await asyncio.gather(
            self.tensor_udp_listener(),
            self.ui_http_server(),
            self.brain_sync_loop(),
        )


if __name__ == "__main__":
    asyncio.run(ResilientBrainBridge().run())
