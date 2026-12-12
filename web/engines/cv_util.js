export function createCvShaper({ slewSec = 0.35, depth = 0.42, maxLfoHz = 2.8 } = {}) {
  let state = [0, 0, 0, 0];
  let lastNow = null;

  return function shapeCv({ now = 0, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5 }) {
    const dt = lastNow === null ? 0.05 : Math.max(0.005, Math.min(0.25, now - lastNow));
    lastNow = now;

    const alpha = 1 - Math.exp(-dt / Math.max(0.03, slewSec));
    const raw = [cv0, cv1, cv2, cv3].map(v =>
      Math.max(-1, Math.min(1, Number.isFinite(v) ? v : 0))
    );

    state = state.map((prev, i) => prev + (raw[i] - prev) * alpha);

    const amt = Math.max(0.05, Math.min(1.0, Number.isFinite(modAmt) ? modAmt : 0.5)) * depth;
    const c = state.map(v => v * amt);

    return {
      c0: c[0], c1: c[1], c2: c[2], c3: c[3],
      n0: Math.max(0, Math.min(1, 0.5 + 0.5 * c[0])),
      n1: Math.max(0, Math.min(1, 0.5 + 0.5 * c[1])),
      n2: Math.max(0, Math.min(1, 0.5 + 0.5 * c[2])),
      n3: Math.max(0, Math.min(1, 0.5 + 0.5 * c[3])),
      amt,
      maxLfoHz
    };
  };
}

export function createParamSmoother(initial = {}, defaultTauSec = 0.04) {
  const cur = { ...initial };
  const target = { ...initial };

  return {
    setTarget(key, val) {
      if (Number.isFinite(val)) {
        target[key] = val;
        if (!(key in cur)) cur[key] = val;
      }
    },
    setTargets(obj = {}) {
      for (const [k, v] of Object.entries(obj)) {
        this.setTarget(k, v);
      }
    },
    stepSample(key, invSr, tauSec = defaultTauSec) {
      const t = target[key];
      if (!Number.isFinite(t)) return cur[key] ?? 0;
      if (!(key in cur) || !Number.isFinite(cur[key])) {
        cur[key] = t;
        return t;
      }
      const alpha = 1 - Math.exp(-invSr / Math.max(0.002, tauSec));
      cur[key] += (t - cur[key]) * alpha;
      return cur[key];
    },
    step(dt, tauSec = defaultTauSec) {
      const safeDt = Math.max(0.001, Math.min(0.5, Number.isFinite(dt) ? dt : 0.05));
      const alpha = 1 - Math.exp(-safeDt / Math.max(0.002, tauSec));
      for (const [k, t] of Object.entries(target)) {
        if (!Number.isFinite(t)) continue;
        if (!(k in cur) || !Number.isFinite(cur[k])) {
          cur[k] = t;
        } else {
          cur[k] += (t - cur[k]) * alpha;
        }
      }
      return cur;
    },
    get(key) {
      return cur[key] ?? target[key] ?? 0;
    }
  };
}
