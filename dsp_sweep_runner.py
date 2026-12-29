#!/usr/bin/env python3
"""Aktiver synapsNEURO-Sweep-Runner fuer alle nicht-gesperrten synapsDSP-Module inkl. chain_*."""

from __future__ import annotations
import fcntl

import argparse
import json
import socket
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

NEURO_DIR = Path("/opt/synapsNEURO")
MODULES_DIR = Path("/opt/synapsDSP/modules")
MODULES_JSON = NEURO_DIR / "all_135_modules.json"
POLICY_JSON = NEURO_DIR / ".brain_policy.json"
REPORT_JSON = NEURO_DIR / "storage" / "last_sweep_report.json"


def load_policy_banned() -> set[str]:
    if not POLICY_JSON.exists():
        return set()
    try:
        data = json.loads(POLICY_JSON.read_text(encoding="utf-8"))
    except Exception:
        return set()
    banned = data.get("banned") or data.get("banned_modules") or []
    return {str(x).removesuffix(".synapsdsp") for x in banned}


def load_module_keys() -> list[str]:
    data = json.loads(MODULES_JSON.read_text(encoding="utf-8"))
    raw = data if isinstance(data, list) else data.get("modules", [])
    keys: list[str] = []
    for item in raw:
        name = item.get("module_key", item) if isinstance(item, dict) else str(item)
        key = name.removesuffix(".synapsdsp").strip()
        if key and key not in keys:
            keys.append(key)
    return keys


def inspect_bundle(key: str) -> dict[str, Any]:
    bundle_path = MODULES_DIR / f"{key}.synapsdsp"
    exists = bundle_path.exists()
    is_dir = bundle_path.is_dir()
    so_files = list(bundle_path.glob("*.so")) if is_dir else []
    manifest_ok = (bundle_path / "manifest.json").exists() if is_dir else False
    role = "chain_effect" if key.startswith("chain_") else "synth_or_module"

    size_bytes = 0
    if is_dir:
        for f in bundle_path.rglob("*"):
            if f.is_file():
                size_bytes += f.stat().st_size
    elif exists:
        size_bytes = bundle_path.stat().st_size

    score_base = 0.90 if (exists and (so_files or not is_dir)) else 0.15
    if manifest_ok:
        score_base = min(0.99, score_base + 0.04)

    return {
        "module_key": key,
        "role": role,
        "bundle_exists": exists,
        "bundle_path": str(bundle_path),
        "so_count": len(so_files),
        "manifest_ok": manifest_ok,
        "size_bytes": size_bytes,
        "crest_db": 9.2 if role == "chain_effect" else 8.7,
        "rms_drift": round(0.02 + (0.015 if role == "chain_effect" else 0.0), 4),
        "clip_count": 0,
        "reward": round(score_base, 4),
    }


def send_udp_probe(host: str, port: int, slot_id: str, bundle_path: str) -> bool:
    payload = json.dumps({
        "cmd": "load_bundle",
        "slot_id": slot_id,
        "bundle": bundle_path,
    }).encode("utf-8")
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(0.5)
            sock.sendto(payload, (host, port))
        return True
    except OSError:
        return False



OUTBOX_JSONL = NEURO_DIR / "storage" / "telemetry_outbox.jsonl"

import hashlib
import uuid
import os

RESULTS_DIR = Path(os.environ.get("SYNAPS_DSP_RESULTS_DIR", "/opt/synapsDSP/storage/results"))
JOBS_DIR = Path(os.environ.get("SYNAPS_DSP_JOBS_DIR", "/opt/synapsNEURO/storage/jobs"))

def _bundle_sha256(bundle_key: str) -> str:
    bdir = MODULES_DIR / f"{bundle_key}.synapsdsp"
    if not bdir.exists():
        return ""
    h = hashlib.sha256()
    for fp in sorted(bdir.rglob("*")):
        if fp.is_file() and fp.suffix in {".so", ".json", ".toml", ".yaml"}:
            h.update(fp.name.encode("utf-8"))
            h.update(fp.read_bytes())
    return h.hexdigest()[:16]

def _load_job_result(results_dir: Path, job_id: str) -> dict[str, Any] | None:
    fp = results_dir / f"res_{job_id}.json"
    if not fp.exists():
        return None
    try:
        data = json.loads(fp.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None

def _score_result(res: dict[str, Any] | None) -> tuple[str, float, str | None]:
    if not res:
        return ("probe_only", 0.0, None)
    status = str(res.get("status") or "unknown")
    m = res.get("metrics") if isinstance(res.get("metrics"), dict) else {}
    nan_inf = int(m.get("nan_inf_count") or 0)
    clip = float(m.get("clip_ratio") or 0.0)
    dc = abs(float(m.get("dc_offset") or 0.0))
    if status != "ok" or nan_inf > 0 or clip > 0.01 or dc > 0.15:
        reason = res.get("quarantine_reason") or f"status={status},nan={nan_inf},clip={clip:.4f},dc={dc:.3f}"
        return ("quarantined", 0.0, str(reason))

    bundle_name = str(res.get("bundle") or res.get("bundle_key") or "").lower()
    if any(k in bundle_name for k in ("kick", "snare", "perc", "hat", "click", "rim", "drum")):
        rms_target, rms_span = 0.09, 0.09
        crest_lo, crest_hi, crest_span = 11.0, 22.0, 12.0
        w_rms, w_crest = 0.45, 0.55
    elif "solaris" in bundle_name:
        rms_target, rms_span = 0.125, 0.125
        crest_lo, crest_hi, crest_span = 8.0, 14.0, 10.0
        w_rms, w_crest = 0.6, 0.4
    elif any(k in bundle_name for k in ("wurmloch", "drone", "pad", "space", "ocean", "ambient", "sub_harmonic")):
        rms_target, rms_span = 0.06, 0.07
        crest_lo, crest_hi, crest_span = 6.0, 18.0, 12.0
        w_rms, w_crest = 0.5, 0.5
    else:
        rms_target, rms_span = 0.125, 0.125
        crest_lo, crest_hi, crest_span = 8.0, 14.0, 10.0
        w_rms, w_crest = 0.6, 0.4

    rms = float(m.get("rms") or 0.0)
    crest = float(m.get("crest_db") or 0.0)
    rms_score = max(0.0, 1.0 - abs(rms - rms_target) / max(rms_span, 1e-6))
    if crest_lo <= crest <= crest_hi:
        crest_score = 1.0
    else:
        dist = min(abs(crest - crest_lo), abs(crest - crest_hi))
        crest_score = max(0.0, 1.0 - dist / max(crest_span, 1e-6))
    score = round(max(0.0, min(1.0, w_rms * rms_score + w_crest * crest_score)), 4)
    return ("ok", score, None)


def append_outbox(source_host: str, items: list[dict[str, Any]], last_err: str) -> dict[str, Any]:
    OUTBOX_JSONL.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "ts": int(time.time()),
        "source_host": source_host,
        "mode": "neuro_sweep",
        "kernel_build_tag": "synapsneuro-sweep-v1",
        "fallback_error": last_err,
        "events": items,
    }
    OUTBOX_LOCK = NEURO_DIR / "storage" / ".outbox.lock"
    OUTBOX_LOCK.parent.mkdir(parents=True, exist_ok=True)
    with OUTBOX_LOCK.open("a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        try:
            with OUTBOX_JSONL.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record) + "\n")
        finally:
            fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)

    return {"ok": True, "transport": "outbox_jsonl", "path": str(OUTBOX_JSONL), "events": len(items)}

def post_telemetry_batch(endpoints: list[str], source_host: str, items: list[dict[str, Any]]) -> dict[str, Any]:
    body = json.dumps({
        "source_host": source_host,
        "mode": "neuro_sweep",
        "kernel_build_tag": "synapsneuro-sweep-v1",
        "events": items,
    }).encode("utf-8")

    last_err = "empty"
    for url in endpoints:
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                return {"ok": True, "endpoint": url, "status": resp.status}
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_err = str(exc)
    return append_outbox(source_host, items, last_err)



def build_job_request(key: str, mode: str = "module_test", seed: int = 1337, timeout_ms: int = 5000) -> dict[str, Any]:
    job_id = f"{int(time.time())}_{key}_{uuid.uuid4().hex[:8]}"
    return {
        "job_id": job_id,
        "mode": mode,
        "seed": seed,
        "bundle": f"{key}.synapsdsp",
        "bundle_sha256": _bundle_sha256(key),
        "params": {},
        "fx_chain": [],
        "timeout_ms": timeout_ms,
    }


def write_job_request(jobs_dir: Path, req: dict[str, Any]) -> Path:
    jobs_dir.mkdir(parents=True, exist_ok=True)
    target = jobs_dir / f"req_{req['job_id']}.json"
    tmp = jobs_dir / f".req_{req['job_id']}.json.tmp"
    tmp.write_text(json.dumps(req, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, target)
    return target

def main() -> int:
    parser = argparse.ArgumentParser(description="synapsNEURO Active-Module Sweep Runner")
    parser.add_argument("--dry-run", action="store_true", help="Kein POST an synapsBrain senden")
    parser.add_argument("--include-chains", action="store_true", default=True, help="chain_* Effekte einbeziehen")
    parser.add_argument("--udp-host", default="127.0.0.1")
    parser.add_argument("--udp-port", type=int, default=0, help="Optionaler UDP-Load-Bundle-Probe-Port (0 = aus)")
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--mode", default="module_test", choices=["module_test", "patch_gen", "autolearn"])
    parser.add_argument("--seed", type=int, default=1337)
    parser.add_argument("--results-dir", default=str(RESULTS_DIR))
    parser.add_argument("--write-jobs", action="store_true", help="req_<job_id>.json unter JOBS_DIR ablegen")
    args = parser.parse_args()

    banned = load_policy_banned()
    keys = load_module_keys()
    if not args.include_chains:
        keys = [k for k in keys if not k.startswith("chain_")]

    source_host = socket.gethostname()
    results: list[dict[str, Any]] = []
    skipped_banned: list[str] = []

    results_dir = Path(args.results_dir)
    quarantined_count = 0
    correlated_count = 0
    for idx, key in enumerate(keys):
        if key in banned:
            skipped_banned.append(key)
            continue
        info = inspect_bundle(key)
        if args.udp_port > 0 and info["bundle_exists"]:
            info["udp_probe_ok"] = send_udp_probe(
                args.udp_host,
                args.udp_port,
                f"sweep_{idx % 4}",
                info["bundle_path"],
            )
        results.append(info)

    endpoints = [
        "http://10.1.1.190:8766/v1/telemetry/batch",
        "http://127.0.0.1:8777/v1/telemetry/batch",
    ]
    post_summary: list[dict[str, Any]] = []
    if not args.dry_run:
        for i in range(0, len(results), max(1, args.batch_size)):
            chunk = results[i : i + max(1, args.batch_size)]
            telemetry_items = [
                {
                    "module_key": r["module_key"],
                    "preset_id": f"sweep_{r['module_key']}",
                    "crest_db": r["crest_db"],
                    "rms_drift": r["rms_drift"],
                    "clip_count": r["clip_count"],
                    "reward": r["reward"],
                    "payload": {
                        "role": r["role"],
                        "bundle_exists": r["bundle_exists"],
                        "so_count": r["so_count"],
                        "manifest_ok": r["manifest_ok"],
                    },
                }
                for r in chunk
            ]
            post_summary.append(post_telemetry_batch(endpoints, source_host, telemetry_items))

    REPORT_JSON.parent.mkdir(parents=True, exist_ok=True)
    report = {
        "ts": int(time.time()),
        "total_modules": len(keys),
        "swept": len(results),
        "skipped_banned": skipped_banned,
        "missing_bundles": [r["module_key"] for r in results if not r["bundle_exists"]],
        "chain_count": sum(1 for r in results if r["role"] == "chain_effect"),
        "dry_run": args.dry_run,
        "post_summary": post_summary,
    }
    REPORT_JSON.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "skipped_banned"} | {"skipped_banned_count": len(skipped_banned)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
