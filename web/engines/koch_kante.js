import { createCvShaper, createParamSmoother } from './cv_util.js';

// Grobe Portierung von koch_kante.cpp ins 3D-Raum- & Atmosphären-Setup:
// Stufenweise Koch-Faltung, organische Drift, Zufalls-Variationen & 3D-Ortung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['baseHz', 'stages', 'edgeAmt', 'driftRt', 'space', 'stereoW', 'level'];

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

function kochFold(x, stages, amt) {
  let y = clamp(x, -1.0, 1.0);
  const sCount = Math.max(1, Math.min(4, Math.round(stages)));
  const gain = 1.0 + amt * 1.45;
  for (let s = 0; s < sCount; s++) {
    y *= gain * (1.0 + 0.12 * s);
    while (y > 1.0 || y < -1.0) {
      if (y > 1.0) y = 2.0 - y;
      if (y < -1.0) y = -2.0 - y;
    }
    y = y * (1.0 - 0.15 * amt) + Math.sin(y * Math.PI * 0.5) * (0.15 * amt);
  }
  return clamp(y, -1.0, 1.0);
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
      baseHz: 130,
      stages: 3,
      edgeAmt: 0.56,
      driftRt: 0.35,
      space: 0.62,
      stereoW: 0.78,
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

  let phase = randRange(0, TWO_PI);
  let lfoPhase = randRange(0, TWO_PI);
  let slowPhase = randRange(0, TWO_PI);
  let foldEnv = 0.0;
  let edgeAz = randSigned() * 0.8;
  let edgeEl = randSigned() * 0.75;

  let lpL = 0.0;
  let lpR = 0.0;

  function triggerFoldPulse(strength = 1.0) {
    foldEnv = clamp(Math.max(foldEnv * 0.35, strength * randRange(0.7, 1.2)), 0.2, 1.0);
    edgeAz = randRange(-0.95, 0.95);
    edgeEl = randRange(-0.85, 0.85);
  }

  triggerFoldPulse(0.75);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const baseHz = clamp(smoother.get('baseHz'), 65.0, 440.0);
    const stages = Math.max(1, Math.min(4, Math.round(smoother.get('stages'))));
    const edgeNorm = clamp(smoother.get('edgeAmt'), 0.0, 1.0);
    const driftNorm = clamp(smoother.get('driftRt'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    slowPhase = wrapTwoPi(slowPhase + TWO_PI * (0.012 + 0.05 * driftNorm + randSigned() * 0.005) * blockSec);
    lfoPhase = wrapTwoPi(lfoPhase + TWO_PI * (0.05 + driftNorm * 0.45) * blockSec);

    const slowDrift = Math.sin(slowPhase);
    const lfoWave = 0.5 + 0.5 * Math.sin(lfoPhase);

    const incL = TWO_PI * baseHz * (1.0 + Math.sin(lfoPhase) * 0.014 * driftNorm + 0.008 * slowDrift) * invSr;
    const incR = TWO_PI * baseHz * (1.004 - Math.sin(lfoPhase) * 0.014 * driftNorm - 0.008 * slowDrift) * invSr;
    const foldDecay = Math.exp(-blockSec / (0.14 + 0.16 * (0.5 + 0.5 * slowDrift)));
    const lpAlpha = clamp(TWO_PI * (1200.0 + 2400.0 * edgeNorm + 600.0 * foldEnv) * invSr, 0.02, 0.80);

    const tapL = Math.floor(clamp(sr * (0.055 + 0.16 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.088 + 0.22 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.18 + 0.36 * spaceNorm, 0.0, 0.54);
    const wet = clamp(0.14 + 0.40 * spaceNorm, 0.0, 0.54);
    const dry = 1.0 - 0.25 * wet;
    const spread = 0.2 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    const az = clamp(edgeAz * (0.2 + stereoNorm * 0.95), -1.0, 1.0);
    const pan = clamp(0.5 + 0.45 * az, 0.03, 0.97);
    const elev = 1.0 + edgeEl * 0.14 * stereoNorm;
    const itd = Math.round(az * sr * 0.00075);

    let pR = wrapTwoPi(phase + 0.5);

    for (let i = 0; i < frames; i++) {
      phase = wrapTwoPi(phase + incL);
      pR = wrapTwoPi(pR + incR);
      foldEnv *= foldDecay;

      if (rand01() < (0.0001 + 0.0012 * driftNorm)) {
        edgeAz = randRange(-0.95, 0.95);
        edgeEl = randRange(-0.8, 0.8);
      }

      const amt = clamp(edgeNorm * (0.55 + 0.45 * foldEnv) + randSigned() * 0.015 * driftNorm, 0.0, 1.0);
      const wL = kochFold(Math.sin(phase), stages, amt) * 0.30;
      const wR = kochFold(Math.sin(pR), stages, amt) * 0.30;

      const idxL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxL] || 0.0) * 0.14;
      const dItdR = (echoR[idxR] || 0.0) * 0.14;

      const rawL = (wL + dItdL) * (0.55 + 0.45 * Math.cos(pan * Math.PI * 0.5) * elev);
      const rawR = (wR + dItdR) * (0.55 + 0.45 * Math.sin(pan * Math.PI * 0.5) * (2.0 - elev));

      const sL = rawL * (0.5 + spread * 0.5) + rawR * (0.5 - spread * 0.5);
      const sR = rawR * (0.5 + spread * 0.5) + rawL * (0.5 - spread * 0.5);

      const eIdxL = (echoIdx - tapL + echoLen) % echoLen;
      const eIdxR = (echoIdx - tapR + echoLen) % echoLen;
      const dL = echoL[eIdxL] || 0.0;
      const dR = echoR[eIdxR] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.45 + dR * fb * 0.82 + dL * fb * 0.18, 0.66);
      echoR[echoIdx] = softClip(sR * 0.45 + dL * fb * 0.82 + dR * fb * 0.18, 0.66);
      echoIdx = (echoIdx + 1) % echoLen;

      lpL += lpAlpha * (sL * dry + dL * wet - lpL);
      lpR += lpAlpha * (sR * dry + dR * wet - lpR);

      outL[i] = softClip(lpL * outGain, 0.75);
      outR[i] = softClip(lpR * outGain, 0.75);
    }

    phase = wrapTwoPi(phase);
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });
      smoother.setTargets({
        baseHz: clamp(
          numParam(params, ['BASE_HZ', 'base_hz', 'baseHz'], 65, 440, 130) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          65,
          440
        ),
        stages: numParam(params, ['STAGES', 'stages'], 1, 4, 3),
        edgeAmt: clamp(normParam(params, ['EDGE_AMT', 'edge_amt', 'edgeAmt'], 0.56) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        driftRt: clamp(normParam(params, ['DRIFT_RT', 'drift_rt', 'driftRt'], 0.35) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        space: normParam(params, ['SPACE', 'space'], 0.62),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.78),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        triggerFoldPulse(randRange(0.7, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'FOLD_TRG' || actionKey === 'FOLD') {
        triggerFoldPulse(randRange(0.85, 1.25));
      }
    },
    onGate() {
      triggerFoldPulse(randRange(0.8, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
