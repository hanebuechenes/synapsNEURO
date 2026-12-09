import json
import sqlite3
from pathlib import Path
import threading
import time


class SimDatabase:
    def __init__(self, db_path: str = "synaps_neuro.db") -> None:
        self.path = Path(db_path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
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
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO telemetry (created_at, sim_time, phase, mean_energy, payload_json)
                VALUES (?, ?, ?, ?, ?)
                """,
                (time.time(), sim_time, phase, mean_energy, json.dumps(payload)),
            )
            conn.commit()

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
