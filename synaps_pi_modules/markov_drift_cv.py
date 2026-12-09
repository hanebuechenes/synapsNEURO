import random


class PiModule:
    def __init__(self, seed: int = 303):
        self.seed = seed
        self.rng = random.Random(seed)
        self.notes = [-0.5, -0.25, 0.0, 0.25, 0.5, 0.75]
        self.idx = 2
        self.slew = 0.0

    def setup(self):
        self.rng = random.Random(self.seed)
        self.idx = len(self.notes) // 2
        self.slew = self.notes[self.idx]

    def step(self, dt: float, clock_tick: bool, cv_in: list[float], gate_in: bool = False) -> dict:
        drift = float(cv_in[1]) if len(cv_in) > 1 else 0.0
        if clock_tick or gate_in:
            jump = self.rng.choice([-2, -1, 0, 1, 1, 2])
            if abs(drift) > 0.45 and self.rng.random() < 0.4:
                jump = self.rng.choice([-3, 3])
            self.idx = max(0, min(len(self.notes) - 1, self.idx + jump))

        target = self.notes[self.idx]
        alpha = min(1.0, dt * (3.0 + abs(drift) * 6.0))
        self.slew += alpha * (target - self.slew)

        return {
            "cv": [
                round(self.slew, 4),
                round(target, 4),
                round(max(-1.0, min(1.0, self.slew * 1.3 - 0.2)), 4),
                round(self.rng.uniform(-0.8, 0.8) if clock_tick else self.slew * 0.5, 4),
            ],
            "gate": bool(clock_tick and (self.idx % 2 == 0)),
        }
