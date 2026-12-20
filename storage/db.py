from collections import deque
import json
import sqlite3
from pathlib import Path
import threading
import time



def _pg_write_neuro_batch(batch: list[tuple[float, float, str, float, str]]) -> None:
    import os, sys
    dsn = (os.environ.get("SYNAPS_PG_DSN") or "").strip()
    if not dsn or not batch:
        return
    try:
        try:
            import psycopg
        except ImportError:
            if "/usr/lib/python3/dist-packages" not in sys.path:
                sys.path.append("/usr/lib/python3/dist-packages")
            import psycopg
        rows = [
            (
                "synaps_neuro",
                json.dumps(
                    {
                        "created_at": created_at,
                        "sim_time": sim_time,
                        "phase": phase,
                        "mean_energy": mean_energy,
                        "payload_json": payload_json,
                    },
                    separators=(",", ":"),
                ),
            )
            for created_at, sim_time, phase, mean_energy, payload_json in batch
        ]
        with psycopg.connect(dsn, connect_timeout=2) as conn:
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO telemetry.neuro_events (source_db, raw_json) VALUES (%s, %s::jsonb)",
                    rows,
                )
            conn.commit()
    except Exception:
        pass


class SimDatabase:
    def __init__(self, db_path: str = "synaps_neuro.db") -> None:
        self.path = Path(db_path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._telem_queue: deque[tuple[float, float, str, float, str]] = deque(maxlen=8192)
        self._telem_cv = threading.Condition()
        self._telem_stop = False
        self._telem_thread = threading.Thread(
            target=self._flush_loop,
            daemon=True,
            name="synaps-neuro-db-flush",
        )
        self._telem_thread.start()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS telemetry (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at REAL NOT NULL,
                    sim_time REAL NOT NULL,
                    phase TEXT NOT NULL,
                    mean_energy REAL NOT NULL,
                    payload_json TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at REAL NOT NULL,
                    sim_time REAL NOT NULL,
                    label TEXT NOT NULL,
                    state_json TEXT NOT NULL
                )
                """
            )
            conn.commit()

    def log_telemetry(self, sim_time: float, phase: str, mean_energy: float, payload: dict) -> None:
        item = (time.time(), sim_time, phase, mean_energy, json.dumps(payload, separators=(",", ":")))
        with self._telem_cv:
            self._telem_queue.append(item)
            if len(self._telem_queue) >= 16:
                self._telem_cv.notify()

    def flush_telemetry(self, max_batch: int = 128) -> int:
        written = 0
        while True:
            batch: list[tuple[float, float, str, float, str]] = []
            with self._telem_cv:
                while self._telem_queue and len(batch) < max_batch:
                    batch.append(self._telem_queue.popleft())
            if not batch:
                break
            with self._lock, self._connect() as conn:
                conn.executemany(
                    """
                    INSERT INTO telemetry (created_at, sim_time, phase, mean_energy, payload_json)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    batch,
                )
                conn.commit()
            _pg_write_neuro_batch(batch)
            written += len(batch)
            if len(batch) < max_batch:
                break
        return written

    def _flush_loop(self) -> None:
        while True:
            with self._telem_cv:
                if self._telem_stop and not self._telem_queue:
                    break
                if len(self._telem_queue) < 16:
                    self._telem_cv.wait(timeout=0.5)
            try:
                self.flush_telemetry(max_batch=128)
            except Exception:
                time.sleep(0.1)

    def save_snapshot(self, sim_time: float, label: str, state: dict) -> int:
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO snapshots (created_at, sim_time, label, state_json)
                VALUES (?, ?, ?, ?)
                """,
                (time.time(), sim_time, label, json.dumps(state)),
            )
            conn.commit()
            return int(cur.lastrowid)

    def recent_telemetry(self, limit: int = 80) -> list[dict]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, created_at, sim_time, phase, mean_energy, payload_json
                FROM telemetry
                ORDER BY id DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        result = []
        for r in reversed(rows):
            result.append(
                {
                    "id": r["id"],
                    "sim_time": round(r["sim_time"], 2),
                    "phase": r["phase"],
                    "mean_energy": round(r["mean_energy"], 4),
                    "payload": json.loads(r["payload_json"]),
                }
            )
        return result

    def list_snapshots(self, limit: int = 20) -> list[dict]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, created_at, sim_time, label
                FROM snapshots
                ORDER BY id DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]
