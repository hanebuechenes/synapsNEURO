import json
from pathlib import Path

MOD_ROOT = Path("/opt/synapsDSP/modules")
OUT_PATH = Path("/opt/synapsNEURO/autonomous_pool.json")

EXCLUDE_HINTS = (
    "kick", "snare", "hat", "hihat", "clap", "perc", "tom", "cymbal", "rim",
    "trigger", "trig", "gate", "hit", "stab", "click", "pop", "zap", "drum",
    "fx_", "chain_", "tape_", "reverb", "delay", "chorus", "phaser", "flanger",
    "saturat", "comp", "limiter", "filter", "duck", "bitcrusher", "dc_block",
)

def is_autonomous_candidate(bundle_dir: Path) -> tuple[bool, str]:
    name = bundle_dir.name.lower()
    if any(h in name for h in EXCLUDE_HINTS):
        return False, "name_excluded"

    manifest = bundle_dir / "manifest.json"
    if manifest.exists():
        try:
            data = json.loads(manifest.read_text(encoding="utf-8"))
            role = str(data.get("role") or data.get("category") or data.get("type") or "").lower()
            tags = [str(t).lower() for t in (data.get("tags") or [])]
            if any(k in role for k in ("trigger", "drum", "perc", "fx", "utility")):
                return False, f"manifest_role:{role}"
            if any(k in t for t in tags for k in ("trigger", "oneshot", "one-shot", "drum", "perc")):
                return False, "manifest_tag_trigger"
            if data.get("requires_gate") is True or data.get("trigger_only") is True:
                return False, "manifest_gate_only"
        except Exception:
            pass

    # Prüfen, ob überhaupt ein Linux-Binary/SO vorhanden ist
    has_so = any(bundle_dir.rglob("*.so"))
    if not has_so:
        return False, "missing_so"
    return True, "ok"

accepted = []
rejected = []

for p in sorted(MOD_ROOT.glob("*.synapsdsp")):
    if not p.is_dir():
        continue
    ok, reason = is_autonomous_candidate(p)
    if ok:
        accepted.append(p.name)
    else:
        rejected.append((p.name, reason))

payload = {
    "mod_root": str(MOD_ROOT),
    "count": len(accepted),
    "prevent_duplicates_across_slots": True,
    "cooldown_sec": 45.0,
    "modules": accepted,
    "rejected_sample": rejected[:40],
}
OUT_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
print(f"Accepted {len(accepted)} autonomous modules -> {OUT_PATH}")
print("Sample:", accepted[:20])
