from dataclasses import dataclass
import math
import random


def _tanh(x: float) -> float:
    return math.tanh(max(-10.0, min(10.0, x)))


@dataclass
class NodeConfig:
    units: int = 24
    leak: float = 0.22
    spectral_gain: float = 1.06
    plasticity_rate: float = 0.0025
    weight_decay: float = 0.0035
    target_energy: float = 0.32
    noise_amp: float = 0.055
    cv_smooth: float = 0.22
    gate_threshold: float = 0.55
    seed: int = 42


class NeuronNode:
    """Einzelner dynamischer Knoten mit homöostatischer Plastizität und Sättigungsschutz."""

    def __init__(self, node_id: str, role: str = "reservoir", config: NodeConfig | None = None):
        self.node_id = node_id
        self.role = role
        self.cfg = config or NodeConfig()
        self.rng = random.Random(self.cfg.seed)

        n = self.cfg.units
        self.state: list[float] = [self.rng.uniform(-0.35, 0.35) for _ in range(n)]
        self.slow_trace: list[float] = [self.rng.uniform(-0.2, 0.2) for _ in range(n)]
        self.unit_rates: list[float] = [self.rng.uniform(0.65, 1.45) for _ in range(n)]
        self.unit_phases: list[float] = [self.rng.uniform(0.0, 2.0 * math.pi) for _ in range(n)]

        self.weights: list[list[float]] = [
            [
                self.rng.uniform(-0.75, 0.75) / math.sqrt(max(1, n)) if i != j else 0.0
                for j in range(n)
            ]
            for i in range(n)
        ]

        self.cv_in: list[float] = [0.0, 0.0, 0.0, 0.0]
        self.gate_in: list[float] = [0.0, 0.0]
        self.cv_out: list[float] = [0.0, 0.0, 0.0, 0.0]
        self.gate_out: int = 0
        self.energy: float = sum(abs(v) for v in self.state) / max(1, len(self.state))
        self._elapsed: float = 0.0
        self._gate_hold: int = 0

    def set_inputs(self, cv_in: list[float] | None = None, gate_in: list[float] | None = None) -> None:
        if cv_in is not None:
            for i in range(4):
                self.cv_in[i] = max(-1.0, min(1.0, float(cv_in[i]))) if i < len(cv_in) else 0.0
        if gate_in is not None:
            for i in range(2):
                self.gate_in[i] = 1.0 if (i < len(gate_in) and gate_in[i] > 0.5) else 0.0

    def inject_impulse(self, strength: float = 0.65) -> None:
        for i in range(self.cfg.units):
            delta = self.rng.uniform(-strength, strength)
            self.state[i] = max(-0.92, min(0.92, self.state[i] + delta))
            self.slow_trace[i] = max(-0.92, min(0.92, self.slow_trace[i] + 0.55 * delta))
        self.energy = sum(abs(v) for v in self.state) / max(1, self.cfg.units)

    def step(self, dt: float, clock_tick: bool = False, macro_mod: float = 0.0) -> None:
        cfg = self.cfg
        n = cfg.units
        step_scale = min(1.5, max(0.05, dt * 20.0))
        self._elapsed += dt

        role_drive = 1.15 if ("europi" in self.role.lower() or "bridge" in self.role.lower()) else 1.0
        gate_pulse = 0.22 * (self.gate_in[0] + self.gate_in[1]) + (0.18 * role_drive if clock_tick else 0.0)

        next_state: list[float] = [0.0] * n
        for i in range(n):
            recurrent = sum(self.weights[i][j] * self.state[j] for j in range(n))
            drift_osc = 0.09 * math.sin(0.31 * self.unit_rates[i] * self._elapsed + self.unit_phases[i])
            ext_drive = (
                self.cv_in[i % 4] * 0.45
                + macro_mod * 0.25
                + gate_pulse * (0.85 if i % 2 == 0 else 0.25)
                + drift_osc
            )
            noise = self.rng.gauss(0.0, cfg.noise_amp)
            raw_in = cfg.spectral_gain * recurrent + 0.30 * self.slow_trace[i] + ext_drive + noise
            target = _tanh(raw_in * 0.78)

            alpha = min(0.85, cfg.leak * self.unit_rates[i] * step_scale)
            next_state[i] = (1.0 - alpha) * self.state[i] + alpha * target

            slow_alpha = min(0.35, 0.035 * step_scale)
            self.slow_trace[i] = (1.0 - slow_alpha) * self.slow_trace[i] + slow_alpha * next_state[i]

        mean_abs = sum(abs(v) for v in next_state) / max(1, n)

        # Homöostatischer Regler: bremst ab, sobald Energie über target_energy steigt
        err = cfg.target_energy - mean_abs
        homeo = max(-1.5, min(1.5, err * 4.0))
        over_damp = max(0.0, (mean_abs - cfg.target_energy) * 0.06) if mean_abs > cfg.target_energy else 0.0

        # Direkte Dämpfung auf next_state & slow_trace bei Übersteuerung, damit Energie nicht auf 1.0 festklebt
        if mean_abs > max(0.15, cfg.target_energy + 0.08):
            excess = mean_abs - (cfg.target_energy + 0.08)
            damp_factor = max(0.72, 1.0 - min(0.28, excess * 0.45 * step_scale))
            for i in range(n):
                next_state[i] *= damp_factor
                self.slow_trace[i] *= max(0.85, 1.0 - min(0.15, excess * 0.25 * step_scale))
            mean_abs = sum(abs(v) for v in next_state) / max(1, n)

        self.energy = mean_abs

        lr = cfg.plasticity_rate * step_scale
        decay = (cfg.weight_decay + over_damp) * step_scale

        if lr > 0.0 or decay > 0.0:
            for i in range(n):
                si = next_state[i]
                row = self.weights[i]
                for j in range(n):
                    if i == j:
                        continue
                    hebb = lr * (si * next_state[j] * 0.6 + 0.25 * homeo * next_state[j])
                    w_new = row[j] + hebb - decay * row[j]
                    row[j] = max(-1.15, min(1.15, w_new))

        self.state = next_state

        q = max(1, n // 4)
        slow_q = sum(self.slow_trace[0:q]) / q
        in0 = self.cv_in[0] if len(self.cv_in) > 0 else 0.0
        in1 = self.cv_in[1] if len(self.cv_in) > 1 else 0.0
        in2 = self.cv_in[2] if len(self.cv_in) > 2 else 0.0
        in3 = self.cv_in[3] if len(self.cv_in) > 3 else 0.0
        seed_phase = (self.cfg.seed % 97) * 0.13
        raw_cvs = [
            _tanh(sum(self.state[0:q]) / q * 2.1 + in0 * 0.55 + 0.42 * math.sin(0.75 * self._elapsed + seed_phase)),
            _tanh(sum(self.state[q : 2 * q]) / q * 2.1 + in1 * 0.55 + 0.42 * math.cos(0.52 * self._elapsed + seed_phase * 1.7)),
            _tanh((sum(self.state[2 * q : 3 * q]) / q * 1.65) + (slow_q * 1.75) + in2 * 0.55 + 0.35 * math.sin(0.31 * self._elapsed + seed_phase * 2.3)),
            _tanh((mean_abs - cfg.target_energy) * 3.6 + in3 * 0.55 + 0.45 * math.sin(0.43 * self._elapsed + 1.1 + seed_phase)),
        ]
        s = max(0.18, min(0.85, cfg.cv_smooth * step_scale))
        for k in range(4):
            self.cv_out[k] = (1.0 - s) * self.cv_out[k] + s * raw_cvs[k]

        # Kurzer Gate-Puls statt Dauer-High
        if self._gate_hold > 0:
            self._gate_hold -= 1
            self.gate_out = 1
        else:
            if clock_tick and mean_abs > 0.14:
                self._gate_hold = 2
                self.gate_out = 1
            else:
                self.gate_out = 0
