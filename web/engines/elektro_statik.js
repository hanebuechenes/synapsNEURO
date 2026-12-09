import { createCvShaper, createParamSmoother } from './cv_util.js';

// Elektrostatik- & Hochspannungs-Klangwelt:
// Kondensator-Aufladung, Korona-Entladungen, Funken-Knistern, Netz-/Trafo-Brummen & weites Stereo-Echo
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['chargeRt', 'coronaHz', 'sparkDens', 'humAmt', 'space', 'stereoW', 'level'];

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
  const shapeCv = createCvShaper({ slewSec: 0.025, depth: 0.35, maxLfoHz: 2.0 });

  const smoother = createParamSmoother(
    {
      chargeRt: 0.50,
      coronaHz: 520,
      sparkDens: 0.55,
      humAmt: 0.35,
      space: 0.58,
      stereoW: 0.78,
      level: 0.72,
    },
    0.01
  );

  const bufSize = 512;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.35));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let charge = 0.25;
  let arcEnv = 0.7;
  let burstEnv = 0.5;
  let humPhase = 0.0;
  let hum2Phase = 0.7;
  let coronaPhase = 0.0;
  let driftPhase = 0.0;

  let lpL = 0.0;
  let lpR = 0.0;
  let hpL = 0.0;
  let hpR = 0.0;

  function triggerArc(strength = 1.0) {
    const s = clamp(strength, 0.2, 1.3);
    arcEnv = clamp(Math.max(arcEnv * 0.25, s), 0.2, 1.0);
    burstEnv = clamp(Math.max(burstEnv * 0.3, s * 0.95), 0.15, 1.0);
    charge = 0.04;
  }

  triggerArc(0.95);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.01);
    }

    const chargeRt = clamp(smoother.get('chargeRt'), 0.0, 1.0);
    const coronaHz = clamp(smoother.get('coronaHz'), 80.0, 1400.0);
    const sparkDens = clamp(smoother.get('sparkDens'), 0.0, 1.0);
    const humAmt = clamp(smoother.get('humAmt'), 0.0, 1.0);
    const space = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoW = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const level = clamp(smoother.get('level'), 0.0, 1.0);

    // Kondensator-Aufladung bis zum Überschlag (gesteuert durch CHARGE_RT)
    const chargeRate = 0.12 + Math.pow(chargeRt, 1.15) * 3.6;
    charge += blockSec * chargeRate;
    if (charge >= 1.0) {
      triggerArc(0.55 + 0.45 * charge);
    }

    driftPhase = wrapTwoPi(driftPhase + TWO_PI * (0.08 + chargeRt * 0.9) * blockSec);
    const drift = Math.sin(driftPhase);

    const humInc = TWO_PI * 100.0 * invSr;
    const hum2Inc = TWO_PI * (50.0 + 1.5 * drift) * invSr;
    const arcFreq = clamp(coronaHz * (0.75 + 0.65 * charge + 0.25 * drift), 60.0, 3200.0);
    const arcInc = TWO_PI * arcFreq * invSr;

    const arcDecay = Math.exp(-blockSec / Math.max(0.02 + chargeRt * 0.22, 0.015));
    const burstDecay = Math.exp(-blockSec / Math.max(0.015 + sparkDens * 0.18, 0.012));

    const lpHz = clamp(900.0 + sparkDens * 7500.0 + arcEnv * 2800.0, 400.0, 11000.0);
    const lpAlpha = clamp((TWO_PI * lpHz) / (sr + TWO_PI * lpHz), 0.02, 0.92);
    const hpAlpha = clamp(TWO_PI * 38.0 * invSr, 0.001, 0.06);

    const tapL = Math.floor(clamp(sr * (0.04 + 0.32 * space), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.075 + 0.44 * space), 24, echoLen - 32));
    const fb = clamp(space * (0.20 + 0.36 * chargeRt), 0.0, 0.58);
    const wet = clamp(space * 0.62, 0.0, 0.65);
    const dry = 1.0 - 0.15 * wet;
    const sideGain = 0.1 + stereoW * 1.65;
    const outGain = Math.pow(level, 0.72) * 0.68;

    for (let i = 0; i < frames; i++) {
      humPhase = wrapTwoPi(humPhase + humInc);
      hum2Phase = wrapTwoPi(hum2Phase + hum2Inc);
      coronaPhase = wrapTwoPi(coronaPhase + arcInc);

      arcEnv *= arcDecay;
      burstEnv *= burstDecay;

      // 1) Netz- & Trafo-Brummen (HUM_AMT)
      const humRaw = Math.sin(humPhase) * 0.7 + Math.sin(hum2Phase) * 0.3;
      const hum = softClip(humRaw * (1.0 + humAmt * 2.5), 0.7) * (0.05 + 0.55 * humAmt);

      // 2) Funken & statisches Knistern (SPARK_DENS + Aufladung)
      const sparkProb = (0.0005 + Math.pow(sparkDens, 1.2) * 0.032) * (0.35 + 0.65 * charge + 0.5 * burstEnv);
      const spark = rand01() < sparkProb
        ? randSigned() * (0.35 + 0.65 * rand01()) * (0.25 + 0.95 * sparkDens)
        : 0.0;
      const staticNoise = randSigned() * (0.02 + 0.24 * sparkDens * (0.3 + 0.7 * burstEnv));

      // 3) Korona-Entladung & Auflade-Spannung (CORONA_HZ + CHARGE_RT)
      const coronaWave = Math.sin(coronaPhase + hum * 3.5);
      const corona = softClip(coronaWave * (0.2 + 0.8 * arcEnv + 0.35 * charge), 0.75) * (0.18 + 0.45 * arcEnv);

      const sigL = hum + corona + spark + staticNoise;
      const sigR = hum * 0.92 - corona * 0.85 - spark * 0.92 + staticNoise * (0.85 + 0.3 * drift);

      lpL += lpAlpha * (sigL - lpL);
      lpR += lpAlpha * (sigR - lpR);

      hpL += hpAlpha * (lpL - hpL);
      hpR += hpAlpha * (lpR - hpR);

      const fL = lpL - hpL * 0.4;
      const fR = lpR - hpR * 0.4;

      const mid = 0.5 * (fL + fR);
      const side = 0.5 * (fL - fR) * sideGain;
      const sL = mid + side;
      const sR = mid - side;

      const dL = echoL[(echoIdx - tapL + echoLen) % echoLen] || 0.0;
      const dR = echoR[(echoIdx - tapR + echoLen) % echoLen] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.52 + dR * fb, 0.72);
      echoR[echoIdx] = softClip(sR * 0.52 + dL * fb, 0.72);
      echoIdx = (echoIdx + 1) % echoLen;

      const mixL = sL * dry + dL * wet;
      const mixR = sR * dry + dR * wet;

      outL[i] = softClip(mixL * outGain, 0.78);
      outR[i] = softClip(mixR * outGain, 0.78);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.35, 0, 0.4) });

      const chargeRt = clamp(normParam(params, ['CHARGE_RT', 'charge_rt', 'chargeRt'], 0.50) + 0.10 * (shaped.n1 - 0.5), 0.0, 1.0);
      const coronaHz = clamp(
        numParam(params, ['CORONA_HZ', 'corona_hz', 'coronaHz'], 80, 1400, 520) *
          Math.pow(2, clamp(cv0 * 0.30 * shaped.amt, -0.45, 0.45)),
        60,
        1800
      );
      const sparkDens = clamp(normParam(params, ['SPARK_DENS', 'spark_dens', 'sparkDens'], 0.55) + 0.10 * (shaped.n2 - 0.5), 0.0, 1.0);
      const humAmt = clamp(normParam(params, ['HUM_AMT', 'hum_amt', 'humAmt'], 0.35), 0.0, 1.0);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.58) + 0.10 * (shaped.n3 - 0.5), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.78), 0.0, 1.0);
      const level = clamp(normParam(params, ['LEVEL', 'level'], 0.72), 0.0, 1.0);

      smoother.setTargets({ chargeRt, coronaHz, sparkDens, humAmt, space, stereoW, level });

      if (Math.abs(cv1) > 0.8) {
        triggerArc(1.0);
      }
    },
    onAction(actionKey) {
      if (actionKey === 'ARC_TRG' || actionKey === 'ARC') {
        triggerArc(1.15);
      }
    },
    onGate() {
      triggerArc(1.05);
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
