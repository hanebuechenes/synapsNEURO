from typing import Any
from plugins.synapsCell.cell_base import SynapsCell
from plugins.synapsCell.esp.esp_cell import SynapsEspCell
from plugins.synapsCell.pi.pi_cell import SynapsPiCell


class SynapsCellManager:
    """Verwaltet Hardware-Zellen (synapsESP, synapsPI) für synapsNeuro & synapsBrain."""

    def __init__(self) -> None:
        self.cells: dict[str, SynapsCell] = {}

    def register_default_cells(self) -> None:
        esp = SynapsEspCell("synapsESP-1", transport="serial/lan")
        pi = SynapsPiCell("synapsPI-1", transport="serial/cv")
        self.cells[esp.cell_id] = esp
        self.cells[pi.cell_id] = pi

    def all_capabilities(self) -> list[dict[str, Any]]:
        return [c.capabilities() for c in self.cells.values()]

    def collect_node_telemetry(self) -> list[dict[str, Any]]:
        return [c.poll_telemetry() for c in self.cells.values()]

    def dispatch_control(self, control: dict[str, Any]) -> None:
        for cell in self.cells.values():
            cell.apply_control(control)
