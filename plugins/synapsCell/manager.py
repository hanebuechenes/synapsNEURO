from typing import Any
from plugins.synapsCell.cell_base import SynapsCell
from plugins.synapsCell.esp.esp_cell import SynapsEspCell
from plugins.synapsCell.pi.pi_cell import SynapsPiCell


class SynapsCellManager:
    """Verwaltet virtuelle Simulator-Zellen (synapsESP, synapsPI) für synapsNeuro & synapsBrain."""

    def __init__(self) -> None:
        self.cells: dict[str, SynapsCell] = {}

    def register_default_cells(self) -> None:
        # Keine Dummy-Zellen registrieren; Zellen werden aus aktiven Simulator-Nodes synchronisiert.
        self.cells.clear()

    def sync_virtual_nodes(self, nodes: dict[str, Any], telemetry_rows: list[dict[str, Any]]) -> None:
        """Spiegelt virtuelle Nodes aus dem zentralen Simulator als Zellen und speist deren Live-Werte ein."""
        active_ids = {str(nid) for nid in nodes.keys()}
        for stale_id in [cid for cid in self.cells.keys() if cid not in active_ids]:
            del self.cells[stale_id]

        t_by_id = {str(r.get("node_id")): r for r in telemetry_rows if r.get("node_id")}
        for nid, node in nodes.items():
            nid_str = str(nid)
            role_raw = (getattr(node, "role", "") or "").lower()
            is_pi = "pi" in role_raw or nid_str.lower().startswith("synapspi")
            if nid_str not in self.cells:
                if is_pi:
                    self.cells[nid_str] = SynapsPiCell(nid_str, transport="virtual/sim")
                else:
                    self.cells[nid_str] = SynapsEspCell(nid_str, transport="virtual/sim")
            cell = self.cells[nid_str]
            row = t_by_id.get(nid_str)
            if row is not None:
                if row.get("engine"):
                    cell.engine = str(row.get("engine")).strip().lower()
                if isinstance(cell, SynapsEspCell):
                    cell.last_rms = float(row.get("out_rms", cell.last_rms))
                    cell.last_saturation = float(row.get("saturation", cell.last_saturation))
                elif isinstance(cell, SynapsPiCell):
                    cell.last_trigger_rate = float(row.get("activity", cell.last_trigger_rate))

    def all_capabilities(self) -> list[dict[str, Any]]:
        return [c.capabilities() for c in self.cells.values()]

    def collect_node_telemetry(self) -> list[dict[str, Any]]:
        return [c.poll_telemetry() for c in self.cells.values()]

    def dispatch_control(self, control: dict[str, Any]) -> None:
        for cell in self.cells.values():
            cell.apply_control(control)
