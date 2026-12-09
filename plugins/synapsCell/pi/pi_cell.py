import time
from typing import Any
from plugins.synapsCell.cell_base import SynapsCell


class SynapsPiCell(SynapsCell):
    """Hardware-Zelle für synapsPI (EuroPi / RP2350 CV- & Trigger-Steuerung)."""

    def __init__(self, cell_id: str = "synapsPI-1", transport: str = "serial/cv") -> None:
        super().__init__(cell_id=cell_id, role="cv_trigger_controller")
        self.transport = transport
        self.last_trigger_rate = 0.0

    def capabilities(self) -> dict[str, Any]:
        return {
            "cell_id": self.cell_id,
            "role": self.role,
            "transport": self.transport,
            "outputs": ["cv_a", "cv_b", "trig_1", "trig_2", "clock"],
        }

    def poll_telemetry(self) -> dict[str, Any]:
        return {
            "node_id": self.cell_id,
            "role": self.role,
            "out_rms": 0.0,
            "saturation": 0.0,
            "activity": min(1.0, self.last_trigger_rate),
            "ts": time.time(),
        }

    def apply_control(self, control: dict[str, Any]) -> None:
        # Platzhalter für Trigger-/CV-Steuerung Richtung synapsPI
        _ = control
