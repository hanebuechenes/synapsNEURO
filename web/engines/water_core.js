// Gemeinsamer, C++/synapsESP-freundlicher Wasser-Synthese-Kern
import { createCvShaper } from './cv_util.js';

export const TWO_PI = Math.PI * 2;

export function clamp(v, min, max) {
  return v < min ? min : (v > max ? max : v);
}

export function safe(v, fallback = 0) {
  return Number.isFinite(v) ? v : fallback;
}

export function softClip(x, ceiling = 0.65) {
  const s = safe(x, 0);
  const ax = Math.abs(s);
  const knee = ceiling * 0.72;
  if (ax <= knee) return s;
  const sign = s >= 0 ? 1 : -1;
  const over = ax - knee;
  const span = ceiling - knee;
  return sign * (knee + span * (over / (over + span)));
}

export function lpCoeff(cutHz, sr) {
  const f = clamp(cutHz, 5, sr * 0.45);
  const w = TWO_PI * f;
  return clamp(w / (sr + w), 0.0001, 0.85);
}

export function createRng(seed = 0x517cc1b7) {
  let state = (seed >>> 0) || 0x12345678;
  return {
    next01() {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    },
    nextSigned() {
      return this.next01() * 2 - 1;
    }
  };
}

export function createBubbleBank(voices = 12) {
  const pool = new Array(voices);
  for (let i = 0; i < voices; i++) {
    pool[i] = {
      active: false,
      phase: 0,
      fStart: 200,
      fEnd: 260,
      pos: 0,
      step: 0.02,
      amp: 0.1,
      pan: 0.5,
      harm: 0.05
    };
  }

  return {
    spawn({ fStart, fEnd, durSec, amp, pan, harm = 0.05 }, sr, rng) {
      let slot = -1;
      let oldest = -1;
      for (let i = 0; i < voices; i++) {
        if (!pool[i].active) {
          slot = i;
          break;
        }
        if (pool[i].pos > oldest) {
          oldest = pool[i].pos;
          slot = i;
        }
      }
      if (slot < 0) return;

      const b = pool[slot];
      b.active = true;
      b.phase = rng.next01() * TWO_PI;
      b.fStart = clamp(fStart, 45, 4200);
      b.fEnd = clamp(fEnd, 45, 5200);
      b.pos = 0;
      b.step = 1 / Math.max(4, durSec * sr);
      b.amp = clamp(amp, 0.002, 0.45);
      b.pan = clamp(pan, 0.02, 0.98);
      b.harm = clamp(harm, 0, 0.4);
    },
    renderSample(invSr, outLR) {
      let l = 0;
      let r = 0;
      for (let i = 0; i < voices; i++) {
        const b = pool[i];
        if (!b.active) continue;

        // Glatte Glocken-Hüllkurve ohne harte Klicks
        const s = Math.sin(b.pos * Math.PI);
        const env = s * s;

        // Minnaert-inspirierter Frequenzverlauf
        const curFreq = b.fStart + (b.fEnd - b.fStart) * (b.pos * b.pos);
        b.phase += TWO_PI * curFreq * invSr;
        if (b.phase >= TWO_PI) b.phase -= TWO_PI;

        const sig = (Math.sin(b.phase) + b.harm * Math.sin(2 * b.phase)) * b.amp * env;
        l += sig * (1 - b.pan);
        r += sig * b.pan;

        b.pos += b.step;
        if (b.pos >= 1.0) {
          b.active = false;
        }
      }
      outLR[0] = l;
      outLR[1] = r;
    }
  };
}

export function wrapStreamEngine(audioCtx, out, shaperOpts, onUpdate, onGate, onSample) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1 / sr;
  const shapeCv = createCvShaper(shaperOpts);
  const proc = audioCtx.createScriptProcessor(1024, 0, 2);
  const masterGain = audioCtx.createGain();
  masterGain.gain.value = 0.85;
  proc.connect(masterGain);
  masterGain.connect(out);

  const bubOut = [0, 0];

  proc.onaudioprocess = (ev) => {
    const chL = ev.outputBuffer.getChannelData(0);
    const chR = ev.outputBuffer.getChannelData(1);
    for (let i = 0; i < chL.length; i++) {
      onSample(i, sr, invSr, bubOut, chL, chR);
    }
  };

  return {
    update(args) {
      const shaped = shapeCv(args);
      onUpdate(shaped, args);
    },
    onGate() {
      if (onGate) onGate();
    },
    destroy() {
      try { proc.disconnect(); masterGain.disconnect(); } catch (_) {}
    }
  };
}
