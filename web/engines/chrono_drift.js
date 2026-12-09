import { createCvShaper, createParamSmoother } from './cv_util.js';

// Portierung von engine_chrono_drift.cpp (synapsESP):
// 3 gekoppelte Clocks (1 : 4/3 : 5/3), Drift, Pull-Lock, weiche Hüllkurven & Stereo-Raum
const TWO_PI = Math.PI * 2;
const CLOCKS = 3;
const CLK_RATIOS = [1.0, 1.333333, 1.666667];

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

function softClip(x, lim = 0.78) {
  if (!Number.isFinite(x)) return 0;
  const a = Math.abs(x);
  const k = lim * 0.75;
  if (a <= k) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = a - k;
  const span = lim - k;
  return sign * (k + span * (over / (over + span)));
}

function numParam(params, key, min, max, fallback) {
  if (!params || !(key in params)) return fallback;
  const n = Number(params[key]);
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

function normParam(params, key, fallbackNorm) {
  if (!params || !(key in params)) return fallbackNorm;
  const n = Number(params[key]);
  if (!Number.isFinite(n)) return fallbackNorm;
  return clamp(n / 100, 0, 1);
}

export function createEngine({ audioCtx, out }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.14, depth: 0.55, maxLfoHz: 1.8 });

  const smoother = createParamSmoother(
    {
      tempoHz: 4.0,
      driftAmt: 0.38,
      pullLock: 0.45,
      toneHz: 220,
      decayMs: 95,
      toneLp: 2200,
      space: 0.66,
      stereoW: 0.84,
      level: 0.72,
    },
    0.09
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(8192, Math.floor(sr * 0.45));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  const clkPhases = new Float32Array(CLOCKS);
  const clkEnvs = new Float32Array(CLOCKS);
  let tonePhase = 0.0;
  let lpL = 0.0;
  let lpR = 0.0;
  let pendingSync = false;
  let lastNow = audioCtx.currentTime;

  let liveCfg = {
    tempoHz: 4.0,
    driftAmt: 0.38,
    pullLock: 0.45,
    toneHz: 220,
    decayMs: 95,
    toneLp: 2200,
    space: 0.66,
    stereoW: 0.84,
    level: 0.72,
  };

  function syncClocks() {
    for (let c = 0; c < CLOCKS; c++) {
      clkPhases[c] = 0.0;
      clkEnvs[c] = 1.0;
    }
  }

  syncClocks();

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const cfg = liveCfg;

    if (pendingSync) {
      pendingSync = false;
      syncClocks();
    }

    const clkInc = new Float32Array(CLOCKS);
    for (let c = 0; c < CLOCKS; c++) {
      const driftMul = 1.0 + (c - 1.0) * 0.06 * cfg.driftAmt;
      clkInc[c] = TWO_PI * clamp(cfg.tempoHz * CLK_RATIOS[c] * driftMul, 0.1, 48.0) * invSr;
      clkPhases[c] = wrapTwoPi(clkPhases[c]);
    }

    const decSec = clamp(cfg.decayMs / 1000, 0.015, 0.65);
    const clkDecay = Math.exp(-1.0 / Math.max(decSec * sr, 1.0));
    const lpAlpha = clamp(TWO_PI * clamp(cfg.toneLp, 200, 6500) * invSr, 0.015, 0.80);

    const tapL = Math.floor(clamp(sr * (0.055 + 0.115 * cfg.space), 24, echoLen - 16));
    const tapR = Math.floor(clamp(sr * (0.088 + 0.145 * cfg.space), 24, echoLen - 16));
    const fb = clamp(0.18 + 0.34 * cfg.space, 0.0, 0.52);
    const wet = clamp(0.14 + 0.38 * cfg.space, 0.0, 0.52);
    const spread = 0.20 + 0.55 * cfg.stereoW;

    tonePhase = wrapTwoPi(tonePhase);

    for (let i = 0; i < frames; i++) {
      let sumEnv = 0.0;
      for (let c = 0; c < CLOCKS; c++) {
        const pull = Math.sin(clkPhases[0] - clkPhases[c]) * cfg.pullLock * 0.00025;
        clkPhases[c] += clkInc[c] + pull;
        if (clkPhases[c] >= TWO_PI) {
          clkPhases[c] -= TWO_PI;
          clkEnvs[c] = 1.0;
        }
        clkEnvs[c] *= clkDecay;
        if (Math.abs(clkEnvs[c]) < 1e-24) clkEnvs[c] = 0.0;
        sumEnv += clkEnvs[c];
      }

      const normEnv = clamp(sumEnv / CLOCKS, 0.0, 1.0);
      const pitchHz = clamp(cfg.toneHz * (1.0 + 0.25 * clkEnvs[1] - 0.15 * clkEnvs[2]), 35, 2800);
      tonePhase += TWO_PI * pitchHz * invSr;
      if (tonePhase >= TWO_PI) tonePhase -= TWO_PI;

      const sig = Math.sin(tonePhase) * (0.12 + 0.28 * normEnv);
      const sL = sig * (0.5 - spread * 0.5);
      const sR = sig * (0.5 + spread * 0.5);

      const dL = echoL[(echoIdx - tapL + echoLen) % echoLen] || 0.0;
      const dR = echoR[(echoIdx - tapR + echoLen) % echoLen] || 0.0;

      echoL[echoIdx] = softClip(sL * 0.45 + dR * fb, 0.65);
      echoR[echoIdx] = softClip(sR * 0.45 + dL * fb, 0.65);
      echoIdx = (echoIdx + 1) % echoLen;

      const dry = 1.0 - 0.25 * wet;
      lpL += lpAlpha * ((sL * dry + dL * wet) - lpL);
      lpR += lpAlpha * ((sR * dry + dR * wet) - lpR);

      outL[i] = softClip(lpL * cfg.level * 0.75, 0.75);
      outR[i] = softClip(lpR * cfg.level * 0.75, 0.75);
    }
  };

  proc.connect(out);
  syncClocks();

  return {
    update({ now, f0 = 220, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.6, params = {} }) {
      const dt = Math.max(0.001, Math.min(0.25, now - lastNow));
      lastNow = now;

      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const pitchFactor = Math.pow(2, clamp(cv0 * 0.45 * (0.3 + shaped.amt), -0.75, 0.75));

      const tempoHz = clamp(numParam(params, 'TEMPO_HZ', 0.5, 16, 4.0) + 1.5 * (shaped.n1 - 0.5), 0.25, 22);
      const driftAmt = clamp(normParam(params, 'DRIFT_AMT', 0.38) + 0.20 * (shaped.n2 - 0.5), 0.0, 1.0);
      const pullLock = clamp(normParam(params, 'PULL_LOCK', 0.45) + 0.20 * (shaped.n0 - 0.5), 0.0, 1.0);
      const toneHz = clamp(numParam(params, 'TONE_HZ', 65, 640, Number.isFinite(f0) ? f0 : 220) * pitchFactor, 40, 960);
      const decayMs = numParam(params, 'DECAY_MS', 20, 450, 95);
      const toneLp = clamp(numParam(params, 'TONE_LP', 350, 4200, 2200) * (0.85 + 0.30 * shaped.n0), 250, 5200);
      const space = clamp(normParam(params, 'SPACE', 0.66) + 0.22 * (shaped.n3 - 0.5), 0.0, 1.0);
      const stereoW = clamp(normParam(params, 'STEREO_W', 0.84) + 0.12 * Math.abs(shaped.c3), 0.0, 1.0);
      const level = clamp(normParam(params, 'LEVEL', 0.72), 0.0, 1.0);

      smoother.setTargets({
        tempoHz,
        driftAmt,
        pullLock,
        toneHz,
        decayMs,
        toneLp,
        space,
        stereoW,
        level,
      });

      liveCfg = {
        tempoHz: smoother.get('tempoHz'),
        driftAmt: smoother.get('driftAmt'),
        pullLock: smoother.get('pullLock'),
        toneHz: smoother.get('toneHz'),
        decayMs: smoother.get('decayMs'),
        toneLp: smoother.get('toneLp'),
        space: smoother.get('space'),
        stereoW: smoother.get('stereoW'),
        level: smoother.get('level'),
      };

      if (Math.abs(cv1) > 0.80) {
        pendingSync = true;
      }
      void dt;
    },
    onAction(actionKey) {
      if (actionKey === 'SYNC_TRG') {
        pendingSync = true;
      }
    },
    onGate() {
      pendingSync = true;
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
