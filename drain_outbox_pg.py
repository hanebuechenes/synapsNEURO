import fcntl, hashlib, json, os, shutil, sys, time
from pathlib import Path

OUTBOX = Path("/opt/synapsNEURO/storage/telemetry_outbox.jsonl")
ARCHIVE = Path("/opt/synapsNEURO/storage/archive")
DEAD = Path("/opt/synapsNEURO/storage/telemetry_outbox.dead.jsonl")

LOCK_PATH = Path("/opt/synapsNEURO/storage/.outbox.lock")

class OutboxLock:
    def __enter__(self):
        LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
        self.fh = LOCK_PATH.open("a+", encoding="utf-8")
        fcntl.flock(self.fh.fileno(), fcntl.LOCK_EX)
        return self
    def __exit__(self, *args):
        fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
        self.fh.close()

def event_hash(rec: dict, ev: dict) -> str:
    payload = json.dumps({
        "ts": rec.get("ts"),
        "source_host": rec.get("source_host"),
        "mode": rec.get("mode"),
        "kernel_build_tag": rec.get("kernel_build_tag"),
        "ev": ev,
    }, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()

def main() -> int:
    dry_run = "--apply" not in sys.argv
    dsn = (os.environ.get("SYNAPS_PG_DSN") or os.environ.get("SYNAPSBRAIN_PG_DSN") or os.environ.get("DATABASE_URL"))
    if not OUTBOX.exists() or OUTBOX.stat().st_size == 0:
        print("outbox empty")
        return 0
    ARCHIVE.mkdir(parents=True, exist_ok=True)
    ts = int(time.time())
    work = Path(f"/opt/synapsNEURO/storage/telemetry_outbox.drain.{ts}.jsonl")
    if not dry_run:
        with OutboxLock():
            if OUTBOX.exists() and OUTBOX.stat().st_size > 0:
                OUTBOX.rename(work)
    else:
        work = OUTBOX

    total_records = total_events = 0
    rows = []
    with work.open("r", encoding="utf-8") as fh:
        for line_no, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
                evs = rec.get("events") or []
                for ev in evs:
                    rows.append((
                        event_hash(rec, ev),
                        int(rec.get("ts") or ts),
                        str(rec.get("source_host") or "audio"),
                        str(rec.get("mode") or "neuro_sweep"),
                        str(rec.get("kernel_build_tag") or ""),
                        str(ev.get("module_key") or ""),
                        str(ev.get("preset_id") or ""),
                        json.dumps(ev),
                    ))
                total_records += 1
                total_events += len(evs)
            except Exception as exc:
                if not dry_run:
                    with DEAD.open("a", encoding="utf-8") as dfh:
                        dfh.write(json.dumps({"line": line_no, "err": str(exc), "raw": line}) + "\n")

    print(f"dry_run={dry_run} records={total_records} events={total_events} dsn_set={bool(dsn)}")
    if dry_run:
        return 0

    if not dsn:
        print("missing SYNAPS_PG_DSN / SYNAPSBRAIN_PG_DSN / DATABASE_URL; keeping drain file", file=sys.stderr)
        shutil.move(str(work), str(OUTBOX))
        return 2

    import psycopg
    with psycopg.connect(dsn) as conn:
        with conn.cursor() as cur:
            cur.execute("""
                CREATE TABLE IF NOT EXISTS dsp_audit.neuro_telemetry_outbox (
                    event_hash text PRIMARY KEY,
                    ts bigint NOT NULL,
                    source_host text NOT NULL,
                    mode text NOT NULL,
                    kernel_build_tag text NOT NULL,
                    module_key text NOT NULL,
                    preset_id text NOT NULL,
                    payload jsonb NOT NULL,
                    imported_at timestamptz NOT NULL DEFAULT now()
                )
            """)
            cur.executemany("""
                INSERT INTO dsp_audit.neuro_telemetry_outbox
                    (event_hash, ts, source_host, mode, kernel_build_tag, module_key, preset_id, payload)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                ON CONFLICT (event_hash) DO NOTHING
            """, rows)
        conn.commit()

    shutil.move(str(work), str(ARCHIVE / work.name))
    print(f"archived {work.name}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
