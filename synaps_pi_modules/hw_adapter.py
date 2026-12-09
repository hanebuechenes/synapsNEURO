"""Hardware-Adapter für synapsPI (MicroPython / EuroPi).

In synapsNeuro wird step() direkt vom Runner aufgerufen.
Auf der synapsPI-Hardware verbindest du Clock-In, CV-In und CV/Gate-Out
mit denselben Methoden setup() und step(dt, clock_tick, cv_in, gate_in).
"""
import time


class SynapsPiHardwareRunner:
    def __init__(self, module_obj, read_clock_fn=None, read_cv_fn=None, write_cv_fn=None, write_gate_fn=None):
        self.mod = module_obj
        self.read_clock_fn = read_clock_fn or (lambda: False)
        self.read_cv_fn = read_cv_fn or (lambda: [0.0, 0.0, 0.0, 0.0])
        self.write_cv_fn = write_cv_fn or (lambda vals: None)
        self.write_gate_fn = write_gate_fn or (lambda active: None)
        self.mod.setup()

    def run_loop(self, hz: float = 50.0):
        period = 1.0 / max(1.0, hz)
        last = time.monotonic()
        while True:
            now = time.monotonic()
            dt = max(0.001, min(0.2, now - last))
            last = now
            clk = bool(self.read_clock_fn())
            cv_in = self.read_cv_fn()
            out = self.mod.step(dt=dt, clock_tick=clk, cv_in=cv_in, gate_in=clk)
            self.write_cv_fn(out.get("cv", [0.0, 0.0, 0.0, 0.0]))
            self.write_gate_fn(bool(out.get("gate", False)))
            sleep_for = period - (time.monotonic() - now)
            if sleep_for > 0:
                time.sleep(sleep_for)
