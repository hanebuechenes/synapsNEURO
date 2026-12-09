import { createCvShaper, createParamSmoother } from './cv_util.js';

// Elektronik-Innenwelt: Funken, Lichtbogen, Tesla-Entladungen, Spulen & Stromfluss
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['tempo', 'baseHz', 'cutoff', 'decay', 'space', 'stereoW', 'level'];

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

function softClip(x, lim = 0.85) {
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
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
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
  const shapeCv = createCvShaper({ slewSec: 0.02, depth: 0.30, maxLfoHz: 2.5 });

  const initial = {
    tempo: 0.55,
    baseHz: 110,
    cutoff: 1400,
    decay: 0.45,
    space: 0.42,
    stereoW: 0.65,
    level: 0.72,
  };
  const smoother = createParamSmoother(initial, 0.012);

  const bufSize = 512;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.4));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let phCurrent = 0.0;
  let phCoilA = 0.4;
  let phCoilB = 2.1;
  let phTesla = 0.0;
  let phMod = 0.0;

  let eventTimer = 0.0;
  let sceneIdx = 0;
  let arcEnv = 0.7;
  let sparkEnv = 0.6;
  let zapEnv = 0.4;

  let lpL = 0.0;
  let lpR = 0.0;
  let hpL = 0.0;
  let hpR = 0.0;

  function triggerEvent(strength = 1.0) {
    const s = clamp(strength, 0.2, 1.3);
    sceneIdx = (sceneIdx + 1 + Math.floor(rand01() * 3)) % 4;
    arcEnv = clamp(Math.max(arcEnv * 0.3, s), 0.15, 1.0);
    sparkEnv = clamp(Math.max(sparkEnv * 0.25, s), 0.15, 1.0);
    zapEnv = clamp(Math.max(zapEnv * 0.2, s * 0.9), 0.05, 1.0);
  }

  triggerEvent(1.0);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    // Smoother pro Block fortschalten, damit Regleränderungen sofort ankommen
    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const tempo = clamp(smoother.get('tempo'), 0.0, 1.0);
    const baseHz = clamp(smoother.get('baseHz'), 45.0, 520.0);
    const cutoff = clamp(smoother.get('cutoff'), 120.0, 9500.0);
    const decay = clamp(smoother.get('decay'), 0.0, 1.0);
    const space = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoW = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const level = clamp(smoother.get('level'), 0.0, 1.0);

    const rateHz = 0.4 + Math.pow(tempo, 1.15) * 16.0;
    eventTimer += rateHz * blockSec;
    if (eventTimer >= 1.0) {
      eventTimer -= 1.0;
      triggerEvent(0.45 + 0.55 * rand01());
    }

    const fCurr = clamp(baseHz * 0.5, 25.0, 260.0);
    const fCoilA = clamp(baseHz * (1.65 + 0.55 * sceneIdx), 55.0, 1800.0);
    const fCoilB = clamp(baseHz * (2.95 + 0.75 * ((sceneIdx + 1) % 4)), 85.0, 2600.0);
    const fTesla = clamp(baseHz * (7.0 + tempo * 14.0 + sceneIdx * 2.7), 280.0, 8200.0);
    const fMod = clamp(2.0 + tempo * 34.0 + sceneIdx * 5.0, 1.0, 55.0);

    const incCurr = TWO_PI * fCurr * invSr;
    const incCoilA = TWO_PI * fCoilA * invSr;
    const incCoilB = TWO_PI * fCoilB * invSr;
    const incTesla = TWO_PI * fTesla * invSr;
    const incMod = TWO_PI * fMod * invSr;

    const decayTau = 0.02 + Math.pow(decay, 1.25) * 0.95;
    const envDecay = Math.exp(-blockSec / Math.max(decayTau, 0.012));
    const sparkDecay = Math.exp(-blockSec / Math.max(0.01 + decay * 0.12, 0.008));

    const cutHz = clamp(cutoff * (0.3 + 1.25 * arcEnv + 0.45 * sparkEnv), 100.0, 12000.0);
    const lpAlpha = clamp((TWO_PI * cutHz) / (sr + TWO_PI * cutHz), 0.01, 0.92);
    const hpAlpha = clamp(TWO_PI * (50.0 + tempo * 220.0) * invSr, 0.001, 0.10);

    const tapL = Math.floor(clamp(sr * (0.025 + 0.35 * space), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.055 + 0.48 * space), 24, echoLen - 32));
    const fb = clamp(space * (0.22 + 0.42 * decay), 0.0, 0.65);
    const wet = clamp(space * 0.68, 0.0, 0.70);
    const dry = 1.0 - 0.15 * wet;
    const sideGain = 0.05 + stereoW * 1.75;
    const outGain = Math.pow(level, 0.72) * 0.85;

    for (let i = 0; i < frames; i++) {
      arcEnv *= envDecay;
      sparkEnv *= sparkDecay;
      zapEnv *= sparkDecay;

      phCurrent = wrapTwoPi(phCurrent + incCurr);
      phCoilA = wrapTwoPi(phCoilA + incCoilA);
      phCoilB = wrapTwoPi(phCoilB + incCoilB);
      phTesla = wrapTwoPi(phTesla + incTesla);
      phMod = wrapTwoPi(phMod + incMod);

      const lfo = Math.sin(phMod);
      const lfoAbs = Math.abs(lfo);

      const sawCurr = (phCurrent / TWO_PI) * 2.0 - 1.0;
      const strom = softClip((sawCurr * 0.7 + Math.sin(phCurrent) * 0.3) * (1.2 + decay * 2.8), 0.8);

      const spulen = Math.sin(phCoilA + lfo * 1.5) * 0.55 + Math.cos(phCoilB - lfo * 2.0) * 0.45;
      const lichtbogen = softClip(
        (spulen * 0.45 + randSigned() * (0.4 + 0.6 * arcEnv)) * (1.6 + arcEnv * 4.2),
        0.85
      );

      const funkenProb = 0.001 + (0.005 + 0.028 * tempo) * (0.2 + 0.8 * sparkEnv);
      const funken = rand01() < funkenProb
        ? randSigned() * (0.5 + 0.5 * rand01()) * (0.3 + 0.9 * sparkEnv)
        : 0.0;

      const tesla = Math.sin(phTesla + spulen * 2.4) * lfoAbs * (0.15 + 0.6 * zapEnv);
      const knistern = randSigned() * (0.06 + 0.28 * sparkEnv * lfoAbs);

      let sigL = 0.0;
      let sigR = 0.0;

      if (sceneIdx === 0) {
        sigL = lichtbogen * 0.55 + funken + knistern;
        sigR = lichtbogen * 0.55 - funken * 0.9 + tesla * 0.4;
      } else if (sceneIdx === 1) {
        sigL = tesla * 0.72 + spulen * 0.35 + funken * 0.65;
        sigR = -tesla * 0.72 + spulen * 0.35 - funken * 0.65;
      } else if (sceneIdx === 2) {
        sigL = strom * 0.45 + knistern * 1.25 + funken * 0.85;
        sigR = strom * 0.45 - knistern * 1.15 + spulen * 0.25;
      } else {
        sigL = lichtbogen * 0.4 + tesla * 0.45 + funken * 0.95 + strom * 0.2;
        sigR = lichtbogen * 0.4 - tesla * 0.45 - funken * 0.95 + strom * 0.2;
      }

      lpL += lpAlpha * (sigL - lpL);
      lpR += lpAlpha * (sigR - lpR);

      hpL += hpAlpha * (lpL - hpL);
      hpR += hpAlpha * (lpR - hpR);

      const fL = lpL - hpL * 0.5;
      const fR = lpR - hpR * 0.5;

      const mid = 0.5 * (fL + fR);
      const side = 0.5 * (fL - fR) * sideGain;
      const sL = mid + side;
      const sR = mid - side;

      const dL = echoL[(echoIdx - tapL + echoLen) % echoLen] || 0.0;
      const dR = echoR[(echoIdx - tapR + echoLen) % echoLen] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.55 + dR * fb, 0.78);
      echoR[echoIdx] = softClip(sR * 0.55 + dL * fb, 0.78);
      echoIdx = (echoIdx + 1) % echoLen;

      const mixL = sL * dry + dL * wet;
      const mixR = sR * dry + dR * wet;

      outL[i] = softClip(mixL * outGain, 0.85);
      outR[i] = softClip(mixR * outGain, 0.85);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.35, 0, 0.4) });

      const tempo = clamp(normParam(params, ['TEMPO', 'tempo'], 0.55) + 0.08 * (shaped.n1 - 0.5), 0.0, 1.0);
      const baseHz = clamp(
        numParam(params, ['BASE_HZ', 'base_hz', 'baseHz'], 55, 440, 110) *
          Math.pow(2, clamp(cv0 * 0.25 * shaped.amt, -0.4, 0.4)),
        45,
        520
      );
      const cutoff = clamp(
        numParam(params, ['CUTOFF', 'cutoff'], 200, 4200, 1400) *
          Math.pow(2, clamp(cv2 * 0.35 * shaped.amt, -0.6, 0.6)),
        120,
        9500
      );
      const decay = clamp(normParam(params, ['DECAY', 'decay'], 0.45) + 0.08 * (shaped.n2 - 0.5), 0.0, 1.0);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.42) + 0.08 * (shaped.n3 - 0.5), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.65), 0.0, 1.0);
      const level = clamp(normParam(params, ['LEVEL', 'level'], 0.72), 0.0, 1.0);

      smoother.setTargets({ tempo, baseHz, cutoff, decay, space, stereoW, level });

      if (Math.abs(cv1) > 0.8) {
        triggerEvent(1.0);
      }
    },
    onAction(actionKey) {
      if (actionKey === 'STEP_TRG' || actionKey === 'STEP') {
        triggerEvent(1.2);
      }
    },
    onGate() {
      triggerEvent(1.1);
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
