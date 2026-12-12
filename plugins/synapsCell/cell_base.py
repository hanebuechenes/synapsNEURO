from abc import ABC, abstractmethod
from typing import Any


class SynapsCell(ABC):
    """Gemeinsame Schnittstelle für externe Hardware-Knoten in synapsCell."""

    def __init__(self, cell_id: str, role: str) -> None:
        self.cell_id = cell_id
        self.role = role
        self.engine: str = str(role)

    @abstractmethod
    def capabilities(self) -> dict[str, Any]:
        """Meldet verfügbare CV/Gate/Audio/Parameter-Kanäle."""

    @abstractmethod
    def poll_telemetry(self) -> dict[str, Any]:
        """Liest lokales Feedback / Zustand der Hardware-Zelle aus."""

    @abstractmethod
    def apply_control(self, control: dict[str, Any]) -> None:
        """Übernimmt Steuer-/Modulationswerte für die Hardware."""
