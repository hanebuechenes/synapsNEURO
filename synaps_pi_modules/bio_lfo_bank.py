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

    def step(self, dt: float, clock_tick: bool, cv_in: list[float], gate_in: bool = False) -> dict:
        c0 = float(cv_in[0]) if len(cv_in) > 0 else 0.0
        c1 = float(cv_in[1]) if len(cv_in) > 1 else 0.0
        rates = [
            0.13 + 0.25 * abs(c0),
            0.29 + 0.40 * abs(c1),
            0.07 + 0.15 * (0.5 + 0.5 * c0),
            0.61 + 0.80 * abs(c1),
        ]
        out_cv = []
        for idx, r in enumerate(rates):
            self.phases[idx] = (self.phases[idx] + 2.0 * math.pi * r * dt) % (2.0 * math.pi)
            val = 0.75 * math.sin(self.phases[idx]) + 0.25 * math.sin(self.phases[idx] * 2.0 + idx)
            out_cv.append(round(max(-1.0, min(1.0, val)), 4))

        if clock_tick or gate_in:
            jitter = (self.rng.random() - 0.5) * 0.35
            self.phases[3] = (self.phases[3] + jitter) % (2.0 * math.pi)

        return {"cv": out_cv, "gate": bool(clock_tick)}
