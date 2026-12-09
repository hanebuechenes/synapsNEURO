import { createCvShaper, createParamSmoother } from './cv_util.js';

// Grobe Portierung von magnetband.cpp ins 3D-Raum- & Atmosphären-Setup:
// Wow & Flutter, Bandsättigung, Splice-Impulse, Band-Loop-Echo & 3D-Ortung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['toneHz', 'wowFlt', 'satDrive', 'hissLp', 'loopSp', 'stereoW', 'level'];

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
      toneHz: 130,
      wowFlt: 0.48,
      satDrive: 0.52,
      hissLp: 2100,
      loopSp: 0.62,
      stereoW: 0.75,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const tapeLen = Math.max(24576, Math.floor(sr * 1.5));
  const tapeL = new Float32Array(tapeLen);
  const tapeR = new Float32Array(tapeLen);
  let tapeIdx = 0;

  let wowPhase = randRange(0, TWO_PI);
  let flutterPhase = randRange(0, TWO_PI);
  let dronePhase = randRange(0, TWO_PI);
  let slowPhase = randRange(0, TWO_PI);
  let spliceEnv = 0.0;
  let spliceAz = randSigned() * 0.8;
  let spliceEl = randSigned() * 0.7;

  let lpL = 0.0;
  let lpR = 0.0;

  function triggerSplice(strength = 1.0) {
    spliceEnv = clamp(Math.max(spliceEnv * 0.35, strength * randRange(0.7, 1.25)), 0.25, 1.0);
    spliceAz = randRange(-0.95, 0.95);
    spliceEl = randRange(-0.8, 0.8);
  }

  triggerSplice(0.65);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const toneHz = clamp(smoother.get('toneHz'), 65.0, 440.0);
    const wowNorm = clamp(smoother.get('wowFlt'), 0.0, 1.0);
    const satNorm = clamp(smoother.get('satDrive'), 0.0, 1.0);
    const hissLpHz = clamp(smoother.get('hissLp'), 400.0, 4200.0);
    const loopNorm = clamp(smoother.get('loopSp'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    slowPhase = wrapTwoPi(slowPhase + TWO_PI * (0.012 + 0.05 * wowNorm + randSigned() * 0.004) * blockSec);
    wowPhase = wrapTwoPi(wowPhase + TWO_PI * (0.4 + wowNorm * 2.2) * blockSec);
    flutterPhase = wrapTwoPi(flutterPhase + TWO_PI * (6.5 + wowNorm * 16.0) * blockSec);

    const slowDrift = Math.sin(slowPhase);
    const wowMod = Math.sin(wowPhase) * (0.016 * wowNorm);
    const fltMod = Math.sin(flutterPhase) * (0.006 * wowNorm);

    const inc = TWO_PI * toneHz * (1.0 + wowMod + fltMod + 0.006 * slowDrift) * invSr;
    const spliceDecay = Math.exp(-blockSec / 0.014);
    const lpAlpha = clamp(TWO_PI * (hissLpHz * (0.85 + 0.3 * slowDrift)) * invSr, 0.02, 0.80);

    const tapL = Math.floor(clamp(sr * (0.055 + 0.18 * loopNorm), 24, tapeLen - 32));
    const tapR = Math.floor(clamp(sr * (0.088 + 0.24 * loopNorm), 24, tapeLen - 32));
    const fb = clamp(0.18 + 0.36 * loopNorm, 0.0, 0.54);
    const wet = clamp(0.14 + 0.40 * loopNorm, 0.0, 0.56);
    const dry = 1.0 - 0.25 * wet;
    const spread = 0.2 + 0.45 * stereoNorm;
    const driveGain = 1.0 + satNorm * 2.4;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    const az = clamp(spliceAz * (0.2 + stereoNorm * 0.95), -1.0, 1.0);
    const elev = 1.0 + spliceEl * 0.12 * stereoNorm;
    const itd = Math.round(az * sr * 0.00075);

    for (let i = 0; i < frames; i++) {
      dronePhase = wrapTwoPi(dronePhase + inc);
      spliceEnv *= spliceDecay;

      const raw = Math.sin(dronePhase) * 0.34 + randSigned() * 0.035 * satNorm * randRange(0.75, 1.25);
      const tapeSig = softClip(raw * driveGain, 0.65) * 0.35;
      const splice = randSigned() * spliceEnv * 0.25 * randRange(0.7, 1.2);

      const idxItdL = (tapeIdx - Math.max(0, itd) + tapeLen) % tapeLen;
      const idxItdR = (tapeIdx - Math.max(0, -itd) + tapeLen) % tapeLen;
      const dItdL = (tapeL[idxItdL] || 0.0) * 0.14;
      const dItdR = (tapeR[idxItdR] || 0.0) * 0.14;

      const sL = ((tapeSig + splice) * (0.5 - spread * 0.5) + dItdL) * elev;
      const sR = ((tapeSig + splice) * (0.5 + spread * 0.5) + dItdR) * (2.0 - elev);

      const idxL = (tapeIdx - tapL + tapeLen) % tapeLen;
      const idxR = (tapeIdx - tapR + tapeLen) % tapeLen;
      const dL = tapeL[idxL] || 0.0;
      const dR = tapeR[idxR] || 0.0;

      tapeL[tapeIdx] = softClip(sL * 0.46 + dR * fb * 0.8 + dL * fb * 0.2, 0.66);
      tapeR[tapeIdx] = softClip(sR * 0.46 + dL * fb * 0.8 + dR * fb * 0.2, 0.66);
      tapeIdx = (tapeIdx + 1) % tapeLen;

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
        toneHz: clamp(
          numParam(params, ['TONE_HZ', 'tone_hz', 'toneHz'], 65, 440, 130) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          65,
          440
        ),
        wowFlt: clamp(normParam(params, ['WOW_FLT', 'wow_flt', 'wowFlt'], 0.48) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        satDrive: clamp(normParam(params, ['SAT_DRIVE', 'sat_drive', 'satDrive'], 0.52) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        hissLp: clamp(numParam(params, ['HISS_LP', 'hiss_lp', 'hissLp'], 400, 4200, 2100) * (1.0 + 0.2 * (shaped.n3 - 0.5)), 400, 4200),
        loopSp: normParam(params, ['LOOP_SP', 'loop_sp', 'loopSp'], 0.62),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.75),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        triggerSplice(randRange(0.7, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'SPLICE') {
        triggerSplice(randRange(0.85, 1.25));
      }
    },
    onGate() {
      triggerSplice(randRange(0.8, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
