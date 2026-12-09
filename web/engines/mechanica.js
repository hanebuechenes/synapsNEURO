import { createCvShaper, createParamSmoother } from './cv_util.js';

// Mechanica-Engine: sample-genaue Hüllkurven für Relais-Ticken, Kontakt-Prellen,
// Zahnrad-Rattern, Dampf-Zischen & 3D-Raumverteilung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['tickBpm', 'bounce', 'gearHz', 'steam', 'space', 'stereoW', 'level'];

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
      tickBpm: 0.50,
      bounce: 0.55,
      gearHz: 110,
      steam: 0.35,
      space: 0.48,
      stereoW: 0.75,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.45));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let sampleCounter = 0;
  let nextTickSample = Math.max(240, Math.floor(sr * 0.25));
  let tickEnv = 0.0;
  let bounceEnv = 0.0;
  let steamEnv = 0.0;
  let gearPhase = randRange(0, TWO_PI);
  let slowPhase = randRange(0, TWO_PI);
  let relayAz = randSigned() * 0.8;
  let relayEl = randSigned() * 0.6;

  let lpL = 0.0;
  let lpR = 0.0;

  function triggerRelay(strength = 1.0) {
    const s = clamp(strength * randRange(0.8, 1.25), 0.35, 1.35);
    tickEnv = clamp(Math.max(tickEnv * 0.25, s), 0.35, 1.0);
    bounceEnv = clamp(Math.max(bounceEnv * 0.25, s * randRange(0.75, 1.15)), 0.3, 1.0);
    steamEnv = clamp(Math.max(steamEnv * 0.3, s * 0.75), 0.2, 1.0);
    relayAz = randRange(-0.9, 0.9);
    relayEl = randRange(-0.75, 0.75);
    sampleCounter = 0;
  }

  triggerRelay(0.9);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const bpmNorm = clamp(smoother.get('tickBpm'), 0.0, 1.0);
    const bounceNorm = clamp(smoother.get('bounce'), 0.0, 1.0);
    const gearHz = clamp(smoother.get('gearHz'), 45.0, 360.0);
    const steamNorm = clamp(smoother.get('steam'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    slowPhase = wrapTwoPi(slowPhase + TWO_PI * (0.015 + 0.06 * bpmNorm) * blockSec);
    const slowDrift = Math.sin(slowPhase);

    // Pro-Sample-Zerfallsraten (kein Block-Sprung-Kollaps!)
    const tickDecayS = Math.exp(-invSr / 0.018);
    const bounceDecayS = Math.exp(-invSr / 0.035);
    const steamDecayS = Math.exp(-invSr / 0.16);

    const periodSec = clamp(0.75 - bpmNorm * 0.58 + slowDrift * 0.03, 0.11, 0.95);
    const periodSamples = Math.max(240, Math.floor(periodSec * sr));

    const gearInc = TWO_PI * clamp(gearHz * (1.0 + 0.04 * slowDrift), 35.0, 500.0) * invSr;
    const lpAlpha = clamp(TWO_PI * 4200.0 * invSr, 0.04, 0.85);

    const tapL = Math.floor(clamp(sr * (0.045 + 0.14 * spaceNorm), 24, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.075 + 0.19 * spaceNorm), 24, echoLen - 32));
    const fb = clamp(0.14 + 0.30 * spaceNorm, 0.0, 0.48);
    const wet = clamp(0.10 + 0.32 * spaceNorm, 0.0, 0.48);
    const dry = 1.0 - 0.18 * wet;
    const spread = 0.25 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.65) * 0.85;

    const az = clamp(relayAz * (0.25 + 0.75 * stereoNorm), -1.0, 1.0);
    const elev = 1.0 + relayEl * 0.12 * stereoNorm;
    const itd = Math.round(az * sr * 0.0007);

    for (let i = 0; i < frames; i++) {
      sampleCounter += 1;
      if (sampleCounter >= nextTickSample) {
        sampleCounter = 0;
        nextTickSample = Math.max(240, Math.floor(periodSamples * randRange(0.82, 1.18)));
        tickEnv = clamp(0.75 + 0.25 * rand01(), 0.4, 1.0);
        if (rand01() < (0.35 + 0.60 * bounceNorm)) {
          bounceEnv = clamp(0.6 + 0.4 * rand01(), 0.3, 1.0);
        }
        if (rand01() < 0.45) {
          relayAz = randRange(-0.9, 0.9);
          relayEl = randRange(-0.75, 0.75);
        }
      }

      if (rand01() < (0.00003 + steamNorm * 0.00025)) {
        steamEnv = Math.max(steamEnv, randRange(0.5, 0.95));
      }

      tickEnv *= tickDecayS;
      bounceEnv *= bounceDecayS;
      steamEnv *= steamDecayS;
      gearPhase = wrapTwoPi(gearPhase + gearInc);

      // Kontakt-Prellen (Contact Bounce): kleine Impuls-Salven statt zufälligem Einzel-Knistern
      const bounceGate = (bounceEnv > 0.08 && Math.sin(gearPhase * 3.0) > (0.55 - 0.45 * bounceNorm)) ? 1.0 : 0.0;
      const click = (tickEnv * 0.65 + bounceGate * bounceEnv * 0.55) * Math.sin(gearPhase * 7.0 + tickEnv * 4.0) * 0.42;

      // Zahnrad-Rattern: gefaltetes/harmonisches Signal während aktiver Impulse & Grundpuls
      const gearRaw = Math.sin(gearPhase * 4.0) + 0.45 * Math.sin(gearPhase * 8.0);
      const gear = softClip(gearRaw * (0.14 + 0.32 * tickEnv + 0.22 * bounceEnv), 0.7) * 0.45;

      // Dampf-Zischen: geglättetes Rauschen mit Hüllkurve
      const steam = randSigned() * steamEnv * (0.06 + 0.24 * steamNorm);

      const idxItdL = (echoIdx - Math.max(0, itd) + echoLen) % echoLen;
      const idxItdR = (echoIdx - Math.max(0, -itd) + echoLen) % echoLen;
      const dItdL = (echoL[idxItdL] || 0.0) * 0.12;
      const dItdR = (echoR[idxItdR] || 0.0) * 0.12;

      const sL = (click * (0.5 - spread * 0.5) + gear * 0.5 + steam * (0.5 + spread * 0.5) + dItdL) * elev;
      const sR = (click * (0.5 + spread * 0.5) + gear * 0.5 + steam * (0.5 - spread * 0.5) + dItdR) * (2.0 - elev);

      const idxL = (echoIdx - tapL + echoLen) % echoLen;
      const idxR = (echoIdx - tapR + echoLen) % echoLen;
      const dL = echoL[idxL] || 0.0;
      const dR = echoR[idxR] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.48 + dR * fb * 0.8 + dL * fb * 0.2, 0.68);
      echoR[echoIdx] = softClip(sR * 0.48 + dL * fb * 0.8 + dR * fb * 0.2, 0.68);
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
        tickBpm: clamp(normParam(params, ['TICK_BPM', 'tick_bpm', 'tickBpm'], 0.50) + 0.08 * (shaped.n1 - 0.5), 0, 1),
        bounce: clamp(normParam(params, ['BOUNCE', 'bounce'], 0.55) + 0.08 * (shaped.n2 - 0.5), 0, 1),
        gearHz: clamp(
          numParam(params, ['GEAR_HZ', 'gear_hz', 'gearHz'], 45, 360, 110) *
            Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
          45,
          360
        ),
        steam: clamp(normParam(params, ['STEAM', 'steam'], 0.35) + 0.08 * (shaped.n3 - 0.5), 0, 1),
        space: normParam(params, ['SPACE', 'space'], 0.48),
        stereoW: normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.75),
        level: normParam(params, ['LEVEL', 'level'], 0.72),
      });
      if (Math.abs(cv1) > 0.82) {
        triggerRelay(randRange(0.8, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'RELAY_TRG' || actionKey === 'RELAY') {
        triggerRelay(randRange(0.9, 1.25));
      }
    },
    onGate() {
      triggerRelay(randRange(0.85, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
