import math
from .patch import PatchNetwork


class PiCoordinator:
    """Zentraler Koordinator (Pi-4B-Rolle): Makro-Phasen, Stagnations-Impuls & Telemetrie."""

    PHASES = ("ruhig", "aufbau", "verdichtung", "loesung")

    def __init__(self, phase_duration_sec: float = 45.0) -> None:
        self.phase_duration_sec = max(5.0, float(phase_duration_sec))
        self.phase_name: str = self.PHASES[0]
        self.phase_index: int = 0
        self.macro_mod: float = 0.0
        self.stagnation_timer: float = 0.0
        self.last_kick_time: float = -999.0

    def update(self, sim_time: float, dt: float, network: PatchNetwork) -> dict:
        if not network.nodes:
            return {"phase": self.phase_name, "macro_mod": 0.0, "mean_energy": 0.0}

        idx = int(sim_time // self.phase_duration_sec) % len(self.PHASES)
        self.phase_index = idx
        self.phase_name = self.PHASES[idx]

        phase_progress = (sim_time % self.phase_duration_sec) / self.phase_duration_sec
        wave = math.sin(2.0 * math.pi * phase_progress)
        secondary = math.cos(2.0 * math.pi * phase_progress * 2.0)

        if self.phase_name == "ruhig":
            self.macro_mod = -0.05 + 0.18 * wave + 0.07 * secondary
        elif self.phase_name == "aufbau":
            self.macro_mod = 0.12 + 0.42 * phase_progress + 0.10 * wave
        elif self.phase_name == "verdichtung":
            self.macro_mod = 0.42 + 0.32 * wave - 0.10 * secondary
        else:  # loesung
            self.macro_mod = 0.28 * (1.0 - phase_progress) - 0.05 + 0.12 * wave

        energies = [n.energy for n in network.nodes.values()]
        mean_energy = sum(energies) / len(energies)

        if mean_energy < 0.09:
            self.stagnation_timer += dt
        else:
            self.stagnation_timer = 0.0

        kicked = False
        if self.stagnation_timer > 4.0 and (sim_time - self.last_kick_time) > 8.0:
            for node in network.nodes.values():
                node.inject_impulse(strength=0.55)
            self.stagnation_timer = 0.0
            self.last_kick_time = sim_time
            kicked = True

        return {
            "phase": self.phase_name,
            "macro_mod": round(self.macro_mod, 4),
            "mean_energy": round(mean_energy, 4),
            "kicked": kicked,
        }
