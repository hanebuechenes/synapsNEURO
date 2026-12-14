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
        base_mut = max(0.02, min(0.65, float(p.get("MUTATE_PROB", 18.0)) / 100.0))
        target_len = max(4, min(16, int(round(float(p.get("STEPS", len(self.pattern)))))))
        if len(self.pattern) != target_len:
            if len(self.pattern) > target_len:
                self.pattern = self.pattern[:target_len]
            else:
                while len(self.pattern) < target_len:
                    self.pattern.append(1 if (len(self.pattern) % 3 == 0) else 0)
            if sum(self.pattern) == 0:
                self.pattern[0] = 1
            self.step_pos %= target_len

        b_nov = float(b.get("novelty", 0.0) or 0.0)
        b_drive = float(b.get("drive", 0.0) or 0.0)
        mut_prob = max(
            0.02,
            min(0.65, base_mut + abs(float(cv_in[0]) if cv_in else 0.0) * 0.25 + 0.15 * max(0.0, b_nov)),
        )
        gate_out = False
        if clock_tick or gate_in:
            self.step_pos = (self.step_pos + 1) % len(self.pattern)
            if self.step_pos == 0:
                self._mutate_pattern(mut_prob)
            gate_out = bool(self.pattern[self.step_pos] or (abs(b_drive) > 0.85 and clock_tick))

        density = sum(self.pattern) / len(self.pattern)
        pos_norm = (self.step_pos / max(1, len(self.pattern) - 1)) * 2.0 - 1.0
        cv_out = [
            round(pos_norm, 4),
            round(density * 2.0 - 1.0, 4),
            round(1.0 if gate_out else -0.6, 4),
            round((self.rng.random() * 2.0 - 1.0) * density, 4),
        ]
        return {"cv": cv_out, "gate": gate_out}
