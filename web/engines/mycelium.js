import { createCvShaper } from './cv_util.js';

// Mycelium Wide-Space Ambient Engine
// Weites Stereo, großer Raum, verspieltes leichtes Delay-Echo, gezielte Pausen & wenig Überlagerung
export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const shapeCv = createCvShaper({ slewSec: 0.75, depth: 0.55, maxLfoHz: 0.8 });
  const noiseBuf = makeNoiseBuffer(audioCtx);
  const hasStereo = typeof audioCtx.createStereoPanner === 'function';

  // Deterministischer PRNG für lebendige, nicht-repetitive Verläufe
  let rngState = 0x5EED1234 >>> 0;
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

  // Wachstums-Grid (20x16)
  const gridW = 20;
  const gridH = 16;
  const grid = new Float32Array(gridW * gridH);
  const nutrients = new Float32Array(gridW * gridH);
  let hyphaX = 10;
  let hyphaY = 8;
  let hyphaDir = 1;

  function reseedGrid(seedNum) {
    const s = Math.max(1, Math.floor(Math.abs(seedNum || 110))) >>> 0;
    rngState = (Math.imul(s, 2654435761) ^ 0xA5A5A5A5) >>> 0;
    if (rngState === 0) rngState = 0x13579BDF;
    for (let i = 0; i < grid.length; i++) {
      nutrients[i] = nextRand() < 0.30 ? randRange(0.25, 1.0) : randRange(0.0, 0.12);
      grid[i] = randRange(0.0, 0.25);
    }
    hyphaX = Math.floor(nextRand() * gridW);
    hyphaY = Math.floor(nextRand() * gridH);
    hyphaDir = Math.floor(nextRand() * 4) & 3;
  }
  reseedGrid(110);

  // Weite Stereo-Busse & großer Raum-Echo-Verbund
  const dryBusL = audioCtx.createGain();
  const dryBusR = audioCtx.createGain();
  dryBusL.gain.value = 0.85;
  dryBusR.gain.value = 0.85;

  const panL = hasStereo ? audioCtx.createStereoPanner() : null;
  const panR = hasStereo ? audioCtx.createStereoPanner() : null;
  if (panL) panL.pan.value = -0.82;
  if (panR) panR.pan.value = 0.82;

  // 3 Stereo-Delay-Paare für weiten, tiefen Raum mit leichten Echo-Spielereien
  const dL1 = audioCtx.createDelay(4.0);
  const dR1 = audioCtx.createDelay(4.0);
  const dL2 = audioCtx.createDelay(4.0);
  const dR2 = audioCtx.createDelay(4.0);
  const dL3 = audioCtx.createDelay(4.0);
  const dR3 = audioCtx.createDelay(4.0);

  dL1.delayTime.value = 0.48;
  dR1.delayTime.value = 0.79;
  dL2.delayTime.value = 1.12;
  dR2.delayTime.value = 1.47;
  dL3.delayTime.value = 1.85;
  dR3.delayTime.value = 2.28;

  // Langsame Delay-Zeit-Modulation für verspielte, weiche Echo-Schwebung ohne Tonhöhen-Leiern
  const echoModLfo = audioCtx.createOscillator();
  const echoModLfo2 = audioCtx.createOscillator();
  const echoModGainL = audioCtx.createGain();
  const echoModGainR = audioCtx.createGain();
  echoModLfo.type = 'sine';
  echoModLfo2.type = 'sine';
  echoModLfo.frequency.value = 0.055;
  echoModLfo2.frequency.value = 0.037;
  echoModGainL.gain.value = 0.018;
  echoModGainR.gain.value = 0.022;

  const fbLpL = audioCtx.createBiquadFilter();
  const fbLpR = audioCtx.createBiquadFilter();
  fbLpL.type = 'lowpass';
  fbLpR.type = 'lowpass';
  fbLpL.frequency.value = 1650;
  fbLpR.frequency.value = 1900;

  const fbHpL = audioCtx.createBiquadFilter();
  const fbHpR = audioCtx.createBiquadFilter();
  fbHpL.type = 'highpass';
  fbHpR.type = 'highpass';
  fbHpL.frequency.value = 55;
  fbHpR.frequency.value = 55;

  const fb1L = audioCtx.createGain();
  const fb1R = audioCtx.createGain();
  const fb2L = audioCtx.createGain();
  const fb2R = audioCtx.createGain();
  fb1L.gain.value = 0.44;
  fb1R.gain.value = 0.46;
  fb2L.gain.value = 0.34;
  fb2R.gain.value = 0.36;

  const wetL = audioCtx.createGain();
  const wetR = audioCtx.createGain();
  wetL.gain.value = 0.52;
  wetR.gain.value = 0.54;

  // Sanfter Raum-Panning-Verteiler für die Echo-Rückgaben
  const wetPanL = hasStereo ? audioCtx.createStereoPanner() : null;
  const wetPanR = hasStereo ? audioCtx.createStereoPanner() : null;
  if (wetPanL) wetPanL.pan.value = -0.90;
  if (wetPanR) wetPanR.pan.value = 0.90;

  const limiter = audioCtx.createDynamicsCompressor();
  limiter.threshold.value = -11;
  limiter.knee.value = 20;
  limiter.ratio.value = 3.5;
  limiter.attack.value = 0.025;
  limiter.release.value = 0.30;

  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.86;

  // Dry-Weg
  if (panL && panR) {
    dryBusL.connect(panL);
    dryBusR.connect(panR);
    panL.connect(limiter);
    panR.connect(limiter);
  } else {
    dryBusL.connect(limiter);
    dryBusR.connect(limiter);
  }

  // Delay-Modulation auf lange Echo-Taps legen
  echoModLfo.connect(echoModGainL);
  echoModLfo2.connect(echoModGainR);
  echoModGainL.connect(dL2.delayTime);
  echoModGainR.connect(dR2.delayTime);
  echoModGainL.connect(dL3.delayTime);
  echoModGainR.connect(dR3.delayTime);

  // Raum-Verteilung in 3 gestaffelte Stereo-Echos
  dryBusL.connect(dL1);
  dryBusR.connect(dR1);
  dryBusL.connect(dL2);
  dryBusR.connect(dR2);
  dryBusL.connect(dL3);
  dryBusR.connect(dR3);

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
  fb2L.connect(dR3);
  dR2.connect(fb2R);
  fb2R.connect(dL3);

  dL1.connect(wetL);
  dL2.connect(wetL);
  dL3.connect(wetL);

  dR1.connect(wetR);
  dR2.connect(wetR);
  dR3.connect(wetR);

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

  const t0 = audioCtx.currentTime;
  echoModLfo.start(t0);
  echoModLfo2.start(t0);

  // Begrenzung gleichzeitiger Stimmen, damit es nie überfüllt oder matschig klingt
  let activeVoices = 0;
  const maxConcurrentVoices = 3;

  function acquireVoiceSlot() {
    if (activeVoices >= maxConcurrentVoices) return false;
    activeVoices += 1;
    return true;
  }
  function releaseVoiceSlot() {
    activeVoices = Math.max(0, activeVoices - 1);
  }

  function routeVoice(node, panPos) {
    if (hasStereo && typeof audioCtx.createStereoPanner === 'function') {
      const p = audioCtx.createStereoPanner();
      p.pan.setValueAtTime(Math.max(-0.96, Math.min(0.96, panPos)), audioCtx.currentTime);
      node.connect(p);
      p.connect(dryBusL);
      p.connect(dryBusR);
      return () => {
        try { p.disconnect(); } catch (_) {}
      };
    }
    const gL = audioCtx.createGain();
    const gR = audioCtx.createGain();
    const norm = 0.5 + 0.5 * Math.max(-1, Math.min(1, panPos));
    gL.gain.setValueAtTime(Math.max(0.05, 1.0 - norm * 0.85), audioCtx.currentTime);
    gR.gain.setValueAtTime(Math.max(0.05, 0.15 + norm * 0.85), audioCtx.currentTime);
    node.connect(gL);
    node.connect(gR);
    gL.connect(dryBusL);
    gR.connect(dryBusR);
    return () => {
      try { gL.disconnect(); gR.disconnect(); } catch (_) {}
    };
  }

  // Stimme 1: Langsame, weite Faser-/Wurzel-Schwebung
  function spawnRootDrift(moisture, toxicity, stereoSpread, boost = 1.0) {
    if (!acquireVoiceSlot()) return;
    const t = audioCtx.currentTime;
    const osc1 = audioCtx.createOscillator();
    const osc2 = audioCtx.createOscillator();
    const filter = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();
    const mix = audioCtx.createGain();

    const startHz = randRange(44, 145 + toxicity * 95);
    const endHz = Math.max(34, startHz * randRange(0.75, 1.28));
    const spreadCents = randRange(-24, 24) + (nextRand() < 0.5 ? -11 : 11);

    osc1.type = nextRand() < 0.7 ? 'sine' : 'triangle';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(startHz, t);
    osc2.frequency.setValueAtTime(startHz * Math.pow(2, spreadCents / 1200), t);

    const attack = randRange(0.50, 1.45);
    const hold = randRange(0.35, 1.30);
    const release = randRange(1.50, 3.40);
    const totalDur = attack + hold + release;

    osc1.frequency.exponentialRampToValueAtTime(endHz, t + totalDur);
    osc2.frequency.exponentialRampToValueAtTime(endHz * Math.pow(2, -spreadCents / 1200), t + totalDur);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(randRange(120, 360), t);
    filter.frequency.exponentialRampToValueAtTime(randRange(240, 950 + toxicity * 750), t + attack + hold * 0.5);
    filter.frequency.exponentialRampToValueAtTime(randRange(80, 220), t + totalDur);
    filter.Q.setValueAtTime(randRange(1.0, 4.0), t);

    const peak = Math.min(0.14, randRange(0.035, 0.09) * (0.7 + 0.45 * moisture) * boost);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.setValueAtTime(peak * 0.82, t + attack + hold);
    env.gain.exponentialRampToValueAtTime(0.0001, t + totalDur);

    mix.gain.value = 0.58;
    osc1.connect(mix);
    osc2.connect(mix);
    mix.connect(filter);
    filter.connect(env);

    const panPos = randRange(-0.96, 0.96) * (0.55 + 0.45 * stereoSpread);
    const cleanupPan = routeVoice(env, panPos);

    osc1.start(t);
    osc2.start(t);
    osc1.stop(t + totalDur + 0.06);
    osc2.stop(t + totalDur + 0.06);

    let cleaned = false;
    const finish = () => {
      if (cleaned) return;
      cleaned = true;
      releaseVoiceSlot();
      cleanupPan();
      try { osc1.disconnect(); osc2.disconnect(); mix.disconnect(); filter.disconnect(); env.disconnect(); } catch (_) {}
    };
    osc1.onended = finish;
    setTimeout(finish, (totalDur + 0.2) * 1000);
  }

  // Stimme 2: Weicher Luft-/Sporen-Wirbel, der gern in die langen Echo-Taps hineinfließt
  function spawnSporeCurrent(moisture, toxicity, stereoSpread, boost = 1.0) {
    if (!acquireVoiceSlot()) return;
    const t = audioCtx.currentTime;
    const src = audioCtx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;

    const bp = audioCtx.createBiquadFilter();
    bp.type = 'bandpass';
    const fStart = randRange(240, 2600 + toxicity * 1500);
    const fEnd = Math.max(120, fStart * randRange(0.5, 1.5));
    const attack = randRange(0.25, 0.95);
    const release = randRange(1.0, 2.5);
    const totalDur = attack + release;

    bp.frequency.setValueAtTime(fStart, t);
    bp.frequency.exponentialRampToValueAtTime(fEnd, t + totalDur);
    bp.Q.setValueAtTime(randRange(1.1, 5.2), t);

    const env = audioCtx.createGain();
    const peak = Math.min(0.13, randRange(0.025, 0.075) * (0.65 + 0.55 * moisture) * boost);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + totalDur);

    src.connect(bp);
    bp.connect(env);

    const panPos = randRange(-0.96, 0.96) * (0.6 + 0.4 * stereoSpread);
    const cleanupPan = routeVoice(env, panPos);

    src.start(t, randRange(0, 1.9));
    src.stop(t + totalDur + 0.06);

    let cleaned = false;
    const finish = () => {
      if (cleaned) return;
      cleaned = true;
      releaseVoiceSlot();
      cleanupPan();
      try { src.disconnect(); bp.disconnect(); env.disconnect(); } catch (_) {}
    };
    src.onended = finish;
    setTimeout(finish, (totalDur + 0.2) * 1000);
  }

  // Stimme 3: Feine, vereinzelt aufleuchtende Sporen-Resonanz (mit langem Nachhall im Echo)
  function spawnSporeSpark(moisture, toxicity, stereoSpread, boost = 1.0) {
    if (!acquireVoiceSlot()) return;
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const bp = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();

    const freq = randRange(190, 2100 + toxicity * 1300);
    const attack = randRange(0.30, 1.05);
    const release = randRange(1.30, 3.10);
    const totalDur = attack + release;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(95, freq * randRange(0.84, 1.16)), t + totalDur);

    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(freq * randRange(0.85, 1.3), t);
    bp.Q.setValueAtTime(randRange(2.2, 6.5), t);

    const peak = Math.min(0.085, randRange(0.012, 0.048) * (0.6 + 0.45 * moisture) * boost);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + totalDur);

    osc.connect(bp);
    bp.connect(env);

    const panPos = randRange(-0.96, 0.96) * (0.65 + 0.35 * stereoSpread);
    const cleanupPan = routeVoice(env, panPos);

    osc.start(t);
    osc.stop(t + totalDur + 0.06);

    let cleaned = false;
    const finish = () => {
      if (cleaned) return;
      cleaned = true;
      releaseVoiceSlot();
      cleanupPan();
      try { osc.disconnect(); bp.disconnect(); env.disconnect(); } catch (_) {}
    };
    osc.onended = finish;
    setTimeout(finish, (totalDur + 0.2) * 1000);
  }

  let lastNow = null;
  let timer = randRange(1.2, 2.8);
  let pauseRemaining = 0.0;
  let lastSeedBucket = -1;

  const dx = [1, 0, -1, 0];
  const dy = [0, 1, 0, -1];

  function stepNetworkAndSpawn(moisture, toxicity, sporesAmt, stereoSpread) {
    if (nextRand() < (0.25 + 0.55 * toxicity)) {
      hyphaDir = (hyphaDir + (nextRand() < 0.5 ? 1 : 3)) & 3;
    } else if (nextRand() < 0.25) {
      hyphaDir = (hyphaDir + 1) & 3;
    }

    hyphaX = (hyphaX + dx[hyphaDir] + gridW) % gridW;
    hyphaY = (hyphaY + dy[hyphaDir] + gridH) % gridH;
    const idx = hyphaY * gridW + hyphaX;

    const rich = nutrients[idx] > 0.4;
    if (rich) {
      nutrients[idx] *= randRange(0.2, 0.5);
      grid[idx] = Math.min(1.0, grid[idx] + 0.6);
    } else {
      grid[idx] = Math.min(1.0, grid[idx] + randRange(0.15, 0.45) * (0.5 + moisture));
      if (nextRand() < 0.25 + 0.35 * moisture) {
        const rIdx = Math.floor(nextRand() * grid.length);
        nutrients[rIdx] = Math.min(1.0, nutrients[rIdx] + randRange(0.25, 0.75));
      }
    }

    const boost = rich ? 1.2 : 0.85;
    // Meist nur 1 (höchstens 2) Stimmen pro Schub, damit Platz für Raum & Pausen bleibt
    const roll = nextRand();
    if (roll < 0.42) {
      spawnRootDrift(moisture, toxicity, stereoSpread, boost);
    } else if (roll < 0.78) {
      spawnSporeCurrent(moisture, toxicity, stereoSpread, boost * (0.7 + sporesAmt * 0.6));
    } else if (sporesAmt > 0.1) {
      spawnSporeSpark(moisture, toxicity, stereoSpread, boost * (0.6 + sporesAmt * 0.8));
    }

    // Gelegentliche Atem-/Ruhepause einstreuen, in der nur das weite Echo weiterwebt
    if (nextRand() < 0.24) {
      pauseRemaining = randRange(1.4, 3.8);
    }
  }

  return {
    update({ now, f0 = 110, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5 }) {
      const dt = lastNow === null ? 0.05 : Math.max(0.005, Math.min(0.25, now - lastNow));
      lastNow = now;

      const { c3, n0, n1, n2, n3, amt } = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const m = Math.max(0.25, Math.min(1.5, 0.45 + amt * 1.6));

      const seedBucket = Math.floor(Math.max(1, Math.min(999, (Number.isFinite(f0) ? f0 : 110))));
      if (lastSeedBucket !== -1 && Math.abs(seedBucket - lastSeedBucket) >= 12) {
        reseedGrid(seedBucket);
      }
      lastSeedBucket = seedBucket;

      const moisture = n0;
      const toxicity = n1;
      const sporesAmt = n2;
      const spaceAmt = n3;
      const stereoSpread = Math.min(1.0, 0.55 + spaceAmt * 0.45 + Math.abs(c3) * 0.25);

      // Großer Raum & leichte Echo-Spielereien über SPACE / CV3
      dL1.delayTime.setTargetAtTime(0.36 + spaceAmt * 0.65, now, 0.30);
      dR1.delayTime.setTargetAtTime(0.62 + spaceAmt * 0.92, now, 0.30);
      dL2.delayTime.setTargetAtTime(0.95 + spaceAmt * 1.15, now, 0.35);
      dR2.delayTime.setTargetAtTime(1.28 + spaceAmt * 1.45, now, 0.35);
      dL3.delayTime.setTargetAtTime(1.65 + spaceAmt * 1.75, now, 0.40);
      dR3.delayTime.setTargetAtTime(2.05 + spaceAmt * 2.10, now, 0.40);

      echoModGainL.gain.setTargetAtTime(0.006 + spaceAmt * 0.032 * m, now, 0.35);
      echoModGainR.gain.setTargetAtTime(0.008 + spaceAmt * 0.038 * m, now, 0.35);

      const fbMain = Math.min(0.64, 0.30 + spaceAmt * 0.32);
      const fbSub = Math.min(0.52, 0.20 + spaceAmt * 0.30);
      fb1L.gain.setTargetAtTime(fbMain, now, 0.30);
      fb1R.gain.setTargetAtTime(fbMain * 1.03, now, 0.30);
      fb2L.gain.setTargetAtTime(fbSub, now, 0.35);
      fb2R.gain.setTargetAtTime(fbSub * 1.04, now, 0.35);

      const wet = Math.min(0.70, 0.34 + spaceAmt * 0.34);
      wetL.gain.setTargetAtTime(wet, now, 0.30);
      wetR.gain.setTargetAtTime(wet * 1.03, now, 0.30);

      if (panL && panR) {
        const sway = Math.sin(now * 0.08) * 0.14 + c3 * 0.18;
        panL.pan.setTargetAtTime(Math.max(-0.98, Math.min(-0.45, -0.82 + sway)), now, 0.35);
        panR.pan.setTargetAtTime(Math.max(0.45, Math.min(0.98, 0.82 + sway)), now, 0.35);
      }

      if (pauseRemaining > 0) {
        pauseRemaining = Math.max(0, pauseRemaining - dt);
        return;
      }

      const rate = Math.max(0.30, (0.45 + moisture * 0.70 + toxicity * 0.80) * m);
      timer -= dt * rate;
      if (timer <= 0) {
        stepNetworkAndSpawn(moisture, toxicity, sporesAmt, stereoSpread);
        timer = randRange(1.4, 3.8);
      }
    },

    onGate({ cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.6 }) {
      pauseRemaining = 0.0;
      const m = Math.max(0.35, Math.min(1.5, 0.5 + (modAmt || 0.5)));
      const mo = Math.max(0, Math.min(1, 0.5 + 0.5 * cv0));
      const tx = Math.max(0, Math.min(1, 0.5 + 0.5 * cv1));
      const sp = Math.max(0, Math.min(1, 0.5 + 0.5 * cv2));
      const st = Math.min(1.0, 0.60 + Math.abs(cv3 || 0) * 0.40);

      // Gate löst gezielt nur 1–2 Schichten aus, damit Platz für das Echo bleibt
      if (nextRand() < 0.6) {
        spawnRootDrift(mo, tx, st, 0.9 + 0.3 * m);
      } else {
        spawnSporeCurrent(mo, tx, st, 0.9 + 0.3 * m);
      }
      if (sp > 0.35 && nextRand() < 0.5) {
        spawnSporeSpark(mo, tx, st, 0.8 + 0.3 * m);
      }
    },

    destroy() {
      for (const osc of [echoModLfo, echoModLfo2]) {
        try { osc.stop(); osc.disconnect(); } catch (_) {}
      }
      const nodes = [
        dryBusL, dryBusR, panL, panR,
        dL1, dR1, dL2, dR2, dL3, dR3,
        echoModGainL, echoModGainR,
        fbLpL, fbLpR, fbHpL, fbHpR,
        fb1L, fb1R, fb2L, fb2R, wetL, wetR,
        wetPanL, wetPanR, limiter, masterGain
      ];
      for (const node of nodes) {
        if (node) {
          try { node.disconnect(); } catch (_) {}
        }
      }
    }
  };
}
