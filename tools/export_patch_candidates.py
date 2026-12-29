#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser(description="Export patch_gen_candidates.json into pinned preset manifests")
    ap.add_argument("--in-json", default="/opt/synapsNEURO/storage/patch_gen_candidates.json")
    ap.add_argument("--out-dir", default="/opt/synapsDSP/presets/neuro_candidates")
    ap.add_argument("--min-score", type=float, default=0.5)
    args = ap.parse_args()

    src_path = Path(args.in_json)
    if not src_path.exists():
        raise SystemExit(f"missing input: {src_path}")

    data = json.loads(src_path.read_text(encoding="utf-8"))
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    exported = 0
    skipped = 0
    now_iso = datetime.now(timezone.utc).isoformat()

    for bundle_key, entries in sorted(data.items()):
        if not isinstance(entries, list):
            continue
        for rank, cand in enumerate(entries, start=1):
            if not isinstance(cand, dict):
                continue
            score = float(cand.get("score") or 0.0)
            status = str(cand.get("status") or "")
            if status != "ok" or score < args.min_score:
                skipped += 1
                continue

            seed = cand.get("seed")
            sha = str(cand.get("bundle_sha256") or "")
            manifest = {
                "schema": "synaps.neuro_candidate.v1",
                "exported_at": now_iso,
                "bundle_key": bundle_key,
                "bundle": cand.get("bundle") or f"{bundle_key}.synapsdsp",
                "bundle_sha256": sha,
                "rank": rank,
                "seed": seed,
                "score": score,
                "source_job_id": cand.get("job_id"),
                "metrics": cand.get("metrics") or {},
            }
            fname = f"{bundle_key}_r{rank}_seed{seed}.json"
            (out_dir / fname).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            exported += 1

    print(json.dumps({"exported": exported, "skipped": skipped, "out_dir": str(out_dir)}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
