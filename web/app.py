import json
import urllib.request
from pathlib import Path
from fastapi import Request, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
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
        url = f"http://127.0.0.1:8766{path}"
        with urllib.request.urlopen(url, timeout=1.5) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _brain_http_post(path: str, payload: dict) -> dict:
        url = f"http://127.0.0.1:8766{path}"
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            return json.loads(resp.read().decode("utf-8"))

    @app.get("/api/brain/status")
    def api_brain_status() -> dict:
        bridge_snap = runner.brain_bridge.get_control_snapshot() if hasattr(runner, "brain_bridge") else {}
        try:
            brain_api = _brain_http_get("/api/status")
        except Exception as exc:
            brain_api = {"error": str(exc)}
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

    return app
