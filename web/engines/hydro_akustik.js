import { createCvShaper, createParamSmoother } from './cv_util.js';

// Hydro-Akustik-Welt im 3D-Raum:
// Strömung, Wirbel, Rohr-Resonanz, Kavitationsblasen mit Tonhöhen-Sweep,
// langsame organische Drift, Zufallsfaktoren & 3D-Raumortung (ITD/ILD/Space).
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['flowHz', 'cavitAmt', 'vortexRt', 'pipeLp', 'space', 'stereoW', 'level'];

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
  const shapeCv = createCvShaper({ slewSec: 0.04, depth: 0.30, maxLfoHz: 1.4 });

  const smoother = createParamSmoother(
    {
      flowHz: 82,
      cavitAmt: 0.64,
      vortexRt: 0.58,
      pipeLp: 1650,
      space: 0.72,
      stereoW: 0.86,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(24576, Math.floor(sr * 1.65));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let flowPhase = randRange(0, TWO_PI);
  let vortexPhase = randRange(0, TWO_PI);
  let bubblePhase = randRange(0, TWO_PI);
  let slowPhaseA = randRange(0, TWO_PI);
  let slowPhaseB = randRange(0, TWO_PI);

  let surgeEnv = 0.0;
  let bubbleEnv = 0.0;
  let bubbleFreqHz = randRange(650, 2200);
  let bubbleAz = randSigned() * 0.85;
  let bubbleEl = randSigned() * 0.75;

  let turbL = 0.0;
  let turbR = 0.0;
  let lpL = 0.0;
  let lpR = 0.0;
  let hpL = 0.0;
  let hpR = 0.0;

  function triggerSurge(strength = 1.0) {
    const s = clamp(strength * randRange(0.65, 1.25), 0.2, 1.3);
    surgeEnv = clamp(Math.max(surgeEnv * 0.35, s), 0.2, 1.0);
    bubbleEnv = clamp(Math.max(bubbleEnv * 0.3, s), 0.25, 1.0);
    bubbleFreqHz = randRange(520.0, 2650.0);
    bubbleAz = randRange(-0.95, 0.95);
    bubbleEl = randRange(-0.8, 0.8);
    bubblePhase = 0.0;
  }

  triggerSurge(0.7);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const flowHz = clamp(smoother.get('flowHz'), 40.0, 260.0);
    const cavitNorm = clamp(smoother.get('cavitAmt'), 0.0, 1.0);
    const vortexNorm = clamp(smoother.get('vortexRt'), 0.0, 1.0);
    const pipeLpHz = clamp(smoother.get('pipeLp'), 250.0, 3800.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoNorm = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    // Langsame Strömungs- & Wirbel-Evolution mit zufälligen Mikro-Schwankungen
    const randDriftA = randSigned() * 0.008 * (0.2 + vortexNorm);
    const randDriftB = randSigned() * 0.006 * (0.2 + cavitNorm);
    slowPhaseA = wrapTwoPi(slowPhaseA + TWO_PI * (0.011 + 0.065 * vortexNorm + randDriftA) * blockSec);
    slowPhaseB = wrapTwoPi(slowPhaseB + TWO_PI * (0.005 + 0.042 * cavitNorm + randDriftB) * blockSec);
    vortexPhase = wrapTwoPi(vortexPhase + TWO_PI * (0.12 + vortexNorm * 1.65) * blockSec);

    const slowA = Math.sin(slowPhaseA);
    const slowB = Math.sin(slowPhaseB);
    const vortexWave = 0.5 + 0.5 * Math.sin(vortexPhase);
    const eddyMod = Math.sin(vortexPhase + 0.7 * slowA);

    const effFlowHz = clamp(flowHz * (1.0 + 0.24 * slowA + 0.14 * eddyMod * vortexNorm), 28.0, 680.0);
    const vortexHz = clamp(effFlowHz * (1.65 + 1.35 * vortexWave + 0.45 * slowB), 55.0, 1800.0);

    const flowInc = TWO_PI * effFlowHz * invSr;
    const vortexInc = TWO_PI * vortexHz * invSr;

    const surgeDecay = Math.exp(-blockSec / (0.18 + 0.35 * (0.5 + 0.5 * slowB)));
    const bubbleDecay = Math.exp(-blockSec / (0.010 + 0.022 * cavitNorm));

    const turbCutHz = clamp(260.0 + 1900.0 * (0.5 + 0.5 * vortexWave) * (0.3 + 0.7 * vortexNorm), 120.0, 3600.0);
    const turbAlpha = clamp(TWO_PI * turbCutHz * invSr, 0.01, 0.75);

    const effLpHz = clamp(pipeLpHz * (0.65 + 0.65 * (0.5 + 0.5 * slowA)), 180.0, 4800.0);
    const lpAlpha = clamp(TWO_PI * effLpHz * invSr, 0.015, 0.80);
    const hpAlpha = clamp(TWO_PI * 20.0 * invSr, 0.0005, 0.03);

    const tapL = Math.floor(clamp(sr * (0.12 + 0.20 * spaceNorm + 0.03 * slowA), 48, echoLen - 32));
    const tapR = Math.floor(clamp(sr * (0.20 + 0.26 * spaceNorm - 0.03 * slowB), 48, echoLen - 32));
    const fb = clamp(0.24 + 0.35 * spaceNorm, 0.0, 0.58);
    const wet = clamp(0.20 + 0.40 * spaceNorm, 0.0, 0.58);
    const dry = 1.0 - 0.28 * wet;
    const spread = 0.25 + 0.45 * stereoNorm;
    const outGain = Math.pow(levelNorm, 0.72) * 0.75;

    // 3D-Lokalisation für Kavitationsblasen (ITD + ILD + Elevation)
    const bAz = clamp(bubbleAz * (0.2 + stereoNorm * 0.95), -1.0, 1.0);
    const bPan = clamp(0.5 + 0.45 * bAz, 0.03, 0.97);
    const bElev = 1.0 + bubbleEl * 0.14 * stereoNorm;
    const bGainL = Math.cos(bPan * Math.PI * 0.5) * bElev;
    const bGainR = Math.sin(bPan * Math.PI * 0.5) * (2.0 - bElev);
    const bItd = Math.round(bAz * sr * 0.0008);

    for (let i = 0; i < frames; i++) {
      flowPhase = wrapTwoPi(flowPhase + flowInc);
      vortexPhase = wrapTwoPi(vortexPhase + vortexInc);

      surgeEnv *= surgeDecay;
      bubbleEnv *= bubbleDecay;

      // Kollabierende Kavitationsblasen mit zufälliger Tonhöhe, Stärke & 3D-Richtung
      const spawnProb = (0.00025 + 0.0042 * cavitNorm) * (0.35 + 0.65 * vortexWave) * (0.5 + 0.5 * (0.5 + 0.5 * slowB));
      if (rand01() < spawnProb) {
        bubbleEnv = clamp(0.35 + 0.65 * Math.pow(rand01(), 1.2), 0.15, 1.0);
        bubbleFreqHz = clamp(360.0 + 2550.0 * rand01() * (0.45 + 0.55 * cavitNorm), 200.0, 3600.0);
        bubbleAz = randRange(-0.95, 0.95);
        bubbleEl = randRange(-0.85, 0.85);
        bubblePhase = 0.0;
      }

      const curBubHz = bubbleFreqHz * (0.72 + 0.58 * bubbleEnv + randSigned() * 0.015);
      bubblePhase = wrapTwoPi(bubblePhase + TWO_PI * curBubHz * invSr);

      // Gefiltertes Strömungs-/Wirbelrauschen mit zufälliger Mikro-Textur
      const nRaw = randSigned() * (0.85 + 0.3 * rand01());
      turbL += turbAlpha * (nRaw * (0.6 + 0.4 * eddyMod) - turbL);
      turbR += turbAlpha * (nRaw * (0.6 - 0.4 * eddyMod) - turbR);

      const flowBody = Math.sin(flowPhase) * (0.06 + 0.14 * surgeEnv) * (0.45 + 0.55 * (0.5 + 0.5 * slowA));
      const vortexTone = Math.sin(vortexPhase) * (0.04 + 0.12 * vortexNorm) * (0.3 + 0.7 * vortexWave);
      const bubPop = Math.sin(bubblePhase) * bubbleEnv * 0.22 * (0.3 + 0.7 * cavitNorm);

      const bIdxL = (echoIdx - Math.max(0, bItd) + echoLen) % echoLen;
      const bIdxR = (echoIdx - Math.max(0, -bItd) + echoLen) % echoLen;
      const bEchoL = (echoL[bIdxL] || 0.0) * 0.16;
      const bEchoR = (echoR[bIdxR] || 0.0) * 0.16;

      const sigL = flowBody * (0.5 - spread * 0.35) +
        vortexTone * (0.5 - spread * 0.5) +
        (bubPop + bEchoL) * bGainL +
        turbL * (0.16 + 0.24 * vortexNorm);
      const sigR = flowBody * (0.5 + spread * 0.35) +
        vortexTone * (0.5 + spread * 0.5) +
        (bubPop + bEchoR) * bGainR +
        turbR * (0.16 + 0.24 * vortexNorm);

      const sL = sigL * (0.5 + spread * 0.5) + sigR * (0.5 - spread * 0.5);
      const sR = sigR * (0.5 + spread * 0.5) + sigL * (0.5 - spread * 0.5);

      const idxL = (echoIdx - tapL + echoLen) % echoLen;
      const idxR = (echoIdx - tapR + echoLen) % echoLen;
      const dL = echoL[idxL] || 0.0;
      const dR = echoR[idxR] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.50 + dR * fb * 0.82 + dL * fb * 0.18, 0.65);
      echoR[echoIdx] = softClip(sR * 0.50 + dL * fb * 0.82 + dR * fb * 0.18, 0.65);
      echoIdx = (echoIdx + 1) % echoLen;

      lpL += lpAlpha * (sL * dry + dL * wet - lpL);
      lpR += lpAlpha * (sR * dry + dR * wet - lpR);

      hpL += hpAlpha * (lpL - hpL);
      hpR += hpAlpha * (lpR - hpR);

      outL[i] = softClip((lpL - hpL * 0.25) * outGain, 0.75);
      outR[i] = softClip((lpR - hpR * 0.25) * outGain, 0.75);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });

      const flowHz = clamp(
        numParam(params, ['FLOW_HZ', 'flow_hz', 'flowHz'], 40, 260, 82) *
          Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
        40,
        260
      );
      const cavitAmt = clamp(normParam(params, ['CAVIT_AMT', 'cavit_amt', 'cavitAmt'], 0.64) + 0.08 * (shaped.n1 - 0.5), 0.0, 1.0);
      const vortexRt = clamp(normParam(params, ['VORTEX_RT', 'vortex_rt', 'vortexRt'], 0.58) + 0.08 * (shaped.n2 - 0.5), 0.0, 1.0);
      const pipeLp = clamp(numParam(params, ['PIPE_LP', 'pipe_lp', 'pipeLp'], 250, 3800, 1650) * (1.0 + 0.25 * (shaped.n3 - 0.5)), 250, 3800);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.72), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.86), 0.0, 1.0);
      const level = clamp(normParam(params, ['LEVEL', 'level'], 0.72), 0.0, 1.0);

      smoother.setTargets({ flowHz, cavitAmt, vortexRt, pipeLp, space, stereoW, level });

      if (Math.abs(cv1) > 0.82) {
        triggerSurge(randRange(0.7, 1.15));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'SURGE_TRG' || actionKey === 'SURGE') {
        triggerSurge(randRange(0.85, 1.25));
      }
    },
    onGate() {
      triggerSurge(randRange(0.8, 1.15));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
