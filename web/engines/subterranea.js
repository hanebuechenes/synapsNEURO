import { createCvShaper } from './cv_util.js';
// Portiert & optimiert aus synapsESP (engine_subterranea.cpp) für synapsNeuro
export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const shapeCv = createCvShaper({ slewSec: 0.30, depth: 0.45, maxLfoHz: 2.0 });
  const noiseBuf = makeNoiseBuffer(audioCtx);
  const hasStereo = typeof audioCtx.createStereoPanner === 'function';

  // Grund-Klangfarben (Dual-Oszillator / FM / Rausch-Pfad je nach Charakter)
  const oscA = audioCtx.createOscillator();
  const oscB = audioCtx.createOscillator();
  const modOsc = audioCtx.createOscillator();
  const modGain = audioCtx.createGain();

  oscA.type = 'sawtooth';
  oscB.type = 'sawtooth';
  modOsc.type = 'sine';

  oscA.frequency.value = 110;
  oscB.frequency.value = 165;
  modOsc.frequency.value = 3.2;
  modGain.gain.value = 18;

  const noiseSrc = audioCtx.createBufferSource();
  noiseSrc.buffer = noiseBuf;
  noiseSrc.loop = true;

  const filterA = audioCtx.createBiquadFilter();
  filterA.type = 'lowpass';
  filterA.frequency.value = 650;
  filterA.Q.value = 1.8;

  const filterNoise = audioCtx.createBiquadFilter();
  filterNoise.type = 'bandpass';
  filterNoise.frequency.value = 750;
  filterNoise.Q.value = 1.4;

  const toneGain = audioCtx.createGain();
  toneGain.gain.value = 0.26;

  const noiseGain = audioCtx.createGain();
  noiseGain.gain.value = 0.10;

  const panNode = hasStereo ? audioCtx.createStereoPanner() : null;
  if (panNode) panNode.pan.value = 0.0;

  // Stereo-Echo / Raum für Tiefe & Bewegung
  const delayL = audioCtx.createDelay(1.0);
  const delayR = audioCtx.createDelay(1.0);
  delayL.delayTime.value = 0.14;
  delayR.delayTime.value = 0.21;

  const fbL = audioCtx.createGain();
  const fbR = audioCtx.createGain();
  fbL.gain.value = 0.34;
  fbR.gain.value = 0.34;

  const wetGain = audioCtx.createGain();
  wetGain.gain.value = 0.28;

  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.72;

  // Routing
  modOsc.connect(modGain);
  modGain.connect(oscA.frequency);
  modGain.connect(oscB.frequency);

  oscA.connect(filterA);
  oscB.connect(filterA);
  filterA.connect(toneGain);

  noiseSrc.connect(filterNoise);
  filterNoise.connect(noiseGain);

  const mixNode = audioCtx.createGain();
  toneGain.connect(mixNode);
  noiseGain.connect(mixNode);

  if (panNode) {
    mixNode.connect(panNode);
    panNode.connect(masterGain);
  } else {
    mixNode.connect(masterGain);
  }

  mixNode.connect(delayL);
  mixNode.connect(delayR);
  delayL.connect(fbL);
  delayR.connect(fbR);
  fbL.connect(delayR);
  fbR.connect(delayL);
  delayL.connect(wetGain);
  delayR.connect(wetGain);
  wetGain.connect(masterGain);
  masterGain.connect(out);

  const t0 = audioCtx.currentTime;
  oscA.start(t0);
  oscB.start(t0);
  modOsc.start(t0);
  noiseSrc.start(t0, 0.37);

  let stepCounter = 0;

  function fireTransient(ctx, baseFreq, cv1, cv2, boost = 1.0) {
    const t = ctx.currentTime;
    const pulseOsc = ctx.createOscillator();
    const pulseEnv = ctx.createGain();
    const ratio = [0.5, 1.0, 1.5, 2.0, 2.5][stepCounter % 5];
    stepCounter += 1;
    const hz = Math.max(55, Math.min(2800, baseFreq * ratio * (1.0 + 0.25 * (cv2 || 0))));
    pulseOsc.type = 'triangle';
    pulseOsc.frequency.setValueAtTime(hz, t);
    if ("subterranea" === "water") {
      pulseOsc.frequency.exponentialRampToValueAtTime(Math.max(80, hz * 1.65), t + 0.085);
    }

    const dur = 0.35;
    const peak = Math.min(0.32, (0.10 + Math.abs(cv1 || 0) * 0.14) * boost);
    pulseEnv.gain.setValueAtTime(0.0001, t);
    pulseEnv.gain.linearRampToValueAtTime(peak, t + 0.012);
    pulseEnv.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    pulseOsc.connect(pulseEnv);
    pulseEnv.connect(masterGain);
    pulseOsc.start(t);
    pulseOsc.stop(t + dur + 0.02);
  }

  return {
    update({ now, f0 = 110, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5 }) {
      const base = Math.max(45, Math.min(660, Number.isFinite(f0) ? f0 : 110));
      const shapedCv = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });

      const c0 = shapedCv.c0, c1 = shapedCv.c1, c2 = shapedCv.c2, c3 = shapedCv.c3;

      const n0 = shapedCv.n0, n1 = shapedCv.n1, n2 = shapedCv.n2, n3 = shapedCv.n3;

      const mAmt = Math.max(0.20, Math.min(1.40, 0.4 + shapedCv.amt * 1.6));
// Kräftige Tonhöhen-, Oszillator- & Filterbewegung über CV0..CV3
      const pitchShift = Math.pow(2, (cv0 * 0.75 + (n1 - 0.5) * 0.45) * mAmt);
      const hzA = Math.max(42, Math.min(1400, base * pitchShift));
      const ratioB = 1.498;
      const hzB = Math.max(42, Math.min(2200, hzA * (ratioB + cv1 * 0.25 * mAmt)));

      oscA.frequency.setTargetAtTime(hzA, now, 0.05);
      oscB.frequency.setTargetAtTime(hzB, now, 0.06);

      modOsc.frequency.setTargetAtTime(0.4 + n2 * 14.0 * mAmt, now, 0.06);
      modGain.gain.setTargetAtTime(hzA * (0.04 + n1 * 0.45 * mAmt), now, 0.06);

      const cutMin = 140;
      const cutMax = 2600;
      const cutHz = Math.max(cutMin, Math.min(cutMax, hzA * (1.2 + n2 * 5.5 * mAmt)));
      filterA.frequency.setTargetAtTime(cutHz, now, 0.06);
      filterA.Q.setTargetAtTime(0.8 + n1 * 7.5, now, 0.07);

      filterNoise.frequency.setTargetAtTime(450 + n3 * 3600, now, 0.07);
      toneGain.gain.setTargetAtTime(0.10 + n0 * 0.26, now, 0.07);
      noiseGain.gain.setTargetAtTime(0.06 + n2 * 0.36, now, 0.07);

      if (panNode) {
        panNode.pan.setTargetAtTime(Math.max(-0.9, Math.min(0.9, cv3 * 0.85)), now, 0.08);
      }

      delayL.delayTime.setTargetAtTime(0.04 + n3 * 0.28, now, 0.10);
      delayR.delayTime.setTargetAtTime(0.07 + n3 * 0.36, now, 0.10);
      fbL.gain.setTargetAtTime(0.15 + n2 * 0.38, now, 0.10);
      fbR.gain.setTargetAtTime(0.15 + n2 * 0.38, now, 0.10);
      wetGain.gain.setTargetAtTime(0.12 + n3 * 0.38, now, 0.10);

      // Eigenständige Impulse, wenn CVs stark auslenken
      if (Math.abs(cv1) > 0.58 || Math.abs(cv3) > 0.65) {
        fireTransient(audioCtx, hzA, cv1, cv2, 0.8 + 0.4 * mAmt);
      }
    },
    onGate({ audioCtx: ctx, f0 = 110, cv1 = 0, cv2 = 0, modAmt = 0.6 }) {
      fireTransient(ctx, f0, cv1, cv2, 1.0 + 0.4 * (modAmt || 0.5));
    },
    destroy() {
      for (const s of [oscA, oscB, modOsc, noiseSrc]) {
        try { s.stop(); s.disconnect(); } catch (_) {}
      }
      for (const n of [modGain, filterA, filterNoise, toneGain, noiseGain, panNode, delayL, delayR, fbL, fbR, wetGain, mixNode, masterGain]) {
        if (n) { try { n.disconnect(); } catch (_) {} }
      }
    }
  };
}
