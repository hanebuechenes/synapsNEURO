import { createCvShaper, createParamSmoother } from './cv_util.js';

// Grobe Portierung von lorenz_rauschen.cpp ins 3D-Raum- & Atmosphären-Setup:
// Lorenz-Attraktor, chaotische Rausch-/Filter-Bewegung, Kick-Impuls & 3D-Ortung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['chaosSpd', 'noiseAmt', 'filterHz', 'rhoDrift', 'space', 'stereoW', 'level'];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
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
      chaosSpd: 0.52,
      noiseAmt: 0.62,
      filterHz: 1450,
      rhoDrift: 0.48,
      space: 0.66,
      stereoW: 0.84,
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

  let lx = 0.1;
  let ly = 0.0;
  let lz = 0.0;
  let kickEnv = 0.0;
  let lpL = 0.0;
  let lpR = 0.0;

  function kickAttractor(strength = 1.0) {
    const s = clamp(strength * randRange(0.7, 1.3), 0.3, 1.5);
    lx += randSigned() * 1.8 * s;
    ly += randSigned() * 1.8 * s;
    kickEnv = clamp(Math.max(kickEnv * 0.35, s), 0.2, 1.0);
  }

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const spdNorm = clamp(smoother.get('chaosSpd'), 0.0, 1.0);
    const noiseNorm = clamp(smoother.get('noiseAmt'), 0.0, 1.0);
    const filterHz = clamp(smoother.get('filterHz'), 220.0, 4200.0);
    const rhoNorm = clamp(smoother.get('rhoDrift'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    const dt = clamp((0.0012 + spdNorm * 0.0065) * (frames / 128.0), 0.0005, 0.014);
    const sigma = 10.0;
    const rho = 24.0 + rhoNorm * 10.0;
    const beta = 8.0 / 3.0;

    const dx = sigma * (ly - lx);
    const dy = lx * (rho - lz) - ly;
    const dz = lx * ly - beta * lz;
    lx += dx * dt;
    ly += dy * dt;
    lz += dz * dt;

    if (!Number.isFinite(lx) || !Number.isFinite(ly) || !Number.isFinite(lz) ||
        Math.abs(lx) > 35.0 || Math.abs(ly) > 35.0 || Math.abs(lz) > 60.0) {
      lx = 0.1;
      ly = 0.0;
      lz = 0.0;
    }

    const normX = clamp(0.5 + lx / 36.0, 0.0, 1.0);
    const normY = clamp(0.5 + ly / 36.0, 0.0, 1.0);
    const normZ = clamp(lz / 50.0, 0.0, 1.0);

    const lpAlphaL = clamp(TWO_PI * filterHz * (0.6 + 0.8 * normX) * invSr, 0.015, 0.82);
    const lpAlphaR = clamp(TWO_PI * filterHz * (0.6 + 0.8 * normY) * invSr, 0.015, 0.82);
    const kickDec = Math.exp(-blockSec / 0.065);

    const tapL = Math.floor(clamp(sr * (0.060 + 0.18 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.098 + 0.24 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.18 + 0.36 * spaceNorm, 0.0, 0.56);
    const wet = clamp(0.16 + 0.40 * spaceNorm, 0.0, 0.58);
    const dry = 1.0 - 0.25 * wet;
    const spread = 0.25 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    const az = clamp((normX - 0.5) * 2.0 * (0.25 + 0.75 * stereoNorm), -1.0, 1.0);
    const elev = 1.0 + (normZ - 0.5) * 0.24 * stereoNorm;
    const itd = Math.round(az * sr * 0.0008);

    for (let i = 0; i < frames; i++) {
      kickEnv *= kickDec;

      const nL = randSigned() * (0.28 * noiseNorm + 0.14 * kickEnv) * randRange(0.85, 1.15);
      const nR = randSigned() * (0.28 * noiseNorm + 0.14 * kickEnv) * randRange(0.85, 1.15);

      lpL += lpAlphaL * (nL - lpL);
      lpR += lpAlphaR * (nR - lpR);

      const idxItdL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxItdR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxItdL] || 0.0) * 0.15;
      const dItdR = (echoR[idxItdR] || 0.0) * 0.15;

      const rawL = (lpL + dItdL) * elev;
      const rawR = (lpR + dItdR) * (2.0 - elev);

      const sL = rawL * (0.5 + spread * 0.5) + rawR * (0.5 - spread * 0.5);
      const sR = rawR * (0.5 + spread * 0.5) + rawL * (0.5 - spread * 0.5);

      const idxL = (echoIdx - tapL + echoLen) % echoLen;
      const idxR = (echoIdx - tapR + echoLen) % echoLen;
      const dL = echoL[idxL] || 0.0;
      const dR = echoR[idxR] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.46 + dR * fb * 0.8 + dL * fb * 0.2, 0.68);
      echoR[echoIdx] = softClip(sR * 0.46 + dL * fb * 0.8 + dR * fb * 0.2, 0.68);
      echoIdx = (echoIdx + 1) % echoLen;

      outL[i] = softClip((sL * dry + dL * wet) * outGain, 0.75);
      outR[i] = softClip((sR * dry + dR * wet) * outGain, 0.75);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });
      smoother.setTargets({
        chaosSpd: clamp(normParam(params, ['CHAOS_SPD', 'chaos_spd', 'chaosSpd'], 0.52) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        noiseAmt: clamp(normParam(params, ['NOISE_AMT', 'noise_amt', 'noiseAmt'], 0.62) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        filterHz: clamp(
          numParam(params, ['FILTER_HZ', 'filter_hz', 'filterHz'], 220, 4200, 1450) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          220,
          4200
        ),
        rhoDrift: clamp(normParam(params, ['RHO_DRIFT', 'rho_drift', 'rhoDrift'], 0.48) + 0.08 * (shaped.n3 - 0.5), 0, 1),
        space: normParam(params, ['SPACE', 'space'], 0.66),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.84),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        kickAttractor(randRange(0.7, 1.2));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'KICK_TRG' || actionKey === 'KICK') {
        kickAttractor(randRange(0.85, 1.3));
      }
    },
    onGate() {
      kickAttractor(randRange(0.8, 1.2));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
