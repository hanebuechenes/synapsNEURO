import { createCvShaper, createParamSmoother } from './cv_util.js';

// Echte Biorhythmen: 12 atmende, gekoppelte Zellen, weiche Fusionen & 12+1 UI-Parameter
const BIO_RATIOS = [0.50, 0.5625, 0.6667, 0.75, 0.875, 1.00, 1.125, 1.25, 1.3333, 1.50, 1.75, 2.00];
const CELL_RATES = [0.06, 0.08, 0.11, 0.14, 0.19, 0.24, 0.09, 0.12, 0.17, 0.22, 0.07, 0.15];

function clamp(v, min, max) {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : (v > max ? max : v);
}

function normParam(params, key, fallbackNorm) {
  if (!params || !(key in params)) return fallbackNorm;
  const n = Number(params[key]);
  if (!Number.isFinite(n)) return fallbackNorm;
  return clamp(n / 100, 0, 1);
}

function numParam(params, key, min, max, fallback) {
  if (!params || !(key in params)) return fallback;
  const n = Number(params[key]);
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

function softClip(x, lim = 0.86) {
  if (!Number.isFinite(x)) return 0;
  const a = Math.abs(x);
  const k = lim * 0.72;
  if (a <= k) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = a - k;
  const span = lim - k;
  return sign * (k + span * (over / (over + span)));
}

export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const shapeCv = createCvShaper({ slewSec: 0.65, depth: 0.55, maxLfoHz: 0.9 });

  const smoother = createParamSmoother(
    {
      rootHz: 88,
      breathRate: 0.07,
      breathAmp: 0.30,
      subAmp: 0.18,
      fluidAmp: 0.14,
      cellBusAmp: 0.32,
      chamberCut: 740,
      fluidFreq: 460,
      masterPan: 0,
      wetMix: 0.38,
      feedback: 0.34,
      delayL: 0.25,
      delayR: 0.38,
      level: 0.76,
    },
    0.12
  );

  const hasStereo = typeof audioCtx.createStereoPanner === 'function';
  const noiseBuf = typeof makeNoiseBuffer === 'function' ? makeNoiseBuffer(audioCtx) : null;

  // 1. Tiefer, atmender Körpergrund (langsamer Atem-LFO + zwei sanft schwebende Grundtöne + Sub)
  const bodyOscA = audioCtx.createOscillator();
  const bodyOscB = audioCtx.createOscillator();
  const subOsc = audioCtx.createOscillator();
  bodyOscA.type = 'sine';
  bodyOscB.type = 'triangle';
  subOsc.type = 'sine';
  bodyOscA.frequency.value = 88;
  bodyOscB.frequency.value = 88.9;
  subOsc.frequency.value = 44;

  const breathLfo = audioCtx.createOscillator();
  breathLfo.type = 'sine';
  breathLfo.frequency.value = 0.07;

  const breathLfoGain = audioCtx.createGain();
  breathLfoGain.gain.value = 0.14;

  const breathGain = audioCtx.createGain();
  breathGain.gain.value = 0.28;

  const subGain = audioCtx.createGain();
  subGain.gain.value = 0.18;

  // 2. Sanfter innerer Flüssigkeits-/Atemstrom (langsam moduliertes Bandpass-Rauschen)
  let fluidSrc = null;
  let fluidFilter = null;
  let fluidLfo = null;
  let fluidLfoGain = null;
  let fluidGain = null;

  if (noiseBuf) {
    fluidSrc = audioCtx.createBufferSource();
    fluidSrc.buffer = noiseBuf;
    fluidSrc.loop = true;

    fluidFilter = audioCtx.createBiquadFilter();
    fluidFilter.type = 'bandpass';
    fluidFilter.frequency.value = 460;
    fluidFilter.Q.value = 1.8;

    fluidLfo = audioCtx.createOscillator();
    fluidLfo.type = 'sine';
    fluidLfo.frequency.value = 0.08;

    fluidLfoGain = audioCtx.createGain();
    fluidLfoGain.gain.value = 190;

    fluidGain = audioCtx.createGain();
    fluidGain.gain.value = 0.14;

    fluidLfo.connect(fluidLfoGain);
    fluidLfoGain.connect(fluidFilter.frequency);
    fluidSrc.connect(fluidFilter);
    fluidFilter.connect(fluidGain);
  }

  // 3. 12 atmende Zellen mit weichen Fusionen und gegenseitiger Kopplung
  const NUM_CELLS = 12;
  const cells = Array.from({ length: NUM_CELLS }, (_, idx) => {
    const osc = audioCtx.createOscillator();
    osc.type = idx % 2 === 0 ? 'sine' : 'triangle';

    const filter = audioCtx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 540 + idx * 65;
    filter.Q.value = 1.1 + (idx % 3) * 0.35;

    const gain = audioCtx.createGain();
    gain.gain.value = 0.0005;

    const panner = hasStereo ? audioCtx.createStereoPanner() : null;
    const initPan = -0.82 + (1.64 * idx) / (NUM_CELLS - 1);
    if (panner) panner.pan.value = initPan;

    osc.connect(filter);
    filter.connect(gain);
    if (panner) gain.connect(panner);

    return {
      idx,
      osc,
      filter,
      gain,
      panner,
      ratio: BIO_RATIOS[idx % BIO_RATIOS.length],
      pan: initPan,
      phase: Math.random(),
      baseRate: CELL_RATES[idx % CELL_RATES.length],
      rateMod: 1.0,
      vitality: 0.4 + 0.1 * (idx % 4),
      quietStreak: 0,
    };
  });

  const cellBus = audioCtx.createGain();
  cellBus.gain.value = 0.32;
  for (const c of cells) {
    if (c.panner) c.panner.connect(cellBus);
    else c.gain.connect(cellBus);
  }

  // 4. Gemeinsamer Atem-Tiefpass + weiches Stereo-Echo ohne Schärfe
  const chamberFilter = audioCtx.createBiquadFilter();
  chamberFilter.type = 'lowpass';
  chamberFilter.frequency.value = 740;
  chamberFilter.Q.value = 1.1;

  const masterPan = hasStereo ? audioCtx.createStereoPanner() : null;
  if (masterPan) masterPan.pan.value = 0;

  const delayL = audioCtx.createDelay(1.5);
  const delayR = audioCtx.createDelay(1.5);
  delayL.delayTime.value = 0.25;
  delayR.delayTime.value = 0.38;

  const echoLpL = audioCtx.createBiquadFilter();
  const echoLpR = audioCtx.createBiquadFilter();
  echoLpL.type = 'lowpass';
  echoLpR.type = 'lowpass';
  echoLpL.frequency.value = 860;
  echoLpR.frequency.value = 760;

  const fbL = audioCtx.createGain();
  const fbR = audioCtx.createGain();
  fbL.gain.value = 0.30;
  fbR.gain.value = 0.30;

  const wetGain = audioCtx.createGain();
  wetGain.gain.value = 0.38;

  const dryGain = audioCtx.createGain();
  dryGain.gain.value = 0.86;

  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.76;

  breathLfo.connect(breathLfoGain);
  breathLfoGain.connect(breathGain.gain);

  bodyOscA.connect(breathGain);
  bodyOscB.connect(breathGain);
  subOsc.connect(subGain);

  const mixBus = audioCtx.createGain();
  breathGain.connect(mixBus);
  subGain.connect(mixBus);
  cellBus.connect(mixBus);
  if (fluidGain) fluidGain.connect(mixBus);

  mixBus.connect(chamberFilter);
  chamberFilter.connect(dryGain);
  chamberFilter.connect(delayL);
  chamberFilter.connect(delayR);

  delayL.connect(echoLpL);
  delayR.connect(echoLpR);
  echoLpL.connect(fbR);
  echoLpR.connect(fbL);
  fbL.connect(delayL);
  fbR.connect(delayR);

  echoLpL.connect(wetGain);
  echoLpR.connect(wetGain);

  if (masterPan) {
    dryGain.connect(masterPan);
    wetGain.connect(masterPan);
    masterPan.connect(masterGain);
  } else {
    dryGain.connect(masterGain);
    wetGain.connect(masterGain);
  }
  masterGain.connect(out);

  const t0 = audioCtx.currentTime;
  bodyOscA.start(t0);
  bodyOscB.start(t0);
  subOsc.start(t0);
  breathLfo.start(t0);
  if (fluidSrc) fluidSrc.start(t0, Math.random() * 3.0);
  if (fluidLfo) fluidLfo.start(t0);
  for (const c of cells) c.osc.start(t0);

  let breathCycle = Math.random() * Math.PI * 2;
  let driftCycle = Math.random() * Math.PI * 2;
  let tideCycle = Math.random() * Math.PI * 2;
  let restCycle = Math.random() * Math.PI * 2;
  let lastNow = t0;
  let pulseIdx = 0;

  function blendCellOrganic(cell, now, intensity, driftNorm, fuseNorm, rootHz, breathEnv, stereoNorm) {
    const restGate = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(restCycle + cell.idx * 0.7));
    if (Math.random() > (0.28 + 0.45 * intensity) * restGate) {
      cell.quietStreak = Math.min(4, cell.quietStreak + 1);
      cell.gain.gain.setTargetAtTime(0.0005, now, 0.35 + 0.25 * cell.quietStreak);
      return;
    }
    cell.quietStreak = 0;

    if (Math.random() < 0.35 + 0.45 * driftNorm) {
      const step = Math.floor(Math.random() * 5) - 2;
      const curIdx = BIO_RATIOS.indexOf(cell.ratio);
      const nextIdx = clamp((curIdx >= 0 ? curIdx : 5) + step, 0, BIO_RATIOS.length - 1);
      cell.ratio = BIO_RATIOS[nextIdx];
    }

    const baseSpread = -0.85 + (1.70 * cell.idx) / (NUM_CELLS - 1);
    if (Math.random() < 0.30 + 0.40 * driftNorm) {
      cell.pan = clamp(baseSpread * stereoNorm + (Math.random() - 0.5) * 0.45 * stereoNorm, -0.9, 0.9);
    } else {
      cell.pan = clamp(baseSpread * stereoNorm, -0.9, 0.9);
    }

    const prevCell = cells[(cell.idx - 1 + NUM_CELLS) % NUM_CELLS];
    const nextCell = cells[(cell.idx + 1) % NUM_CELLS];
    const couplingShift = (Math.random() - 0.5) * 0.18 * (0.25 + fuseNorm);
    prevCell.rateMod = clamp(prevCell.rateMod + couplingShift, 0.55, 1.45);
    nextCell.rateMod = clamp(nextCell.rateMod - couplingShift * 0.8, 0.55, 1.45);
    if (Math.random() < 0.15 + 0.55 * fuseNorm) {
      nextCell.ratio = cell.ratio;
    }

    const freq = clamp(
      rootHz * cell.ratio * (1.0 + (Math.random() - 0.5) * 0.025 * driftNorm),
      34,
      1100
    );
    cell.osc.frequency.setTargetAtTime(freq, now, 0.18 + 0.14 * fuseNorm);
    cell.filter.frequency.setTargetAtTime(
      clamp(freq * (1.5 + 1.8 * breathEnv), 160, 2200),
      now,
      0.22
    );

    if (cell.panner) {
      cell.panner.pan.setTargetAtTime(cell.pan, now, 0.28);
    }

    const peak = clamp((0.06 + 0.18 * intensity) * (0.5 + 0.5 * breathEnv) * cell.vitality, 0.02, 0.24);
    const attackSec = 0.25 + 0.55 * (1.0 - intensity * 0.4) + Math.random() * 0.35;
    const holdAndReleaseSec = 1.10 + 2.20 * Math.random();

    const g = cell.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(Math.max(0.0005, g.value), now);
    g.linearRampToValueAtTime(peak, now + attackSec);
    g.exponentialRampToValueAtTime(0.0005, now + attackSec + holdAndReleaseSec);
  }

  function triggerBreathSwell(ctx, baseFreq, cv1, cv2, boost = 1.0) {
    const t = ctx.currentTime;
    const ratio = BIO_RATIOS[pulseIdx % BIO_RATIOS.length];
    pulseIdx += 1;

    const hzStart = clamp(baseFreq * ratio * (1.0 + 0.15 * (cv2 || 0)), 36, 700);
    const hzEnd = clamp(hzStart * (0.92 + 0.16 * Math.random()), 32, 850);

    const osc = ctx.createOscillator();
    const lp = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(hzStart, t);
    osc.frequency.exponentialRampToValueAtTime(hzEnd, t + 1.4);

    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(clamp(hzStart * 2.2, 180, 1600), t);
    lp.Q.value = 1.2;

    const dur = 1.8;
    const peak = softClip((0.07 + Math.abs(cv1 || 0) * 0.08) * boost, 0.22);

    env.gain.setValueAtTime(0.0005, t);
    env.gain.linearRampToValueAtTime(peak, t + 0.45);
    env.gain.exponentialRampToValueAtTime(0.0005, t + dur);

    osc.connect(lp);
    lp.connect(env);
    env.connect(masterGain);

    osc.start(t);
    osc.stop(t + dur + 0.05);
  }

  for (let i = 0; i < NUM_CELLS; i++) {
    blendCellOrganic(cells[i], t0 + i * 0.08, 0.45, 0.6, 0.65, 88, 0.6, 0.82);
  }

  return {
    update({ now, f0 = 88, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.6, params = {} }) {
      const dt = Math.max(0.001, Math.min(0.25, now - lastNow));
      lastNow = now;

      const baseFromParam = numParam(params, 'BASE_HZ', 36, 240, Number.isFinite(f0) ? f0 : 88);
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });

      const breathNorm = clamp(normParam(params, 'BREATH_RT', 0.55) + 0.35 * (shaped.n0 - 0.5), 0, 1);
      const rhythmNorm = clamp(normParam(params, 'PULSE_RT', 0.42) + 0.35 * (shaped.n1 - 0.5), 0, 1);
      const fuseNorm = clamp(normParam(params, 'CELL_FUSE', 0.65) + 0.25 * (shaped.n2 - 0.5), 0, 1);
      const driftNorm = clamp(normParam(params, 'DRIFT_MIX', 0.60) + 0.30 * (shaped.n2 - 0.5), 0, 1);
      const subNorm = clamp(normParam(params, 'SUB_DEPTH', 0.52) + 0.25 * (shaped.n0 - 0.5), 0, 1);
      const fluidNorm = clamp(normParam(params, 'FLUID_FLOW', 0.45) + 0.30 * (shaped.n3 - 0.5), 0, 1);
      const cutBase = numParam(params, 'CHAMBER_LP', 180, 1800, 740);
      const stereoNorm = clamp(normParam(params, 'STEREO_W', 0.82) + 0.20 * Math.abs(shaped.c3), 0, 1);
      const spaceNorm = clamp(normParam(params, 'SPACE', 0.62) + 0.30 * (shaped.n3 - 0.5), 0, 1);
      const fbNorm = clamp(normParam(params, 'FEEDBACK', 0.40) + 0.25 * (shaped.n3 - 0.5), 0, 1);
      const levelNorm = clamp(normParam(params, 'LEVEL', 0.76), 0, 1);

      breathCycle += dt * (0.03 + 0.09 * breathNorm);
      driftCycle += dt * (0.012 + 0.04 * driftNorm);
      tideCycle += dt * (0.007 + 0.025 * rhythmNorm);
      restCycle += dt * (0.015 + 0.035 * driftNorm);

      const breathEnv = 0.5 + 0.5 * Math.sin(breathCycle);
      const tideEnv = 0.5 + 0.5 * Math.sin(tideCycle);
      const driftWave = Math.sin(driftCycle);

      const pitchFactor = Math.pow(2, clamp(cv0 * 0.5 * (0.3 + shaped.amt), -0.8, 0.8));
      const targetRoot = clamp(baseFromParam * pitchFactor * (1.0 + 0.02 * driftWave * driftNorm), 34, 260);
      const targetBreathRate = clamp(0.035 + 0.15 * breathNorm * (0.5 + 0.7 * breathEnv), 0.025, 0.34);
      const targetCut = clamp(cutBase * (0.55 + 0.75 * breathEnv) + 260 * tideEnv * driftNorm, 160, 2000);

      smoother.setTargets({
        rootHz: targetRoot,
        breathRate: targetBreathRate,
        breathAmp: 0.14 + 0.22 * breathNorm * (0.45 + 0.75 * breathEnv),
        subAmp: 0.04 + 0.28 * subNorm * (0.45 + 0.75 * tideEnv),
        fluidAmp: 0.02 + 0.24 * fluidNorm * (0.4 + 0.8 * breathEnv),
        cellBusAmp: 0.18 + 0.26 * rhythmNorm * (0.5 + 0.65 * tideEnv),
        chamberCut: targetCut,
        fluidFreq: clamp(260 + 820 * breathEnv + 340 * driftNorm, 150, 1800),
        masterPan: clamp((cv3 * 0.55 + 0.25 * driftWave * driftNorm) * stereoNorm, -0.85, 0.85),
        wetMix: clamp(0.12 + 0.48 * spaceNorm, 0.05, 0.62),
        feedback: clamp(0.08 + 0.46 * fbNorm, 0.04, 0.56),
        delayL: clamp(0.18 + 0.42 * spaceNorm, 0.08, 1.0),
        delayR: clamp(0.28 + 0.52 * spaceNorm, 0.10, 1.2),
        level: levelNorm,
      });

      const sRoot = smoother.get('rootHz');
      bodyOscA.frequency.setTargetAtTime(sRoot, now, 0.14);
      bodyOscB.frequency.setTargetAtTime(clamp(sRoot * (1.01 + 0.015 * driftNorm), 34, 270), now, 0.16);
      subOsc.frequency.setTargetAtTime(clamp(sRoot * 0.5, 18, 130), now, 0.16);

      breathLfo.frequency.setTargetAtTime(smoother.get('breathRate'), now, 0.18);
      breathLfoGain.gain.setTargetAtTime(0.04 + 0.14 * breathNorm, now, 0.18);
      breathGain.gain.setTargetAtTime(smoother.get('breathAmp'), now, 0.14);
      subGain.gain.setTargetAtTime(smoother.get('subAmp'), now, 0.14);

      if (fluidFilter && fluidGain && fluidLfo && fluidLfoGain) {
        fluidFilter.frequency.setTargetAtTime(smoother.get('fluidFreq'), now, 0.16);
        fluidLfo.frequency.setTargetAtTime(clamp(0.04 + 0.16 * driftNorm, 0.025, 0.45), now, 0.20);
        fluidLfoGain.gain.setTargetAtTime(110 + 240 * driftNorm, now, 0.18);
        fluidGain.gain.setTargetAtTime(smoother.get('fluidAmp'), now, 0.14);
      }

      const globalTempo = (0.18 + 0.72 * rhythmNorm) * (0.45 + 0.75 * tideEnv);
      for (const c of cells) {
        const effRate = clamp(c.baseRate * c.rateMod * globalTempo, 0.02, 0.85);
        c.phase += effRate * dt;
        if (c.phase >= 1.0) {
          c.phase -= Math.floor(c.phase);
          blendCellOrganic(c, now, rhythmNorm, driftNorm, fuseNorm, sRoot, breathEnv, stereoNorm);
        }
      }

      cellBus.gain.setTargetAtTime(smoother.get('cellBusAmp'), now, 0.14);
      chamberFilter.frequency.setTargetAtTime(smoother.get('chamberCut'), now, 0.12);

      if (masterPan) {
        masterPan.pan.setTargetAtTime(smoother.get('masterPan'), now, 0.18);
      }

      delayL.delayTime.setTargetAtTime(smoother.get('delayL'), now, 0.20);
      delayR.delayTime.setTargetAtTime(smoother.get('delayR'), now, 0.20);

      const fb = smoother.get('feedback');
      fbL.gain.setTargetAtTime(fb * 0.85, now, 0.20);
      fbR.gain.setTargetAtTime(fb * 0.85, now, 0.20);
      wetGain.gain.setTargetAtTime(smoother.get('wetMix'), now, 0.20);
      dryGain.gain.setTargetAtTime(1.0 - 0.18 * spaceNorm, now, 0.14);
      masterGain.gain.setTargetAtTime(smoother.get('level') * 0.9, now, 0.12);

      if (Math.abs(cv1) > 0.72 || Math.abs(cv2) > 0.78) {
        triggerBreathSwell(audioCtx, sRoot, cv1, cv2, 0.65 + 0.25 * shaped.amt);
      }
    },
    onAction(actionKey, { audioCtx: ctx = audioCtx, f0 = 88, cv1 = 0, cv2 = 0, modAmt = 0.6, params = {} } = {}) {
      if (actionKey === 'CELL_STIR') {
        const now = ctx.currentTime;
        const baseHz = numParam(params, 'BASE_HZ', 36, 240, Number.isFinite(f0) ? f0 : 88);
        const rhythmNorm = normParam(params, 'PULSE_RT', 0.42);
        const driftNorm = normParam(params, 'DRIFT_MIX', 0.60);
        const fuseNorm = normParam(params, 'CELL_FUSE', 0.65);
        const stereoNorm = normParam(params, 'STEREO_W', 0.82);
        for (let i = 0; i < NUM_CELLS; i++) {
          blendCellOrganic(cells[i], now + i * 0.04, Math.max(0.35, rhythmNorm), driftNorm, fuseNorm, baseHz, 0.65, stereoNorm);
        }
        return;
      }
      triggerBreathSwell(ctx, f0, cv1, cv2, 0.8 + 0.25 * (modAmt || 0.5));
    },
    onGate({ audioCtx: ctx, f0 = 88, cv1 = 0, cv2 = 0, modAmt = 0.6 }) {
      triggerBreathSwell(ctx, f0, cv1, cv2, 0.8 + 0.25 * (modAmt || 0.5));
    },
    destroy() {
      for (const s of [bodyOscA, bodyOscB, subOsc, breathLfo, fluidSrc, fluidLfo, ...cells.map(c => c.osc)]) {
        if (!s) continue;
        try { s.stop(); s.disconnect(); } catch (_) {}
      }
      for (const n of [
        breathLfoGain, breathGain, subGain, fluidFilter, fluidLfoGain, fluidGain,
        ...cells.flatMap(c => [c.filter, c.gain, c.panner]),
        cellBus, mixBus, chamberFilter, delayL, delayR, echoLpL, echoLpR,
        fbL, fbR, wetGain, dryGain, masterPan, masterGain,
      ]) {
        if (n) { try { n.disconnect(); } catch (_) {} }
      }
    },
  };
}
