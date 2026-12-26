from __future__ import annotations

import json
import socket
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


POLICY_FILE = Path("/opt/synapsNEURO/.brain_policy.json")
LOCKS_FILE = Path("/opt/synapsNEURO/.slot_locks.json")
MODE_FILE = Path("/opt/synapsNEURO/.cable_control_mode")
OVERRIDES_FILE = Path("/opt/synapsNEURO/.slot_overrides.json")
STATUS_FILE = Path("/opt/synapsNEURO/.brain_decision_status.json")


@dataclass
class BrainPolicyConfig:
    control_mode: str = "hybrid"          # "local" | "hybrid" | "brain"
    policy: str = "fallback_guard"        # "fallback_guard" | "energy_arc" | "stereo_corr" | "pool_cycle"
    min_crest_db: float = 6.5
    max_crest_db: float = 18.5
    min_corr_lr: float = 0.15
    recover_corr_lr: float = 0.30
    gain_step_down: float = 0.06
    min_gain: float = 0.25
    confirm_ticks: int = 4
    bundle_cooldown_sec: float = 8.0
    cycle_interval_sec: float = 45.0
    fallback_pool: list[str] = field(
        default_factory=lambda: [
            "solaris.synapsdsp",
            "spacedrone.synapsdsp",
            "botanica.synapsdsp",
            "biorhythm.synapsdsp",
            "subterranea.synapsdsp",
            "boltzmann_wash.synapsdsp",
        ]
    )


class NeuroTensorController:
    def __init__(
        self,
        cfg: BrainPolicyConfig | None = None,
        renderer_host: str = "127.0.0.1",
        renderer_port: int = 18765,
    ) -> None:
        self.cfg = cfg or BrainPolicyConfig()
        self.renderer_addr = (renderer_host, renderer_port)
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self._bad_crest_ticks = 0
        self._bad_corr_ticks = 0
        self._last_bundle_swap: dict[str, float] = {}
        self._last_cycle_swap = -1e9
        self._pool_idx = 0
        self._slot_gains: dict[str, float] = {}
        self.last_decision: dict[str, Any] = {
            "ts": 0.0,
            "mode": self.cfg.control_mode,
            "policy": self.cfg.policy,
            "reason": "init",
            "action": "none",
            "slot_id": None,
            "bundle": None,
            "cooldown_rem": 0.0,
            "bad_crest_ticks": 0,
            "bad_corr_ticks": 0,
            "locked_slots": [],
        }

    def _read_locks(self) -> set[str]:
        locked: set[str] = set()
        if LOCKS_FILE.exists():
            try:
                data = json.loads(LOCKS_FILE.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    locked.update(k for k, v in data.items() if bool(v))
                elif isinstance(data, list):
                    locked.update(str(x) for x in data)
            except Exception:
                pass
        if OVERRIDES_FILE.exists():
            try:
                ov = json.loads(OVERRIDES_FILE.read_text(encoding="utf-8"))
                slots_ov = ov.get("slots") if isinstance(ov, dict) else {}
                if isinstance(slots_ov, dict):
                    for sid, cfg in slots_ov.items():
                        if isinstance(cfg, dict) and cfg.get("brain_lock"):
                            locked.add(str(sid))
            except Exception:
                pass
        return locked

    def sync_config(self) -> tuple[str, str]:
        mode = (self.cfg.control_mode or "hybrid").strip().lower()
        if MODE_FILE.exists():
            try:
                val = MODE_FILE.read_text(encoding="utf-8").strip().lower()
                if val in ("local", "hybrid", "brain"):
                    mode = val
            except Exception:
                pass
        if OVERRIDES_FILE.exists():
            try:
                ov = json.loads(OVERRIDES_FILE.read_text(encoding="utf-8"))
                val = str(ov.get("cable_control_mode", "")).strip().lower()
                if val in ("local", "hybrid", "brain"):
                    mode = val
            except Exception:
                pass

        policy = (self.cfg.policy or "fallback_guard").strip().lower()
        if POLICY_FILE.exists():
            try:
                p = json.loads(POLICY_FILE.read_text(encoding="utf-8"))
                pval = str(p.get("policy", "")).strip().lower()
                if pval in ("fallback_guard", "energy_arc", "stereo_corr", "pool_cycle"):
                    policy = pval
                if isinstance(p.get("fallback_pool"), list) and p["fallback_pool"]:
                    self.cfg.fallback_pool = [str(x) for x in p["fallback_pool"] if str(x).endswith(".synapsdsp")]
                if "bundle_cooldown_sec" in p:
                    self.cfg.bundle_cooldown_sec = max(2.0, float(p["bundle_cooldown_sec"]))
                if "cycle_interval_sec" in p:
                    self.cfg.cycle_interval_sec = max(10.0, float(p["cycle_interval_sec"]))
            except Exception:
                pass

        self.cfg.control_mode = mode
        self.cfg.policy = policy
        return mode, policy

    def _send_cmd(self, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._sock.sendto(data, self.renderer_addr)

    def _next_bundle(self, current: str | None, prefer_sub: bool = False) -> str:
        pool = list(self.cfg.fallback_pool)
        if prefer_sub:
            subs = [b for b in pool if "sub" in b or "drone" in b]
            if subs:
                pool = subs
        for _ in range(len(pool)):
            candidate = pool[self._pool_idx % len(pool)]
            self._pool_idx += 1
            if candidate != current:
                return candidate
        return pool[0]


    _BANNED_BUNDLES = {"reso_bleep.synapsdsp", "formant_choir_dub.synapsdsp", "bessel_caustic.synapsdsp"}

    def _safe_next_bundle(self, current: str | None, prefer_sub: bool = False) -> str:
        for _ in range(16):
            cand = self._next_bundle(current, prefer_sub=prefer_sub) if "prefer_sub" in self._next_bundle.__code__.co_varnames else self._next_bundle(current)
            if cand and cand not in self._BANNED_BUNDLES:
                return cand
        return "botanica.synapsdsp"

    def _write_status(self, locked: set[str], now: float) -> None:
        rem = 0.0
        if self._last_bundle_swap:
            newest = max(self._last_bundle_swap.values())
            rem = max(0.0, round(self.cfg.bundle_cooldown_sec - (now - newest), 1))
        payload = {
            **self.last_decision,
            "cooldown_rem": rem,
            "bad_crest_ticks": self._bad_crest_ticks,
            "bad_corr_ticks": self._bad_corr_ticks,
            "locked_slots": sorted(locked),
        }
        try:
            tmp = STATUS_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload), encoding="utf-8")
            tmp.replace(STATUS_FILE)
        except Exception:
            pass

    def evaluate_frame(self, frame: dict[str, Any]) -> list[dict[str, Any]]:
        mode, policy = self.sync_config()
        locked = self._read_locks()
        now = time.monotonic()

        if mode == "local":
            self.last_decision = {
                "ts": time.time(),
                "mode": mode,
                "policy": policy,
                "reason": "cable_control_mode=local (keine Eingriffe)",
                "action": "skip",
                "slot_id": None,
                "bundle": None,
            }
            self._write_status(locked, now)
            return []

        master = frame.get("master") or {}
        slots = frame.get("slots") or []
        clips = int(master.get("clips", 0) or 0)
        crest_db = float(master.get("crest_db", 12.0) or 12.0)
        corr_lr = float(master.get("corr_lr", 1.0) or 1.0)

        commands: list[dict[str, Any]] = []
        reason = "nominal (innerhalb Schwellen)"
        action = "hold"
        target_slot = None
        target_bundle = None

        # 1) Crest / Clip -> Gain-Trim
        if clips > 0 or crest_db < self.cfg.min_crest_db:
            self._bad_crest_ticks += 1
        elif crest_db > self.cfg.max_crest_db:
            self._bad_crest_ticks = max(0, self._bad_crest_ticks - 1)
        else:
            self._bad_crest_ticks = 0

        if self._bad_crest_ticks >= self.cfg.confirm_ticks:
            for slot in slots:
                sid = str(slot.get("slot_id", ""))
                if not sid or sid in locked:
                    continue
                cur_gain = float(slot.get("gain", self._slot_gains.get(sid, 0.35)))
                new_gain = max(self.cfg.min_gain, round(cur_gain - self.cfg.gain_step_down, 3))
                if abs(new_gain - cur_gain) >= 0.01:
                    self._slot_gains[sid] = new_gain
                    cmd = {
                        "cmd": "set_mixer",
                        "slot_id": sid,
                        "mute": bool(slot.get("muted", slot.get("mute", False))),
                        "solo": False,
                        "gain": new_gain,
                        "send_sat": max(0.0, float(slot.get("send_sat", 0.1)) * 0.85),
                        "send_space": float(slot.get("send_space", 0.2)),
                    }
                    commands.append(cmd)
                    self._send_cmd(cmd)
            self._bad_crest_ticks = 0
            reason = f"crest_db={crest_db:.1f} / clips={clips} -> Gain gedrosselt"
            action = "set_mixer"

        # 2) Korrelation -> Space-Send drosseln
        if corr_lr < self.cfg.min_corr_lr:
            self._bad_corr_ticks += 1
        elif corr_lr > self.cfg.recover_corr_lr:
            self._bad_corr_ticks = 0

        if self._bad_corr_ticks >= self.cfg.confirm_ticks:
            for slot in slots:
                sid = str(slot.get("slot_id", ""))
                if not sid or sid in locked:
                    continue
                send_space = max(0.0, round(float(slot.get("send_space", 0.2)) * 0.6, 3))
                cmd = {
                    "cmd": "set_mixer",
                    "slot_id": sid,
                    "mute": bool(slot.get("muted", slot.get("mute", False))),
                    "solo": False,
                    "gain": float(slot.get("gain", self._slot_gains.get(sid, 0.35))),
                    "send_sat": float(slot.get("send_sat", 0.1)),
                    "send_space": send_space,
                }
                commands.append(cmd)
                self._send_cmd(cmd)
            self._bad_corr_ticks = 0
            reason = f"corr_lr={corr_lr:.2f} < {self.cfg.min_corr_lr} -> Space reduziert"
            action = "set_mixer"

        # 3) Modulwechsel nur im "brain"-Modus
        if mode in ("brain", "hybrid"):
            # A) Fallback-Reparatur gilt in allen Policies
            for slot in slots:
                sid = str(slot.get("slot_id", ""))
                if not sid or sid in locked:
                    continue
                dsp_loaded = bool(slot.get("dsp_loaded", True))
                last_swap = self._last_bundle_swap.get(sid, 0.0)
                if not dsp_loaded and (now - last_swap) >= self.cfg.bundle_cooldown_sec:
                    bundle = self._safe_next_bundle(slot.get("bundle"))
                    cmd = {"cmd": "load_bundle", "slot_id": sid, "bundle": bundle}
                    commands.append(cmd)
                    self._send_cmd(cmd)
                    self._last_bundle_swap[sid] = now
                    reason = f"{sid}: dsp_loaded=false -> Fallback-Swap auf {bundle}"
                    action = "load_bundle"
                    target_slot, target_bundle = sid, bundle
                    break

            # B) Policy-spezifische proaktive Wechsel
            if action == "hold" and policy == "pool_cycle":
                if (now - self._last_cycle_swap) >= self.cfg.cycle_interval_sec:
                    candidates = [s for s in slots if str(s.get("slot_id", "")) not in locked]
                    if candidates:
                        s = candidates[self._pool_idx % len(candidates)]
                        sid = str(s.get("slot_id", ""))
                        if (now - self._last_bundle_swap.get(sid, 0.0)) >= self.cfg.bundle_cooldown_sec:
                            active_others = {
                                str(other.get("bundle") or "")
                                for other in slots
                                if str(other.get("slot_id", "")) != sid and other.get("bundle")
                            }
                            bundle = self._safe_next_bundle(s.get("bundle"))
                            for _ in range(len(self.cfg.fallback_pool or [])):
                                if bundle not in active_others:
                                    break
                                bundle = self._safe_next_bundle(bundle)
                            cmd = {"cmd": "load_bundle", "slot_id": sid, "bundle": bundle}
                            commands.append(cmd)
                            self._send_cmd(cmd)
                            self._last_bundle_swap[sid] = now
                            self._last_cycle_swap = now
                            self._pool_idx = (self._pool_idx + 1) % len(candidates)
                            reason = f"pool_cycle ({self.cfg.cycle_interval_sec:.0f}s) -> {sid}: {bundle}"
                            print(f"[neuro_ctrl] {reason}", flush=True)
                            action = "load_bundle"
                            target_slot, target_bundle = sid, bundle
            elif action == "hold" and policy == "energy_arc" and crest_db > 16.5:
                candidates = [s for s in slots if str(s.get("slot_id", "")) not in locked and str(s.get("slot_id", "")) != "s2"]
                if candidates:
                    s = candidates[0]
                    sid = str(s.get("slot_id", ""))
                    if (now - self._last_bundle_swap.get(sid, 0.0)) >= self.cfg.bundle_cooldown_sec:
                        bundle = self._safe_next_bundle(s.get("bundle"), prefer_sub=True)
                        cmd = {"cmd": "load_bundle", "slot_id": sid, "bundle": bundle}
                        commands.append(cmd)
                        self._send_cmd(cmd)
                        self._last_bundle_swap[sid] = now
                        reason = f"energy_arc (crest={crest_db:.1f}dB) -> {sid}: {bundle}"
                        action = "load_bundle"
                        target_slot, target_bundle = sid, bundle
            elif action == "hold" and policy == "stereo_corr" and corr_lr < 0.25:
                candidates = [s for s in slots if str(s.get("slot_id", "")) not in locked and str(s.get("slot_id", "")) != "s2"]
                if candidates:
                    s = candidates[-1]
                    sid = str(s.get("slot_id", ""))
                    if (now - self._last_bundle_swap.get(sid, 0.0)) >= self.cfg.bundle_cooldown_sec:
                        bundle = self._safe_next_bundle(s.get("bundle"))
                        cmd = {"cmd": "load_bundle", "slot_id": sid, "bundle": bundle}
                        commands.append(cmd)
                        self._send_cmd(cmd)
                        self._last_bundle_swap[sid] = now
                        reason = f"stereo_corr (corr={corr_lr:.2f}) -> {sid}: {bundle}"
                        action = "load_bundle"
                        target_slot, target_bundle = sid, bundle

        self.last_decision = {
            "ts": time.time(),
            "mode": mode,
            "policy": policy,
            "reason": reason,
            "action": action,
            "slot_id": target_slot,
            "bundle": target_bundle,
        }
        self._write_status(locked, now)
        return commands

    def close(self) -> None:
        self._sock.close()
