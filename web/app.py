import os
from fastapi.responses import Response
import json
import urllib.request
from pathlib import Path
from fastapi import Request, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

WEB_DIR = Path(__file__).parent
TEMPLATE_PATH = WEB_DIR / "templates" / "index.html"
ENGINES_DIR = WEB_DIR / "engines"


class ControlUpdate(BaseModel):
    bpm: float | None = None
    time_scale: float | None = None
    leak: float | None = None
    plasticity_rate: float | None = None
    target_energy: float | None = None
    weight_decay: float | None = None
    node_params: dict[str, dict[str, dict[str, float]]] | None = None


class SnapshotRequest(BaseModel):
    label: str = "Bookmark"


class AddNodesRequest(BaseModel):
    count: int = 1
    role: str = "synapsESP"
    units: int = 24
    leak: float = 0.22
    plasticity_rate: float = 0.0025
    target_energy: float = 0.32
    weight_decay: float = 0.0035
    engine: str | None = None
    auto_patch: bool = True


class NodeEngineRequest(BaseModel):
    engine: str


class AddCableRequest(BaseModel):
    src_node: str
    src_port: str
    dst_node: str
    dst_port: str
    gain: float = 0.6
    delay_steps: int = 1


class AutoPatchRequest(BaseModel):
    method: str = "random_mesh"
    density: float = 1.0
    replace_existing: bool = True
    seed: int | None = None


class CableModeRequest(BaseModel):
    mode: str = "hybrid"



class UpdateModulatorRequest(BaseModel):
    rate_hz: float | None = None
    depth: float | None = None
    kind: str | None = None
    target_type: str | None = None
    target_ref: str | None = None
    enabled: bool | None = None

class AddModulatorRequest(BaseModel):
    kind: str = "bio_pulse"
    target_type: str = "cable_gain"
    target_ref: str = "all"
    rate_hz: float = 0.25
    depth: float = 0.35


def create_app(runner) -> FastAPI:
    app = FastAPI(title="synapsNeuro Live Monitor")
    ENGINES_DIR.mkdir(parents=True, exist_ok=True)
    app.mount("/engines", StaticFiles(directory=str(ENGINES_DIR)), name="engines")

    @app.get("/", response_class=HTMLResponse)
    def index() -> str:
        return TEMPLATE_PATH.read_text(encoding="utf-8")

    @app.get("/api/engines")
    def list_engines() -> list[dict]:
        hidden_slugs = {"water", "water_core", "cv_util", "brain_bridge_snippet", "brain_ext_util", "tibetian_bowls"}
        items = []
        for f in sorted(ENGINES_DIR.glob("*.js")):
            if ".bak" in f.name:
                continue
            slug = f.stem
            if slug in hidden_slugs:
                continue
            label = slug.replace("_", " ").replace("-", " ").title()
            items.append({"id": slug, "label": label, "url": f"/engines/{f.name}"})
        return items

    @app.get("/api/pi-modules")
    def list_pi_modules() -> list[dict]:
        return runner.list_pi_modules()

    @app.get("/api/status")
    def status() -> dict:
        return runner.get_status()

    @app.get("/api/history")
    def history(limit: int = 60) -> list[dict]:
        return runner.db.recent_telemetry(limit=limit)

    @app.get("/api/snapshots")
    def snapshots() -> list[dict]:
        return runner.db.list_snapshots(limit=15)

    @app.post("/api/control")
    def control(req: ControlUpdate) -> dict:
        runner.apply_control(
            bpm=req.bpm,
            time_scale=req.time_scale,
            leak=req.leak,
            plasticity_rate=req.plasticity_rate,
            target_energy=req.target_energy,
            weight_decay=req.weight_decay,
            node_params=req.node_params,
        )
        if getattr(req, 'clear_macro_override', None):
            runner._macro_override = None
        elif getattr(req, 'macro_enabled', None) is False:
            runner._macro_override = 0.0
        elif getattr(req, 'macro_mod', None) is not None:
            runner._macro_override = max(-1.0, min(1.0, float(req.macro_mod)))
        return runner.get_status()

    @app.post("/api/nodes/add")
    def add_nodes(req: AddNodesRequest) -> dict:
        created = runner.add_nodes(
            count=req.count,
            role=req.role,
            units=req.units,
            leak=req.leak,
            plasticity_rate=req.plasticity_rate,
            target_energy=req.target_energy,
            weight_decay=req.weight_decay,
            engine=req.engine,
            auto_patch=req.auto_patch,
        )
        return {"ok": True, "added": created, "status": runner.get_status()}

    @app.post("/api/nodes/{node_id}/age")
    async def set_node_age_route(node_id: str, request: Request) -> dict:
        body = await request.json()
        if not isinstance(body, dict):
            body = {}
        age_val = body.get("age_sec", body.get("age"))
        delta_val = body.get("delta_sec", body.get("delta"))
        updated = runner.set_node_age(
            node_id=node_id,
            age_sec=float(age_val) if age_val is not None else None,
            delta_sec=float(delta_val) if delta_val is not None else None,
        )
        if not updated:
            raise HTTPException(status_code=404, detail=f"Node '{node_id}' not found")
        return {"ok": True, "updated_ages": updated, "status": runner.get_status()}

    @app.post("/api/nodes/{node_id}/engine")
    def set_node_engine(node_id: str, req: NodeEngineRequest) -> dict:
        ok = runner.set_node_engine(node_id, req.engine)
        if not ok:
            raise HTTPException(status_code=404, detail=f"Node '{node_id}' not found")
        return {"ok": True, "node_id": node_id, "engine": req.engine, "status": runner.get_status()}

    @app.delete("/api/nodes/{node_id}")
    def delete_node(node_id: str) -> dict:
        removed = runner.remove_node(node_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"Node '{node_id}' not found")
        return {"ok": True, "removed": node_id, "status": runner.get_status()}

    @app.post("/api/cables/add")
    def add_cable(req: AddCableRequest) -> dict:
        ok = runner.add_cable(
            src_node=req.src_node,
            src_port=req.src_port,
            dst_node=req.dst_node,
            dst_port=req.dst_port,
            gain=req.gain,
            delay_steps=req.delay_steps,
        )
        if not ok:
            raise HTTPException(status_code=400, detail="Invalid source or destination node")
        return {"ok": True, "status": runner.get_status()}

    @app.post("/api/cables/auto-patch")
    def auto_patch_cables(req: AutoPatchRequest) -> dict:
        result = runner.auto_patch(
            method=req.method,
            density=req.density,
            replace_existing=req.replace_existing,
            seed=req.seed,
        )
        return {"ok": True, "result": result, "status": runner.get_status()}

    @app.get("/api/cables/mode")
    def get_cables_mode() -> dict:
        return {"ok": True, "mode": runner.get_cable_control_mode()}

    @app.post("/api/cables/mode")
    def set_cables_mode(req: CableModeRequest) -> dict:
        try:
            mode = runner.set_cable_control_mode(req.mode)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"ok": True, "mode": mode, "status": runner.get_status()}

    @app.post("/api/cables/{index}/toggle")
    def toggle_cable(index: int) -> dict:
        ok = runner.toggle_cable(index)
        if not ok:
            raise HTTPException(status_code=404, detail="Kabel nicht gefunden")
        return {"ok": True, "status": runner.get_status()}

    @app.delete("/api/cables/{index}")
    def delete_cable(index: int) -> dict:
        removed = runner.remove_cable(index)
        if not removed:
            raise HTTPException(status_code=404, detail=f"Cable index {index} not found")
        return {"ok": True, "removed_index": index, "status": runner.get_status()}

    @app.get("/api/modulators")
    def get_modulators() -> list[dict]:
        return runner._serialize_modulators()

    @app.post("/api/modulators/add")
    def add_modulator(req: AddModulatorRequest) -> dict:
        res = runner.add_modulator(
            kind=req.kind,
            target_type=req.target_type,
            target_ref=req.target_ref,
            rate_hz=req.rate_hz,
            depth=req.depth,
        )
        return {"ok": True, "created": res, "status": runner.get_status()}

    @app.post("/api/modulators/{mod_id}/toggle")
    def toggle_modulator(mod_id: str) -> dict:
        ok = runner.toggle_modulator(mod_id)
        if not ok:
            raise HTTPException(status_code=404, detail=f"Modulator '{mod_id}' not found")
        return {"ok": True, "status": runner.get_status()}

    @app.delete("/api/modulators/{mod_id}")
    def delete_modulator(mod_id: str) -> dict:
        ok = runner.remove_modulator(mod_id)
        if not ok:
            raise HTTPException(status_code=404, detail=f"Modulator '{mod_id}' not found")
        return {"ok": True, "status": runner.get_status()}


    @app.post("/api/modulators/{mod_id}")
    def update_modulator(mod_id: str, req: UpdateModulatorRequest) -> dict:
        mods = runner.update_modulator(
            mod_id,
            rate_hz=req.rate_hz,
            depth=req.depth,
            kind=req.kind,
            target_type=req.target_type,
            target_ref=req.target_ref,
            enabled=req.enabled,
        )
        if mods is None:
            raise HTTPException(status_code=404, detail=f"Modulator '{mod_id}' not found")
        return {"ok": True, "modulators": mods, "status": runner.get_status()}

    @app.post("/api/kick")
    def kick() -> dict:
        runner.trigger_kick()
        return {"ok": True}

    @app.post("/api/snapshot")
    def snapshot(req: SnapshotRequest) -> dict:
        snap_id = runner.save_snapshot(req.label)
        return {"ok": True, "id": snap_id}


    @app.get("/api/mixer")
    def api_get_mixer() -> dict:
        st = dict(getattr(runner, "_mixer_state", {}) or {})
        return {"ok": True, "mixer_state": st}

    @app.post("/api/mixer")
    async def api_post_mixer(request: Request) -> dict:
        payload = await request.json()
        if not isinstance(payload, dict):
            payload = {}
        st = runner.update_mixer_state(payload) if hasattr(runner, "update_mixer_state") else payload
        return {"ok": True, "mixer_state": st}

    @app.post("/api/bio/settings")
    async def api_bio_settings(request: Request):
        payload = await request.json()
        if not isinstance(payload, dict):
            payload = {}
        cfg = runner.update_bio_config(payload)
        return {"ok": True, "bio_config": cfg}


    # --- SYNAPS_BRAIN_WEB_ENDPOINTS ---
    def _brain_http_get(path: str) -> dict:
        bases = [
            os.environ.get("SYNAPS_BRAIN_HTTP_URL", "").rstrip("/"),
            "http://10.1.1.190:8766",
            "http://127.0.0.1:8766",
            "http://127.0.0.1:18767",
        ]
        last_exc = None
        for base in bases:
            if not base:
                continue
            try:
                with urllib.request.urlopen(f"{base}{path}", timeout=1.5) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except Exception as exc:
                last_exc = exc
        raise last_exc if last_exc else RuntimeError("no brain http base")

    def _brain_http_post(path: str, payload: dict) -> dict:
        bases = [
            os.environ.get("SYNAPS_BRAIN_HTTP_URL", "").rstrip("/"),
            "http://10.1.1.190:8766",
            "http://127.0.0.1:8766",
            "http://127.0.0.1:18767",
        ]
        data = json.dumps(payload).encode("utf-8")
        last_exc = None
        for base in bases:
            if not base:
                continue
            try:
                req = urllib.request.Request(
                    f"{base}{path}",
                    data=data,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=1.5) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except Exception as exc:
                last_exc = exc
        raise last_exc if last_exc else RuntimeError("no brain http base")

    
    @app.get("/api/neuro/schema_v1")
    def api_neuro_schema_v1() -> dict:
        schema_path = Path("/opt/synapsNEURO/schema_v1.json")
        base = json.loads(schema_path.read_text(encoding="utf-8")) if schema_path.exists() else {"schema_version": "1.0"}
        state = {}
        try:
            code, raw = _neuro_forward("GET", "/api/neuro/state")
            if code == 200 and raw:
                state = json.loads(raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else raw)
        except Exception:
            state = {}
        latest = state.get("latest") if isinstance(state, dict) else {}
        bridge = runner.brain_bridge.get_control_snapshot() if hasattr(runner, "brain_bridge") else {}
        brain_api = {}
        try:
            brain_api = _brain_http_get("/api/status")
        except Exception as exc:
            brain_api = {"error": str(exc)}
        if isinstance(bridge, dict) and not bridge.get("connected") and isinstance(brain_api, dict) and brain_api.get("service"):
            bridge = {**bridge, "connected": True, "last_error": None, "source": "brain_http"}
        tf = base.setdefault("tensor_frame", {})
        if isinstance(latest, dict):
            tf["seq"] = latest.get("seq", tf.get("seq", 0))
            tf["mode"] = latest.get("mode", state.get("mode", tf.get("mode", "autonomous")))
            tf["slots"] = latest.get("slots", [])
            if isinstance(latest.get("master"), dict):
                tf["master"] = latest["master"]
            if latest.get("ts") is not None:
                tf["ts_ms"] = latest.get("ts")
        tf["bridge"] = {
            "connected": bool(bridge.get("connected")) if isinstance(bridge, dict) else False,
            "source": bridge.get("source", "local") if isinstance(bridge, dict) else "local",
            "buffered_frames": int(state.get("buffer_len", 0)) if isinstance(state, dict) else 0,
        }
        return {"ok": True, "schema": base}

    @app.post("/api/neuro/schema_v1")
    async def api_neuro_schema_v1_post(request: Request) -> dict:
        payload = await request.json()
        patch = payload.get("patch") if isinstance(payload, dict) else {}
        if not isinstance(patch, dict):
            patch = {}
        neuro = patch.get("neuro_params") if isinstance(patch.get("neuro_params"), dict) else {}
        mode = neuro.get("mode")
        slots = patch.get("slots") if isinstance(patch.get("slots"), list) else []
        locks_by_slot = {
            s.get("slot_id"): list(s.get("locks") or [])
            for s in slots
            if isinstance(s, dict) and s.get("slot_id")
        }

        ctrl_payload = {
            "mode": mode or "autonomous",
            "manual_override": mode == "manual_override",
            "locks": locks_by_slot,
            "slots": slots,
        }
        forwarded = False
        fwd_status = None
        try:
            body = json.dumps(ctrl_payload).encode("utf-8")
            fwd_status, _ = _neuro_forward("POST", "/api/neuro/control", body)
            forwarded = fwd_status in (200, 201, 202, 204)
        except Exception:
            forwarded = False

        schema_path = Path("/opt/synapsNEURO/schema_v1.json")
        base = json.loads(schema_path.read_text(encoding="utf-8")) if schema_path.exists() else {"schema_version": "1.0"}
        base_patch = base.setdefault("patch", {})
        if mode:
            base_patch.setdefault("neuro_params", {})["mode"] = mode
        if slots:
            by_id = {s.get("slot_id"): s for s in base_patch.get("slots", []) if isinstance(s, dict)}
            for s in slots:
                if isinstance(s, dict) and s.get("slot_id"):
                    cur = by_id.setdefault(s["slot_id"], {"slot_id": s["slot_id"]})
                    cur.update(s)
            base_patch["slots"] = list(by_id.values())
        schema_path.write_text(json.dumps(base, indent=2) + "\n", encoding="utf-8")

        return {
            "ok": True,
            "forwarded": forwarded,
            "forward_status": fwd_status,
            "locks_applied": locks_by_slot,
            "mode": base_patch.get("neuro_params", {}).get("mode", "autonomous"),
        }

    @app.get("/api/brain/status")
    def api_brain_status() -> dict:
        bridge_snap = runner.brain_bridge.get_control_snapshot() if hasattr(runner, "brain_bridge") else {}
        try:
            brain_api = _brain_http_get("/api/status")
        except Exception as exc:
            brain_api = {"error": str(exc)}
        if isinstance(bridge_snap, dict) and not bridge_snap.get("connected") and isinstance(brain_api, dict) and brain_api.get("service"):
            bridge_snap = {**bridge_snap, "connected": True, "last_error": None, "source": "brain_http"}
        return {"ok": True, "bridge": bridge_snap, "brain": brain_api}

    @app.post("/api/brain/goal")
    async def api_brain_goal(request: Request) -> dict:
        payload = await request.json()
        if not isinstance(payload, dict):
            payload = {}
        goal = str(payload.get("goal_profile", "balanced"))
        if hasattr(runner, "brain_bridge"):
            runner.brain_bridge.set_goal(goal)
        try:
            res = _brain_http_post("/api/goal", {"goal_profile": goal})
        except Exception as exc:
            res = {"goal_profile": goal, "error": str(exc)}
        return {"ok": True, **res}

    @app.post("/api/brain/telemetry")
    async def api_brain_telemetry(request: Request) -> dict:
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                payload = {}
            if hasattr(runner, "ingest_browser_audio_telemetry"):
                runner.ingest_browser_audio_telemetry(payload)
            else:
                setattr(runner, "_browser_audio_telemetry", payload)
        except Exception:
            pass
        return {"ok": True}

    @app.post("/api/brain/mode")
    async def api_brain_mode(request: Request) -> dict:
        payload = await request.json()
        if not isinstance(payload, dict):
            payload = {}
        mode = str(payload.get("mode", "co-pilot"))
        if hasattr(runner, "brain_bridge"):
            runner.brain_bridge.set_mode(mode)
        try:
            res = _brain_http_post("/api/mode", {"mode": mode})
        except Exception as exc:
            res = {"mode": mode, "error": str(exc)}
        return {"ok": True, **res}


    
    @app.post("/api/brain/command")
    async def api_brain_command(request: Request) -> dict:
        body = await request.json()
        if not isinstance(body, dict):
            return {"ok": False, "error": "Invalid JSON body"}
        force = bool(body.get("force", True))
        if hasattr(runner, "brain_bridge"):
            runner.brain_bridge._apply_control(body)
        res = runner.apply_brain_control_commands(body, force=force) if hasattr(runner, "apply_brain_control_commands") else {"applied": 0}
        return {"ok": True, "result": res, "status": runner.get_status()}

    @app.get("/api/brain/cells")
    def api_brain_cells() -> dict:
        if not hasattr(runner, "cell_manager"):
            return {"ok": True, "capabilities": [], "telemetry": []}
        return {
            "ok": True,
            "capabilities": runner.cell_manager.all_capabilities(),
            "telemetry": runner.cell_manager.collect_node_telemetry(),
        }


    # --- SYNAPSLABS_NEURO_BRIDGE_PROXY_V1 ---
    import urllib.error
    import urllib.request

    _neuro_bridge_base = "http://127.0.0.1:18767"

    def _neuro_forward(method: str, path: str, body: bytes | None = None):
        req = urllib.request.Request(
            f"{_neuro_bridge_base}{path}",
            data=body,
            method=method,
            headers={"Content-Type": "application/json"} if body is not None else {},
        )
        try:
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()
        except Exception as exc:
            msg = str(exc).replace('"', "'")
            return 502, f'{{"error":"bridge_unreachable","detail":"{msg}"}}'.encode("utf-8")

    @app.get("/api/neuro/tensor")
    def api_neuro_tensor():
        st = {}
        try:
            code, raw = _neuro_forward("GET", "/api/neuro/state")
            if code == 200 and raw:
                st = json.loads(raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else raw)
        except Exception:
            st = {}
        latest = st.get("latest") if isinstance(st, dict) else {}
        slots = latest.get("slots") if isinstance(latest, dict) else []
        s0 = slots[0] if slots else {}
        return {
            "ok": True,
            "seq": (latest or {}).get("seq", 0) if isinstance(latest, dict) else 0,
            "mode": (latest.get("mode") if isinstance(latest, dict) else None) or st.get("mode") or "semi_autonomous",
            "rms": s0.get("rms", 0.0),
            "peak": s0.get("peak", 0.0),
            "bundle": s0.get("bundle", ""),
            "bridge_connected": bool(st.get("connected", False)),
            "last_brain_ts": st.get("last_brain_ts"),
        }

    @app.get("/api/neuro/state")
    def api_neuro_state_proxy():
        code, raw = _neuro_forward("GET", "/api/neuro/state")
        return Response(content=raw, status_code=code, media_type="application/json")

    @app.post("/api/neuro/control")
    async def api_neuro_control_proxy(request: Request):
        body = await request.body()
        code, raw = _neuro_forward("POST", "/api/neuro/control", body)
        return Response(content=raw, status_code=code, media_type="application/json")
    # --- /SYNAPSLABS_NEURO_BRIDGE_PROXY_V1 ---


    # --- SYNAPSNEURO_MASTER_WAV_STREAM_V1 ---
    import asyncio as _stream_asyncio
    import json as _stream_json
    import math as _stream_math
    import random as _stream_random
    import struct as _stream_struct
    import time as _stream_time
    import urllib.request as _stream_urllib

    def _neuro_wav_header(sr: int = 48000, ch: int = 2, bits: int = 16) -> bytes:
        byte_rate = sr * ch * bits // 8
        block_align = ch * bits // 8
        data_size = 0x7FFFF000
        return _stream_struct.pack(
            "<4sI4s4sIHHIIHH4sI",
            b"RIFF", 36 + data_size, b"WAVE",
            b"fmt ", 16, 1, ch, sr, byte_rate, block_align, bits,
            b"data", data_size,
        )

    def _neuro_fetch_json(url: str, timeout: float = 0.14):
        try:
            with _stream_urllib.urlopen(url, timeout=timeout) as resp:
                if resp.status == 200:
                    return _stream_json.loads(resp.read().decode("utf-8", errors="ignore"))
        except Exception:
            return None
        return None

    def _neuro_fetch_bundle_sync():
        state_obj = None
        fwd = globals().get("_neuro_forward")
        if callable(fwd):
            try:
                code, raw = fwd("GET", "/api/neuro/state")
                if code == 200 and raw:
                    state_obj = _stream_json.loads(raw)
            except Exception:
                state_obj = None
        if state_obj is None:
            for url in ("http://127.0.0.1:18767/api/neuro/state", "http://127.0.0.1:8095/api/neuro/state"):
                state_obj = _neuro_fetch_json(url, timeout=0.12)
                if isinstance(state_obj, dict):
                    break
        brain_obj = _neuro_fetch_json("http://127.0.0.1:8095/api/brain/status", timeout=0.12)
        with _OV_LOCK:
            ov_copy = {k: dict(v) for k, v in _SLOT_OVERRIDES.items()}
            fx_copy = dict(_MASTER_FX)
        return state_obj, brain_obj, ov_copy, fx_copy

    def _engine_base_freq(bundle: str, idx: int) -> float:
        b = (bundle or "").lower()
        if "deep_sub" in b or "lorenz_sub" in b: return 55.0
        if "dark_pad" in b or "spacedrone" in b: return 82.41
        if "formant" in b: return 146.83
        if "reso_bleep" in b: return 220.0
        if "solaris" in b: return 164.81
        return [110.0, 164.81, 55.0, 220.0][idx % 4]

    _MASTER_GAIN_FILE = Path("/opt/synapsNEURO/.master_gain.json")
    def _get_master_gain() -> float:
        try:
            import json as _mgj
            if _MASTER_GAIN_FILE.exists():
                d = _mgj.loads(_MASTER_GAIN_FILE.read_text(encoding="utf-8"))
                v = float(d.get("master_gain", 1.0))
                return max(0.0, min(2.0, v))
        except Exception:
            pass
        return 1.0

    @app.get("/api/neuro/stream.wav")
    async def neuro_stream_wav():
        import asyncio as _aio, struct as _struct
        from fastapi.responses import StreamingResponse
        def _wav_hdr(sr: int = 48000, ch: int = 2, bits: int = 16) -> bytes:
            br = sr * ch * bits // 8; ba = ch * bits // 8; ds = 0x7FFFF000
            return _struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + ds, b"WAVE", b"fmt ", 16, 1, ch, sr, br, ba, bits, b"data", ds)
        async def _gen():
            yield _wav_hdr(48000, 2, 16)
            reader = writer = None
            # SYNAPS_STREAM_GAIN_SMOOTH_V1
            _smooth_g = _get_master_gain()
            try:
                reader, writer = await _aio.open_connection("127.0.0.1", 8097)
                writer.write(b"GET /raw HTTP/1.1\r\nHost: 127.0.0.1:8097\r\nConnection: close\r\n\r\n")
                await writer.drain()
                hdr = bytearray()
                while b"\r\n\r\n" not in hdr:
                    c = await _aio.wait_for(reader.read(4096), timeout=3.0)
                    if not c: return
                    hdr.extend(c)
                tail = hdr.split(b"\r\n\r\n", 1)[1]
                if tail: yield bytes(tail)
                while True:
                    d = await _aio.wait_for(reader.read(8192), timeout=3.0)
                    if not d: break
                    target_g = _get_master_gain()
                    _smooth_g += (target_g - _smooth_g) * 0.25
                    g = _smooth_g
                    if (abs(g - 1.0) > 1e-4 or "tanh(" in d) and len(d) >= 2:
                        n = (len(d) // 2) * 2
                        samples = _struct.unpack("<" + "h" * (n // 2), d[:n])
                        scaled = [int(max(-32768, min(32767, _stream_math.tanh((x * g) / 28000.0) * 28000.0))) for x in samples]
                        d = _struct.pack("<" + "h" * len(scaled), *scaled) + d[n:]
                    yield d
            except Exception:
                return
            finally:
                if writer is not None:
                    try: writer.close(); await writer.wait_closed()
                    except Exception: pass
        return StreamingResponse(_gen(), media_type="audio/wav", headers={"Cache-Control": "no-store, no-cache, must-revalidate", "X-Accel-Buffering": "no"})
    @app.get("/api/neuro/brain_policy")
    async def neuro_brain_policy_get():
        import json as _json
        from pathlib import Path as _P
        pol = {"policy": "fallback_guard", "bundle_cooldown_sec": 8.0, "cycle_interval_sec": 45.0}
        p = _P("/opt/synapsNEURO/.brain_policy.json")
        if p.exists():
            try: pol.update(_json.loads(p.read_text(encoding="utf-8")))
            except Exception: pass
        locks = {}
        lp = _P("/opt/synapsNEURO/.slot_locks.json")
        if lp.exists():
            try: locks = _json.loads(lp.read_text(encoding="utf-8"))
            except Exception: pass
        decision = {}
        dp = _P("/opt/synapsNEURO/.brain_decision_status.json")
        if dp.exists():
            try: decision = _json.loads(dp.read_text(encoding="utf-8"))
            except Exception: pass
        return {"ok": True, "policy": pol, "locks": locks, "decision": decision}

    @app.post("/api/neuro/brain_policy")
    async def neuro_brain_policy_post(payload: dict):
        import json as _json
        from pathlib import Path as _P
        if "locks" in payload and isinstance(payload["locks"], dict):
            lp = _P("/opt/synapsNEURO/.slot_locks.json")
            tmp = lp.with_suffix(".tmp")
            tmp.write_text(_json.dumps(payload["locks"]), encoding="utf-8")
            tmp.replace(lp)
        pol_keys = {k: payload[k] for k in ("policy", "bundle_cooldown_sec", "cycle_interval_sec") if k in payload}
        if pol_keys:
            p = _P("/opt/synapsNEURO/.brain_policy.json")
            cur = {"policy": "fallback_guard", "bundle_cooldown_sec": 8.0, "cycle_interval_sec": 45.0}
            if p.exists():
                try: cur.update(_json.loads(p.read_text(encoding="utf-8")))
                except Exception: pass
            cur.update(pol_keys)
            tmp = p.with_suffix(".tmp")
            tmp.write_text(_json.dumps(cur), encoding="utf-8")
            tmp.replace(p)
        return {"ok": True}

    @app.get("/api/neuro/cable_control_mode")
    async def neuro_cable_mode_get():
        from pathlib import Path as _MPath
        mf = _MPath("/opt/synapsNEURO/.cable_control_mode")
        mode = mf.read_text(encoding="utf-8").strip().lower() if mf.exists() else "hybrid"
        return {"ok": True, "mode": mode, "cable_control_mode": mode}

    @app.post("/api/neuro/cable_control_mode")
    async def neuro_cable_mode_post(payload: dict):
        import json as _mjson
        from pathlib import Path as _MPath
        mode = str((payload or {}).get("mode") or "").strip().lower()
        if mode not in ("local", "hybrid", "brain"):
            return {"ok": False, "error": "invalid mode"}
        mf = _MPath("/opt/synapsNEURO/.cable_control_mode")
        tmp = mf.with_suffix(".tmp")
        tmp.write_text(mode + "\n", encoding="utf-8")
        tmp.replace(mf)
        ovp = _MPath("/opt/synapsNEURO/.slot_overrides.json")
        try:
            ov = _mjson.loads(ovp.read_text(encoding="utf-8")) if ovp.exists() else {}
            if not isinstance(ov, dict):
                ov = {}
            ov["cable_control_mode"] = mode
            otmp = ovp.with_suffix(".tmp")
            otmp.write_text(_mjson.dumps(ov), encoding="utf-8")
            otmp.replace(ovp)
        except Exception:
            pass
        return {"ok": True, "mode": mode, "cable_control_mode": mode}

    @app.get("/api/neuro/bridge_info")
    async def neuro_bridge_info():
        import json as _bjson
        from pathlib import Path as _BPath
        try:
            ov_path = _BPath("/opt/synapsNEURO/.slot_overrides.json")
            file_overrides = {}
            if ov_path.exists():
                try:
                    file_overrides = _bjson.loads(ov_path.read_text(encoding="utf-8"))
                except Exception:
                    file_overrides = {}
            lock = globals().get("_OV_LOCK") or locals().get("_OV_LOCK")
            slots_src = globals().get("_SLOT_OVERRIDES") or {}
            fx_src = globals().get("_MASTER_FX") or {}
            if lock is not None:
                with lock:
                    mem_slots = {k: dict(v) for k, v in slots_src.items()}
                    mem_fx = dict(fx_src)
            else:
                mem_slots = {k: dict(v) for k, v in slots_src.items()}
                mem_fx = dict(fx_src)
            mode_file = _BPath("/opt/synapsNEURO/.cable_control_mode")
            mode = (
                file_overrides.get("cable_control_mode")
                if isinstance(file_overrides, dict) and file_overrides.get("cable_control_mode")
                else (mode_file.read_text(encoding="utf-8").strip() if mode_file.exists() else "hybrid")
            )
            return {
                "ok": True,
                "entry": "web.app:create_app",
                "renderer_udp": "127.0.0.1:18765",
                "ui_api": "127.0.0.1:18767",
                "cable_control_mode": mode,
                "file_overrides": file_overrides,
                "slots": mem_slots,
                "master_fx": mem_fx,
            }
        except Exception as _b_exc:
            return {"ok": False, "error": str(_b_exc), "cable_control_mode": "hybrid"}

    @app.get("/api/neuro/manifest/{bundle}")
    async def neuro_bundle_manifest(bundle: str):
        import json, glob
        from pathlib import Path as _P
        safe = _P(bundle).name
        if not safe.endswith(".synapsdsp"):
            safe += ".synapsdsp"
        bdir = _P("/opt/synapsDSP/modules") / safe
        if not bdir.is_dir():
            return {"ok": False, "error": "bundle_not_found", "bundle": safe}
        mpath = bdir / "manifest.json"
        manifest = json.loads(mpath.read_text(encoding="utf-8")) if mpath.exists() else {}
        presets = {}
        for pp in sorted(glob.glob(str(bdir / "presets" / "*.json"))):
            try:
                presets[_P(pp).stem] = json.loads(_P(pp).read_text(encoding="utf-8"))
            except Exception:
                pass
        return {"ok": True, "bundle": safe, "manifest": manifest, "presets": presets}

    @app.get("/api/neuro/catalog/all")
    async def neuro_catalog_all():
        from pathlib import Path as _A135Path
        root = _A135Path("/opt/synapsDSP/modules")
        mods = sorted(p.name for p in root.glob("*.synapsdsp") if p.is_dir()) if root.exists() else []
        return {"ok": True, "count": len(mods), "modules": mods}

    @app.get("/api/neuro/slots")
    async def neuro_slots_get():
        import json as _sjson
        from pathlib import Path as _SPath
        import threading as _sthreading
        try:
            g = globals()
            lock = g.get("_OV_LOCK")
            slots_src = g.get("_SLOT_OVERRIDES")
            fx_src = g.get("_MASTER_FX")
            if isinstance(slots_src, dict) and isinstance(fx_src, dict):
                ctx = lock if lock is not None else _sthreading.RLock()
                with ctx:
                    return {
                        "ok": True,
                        "slots": {k: dict(v) for k, v in slots_src.items()},
                        "master_fx": dict(fx_src),
                    }
            ov_path = _SPath("/opt/synapsNEURO/.slot_overrides.json")
            data = _sjson.loads(ov_path.read_text(encoding="utf-8")) if ov_path.exists() else {}
            return {
                "ok": True,
                "slots": data.get("slots") if isinstance(data, dict) else {},
                "master_fx": data.get("master_fx") if isinstance(data, dict) else {},
            }
        except Exception as _exc:
            return {"ok": False, "error": str(_exc), "slots": {}, "master_fx": {}}

    def _sync_slot_overrides_disk() -> None:
        import json as _ov_json, os as _ov_os, sys as _ov_sys
        from pathlib import Path as _OVPath
        target = _OVPath("/opt/synapsNEURO/.slot_overrides.json")
        tmp = _OVPath("/opt/synapsNEURO/.slot_overrides.json.tmp")
        try:
            payload = {
                k: {kk: vv for kk, vv in v.items() if vv is not None}
                for k, v in _SLOT_OVERRIDES.items()
            }
            tmp.write_text(_ov_json.dumps(payload), encoding="utf-8")
            _ov_os.replace(tmp, target)
        except Exception as exc:
            print(f"[synapsNEURO] slot_overrides sync error: {exc}", file=_ov_sys.stderr)
    @app.get("/api/neuro/mode")
    async def neuro_mode_get():
        import json as _mjson
        from pathlib import Path as _MPath
        import threading as _mthreading

        g = globals()
        lock = g.get("_OV_LOCK") or _mthreading.RLock()
        ov_path = _MPath("/opt/synapsNEURO/.slot_overrides.json")
        pause_path = _MPath("/run/synapsneuro_batch.pause")
        with lock:
            data = {}
            if ov_path.exists():
                try:
                    data = _mjson.loads(ov_path.read_text(encoding="utf-8"))
                except Exception:
                    data = {}
            if not isinstance(data, dict):
                data = {}
            active_mode = "batch_audit" if data.get("active_mode") == "batch_audit" else "live"
            batch_paused = bool(data.get("batch_paused", active_mode != "batch_audit"))
            live_paused = bool(data.get("live_paused", active_mode == "batch_audit"))
            return {
                "ok": True,
                "schema_version": 3,
                "single_channel": "s0",
                "active_mode": active_mode,
                "batch_paused": batch_paused,
                "live_paused": live_paused,
                "pause_file_exists": pause_path.exists(),
            }

    @app.post("/api/neuro/mode")
    async def neuro_mode_post(req: Request):
        import json as _mjson
        from pathlib import Path as _MPath
        import threading as _mthreading
        import time as _mtime

        payload = await req.json()
        if not isinstance(payload, dict):
            return {"ok": False, "error": "invalid payload"}
        target_mode = str(payload.get("mode") or "live").strip().lower()
        if target_mode not in ("live", "batch_audit"):
            return {"ok": False, "error": "mode must be live or batch_audit"}

        g = globals()
        lock = g.get("_OV_LOCK") or _mthreading.RLock()
        ov_path = _MPath("/opt/synapsNEURO/.slot_overrides.json")
        tmp_path = _MPath("/opt/synapsNEURO/.slot_overrides.json.tmp")
        pause_path = _MPath("/run/synapsneuro_batch.pause")

        with lock:
            data = {}
            if ov_path.exists():
                try:
                    data = _mjson.loads(ov_path.read_text(encoding="utf-8"))
                except Exception:
                    data = {}
            if not isinstance(data, dict):
                data = {}

            slots = data.get("slots") if isinstance(data.get("slots"), dict) else {}
            s0 = dict(slots.get("s0") or {
                "bundle": "spacedrone.synapsdsp",
                "mute": False,
                "solo": False,
                "gain": 0.46,
                "send_sat": 0.0,
                "send_space": 0.18,
                "brain_lock": True,
            })
            if "brain_lock" not in s0:
                s0["brain_lock"] = False

            batch_paused = (target_mode == "live")
            live_paused = (target_mode == "batch_audit")

            data["schema_version"] = 3
            data["active_mode"] = target_mode
            data["batch_paused"] = batch_paused
            data["live_paused"] = live_paused
            data["single_channel"] = "s0"
            data["slots"] = {"s0": s0}
            if not isinstance(data.get("master_fx"), dict):
                data["master_fx"] = {"sat_drive": 0.06}

            tmp_path.write_text(_mjson.dumps(data, indent=2) + "\n", encoding="utf-8")
            tmp_path.replace(ov_path)

            slots_src = g.get("_SLOT_OVERRIDES")
            if isinstance(slots_src, dict):
                slots_src.clear()
                slots_src["s0"] = dict(s0)

            try:
                if batch_paused:
                    pause_path.write_text(f"paused_at={int(_mtime.time())}\n", encoding="utf-8")
                elif pause_path.exists():
                    pause_path.unlink()
            except Exception:
                pass

            return {
                "ok": True,
                "schema_version": 3,
                "single_channel": "s0",
                "active_mode": target_mode,
                "batch_paused": batch_paused,
                "live_paused": live_paused,
                "pause_file_exists": pause_path.exists(),
            }

    
    @app.post("/api/neuro/fx_chain")
    async def neuro_fx_chain_post(req: Request):
        import json as _fj, socket as _fs
        from pathlib import Path as _FP
        data = await req.json()
        slot_id = str(data.get("slot_id", "s0")).strip()
        chain = [str(x).strip() for x in (data.get("fx_chain") or []) if str(x).strip().startswith("chain_") and str(x).strip().endswith(".synapsdsp")]
        state_path = _FP("/opt/synapsNEURO/.fx_chains.json")
        cur = {}
        if state_path.exists():
            try: cur = _fj.loads(state_path.read_text(encoding="utf-8"))
            except Exception: cur = {}
        cur[slot_id] = chain
        state_path.write_text(_fj.dumps(cur, indent=2) + "\n", encoding="utf-8")
        try:
            sock = _fs.socket(_fs.AF_INET, _fs.SOCK_DGRAM)
            sock.sendto(_fj.dumps({"cmd": "set_fx_chain", "slot_id": slot_id, "fx_chain": chain}).encode("utf-8"), ("127.0.0.1", 18765))
            sock.close()
        except Exception:
            pass
        return {"ok": True, "slot_id": slot_id, "fx_chain": chain}

    @app.get("/api/neuro/fx_chain")
    async def neuro_fx_chain_get():
        import json as _fj
        from pathlib import Path as _FP
        state_path = _FP("/opt/synapsNEURO/.fx_chains.json")
        chains = {}
        if state_path.exists():
            try: chains = _fj.loads(state_path.read_text(encoding="utf-8"))
            except Exception: chains = {}
        return {"ok": True, "chains": chains}

    @app.post("/api/neuro/master_gain")
    async def neuro_master_gain_post(req: Request):
        import json as _mgw
        from pathlib import Path as _MGP
        data = await req.json()
        v = max(0.0, min(2.0, float(data.get("master_gain", 1.0))))
        _MGP("/opt/synapsNEURO/.master_gain.json").write_text(_mgw.dumps({"master_gain": v}) + "\n", encoding="utf-8")
        if bool(data.get("panic_mute", False)) or bool(data.get("mute_all", False)) or v <= 0.001:
            try:
                import socket as _fs
                sock = _fs.socket(_fs.AF_INET, _fs.SOCK_DGRAM)
                sock.sendto(b'{"cmd":"panic_mute"}', ("127.0.0.1", 18765))
                sock.close()
            except Exception:
                pass
        return {"ok": True, "master_gain": v}

    @app.get("/api/neuro/s0/schema")
    async def neuro_s0_schema():
        import json as _s0j
        from pathlib import Path as _S0P
        ov_path = _S0P("/opt/synapsNEURO/.slot_overrides.json")
        bundle = "aether.synapsdsp"
        if ov_path.exists():
            try:
                d = _s0j.loads(ov_path.read_text(encoding="utf-8"))
                b = ((d.get("slots") or {}).get("s0") or {}).get("bundle")
                if b:
                    bundle = str(b)
            except Exception:
                pass
        bname = _S0P(bundle).name
        if not bname.endswith(".synapsdsp"):
            bname += ".synapsdsp"
        bdir = _S0P("/opt/synapsDSP/modules") / bname
        manifest = {}
        man_file = bdir / "manifest.json"
        if man_file.exists():
            try:
                manifest = _s0j.loads(man_file.read_text(encoding="utf-8"))
            except Exception:
                manifest = {}
        presets = []
        pdir = bdir / "presets"
        if pdir.is_dir():
            for pf in sorted(pdir.glob("*.json")):
                try:
                    presets.append({"name": pf.stem, "data": _s0j.loads(pf.read_text(encoding="utf-8"))})
                except Exception:
                    pass
        return {"ok": True, "slot_id": "s0", "bundle": bname, "exists": bdir.is_dir(), "params": manifest.get("params") or [], "presets": presets}

    @app.post("/api/neuro/s0/param")
    async def neuro_s0_param(req: Request):
        import json as _pjson, socket as _psock
        data = await req.json()
        if not isinstance(data, dict) or not data.get("param_id"):
            return {"ok": False, "error": "param_id required"}
        _pid = str(data["param_id"]).strip()
        if _pid == "hydro_density":
            return {"ok": False, "blocked": True, "param_id": _pid, "reason": "not_in_manifest"}
        try:
            import json as _mjson
            from pathlib import Path as _MPath
            _ov = _MPath("/opt/synapsNEURO/.slot_overrides.json")
            _b = ""
            if _ov.is_file():
                _d = _mjson.loads(_ov.read_text(encoding="utf-8"))
                _b = str(((_d.get("slots") or {}).get("s0") or {}).get("bundle") or "")
            if _b:
                _mp = _MPath(_b)
                _mf = _mp / "manifest.json" if _mp.is_dir() else _mp.with_suffix(".json")
                if _mf.is_file():
                    _md = _mjson.loads(_mf.read_text(encoding="utf-8"))
                    _raw = _md.get("params")
                    _allowed = set()
                    if isinstance(_raw, dict):
                        _allowed = {str(k) for k in _raw.keys()}
                    elif isinstance(_raw, list):
                        _allowed = {str(it.get("id") or it.get("name")) for it in _raw if isinstance(it, dict) and (it.get("id") or it.get("name"))}
                    if _allowed and _pid not in _allowed:
                        return {"ok": False, "blocked": True, "param_id": _pid, "reason": "not_in_manifest"}
        except Exception:
            pass
        cmd = {"cmd": "set_param", "slot_id": "s0", "param_id": str(data["param_id"]), "value": float(data.get("value", 0.0))}
        sock = _psock.socket(_psock.AF_INET, _psock.SOCK_DGRAM)
        sock.settimeout(0.2)
        try:
            sock.sendto(_pjson.dumps(cmd).encode("utf-8"), ("127.0.0.1", 18765))
        finally:
            sock.close()
        return {"ok": True, "udp_sent": cmd}

    @app.post("/api/neuro/s0/preset")
    async def neuro_s0_preset(req: Request):
        import json as _prjson, socket as _prsock, time as _prt
        from pathlib import Path as _PRP
        data = await req.json()
        name = str((data or {}).get("name") or "default").strip()
        ov_path = _PRP("/opt/synapsNEURO/.slot_overrides.json")
        bundle = "aether.synapsdsp"
        if ov_path.exists():
            try:
                d = _prjson.loads(ov_path.read_text(encoding="utf-8"))
                b = ((d.get("slots") or {}).get("s0") or {}).get("bundle")
                if b:
                    bundle = str(b)
            except Exception:
                pass
        bname = _PRP(bundle).name
        if not bname.endswith(".synapsdsp"):
            bname += ".synapsdsp"
        pfile = _PRP("/opt/synapsDSP/modules") / bname / "presets" / f"{name}.json"
        if not pfile.exists():
            return {"ok": False, "error": f"preset not found: {name}"}
        pdata = _prjson.loads(pfile.read_text(encoding="utf-8"))
        params = pdata.get("params") if isinstance(pdata, dict) else {}
        sent = []
        sock = _prsock.socket(_prsock.AF_INET, _prsock.SOCK_DGRAM)
        sock.settimeout(0.2)
        try:
            for k, v in (params or {}).items():
                if isinstance(v, (int, float)):
                    cmd = {"cmd": "set_param", "slot_id": "s0", "param_id": str(k), "value": float(v)}
                    sock.sendto(_prjson.dumps(cmd).encode("utf-8"), ("127.0.0.1", 18765))
                    sent.append(cmd)
                    _prt.sleep(0.015)
        finally:
            sock.close()
        return {"ok": True, "bundle": bname, "preset": name, "sent_count": len(sent)}

    @app.post("/api/neuro/slots")
    async def neuro_slots_post(req: Request):
        import json as _sjson
        from pathlib import Path as _SPath
        import threading as _sthreading
        data = await req.json()
        if not isinstance(data, dict):
            return {"ok": False, "error": "invalid payload"}
        # SYNAPS_S0_MODE_GUARD
        _ov_check = _SPath("/opt/synapsNEURO/.slot_overrides.json")
        _active_mode = "live"
        if _ov_check.exists():
            try:
                _ov_obj = _sjson.loads(_ov_check.read_text(encoding="utf-8"))
                if isinstance(_ov_obj, dict) and _ov_obj.get("active_mode") == "batch_audit":
                    _active_mode = "batch_audit"
            except Exception:
                pass
        _src_tag = str(data.get("source") or "live").strip().lower()
        if _active_mode == "batch_audit" and _src_tag != "batch_audit":
            return {"ok": False, "blocked": True, "reason": "live_paused_during_batch_audit", "active_mode": _active_mode}
        if data.get("slot_id") and data.get("slot_id") != "s0":
            data["slot_id"] = "s0"
        g = globals()
        lock = g.get("_OV_LOCK") or _sthreading.RLock()
        slots_src = g.get("_SLOT_OVERRIDES")
        fx_src = g.get("_MASTER_FX")
        with lock:
            if isinstance(fx_src, dict) and isinstance(data.get("master_fx"), dict):
                for k, v in data["master_fx"].items():
                    if k in fx_src:
                        try:
                            fx_src[k] = float(v)
                        except Exception:
                            pass
            if isinstance(slots_src, dict):
                if data.get("unmute_all"):
                    for v in slots_src.values():
                        if isinstance(v, dict):
                            v["mute"] = False
                sid = data.get("slot_id")
                if sid:
                    cur = dict(slots_src.get(sid) or {})
                    for key in ("bundle", "mute", "solo", "gain", "send_space", "fx_chain", "brain_lock"):
                        if key in data:
                            cur[key] = data[key]
                    slots_src[sid] = cur
                    if sid == "s0" and isinstance(cur.get("bundle"), str):
                        try:
                            _sync_s0_auton_bundle(cur["bundle"])
                        except Exception:
                            pass
            sync_fn = g.get("_sync_slot_overrides_disk")
            if callable(sync_fn):
                try:
                    sync_fn()
                except Exception:
                    pass
            ov_path = _SPath("/opt/synapsNEURO/.slot_overrides.json")
            try:
                cur_disk = _sjson.loads(ov_path.read_text(encoding="utf-8")) if ov_path.exists() else {}
                if not isinstance(cur_disk, dict):
                    cur_disk = {}
                disk_slots = cur_disk.get("slots") if isinstance(cur_disk.get("slots"), dict) else {}
                if data.get("unmute_all"):
                    for v in disk_slots.values():
                        if isinstance(v, dict):
                            v["mute"] = False
                sid = data.get("slot_id")
                if sid:
                    entry = dict(disk_slots.get(sid) or {})
                    for key in ("bundle", "mute", "solo", "gain", "send_space", "fx_chain", "brain_lock"):
                        if key in data:
                            entry[key] = data[key]
                    disk_slots[sid] = entry
                cur_disk["slots"] = disk_slots
                if isinstance(data.get("master_fx"), dict):
                    cur_disk["master_fx"] = data["master_fx"]
                try:
                    _mg_v = data["master_fx"].get("gain", data["master_fx"].get("master_gain"))
                    if _mg_v is not None:
                        _mg_f = max(0.0, min(2.0, float(_mg_v)))
                        _mg_path = _SPath("/opt/synapsNEURO/.master_gain.json")
                        _mg_tmp = _mg_path.with_suffix(".tmp")
                        _mg_tmp.write_text(_sjson.dumps({"master_gain": _mg_f}), encoding="utf-8")
                        _mg_tmp.replace(_mg_path)
                except Exception:
                    pass
                tmp = ov_path.with_suffix(".tmp")
                tmp.write_text(_sjson.dumps(cur_disk), encoding="utf-8")
                tmp.replace(ov_path)
            except Exception:
                pass
        # SYNAPS_UDP_BATCH_GUARD
        import json as _gjson
        from pathlib import Path as _GPath
        _gov = _GPath("/opt/synapsNEURO/.slot_overrides.json")
        _gmode = "live"
        if _gov.exists():
            try:
                _gobj = _gjson.loads(_gov.read_text(encoding="utf-8"))
                if isinstance(_gobj, dict) and _gobj.get("active_mode") == "batch_audit":
                    _gmode = "batch_audit"
            except Exception:
                pass
        _gsrc = str(data.get("source") or "live").strip().lower()
        if _gmode == "batch_audit" and _gsrc != "batch_audit":
            return {"ok": False, "blocked": True, "reason": "live_paused_during_batch_audit", "active_mode": _gmode}
        if data.get("slot_id") and data.get("slot_id") != "s0":
            data["slot_id"] = "s0"
        udp_sent = None
        udp_err = None
        sid = data.get("slot_id")
        if sid:
            import socket as _usock, json as _ujson
            try:
                sock = _usock.socket(_usock.AF_INET, _usock.SOCK_DGRAM)
                sock.settimeout(0.2)
                if data.get("bundle"):
                    cmd = {"cmd": "load_bundle", "slot_id": str(sid), "bundle": str(data["bundle"])}
                    sock.sendto(_ujson.dumps(cmd).encode("utf-8"), ("127.0.0.1", 18765))
                    udp_sent = cmd
                    # --- AUTO_PRESET_ON_SWAP_V1 ---
                    try:
                        import time as _t
                        from pathlib import Path as _BP
                        _bname = _BP(str(data["bundle"])).name
                        if not _bname.endswith(".synapsdsp"):
                            _bname += ".synapsdsp"
                        _bdir = _BP("/opt/synapsDSP/modules") / _bname
                        _preset_params = {}
                        _def_preset = _bdir / "presets" / "default.json"
                        if _def_preset.exists():
                            _pd = _ujson.loads(_def_preset.read_text(encoding="utf-8"))
                            if isinstance(_pd, dict) and isinstance(_pd.get("params"), dict):
                                _preset_params.update(_pd["params"])
                        _man_file = _bdir / "manifest.json"
                        if _man_file.exists():
                            _md = _ujson.loads(_man_file.read_text(encoding="utf-8"))
                            for _prm in (_md.get("params") or []):
                                if isinstance(_prm, dict):
                                    _pid = _prm.get("id") or _prm.get("name")
                                    if _pid and _pid not in _preset_params and isinstance(_prm.get("default"), (int, float)):
                                        _preset_params[_pid] = float(_prm["default"])
                        if _preset_params:
                            _t.sleep(0.08)
                            for _k, _v in _preset_params.items():
                                if isinstance(_v, (int, float)):
                                    _pcmd = {"cmd": "set_param", "slot_id": str(sid), "param_id": str(_k), "value": float(_v)}
                                    sock.sendto(_ujson.dumps(_pcmd).encode("utf-8"), ("127.0.0.1", 18765))
                                    _t.sleep(0.01)
                    except Exception as _pexc:
                        udp_err = f"preset_push_err:{_pexc}"
                mix_cmd = {
                    "cmd": "set_mixer",
                    "slot_id": str(sid),
                    "mute": bool(data.get("mute", False)),
                    "solo": bool(data.get("solo", False)),
                    "gain": float(data.get("gain", 0.8)),
                    "send_sat": 0.0,
                    "send_space": 0.0,
                }
                sock.sendto(_ujson.dumps(mix_cmd).encode("utf-8"), ("127.0.0.1", 18765))
                if not data.get("bundle"):
                    udp_sent = mix_cmd
                sock.close()
            except Exception as _uexc:
                udp_err = str(_uexc)
        return {"ok": True, "udp_sent": udp_sent, "udp_err": udp_err}


    # --- /SYNAPSNEURO_SLOT_OVERRIDES_V1 ---

    # --- SYNAPSNEURO_DSP_CATALOG_V1 ---
    import os as _cat_os
    import time as _cat_time

    _CAT_CACHE = {"ts": 0.0, "sig": "", "engines": [], "fx": [], "all": [], "roots": []}

    def _scan_synapsdsp_catalog(force: bool = False):
        now = _cat_time.time()
        mod_dir = "/opt/synapsDSP/modules"
        if not _cat_os.path.isdir(mod_dir):
            return _CAT_CACHE
        try:
            sig = str(int(_cat_os.stat(mod_dir).st_mtime_ns))
        except OSError:
            sig = ""
        if not force and sig == _CAT_CACHE["sig"] and (now - _CAT_CACHE["ts"]) < 2.0 and _CAT_CACHE["all"]:
            return _CAT_CACHE

        found = sorted(
            e for e in _cat_os.listdir(mod_dir)
            if e.endswith(".synapsdsp") and _cat_os.path.isdir(_cat_os.path.join(mod_dir, e))
        )
        fx_hints = ("chain_", "tape_", "cloud_reverb", "stereo_delay", "saturat", "echo", "reverb", "delay", "chorus", "phaser", "flanger", "comp", "filter", "duck", "bitcrusher")
        fx_list = [x for x in found if any(h in x.lower() for h in fx_hints)]
        eng_list = [x for x in found if x not in fx_list]

        _CAT_CACHE.update({
            "ts": now, "sig": sig,
            "engines": eng_list, "fx": fx_list, "all": found,
            "roots": [mod_dir],
        })
        return _CAT_CACHE

    @app.get("/api/neuro/catalog")
    async def neuro_catalog_get(refresh: int = 0):
        cat = _scan_synapsdsp_catalog(force=bool(refresh))
        return {"ok": True, **cat}
    # --- /SYNAPSNEURO_DSP_CATALOG_V1 ---







    # SYNAPS_S0_AUTON_BUNDLE_SYNC_V1
    def _sync_s0_auton_bundle(bundle_val: str) -> None:
        import hashlib as _hl, os as _os, time as _tm
        from pathlib import Path as _P
        raw = str(bundle_val or "").strip()
        if not raw:
            return
        bp = _P(raw)
        if not bp.is_absolute():
            name = raw if raw.endswith(".synapsdsp") else f"{raw}.synapsdsp"
            bp = _P("/opt/synapsDSP/modules") / name
        b_str = str(bp)
        sha = "unknown"
        if bp.is_file():
            try:
                sha = _hl.sha256(bp.read_bytes()).hexdigest()[:16]
            except Exception:
                pass
        st_path = _P("/opt/synapsNEURO/storage/s0_auton_state.json")
        st_path.parent.mkdir(parents=True, exist_ok=True)
        cur = {}
        if st_path.is_file():
            try:
                loaded = json.loads(st_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    cur = loaded
            except Exception:
                cur = {}
        if cur.get("bundle") == b_str:
            return
        cur["bundle"] = b_str
        cur["bundle_sha256"] = sha
        cur["episode_id"] = 0
        cur["updated_at"] = int(_tm.time())
        tmp = st_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(cur, indent=2, sort_keys=True), encoding="utf-8")
        _os.replace(tmp, st_path)
    # /SYNAPS_S0_AUTON_BUNDLE_SYNC_V1
    @app.get("/api/s0-auton/status")
    def s0_auton_status() -> dict:
        import time as _time
        p = Path("/opt/synapsNEURO/storage/s0_auton_state.json")
        cur = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {
            "enabled": True, "depth": 0.65, "episode_id": 0, "last_reward": 0.0, "params": {}
        }
        if not isinstance(cur, dict):
            cur = {"enabled": True, "depth": 0.65, "episode_id": 0, "last_reward": 0.0, "params": {}}
        lp = Path("/opt/synapsNEURO/.slot_locks.json")
        file_locks = []
        if lp.is_file():
            try:
                ld = json.loads(lp.read_text(encoding="utf-8"))
                if isinstance(ld, dict) and isinstance(ld.get("locked_params"), list):
                    file_locks = [str(x) for x in ld["locked_params"] if x]
            except Exception:
                file_locks = []
        state_locks = cur.get("locked_params") if isinstance(cur.get("locked_params"), list) else []
        merged = sorted({str(x) for x in (file_locks + state_locks) if x})
        updated = float(cur.get("updated_at") or 0)
        age = max(0.0, _time.time() - updated) if updated > 0 else 999.0
        enabled = bool(cur.get("enabled", True))
        m_keys = _safe_manifest_keys(str(cur.get("bundle") or "")) if "_safe_manifest_keys" in globals() or "_safe_manifest_keys" in locals() else []
        cur["locked_params"] = merged
        cur["locks_merged"] = merged
        cur["manifest_keys"] = m_keys
        def _read_manifest_keys_local(bpath_str: str) -> list[str]:
            if not bpath_str:
                return []
            bp = Path(bpath_str)
            cands = [
                bp / "manifest.json" if bp.is_dir() else bp.with_suffix(".json"),
                bp.parent / f"{bp.stem}.manifest.json",
            ]
            for c in cands:
                if not c.is_file():
                    continue
                try:
                    data = json.loads(c.read_text(encoding="utf-8"))
                except Exception:
                    continue
                if not isinstance(data, dict):
                    continue
                for sec in ("params", "parameters", "defaults", "controls"):
                    raw = data.get(sec)
                    if isinstance(raw, dict) and raw:
                        return [str(k) for k in raw.keys() if k]
                    if isinstance(raw, list) and raw:
                        keys = [
                            str(it.get("id") or it.get("key") or it.get("name"))
                            for it in raw
                            if isinstance(it, dict) and (it.get("id") or it.get("key") or it.get("name"))
                        ]
                        if keys:
                            return keys
            return []
        if not m_keys:
            m_keys = _read_manifest_keys_local(str(cur.get("bundle") or ""))
            cur["manifest_keys"] = m_keys
        cur["active_param_count"] = len(m_keys) if m_keys else len(cur.get("params") or {})
        if m_keys:
            m_set = set(m_keys)
            cur["locks_merged"] = [k for k in cur["locks_merged"] if k in m_set]
            cur["locked_params"] = list(cur["locks_merged"])
        cur["state_age_sec"] = round(age, 2)
        cur["owner"] = "autonomous" if (enabled and age < 60.0) else "manual"
        return cur

    @app.post("/api/s0-auton/control")
    async def s0_auton_control(request: Request) -> dict:
        import os as _os, time as _time
        payload = await request.json()
        p = Path("/opt/synapsNEURO/storage/s0_auton_state.json")
        p.parent.mkdir(parents=True, exist_ok=True)
        cur = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}
        if "enabled" in payload: cur["enabled"] = bool(payload["enabled"])
        if "depth" in payload: cur["depth"] = max(0.0, min(1.0, float(payload["depth"])))
        if "bundle" in payload and isinstance(payload["bundle"], str):
            _sync_s0_auton_bundle(payload["bundle"])
            cur = json.loads(p.read_text(encoding="utf-8"))
        if "locked_params" in payload and isinstance(payload["locked_params"], list):
            clean_locks = sorted({str(x) for x in payload["locked_params"] if x})
            cur["locked_params"] = clean_locks
            lp = Path("/opt/synapsNEURO/.slot_locks.json")
            ltmp = lp.with_suffix(".json.tmp")
            ltmp.write_text(json.dumps({"locked_params": clean_locks, "updated_at": int(_time.time())}, indent=2, sort_keys=True), encoding="utf-8")
            _os.replace(ltmp, lp)
        cur["updated_at"] = int(_time.time())
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(cur, indent=2, sort_keys=True), encoding="utf-8")
        _os.replace(tmp, p)
        return cur

    return app

# SYNAPS_FREERUN_CATALOG_V1
import re as _freerun_re
_NON_FREERUN_CATS = {"drum", "percussion", "fx", "effect", "delay", "texture", "pattern"}
_NON_FREERUN_NAME = _freerun_re.compile(
    r"(?:^chain_|_engine$|daisysp_(?:analog_bd|analog_sd|hihat|synth_bd|synth_sd)|"
    r"deep_(?:kick|snare|perc|hat)|mi_grids|mi_peaks|mi_warps|peaks_(?:fm_)?drum|tape_dub_echo|tape_echo|cloud_reverb|stereo_delay)",
    _freerun_re.I,
)
def _is_freerun_bundle_name(name: str, cat: str = "") -> bool:
    base = str(name or "").replace(".synapsdsp", "").lower()
    c = str(cat or "").lower()
    if c in _NON_FREERUN_CATS:
        return False
    if _NON_FREERUN_NAME.search(base):
        return False
    return True
