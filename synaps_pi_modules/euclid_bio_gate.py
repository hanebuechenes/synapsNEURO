import random


class PiModule:
    def __init__(self, seed: int = 202):
        self.seed = seed
        self.rng = random.Random(seed)
        self.step_pos = 0
        self.pattern = [1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0]

    def setup(self):
        self.rng = random.Random(self.seed)
        self.step_pos = 0
        self._mutate_pattern(0.25)

    def _mutate_pattern(self, prob: float):
        for i in range(len(self.pattern)):
            if self.rng.random() < prob:
                self.pattern[i] = 1 - self.pattern[i]
        if sum(self.pattern) == 0:
            self.pattern[0] = 1

    def step(self, dt: float, clock_tick: bool, cv_in: list[float], gate_in: bool = False) -> dict:
        mut_prob = max(0.02, min(0.65, 0.08 + abs(float(cv_in[0]) if cv_in else 0.0) * 0.4))
        gate_out = False
        if clock_tick:
            self.step_pos = (self.step_pos + 1) % len(self.pattern)
            if self.step_pos == 0:
                self._mutate_pattern(mut_prob)
            gate_out = bool(self.pattern[self.step_pos])

        density = sum(self.pattern) / len(self.pattern)
        pos_norm = (self.step_pos / max(1, len(self.pattern) - 1)) * 2.0 - 1.0
        cv_out = [
            round(pos_norm, 4),
            round(density * 2.0 - 1.0, 4),
            round(1.0 if gate_out else -0.6, 4),
            round((self.rng.random() * 2.0 - 1.0) * density, 4),
        ]
        return {"cv": cv_out, "gate": gate_out}
