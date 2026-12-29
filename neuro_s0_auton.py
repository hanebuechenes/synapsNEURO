#!/usr/bin/env python3
"""Autonomous organic S0 modulator for synapsNEURO with BRAINDB outbox writeback."""

from __future__ import annotations

import argparse, fcntl, hashlib, json, math, os, random, signal, socket, struct, time
from pathlib import Path
from typing import Any

NEURO_DIR = Path(os.environ.get("SYNAPS_NEURO_DIR", "/opt/synapsNEURO"))
LAST_SLOT_PATH = NEURO_DIR / ".last_slot_s0.json"
OVERRIDES_PATH = NEURO_DIR / ".slot_overrides.json"
LOCKS_PATH = NEURO_DIR / ".slot_locks.json"
CONTROL_STATE_PATH = NEURO_DIR / "storage" / "s0_auton_state.json"
OUTBOX_PATH = NEURO_DIR / "storage" / "telemetry_outbox.jsonl"
OUTBOX_LOCK_PATH = NEURO_DIR / "storage" / ".outbox.lock"
SHM_V2_PATH = Path("/dev/shm/synaps_neuro_pcm_v2")

UDP_HOST = os.environ.get("SYNAPS_V2_UDP_HOST", "127.0.0.1")
UDP_PORT = int(os.environ.get("SYNAPS_V2_UDP_PORT", "18765"))
SOURCE_HOST = os.environ.get("SYNAPS_SOURCE_HOST", socket.gethostname())

DEFAULT_BOUNDS: dict[str, tuple[float, float, float]] = {
    "base_hz": (32.0, 140.0, 1.5),
    "bubble_density": (0.05, 0.85, 0.03),
    "level": (0.15, 0.90, 0.03),
    "morph": (0.05, 0.95, 0.04),
    "rate": (0.05, 0.85, 0.03),
    "space": (0.10, 0.95, 0.04),
    "timbre": (0.05, 0.95, 0.04),
}

STOP = False

def _sig(_n: int, _f: Any) -> None:
    global STOP
    STOP = True

def load_json(p: Path, default: Any) -> Any:
    try:
        return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else default
    except Exception:
        return default

def save_atomic(p: Path, obj: Any) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, indent=2, sort_keys=True), encoding="utf-8")
    os.replace(tmp, p)

def file_sha(p: Path) -> str:
    try:
        if not p.exists():
            return "unknown"
        h = hashlib.sha256()
        if p.is_dir():
            candidates = sorted(
                [x for x in p.rglob("*") if x.is_file() and x.name in ("manifest.json",) or x.suffix == ".so"]
            )
            if not candidates:
                candidates = sorted([x for x in p.rglob("*") if x.is_file()])[:8]
            for fp in candidates:
                h.update(str(fp.relative_to(p)).encode("utf-8"))
                with fp.open("rb") as f:
                    for ch in iter(lambda: f.read(65536), b""):
                        h.update(ch)
            return h.hexdigest()[:16]
        with p.open("rb") as f:
            for ch in iter(lambda: f.read(65536), b""):
                h.update(ch)
        return h.hexdigest()[:16]
    except Exception:
        return "unknown"


PRIORS_PATH = NEURO_DIR / "storage" / "s0_brain_priors.json"


def read_prior_bias(bundle: str, seed: int) -> tuple[float, float]:
    priors = load_json(PRIORS_PATH, [])
    if not isinstance(priors, list):
        return 0.0, 1.0
    match = None
    for item in priors:
        if not isinstance(item, dict):
            continue
        if item.get("bundle") == bundle and int(item.get("seed", -1)) == seed:
            match = item
            break
        if match is None and item.get("bundle") == bundle:
            match = item
    if not match:
        return 0.0, 1.0
    avg_r = float(match.get("avg_reward", 0.0) or 0.0)
    bias = round((avg_r - 0.5) * 0.2, 4)
    explore_scale = max(0.65, min(1.35, 1.15 - avg_r * 0.5))
    return bias, round(explore_scale, 3)

def read_shm_v2() -> dict[str, float]:
    out = {"rms": 0.0, "peak": 0.0, "crest_db": 0.0, "dc_offset": 0.0, "clip_ratio": 0.0, "nan_inf_count": 0.0}
    try:
        if not SHM_V2_PATH.is_file():
            return out
        raw = SHM_V2_PATH.read_bytes()
        body = raw[64:] if len(raw) > 4096 else raw
        n = len(body) // 4
        if n < 64:
            return out
        win = body[-(min(n, 16384) * 4):]
        vals = struct.unpack(f"<{len(win)//4}f", win)
        nan_inf = clipped = valid = 0
        peak = s_sq = s_sum = 0.0
        for x in vals:
            if not math.isfinite(x):
                nan_inf += 1
                continue
            valid += 1
            ax = abs(x)
            if ax > peak: peak = ax
            if ax >= 0.995: clipped += 1
            s_sum += x
            s_sq += x * x
        if valid:
            rms = math.sqrt(s_sq / valid)
            dc = abs(s_sum / valid)
            crest = 20.0 * math.log10(max(peak, 1e-7) / max(rms, 1e-7))
            out.update({"rms": round(rms, 5), "peak": round(peak, 5), "crest_db": round(max(0.0, min(48.0, crest)), 2),
                        "dc_offset": round(dc, 5), "clip_ratio": round(clipped / valid, 6), "nan_inf_count": float(nan_inf)})
    except Exception:
        pass
    return out

def read_locks() -> set[str]:
    locks: set[str] = set()
    for d in (load_json(LOCKS_PATH, {}), load_json(OVERRIDES_PATH, {})):
        if not isinstance(d, dict): continue
        s0 = d.get("s0") or (d.get("slots") or {}).get("s0") or {}
        if isinstance(s0, list): locks.update(str(k) for k in s0)
        elif isinstance(s0, dict):
            for k in (s0.get("locked_params") or s0.get("locks") or []):
                locks.add(str(k))
    return locks

# SYNAPS_UDP_MANIFEST_FILTER_V1
_MANIFEST_KEY_CACHE: dict[str, tuple[float, set[str]]] = {}

def _active_manifest_keys_for_udp() -> set[str]:
    bundle_path = ""
    try:
        if CONTROL_STATE_PATH.is_file():
            st = json.loads(CONTROL_STATE_PATH.read_text(encoding="utf-8"))
            if isinstance(st, dict):
                bundle_path = str(st.get("bundle") or "").strip()
    except Exception:
        bundle_path = ""
    if not bundle_path and LAST_SLOT_PATH.is_file():
        try:
            ls = json.loads(LAST_SLOT_PATH.read_text(encoding="utf-8"))
            if isinstance(ls, dict):
                bundle_path = str(ls.get("bundle") or "").strip()
        except Exception:
            bundle_path = ""
    if not bundle_path:
        return set()

    bp = Path(bundle_path)
    candidates = [
        bp / "manifest.json" if bp.is_dir() else bp.with_suffix(".json"),
        bp.parent / f"{bp.stem}.manifest.json",
    ]
    manifest_file = next((c for c in candidates if c.is_file()), None)
    if manifest_file is None:
        return set()

    try:
        mtime = manifest_file.stat().st_mtime
    except Exception:
        mtime = 0.0

    cached = _MANIFEST_KEY_CACHE.get(bundle_path)
    if cached and cached[0] == mtime:
        return cached[1]

    keys: set[str] = set()
    try:
        data = json.loads(manifest_file.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            for sec in ("params", "parameters", "defaults", "controls"):
                raw = data.get(sec)
                if isinstance(raw, dict) and raw:
                    keys = {str(k) for k in raw.keys() if k}
                    break
                if isinstance(raw, list) and raw:
                    for it in raw:
                        if isinstance(it, dict):
                            k = it.get("id") or it.get("key") or it.get("name")
                            if k:
                                keys.add(str(k))
                        elif isinstance(it, str) and it:
                            keys.add(it)
                    if keys:
                        break
    except Exception:
        keys = set()

    _MANIFEST_KEY_CACHE[bundle_path] = (mtime, keys)
    return keys


def _manifest_bounds_for_bundle(bundle_path: str) -> dict[str, tuple[float, float, float]]:
    bounds: dict[str, tuple[float, float, float]] = {}
    if not bundle_path:
        return bounds
    bp = Path(bundle_path)
    mf = bp / "manifest.json" if bp.is_dir() else bp.with_suffix(".json")
    if not mf.is_file():
        return bounds
    try:
        md = json.loads(mf.read_text(encoding="utf-8"))
    except Exception:
        return bounds
    raw = md.get("params")
    items = []
    if isinstance(raw, list):
        for it in raw:
            if isinstance(it, dict):
                pid = str(it.get("id") or it.get("name") or "").strip()
                if pid:
                    items.append((pid, it))
    elif isinstance(raw, dict):
        for k, v in raw.items():
            pid = str(k).strip()
            if pid:
                items.append((pid, v if isinstance(v, dict) else {}))
    for pid, spec in items:
        lo_raw = spec.get("min", spec.get("lo", 0.0))
        hi_raw = spec.get("max", spec.get("hi", 1.0))
        try:
            lo = float(lo_raw)
            hi = float(hi_raw)
        except Exception:
            lo, hi = 0.0, 1.0
        if hi <= lo:
            lo, hi = 0.0, 1.0
        step_raw = spec.get("step")
        try:
            step = float(step_raw) if step_raw is not None else max((hi - lo) * 0.05, 1e-4)
        except Exception:
            step = max((hi - lo) * 0.05, 1e-4)
        if step <= 0:
            step = max((hi - lo) * 0.05, 1e-4)
        bounds[pid] = (lo, hi, step)
    return bounds
# /SYNAPS_MANIFEST_BOUNDS_V1

def send_udp(sock: socket.socket, obj: dict[str, Any], dry: bool) -> None:
    if dry:
        return
    payload = obj
    if isinstance(obj, dict):
        allowed = _active_manifest_keys_for_udp()
        if allowed:
            payload = dict(obj)
            # Parameter-Mappings filtern, falls vorhanden
            for field in ("params", "param_values", "values"):
                if isinstance(payload.get(field), dict):
                    filtered = {k: v for k, v in payload[field].items() if str(k) in allowed}
                    if filtered:
                        payload[field] = filtered
            # Einzelne set_param-Nachrichten droppen, wenn Key nicht im Manifest liegt
            msg_type = str(payload.get("type") or payload.get("cmd") or payload.get("op") or "")
            pname = str(payload.get("param_id") or payload.get("name") or payload.get("param") or payload.get("key") or "").strip()
            if pname and ("param" in msg_type or "param_id" in payload):
                if pname not in allowed:
                    return
    sock.sendto((json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8"), (UDP_HOST, UDP_PORT))
# /SYNAPS_UDP_MANIFEST_FILTER_V1

def append_outbox(ep: dict[str, Any]) -> None:
    OUTBOX_LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    rec = {"ts": int(time.time()), "source_host": SOURCE_HOST, "mode": "neuro_s0_auton",
           "kernel_build_tag": "synapsneuro-s0-auton-v1", "events": [ep]}
    with OUTBOX_LOCK_PATH.open("a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        try:
            with OUTBOX_PATH.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
        finally:
            fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)

def score_ep(m: dict[str, float], novelty: float) -> tuple[bool, float, str | None]:
    nan_inf = int(m.get("nan_inf_count", 0))
    clip = float(m.get("clip_ratio", 0.0))
    dc = float(m.get("dc_offset", 0.0))
    rms = float(m.get("rms", 0.0))
    if nan_inf > 0 or clip > 0.02 or dc > 0.20:
        return False, 0.0, f"guardrail:nan={nan_inf},clip={clip:.4f},dc={dc:.3f}"
    rms_ok = 1.0 - min(1.0, abs(rms - 0.14) / 0.14) if rms > 0 else 0.35
    return True, round(0.55 * rms_ok + 0.45 * max(0.0, min(1.0, novelty)), 4), None

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tick-sec", type=float, default=1.0)
    ap.add_argument("--episode-sec", type=float, default=8.0)
    ap.add_argument("--depth", type=float, default=0.65)
    ap.add_argument("--seed", type=int, default=4201)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--once", action="store_true")
    args = ap.parse_args()

    signal.signal(signal.SIGTERM, _sig)
    signal.signal(signal.SIGINT, _sig)

    rng = random.Random(args.seed)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    slot = load_json(LAST_SLOT_PATH, {})
    bundle = str(slot.get("bundle") or "")
    bsha = file_sha(Path(bundle)) if bundle else "none"
    base = {str(k): float(v) for k, v in (slot.get("params") or {}).items() if isinstance(v, (int, float))}
    cur = dict(base)
    healthy_params = dict(base)
    ou = {k: 0.0 for k in DEFAULT_BOUNDS}
    phase = nov_sum = 0.0
    ep_start = time.monotonic()
    ticks = ep_id = 0
    last_r = 0.0
    last_guard = None

    # SYNAPS_S0_AUTON_LIVE_RELOAD_V1
    def _normalize_bundle_path(val: str) -> str:
        raw = str(val or "").strip()
        if not raw:
            return ""
        p = Path(raw)
        if not p.is_absolute():
            name = raw if raw.endswith(".synapsdsp") else f"{raw}.synapsdsp"
            p = Path("/opt/synapsDSP/modules") / name
        return str(p)

    def _read_desired_s0_slot() -> dict[str, Any]:
        slot_data = load_json(LAST_SLOT_PATH, {})
        if not isinstance(slot_data, dict):
            slot_data = {}
        ov_data = load_json(OVERRIDES_PATH, {})
        ov_bundle = ""
        ov_params: dict[str, Any] = {}
        if isinstance(ov_data, dict):
            slots_obj = ov_data.get("slots")
            if isinstance(slots_obj, dict) and isinstance(slots_obj.get("s0"), dict):
                s0_ov = slots_obj["s0"]
                ov_bundle = _normalize_bundle_path(str(s0_ov.get("bundle") or ""))
                if isinstance(s0_ov.get("params"), dict):
                    ov_params = s0_ov["params"]
        last_bundle = _normalize_bundle_path(str(slot_data.get("bundle") or ""))
        chosen_bundle = ov_bundle or last_bundle
        out = dict(slot_data)
        if chosen_bundle:
            out["bundle"] = chosen_bundle
        if ov_params:
            out["params"] = ov_params
        return out
    # /SYNAPS_S0_AUTON_LIVE_RELOAD_V1
    # SYNAPS_S0_AUTON_LOCK_SYNC_V1
    def _read_merged_locks() -> set[str]:
        merged: set[str] = set()
        lock_data = load_json(LOCKS_PATH, {})
        if isinstance(lock_data, dict):
            raw_list = lock_data.get("locked_params")
            if isinstance(raw_list, list):
                merged.update(str(k) for k in raw_list if k)
            slots_obj = lock_data.get("slots")
            if isinstance(slots_obj, dict) and isinstance(slots_obj.get("s0"), dict):
                s0_locks = slots_obj["s0"].get("locked_params")
                if isinstance(s0_locks, list):
                    merged.update(str(k) for k in s0_locks if k)
        ctrl_data = load_json(CONTROL_STATE_PATH, {})
        if isinstance(ctrl_data, dict) and isinstance(ctrl_data.get("locked_params"), list):
            merged.update(str(k) for k in ctrl_data["locked_params"] if k)
        return merged

    def _sync_last_slot_atomic(bundle_path: str, params_map: dict[str, Any]) -> None:
        if not bundle_path:
            return
        payload = {
            "bundle": bundle_path,
            "params": {k: round(float(v), 4) for k, v in (params_map or {}).items() if isinstance(v, (int, float))},
            "synced_at": int(time.time()),
        }
        tmp = LAST_SLOT_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, LAST_SLOT_PATH)
    # /SYNAPS_S0_AUTON_LOCK_SYNC_V1
    # SYNAPS_MANIFEST_KEYS_V1

    def _read_manifest_param_keys(bundle_path: str) -> list[str]:
        if not bundle_path:
            return []
        bp = Path(bundle_path)
        candidates = [
            bp / "manifest.json" if bp.is_dir() else bp.with_suffix(".json"),
            bp.parent / f"{bp.stem}.manifest.json",
        ]
        for cand in candidates:
            if not cand.is_file():
                continue
            try:
                data = json.loads(cand.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(data, dict):
                continue
            for section in ("params", "parameters", "defaults", "controls"):
                raw = data.get(section)
                if isinstance(raw, dict) and raw:
                    return [str(k) for k in raw.keys() if k]
                if isinstance(raw, list) and raw:
                    keys = []
                    for item in raw:
                        if isinstance(item, dict):
                            k = item.get("id") or item.get("key") or item.get("name")
                            if k:
                                keys.append(str(k))
                        elif isinstance(item, str) and item:
                            keys.append(item)
                    if keys:
                        return keys
        return []
    # /SYNAPS_MANIFEST_KEYS_V1
    while not STOP:
        desired_slot = _read_desired_s0_slot()
        merged_locks = _read_merged_locks()
        locks = merged_locks
        desired_bundle = str(desired_slot.get("bundle") or "").strip()
        if desired_bundle and desired_bundle != bundle:
            bundle = desired_bundle
            bsha = file_sha(Path(bundle)) if Path(bundle).is_file() else "none"
            base = {
                str(k): float(v)
                for k, v in (desired_slot.get("params") or {}).items()
                if isinstance(v, (int, float))
            }
            bundle_params = {}
            bpath = Path(bundle)
            for cand in (bpath.with_suffix(".json"), bpath / "manifest.json"):
                if cand.is_file():
                    try:
                        import json as _j
                        meta = _j.loads(cand.read_text(encoding="utf-8"))
                        raw_p = meta.get("params") or meta.get("defaults") or {}
                        if isinstance(raw_p, dict):
                            for k, v in raw_p.items():
                                if isinstance(v, (int, float)):
                                    bundle_params[str(k)] = float(v)
                                elif isinstance(v, dict) and isinstance(v.get("default"), (int, float)):
                                    bundle_params[str(k)] = float(v["default"])
                        if bundle_params:
                            break
                    except Exception:
                        pass
            next_params = bundle_params or base or {k: float(v[2]) for k, v in DEFAULT_BOUNDS.items()}
            base = dict(next_params)
            cur = dict(next_params)
            healthy_params = dict(next_params)
            ou = {k: 0.0 for k in DEFAULT_BOUNDS}
            ep_id = 0
            ticks = 0
            manifest_keys = _read_manifest_param_keys(bundle)
            if manifest_keys:
                cur = {k: cur.get(k, 0.0) for k in manifest_keys}
            nov_sum = 0.0
            ep_start = time.monotonic()
            _sync_last_slot_atomic(bundle, base)
        ctrl = load_json(CONTROL_STATE_PATH, {"enabled": True, "depth": args.depth})
        enabled = bool(ctrl.get("enabled", True))
        depth = max(0.0, min(1.0, float(ctrl.get("depth", args.depth))))
        locks = read_locks()
        m = read_shm_v2()
        ok, r, reason = score_ep(m, nov_sum / max(1, ticks))

        if not ok:
            last_guard = reason
            _manifest_keys = _active_manifest_keys_for_udp()
            if _manifest_keys:
                healthy_params = {k: v for k, v in healthy_params.items() if k in _manifest_keys}
            cur = dict(healthy_params)
            for pid, val in cur.items():
                _allowed_tick = _active_manifest_keys_for_udp() or set(DEFAULT_BOUNDS.keys())
                if pid in _allowed_tick:
                    if pid in merged_locks:
                        continue
                    send_udp(sock, {"cmd": "set_param", "param_id": pid, "value": round(val, 4)}, args.dry_run)
        elif enabled:
            last_guard = None
            phase += args.tick_sec * 0.12
            drive = min(1.0, m["rms"] * 4.0)
            td = 0.0
            manifest_bounds = _manifest_bounds_for_bundle(bundle)
            active_keys = set(manifest_bounds.keys()) or _active_manifest_keys_for_udp()
            merged_bounds: dict[str, tuple[float, float, float]] = {}
            if manifest_bounds:
                for k, bnd in manifest_bounds.items():
                    merged_bounds[k] = DEFAULT_BOUNDS.get(k, bnd)
                loop_keys = sorted(merged_bounds.keys())
            elif active_keys:
                loop_keys = sorted(active_keys)
                for k in loop_keys:
                    merged_bounds[k] = DEFAULT_BOUNDS.get(k, (0.0, 1.0, 0.04))
            else:
                loop_keys = sorted(DEFAULT_BOUNDS.keys())
                merged_bounds = dict(DEFAULT_BOUNDS)
            cur = {k: v for k, v in cur.items() if not active_keys or k in active_keys}
            _, explore_scale = read_prior_bias(bundle, args.seed)
            for pid in loop_keys:
                if pid in merged_locks: continue
                lo, hi, step = merged_bounds[pid]
                anc = base.get(pid, (lo + hi) * 0.5)
                ou_prev = ou.get(pid, 0.0)
                ou_nxt = ou_prev - 0.18 * ou_prev * args.tick_sec + (0.08 * max(0.1, depth) * explore_scale) * math.sqrt(args.tick_sec) * rng.gauss(0.0, 1.0)
                ou[pid] = ou_nxt
                lfo = math.sin(phase + (sum(ord(c) for c in pid) % 17)) * 0.06 * depth
                fol = (drive - 0.5) * 0.05 * depth if pid in ("timbre", "space", "bubble_density", "flux_mod", "sat_drive", "hiss_amt") else 0.0
                span = max(hi - lo, 1e-6)
                tgt = max(lo, min(hi, anc + (ou_nxt + lfo + fol) * span * 0.35))
                prev = cur.get(pid, anc)
                nxt = max(lo, min(hi, prev + max(-step, min(step, tgt - prev))))
                cur[pid] = nxt
                td += abs(nxt - prev) / span
                send_udp(sock, {"cmd": "set_param", "param_id": pid, "value": round(nxt, 4)}, args.dry_run)
            ticks += 1
            nov_sum += td / max(1, len(loop_keys))
            if m["clip_ratio"] == 0.0 and m["nan_inf_count"] == 0.0:
                healthy_params = dict(cur)

        now = time.monotonic()
        if (now - ep_start) >= args.episode_sec or args.once:
            ep_id += 1
            nov = nov_sum / max(1, ticks)
            ok, last_r, last_guard = score_ep(m, nov)
            ep = {
                "idempotency_key": hashlib.sha256(f"{SOURCE_HOST}:{bsha}:{args.seed}:{ep_id}:{int(time.time()//max(1,int(args.episode_sec)))}".encode()).hexdigest()[:24],
                "slot": "s0", "bundle": bundle, "bundle_sha256": bsha,
                "manifest_keys": _read_manifest_param_keys(bundle), "seed": args.seed,
                "enabled": enabled,
                "locked_params": sorted(merged_locks), "depth": depth, "ticks": ticks, "novelty": round(nov, 5),
                "reward": last_r, "ok": ok, "guardrail_reason": last_guard, "metrics": m,
                "params": {k: round(v, 4) for k, v in cur.items()},
            }
            append_outbox(ep)
            prior_bias, explore_scale = read_prior_bias(bundle, args.seed)
            save_atomic(CONTROL_STATE_PATH, {
                "enabled": enabled, "depth": depth, "seed": args.seed, "udp_target": f"{UDP_HOST}:{UDP_PORT}",
                "bundle": bundle, "bundle_sha256": bsha, "episode_id": ep_id, "last_reward": last_r,
                "prior_bias": prior_bias, "explore_scale": explore_scale,
                "last_novelty": round(nov, 5), "last_guardrail": last_guard, "locked_params": sorted(locks),
                "params": ep["params"], "metrics": m, "updated_at": int(time.time()),
            })
            ep_start = now
            ticks = 0
            nov_sum = 0.0
        if args.once: break
        time.sleep(max(0.1, args.tick_sec))
    sock.close()
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
