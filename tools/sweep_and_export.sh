#!/usr/bin/env bash
set -euo pipefail

PY="/opt/synapsNEURO/.venv/bin/python"
export SYNAPS_PG_DSN="${SYNAPS_PG_DSN:-dbname=synaps_brain user=synaps_brain host=/var/run/postgresql}"

"$PY" /opt/synapsNEURO/tools/patch_gen_loop.py --seeds 4 --top-k 2
"$PY" /opt/synapsNEURO/tools/export_patch_candidates.py --min-score 0.5
