// Tropfen: einzelne, klare Wasser-Tropfen / Bläschen mit Pausen und sanftem Raum
import { clamp, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

export function createEngine({ audioCtx, out }) {
  const rng = createRng(0x33c4d5e6);
  const bank = createBubbleBank(8);

  let lpAmb = 0;
  let dropAcc = 0;
  let nextGapSec = 0.35;

  const p = { rate: 0.42, pitch: 0.52, variation: 0.45, stereo: 0.75, level: 0.82 };

  function spawnDrop() {
    const v = 1 + rng.nextSigned() * (0.12 + p.variation * 0.45);
    const f0 = clamp((190 + p.pitch * 360) * v, 110, 1100);
    // Charakteristischer Tropfen-Pitch-Sweep (kurz & sauber)
    const fEnd = clamp(f0 * (1.28 + rng.next01() * 0.25), 140, 1500);

    bank.spawn({
      fStart: f0,
      fEnd,
      durSec: 0.022 + rng.next01() * 0.026,
      amp: (0.11 + rng.next01() * 0.08) * (0.7 + 0.3 * v),
      pan: 0.5 + rng.nextSigned() * (0.25 + p.stereo * 0.42),
      harm: 0.03
    }, audioCtx.sampleRate || 48000, rng);

    const minGap = 0.09 + (1 - p.rate) * 0.75;
    const maxGap = minGap + 0.35 + (1 - p.rate) * 1.40;
    nextGapSec = minGap + rng.next01() * (maxGap - minGap);
  }

  return wrapStreamEngine(
    audioCtx,
    out,
    { slewSec: 0.25, depth: 0.40, maxLfoHz: 1.0 },
    ({ n0, n1, n2, n3 }) => {
      p.rate = clamp(0.15 + n0 * 0.70, 0.05, 0.95);
      p.pitch = clamp(0.20 + n1 * 0.65, 0.05, 0.95);
      p.variation = clamp(0.15 + n2 * 0.70, 0.05, 0.95);
      p.stereo = clamp(0.50 + n3 * 0.45, 0.10, 1.00);
      p.level = clamp(0.70 + n0 * 0.22, 0.30, 1.00);
    },
    () => { spawnDrop(); },
    (i, sr, invSr, bubOut, chL, chR) => {
      // Nur ein extrem leises, weiches Raum-Fundament, damit einzelne Tropfen klar atmen
      const aAmb = lpCoeff(160, sr);
      lpAmb += aAmb * (rng.nextSigned() - lpAmb);
      const amb = lpAmb * 0.035;

      dropAcc += invSr / Math.max(0.05, nextGapSec);
      if (dropAcc >= 1) {
        dropAcc -= 1;
        spawnDrop();
      }

      bank.renderSample(invSr, bubOut);
      const gain = p.level * 0.85;

      chL[i] = softClip((amb + bubOut[0]) * gain, 0.65);
      chR[i] = softClip((amb + bubOut[1]) * gain, 0.65);
    }
  );
}
