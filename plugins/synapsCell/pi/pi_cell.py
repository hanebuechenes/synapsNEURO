import os
import time
from typing import Any
from plugins.synapsCell.cell_base import SynapsCell
from plugins.synapsCell.transport import UdpJsonTransport


class SynapsPiCell(SynapsCell):
    """Hardware-Zelle für synapsPI (EuroPi / RP2350 CV- & Trigger-Steuerung)."""

    def __init__(
        self,
        cell_id: str = "synapsPI-1",
        transport: str = "serial/cv",
        udp_host: str | None = None,
        udp_port: int | None = None,
    ) -> None:
        super().__init__(cell_id=cell_id, role="cv_trigger_controller")
        self.transport = transport
        self.last_trigger_rate = 0.0
        host = udp_host if udp_host is not None else os.getenv("SYNAPS_PI_UDP_HOST", "").strip()
        port_raw = udp_port if udp_port is not None else os.getenv("SYNAPS_PI_UDP_PORT", "").strip()
        self.udp: UdpJsonTransport | None = None
        if host and port_raw:
            self.udp = UdpJsonTransport(host=host, port=int(port_raw))

    def capabilities(self) -> dict[str, Any]:
        return {
            "cell_id": self.cell_id,
            "role": self.role,
            "transport": self.transport,
            "udp_active": self.udp is not None,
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
        if self.udp is not None:
            self.udp.send({
                "cell_id": self.cell_id,
                "role": self.role,
                "goal_profile": control.get("goal_profile"),
                "mode": control.get("mode"),
            })
