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
        drift_param = max(0.0, min(1.0, float(p.get("DRIFT_AMT", 45.0)) / 100.0))
        slew_param = max(0.05, min(1.0, float(p.get("SLEW_RATE", 40.0)) / 100.0))
        b_drive = float(b.get("drive", 0.0) or 0.0)
        b_nov = float(b.get("novelty", 0.0) or 0.0)

        drift = (float(cv_in[1]) if len(cv_in) > 1 else 0.0) * (0.5 + drift_param) + b_drive * 0.35
        if clock_tick or gate_in:
            jump = self.rng.choice([-2, -1, 0, 1, 1, 2])
            if (abs(drift) > 0.45 or b_nov > 0.65) and self.rng.random() < max(0.2, drift_param):
                jump = self.rng.choice([-3, 3])
            self.idx = max(0, min(len(self.notes) - 1, self.idx + jump))

        target = self.notes[self.idx]
        alpha = min(1.0, dt * (1.5 + slew_param * 8.0 + abs(drift) * 4.0))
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
