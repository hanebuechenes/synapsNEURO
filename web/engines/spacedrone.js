import { createCvShaper, createParamSmoother } from './cv_util.js';

const SD_TWO_PI = Math.PI * 2;
const OSC_COUNT = 6;
const CHORD_OFFSETS = [0, 7, -5, 12];
const RATIO_BASE = [1.0, 1.0, 1.5, 2.0, 0.75, 1.003];
const SPREAD_CENTS = [-14.0, 13.0, -9.0, 11.0, -7.0, 18.0];
const PARAM_KEYS = ['drone', 'detune', 'sub', 'space', 'sweep', 'root', 'stereo', 'level', 'clkStep'];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

function wrapTwoPi(a) {
  if (!Number.isFinite(a)) return 0;
  let x = a % SD_TWO_PI;
  if (x < 0) x += SD_TWO_PI;
  return x;
}

function softLimit(x, ceiling = 0.52) {
  if (!Number.isFinite(x)) return 0;
  const lim = Math.max(ceiling, 0.05);
  const ax = Math.abs(x);
  const knee = lim * 0.72;
  if (ax <= knee) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = ax - knee;
  const span = lim - knee;
  return sign * (knee + span * (over / (over + span)));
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
  const sr = clamp(audioCtx.sampleRate || 48000, 8000, 192000);
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.04, depth: 0.35, maxLfoHz: 1.5 });

  const smoother = createParamSmoother(
    {
      drone: 0.58,
      detune: 0.42,
      sub: 0.50,
      space: 0.62,
      sweep: 0.46,
      root: 0,
      stereo: 0.70,
      level: 0.65,
      clkStep: 1,
    },
    0.015
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const delayLen = Math.max(8192, Math.floor(sr * 0.25));
  const delayBufL = new Float32Array(delayLen);
  const delayBufR = new Float32Array(delayLen);
  let delayIdx = 0;

  const oscPhase = new Float32Array(OSC_COUNT);
  for (let i = 0; i < OSC_COUNT; i++) {
    oscPhase[i] = i / OSC_COUNT;
  }

  let subPhase = 0.0;
  let lfoA = 0.0;
  let lfoB = 1.7;
  let lfoC = 3.4;

  let lp1 = 0.0;
  let lp2 = 0.0;
  let subLp = 0.0;
  let swellEnv = 0.35;
  let gateEnv = 0.0;
  let chordStep = 0;

  function stepChord(dir = 1) {
    chordStep = (chordStep + dir + 4) % 4;
  }

  function triggerPulse() {
    swellEnv = 1.0;
    gateEnv = 1.0;
  }

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.015);
    }

    const droneNorm = clamp(smoother.get('drone'), 0.0, 1.0);
    const detuneNorm = clamp(smoother.get('detune'), 0.0, 1.0);
    const subNorm = clamp(smoother.get('sub'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const sweepNorm = clamp(smoother.get('sweep'), 0.0, 1.0);
    const rootSemis = Math.round(clamp(smoother.get('root'), -24, 24));
    const stereoNorm = clamp(smoother.get('stereo'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);

    if (gateEnv > 0.001) {
      gateEnv += (1.0 - gateEnv) * clamp(1.0 - Math.exp(-blockSec / 0.015), 0, 1);
      gateEnv *= Math.exp(-blockSec / 0.25);
    } else {
      gateEnv *= Math.exp(-blockSec / 0.25);
    }
    gateEnv = clamp(gateEnv, 0.0, 1.0);
    swellEnv = clamp(swellEnv, 0.15, 1.0);

    const stepA = SD_TWO_PI * (0.035 + sweepNorm * 0.18) * invSr;
    const stepB = SD_TWO_PI * (0.090 + sweepNorm * 0.45) * invSr;
    const stepC = SD_TWO_PI * (0.210 + sweepNorm * 1.10) * invSr;

    const safeChordIdx = ((chordStep % 4) + 4) % 4;
    const baseMidi = clamp(45.0 + rootSemis + CHORD_OFFSETS[safeChordIdx], 21.0, 84.0);
    const rootHz = clamp(440.0 * Math.pow(2.0, (baseMidi - 69.0) / 12.0), 32.0, 1046.5);

    const oscInc = new Float32Array(OSC_COUNT);
    const oscPan = new Float32Array(OSC_COUNT);
    for (let o = 0; o < OSC_COUNT; o++) {
      const cents = clamp(SPREAD_CENTS[o] * (0.15 + detuneNorm * 1.35), -60.0, 60.0);
      const hz = clamp(rootHz * RATIO_BASE[o] * Math.pow(2.0, cents / 1200.0), 24.0, 4200.0);
      oscInc[o] = hz * invSr;
      oscPan[o] = clamp(0.5 + (o - 2.5) * 0.16 * stereoNorm, 0.0, 1.0);
    }

    const subHz = clamp(rootHz * 0.5, 28.0, 220.0);
    const subInc = SD_TWO_PI * subHz * invSr;
    const fb = clamp(0.15 + spaceNorm * 0.45, 0.0, 0.65);
    const wet = clamp(spaceNorm * 0.50, 0.0, 0.65);
    const outGain = levelNorm * 0.45;
    const swellDecay = 1.0 - 1.0 / (1.4 * sr);
    const subLpAlpha = clamp(1.0 - Math.exp(-0.004 * frames), 0.0005, 0.5);

    const maxDelay = Math.max(16, delayLen - 4);
    const minDelay = 16;

    for (let i = 0; i < frames; i++) {
      lfoA = wrapTwoPi(lfoA + stepA);
      lfoB = wrapTwoPi(lfoB + stepB);
      lfoC = wrapTwoPi(lfoC + stepC);

      const modA = Math.sin(lfoA);
      const modB = Math.sin(lfoB);
      const modC = Math.sin(lfoC);

      swellEnv *= swellDecay;
      if (swellEnv < 0.15) swellEnv = 0.15;

      let oscSumL = 0.0;
      let oscSumR = 0.0;
      const lfoDetuneScale = 1.0 + modB * 0.003 * detuneNorm;

      for (let o = 0; o < OSC_COUNT; o++) {
        let p = oscPhase[o] + oscInc[o] * lfoDetuneScale;
        p -= Math.floor(p);
        oscPhase[o] = p;

        const saw = 2.0 * p - 1.0;
        const sine = Math.sin(SD_TWO_PI * p);
        const voiceSig = (0.55 * saw + 0.45 * sine) / OSC_COUNT;

        const pan = clamp(oscPan[o] + modA * 0.18 * stereoNorm, 0.0, 1.0);
        oscSumL += voiceSig * (1.0 - pan);
        oscSumR += voiceSig * pan;
      }

      subPhase = wrapTwoPi(subPhase + subInc);
      const subRaw = Math.sin(subPhase) * subNorm * 0.55;
      subLp += subLpAlpha * (subRaw - subLp);

      const cutHz = clamp(
        180.0 +
          droneNorm * 1800.0 +
          (modA * 0.5 + 0.5) * sweepNorm * 950.0 +
          swellEnv * 650.0 +
          gateEnv * 800.0,
        80.0,
        5200.0
      );
      const alpha = clamp((SD_TWO_PI * cutHz) / (sr + SD_TWO_PI * cutHz), 0.0005, 0.95);

      lp1 += alpha * (oscSumL + subLp * 0.5 - lp1);
      lp2 += alpha * (oscSumR + subLp * 0.5 - lp2);

      const delaySec = 0.04 + (0.5 + 0.45 * modC) * 0.13;
      const dSamples = clamp(Math.floor(delaySec * sr), minDelay, maxDelay);
      const readIdx = (delayIdx - dSamples + delayLen) % delayLen;

      const delL = delayBufL[readIdx] || 0.0;
      const delR = delayBufR[readIdx] || 0.0;

      delayBufL[delayIdx] = clamp(lp1 + delR * fb, -1.0, 1.0);
      delayBufR[delayIdx] = clamp(lp2 + delL * fb, -1.0, 1.0);
      delayIdx = (delayIdx + 1) % delayLen;

      const envScale = 0.4 + 0.6 * swellEnv;
      const mixL = (lp1 * (1.0 - wet * 0.35) + delL * wet + subLp * 0.45) * envScale;
      const mixR = (lp2 * (1.0 - wet * 0.35) + delR * wet + subLp * 0.45) * envScale;

      outL[i] = softLimit(mixL * outGain, 0.52);
      outR[i] = softLimit(mixR * outGain, 0.52);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const baseDrone = normParam(params, ['DRONE', 'drone'], 0.58);
      const baseDetune = normParam(params, ['DETUNE', 'detune'], 0.42);
      const baseSub = normParam(params, ['SUB', 'sub'], 0.50);
      const baseSpace = normParam(params, ['SPACE', 'space'], 0.62);
      const baseSweep = normParam(params, ['SWEEP', 'sweep'], 0.46);
      const baseRoot = numParam(params, ['ROOT', 'root'], -24, 24, 0);
      const baseStereo = normParam(params, ['STEREO', 'stereo'], 0.70);
      const baseLevel = normParam(params, ['LEVEL', 'level'], 0.65);
      const clkStepOn = numParam(params, ['CLK_STEP', 'clk_step', 'clkStep'], 0, 1, 1) !== 0;

      smoother.setTargets({
        drone: clamp(baseDrone + 0.25 * shaped.c1, 0, 1),
        detune: clamp(baseDetune + 0.25 * shaped.c2, 0, 1),
        sub: clamp(baseSub + 0.20 * (shaped.n2 - 0.5), 0, 1),
        space: clamp(baseSpace + 0.25 * shaped.c3, 0, 1),
        sweep: clamp(baseSweep + 0.20 * (shaped.n1 - 0.5), 0, 1),
        root: clamp(Math.round(baseRoot + shaped.c0 * 6), -24, 24),
        stereo: baseStereo,
        level: baseLevel,
        clkStep: clkStepOn ? 1 : 0,
      });

      if (clkStepOn && Math.abs(cv1) > 0.78) {
        stepChord(+1);
        swellEnv = Math.max(swellEnv, 0.65);
      }
      if (Math.abs(cv2) > 0.85) {
        triggerPulse();
      }
    },
    onAction(actionKey) {
      if (actionKey === 'PULSE' || actionKey === 'TRIG') {
        triggerPulse();
        stepChord(+1);
      }
    },
    onGate() {
      triggerPulse();
      stepChord(+1);
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
