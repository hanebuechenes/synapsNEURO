import { createCvShaper, createParamSmoother } from './cv_util.js';

// Grobe Portierung von kaskaden_impuls.cpp ins 3D-Raum- & Atmosphären-Setup:
// Rückkoppelnde Impuls-Kaskaden, variierende Tonhöhen/Stärken, 3D-Ortung (ITD/ILD) & Raum-Echo.
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['feedChaos', 'popPitch', 'noiseBurst', 'decayRt', 'space', 'stereoW', 'level'];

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
      feedChaos: 0.56,
      popPitch: 820,
      noiseBurst: 0.48,
      decayRt: 0.54,
      space: 0.68,
      stereoW: 0.86,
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

  let avalanche = 0.0;
  let popL = 0.0;
  let popR = 0.0;
  let tonePhL = randRange(0, TWO_PI);
  let tonePhR = randRange(0, TWO_PI);
  let popPitchL = 820.0;
  let popPitchR = 960.0;
  let popAz = randSigned() * 0.85;
  let popEl = randSigned() * 0.75;

  let lpL = 0.0;
  let lpR = 0.0;
  let burstLpL = 0.0;
  let burstLpR = 0.0;

  function triggerAvalanche(strength = 1.0) {
    const base = clamp(smoother.get('popPitch'), 180.0, 2800.0);
    avalanche = clamp(Math.max(avalanche * 0.4, strength * randRange(0.75, 1.2)), 0.25, 1.0);
    popL = clamp(0.65 + 0.35 * rand01(), 0.2, 1.0);
    popR = clamp(0.55 + 0.45 * rand01(), 0.2, 1.0);
    popPitchL = clamp(base * randRange(0.75, 1.35), 90.0, 4200.0);
    popPitchR = clamp(base * randRange(0.85, 1.55), 90.0, 4500.0);
    popAz = randRange(-0.95, 0.95);
    popEl = randRange(-0.85, 0.85);
  }

  triggerAvalanche(0.85);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const feedNorm = clamp(smoother.get('feedChaos'), 0.0, 1.0);
    const popHz = clamp(smoother.get('popPitch'), 180.0, 2800.0);
    const burstNorm = clamp(smoother.get('noiseBurst'), 0.0, 1.0);
    const decayNorm = clamp(smoother.get('decayRt'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    const avaDecay = Math.exp(-blockSec / (0.14 + 0.70 * decayNorm));
    const popDecay = Math.exp(-blockSec / (0.014 + 0.025 * decayNorm));
    const lpAlpha = clamp(TWO_PI * (1800.0 + 2600.0 * (0.4 + 0.6 * burstNorm)) * invSr, 0.02, 0.82);
    const burstAlpha = clamp(TWO_PI * (450.0 + 1800.0 * burstNorm) * invSr, 0.01, 0.75);

    const tapL = Math.floor(clamp(sr * (0.055 + 0.16 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.095 + 0.22 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.18 + 0.36 * spaceNorm, 0.0, 0.56);
    const wet = clamp(0.16 + 0.42 * spaceNorm, 0.0, 0.58);
    const dry = 1.0 - 0.24 * wet;
    const spread = 0.25 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    const az = clamp(popAz * (0.2 + stereoNorm * 0.95), -1.0, 1.0);
    const pan = clamp(0.5 + 0.45 * az, 0.03, 0.97);
    const elev = 1.0 + popEl * 0.14 * stereoNorm;
    const itd = Math.round(az * sr * 0.0008);

    for (let i = 0; i < frames; i++) {
      avalanche *= avaDecay;
      popL *= popDecay;
      popR *= popDecay;

      const spawnProb = (0.00035 + 0.0045 * feedNorm) * (0.25 + 0.75 * avalanche);
      if (rand01() < spawnProb) {
        popL = clamp(0.55 + 0.45 * rand01(), 0.2, 1.0);
        popPitchL = clamp(popHz * randRange(0.75, 1.4), 90.0, 4200.0);
        avalanche = clamp(avalanche + (0.10 + 0.18 * feedNorm) * randRange(0.6, 1.2), 0.0, 1.0);
        if (rand01() < 0.45) {
          popAz = randRange(-0.95, 0.95);
          popEl = randRange(-0.85, 0.85);
        }
      }
      if (rand01() < spawnProb * 0.88) {
        popR = clamp(0.55 + 0.45 * rand01(), 0.2, 1.0);
        popPitchR = clamp(popHz * randRange(0.85, 1.55), 90.0, 4500.0);
      }

      const fL = clamp(popPitchL * (0.85 + 0.35 * avalanche), 75.0, 4400.0);
      const fR = clamp(popPitchR * (0.92 + 0.38 * avalanche), 75.0, 4600.0);
      tonePhL = wrapTwoPi(tonePhL + TWO_PI * fL * invSr);
      tonePhR = wrapTwoPi(tonePhR + TWO_PI * fR * invSr);

      const nRaw = randSigned() * avalanche * (0.10 + 0.22 * burstNorm);
      burstLpL += burstAlpha * (nRaw - burstLpL);
      burstLpR += burstAlpha * (nRaw * 0.92 - burstLpR);

      const pL = Math.sin(tonePhL) * popL * 0.24 + burstLpL;
      const pR = Math.sin(tonePhR) * popR * 0.24 + burstLpR;

      const idxItdL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxItdR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxItdL] || 0.0) * 0.16;
      const dItdR = (echoR[idxItdR] || 0.0) * 0.16;

      const rawL = (pL + dItdL) * (0.55 + 0.45 * Math.cos(pan * Math.PI * 0.5) * elev);
      const rawR = (pR + dItdR) * (0.55 + 0.45 * Math.sin(pan * Math.PI * 0.5) * (2.0 - elev));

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

      outL[i] = softClip(lpL * outGain, 0.75);
      outR[i] = softClip(lpR * outGain, 0.75);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });
      smoother.setTargets({
        feedChaos: clamp(normParam(params, ['FEED_CHAOS', 'feed_chaos', 'feedChaos'], 0.56) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        popPitch: clamp(
          numParam(params, ['POP_PITCH', 'pop_pitch', 'popPitch'], 180, 2800, 820) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          180,
          2800
        ),
        noiseBurst: clamp(normParam(params, ['NOISE_BURST', 'noise_burst', 'noiseBurst'], 0.48) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        decayRt: clamp(normParam(params, ['DECAY_RT', 'decay_rt', 'decayRt'], 0.54) + 0.08 * (shaped.n3 - 0.5), 0, 1),
        space: normParam(params, ['SPACE', 'space'], 0.68),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.86),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        triggerAvalanche(randRange(0.75, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'AVALANCHE' || actionKey === 'AVAL') {
        triggerAvalanche(randRange(0.85, 1.25));
      }
    },
    onGate() {
      triggerAvalanche(randRange(0.8, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
