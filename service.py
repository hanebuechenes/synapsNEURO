import importlib.util
import json
import math
import random
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
import uvicorn

from sim_core import SimClock, NeuronNode, NodeConfig, PatchNetwork, PatchCable, PiCoordinator
from storage.db import SimDatabase
from web.app import create_app

PI_MODULES_DIR = Path("/opt/synapsNEURO/synaps_pi_modules")


@dataclass
class BioState:
    colony: str = "hypha_a"
    generation: int = 1
    age_sec: float = 0.0
    max_lifespan_sec: float = 140.0
    viability: float = 1.0
    growth_rate: float = 0.04


@dataclass
class Modulator:
    mod_id: str
    kind: str = "bio_pulse"          # bio_pulse | sine_drift | brownian_walk | step_burst
    target_type: str = "cable_gain"  # cable_gain | cable_delay | cable_mutate | clock_bpm
    target_ref: str = "0"            # Kabel-Index (z.B. "0", "all") oder Parameter
    rate_hz: float = 0.25
    depth: float = 0.35
    enabled: bool = True
    phase: float = 0.0
    walk_val: float = 0.0
    step_idx: int = 0
    current_value: float = 0.0
    history: list[float] = field(default_factory=list)


from brain_bridge import SynapsBrainBridge
from plugins.synapsCell.manager import SynapsCellManager


class SynapsSimRunner:
    def __init__(
        self,
        db_path: str = "/opt/synapsNEURO/synaps_neuro.db",
        state_path: str = "/opt/synapsNEURO/state.json",
        log_interval_sec: float = 2.0,
    ) -> None:
        self.clock = SimClock(rate_hz=20.0, time_scale=1.0, bpm=120.0)
        self.net = PatchNetwork()
        self.coord = PiCoordinator(phase_duration_sec=45.0)
        self.db = SimDatabase(db_path=db_path)
        self.state_path = Path(state_path)
        self.log_interval_sec = log_interval_sec

        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self.brain_bridge = SynapsBrainBridge(ws_host="127.0.0.1", ws_port=8765, slew_alpha=0.25)
        self.brain_bridge.start()
        self._last_brain_telemetry_ts = 0.0
        # --- SYNAPS_CELL_MANAGER_HOOK ---
        self.cell_manager = SynapsCellManager()
        self.cell_manager.register_default_cells()
        self._last_log_sim_time = -999.0
        self._last_coord_info: dict = {"phase": "ruhig", "macro_mod": 0.0, "mean_energy": 0.0}
        self._macro_override: float | None = None
        self._node_counter = 0
        self._mod_counter = 0
        self._node_engines: dict[str, str] = {}
        self._bio_states: dict[str, BioState] = {}
        self._modulators: dict[str, Modulator] = {}
        self._pi_instances: dict[str, object] = {}
        self._bio_mutations: list[dict] = []
        self._bio_config: dict = {
            "engine_mutation_enabled": True,
            "mutation_mode": "random_pool",
            "fixed_engine": "",
            "default_max_lifespan_sec": 150.0,
            "min_viability": 0.08,
            "energy_tolerance": 0.22,
            "viability_gain_rate": 0.015,
            "viability_loss_rate": 0.025,
            "drift_rate": 0.004,
            "engine_pool": [
                "water", "air", "subterranea", "jungle", "glacier", "tibetan_bowls",
                "mycelium", "biorhythm", "botanica", "biolumineszenz", "tectonic",
                "magma", "mechanica", "electronic", "atomic", "aether", "solaris",
                "spacedrone", "cantor_gitter"
            ],
        }
        self._bio_mutations: list[dict] = []
        self._engine_mutation_enabled: bool = True
        self._rng = random.Random()

        self._ensure_pi_modules()

        if not self._load_saved_state():
            self._build_default_patch()
            self._save_state_unlocked()

        self._sync_pi_instances_unlocked()

    def _ensure_pi_modules(self) -> None:
        PI_MODULES_DIR.mkdir(parents=True, exist_ok=True)

        init_py = PI_MODULES_DIR / "__init__.py"
        if not init_py.exists():
            init_py.write_text("", encoding="utf-8")

        hw_shim = PI_MODULES_DIR / "hw_adapter.py"
        if not hw_shim.exists():
            hw_shim.write_text(
                '''"""Hardware-Adapter für synapsPI (MicroPython / EuroPi).

In synapsNeuro wird step() direkt vom Runner aufgerufen.
Auf der synapsPI-Hardware verbindest du Clock-In, CV-In und CV/Gate-Out
mit denselben Methoden setup() und step(dt, clock_tick, cv_in, gate_in).
"""
import time


class SynapsPiHardwareRunner:
    def __init__(self, module_obj, read_clock_fn=None, read_cv_fn=None, write_cv_fn=None, write_gate_fn=None):
        self.mod = module_obj
        self.read_clock_fn = read_clock_fn or (lambda: False)
        self.read_cv_fn = read_cv_fn or (lambda: [0.0, 0.0, 0.0, 0.0])
        self.write_cv_fn = write_cv_fn or (lambda vals: None)
        self.write_gate_fn = write_gate_fn or (lambda active: None)
        self.mod.setup()

    def run_loop(self, hz: float = 50.0):
        period = 1.0 / max(1.0, hz)
        last = time.monotonic()
        while True:
            now = time.monotonic()
            dt = max(0.001, min(0.2, now - last))
            last = now
            clk = bool(self.read_clock_fn())
            cv_in = self.read_cv_fn()
            out = self.mod.step(dt=dt, clock_tick=clk, cv_in=cv_in, gate_in=clk)
            self.write_cv_fn(out.get("cv", [0.0, 0.0, 0.0, 0.0]))
            self.write_gate_fn(bool(out.get("gate", False)))
            sleep_for = period - (time.monotonic() - now)
            if sleep_for > 0:
                time.sleep(sleep_for)
''',
                encoding="utf-8",
            )

        modules = {
            "bio_lfo_bank.py": '''import math
import random


class PiModule:
    def __init__(self, seed: int = 101):
        self.seed = seed
        self.rng = random.Random(seed)
        self.phases = [0.0, 1.2, 2.5, 4.1]

    def setup(self):
        self.rng = random.Random(self.seed)
        self.phases = [self.rng.random() * 6.2831853 for _ in range(4)]

    def step(self, dt: float, clock_tick: bool, cv_in: list[float], gate_in: bool = False) -> dict:
        c0 = float(cv_in[0]) if len(cv_in) > 0 else 0.0
        c1 = float(cv_in[1]) if len(cv_in) > 1 else 0.0
        rates = [
            0.13 + 0.25 * abs(c0),
            0.29 + 0.40 * abs(c1),
            0.07 + 0.15 * (0.5 + 0.5 * c0),
            0.61 + 0.80 * abs(c1),
        ]
        out_cv = []
        for idx, r in enumerate(rates):
            self.phases[idx] = (self.phases[idx] + 2.0 * math.pi * r * dt) % (2.0 * math.pi)
            val = 0.75 * math.sin(self.phases[idx]) + 0.25 * math.sin(self.phases[idx] * 2.0 + idx)
            out_cv.append(round(max(-1.0, min(1.0, val)), 4))

        if clock_tick or gate_in:
            jitter = (self.rng.random() - 0.5) * 0.35
            self.phases[3] = (self.phases[3] + jitter) % (2.0 * math.pi)

        return {"cv": out_cv, "gate": bool(clock_tick)}
''',
            "euclid_bio_gate.py": '''import random


class PiModule:
    def __init__(self, seed: int = 202):
        self.seed = seed
        self.rng = random.Random(seed)
        self.step_pos = 0
        self.pattern = [1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0]

    def setup(self):
        self.rng = random.Random(self.seed)
        self.step_pos = 0
        self._mutate_pattern(0.25)

    def _mutate_pattern(self, prob: float):
        for i in range(len(self.pattern)):
            if self.rng.random() < prob:
                self.pattern[i] = 1 - self.pattern[i]
        if sum(self.pattern) == 0:
            self.pattern[0] = 1

    def step(self, dt: float, clock_tick: bool, cv_in: list[float], gate_in: bool = False) -> dict:
        mut_prob = max(0.02, min(0.65, 0.08 + abs(float(cv_in[0]) if cv_in else 0.0) * 0.4))
        gate_out = False
        if clock_tick:
            self.step_pos = (self.step_pos + 1) % len(self.pattern)
            if self.step_pos == 0:
                self._mutate_pattern(mut_prob)
            gate_out = bool(self.pattern[self.step_pos])

        density = sum(self.pattern) / len(self.pattern)
        pos_norm = (self.step_pos / max(1, len(self.pattern) - 1)) * 2.0 - 1.0
        cv_out = [
            round(pos_norm, 4),
            round(density * 2.0 - 1.0, 4),
            round(1.0 if gate_out else -0.6, 4),
            round((self.rng.random() * 2.0 - 1.0) * density, 4),
        ]
        return {"cv": cv_out, "gate": gate_out}
''',
            "markov_drift_cv.py": '''import random


class PiModule:
    def __init__(self, seed: int = 303):
        self.seed = seed
        self.rng = random.Random(seed)
        self.notes = [-0.5, -0.25, 0.0, 0.25, 0.5, 0.75]
        self.idx = 2
        self.slew = 0.0

    def setup(self):
        self.rng = random.Random(self.seed)
        self.idx = len(self.notes) // 2
        self.slew = self.notes[self.idx]

    def step(self, dt: float, clock_tick: bool, cv_in: list[float], gate_in: bool = False) -> dict:
        drift = float(cv_in[1]) if len(cv_in) > 1 else 0.0
        if clock_tick or gate_in:
            jump = self.rng.choice([-2, -1, 0, 1, 1, 2])
            if abs(drift) > 0.45 and self.rng.random() < 0.4:
                jump = self.rng.choice([-3, 3])
            self.idx = max(0, min(len(self.notes) - 1, self.idx + jump))

        target = self.notes[self.idx]
        alpha = min(1.0, dt * (3.0 + abs(drift) * 6.0))
        self.slew += alpha * (target - self.slew)

        return {
            "cv": [
                round(self.slew, 4),
                round(target, 4),
                round(max(-1.0, min(1.0, self.slew * 1.3 - 0.2)), 4),
                round(self.rng.uniform(-0.8, 0.8) if clock_tick else self.slew * 0.5, 4),
            ],
            "gate": bool(clock_tick and (self.idx % 2 == 0)),
        }
''',
        }

        for fname, content in modules.items():
            fpath = PI_MODULES_DIR / fname
            if not fpath.exists():
                fpath.write_text(content, encoding="utf-8")

    def list_pi_modules(self) -> list[dict]:
        self._ensure_pi_modules()
        items = []
        for f in sorted(PI_MODULES_DIR.glob("*.py")):
            if f.name.startswith("_") or f.name == "hw_adapter.py":
                continue
            items.append({
                "id": f.stem,
                "filename": f.name,
                "path": str(f),
                "label": f.stem.replace("_", " ").title(),
            })
        return items

    def _load_pi_module_instance(self, module_name: str, seed: int):
        clean = (module_name or "bio_lfo_bank").removesuffix(".py")
        fpath = PI_MODULES_DIR / f"{clean}.py"
        if not fpath.exists():
            clean = "bio_lfo_bank"
            fpath = PI_MODULES_DIR / "bio_lfo_bank.py"
        spec = importlib.util.spec_from_file_location(f"synaps_pi_dyn_{clean}_{seed}", str(fpath))
        mod = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(mod)
        inst = mod.PiModule(seed=seed)
        inst.setup()
        return inst

    def _sync_pi_instances_unlocked(self) -> None:
        pi_ids = {nid for nid, n in self.net.nodes.items() if self._is_pi_node(nid)}
        for nid in list(self._pi_instances.keys()):
            if nid not in pi_ids:
                del self._pi_instances[nid]
        for nid in pi_ids:
            mname = self._node_engines.get(nid, "bio_lfo_bank")
            seed = self.net.nodes[nid].cfg.seed
            cur = self._pi_instances.get(nid)
            if cur is None or getattr(cur, "_module_name", None) != mname:
                inst = self._load_pi_module_instance(mname, seed)
                setattr(inst, "_module_name", mname)
                self._pi_instances[nid] = inst

    def _default_engine_for_role(self, role: str, idx: int = 0) -> str:
        r = (role or "").lower()
        if "europi" in r or "synapspi" in r or "pi" in r:
            pi_mods = [m["id"] for m in self.list_pi_modules()] or ["bio_lfo_bank"]
            return pi_mods[idx % len(pi_mods)]
        engines = ["water", "cantor_gitter", "mycelium", "biorhythm", "air", "aether", "spacedrone"]
        return engines[idx % len(engines)]

    def _next_node_id(self, role: str = "synapsESP") -> str:
        r = (role or "").lower()
        prefix = "synapspi" if ("synapspi" in r or "europi" in r or "pi" in r) else "synapsesp"
        while True:
            self._node_counter += 1
            candidate = f"{prefix}_{self._node_counter}"
            if candidate not in self.net.nodes:
                return candidate

    def _init_bio_state(self, nid: str, role: str, generation: int = 1) -> BioState:
        colonies = ["hypha_a", "hypha_b", "spore_bank"]
        return BioState(
            colony=colonies[self._node_counter % len(colonies)],
            generation=generation,
            age_sec=0.0,
            max_lifespan_sec=self._rng.uniform(95.0, 220.0),
            viability=1.0,
            growth_rate=self._rng.uniform(0.02, 0.08),
        )

    def _build_default_patch(self) -> None:
        self.net.add_node(NeuronNode("synapsesp_1", role="synapsESP", config=NodeConfig(units=24, seed=101)))
        self.net.add_node(NeuronNode("synapsesp_2", role="synapsESP", config=NodeConfig(units=24, seed=202)))
        self.net.add_node(NeuronNode("synapspi_1", role="synapsPI", config=NodeConfig(units=16, seed=303)))
        self._node_counter = 3

        self._node_engines["synapsesp_1"] = "water"
        self._node_engines["synapsesp_2"] = "cantor_gitter"
        self._node_engines["synapspi_1"] = "bio_lfo_bank"

        for nid, n in self.net.nodes.items():
            self._bio_states[nid] = self._init_bio_state(nid, n.role, generation=1)

        self.net.add_cable(PatchCable("synapspi_1", "gate", "synapsesp_1", "gate0", gain=1.0, delay_steps=1))
        self.net.add_cable(PatchCable("synapsesp_1", "cv0", "synapsesp_2", "cv0", gain=0.65, delay_steps=2))
        self.net.add_cable(PatchCable("synapsesp_2", "cv1", "synapspi_1", "cv0", gain=0.55, delay_steps=2))
        self.net.add_cable(PatchCable("synapsesp_2", "cv2", "synapsesp_1", "cv1", gain=0.45, delay_steps=3))

        self._modulators = {
            "mod_1": Modulator("mod_1", kind="bio_pulse", target_type="cable_gain", target_ref="1", rate_hz=0.22, depth=0.40),
            "mod_2": Modulator("mod_2", kind="brownian_walk", target_type="cable_delay", target_ref="0", rate_hz=0.35, depth=0.45),
            "mod_3": Modulator("mod_3", kind="sine_drift", target_type="cable_mutate", target_ref="all", rate_hz=0.08, depth=0.25),
        }
        self._mod_counter = 3

    def _is_pi_node(self, node_id: str) -> bool:
        node = self.net.nodes.get(node_id)
        role = (node.role if node else "").lower()
        nid = node_id.lower()
        return "synapspi" in role or "europi" in role or "pi" in role or nid.startswith("synapspi") or nid.startswith("europi")

    def _is_reservoir_node(self, node_id: str) -> bool:
        node = self.net.nodes.get(node_id)
        role = (node.role if node else "").lower()
        return "reservoir" in role or node_id.lower().startswith("reservoir")

    def _pick_ports_for_pair(self, src_id: str, dst_id: str, force_gate: bool = False) -> tuple[str, str]:
        if force_gate and self._is_pi_node(src_id):
            dst_gate = "gate1" if self._rng.random() < 0.35 else "gate0"
            return "gate", dst_gate

        src_ports = ["cv0", "cv1", "cv2", "cv3"]
        if self._is_pi_node(src_id) and self._rng.random() < 0.25:
            src_ports.append("gate")

        src_port = self._rng.choice(src_ports)
        if src_port == "gate":
            dst_port = "gate1" if self._rng.random() < 0.35 else "gate0"
        else:
            dst_port = self._rng.choice(["cv0", "cv1", "cv2", "cv3"])
        return src_port, dst_port

    def _clamp_gain(self, g: float) -> float:
        return round(max(-1.5, min(1.5, float(g))), 3)

    def _clamp_delay(self, d: int) -> int:
        return max(0, min(32, int(d)))

    def _try_append_cable(
        self,
        existing_pairs: set[tuple[str, str, str, str]],
        src_node: str,
        src_port: str,
        dst_node: str,
        dst_port: str,
        gain: float,
        delay_steps: int,
    ) -> bool:
        if src_node == dst_node and src_port == dst_port:
            return False
        if src_node not in self.net.nodes or dst_node not in self.net.nodes:
            return False
        key = (src_node, src_port, dst_node, dst_port)
        if key in existing_pairs:
            return False
        cable = PatchCable(
            src_node=src_node,
            src_port=src_port,
            dst_node=dst_node,
            dst_port=dst_port,
            gain=self._clamp_gain(gain),
            delay_steps=self._clamp_delay(delay_steps),
        )
        if self.net.add_cable(cable):
            existing_pairs.add(key)
            return True
        return False

    def auto_patch(
        self,
        method: str = "random_mesh",
        density: float = 1.0,
        replace_existing: bool = True,
        seed: int | None = None,
    ) -> dict:
        with self._lock:
            node_ids = list(self.net.nodes.keys())
            if len(node_ids) < 2:
                return {"method": method, "added": 0, "total_cables": len(self.net.cables)}

            if seed is not None:
                self._rng = random.Random(int(seed))

            if replace_existing:
                self.net.cables.clear()

            existing_pairs: set[tuple[str, str, str, str]] = {
                (c.src_node, c.src_port, c.dst_node, c.dst_port) for c in self.net.cables
            }

            mult = max(0.25, min(3.0, float(density)))
            pi_nodes = [nid for nid in node_ids if self._is_pi_node(nid)]
            res_nodes = [nid for nid in node_ids if self._is_reservoir_node(nid)]
            esp_nodes = [nid for nid in node_ids if nid not in pi_nodes and nid not in res_nodes]
            targets_pool = esp_nodes + res_nodes if (esp_nodes or res_nodes) else node_ids

            added = 0
            mode = (method or "random_mesh").strip().lower()

            if mode == "gaussian_organic":
                target_count = max(2, int(round(len(node_ids) * 2.2 * mult)))
                attempts = 0
                while added < target_count and attempts < target_count * 8:
                    attempts += 1
                    src = self._rng.choice(pi_nodes + esp_nodes + res_nodes if (pi_nodes or esp_nodes or res_nodes) else node_ids)
                    dst = self._rng.choice(targets_pool if self._rng.random() < 0.8 else node_ids)
                    if src == dst and self._rng.random() < 0.75:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.gauss(0.38, 0.34)
                    delay = int(round(abs(self._rng.gauss(2.8, 2.3)))) + 1
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "pi_hub_star":
                hubs = pi_nodes if pi_nodes else [node_ids[0]]
                for h in hubs:
                    for idx, dst in enumerate(targets_pool):
                        if dst == h:
                            continue
                        if self._try_append_cable(existing_pairs, h, "gate", dst, "gate0", 1.0, 1 + (idx % 2)):
                            added += 1
                        cv_src = f"cv{idx % 4}"
                        cv_dst = f"cv{idx % 4}"
                        gain = self._rng.uniform(0.35, 0.85) * self._rng.choice([-1.0, 1.0, 1.0])
                        if self._try_append_cable(existing_pairs, h, cv_src, dst, cv_dst, gain, 1 + idx % 4):
                            added += 1

                extra_count = max(1, int(round(len(node_ids) * 1.2 * mult)))
                for _ in range(extra_count * 6):
                    if added >= extra_count + (len(hubs) * len(targets_pool) * 2):
                        break
                    src = self._rng.choice(node_ids)
                    dst = self._rng.choice(node_ids)
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.7, 0.7)
                    delay = self._rng.randint(2, 10)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "feedback_ring":
                ring_order = list(node_ids)
                self._rng.shuffle(ring_order)
                for i, src in enumerate(ring_order):
                    dst = ring_order[(i + 1) % len(ring_order)]
                    src_p = f"cv{i % 4}"
                    dst_p = f"cv{(i + 1) % 4}"
                    beta_g = 0.15 + 0.80 * self._rng.betavariate(2.2, 3.0)
                    sign = -1.0 if (self._rng.random() < 0.25) else 1.0
                    delay = self._rng.randint(1, 6)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, sign * beta_g, delay):
                        added += 1

                cross_count = max(1, int(round(len(node_ids) * 1.3 * mult)))
                for _ in range(cross_count * 6):
                    if added >= len(ring_order) + cross_count:
                        break
                    src = self._rng.choice(ring_order)
                    dst = self._rng.choice(ring_order)
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.8, 0.8)
                    delay = self._rng.randint(2, 12)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "sparse_chaotic":
                target_count = max(2, int(round(len(node_ids) * 1.15 * mult)))
                attempts = 0
                while added < target_count and attempts < target_count * 10:
                    attempts += 1
                    src, dst = self._rng.sample(node_ids, 2)
                    src_p, dst_p = self._pick_ports_for_pair(src, dst, force_gate=(self._is_pi_node(src) and self._rng.random() < 0.35))
                    gain = self._rng.triangular(-1.15, 0.15, 1.15)
                    delay = self._rng.randrange(1, 17)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "ring_chain":
                order = list(node_ids)
                n = len(order)
                steps = max(n, int(round(n * 1.4 * mult)))
                for idx in range(steps):
                    src = order[idx % n]
                    dst = order[(idx + 1) % n]
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(0.35, 0.85) * (1.0 if idx % 3 != 2 else -0.65)
                    delay = 1 + (idx % 6)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "star_hub":
                hub = pi_nodes[0] if pi_nodes else node_ids[0]
                count = 0
                limit = max(1, int(round((len(node_ids) - 1) * 1.6 * mult)))
                for idx, dst in enumerate(node_ids):
                    if dst == hub:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(hub, dst)
                    if self._try_append_cable(existing_pairs, hub, src_p, dst, dst_p, self._rng.uniform(0.45, 0.90), 1 + (idx % 4)):
                        added += 1
                        count += 1
                    if count < limit and idx % 2 == 0:
                        r_src_p, r_dst_p = self._pick_ports_for_pair(dst, hub)
                        if self._try_append_cable(existing_pairs, dst, r_src_p, hub, r_dst_p, self._rng.uniform(0.20, 0.55), 2 + (idx % 5)):
                            added += 1
                            count += 1

            elif mode == "bi_reciprocal":
                n = len(node_ids)
                pairs = max(1, int(round((n // 2) * 1.5 * mult)))
                for i in range(0, n - 1, 2):
                    a, b = node_ids[i], node_ids[i + 1]
                    p_ab_s, p_ab_d = self._pick_ports_for_pair(a, b)
                    p_ba_s, p_ba_d = self._pick_ports_for_pair(b, a)
                    g1 = self._rng.uniform(0.35, 0.78)
                    g2 = self._rng.uniform(-0.65, 0.72)
                    if self._try_append_cable(existing_pairs, a, p_ab_s, b, p_ab_d, g1, 1 + (i % 4)):
                        added += 1
                    if added < pairs * 2 and self._try_append_cable(existing_pairs, b, p_ba_s, a, p_ba_d, g2, 2 + (i % 4)):
                        added += 1

            elif mode == "harmonic_tree":
                n = len(node_ids)
                max_edges = max(1, int(round((n - 1) * 1.4 * mult)))
                for i in range(n):
                    if added >= max_edges:
                        break
                    depth = (i + 1).bit_length() - 1
                    scale = max(0.35, 1.0 - 0.16 * depth)
                    for child_idx in (2 * i + 1, 2 * i + 2):
                        if child_idx < n and added < max_edges:
                            src_p, dst_p = self._pick_ports_for_pair(node_ids[i], node_ids[child_idx])
                            gain = self._rng.uniform(0.35, 0.85) * scale
                            delay = 1 + depth + (child_idx % 3)
                            if self._try_append_cable(existing_pairs, node_ids[i], src_p, node_ids[child_idx], dst_p, gain, delay):
                                added += 1

            elif mode == "energy_gradient":
                def _energy_of(nid: str) -> float:
                    nd = self.net.nodes.get(nid)
                    val = getattr(nd, "mean_energy", None)
                    if val is None:
                        val = getattr(nd, "energy", 0.5)
                    try:
                        return float(val)
                    except (TypeError, ValueError):
                        return 0.5
                ranked = sorted(node_ids, key=_energy_of, reverse=True)
                target_count = max(1, int(round((len(ranked) - 1) * 1.4 * mult)))
                for i in range(len(ranked) - 1):
                    if added >= target_count:
                        break
                    src, dst = ranked[i], ranked[i + 1]
                    diff = min(1.0, max(0.2, abs(_energy_of(src) - _energy_of(dst)) + 0.3))
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, 0.65 * diff, 1 + (i % 5)):
                        added += 1

            elif mode == "phase_quadrature":
                n = len(node_ids)
                target_count = max(2, int(round(n * 1.6 * mult)))
                for idx in range(target_count):
                    src = node_ids[idx % n]
                    dst = node_ids[(idx + 2) % n]
                    if src == dst:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.75, 0.75)
                    delay = 2 + (idx % 7)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "fibonacci_graph":
                fib = [1, 2, 3, 5, 8, 13]
                n = len(node_ids)
                target_count = max(2, int(round(n * 1.5 * mult)))
                for idx in range(target_count):
                    step = fib[idx % len(fib)]
                    src = node_ids[idx % n]
                    dst = node_ids[(idx + step) % n]
                    if src == dst:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.80, 0.85)
                    delay = 1 + (step % 9)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "sparse_drift":
                n = len(node_ids)
                stride = max(1, int(round(2.5 / mult)))
                for i in range(0, n, stride):
                    src = node_ids[i]
                    dst = node_ids[(i + 1) % n]
                    if src == dst:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.42, 0.48)
                    delay = self._rng.randint(4, 14)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "cross_matrix":
                n = len(node_ids)
                mid = max(1, n // 2)
                group_a = node_ids[:mid]
                group_b = node_ids[mid:] if mid < n else node_ids[:1]
                target_count = max(2, int(round(n * 1.8 * mult)))
                for idx in range(target_count):
                    if idx % 2 == 0:
                        src = self._rng.choice(group_a)
                        dst = self._rng.choice(group_b)
                    else:
                        src = self._rng.choice(group_b)
                        dst = self._rng.choice(group_a)
                    if src == dst:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.70, 0.70)
                    delay = self._rng.randint(2, 10)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            elif mode == "gate_web":
                n = len(node_ids)
                target_count = max(2, int(round(n * 1.5 * mult)))
                for idx in range(target_count):
                    src = node_ids[idx % n]
                    dst = node_ids[(idx + 1) % n]
                    if src == dst:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst, force_gate=True)
                    gain = self._rng.uniform(0.45, 1.0)
                    delay = 1 + (idx % 4)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            else:
                mode = "random_mesh"
                target_count = max(2, int(round(len(node_ids) * 2.0 * mult)))
                attempts = 0
                while added < target_count and attempts < target_count * 8:
                    attempts += 1
                    src = self._rng.choice(node_ids)
                    dst = self._rng.choice(node_ids)
                    if src == dst and self._rng.random() < 0.7:
                        continue
                    src_p, dst_p = self._pick_ports_for_pair(src, dst)
                    gain = self._rng.uniform(-0.9, 0.9)
                    delay = self._rng.randint(1, 8)
                    if self._try_append_cable(existing_pairs, src, src_p, dst, dst_p, gain, delay):
                        added += 1

            self._save_state_unlocked()
            return {
                "method": mode,
                "added": added,
                "total_cables": len(self.net.cables),
            }

    def add_modulator(
        self,
        kind: str = "bio_pulse",
        target_type: str = "cable_gain",
        target_ref: str = "0",
        rate_hz: float = 0.25,
        depth: float = 0.35,
    ) -> dict:
        with self._lock:
            self._mod_counter += 1
            mid = f"mod_{self._mod_counter}"
            m = Modulator(
                mod_id=mid,
                kind=kind,
                target_type=target_type,
                target_ref=str(target_ref or "0"),
                rate_hz=max(0.01, min(5.0, float(rate_hz))),
                depth=max(0.0, min(1.5, float(depth))),
                enabled=True,
                phase=self._rng.uniform(0.0, 6.2831853),
            )
            self._modulators[mid] = m
            self._save_state_unlocked()
            return {"id": mid}

    def update_modulator(self, mod_id: str, rate_hz=None, depth=None, kind=None, target_type=None, target_ref=None, enabled=None):
        with self._lock:
            mods = getattr(self, "modulators", None)
            if mods is None and hasattr(self, "coord"):
                mods = getattr(self.coord, "modulators", None)
            if not mods:
                return None
            for m in mods:
                mid = m.get("id") if isinstance(m, dict) else getattr(m, "id", None)
                if str(mid) == str(mod_id):
                    if isinstance(m, dict):
                        if rate_hz is not None: m["rate_hz"] = float(rate_hz)
                        if depth is not None: m["depth"] = float(depth)
                        if kind is not None: m["kind"] = str(kind)
                        if target_type is not None: m["target_type"] = str(target_type)
                        if target_ref is not None: m["target_ref"] = str(target_ref)
                        if enabled is not None: m["enabled"] = bool(enabled)
                    else:
                        if rate_hz is not None: setattr(m, "rate_hz", float(rate_hz))
                        if depth is not None: setattr(m, "depth", float(depth))
                        if kind is not None: setattr(m, "kind", str(kind))
                        if target_type is not None: setattr(m, "target_type", str(target_type))
                        if target_ref is not None: setattr(m, "target_ref", str(target_ref))
                        if enabled is not None: setattr(m, "enabled", bool(enabled))
                    return self._serialize_modulators()
            return None

    def toggle_modulator(self, mod_id: str) -> bool:
        with self._lock:
            m = self._modulators.get(mod_id)
            if not m:
                return False
            m.enabled = not m.enabled
            self._save_state_unlocked()
            return True

    def remove_modulator(self, mod_id: str) -> bool:
        with self._lock:
            existed = self._modulators.pop(mod_id, None) is not None
            if existed:
                self._save_state_unlocked()
            return existed

    def _step_modulators_unlocked(self, dt: float) -> None:
        for m in self._modulators.values():
            if not m.enabled:
                m.current_value = 0.0
                continue

            m.phase = (m.phase + 2.0 * math.pi * m.rate_hz * dt) % (2.0 * math.pi)
            if m.kind == "bio_pulse":
                # Organische Doppelwelle mit unregelmäßigem Atem-Anteil
                pulse = 0.5 + 0.5 * math.sin(m.phase)
                breath = 0.5 + 0.5 * math.sin(m.phase * 0.37 + 1.1)
                raw = (pulse ** 1.4) * (0.4 + 0.6 * breath) * 2.0 - 1.0
            elif m.kind == "brownian_walk":
                step_sigma = math.sqrt(max(1e-5, dt * m.rate_hz * 1.8)) * 0.45
                m.walk_val = max(-1.0, min(1.0, m.walk_val + self._rng.gauss(0.0, step_sigma)))
                raw = m.walk_val
            elif m.kind == "step_burst":
                if m.phase < (2.0 * math.pi * m.rate_hz * dt * 1.5):
                    m.step_idx += 1
                    if self._rng.random() < 0.45:
                        raw = self._rng.uniform(-1.0, 1.0)
                        m.walk_val = raw
                    else:
                        raw = ((m.step_idx * 3) % 7) / 3.0 - 1.0
                        m.walk_val = raw
                else:
                    raw = m.walk_val * math.exp(-dt * 1.8)
                    m.walk_val = raw
            else:
                raw = math.sin(m.phase)

            val = max(-1.5, min(1.5, raw * m.depth))
            m.current_value = round(val, 4)
            m.history.append(m.current_value)
            if len(m.history) > 36:
                m.history = m.history[-36:]

            # Auf Ziel anwenden
            if not self.net.cables:
                continue

            if m.target_type == "cable_gain":
                indices = list(range(len(self.net.cables))) if m.target_ref == "all" else [
                    int(m.target_ref) % len(self.net.cables)
                ]
                for idx in indices:
                    c = self.net.cables[idx]
                    c.gain = self._clamp_gain(c.gain + val * 0.08)

            elif m.target_type == "cable_delay":
                indices = list(range(len(self.net.cables))) if m.target_ref == "all" else [
                    int(m.target_ref) % len(self.net.cables)
                ]
                for idx in indices:
                    c = self.net.cables[idx]
                    delta = 1 if val > 0.35 else (-1 if val < -0.35 else 0)
                    c.delay_steps = self._clamp_delay(c.delay_steps + delta)

            elif m.target_type == "cable_mutate":
                if abs(val) > (0.65 * max(0.1, m.depth)) and self._rng.random() < 0.12:
                    c = self._rng.choice(self.net.cables)
                    c.gain = self._clamp_gain(c.gain + self._rng.gauss(0.0, 0.25))
                    if len(self.net.nodes) >= 2 and self._rng.random() < 0.35:
                        node_ids = list(self.net.nodes.keys())
                        c.dst_node = self._rng.choice(node_ids)

            elif m.target_type == "clock_bpm":
                self.clock.bpm = round(max(45.0, min(220.0, self.clock.bpm + val * 0.6)), 1)

    def _get_bio_config_unlocked(self) -> dict:
        cfg = dict(getattr(self, "_bio_config", {}))
        cfg["engine_mutation_enabled"] = bool(cfg.get("engine_mutation_enabled", True))
        return cfg

    def get_bio_config(self) -> dict:
        with self._lock:
            return self._get_bio_config_unlocked()

    def update_bio_config(self, patch: dict) -> dict:
        with self._lock:
            cfg = getattr(self, "_bio_config", None)
            if not isinstance(cfg, dict):
                cfg = {}
                self._bio_config = cfg

            if "engine_mutation_enabled" in patch:
                cfg["engine_mutation_enabled"] = bool(patch["engine_mutation_enabled"])
            if "mutation_mode" in patch and str(patch["mutation_mode"]).strip():
                cfg["mutation_mode"] = str(patch["mutation_mode"]).strip()
            if "fixed_engine" in patch:
                cfg["fixed_engine"] = str(patch["fixed_engine"] or "").strip()
            if "default_max_lifespan_sec" in patch:
                val = round(max(10.0, min(3600.0, float(patch["default_max_lifespan_sec"]))), 1)
                cfg["default_max_lifespan_sec"] = val
                for b in self._bio_states.values():
                    b.max_lifespan_sec = val
            if "min_viability" in patch:
                cfg["min_viability"] = round(max(0.01, min(0.9, float(patch["min_viability"]))), 3)
            if "energy_tolerance" in patch:
                cfg["energy_tolerance"] = round(max(0.02, min(1.0, float(patch["energy_tolerance"]))), 3)
            if "viability_gain_rate" in patch:
                cfg["viability_gain_rate"] = round(max(0.0, min(0.5, float(patch["viability_gain_rate"]))), 4)
            if "viability_loss_rate" in patch:
                cfg["viability_loss_rate"] = round(max(0.0, min(0.5, float(patch["viability_loss_rate"]))), 4)
            if "drift_rate" in patch:
                cfg["drift_rate"] = round(max(0.0, min(0.1, float(patch["drift_rate"]))), 4)
            if "engine_pool" in patch and isinstance(patch["engine_pool"], list):
                cleaned = [str(x).strip() for x in patch["engine_pool"] if str(x).strip()]
                if cleaned:
                    cfg["engine_pool"] = cleaned

            self._save_state_unlocked()
            return dict(cfg)

    def _pick_mutated_engine_unlocked(self, nid: str, old_engine: str) -> str:
        cfg = getattr(self, "_bio_config", {})
        if not bool(cfg.get("engine_mutation_enabled", True)):
            return old_engine
        if self._is_pi_node(nid) or self._is_reservoir_node(nid):
            return old_engine

        mode = str(cfg.get("mutation_mode") or "random_pool")
        fixed = str(cfg.get("fixed_engine") or "").strip()
        if mode == "fixed_engine" and fixed:
            return fixed

        pool = [str(e) for e in (cfg.get("engine_pool") or []) if str(e).strip()]
        if not pool:
            pool = ["water", "air", "subterranea", "jungle", "glacier", "tibetan_bowls", "mycelium", "biorhythm", "aether", "spacedrone"]

        if mode == "cycle":
            idx = (pool.index(old_engine) + 1) % len(pool) if old_engine in pool else 0
            return pool[idx]

        candidates = [e for e in pool if e != old_engine] or pool
        return self._rng.choice(candidates)

    def _step_biology_unlocked(self, dt: float) -> None:
        node_ids = list(self.net.nodes.keys())
        for nid in node_ids:
            node = self.net.nodes.get(nid)
            if not node:
                continue
            bio = self._bio_states.setdefault(nid, self._init_bio_state(nid, node.role))
            bio.age_sec += dt

            cfg = getattr(self, "_bio_config", {})
            tol = float(cfg.get("energy_tolerance", 0.22))
            gain_r = float(cfg.get("viability_gain_rate", 0.015))
            loss_r = float(cfg.get("viability_loss_rate", 0.025))
            drift_r = float(cfg.get("drift_rate", 0.004))
            min_vit = float(cfg.get("min_viability", 0.08))

            # Energie & Lebensfähigkeit
            energy_delta = abs(node.energy - node.cfg.target_energy)
            viability_step = (gain_r if energy_delta < tol else -loss_r) * dt
            bio.viability = max(0.01, min(1.0, bio.viability + viability_step))

            # Subtile Parameter-Drift wie biologisches Wachstum/Anpassung
            if drift_r > 0 and self._rng.random() < (0.04 * dt * 20.0):
                drift = self._rng.gauss(0.0, drift_r * bio.viability)
                node.cfg.target_energy = max(0.08, min(0.85, node.cfg.target_energy + drift))

            # Absterben & frischer Spross (nur wenn mind. 2 Knoten existieren)
            if len(self.net.nodes) >= 2 and (bio.age_sec >= bio.max_lifespan_sec or bio.viability <= min_vit):
                old_role = node.role
                old_engine = self._node_engines.get(nid, self._default_engine_for_role(old_role))
                gen = bio.generation + 1
                reason = "age" if bio.age_sec >= bio.max_lifespan_sec else "viability"
                new_engine = self._pick_mutated_engine_unlocked(nid, old_engine)

                self.net.remove_node(nid)
                self._bio_states.pop(nid, None)
                self._pi_instances.pop(nid, None)

                new_nid = self._next_node_id(role=old_role)
                new_seed = (node.cfg.seed + gen * 17 + self._rng.randint(1, 99)) % 9999
                new_cfg = NodeConfig(
                    units=node.cfg.units,
                    leak=max(0.05, min(0.8, node.cfg.leak + self._rng.uniform(-0.04, 0.04))),
                    plasticity_rate=node.cfg.plasticity_rate,
                    target_energy=max(0.1, min(0.8, node.cfg.target_energy + self._rng.uniform(-0.06, 0.06))),
                    weight_decay=node.cfg.weight_decay,
                    seed=new_seed,
                )
                self.net.add_node(NeuronNode(new_nid, role=old_role, config=new_cfg))
                self._node_engines[new_nid] = new_engine
                self._bio_states[new_nid] = self._init_bio_state(new_nid, old_role, generation=gen)
                self._bio_mutations.insert(0, {
                    "sim_time": round(float(getattr(self.clock, "sim_time", 0.0)), 1),
                    "old_node": nid,
                    "new_node": new_nid,
                    "role": old_role,
                    "generation": gen,
                    "reason": reason,
                    "old_engine": old_engine,
                    "new_engine": new_engine,
                    "changed": new_engine != old_engine,
                })
                self._bio_mutations = self._bio_mutations[:20]
                self._bio_mutations.insert(0, {
                    "sim_time": round(float(getattr(self.clock, "sim_time", 0.0)), 1),
                    "old_node": nid,
                    "new_node": new_nid,
                    "role": old_role,
                    "generation": gen,
                    "reason": reason,
                    "old_engine": old_engine,
                    "new_engine": new_engine,
                    "changed": new_engine != old_engine,
                })
                self._bio_mutations = self._bio_mutations[:15]

                surviving = list(self.net.nodes.keys())
                if len(surviving) >= 2:
                    peer = self._rng.choice([x for x in surviving if x != new_nid])
                    src_p, dst_p = self._pick_ports_for_pair(peer, new_nid)
                    self.net.add_cable(PatchCable(peer, src_p, new_nid, dst_p, gain=self._rng.uniform(0.35, 0.8), delay_steps=self._rng.randint(1, 5)))

                self._sync_pi_instances_unlocked()
                break

    def _step_reservoir_unlocked(self, dt: float) -> None:
        # Reservoir-Mod: glättet eingehende CV-Signale als langsamen Speicher/Puffer und gibt gedämpfte CVs ab
        alpha = max(0.02, min(0.6, 1.0 - pow(0.35, max(0.01, dt) * 6.0)))
        for nid, node in self.net.nodes.items():
            if not self._is_reservoir_node(nid):
                continue
            for i in range(4):
                cin = float(node.cv_in[i]) if i < len(node.cv_in) else 0.0
                target = max(-0.82, min(0.82, cin * 0.85 + (node.energy - 0.5) * 0.35))
                cur = float(node.cv_out[i]) if i < len(node.cv_out) else 0.0
                node.cv_out[i] = round(max(-0.85, min(0.85, cur + (target - cur) * alpha)), 4)
            node.gate_out = 1 if node.energy >= 0.68 else 0

    def _step_pi_modules_unlocked(self, dt: float, clock_tick: bool) -> None:
        self._sync_pi_instances_unlocked()
        for nid, inst in self._pi_instances.items():
            node = self.net.nodes.get(nid)
            if not node:
                continue
            res = inst.step(dt=dt, clock_tick=clock_tick, cv_in=node.cv_in, gate_in=bool(node.gate_out))
            cvs = res.get("cv") or [0.0, 0.0, 0.0, 0.0]
            for i in range(4):
                node.cv_out[i] = max(-1.0, min(1.0, float(cvs[i]) if i < len(cvs) else 0.0))
            node.gate_out = 1 if res.get("gate") else 0

    def _save_state_unlocked(self) -> None:
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            data = {
                "clock": {
                    "bpm": self.clock.bpm,
                    "time_scale": self.clock.time_scale,
                    "sim_time": self.clock.sim_time,
                },
                "node_counter": self._node_counter,
                "mod_counter": self._mod_counter,
                "nodes": [
                    {
                        "id": nid,
                        "role": n.role,
                        "engine": self._node_engines.get(nid, self._default_engine_for_role(n.role)),
                        "units": n.cfg.units,
                        "leak": n.cfg.leak,
                        "plasticity_rate": n.cfg.plasticity_rate,
                        "target_energy": n.cfg.target_energy,
                        "weight_decay": n.cfg.weight_decay,
                        "seed": n.cfg.seed,
                        "bio": {
                            "colony": self._bio_states.get(nid, BioState()).colony,
                            "generation": self._bio_states.get(nid, BioState()).generation,
                            "age_sec": self._bio_states.get(nid, BioState()).age_sec,
                            "max_lifespan_sec": self._bio_states.get(nid, BioState()).max_lifespan_sec,
                            "viability": self._bio_states.get(nid, BioState()).viability,
                        },
                    }
                    for nid, n in self.net.nodes.items()
                ],
                "cables": [
                    {
                        "src_node": c.src_node,
                        "src_port": c.src_port,
                        "dst_node": c.dst_node,
                        "dst_port": c.dst_port,
                        "gain": c.gain,
                        "delay_steps": c.delay_steps,
                    }
                    for c in self.net.cables
                ],
                "modulators": [
                    {
                        "id": m.mod_id,
                        "kind": m.kind,
                        "target_type": m.target_type,
                        "target_ref": m.target_ref,
                        "rate_hz": m.rate_hz,
                        "depth": m.depth,
                        "enabled": m.enabled,
                    }
                    for m in self._modulators.values()
                ],
            }
            tmp = self.state_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
            tmp.replace(self.state_path)
        except Exception as err:
            print(f"[synapsNeuro] Warnung beim Speichern von {self.state_path}: {err}")

    def _load_saved_state(self) -> bool:
        if not self.state_path.exists():
            return False
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            nodes_data = data.get("nodes") or []
            if not nodes_data:
                return False

            clk = data.get("clock") or {}
            if "bpm" in clk:
                self.clock.bpm = max(20.0, min(300.0, float(clk["bpm"])))
            if "time_scale" in clk:
                self.clock.time_scale = max(0.1, min(100.0, float(clk["time_scale"])))
            if "sim_time" in clk:
                self.clock.sim_time = max(0.0, float(clk["sim_time"]))

            self.net.nodes.clear()
            self.net.cables.clear()
            self._node_engines.clear()
            self._bio_states.clear()
            self._modulators.clear()

            for idx, item in enumerate(nodes_data):
                nid = str(item["id"])
                role = str(item.get("role") or "synapsESP")
                cfg = NodeConfig(
                    units=max(8, min(64, int(item.get("units", 24)))),
                    leak=max(0.01, min(1.0, float(item.get("leak", 0.22)))),
                    plasticity_rate=max(0.0, min(0.05, float(item.get("plasticity_rate", 0.0025)))),
                    target_energy=max(0.02, min(0.95, float(item.get("target_energy", 0.32)))),
                    weight_decay=max(0.0, min(0.1, float(item.get("weight_decay", 0.0035)))),
                    seed=int(item.get("seed", 101)),
                )
                self.net.add_node(NeuronNode(nid, role=role, config=cfg))
                self._node_engines[nid] = str(item.get("engine") or self._default_engine_for_role(role, idx))
                bdata = item.get("bio") or {}
                self._bio_states[nid] = BioState(
                    colony=str(bdata.get("colony") or "hypha_a"),
                    generation=int(bdata.get("generation") or 1),
                    age_sec=float(bdata.get("age_sec") or 0.0),
                    max_lifespan_sec=float(bdata.get("max_lifespan_sec") or 150.0),
                    viability=float(bdata.get("viability") or 1.0),
                )

            for c in data.get("cables") or []:
                self.net.add_cable(
                    PatchCable(
                        src_node=str(c["src_node"]),
                        src_port=str(c["src_port"]),
                        dst_node=str(c["dst_node"]),
                        dst_port=str(c["dst_port"]),
                        gain=max(-2.0, min(2.0, float(c.get("gain", 0.6)))),
                        delay_steps=max(0, min(64, int(c.get("delay_steps", 1)))),
                    )
                )

            for m in data.get("modulators") or []:
                mid = str(m["id"])
                self._modulators[mid] = Modulator(
                    mod_id=mid,
                    kind=str(m.get("kind") or "bio_pulse"),
                    target_type=str(m.get("target_type") or "cable_gain"),
                    target_ref=str(m.get("target_ref") or "0"),
                    rate_hz=float(m.get("rate_hz") or 0.25),
                    depth=float(m.get("depth") or 0.35),
                    enabled=bool(m.get("enabled", True)),
                )

            self._node_counter = max(int(data.get("node_counter", len(nodes_data))), len(nodes_data))
            self._mod_counter = max(int(data.get("mod_counter", len(self._modulators))), len(self._modulators))
            return True
        except Exception as err:
            print(f"[synapsNeuro] Warnung beim Laden von {self.state_path}: {err}")
            return False

    def add_nodes(
        self,
        count: int = 1,
        role: str = "synapsESP",
        units: int = 24,
        leak: float = 0.22,
        plasticity_rate: float = 0.0025,
        target_energy: float = 0.32,
        weight_decay: float = 0.0035,
        engine: str | None = None,
        auto_patch: bool = True,
    ) -> list[str]:
        n_count = max(1, min(16, int(count)))
        n_units = max(8, min(64, int(units)))
        clean_role = role.strip() or "synapsESP"
        created: list[str] = []

        with self._lock:
            existing_ids = list(self.net.nodes.keys())
            for idx in range(n_count):
                nid = self._next_node_id(role=clean_role)
                seed = 1000 + self._node_counter * 37 + idx * 13
                cfg = NodeConfig(
                    units=n_units,
                    leak=max(0.01, min(1.0, float(leak))),
                    plasticity_rate=max(0.0, min(0.05, float(plasticity_rate))),
                    target_energy=max(0.02, min(0.95, float(target_energy))),
                    weight_decay=max(0.0, min(0.1, float(weight_decay))),
                    seed=seed,
                )
                self.net.add_node(NeuronNode(nid, role=clean_role, config=cfg))
                self._node_engines[nid] = engine or self._default_engine_for_role(clean_role, idx)
                self._bio_states[nid] = self._init_bio_state(nid, clean_role, generation=1)
                created.append(nid)

                if auto_patch:
                    sources = existing_ids + created[:-1]
                    if sources:
                        src = sources[-1]
                        ch = idx % 3
                        self.net.add_cable(
                            PatchCable(src, f"cv{ch}", nid, f"cv{ch}", gain=0.55, delay_steps=2)
                        )
                        rl = clean_role.lower()
                        if "synapspi" in rl or "europi" in rl or "pi" in rl:
                            self.net.add_cable(
                                PatchCable(nid, "gate", src, "gate0", gain=0.9, delay_steps=1)
                            )
                        else:
                            self.net.add_cable(
                                PatchCable(nid, f"cv{(ch + 1) % 3}", sources[0], "cv2", gain=0.40, delay_steps=3)
                            )

            self._sync_pi_instances_unlocked()
            self._save_state_unlocked()

        return created

    def set_node_engine(self, node_id: str, engine: str) -> bool:
        with self._lock:
            if node_id not in self.net.nodes:
                return False
            self._node_engines[node_id] = (engine or "water").strip()
            self._sync_pi_instances_unlocked()
            self._save_state_unlocked()
            return True

    def remove_node(self, node_id: str) -> bool:
        with self._lock:
            self._node_engines.pop(node_id, None)
            self._bio_states.pop(node_id, None)
            self._pi_instances.pop(node_id, None)
            removed = self.net.remove_node(node_id)
            if removed:
                self._save_state_unlocked()
            return removed

    def toggle_cable(self, index: int) -> bool:
        with self._lock:
            if index < 0 or index >= len(self.net.cables):
                return False
            disabled = getattr(self, "_disabled_cables", None)
            if disabled is None:
                self._disabled_cables = set()
                disabled = self._disabled_cables
            cable = self.net.cables[index]
            key = (cable.src_node, cable.src_port, cable.dst_node, cable.dst_port, index)
            # Speichere disabled anhand des PatchCable-Objekts selbst über id/attribut
            cur = bool(getattr(cable, "_muted", False))
            setattr(cable, "_muted", not cur)
            if not cur:
                cable.last_signal = 0.0
            self._save_state_unlocked()
            return True

    def add_cable(
        self,
        src_node: str,
        src_port: str,
        dst_node: str,
        dst_port: str,
        gain: float = 0.6,
        delay_steps: int = 1,
    ) -> bool:
        with self._lock:
            cable = PatchCable(
                src_node=src_node,
                src_port=src_port,
                dst_node=dst_node,
                dst_port=dst_port,
                gain=max(-2.0, min(2.0, float(gain))),
                delay_steps=max(0, min(64, int(delay_steps))),
            )
            ok = self.net.add_cable(cable)
            if ok:
                self._save_state_unlocked()
            return ok

    def remove_cable(self, index: int) -> bool:
        with self._lock:
            removed = self.net.remove_cable(index)
            if removed:
                self._save_state_unlocked()
            return removed

    def sim_loop(self) -> None:
        period = 1.0 / max(1.0, self.clock.rate_hz)
        while not self._stop_event.is_set():
            t0 = time.monotonic()
            with self._lock:
                clk = self.clock.advance(period)
                cinfo = self.coord.update(clk["sim_time"], clk["dt"], self.net)
            if self._macro_override is not None:
                self.coord.macro_mod = float(self._macro_override)
                cinfo["macro_mod"] = float(self._macro_override)
            self._step_modulators_unlocked(clk["dt"])
            self._step_pi_modules_unlocked(clk["dt"], clk["tick"])
            self._step_reservoir_unlocked(clk["dt"])
            _muted_snapshot = []
            for _c in self.net.cables:
                if getattr(_c, '_muted', False):
                    _muted_snapshot.append((_c, _c.gain))
                    _c.gain = 0.0
            try:
                self.net.propagate_and_step(
                    dt=clk["dt"],
                    clock_tick=clk["tick"],
                    macro_mod=self.coord.macro_mod,
                )
            finally:
                for _c, _g in _muted_snapshot:
                    _c.gain = _g
                    _c.last_signal = 0.0
                self._step_biology_unlocked(clk["dt"])
                cinfo = self.coord.update(clk["sim_time"], clk["dt"], self.net)
                if self._macro_override is not None:
                    self.coord.macro_mod = float(self._macro_override)
                    cinfo["macro_mod"] = float(self._macro_override)
                self._last_coord_info = cinfo
                self.tick_brain_bridge()

                if (clk["sim_time"] - self._last_log_sim_time) >= self.log_interval_sec:
                    self._last_log_sim_time = clk["sim_time"]
                    self.db.log_telemetry(
                        sim_time=clk["sim_time"],
                        phase=cinfo["phase"],
                        mean_energy=cinfo["mean_energy"],
                        payload=self._serialize_nodes(),
                    )

            elapsed = time.monotonic() - t0
            if elapsed < period:
                self._stop_event.wait(period - elapsed)

    def _serialize_nodes(self) -> dict:
        out = {}
        for nid, n in self.net.nodes.items():
            bio = self._bio_states.get(nid, BioState())
            out[nid] = {
                "role": n.role,
                "engine": self._node_engines.get(nid, self._default_engine_for_role(n.role)),
                "units": n.cfg.units,
                "target_energy": round(n.cfg.target_energy, 4),
                "weight_decay": round(n.cfg.weight_decay, 5),
                "energy": round(n.energy, 4),
                "gate_out": n.gate_out,
                "cv_out": [round(x, 4) for x in n.cv_out],
                "cv_in": [round(x, 4) for x in n.cv_in],
                "bio": {
                    "colony": bio.colony,
                    "generation": bio.generation,
                    "age_sec": round(bio.age_sec, 1),
                    "viability": round(bio.viability, 2),
                },
            }
        return out

    def _serialize_cables(self) -> list[dict]:
        return [
            {
                "index": idx,
                "src_node": c.src_node,
                "src_port": c.src_port,
                "dst_node": c.dst_node,
                "dst_port": c.dst_port,
                "gain": round(c.gain, 3),
                "delay_steps": c.delay_steps,
                "enabled": not bool(getattr(c, "_muted", False)),
                "signal": 0.0 if getattr(c, "_muted", False) else round(c.last_signal, 4),
            }
            for idx, c in enumerate(self.net.cables)
        ]

    def _serialize_modulators(self) -> list[dict]:
        return [
            {
                "id": m.mod_id,
                "kind": m.kind,
                "target_type": m.target_type,
                "target_ref": m.target_ref,
                "rate_hz": m.rate_hz,
                "depth": m.depth,
                "enabled": m.enabled,
                "current_value": m.current_value,
                "history": m.history,
            }
            for m in self._modulators.values()
        ]

    def get_status(self) -> dict:
        with self._lock:
            first_node = next(iter(self.net.nodes.values()), None)
            return {
                "sim_time": self.clock.sim_time,
                "step": self.clock.step_count,
                "bpm": self.clock.bpm,
                "time_scale": self.clock.time_scale,
                "target_energy": round(first_node.cfg.target_energy, 4) if first_node else 0.32,
                "weight_decay": round(first_node.cfg.weight_decay, 5) if first_node else 0.0035,
                "phase": self._last_coord_info.get("phase", "ruhig"),
                "macro_mod": self._last_coord_info.get("macro_mod", 0.0),
                "mean_energy": self._last_coord_info.get("mean_energy", 0.0),
                "engine_mutation_enabled": bool(self._get_bio_config_unlocked().get("engine_mutation_enabled", True)),
                "bio_config": self._get_bio_config_unlocked(),
                "bio_mutations": list(getattr(self, "_bio_mutations", [])),
                "nodes": self._serialize_nodes(),
                "cables": self._serialize_cables(),
                "modulators": self._serialize_modulators(),
                "pi_modules": self.list_pi_modules(),
                "brain": self.brain_bridge.get_control_snapshot() if hasattr(self, "brain_bridge") else {},
            }

    def apply_control(
        self,
        bpm: float | None = None,
        time_scale: float | None = None,
        leak: float | None = None,
        plasticity_rate: float | None = None,
        target_energy: float | None = None,
        weight_decay: float | None = None,
    ) -> None:
        with self._lock:
            if bpm is not None:
                self.clock.bpm = max(20.0, min(300.0, float(bpm)))
            if time_scale is not None:
                self.clock.time_scale = max(0.1, min(100.0, float(time_scale)))
            for node in self.net.nodes.values():
                if leak is not None:
                    node.cfg.leak = max(0.01, min(1.0, float(leak)))
                if plasticity_rate is not None:
                    node.cfg.plasticity_rate = max(0.0, min(0.05, float(plasticity_rate)))
                if target_energy is not None:
                    node.cfg.target_energy = max(0.02, min(0.95, float(target_energy)))
                if weight_decay is not None:
                    node.cfg.weight_decay = max(0.0, min(0.1, float(weight_decay)))
            self._save_state_unlocked()

    def trigger_kick(self) -> None:
        with self._lock:
            for node in self.net.nodes.values():
                node.inject_impulse(strength=0.65)


    # --- SYNAPS_BRAIN_BRIDGE_HOOK ---
    def _collect_brain_telemetry(self) -> tuple[dict, list[dict], dict[str, float], dict]:
        node_local: list[dict] = []
        edge_weights: dict[str, float] = {}
        param_values: dict[str, float] = {
            "bpm": float(getattr(self.clock, "bpm", 120.0)),
        }
        rms_acc = 0.0
        peak_val = 0.0
        count = 0

        for nid, node in self.net.nodes.items():
            state_vals = getattr(node, "state", None) or []
            cv_vals = getattr(node, "cv_out", None) or []
            vals = [float(x) for x in list(state_vals) + list(cv_vals)]
            energy = (sum(v * v for v in vals) / len(vals)) ** 0.5 if vals else 0.0
            max_abs = max((abs(v) for v in vals), default=0.0)
            sat = min(1.0, max(0.0, (max_abs - 0.85) / 0.15)) if max_abs > 0.85 else 0.0

            rms_acc += energy
            peak_val = max(peak_val, min(1.0, max_abs))
            count += 1

            node_local.append({
                "node_id": str(nid),
                "out_rms": round(min(1.0, energy), 4),
                "saturation": round(sat, 4),
                "activity": round(min(1.0, energy * 1.5), 4),
            })

            weights = getattr(node, "weights", None) or []
            for r_idx, row in enumerate(weights):
                if isinstance(row, (list, tuple)):
                    for c_idx, w in enumerate(row):
                        edge_weights[f"{nid}:{r_idx}->{c_idx}"] = round(float(w), 4)

        avg_rms = min(1.0, rms_acc / max(1, count))
        audio_out = {
            "rms": round(avg_rms, 4),
            "peak": round(peak_val, 4),
            "clipping": bool(peak_val >= 0.99),
            "spectral_centroid": round(400.0 + avg_rms * 2400.0, 1),
            "spectral_flux": round(min(1.0, abs(avg_rms - getattr(self, "_prev_brain_rms", avg_rms)) * 4.0), 4),
        }
        self._prev_brain_rms = avg_rms
        return audio_out, node_local, edge_weights, param_values

    def tick_brain_bridge(self, interval_sec: float = 0.25) -> None:
        now = time.monotonic()
        if now - self._last_brain_telemetry_ts < interval_sec:
            return
        self._last_brain_telemetry_ts = now

        with self._lock:
            audio_out, node_local, edge_weights, param_values = self._collect_brain_telemetry()
            snap = self.brain_bridge.get_control_snapshot()
            deltas = snap.get("edge_weight_deltas") or {}
            if deltas and snap.get("mode") in {"co-pilot", "autonomous"}:
                for key, delta in deltas.items():
                    if ":" not in key or "->" not in key:
                        continue
                    nid, rest = key.split(":", 1)
                    r_str, c_str = rest.split("->", 1)
                    node = self.net.nodes.get(nid)
                    weights = getattr(node, "weights", None)
                    if weights and r_str.isdigit() and c_str.isdigit():
                        r_i, c_i = int(r_str), int(c_str)
                        if 0 <= r_i < len(weights) and 0 <= c_i < len(weights[r_i]):
                            cur_w = float(weights[r_i][c_i])
                            weights[r_i][c_i] = max(-1.0, min(1.0, cur_w + float(delta)))

        if hasattr(self, "cell_manager"):
            with self._lock:
                self.cell_manager.sync_virtual_nodes(self.net.nodes, node_local)
            node_local = self.cell_manager.collect_node_telemetry()
            if snap.get("mode") in {"co-pilot", "autonomous"}:
                self.cell_manager.dispatch_control({
                    "goal_profile": snap.get("goal_profile"),
                    "mode": snap.get("mode"),
                    "edge_weight_deltas": deltas,
                    "master_gain_trim": snap.get("master_gain_trim", 0.0),
                })
        self.brain_bridge.send_telemetry(audio_out, node_local, edge_weights, param_values)

    def save_snapshot(self, label: str) -> int:
        with self._lock:
            state = {
                "clock": {
                    "sim_time": self.clock.sim_time,
                    "bpm": self.clock.bpm,
                    "phase": self.coord.phase_name,
                },
                "nodes": {
                    nid: {
                        "engine": self._node_engines.get(nid, self._default_engine_for_role(n.role)),
                        "state": [round(v, 5) for v in n.state],
                        "cv_out": [round(v, 5) for v in n.cv_out],
                        "weights": [[round(w, 5) for w in row] for row in n.weights],
                    }
                    for nid, n in self.net.nodes.items()
                },
            }
            return self.db.save_snapshot(self.clock.sim_time, label, state)

    def stop(self) -> None:
        if hasattr(self, "brain_bridge"):
            self.brain_bridge.stop()
        with self._lock:
            self._save_state_unlocked()
        self._stop_event.set()


def main() -> None:
    runner = SynapsSimRunner(
        db_path="/opt/synapsNEURO/synaps_neuro.db",
        state_path="/opt/synapsNEURO/state.json",
        log_interval_sec=2.0,
    )
    worker = threading.Thread(target=runner.sim_loop, daemon=True)
    worker.start()

    app = create_app(runner)
    try:
        uvicorn.run(app, host="0.0.0.0", port=8095, log_level="warning")
    finally:
        runner.stop()


if __name__ == "__main__":
    main()
