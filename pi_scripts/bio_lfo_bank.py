import math
import random


class PiModule:
    def __init__(self, seed: int = 101):
        self.seed = seed
        self.rng = random.Random(seed)
        self.phases = [0.0, 1.2, 2.5, 4.1]

    def setup(self):
        self.rng = random.Random(self.seed)
        self.phases = [self.rng.random() * 6.2831853 for _ in range(4)]

    def step(
        self,
        dt: float,
        clock_tick: bool,
        cv_in: list[float],
        gate_in: bool = False,
        params: dict | None = None,
        brain: dict | None = None,
    ) -> dict:
        p = params or {}
        b = brain or {}
        rate_scale = max(0.1, min(3.0, float(p.get("RATE_SCALE", 100.0)) / 100.0))
        jitter_amt = max(0.0, min(1.0, float(p.get("JITTER", 35.0)) / 100.0))
        harm_amt = max(0.0, min(1.0, float(p.get("HARMONIC", 25.0)) / 100.0))
        b_drive = float(b.get("drive", 0.0) or 0.0)
        b_ten = float(b.get("tension", 0.0) or 0.0)

        eff_rate_scale = rate_scale * max(0.25, 1.0 + 0.35 * b_drive + 0.20 * b_ten)
        eff_jitter = max(0.0, min(1.5, jitter_amt + 0.25 * abs(b_drive)))
        eff_harm = max(0.0, min(1.0, harm_amt + 0.20 * b_ten))

        c0 = float(cv_in[0]) if len(cv_in) > 0 else 0.0
        c1 = float(cv_in[1]) if len(cv_in) > 1 else 0.0
        rates = [
            (0.13 + 0.25 * abs(c0)) * eff_rate_scale,
            (0.29 + 0.40 * abs(c1)) * eff_rate_scale,
            (0.07 + 0.15 * (0.5 + 0.5 * c0)) * eff_rate_scale,
            (0.61 + 0.80 * abs(c1)) * eff_rate_scale,
        ]
        out_cv = []
        w1 = max(0.0, 1.0 - eff_harm)
        for idx, r in enumerate(rates):
            self.phases[idx] = (self.phases[idx] + 2.0 * math.pi * r * dt) % (2.0 * math.pi)
            val = w1 * math.sin(self.phases[idx]) + eff_harm * math.sin(self.phases[idx] * 2.0 + idx)
            out_cv.append(round(max(-1.0, min(1.0, val)), 4))

        if clock_tick or gate_in:
            jitter = (self.rng.random() - 0.5) * eff_jitter
            self.phases[3] = (self.phases[3] + jitter) % (2.0 * math.pi)

        return {"cv": out_cv, "gate": bool(clock_tick)}
