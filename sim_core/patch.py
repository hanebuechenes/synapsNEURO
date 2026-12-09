from collections import deque
from dataclasses import dataclass, field
from .node import NeuronNode


@dataclass
class PatchCable:
    src_node: str
    src_port: str  # z.B. "cv0".."cv3" oder "gate"
    dst_node: str
    dst_port: str  # z.B. "cv0".."cv3" oder "gate0".."gate1"
    gain: float = 0.6
    delay_steps: int = 1
    last_signal: float = 0.0
    buffer: deque[float] = field(default_factory=deque)

    def __post_init__(self) -> None:
        self.delay_steps = max(0, min(64, int(self.delay_steps)))
        for _ in range(self.delay_steps + 1):
            self.buffer.append(0.0)

    def push_and_pull(self, value: float) -> float:
        self.buffer.append(value * self.gain)
        out = self.buffer.popleft()
        self.last_signal = out
        return out


class PatchNetwork:
    """Verwaltet Knoten und virtuelle Patch-Verbindungen zwischen ihnen."""

    def __init__(self) -> None:
        self.nodes: dict[str, NeuronNode] = {}
        self.cables: list[PatchCable] = []

    def add_node(self, node: NeuronNode) -> None:
        self.nodes[node.node_id] = node

    def remove_node(self, node_id: str) -> bool:
        if node_id not in self.nodes:
            return False
        del self.nodes[node_id]
        self.cables = [
            c for c in self.cables if c.src_node != node_id and c.dst_node != node_id
        ]
        return True

    def add_cable(self, cable: PatchCable) -> bool:
        if cable.src_node not in self.nodes or cable.dst_node not in self.nodes:
            return False
        self.cables.append(cable)
        return True

    def remove_cable(self, index: int) -> bool:
        if index < 0 or index >= len(self.cables):
            return False
        del self.cables[index]
        return True

    def _read_source(self, node: NeuronNode, port: str) -> float:
        if port == "gate":
            return float(node.gate_out)
        if port.startswith("cv") and port[2:].isdigit():
            idx = int(port[2:])
            if 0 <= idx < 4:
                return node.cv_out[idx]
        return 0.0

    def propagate_and_step(self, dt: float, clock_tick: bool = False, macro_mod: float = 0.0) -> None:
        cv_accum: dict[str, list[float]] = {nid: [0.0] * 4 for nid in self.nodes}
        gate_accum: dict[str, list[float]] = {nid: [0.0] * 2 for nid in self.nodes}

        for cable in self.cables:
            src = self.nodes.get(cable.src_node)
            if not src or cable.dst_node not in self.nodes:
                continue
            sig = self._read_source(src, cable.src_port)
            delayed = cable.push_and_pull(sig)

            if cable.dst_port.startswith("cv") and cable.dst_port[2:].isdigit():
                idx = int(cable.dst_port[2:])
                if 0 <= idx < 4:
                    cv_accum[cable.dst_node][idx] += delayed
            elif cable.dst_port.startswith("gate") and cable.dst_port[4:].isdigit():
                idx = int(cable.dst_port[4:])
                if 0 <= idx < 2:
                    gate_accum[cable.dst_node][idx] += delayed

        for nid, node in self.nodes.items():
            cvs = [max(-1.0, min(1.0, v)) for v in cv_accum[nid]]
            gates = [max(0.0, min(1.0, g)) for g in gate_accum[nid]]
            node.set_inputs(cv_in=cvs, gate_in=gates)
            node.step(dt=dt, clock_tick=clock_tick, macro_mod=macro_mod)
