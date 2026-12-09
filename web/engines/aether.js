import { createCvShaper } from './cv_util.js';

// Aether Ambient Texture & Space Engine (ohne Ton-/Bass-Oszillatoren, nur Textur, Filter & Raum)
export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const shapeCv = createCvShaper({ slewSec: 0.65, depth: 0.55, maxLfoHz: 1.0 });
  const noiseBuf = makeNoiseBuffer(audioCtx);
  const hasStereo = typeof audioCtx.createStereoPanner === 'function';

  // 1. Tiefer atmosphärischer Druck (stark tiefpassgefiltertes Rauschen, kein Ton/Bass-Synth)
  const subNoiseSrc = audioCtx.createBufferSource();
  subNoiseSrc.buffer = noiseBuf;
  subNoiseSrc.loop = true;

  const subLp1 = audioCtx.createBiquadFilter();
  subLp1.type = 'lowpass';
  subLp1.frequency.value = 110;
  subLp1.Q.value = 0.7;

  const subLp2 = audioCtx.createBiquadFilter();
  subLp2.type = 'lowpass';
  subLp2.frequency.value = 110;
  subLp2.Q.value = 0.7;

  const subGain = audioCtx.createGain();
  subGain.gain.value = 0.28;

  // 2. Mittlere Strömungs-/Solarwind-Schicht
  const midNoiseSrc = audioCtx.createBufferSource();
  midNoiseSrc.buffer = noiseBuf;
  midNoiseSrc.loop = true;

  const midBp = audioCtx.createBiquadFilter();
  midBp.type = 'bandpass';
  midBp.frequency.value = 540;
  midBp.Q.value = 0.75;

  const midGain = audioCtx.createGain();
  midGain.gain.value = 0.18;

  // 3. Hohe Äther-/Ionosphären-Textur (feiner Schimmer / Luftschicht)
  const hiNoiseSrc = audioCtx.createBufferSource();
  hiNoiseSrc.buffer = noiseBuf;
  hiNoiseSrc.loop = true;

  const hiHp = audioCtx.createBiquadFilter();
  hiHp.type = 'highpass';
  hiHp.frequency.value = 1800;
  hiHp.Q.value = 0.8;

  const hiBp = audioCtx.createBiquadFilter();
  hiBp.type = 'bandpass';
  hiBp.frequency.value = 2800;
  hiBp.Q.value = 1.6;

  const hiGain = audioCtx.createGain();
  hiGain.gain.value = 0.08;

  // 4. Raum- & Stereo-Netz (weiches Ping-Pong-Echo mit gedämpften Höhen)
  const textureBus = audioCtx.createGain();
  textureBus.gain.value = 0.92;

  const panNode = hasStereo ? audioCtx.createStereoPanner() : null;
  if (panNode) panNode.pan.value = 0.0;

  const delayL = audioCtx.createDelay(2.5);
  const delayR = audioCtx.createDelay(2.5);
  delayL.delayTime.value = 0.37;
  delayR.delayTime.value = 0.59;

  const dampL = audioCtx.createBiquadFilter();
  const dampR = audioCtx.createBiquadFilter();
  dampL.type = 'lowpass';
  dampR.type = 'lowpass';
  dampL.frequency.value = 1900;
  dampR.frequency.value = 2200;

  const fbL = audioCtx.createGain();
  const fbR = audioCtx.createGain();
  fbL.gain.value = 0.46;
  fbR.gain.value = 0.48;

  const wetGain = audioCtx.createGain();
  wetGain.gain.value = 0.42;

  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.80;

  // Routing
  subNoiseSrc.connect(subLp1);
  subLp1.connect(subLp2);
  subLp2.connect(subGain);

  midNoiseSrc.connect(midBp);
  midBp.connect(midGain);

  hiNoiseSrc.connect(hiHp);
  hiHp.connect(hiBp);
  hiBp.connect(hiGain);

  subGain.connect(textureBus);
  midGain.connect(textureBus);
  hiGain.connect(textureBus);

  if (panNode) {
    textureBus.connect(panNode);
    panNode.connect(masterGain);
  } else {
    textureBus.connect(masterGain);
  }

  textureBus.connect(delayL);
  textureBus.connect(delayR);

  delayL.connect(dampL);
  dampL.connect(fbL);
  fbL.connect(delayR);

  delayR.connect(dampR);
  dampR.connect(fbR);
  fbR.connect(delayL);

  delayL.connect(wetGain);
  delayR.connect(wetGain);
  wetGain.connect(masterGain);

  masterGain.connect(out);

  const t0 = audioCtx.currentTime;
  subNoiseSrc.start(t0, 0.11);
  midNoiseSrc.start(t0, 0.67);
  hiNoiseSrc.start(t0, 1.33);

  let swirlPhase = 0;
  let lastNow = null;
  let gateStep = 0;

  // Gate als atmosphärischer "Wellen-/Strömungs-Stoß" durch den Raum (kein Ton)
  function triggerAtmosphereSurge(ctx, cv1 = 0, cv2 = 0, boost = 1.0) {
    const t = ctx.currentTime;
    gateStep += 1;

    const surgeSrc = ctx.createBufferSource();
    surgeSrc.buffer = noiseBuf;
    surgeSrc.loop = true;

    const surgeBp = ctx.createBiquadFilter();
    surgeBp.type = 'bandpass';
    const startFreq = 260 + ((gateStep * 470) % 2200) + Math.abs(cv2 || 0) * 1100;
    const endFreq = Math.max(120, startFreq * 0.45);
    surgeBp.frequency.setValueAtTime(startFreq, t);
    surgeBp.frequency.exponentialRampToValueAtTime(endFreq, t + 1.6);
    surgeBp.Q.setValueAtTime(0.9 + Math.abs(cv1 || 0) * 1.8, t);

    const surgeEnv = ctx.createGain();
    const peak = Math.min(0.24, (0.08 + Math.abs(cv1 || 0) * 0.10) * boost);
    surgeEnv.gain.setValueAtTime(0.0001, t);
    surgeEnv.gain.linearRampToValueAtTime(peak, t + 0.18);
    surgeEnv.gain.exponentialRampToValueAtTime(0.0001, t + 1.75);

    surgeSrc.connect(surgeBp);
    surgeBp.connect(surgeEnv);
    surgeEnv.connect(textureBus);

    surgeSrc.start(t, (gateStep * 0.53) % 1.5);
    surgeSrc.stop(t + 1.85);
  }

  return {
    update({ now, f0 = 110, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5 }) {
      const dt = lastNow === null ? 0.05 : Math.max(0.005, Math.min(0.25, now - lastNow));
      lastNow = now;

      const { c0, c1, c2, c3, n0, n1, n2, n3, amt } = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const m = Math.max(0.25, Math.min(1.5, 0.45 + amt * 1.6));

      // Langsame, organische Eigenbewegung (kein periodischer Synth-LFO)
      swirlPhase += dt * (0.18 + n0 * 0.9 * m);
      const slowWaveA = 0.5 + 0.5 * Math.sin(swirlPhase);
      const slowWaveB = 0.5 + 0.5 * Math.sin(swirlPhase * 0.618 + 1.4);

      // f0 verschiebt die spektrale Schwerpunktlage sanft, ohne Tonhöhe zu erzeugen
      const fScale = Math.max(0.55, Math.min(2.0, (Number.isFinite(f0) ? f0 : 110) / 110));

      const subCut = Math.max(55, Math.min(240, (75 + n0 * 95 * m + slowWaveA * 35) * Math.sqrt(fScale)));
      subLp1.frequency.setTargetAtTime(subCut, now, 0.22);
      subLp2.frequency.setTargetAtTime(subCut, now, 0.22);
      subGain.gain.setTargetAtTime(0.18 + n0 * 0.16, now, 0.20);

      const midCut = Math.max(180, Math.min(2400, (280 + n1 * 1200 * m + slowWaveB * 420) * fScale));
      midBp.frequency.setTargetAtTime(midCut, now, 0.18);
      midBp.Q.setTargetAtTime(0.55 + n1 * 1.25, now, 0.18);
      midGain.gain.setTargetAtTime(0.10 + n1 * 0.22 * m, now, 0.18);

      const hiCut = Math.max(1200, Math.min(6200, (1800 + n2 * 3200 * m + (1 - slowWaveA) * 900) * Math.sqrt(fScale)));
      hiBp.frequency.setTargetAtTime(hiCut, now, 0.16);
      hiBp.Q.setTargetAtTime(0.9 + n2 * 2.2, now, 0.16);
      hiGain.gain.setTargetAtTime(0.03 + n2 * 0.14 * m, now, 0.16);

      if (panNode) {
        const panTarget = Math.max(-0.85, Math.min(0.85, c3 * 0.75 + (slowWaveB - 0.5) * 0.35));
        panNode.pan.setTargetAtTime(panTarget, now, 0.22);
      }

      delayL.delayTime.setTargetAtTime(0.22 + n3 * 0.58, now, 0.24);
      delayR.delayTime.setTargetAtTime(0.36 + n3 * 0.78, now, 0.24);
      fbL.gain.setTargetAtTime(0.28 + n3 * 0.30, now, 0.24);
      fbR.gain.setTargetAtTime(0.30 + n3 * 0.30, now, 0.24);
      wetGain.gain.setTargetAtTime(0.26 + n3 * 0.36, now, 0.24);
    },

    onGate({ audioCtx: ctx, cv1 = 0, cv2 = 0, modAmt = 0.6 }) {
      triggerAtmosphereSurge(ctx || audioCtx, cv1, cv2, 0.9 + 0.4 * (modAmt || 0.5));
    },

    destroy() {
      for (const src of [subNoiseSrc, midNoiseSrc, hiNoiseSrc]) {
        try {
          src.stop();
          src.disconnect();
        } catch (_) {}
      }
      const nodes = [
        subLp1, subLp2, subGain,
        midBp, midGain,
        hiHp, hiBp, hiGain,
        textureBus, panNode, delayL, delayR, dampL, dampR, fbL, fbR, wetGain, masterGain
      ];
      for (const node of nodes) {
        if (node) {
          try {
            node.disconnect();
          } catch (_) {}
        }
      }
    }
  };
}
