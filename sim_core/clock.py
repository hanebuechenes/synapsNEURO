from dataclasses import dataclass
import math


@dataclass
class SimClock:
    rate_hz: float = 20.0
    time_scale: float = 1.0
    bpm: float = 120.0
    sim_time: float = 0.0
    step_count: int = 0
    beat_phase: float = 0.0
    beat_counter: int = 0

    def advance(self, real_dt: float) -> dict:
        dt = max(0.0, real_dt) * max(0.01, self.time_scale)
        self.sim_time += dt
        self.step_count += 1

        beats_per_sec = max(1.0, self.bpm) / 60.0
        prev_phase = self.beat_phase
        self.beat_phase = (self.beat_phase + dt * beats_per_sec) % 1.0
        tick = False
        if self.beat_phase < prev_phase:
            self.beat_counter += 1
            tick = True

        return {
            "dt": dt,
            "sim_time": self.sim_time,
            "step": self.step_count,
            "bpm": self.bpm,
            "phase": self.beat_phase,
            "tick": tick,
            "beat": self.beat_counter,
        }
