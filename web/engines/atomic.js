import { createCvShaper } from './cv_util.js';

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// Atomic Engine – organische Zerfalls- & Teilchen-Ereignisse mit weitem Stereo-Echo
export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const shapeCv = createCvShaper({ slewSec: 0.55, depth: 0.55, maxLfoHz: 0.9 });
  const noiseBuf = makeNoiseBuffer(audioCtx);
  const hasStereo = typeof audioCtx.createStereoPanner === 'function';

  // Deterministischer PRNG für nicht-repetitive Zerfalls-Ereignisse & Raumverteilung
  let rngState = 0x7F4A7C15 >>> 0;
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

  let pulseEnv = 0.25;

  // Weites Stereo-Bus- & Raum-Echo-Netz
  const dryBusL = audioCtx.createGain();
  const dryBusR = audioCtx.createGain();
  dryBusL.gain.value = 0.85;
  dryBusR.gain.value = 0.85;

  const panL = hasStereo ? audioCtx.createStereoPanner() : null;
  const panR = hasStereo ? audioCtx.createStereoPanner() : null;
  if (panL) panL.pan.value = -0.80;
  if (panR) panR.pan.value = 0.80;

  const dL1 = audioCtx.createDelay(4.0);
  const dR1 = audioCtx.createDelay(4.0);
  const dL2 = audioCtx.createDelay(4.0);
  const dR2 = audioCtx.createDelay(4.0);
  dL1.delayTime.value = 0.34;
  dR1.delayTime.value = 0.61;
  dL2.delayTime.value = 0.95;
  dR2.delayTime.value = 1.29;

  const modLfoL = audioCtx.createOscillator();
  const modLfoR = audioCtx.createOscillator();
  const modGainL = audioCtx.createGain();
  const modGainR = audioCtx.createGain();
  modLfoL.type = 'sine';
  modLfoR.type = 'sine';
  modLfoL.frequency.value = 0.041;
  modLfoR.frequency.value = 0.027;
  modGainL.gain.value = 0.012;
  modGainR.gain.value = 0.016;

  const fbLpL = audioCtx.createBiquadFilter();
  const fbLpR = audioCtx.createBiquadFilter();
  fbLpL.type = 'lowpass';
  fbLpR.type = 'lowpass';
  fbLpL.frequency.value = 1800;
  fbLpR.frequency.value = 2000;

  const fb1L = audioCtx.createGain();
  const fb1R = audioCtx.createGain();
  const fb2L = audioCtx.createGain();
  const fb2R = audioCtx.createGain();
  fb1L.gain.value = 0.36;
  fb1R.gain.value = 0.38;
  fb2L.gain.value = 0.25;
  fb2R.gain.value = 0.27;

  const wetL = audioCtx.createGain();
  const wetR = audioCtx.createGain();
  wetL.gain.value = 0.44;
  wetR.gain.value = 0.46;

  const wetPanL = hasStereo ? audioCtx.createStereoPanner() : null;
  const wetPanR = hasStereo ? audioCtx.createStereoPanner() : null;
  if (wetPanL) wetPanL.pan.value = -0.90;
  if (wetPanR) wetPanR.pan.value = 0.90;

  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.92;

  if (panL && panR) {
    dryBusL.connect(panL);
    dryBusR.connect(panR);
    panL.connect(masterGain);
    panR.connect(masterGain);
  } else {
    dryBusL.connect(masterGain);
    dryBusR.connect(masterGain);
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
  fbLpL.connect(fb1L);
  fb1L.connect(dR1);
  fb1L.connect(dR2);

  dR1.connect(fbLpR);
  fbLpR.connect(fb1R);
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
    wetPanL.connect(masterGain);
    wetPanR.connect(masterGain);
  } else {
    wetL.connect(masterGain);
    wetR.connect(masterGain);
  }

  masterGain.connect(out);

  const t0 = audioCtx.currentTime;
  modLfoL.start(t0);
  modLfoR.start(t0);

  let activeVoices = 0;
  const maxVoices = 4;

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
      p.pan.setValueAtTime(clamp(panPos, -0.96, 0.96), audioCtx.currentTime);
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

  // Schicht 1: Organischer Zerfalls-Impuls (weich gefilterter FM-/Resonanz-Klangkörper)
  function spawnDecayCluster(carHz, fmNorm, decayNorm, stereoSpread, levelNorm, boost = 1.0) {
    if (!acquireSlot()) return;
    const t = audioCtx.currentTime;

    const carrier = audioCtx.createOscillator();
    const mod = audioCtx.createOscillator();
    const modGain = audioCtx.createGain();
    const lp = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();

    const fCar = clamp(carHz * randRange(0.72, 1.38), 65, 1100);
    const fMod = clamp(fCar * (1.41 + randRange(-0.25, 0.45) + fmNorm * 1.1), 90, 2600);
    const attack = randRange(0.015, 0.14);
    const release = clamp(0.18 + decayNorm * 1.45 + randRange(0.05, 0.45), 0.18, 2.2);
    const dur = attack + release;

    carrier.type = nextRand() < 0.7 ? 'sine' : 'triangle';
    carrier.frequency.setValueAtTime(fCar, t);
    carrier.frequency.exponentialRampToValueAtTime(clamp(fCar * randRange(0.75, 1.18), 55, 1100), t + dur);

    mod.type = 'sine';
    mod.frequency.setValueAtTime(fMod, t);
    mod.frequency.exponentialRampToValueAtTime(clamp(fMod * randRange(0.65, 1.25), 75, 2400), t + dur);

    const modAmtHz = clamp(fCar * (0.25 + fmNorm * 2.2), 15, 1600);
    modGain.gain.setValueAtTime(modAmtHz, t);
    modGain.gain.exponentialRampToValueAtTime(1.0, t + dur);

    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(clamp(fCar * (1.8 + fmNorm * 2.5), 180, 2800), t);
    lp.frequency.exponentialRampToValueAtTime(clamp(fCar * 0.85 + 90, 110, 1400), t + dur);
    lp.Q.setValueAtTime(clamp(0.7 + fmNorm * 1.6, 0.6, 2.5), t);

    const peak = clamp(randRange(0.06, 0.15) * (0.45 + 0.75 * levelNorm) * boost, 0.008, 0.22);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(lp);
    lp.connect(env);

    const cleanup = routeVoice(env, randSigned() * stereoSpread);

    carrier.start(t);
    mod.start(t);
    carrier.stop(t + dur + 0.06);
    mod.stop(t + dur + 0.06);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      releaseSlot();
      cleanup();
      try { carrier.disconnect(); mod.disconnect(); modGain.disconnect(); lp.disconnect(); env.disconnect(); } catch (_) {}
    };
    carrier.onended = finish;
    setTimeout(finish, (dur + 0.2) * 1000);
  }

  // Schicht 2: Strahlungs-/Partikel-Rauschen (weicher Bandpass-Staub ohne schrilles Pfeifen)
  function spawnIonizationPuff(carHz, decayNorm, stereoSpread, levelNorm, boost = 1.0) {
    if (!acquireSlot()) return;
    const t = audioCtx.currentTime;
    const src = audioCtx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;

    const bp = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();

    const fCenter = clamp(carHz * randRange(1.1, 2.8), 180, 2600);
    const attack = randRange(0.012, 0.08);
    const release = clamp(0.14 + decayNorm * 0.95 + randRange(0.04, 0.35), 0.14, 1.5);
    const dur = attack + release;

    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(fCenter, t);
    bp.frequency.exponentialRampToValueAtTime(clamp(fCenter * randRange(0.65, 1.35), 140, 2400), t + dur);
    bp.Q.setValueAtTime(clamp(0.75 + randRange(0.1, 1.1), 0.65, 2.2), t);

    const peak = clamp(randRange(0.05, 0.13) * (0.45 + 0.75 * levelNorm) * boost, 0.008, 0.20);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    src.connect(bp);
    bp.connect(env);

    const cleanup = routeVoice(env, randSigned() * stereoSpread);

    src.start(t, randRange(0, 1.9));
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
  let eventTimer = randRange(0.35, 1.0);
  let pauseTimer = 0.0;

  return {
    update({ now, f0 = 110, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const dt = lastNow === null ? 0.05 : clamp(now - lastNow, 0.005, 0.25);
      lastNow = now;

      const { c3, n0, n1, n2, n3, amt } = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });

      const fluxNorm = clamp((Number.isFinite(Number(params.FLUX)) ? Number(params.FLUX) / 100 : 0.45) + 0.3 * n0, 0, 1);
      const carHz = clamp((Number.isFinite(Number(params.CAR_HZ)) ? Number(params.CAR_HZ) : f0 * 2.0) * (0.85 + 0.35 * n1), 65, 1200);
      const fmNorm = clamp((Number.isFinite(Number(params.FM_IDX)) ? Number(params.FM_IDX) / 100 : 0.40) + 0.3 * n2, 0, 1);
      const decayNorm = clamp((Number.isFinite(Number(params.DECAY)) ? Number(params.DECAY) / 100 : 0.35) + 0.25 * n3, 0, 1);
      const spaceNorm = clamp((Number.isFinite(Number(params.SPACE)) ? Number(params.SPACE) / 100 : 0.55) + 0.25 * n3, 0, 1);
      const stereoNorm = clamp((Number.isFinite(Number(params.STEREO_W)) ? Number(params.STEREO_W) / 100 : 0.70) + 0.2 * Math.abs(c3), 0, 1);
      const levelNorm = clamp(Number.isFinite(Number(params.LEVEL)) ? Number(params.LEVEL) / 100 : 0.70, 0, 1);

      pulseEnv = Math.max(0, pulseEnv * Math.exp(-dt * (1.8 + (1.0 - decayNorm) * 4.5)));

      dL1.delayTime.setTargetAtTime(0.26 + spaceNorm * 0.52, now, 0.25);
      dR1.delayTime.setTargetAtTime(0.48 + spaceNorm * 0.74, now, 0.25);
      dL2.delayTime.setTargetAtTime(0.82 + spaceNorm * 0.98, now, 0.30);
      dR2.delayTime.setTargetAtTime(1.16 + spaceNorm * 1.28, now, 0.30);

      const fb = clamp(0.24 + spaceNorm * 0.34, 0, 0.60);
      fb1L.gain.setTargetAtTime(fb, now, 0.25);
      fb1R.gain.setTargetAtTime(fb * 1.03, now, 0.25);
      fb2L.gain.setTargetAtTime(fb * 0.70, now, 0.30);
      fb2R.gain.setTargetAtTime(fb * 0.73, now, 0.30);

      const wet = clamp(0.28 + spaceNorm * 0.36, 0, 0.65);
      wetL.gain.setTargetAtTime(wet, now, 0.25);
      wetR.gain.setTargetAtTime(wet * 1.03, now, 0.25);

      const spread = clamp(0.45 + stereoNorm * 0.52, 0.2, 0.98);
      if (panL && panR) {
        panL.pan.setTargetAtTime(clamp(-0.55 - stereoNorm * 0.42, -0.98, -0.35), now, 0.25);
        panR.pan.setTargetAtTime(clamp(0.55 + stereoNorm * 0.42, 0.35, 0.98), now, 0.25);
      }

      if (pauseTimer > 0) {
        pauseTimer = Math.max(0, pauseTimer - dt);
        return;
      }

      // Flussrate steuert die Zerfalls-Dichte, lässt aber immer Raum & Pausen
      const rateHz = clamp((0.35 + fluxNorm * 3.8) * (0.55 + amt * 0.8), 0.25, 4.8);
      eventTimer -= dt * rateHz;
      if (eventTimer <= 0) {
        pulseEnv = Math.max(pulseEnv, 0.85);
        if (nextRand() < 0.62) {
          spawnDecayCluster(carHz, fmNorm, decayNorm, spread, levelNorm, 0.8 + 0.35 * pulseEnv);
        } else {
          spawnIonizationPuff(carHz, decayNorm, spread, levelNorm, 0.8 + 0.35 * pulseEnv);
        }
        // Gelegentliche kurze Ruhephase, damit Zerfallsketten atmen können
        if (nextRand() < 0.20) {
          pauseTimer = randRange(0.45, 1.4);
        }
        eventTimer = randRange(0.55, 1.65);
      }
    },

    onGate({ params = {}, modAmt = 0.6 }) {
      pauseTimer = 0;
      pulseEnv = 1.0;
      const carHz = clamp(Number(params.CAR_HZ) || 220, 65, 1200);
      const fmNorm = clamp((Number(params.FM_IDX) || 40) / 100, 0, 1);
      const decayNorm = clamp((Number(params.DECAY) || 35) / 100, 0, 1);
      const stereoNorm = clamp((Number(params.STEREO_W) || 70) / 100, 0, 1);
      const levelNorm = clamp(((Number(params.LEVEL) || 70) / 100) * (0.75 + 0.4 * (modAmt || 0.5)), 0, 1);
      const spread = clamp(0.5 + stereoNorm * 0.48, 0.25, 0.98);

      spawnDecayCluster(carHz, fmNorm, decayNorm, spread, levelNorm, 1.15);
      if (nextRand() < 0.55) {
        spawnIonizationPuff(carHz * 1.35, decayNorm, spread, levelNorm, 1.0);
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
        fbLpL, fbLpR,
        fb1L, fb1R, fb2L, fb2R, wetL, wetR,
        wetPanL, wetPanR, masterGain
      ];
      for (const n of nodes) {
        if (n) {
          try { n.disconnect(); } catch (_) {}
        }
      }
    }
  };
}
