import { createCvShaper, createParamSmoother } from './cv_util.js';

// Membran-Feld-Engine: schwingende Membran-Modi, Spannung/Dämpfung, Impuls-Anregung,
// langsame organische Drift, Zufalls-Variationen & 3D-Raumverteilung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const MODES = 4;
const MODE_RATIOS = [1.0, 1.593, 2.135, 2.653];
const PARAM_KEYS = ['baseHz', 'tension', 'damping', 'impulse', 'space', 'stereoW', 'level'];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

function wrapTwoPi(a) {
  if (!Number.isFinite(a)) return 0;
  let x = a % TWO_PI;
  if (x < 0) x += TWO_PI;
  return x;
}

function rand01() {
  return Math.random();
}

function randSigned() {
  return Math.random() * 2.0 - 1.0;
}

function randRange(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

function softClip(x, lim = 0.78) {
  if (!Number.isFinite(x)) return 0;
  const a = Math.abs(x);
  const k = lim * 0.72;
  if (a <= k) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = a - k;
  const span = lim - k;
  return sign * (k + span * (over / (over + span)));
}

function findParamValue(params, keys) {
  if (!params || typeof params !== 'object') return undefined;
  for (const k of keys) {
    if (k in params && params[k] !== undefined && params[k] !== null) return params[k];
  }
  const lower = {};
  for (const [k, v] of Object.entries(params)) {
    lower[String(k).toLowerCase()] = v;
  }
  for (const k of keys) {
    const lk = String(k).toLowerCase();
    if (lk in lower && lower[lk] !== undefined && lower[lk] !== null) return lower[lk];
  }
  return undefined;
}

function numParam(params, keys, min, max, fallback) {
  const raw = findParamValue(params, keys);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

function normParam(params, keys, fallbackNorm) {
  const raw = findParamValue(params, keys);
  if (raw === undefined) return fallbackNorm;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackNorm;
  const s = n >= 0 && n <= 1 ? n : n / 100;
  return clamp(s, 0, 1);
}

export function createEngine({ audioCtx, out }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.03, depth: 0.30, maxLfoHz: 1.5 });

  const smoother = createParamSmoother(
    {
      baseHz: 110,
      tension: 0.58,
      damping: 0.46,
      impulse: 0.64,
      space: 0.60,
      stereoW: 0.82,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.55));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  const modePhases = new Float32Array(MODES);
  const modeEnvs = new Float32Array(MODES);
  for (let m = 0; m < MODES; m++) {
    modePhases[m] = randRange(0, TWO_PI);
    modeEnvs[m] = 0.0;
  }

  let slowPhaseA = randRange(0, TWO_PI);
  let slowPhaseB = randRange(0, TWO_PI);
  let strikeTimer = 0.0;
  let nextStrikeSec = randRange(0.28, 0.95);
  let memAz = randSigned() * 0.85;
  let memEl = randSigned() * 0.75;

  let lpL = 0.0;
  let lpR = 0.0;

  function fireStrike(strength = 1.0) {
    const dur = 0.32;
    const s = clamp(strength * randRange(0.7, 1.25), 0.25, 1.35);
    const tailBias = clamp(dur / 0.32, 0.5, 1.5);
    for (let m = 0; m < MODES; m++) {
      const weight = (1.0 / (1.0 + m * 0.55)) * randRange(0.65, 1.2);
      modeEnvs[m] = clamp(Math.max(modeEnvs[m] * 0.3, s * weight * tailBias), 0.15, 1.0);
      modePhases[m] = randRange(0, TWO_PI);
    }
    memAz = randRange(-0.95, 0.95);
    memEl = randRange(-0.85, 0.85);
  }

  fireStrike(0.85);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const baseHz = clamp(smoother.get('baseHz'), 45.0, 660.0);
    const tensionNorm = clamp(smoother.get('tension'), 0.0, 1.0);
    const dampingNorm = clamp(smoother.get('damping'), 0.0, 1.0);
    const impulseNorm = clamp(smoother.get('impulse'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    slowPhaseA = wrapTwoPi(slowPhaseA + TWO_PI * (0.012 + 0.055 * tensionNorm + randSigned() * 0.004) * blockSec);
    slowPhaseB = wrapTwoPi(slowPhaseB + TWO_PI * (0.006 + 0.040 * dampingNorm + randSigned() * 0.004) * blockSec);
    const slowA = Math.sin(slowPhaseA);
    const slowB = Math.sin(slowPhaseB);

    const strikeRate = 0.35 + Math.pow(impulseNorm, 1.15) * 2.6;
    strikeTimer += blockSec * strikeRate;
    if (strikeTimer >= nextStrikeSec) {
      strikeTimer = 0.0;
      fireStrike(randRange(0.55, 1.15));
      nextStrikeSec = randRange(0.22, 1.05) / (0.65 + impulseNorm * 0.85);
    }

    const modeDecays = new Float32Array(MODES);
    const modeIncs = new Float32Array(MODES);
    const tensionScale = 0.75 + tensionNorm * 0.85 + 0.10 * slowA;
    const baseDecaySec = 0.08 + (1.0 - dampingNorm) * 0.55;

    for (let m = 0; m < MODES; m++) {
      const decSec = clamp(baseDecaySec / (1.0 + m * (0.45 + 0.55 * dampingNorm)), 0.025, 0.9);
      modeDecays[m] = Math.exp(-invSr / decSec);
      const mHz = clamp(baseHz * MODE_RATIOS[m] * tensionScale * (1.0 + 0.02 * slowB), 38.0, 4800.0);
      modeIncs[m] = TWO_PI * mHz * invSr;
    }

    const lpHz = clamp(750.0 + (1.0 - dampingNorm) * 3200.0 + 500.0 * slowA, 280.0, 5200.0);
    const lpAlpha = clamp(TWO_PI * lpHz * invSr, 0.02, 0.82);

    const tapL = Math.floor(clamp(sr * (0.055 + 0.18 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.088 + 0.24 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.18 + 0.36 * spaceNorm, 0.0, 0.56);
    const wet = clamp(0.14 + 0.40 * spaceNorm, 0.0, 0.58);
    const dry = 1.0 - 0.25 * wet;
    const spread = 0.2 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    const az = clamp(memAz * (0.2 + stereoNorm * 0.95), -1.0, 1.0);
    const pan = clamp(0.5 + 0.45 * az, 0.03, 0.97);
    const elev = 1.0 + memEl * 0.14 * stereoNorm;
    const itd = Math.round(az * sr * 0.0008);

    for (let i = 0; i < frames; i++) {
      let memSum = 0.0;
      for (let m = 0; m < MODES; m++) {
        modeEnvs[m] *= modeDecays[m];
        const bend = 1.0 + (1.0 - modeEnvs[m]) * (0.06 + 0.14 * tensionNorm);
        modePhases[m] = wrapTwoPi(modePhases[m] + modeIncs[m] * bend);
        const w = (0.34 / (1.0 + m * 0.65)) * (0.65 + 0.35 * impulseNorm);
        memSum += Math.sin(modePhases[m]) * modeEnvs[m] * w;
      }

      const microTex = randSigned() * (0.015 + 0.05 * impulseNorm) * Math.max(modeEnvs[0], modeEnvs[1]);
      const core = softClip((memSum + microTex) * (0.85 + 0.45 * tensionNorm), 0.74);

      const idxItdL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxItdR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxItdL] || 0.0) * 0.15;
      const dItdR = (echoR[idxItdR] || 0.0) * 0.15;

      const rawL = (core * Math.cos(pan * Math.PI * 0.5) + dItdL) * elev;
      const rawR = (core * Math.sin(pan * Math.PI * 0.5) + dItdR) * (2.0 - elev);

      const sL = rawL * (0.5 + spread * 0.5) + rawR * (0.5 - spread * 0.5);
      const sR = rawR * (0.5 + spread * 0.5) + rawL * (0.5 - spread * 0.5);

      const idxL = (echoIdx - tapL + echoLen) % echoLen;
      const idxR = (echoIdx - tapR + echoLen) % echoLen;
      const dL = echoL[idxL] || 0.0;
      const dR = echoR[idxR] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.46 + dR * fb * 0.8 + dL * fb * 0.2, 0.68);
      echoR[echoIdx] = softClip(sR * 0.46 + dL * fb * 0.8 + dR * fb * 0.2, 0.68);
      echoIdx = (echoIdx + 1) % echoLen;

      lpL += lpAlpha * (sL * dry + dL * wet - lpL);
      lpR += lpAlpha * (sR * dry + dR * wet - lpR);

      outL[i] = softClip(lpL * outGain, 0.78);
      outR[i] = softClip(lpR * outGain, 0.78);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });
      smoother.setTargets({
        baseHz: clamp(
          numParam(params, ['BASE_HZ', 'base_hz', 'baseHz', 'F0', 'f0'], 45, 660, 110) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          45,
          660
        ),
        tension: clamp(normParam(params, ['TENSION', 'tension'], 0.58) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        damping: clamp(normParam(params, ['DAMPING', 'damping'], 0.46) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        impulse: clamp(normParam(params, ['IMPULSE', 'impulse'], 0.64) + 0.08 * (shaped.n3 - 0.5), 0, 1),
        space: normParam(params, ['SPACE', 'space'], 0.60),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.82),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        fireStrike(randRange(0.75, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'STRIKE' || actionKey === 'PULSE' || actionKey === 'TRIG') {
        fireStrike(randRange(0.85, 1.25));
      }
    },
    onGate() {
      fireStrike(randRange(0.8, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
