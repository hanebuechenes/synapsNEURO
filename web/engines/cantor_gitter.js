import { createCvShaper, createParamSmoother } from './cv_util.js';

// Ruhiges, harmonisch geordnetes Cantor Gitter mit weiten Zeiträumen & tiefem Stereo-Raum
const TWO_PI = Math.PI * 2;
const LEVELS = 4;
const CANTOR_HARM = [1.0, 1.5, 2.25, 3.375];
const CANTOR_DIV = [1.0, 3.0, 9.0, 27.0];
const CALM_STEPS = [0.5, 0.75, 1.0, 1.5, 2.0];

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

function softClip(x, lim = 0.80) {
  if (!Number.isFinite(x)) return 0;
  const ax = Math.abs(x);
  const knee = lim * 0.70;
  if (ax <= knee) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = ax - knee;
  const span = lim - knee;
  return sign * (k + span * (over / (over + span * 1.1)));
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
  const shapeCv = createCvShaper({ slewSec: 0.45, depth: 0.45, maxLfoHz: 0.6 });

  const smoother = createParamSmoother(
    {
      baseHz: 146,
      gridHz: 2.0,
      depth: 3,
      timeScale: 0.75,
      driftMix: 0.35,
      gapCarve: 0.65,
      toneLp: 1250,
      stereoW: 0.85,
      space: 0.78,
      deepTail: 0.72,
      echoFb: 0.42,
      level: 0.70,
    },
    0.16
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const roomCap = Math.max(32768, Math.floor(sr * 3.5));
  const roomL = new Float32Array(roomCap);
  const roomR = new Float32Array(roomCap);
  let roomIdx = 0;

  let lpEarlyL = 0;
  let lpEarlyR = 0;
  let lpDeepL = 0;
  let lpDeepR = 0;
  let lpOutL = 0;
  let lpOutR = 0;

  const gridPhases = new Float32Array(LEVELS);
  const tonePhases = new Float32Array(LEVELS);
  const envs = new Float32Array(LEVELS);
  const levelPitchMul = new Float32Array(LEVELS);
  const levelGapShift = new Float32Array(LEVELS);
  const curLevelHz = new Float32Array(LEVELS);

  let slowPhaseA = 0.2;
  let slowPhaseB = 1.9;
  let panPhase = 0.5;
  let pendingSplit = false;
  let lastNow = audioCtx.currentTime;

  let liveCfg = {
    baseHz: 146,
    gridHz: 2.0,
    depth: 3,
    timeScale: 0.75,
    driftMix: 0.35,
    gapCarve: 0.65,
    toneLp: 1250,
    stereoW: 0.85,
    space: 0.78,
    deepTail: 0.72,
    echoFb: 0.42,
    level: 0.70,
  };

  function triggerCalmShift() {
    for (let l = 0; l < LEVELS; l++) {
      const idx = Math.floor(Math.random() * CALM_STEPS.length);
      levelPitchMul[l] = CANTOR_HARM[l] * CALM_STEPS[idx];
      levelGapShift[l] = (Math.random() * 2 - 1) * 0.20;
      const peak = clamp((0.35 + 0.30 * Math.random()) / (1.0 + 0.35 * l), 0.08, 0.65);
      envs[l] = Math.max(envs[l] * 0.65, peak);
    }
  }

  for (let l = 0; l < LEVELS; l++) {
    gridPhases[l] = (l * 1.45) % TWO_PI;
    tonePhases[l] = (l * 0.8) % TWO_PI;
    envs[l] = l === 0 ? 0.35 : 0.12;
    levelPitchMul[l] = CANTOR_HARM[l];
    levelGapShift[l] = 0.0;
    curLevelHz[l] = 146 * CANTOR_HARM[l];
  }

  function advanceBlock(blockSec, cfg) {
    if (pendingSplit) {
      pendingSplit = false;
      triggerCalmShift();
    }

    const pace = 0.25 + 0.85 * cfg.timeScale;
    slowPhaseA = wrapTwoPi(slowPhaseA + TWO_PI * (0.004 + 0.018 * cfg.driftMix) * pace * blockSec);
    slowPhaseB = wrapTwoPi(slowPhaseB + TWO_PI * (0.002 + 0.012 * cfg.driftMix) * pace * blockSec);
    panPhase = wrapTwoPi(panPhase + TWO_PI * (0.010 + 0.05 * cfg.stereoW) * pace * blockSec);
  }

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const cfg = liveCfg;
    const blockSec = frames * invSr;

    advanceBlock(blockSec, cfg);

    const slowA = Math.sin(slowPhaseA);
    const slowB = Math.sin(slowPhaseB);
    const panPos = 0.5 + 0.42 * cfg.stereoW * Math.sin(panPhase);

    // Sehr sanfte, langsame Tonhöhen- und Tempo-Ruhe (kein unruhiges Wobbeln)
    const pitchDrift = 1.0 + (0.012 * slowA + 0.008 * slowB) * cfg.driftMix;
    const rateDrift = 1.0 + (0.08 * slowB + 0.05 * slowA) * cfg.driftMix;
    const gapGain = 1.0 - (0.30 + 0.55 * cfg.gapCarve) * (0.3 + 0.7 * cfg.driftMix);

    const activeDepth = Math.max(1, Math.min(LEVELS, Math.round(cfg.depth)));
    const gridInc = new Float32Array(LEVELS);
    const pDec = new Float32Array(LEVELS);
    const levelGain = new Float32Array(LEVELS);
    const targetHzArr = new Float32Array(LEVELS);

    for (let l = 0; l < LEVELS; l++) {
      // Langsamere Cantor-Unterteilung, damit einzelne Töne und Lücken gut lesbar bleiben
      const subRate = cfg.gridHz * (1.0 / CANTOR_DIV[Math.min(l, 2)]) * 0.35 * rateDrift;
      gridInc[l] = TWO_PI * clamp(subRate, 0.08, 22.0) * invSr;

      targetHzArr[l] = clamp(cfg.baseHz * levelPitchMul[l] * pitchDrift, 40, 2400);

      const decSec = (0.35 + 0.55 * (0.5 + 0.5 * slowA) + 0.45 * cfg.timeScale) / (1.0 + l * 0.35);
      pDec[l] = Math.exp(-1.0 / Math.max(decSec * sr, 1.0));
      levelGain[l] = 0.14 / (l + 1);
    }

    const cutoffHz = clamp(cfg.toneLp * (0.75 + 0.25 * slowA), 220, 3200);
    const lpAlpha = clamp(TWO_PI * cutoffHz * invSr, 0.01, 0.55);

    const spaceSpan = 0.4 + 0.8 * cfg.space;
    const tailSpan = 0.4 + 1.1 * cfg.deepTail;
    const tapEarlyL = Math.floor(clamp(sr * (0.16 + 0.24 * spaceSpan), 64, roomCap - 32));
    const tapEarlyR = Math.floor(clamp(sr * (0.25 + 0.30 * spaceSpan), 64, roomCap - 32));
    const tapDeepL = Math.floor(clamp(sr * (0.75 + 1.35 * tailSpan), 128, roomCap - 32));
    const tapDeepR = Math.floor(clamp(sr * (1.05 + 1.75 * tailSpan), 128, roomCap - 32));

    const fb = clamp((0.18 + 0.32 * cfg.echoFb) * (0.5 + 0.5 * cfg.space), 0.0, 0.52);
    const wet = clamp(0.18 + 0.42 * cfg.space, 0.05, 0.58);
    const dry = 1.0 - 0.22 * wet;

    // Langsames Gleiten der Tonhöhe ohne scharfe Sprünge
    const hzSlew = clamp(TWO_PI * 4.5 * invSr, 0.0002, 0.015);

    for (let i = 0; i < frames; i++) {
      let sigL = 0.0;
      let sigR = 0.0;

      for (let l = 0; l < activeDepth; l++) {
        const prev = gridPhases[l];
        gridPhases[l] += gridInc[l];
        if (gridPhases[l] >= TWO_PI) {
          gridPhases[l] -= TWO_PI;
          // Nur selten und sanft neue harmonische Stufe wählen
          if (Math.random() < (0.06 + 0.20 * cfg.driftMix)) {
            const stepIdx = Math.floor(Math.random() * CALM_STEPS.length);
            levelPitchMul[l] = CANTOR_HARM[l] * CALM_STEPS[stepIdx];
          }
          if (Math.random() < (0.05 + 0.15 * cfg.driftMix)) {
            levelGapShift[l] = (Math.random() * 2 - 1) * 0.20;
          }
        }

        if (gridPhases[l] < prev) {
          const accent = 0.45 + 0.35 * Math.random();
          envs[l] = Math.max(envs[l] * 0.55, accent);
        }
        envs[l] *= pDec[l];
        if (Math.abs(envs[l]) < 1e-24) envs[l] = 0.0;

        curLevelHz[l] += hzSlew * (targetHzArr[l] - curLevelHz[l]);
        tonePhases[l] = wrapTwoPi(tonePhases[l] + TWO_PI * curLevelHz[l] * invSr);

        const gapCenter = Math.PI + levelGapShift[l] * cfg.driftMix;
        const gapHalf = 0.80 + 0.25 * slowB;
        const inGap = Math.abs(gridPhases[l] - gapCenter) < gapHalf;
        const gate = inGap ? gapGain : 1.0;

        if (envs[l] > 0.001 && gate > 0.01) {
          const tone = Math.sin(tonePhases[l]) * envs[l] * gate * levelGain[l];
          const lvlPan = clamp(panPos + (l - 1.5) * 0.18 * cfg.stereoW, 0.08, 0.92);
          sigL += tone * (1.0 - lvlPan);
          sigR += tone * lvlPan;
        }
      }

      const eL = roomL[(roomIdx - tapEarlyL + roomCap) % roomCap] || 0.0;
      const eR = roomR[(roomIdx - tapEarlyR + roomCap) % roomCap] || 0.0;
      const dL = roomL[(roomIdx - tapDeepL + roomCap) % roomCap] || 0.0;
      const dR = roomR[(roomIdx - tapDeepR + roomCap) % roomCap] || 0.0;

      lpEarlyL += 0.020 * (eL - lpEarlyL);
      lpEarlyR += 0.020 * (eR - lpEarlyR);
      lpDeepL += 0.008 * (dL - lpDeepL);
      lpDeepR += 0.008 * (dR - lpDeepR);

      const echoMixL = lpEarlyL * (1.0 - 0.5 * cfg.deepTail) + lpDeepL * (0.5 * cfg.deepTail);
      const echoMixR = lpEarlyR * (1.0 - 0.5 * cfg.deepTail) + lpDeepR * (0.5 * cfg.deepTail);

      roomL[roomIdx] = softClip(sigL * 0.50 + echoMixR * fb * 0.80 + echoMixL * fb * 0.20, 0.68);
      roomR[roomIdx] = softClip(sigR * 0.50 + echoMixL * fb * 0.80 + echoMixR * fb * 0.20, 0.68);
      roomIdx = (roomIdx + 1) % roomCap;

      const mixL = sigL * dry + echoMixL * wet;
      const mixR = sigR * dry + echoMixR * wet;

      lpOutL += lpAlpha * (mixL - lpOutL);
      lpOutR += lpAlpha * (mixR - lpOutR);

      outL[i] = softClip(lpOutL * cfg.level * 1.1, 0.80);
      outR[i] = softClip(lpOutR * cfg.level * 1.1, 0.80);
    }
  };

  proc.connect(out);

  return {
    update({ now, f0 = 146, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const dt = Math.max(0.001, Math.min(0.25, now - lastNow));
      lastNow = now;

      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const pitchFactor = Math.pow(2, clamp(cv0 * 0.35 * (0.3 + shaped.amt), -0.6, 0.6));

      const baseHz = clamp(numParam(params, 'BASE_HZ', 45, 600, Number.isFinite(f0) ? f0 : 146) * pitchFactor, 40, 720);
      const gridHz = clamp(numParam(params, 'GRID_HZ', 0.5, 20, 2.0) + 1.2 * (shaped.n1 - 0.5), 0.25, 20);
      const depth = Math.round(numParam(params, 'DEPTH', 1, 4, 3));
      const timeScale = clamp(normParam(params, 'TIME_SCALE', 0.75) + 0.15 * (shaped.n0 - 0.5), 0.0, 1.0);
      const driftMix = clamp(normParam(params, 'DRIFT_MIX', 0.35) + 0.15 * (shaped.n2 - 0.5), 0.0, 1.0);
      const gapCarve = clamp(normParam(params, 'GAP_CARVE', 0.65) + 0.15 * (shaped.n2 - 0.5), 0.0, 1.0);
      const toneLp = clamp(numParam(params, 'TONE_LP', 280, 3600, 1250), 220, 3600);
      const stereoW = clamp(normParam(params, 'STEREO_W', 0.85) + 0.12 * Math.abs(shaped.c3), 0.0, 1.0);
      const space = clamp(normParam(params, 'SPACE', 0.78) + 0.20 * (shaped.n3 - 0.5), 0.0, 1.0);
      const deepTail = clamp(normParam(params, 'DEEP_TAIL', 0.72) + 0.15 * (shaped.n3 - 0.5), 0.0, 1.0);
      const echoFb = clamp(normParam(params, 'ECHO_FB', 0.42) + 0.12 * (shaped.n3 - 0.5), 0.0, 1.0);
      const level = clamp(normParam(params, 'LEVEL', 0.70), 0.0, 1.0);

      smoother.setTargets({
        baseHz,
        gridHz,
        depth,
        timeScale,
        driftMix,
        gapCarve,
        toneLp,
        stereoW,
        space,
        deepTail,
        echoFb,
        level,
      });

      liveCfg = {
        baseHz: smoother.get('baseHz'),
        gridHz: smoother.get('gridHz'),
        depth: Math.round(smoother.get('depth')),
        timeScale: smoother.get('timeScale'),
        driftMix: smoother.get('driftMix'),
        gapCarve: smoother.get('gapCarve'),
        toneLp: smoother.get('toneLp'),
        stereoW: smoother.get('stereoW'),
        space: smoother.get('space'),
        deepTail: smoother.get('deepTail'),
        echoFb: smoother.get('echoFb'),
        level: smoother.get('level'),
      };

      if (Math.abs(cv1) > 0.82) {
        pendingSplit = true;
      }
      void dt;
    },
    onAction(actionKey) {
      if (actionKey === 'SPLIT_TRG') {
        pendingSplit = true;
      }
    },
    onGate() {
      pendingSplit = true;
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
