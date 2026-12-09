import { createCvShaper, createParamSmoother } from './cv_util.js';

// Grobe Portierung von magma.cpp ins 3D-Raum- & Atmosphären-Setup:
// Zähe Lava-Faltung, Funken-/Knistern-Impulse, Plasma-Überschläge, Eruption & 3D-Ortung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['lavaSpd', 'crackle', 'plasma', 'heatLp', 'space', 'stereoW', 'level'];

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

function softClip(x, lim = 0.75) {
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
      lavaSpd: 0.42,
      crackle: 0.55,
      plasma: 0.40,
      heatLp: 950,
      space: 0.52,
      stereoW: 0.75,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.5));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let lavaPhase = randRange(0, TWO_PI);
  let plasmaPhase = randRange(0, TWO_PI);
  let slowPhase = randRange(0, TWO_PI);
  let crackleEnv = 0.0;
  let eruptEnv = 0.0;
  let sparkAz = randSigned() * 0.85;
  let plasmaEl = randSigned() * 0.75;

  let lpL = 0.0;
  let lpR = 0.0;

  function triggerEruption(strength = 1.0) {
    const s = clamp(strength * randRange(0.7, 1.25), 0.3, 1.35);
    eruptEnv = clamp(Math.max(eruptEnv * 0.35, s), 0.25, 1.0);
    crackleEnv = clamp(Math.max(crackleEnv * 0.35, s), 0.25, 1.0);
    sparkAz = randRange(-0.95, 0.95);
    plasmaEl = randRange(-0.85, 0.85);
  }

  triggerEruption(0.7);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const lavaNorm = clamp(smoother.get('lavaSpd'), 0.0, 1.0);
    const crackNorm = clamp(smoother.get('crackle'), 0.0, 1.0);
    const plasmaNorm = clamp(smoother.get('plasma'), 0.0, 1.0);
    const heatHz = clamp(smoother.get('heatLp'), 160.0, 3200.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    slowPhase = wrapTwoPi(slowPhase + TWO_PI * (0.015 + 0.06 * lavaNorm + randSigned() * 0.005) * blockSec);
    const slowDrift = Math.sin(slowPhase);

    if (rand01() < (1.5 + crackNorm * 28.0) * blockSec) {
      crackleEnv = clamp(0.45 + 0.55 * rand01(), 0.15, 1.0);
      if (rand01() < 0.35) {
        sparkAz = randRange(-0.95, 0.95);
      }
    }

    const lavaInc = TWO_PI * (42.0 + lavaNorm * 65.0 + slowDrift * 6.0) * invSr;
    const plasmaInc = TWO_PI * (880.0 + eruptEnv * 1600.0 + randSigned() * 40.0) * invSr;
    const crackDecay = Math.exp(-blockSec / 0.005);
    const eruptDecay = Math.exp(-blockSec / 0.28);
    const lpAlpha = clamp(TWO_PI * (heatHz * (0.7 + 0.6 * eruptEnv)) * invSr, 0.02, 0.80);

    const tapL = Math.floor(clamp(sr * (0.045 + 0.16 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.075 + 0.22 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.14 + 0.34 * spaceNorm, 0.0, 0.52);
    const wet = clamp(0.10 + 0.38 * spaceNorm, 0.0, 0.54);
    const dry = 1.0 - 0.25 * wet;
    const spread = 0.25 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    const az = clamp(sparkAz * (0.25 + 0.75 * stereoNorm), -1.0, 1.0);
    const elev = 1.0 + plasmaEl * 0.14 * stereoNorm;
    const itd = Math.round(az * sr * 0.00075);

    for (let i = 0; i < frames; i++) {
      eruptEnv *= eruptDecay;
      crackleEnv *= crackDecay;

      lavaPhase = wrapTwoPi(lavaPhase + lavaInc * (0.85 + 0.3 * eruptEnv));
      plasmaPhase = wrapTwoPi(plasmaPhase + plasmaInc);

      const rawLava = Math.sin(lavaPhase) * (1.4 + lavaNorm * 2.2);
      const lava = softClip(rawLava, 0.65) * 0.28;

      const spark = randSigned() * crackleEnv * 0.26 * crackNorm * randRange(0.75, 1.2);
      const arcGate = rand01() < (0.02 + plasmaNorm * 0.08) ? 1.0 : 0.25;
      const plasma = Math.sin(plasmaPhase) * arcGate * eruptEnv * 0.20 * plasmaNorm;

      const idxItdL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxItdR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxItdL] || 0.0) * 0.14;
      const dItdR = (echoR[idxItdR] || 0.0) * 0.14;

      const sL = (lava + spark * (0.5 - spread) + plasma * (0.5 + spread) + dItdL) * elev;
      const sR = (lava + spark * (0.5 + spread) + plasma * (0.5 - spread) + dItdR) * (2.0 - elev);

      const idxL = (echoIdx - tapL + echoLen) % echoLen;
      const idxR = (echoIdx - tapR + echoLen) % echoLen;
      const dL = echoL[idxL] || 0.0;
      const dR = echoR[idxR] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.46 + dR * fb * 0.8 + dL * fb * 0.2, 0.66);
      echoR[echoIdx] = softClip(sR * 0.46 + dL * fb * 0.8 + dR * fb * 0.2, 0.66);
      echoIdx = (echoIdx + 1) % echoLen;

      lpL += lpAlpha * (sL * dry + dL * wet - lpL);
      lpR += lpAlpha * (sR * dry + dR * wet - lpR);

      outL[i] = softClip(lpL * outGain, 0.75);
      outR[i] = softClip(lpR * outGain, 0.75);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });
      smoother.setTargets({
        lavaSpd: clamp(normParam(params, ['LAVA_SPD', 'lava_spd', 'lavaSpd'], 0.42) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        crackle: clamp(normParam(params, ['CRACKLE', 'crackle'], 0.55) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        plasma: clamp(normParam(params, ['PLASMA', 'plasma'], 0.40) + 0.08 * (shaped.n3 - 0.5), 0, 1),
        heatLp: clamp(
          numParam(params, ['HEAT_LP', 'heat_lp', 'heatLp'], 160, 3200, 950) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          160,
          3200
        ),
        space: normParam(params, ['SPACE', 'space'], 0.52),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.75),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        triggerEruption(randRange(0.7, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'ERUPT') {
        triggerEruption(randRange(0.85, 1.25));
      }
    },
    onGate() {
      triggerEruption(randRange(0.8, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
