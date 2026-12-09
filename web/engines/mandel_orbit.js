import { createCvShaper } from './cv_util.js';

const TWO_PI = Math.PI * 2;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function wrapTwoPi(a) {
  if (!Number.isFinite(a)) return 0;
  let x = a % TWO_PI;
  if (x < 0) x += TWO_PI;
  return x;
}

// MandelOrbit Engine – Mandelbrot/Julia-Orbit als organische, weiträumige Textur
export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const shapeCv = createCvShaper({ slewSec: 0.65, depth: 0.55, maxLfoHz: 0.85 });
  const noiseBuf = makeNoiseBuffer(audioCtx);
  const hasStereo = typeof audioCtx.createStereoPanner === 'function';

  // Deterministischer PRNG
  let rngState = 0x9E3779B9 >>> 0;
  function nextRand() {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
    rngState ^= rngState >>> 15;
    rngState = Math.imul(rngState, 2246822519) >>> 0;
    rngState ^= rngState >>> 13;
    return (rngState >>> 0) / 4294967296;
  }
  function randRange(min, max) {
    return min + (max - min) * nextRand();
  }
  function randSigned() {
    return nextRand() * 2 - 1;
  }

  // Orbit-Zustand wie im C++-Vorbild
  let zx = 0.12;
  let zy = 0.06;
  let cx = -0.74;
  let cy = 0.18;
  let slowPhaseA = 0.3;
  let slowPhaseB = 2.1;
  let escapeEnv = 0.0;

  function stepOrbitSeed() {
    cx = -0.82 + 0.75 * nextRand() + 0.18 * randSigned();
    cy = -0.45 + 0.90 * nextRand() + 0.15 * randSigned();
    zx = cx * 0.45 + randSigned() * 0.12;
    zy = cy * 0.45 + randSigned() * 0.12;
    escapeEnv = 1.0;
  }

  // Weites Stereo-Raum- & Echo-Netz
  const dryBusL = audioCtx.createGain();
  const dryBusR = audioCtx.createGain();
  dryBusL.gain.value = 0.82;
  dryBusR.gain.value = 0.82;

  const panL = hasStereo ? audioCtx.createStereoPanner() : null;
  const panR = hasStereo ? audioCtx.createStereoPanner() : null;
  if (panL) panL.pan.value = -0.78;
  if (panR) panR.pan.value = 0.78;

  const dL1 = audioCtx.createDelay(4.0);
  const dR1 = audioCtx.createDelay(4.0);
  const dL2 = audioCtx.createDelay(4.0);
  const dR2 = audioCtx.createDelay(4.0);

  dL1.delayTime.value = 0.44;
  dR1.delayTime.value = 0.73;
  dL2.delayTime.value = 1.08;
  dR2.delayTime.value = 1.46;

  const modLfoL = audioCtx.createOscillator();
  const modLfoR = audioCtx.createOscillator();
  const modGainL = audioCtx.createGain();
  const modGainR = audioCtx.createGain();
  modLfoL.type = 'sine';
  modLfoR.type = 'sine';
  modLfoL.frequency.value = 0.048;
  modLfoR.frequency.value = 0.033;
  modGainL.gain.value = 0.015;
  modGainR.gain.value = 0.019;

  const fbLpL = audioCtx.createBiquadFilter();
  const fbLpR = audioCtx.createBiquadFilter();
  fbLpL.type = 'lowpass';
  fbLpR.type = 'lowpass';
  fbLpL.frequency.value = 1550;
  fbLpR.frequency.value = 1750;

  const fbHpL = audioCtx.createBiquadFilter();
  const fbHpR = audioCtx.createBiquadFilter();
  fbHpL.type = 'highpass';
  fbHpR.type = 'highpass';
  fbHpL.frequency.value = 60;
  fbHpR.frequency.value = 60;

  const fb1L = audioCtx.createGain();
  const fb1R = audioCtx.createGain();
  const fb2L = audioCtx.createGain();
  const fb2R = audioCtx.createGain();
  fb1L.gain.value = 0.42;
  fb1R.gain.value = 0.44;
  fb2L.gain.value = 0.30;
  fb2R.gain.value = 0.32;

  const wetL = audioCtx.createGain();
  const wetR = audioCtx.createGain();
  wetL.gain.value = 0.48;
  wetR.gain.value = 0.50;

  const wetPanL = hasStereo ? audioCtx.createStereoPanner() : null;
  const wetPanR = hasStereo ? audioCtx.createStereoPanner() : null;
  if (wetPanL) wetPanL.pan.value = -0.88;
  if (wetPanR) wetPanR.pan.value = 0.88;

  const limiter = audioCtx.createDynamicsCompressor();
  limiter.threshold.value = -11;
  limiter.knee.value = 18;
  limiter.ratio.value = 3.5;
  limiter.attack.value = 0.02;
  limiter.release.value = 0.25;

  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.84;

  if (panL && panR) {
    dryBusL.connect(panL);
    dryBusR.connect(panR);
    panL.connect(limiter);
    panR.connect(limiter);
  } else {
    dryBusL.connect(limiter);
    dryBusR.connect(limiter);
  }

  modLfoL.connect(modGainL);
  modLfoR.connect(modGainR);
  modGainL.connect(dL2.delayTime);
  modGainR.connect(dR2.delayTime);

  dryBusL.connect(dL1);
  dryBusR.connect(dR1);
  dryBusL.connect(dL2);
  dryBusR.connect(dR2);

  dL1.connect(fbLpL);
  fbLpL.connect(fbHpL);
  fbHpL.connect(fb1L);
  fb1L.connect(dR1);
  fb1L.connect(dR2);

  dR1.connect(fbLpR);
  fbLpR.connect(fbHpR);
  fbHpR.connect(fb1R);
  fb1R.connect(dL1);
  fb1R.connect(dL2);

  dL2.connect(fb2L);
  fb2L.connect(dR1);
  dR2.connect(fb2R);
  fb2R.connect(dL1);

  dL1.connect(wetL);
  dL2.connect(wetL);
  dR1.connect(wetR);
  dR2.connect(wetR);

  if (wetPanL && wetPanR) {
    wetL.connect(wetPanL);
    wetR.connect(wetPanR);
    wetPanL.connect(limiter);
    wetPanR.connect(limiter);
  } else {
    wetL.connect(limiter);
    wetR.connect(limiter);
  }

  limiter.connect(masterGain);
  masterGain.connect(out);

  const tStart = audioCtx.currentTime;
  modLfoL.start(tStart);
  modLfoR.start(tStart);

  let activeVoices = 0;
  const maxVoices = 3;

  function acquireSlot() {
    if (activeVoices >= maxVoices) return false;
    activeVoices += 1;
    return true;
  }
  function releaseSlot() {
    activeVoices = Math.max(0, activeVoices - 1);
  }

  function routeVoice(node, panPos) {
    if (hasStereo && typeof audioCtx.createStereoPanner === 'function') {
      const p = audioCtx.createStereoPanner();
      p.pan.setValueAtTime(clamp(panPos, -0.95, 0.95), audioCtx.currentTime);
      node.connect(p);
      p.connect(dryBusL);
      p.connect(dryBusR);
      return () => {
        try { p.disconnect(); } catch (_) {}
      };
    }
    const gL = audioCtx.createGain();
    const gR = audioCtx.createGain();
    const norm = 0.5 + 0.5 * clamp(panPos, -1, 1);
    gL.gain.setValueAtTime(Math.max(0.05, 1.0 - norm * 0.8), audioCtx.currentTime);
    gR.gain.setValueAtTime(Math.max(0.05, 0.2 + norm * 0.8), audioCtx.currentTime);
    node.connect(gL);
    node.connect(gR);
    gL.connect(dryBusL);
    gR.connect(dryBusR);
    return () => {
      try { gL.disconnect(); gR.disconnect(); } catch (_) {}
    };
  }

  // Schicht 1: Weicher Orbit-Körper (tiefpassgefilterte Schwebung ohne schrilles Pfeifen)
  function spawnOrbitPad(baseHz, harmNorm, radNorm, stereoSpread, levelNorm) {
    if (!acquireSlot()) return;
    const t = audioCtx.currentTime;
    const osc1 = audioCtx.createOscillator();
    const osc2 = audioCtx.createOscillator();
    const lp = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();
    const mix = audioCtx.createGain();

    const f1 = clamp(baseHz * (0.75 + 0.45 * Math.abs(zx)), 48, 420);
    const f2 = clamp(f1 * (1.0 + randRange(-0.025, 0.025) + 0.5 * harmNorm * (0.5 + 0.5 * radNorm)), 55, 780);

    osc1.type = nextRand() < 0.65 ? 'triangle' : 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(f1, t);
    osc2.frequency.setValueAtTime(f2, t);

    const attack = randRange(0.55, 1.35);
    const release = randRange(1.40, 3.10);
    const dur = attack + release;

    osc1.frequency.exponentialRampToValueAtTime(clamp(f1 * randRange(0.82, 1.22), 42, 460), t + dur);
    osc2.frequency.exponentialRampToValueAtTime(clamp(f2 * randRange(0.82, 1.22), 50, 820), t + dur);

    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(clamp(190 + harmNorm * 550 + radNorm * 450, 140, 1600), t);
    lp.frequency.exponentialRampToValueAtTime(clamp(120 + radNorm * 320, 90, 900), t + dur);
    lp.Q.setValueAtTime(randRange(0.8, 2.4), t);

    const peak = clamp(randRange(0.035, 0.085) * (0.45 + 0.75 * levelNorm), 0.005, 0.14);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    mix.gain.value = 0.55;
    osc1.connect(mix);
    osc2.connect(mix);
    mix.connect(lp);
    lp.connect(env);

    const cleanup = routeVoice(env, randSigned() * stereoSpread);

    osc1.start(t);
    osc2.start(t);
    osc1.stop(t + dur + 0.06);
    osc2.stop(t + dur + 0.06);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      releaseSlot();
      cleanup();
      try { osc1.disconnect(); osc2.disconnect(); mix.disconnect(); lp.disconnect(); env.disconnect(); } catch (_) {}
    };
    osc1.onended = finish;
    setTimeout(finish, (dur + 0.2) * 1000);
  }

  // Schicht 2: Gefilterter Fraktal-/Raum-Wirbel (organisches Rauschen, kein Sinuston)
  function spawnFractalSwirl(harmNorm, radNorm, stereoSpread, levelNorm) {
    if (!acquireSlot()) return;
    const t = audioCtx.currentTime;
    const src = audioCtx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;

    const bp = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();

    const fStart = clamp(220 + harmNorm * 1400 + radNorm * 900, 140, 2800);
    const fEnd = clamp(fStart * randRange(0.55, 1.45), 110, 2600);
    const attack = randRange(0.30, 0.95);
    const release = randRange(1.00, 2.40);
    const dur = attack + release;

    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(fStart, t);
    bp.frequency.exponentialRampToValueAtTime(fEnd, t + dur);
    bp.Q.setValueAtTime(randRange(0.9, 3.4), t);

    const peak = clamp(randRange(0.025, 0.07) * (0.4 + 0.8 * levelNorm), 0.004, 0.12);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    src.connect(bp);
    bp.connect(env);

    const cleanup = routeVoice(env, randSigned() * stereoSpread);

    src.start(t, randRange(0, 1.8));
    src.stop(t + dur + 0.06);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      releaseSlot();
      cleanup();
      try { src.disconnect(); bp.disconnect(); env.disconnect(); } catch (_) {}
    };
    src.onended = finish;
    setTimeout(finish, (dur + 0.2) * 1000);
  }

  let lastNow = null;
  let eventTimer = randRange(1.1, 2.6);
  let pauseTimer = 0.0;

  return {
    update({ now, f0 = 110, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const dt = lastNow === null ? 0.05 : clamp(now - lastNow, 0.005, 0.25);
      lastNow = now;

      const { c3, n0, n1, n2, n3, amt } = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });

      const baseHz = clamp(Number.isFinite(Number(params.BASE_HZ)) ? Number(params.BASE_HZ) : f0, 55, 520);
      const spdNorm = clamp((Number.isFinite(Number(params.ORBIT_SPD)) ? Number(params.ORBIT_SPD) / 100 : n0) + 0.25 * n0, 0, 1);
      const cSpaceNorm = clamp((Number.isFinite(Number(params.C_SPACE)) ? Number(params.C_SPACE) / 100 : n1) + 0.25 * n1, 0, 1);
      const harmNorm = clamp((Number.isFinite(Number(params.FRACT_HARM)) ? Number(params.FRACT_HARM) / 100 : n2) + 0.25 * n2, 0, 1);
      const spaceNorm = clamp((Number.isFinite(Number(params.SPACE)) ? Number(params.SPACE) / 100 : n3) + 0.25 * n3, 0, 1);
      const stereoNorm = clamp((Number.isFinite(Number(params.STEREO_W)) ? Number(params.STEREO_W) / 100 : 0.85) + 0.2 * Math.abs(c3), 0, 1);
      const levelNorm = clamp(Number.isFinite(Number(params.LEVEL)) ? Number(params.LEVEL) / 100 : 0.72, 0, 1);

      slowPhaseA = wrapTwoPi(slowPhaseA + TWO_PI * (0.012 + 0.06 * cSpaceNorm) * dt);
      slowPhaseB = wrapTwoPi(slowPhaseB + TWO_PI * (0.006 + 0.04 * spdNorm) * dt);
      const slowA = Math.sin(slowPhaseA);
      const slowB = Math.sin(slowPhaseB);

      cx = -0.80 + cSpaceNorm * 0.95 + 0.22 * slowA;
      cy = -0.35 + cSpaceNorm * 0.75 + 0.22 * slowB;

      const steps = 1 + Math.floor(spdNorm * 3);
      let mag2 = zx * zx + zy * zy;
      for (let s = 0; s < steps; s++) {
        const nx = zx * zx - zy * zy + cx;
        const ny = 2.0 * zx * zy + cy;
        mag2 = nx * nx + ny * ny;
        if (!Number.isFinite(mag2) || mag2 > 3.6) {
          zx = cx * 0.45 + randSigned() * 0.08;
          zy = cy * 0.45 + randSigned() * 0.08;
          mag2 = zx * zx + zy * zy;
          escapeEnv = Math.max(escapeEnv, 0.85);
        } else {
          zx = nx;
          zy = ny;
        }
      }
      escapeEnv *= Math.exp(-dt / 0.65);

      const radNorm = clamp(Math.sqrt(Math.max(mag2, 0)) * 0.55, 0, 1);

      dL1.delayTime.setTargetAtTime(0.32 + spaceNorm * 0.55 + 0.03 * slowA, now, 0.25);
      dR1.delayTime.setTargetAtTime(0.55 + spaceNorm * 0.78 - 0.03 * slowB, now, 0.25);
      dL2.delayTime.setTargetAtTime(0.88 + spaceNorm * 1.05, now, 0.30);
      dR2.delayTime.setTargetAtTime(1.24 + spaceNorm * 1.35, now, 0.30);

      const fb = clamp(0.28 + spaceNorm * 0.32, 0, 0.62);
      fb1L.gain.setTargetAtTime(fb, now, 0.25);
      fb1R.gain.setTargetAtTime(fb * 1.03, now, 0.25);
      fb2L.gain.setTargetAtTime(fb * 0.72, now, 0.30);
      fb2R.gain.setTargetAtTime(fb * 0.75, now, 0.30);

      const wet = clamp(0.30 + spaceNorm * 0.35, 0, 0.65);
      wetL.gain.setTargetAtTime(wet, now, 0.25);
      wetR.gain.setTargetAtTime(wet * 1.03, now, 0.25);

      const spread = clamp(0.45 + stereoNorm * 0.52, 0.2, 0.98);
      if (panL && panR) {
        const sway = 0.12 * slowA;
        panL.pan.setTargetAtTime(clamp(-0.55 - stereoNorm * 0.42 + sway, -0.98, -0.35), now, 0.30);
        panR.pan.setTargetAtTime(clamp(0.55 + stereoNorm * 0.42 + sway, 0.35, 0.98), now, 0.30);
      }

      if (pauseTimer > 0) {
        pauseTimer = Math.max(0, pauseTimer - dt);
        return;
      }

      const pace = clamp((0.45 + spdNorm * 0.75) * (0.5 + amt), 0.25, 1.6);
      eventTimer -= dt * pace;
      if (eventTimer <= 0) {
        if (nextRand() < 0.58) {
          spawnOrbitPad(baseHz, harmNorm, radNorm, spread, levelNorm);
        } else {
          spawnFractalSwirl(harmNorm, radNorm, spread, levelNorm);
        }
        if (nextRand() < 0.25) {
          pauseTimer = randRange(1.2, 3.2);
        }
        eventTimer = randRange(1.3, 3.4);
      }
    },

    onGate({ params = {}, modAmt = 0.6 }) {
      pauseTimer = 0;
      stepOrbitSeed();
      const baseHz = clamp(Number(params.BASE_HZ) || 130, 55, 520);
      const harmNorm = clamp((Number(params.FRACT_HARM) || 68) / 100, 0, 1);
      const spaceNorm = clamp((Number(params.SPACE) || 72) / 100, 0, 1);
      const stereoNorm = clamp((Number(params.STEREO_W) || 86) / 100, 0, 1);
      const levelNorm = clamp(((Number(params.LEVEL) || 72) / 100) * (0.7 + 0.4 * (modAmt || 0.5)), 0, 1);
      const spread = clamp(0.5 + stereoNorm * 0.48, 0.25, 0.98);

      if (nextRand() < 0.65) {
        spawnOrbitPad(baseHz, harmNorm, 0.75 + 0.25 * spaceNorm, spread, levelNorm);
      } else {
        spawnFractalSwirl(harmNorm, 0.7 + 0.3 * spaceNorm, spread, levelNorm);
      }
    },

    destroy() {
      for (const osc of [modLfoL, modLfoR]) {
        try { osc.stop(); osc.disconnect(); } catch (_) {}
      }
      const nodes = [
        dryBusL, dryBusR, panL, panR,
        dL1, dR1, dL2, dR2,
        modGainL, modGainR,
        fbLpL, fbLpR, fbHpL, fbHpR,
        fb1L, fb1R, fb2L, fb2R, wetL, wetR,
        wetPanL, wetPanR, limiter, masterGain
      ];
      for (const n of nodes) {
        if (n) {
          try { n.disconnect(); } catch (_) {}
        }
      }
    }
  };
}
