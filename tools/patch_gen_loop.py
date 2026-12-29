#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, "/opt/synapsNEURO")
import dsp_sweep_runner as r  # noqa: E402

RESULTS_DIR = Path("/opt/synapsDSP/storage/results")
RUNNER = Path("/opt/synapsDSP/scripts/run_neuro_job.py")
MODULES_DIR = Path("/opt/synapsDSP/modules")


def main() -> int:
    ap = argparse.ArgumentParser(description="Bounded patch_gen sweep over synapsDSP bundles")
    ap.add_argument("--bundles", nargs="+", default=["solaris", "plaits_voice", "mi_plaits", "wurmloch"])
    ap.add_argument("--seeds", type=int, default=4)
    ap.add_argument("--base-seed", type=int, default=4200)
    ap.add_argument("--top-k", type=int, default=2)
    ap.add_argument("--timeout-ms", type=int, default=5000)
    ap.add_argument("--out", default="/opt/synapsNEURO/storage/patch_gen_candidates.json")
    args = ap.parse_args()

    out_candidates: dict[str, list[dict]] = {}
    with tempfile.TemporaryDirectory(prefix="neuro_patchgen_") as td:
        td_path = Path(td)
        for b_idx, key in enumerate(args.bundles):
            if not (MODULES_DIR / f"{key}.synapsdsp").exists():
                continue
            scored = []
            for s_idx in range(args.seeds):
                seed = args.base_seed + b_idx * 100 + s_idx
                req = r.build_job_request(key, mode="patch_gen", seed=seed, timeout_ms=args.timeout_ms)
                req_fp = td_path / f"req_{req['job_id']}.json"
                req_fp.write_text(json.dumps(req, indent=2), encoding="utf-8")
                rc = subprocess.call(
                    [sys.executable, str(RUNNER), "--request-json", str(req_fp), "--results-dir", str(RESULTS_DIR)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                res = r._load_job_result(RESULTS_DIR, req["job_id"]) or {}
                eval_status, score, reason = r._score_result(res)
                metrics = res.get("metrics") or {}
                scored.append({
                    "job_id": req["job_id"],
                    "seed": seed,
                    "bundle": f"{key}.synapsdsp",
                    "bundle_sha256": res.get("bundle_sha256") or req["bundle_sha256"],
                    "rc": rc,
                    "status": res.get("status"),
                    "eval_status": eval_status,
                    "score": score,
                    "reason": reason,
                    "metrics": metrics,
                })
            scored.sort(key=lambda x: (x["eval_status"] == "ok", x["score"]), reverse=True)
            out_candidates[key] = scored[: max(1, args.top_k)]

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out_candidates, indent=2) + "\n", encoding="utf-8")
    summary = {
        k: [{"seed": c["seed"], "score": c["score"], "status": c["status"]} for c in v]
        for k, v in out_candidates.items()
    }
    print(json.dumps(summary, indent=2))
    print("saved:", out_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
