import { createCvShaper, createParamSmoother } from './cv_util.js';

// Grobe Portierung von jungle.cpp ins 3D-Raum- & Atmosphären-Setup:
// Organische Impulse, Zufallsvariation, feuchter Raumklang & 3D-Ortung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['rate', 'chirp', 'pitchHz', 'humidity', 'space', 'stereoW', 'level'];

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
      rate: 0.50,
      chirp: 0.55,
      pitchHz: 1100,
      humidity: 0.45,
      space: 0.50,
      stereoW: 0.80,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.4));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let pulseTimer = 0.0;
  let nextInterval = randRange(0.25, 0.95);
  let chirpPhase = randRange(0, TWO_PI);
  let chirpEnv = 0.0;
  let chirpHz = 1100.0;
  let chirpAz = randSigned() * 0.8;
  let chirpEl = randSigned() * 0.7;
  let ambPhase = randRange(0, TWO_PI);

  let lpL = 0.0;
  let lpR = 0.0;
  let humLpL = 0.0;
  let humLpR = 0.0;

  function triggerPulse(strength = 1.0) {
    const base = clamp(smoother.get('pitchHz'), 250.0, 2800.0);
    chirpEnv = clamp(Math.max(chirpEnv * 0.3, strength * randRange(0.65, 1.15)), 0.2, 1.0);
    chirpHz = clamp(base * randRange(0.65, 1.55), 180.0, 4600.0);
    chirpAz = randRange(-0.95, 0.95);
    chirpEl = randRange(-0.8, 0.8);
    chirpPhase = 0.0;
  }

  triggerPulse(0.75);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const rateNorm = clamp(smoother.get('rate'), 0.0, 1.0);
    const chirpNorm = clamp(smoother.get('chirp'), 0.0, 1.0);
    const pitchHz = clamp(smoother.get('pitchHz'), 250.0, 2800.0);
    const humNorm = clamp(smoother.get('humidity'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    const rateScale = 0.3 + Math.pow(rateNorm, 1.1) * 2.8;
    pulseTimer += blockSec * rateScale;
    if (pulseTimer >= nextInterval) {
      pulseTimer = 0.0;
      if (rand01() < (0.35 + 0.65 * chirpNorm)) {
        triggerPulse(randRange(0.55, 1.15));
      }
      nextInterval = randRange(0.20, 1.15) / (0.65 + rateNorm * 0.85);
    }

    ambPhase = wrapTwoPi(ambPhase + TWO_PI * (0.04 + 0.14 * humNorm) * blockSec);
    const decay = Math.exp(-blockSec / randRange(0.04, 0.095));
    const lpAlpha = clamp(TWO_PI * (1400.0 + 2600.0 * humNorm) * invSr, 0.02, 0.78);
    const humAlpha = clamp(TWO_PI * (320.0 + 900.0 * humNorm) * invSr, 0.008, 0.45);

    const tapL = Math.floor(clamp(sr * (0.045 + 0.18 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.075 + 0.24 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.14 + 0.36 * spaceNorm, 0.0, 0.56);
    const wet = clamp(0.12 + 0.42 * spaceNorm, 0.0, 0.58);
    const dry = 1.0 - 0.22 * wet;
    const outGain = Math.pow(levelNorm, 0.72) * 0.72;

    const az = clamp(chirpAz * (0.2 + stereoNorm * 0.95), -1.0, 1.0);
    const pan = clamp(0.5 + 0.45 * az, 0.03, 0.97);
    const elev = 1.0 + chirpEl * 0.14 * stereoNorm;
    const gL = Math.cos(pan * Math.PI * 0.5) * elev;
    const gR = Math.sin(pan * Math.PI * 0.5) * (2.0 - elev);
    const itd = Math.round(az * sr * 0.0008);

    for (let i = 0; i < frames; i++) {
      chirpEnv *= decay;
      const instHz = clamp(chirpHz * (1.0 + (1.0 - chirpEnv) * 0.45 + randSigned() * 0.01), 120.0, 5200.0);
      chirpPhase = wrapTwoPi(chirpPhase + TWO_PI * instHz * invSr);

      const tone = Math.sin(chirpPhase) * chirpEnv * (0.16 + 0.32 * chirpNorm);
      const mistRaw = randSigned() * (0.02 + 0.08 * humNorm) * (0.6 + 0.4 * Math.sin(ambPhase));
      humLpL += humAlpha * (mistRaw - humLpL);
      humLpR += humAlpha * (-mistRaw * 0.85 - humLpR);

      const idxL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxL] || 0.0) * 0.18;
      const dItdR = (echoR[idxR] || 0.0) * 0.18;

      const sL = (tone + dItdL) * gL + humLpL;
      const sR = (tone + dItdR) * gR + humLpR;

      const dL = echoL[(echoIdx - tapL + echoLen) % echoLen] || 0.0;
      const dR = echoR[(echoIdx - tapR + echoLen) % echoLen] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.46 + dR * fb * 0.8 + dL * fb * 0.2, 0.68);
      echoR[echoIdx] = softClip(sR * 0.46 + dL * fb * 0.8 + dR * fb * 0.2, 0.68);
      echoIdx = (echoIdx + 1) % echoLen;

      lpL += lpAlpha * (sL * dry + dL * wet - lpL);
      lpR += lpAlpha * (sR * dry + dR * wet - lpR);

      outL[i] = softClip(lpL * outGain, 0.74);
      outR[i] = softClip(lpR * outGain, 0.74);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });
      smoother.setTargets({
        rate: clamp(normParam(params, ['RATE', 'rate'], 0.50) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        chirp: clamp(normParam(params, ['CHIRP', 'chirp'], 0.55) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        pitchHz: clamp(
          numParam(params, ['PITCH_HZ', 'pitch_hz', 'pitchHz'], 250, 2800, 1100) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          250,
          2800
        ),
        humidity: clamp(normParam(params, ['HUMIDITY', 'humidity'], 0.45) + 0.08 * (shaped.n3 - 0.5), 0, 1),
        space: normParam(params, ['SPACE', 'space'], 0.50),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.80),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        triggerPulse(randRange(0.7, 1.1));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'PULSE_TRG' || actionKey === 'PULSE') {
        triggerPulse(randRange(0.85, 1.2));
      }
    },
    onGate() {
      triggerPulse(randRange(0.8, 1.1));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
