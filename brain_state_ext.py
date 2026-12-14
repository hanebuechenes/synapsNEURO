import math
import time
from dataclasses import dataclass, field


def clamp01(val: float) -> float:
    if not math.isfinite(val):
        return 0.5
    return max(0.0, min(1.0, float(val)))


@dataclass
class AudioTelemetry:
    rms: float = 0.15
    peak: float = 0.25
    activity: float = 0.5
    updated_at: float = field(default_factory=time.time)


class ExtendedBrainState:
    def __init__(self, mode: str = "organic_arc", arc_period_sec: float = 180.0):
        self.mode = mode
        self.arc_period_sec = max(20.0, float(arc_period_sec))
        self.t0 = time.time()
        self.last_tick = self.t0
        self.telemetry = AudioTelemetry()

        self.energy = 0.52
        self.tension = 0.42
        self.novelty = 0.55
        self.density = 0.50
        self.warmth = 0.62
        self.drift_rate = 0.58
        self.aging_pressure = 1.00
        self.perf_longevity_bias = 1.25
        self.survival_selectivity = 0.65

        self._event_counter = 0
        self.last_event: dict | None = None

    def ingest_telemetry(self, rms: float, peak: float, activity: float) -> None:
        self.telemetry = AudioTelemetry(
            rms=clamp01(rms),
            peak=clamp01(peak),
            activity=clamp01(activity),
            updated_at=time.time(),
        )

    def emit_event(self, event_type: str, intensity: float = 0.75) -> dict:
        self._event_counter += 1
        self.last_event = {
            "id": self._event_counter,
            "type": event_type,
            "intensity": round(clamp01(intensity), 3),
            "ts": round(time.time(), 3),
        }
        return self.last_event

    def step(self, now: float | None = None) -> dict:
        t = time.time() if now is None else float(now)
        dt = max(0.005, min(2.0, t - self.last_tick))
        self.last_tick = t

        phase = ((t - self.t0) % self.arc_period_sec) / self.arc_period_sec
        wave_slow = 0.5 + 0.5 * math.sin(2.0 * math.pi * phase)
        wave_alt = 0.5 + 0.5 * math.cos(2.0 * math.pi * (phase * 1.5 + 0.2))

        over_load = max(0.0, self.telemetry.rms - 0.55)
        under_load = max(0.0, 0.12 - self.telemetry.activity)

        target_energy = 0.35 + 0.42 * wave_slow - 0.35 * over_load
        target_tension = 0.25 + 0.45 * wave_alt - 0.40 * over_load + 0.15 * under_load
        target_novelty = 0.35 + 0.40 * (1.0 - wave_slow) + 0.25 * under_load

        alpha = min(1.0, dt * 0.35)
        self.energy = clamp01(self.energy + alpha * (target_energy - self.energy))
        self.tension = clamp01(self.tension + alpha * (target_tension - self.tension))
        self.novelty = clamp01(self.novelty + alpha * (target_novelty - self.novelty))

        self.density = clamp01(0.55 * self.energy + 0.30 * self.novelty + 0.15 * wave_alt)
        self.warmth = clamp01(0.65 * (1.0 - self.tension) + 0.35 * wave_slow)
        self.drift_rate = clamp01(0.60 * self.novelty + 0.25 * self.tension + 0.15)

        raw_pressure = 0.65 + 0.55 * self.tension + 0.35 * self.novelty + 0.35 * over_load - 0.20 * self.warmth
        target_pressure = max(0.35, min(2.20, raw_pressure))
        target_longevity = max(0.60, min(2.00, 0.85 + 0.65 * self.warmth + 0.35 * self.energy - 0.25 * over_load))
        target_selectivity = clamp01(0.30 + 0.45 * self.tension + 0.25 * self.novelty)

        self.aging_pressure = round(self.aging_pressure + alpha * (target_pressure - self.aging_pressure), 4)
        self.perf_longevity_bias = round(self.perf_longevity_bias + alpha * (target_longevity - self.perf_longevity_bias), 4)
        self.survival_selectivity = round(self.survival_selectivity + alpha * (target_selectivity - self.survival_selectivity), 4)

        if self.last_event and (t - self.last_event["ts"]) > 12.0:
            self.last_event = None

        return self.to_dict()

    def to_dict(self) -> dict:
        return {
            "mode": self.mode,
            "energy": round(self.energy, 4),
            "tension": round(self.tension, 4),
            "novelty": round(self.novelty, 4),
            "density": round(self.density, 4),
            "warmth": round(self.warmth, 4),
            "drift_rate": round(self.drift_rate, 4),
            "aging_pressure": round(self.aging_pressure, 4),
            "perf_longevity_bias": round(self.perf_longevity_bias, 4),
            "survival_selectivity": round(self.survival_selectivity, 4),
            "last_event": self.last_event,
        }
