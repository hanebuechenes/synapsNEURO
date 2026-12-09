// Meer / Brandung: langsame Wellen-Zyklen, tiefer Grundkörper & weiches Rollen
import { TWO_PI, clamp, safe, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

export function createEngine({ audioCtx, out }) {
  const rng = createRng(0x11a2b3c4);
  const bank = createBubbleBank(8);

  let lpSub = 0;
  let lpSurf = 0;
  let phCycle = rng.next01() * TWO_PI;
  let phSwell = rng.next01() * TWO_PI;
  let bubAcc = 0;
  let surge = 0;

  const p = { swell: 0.45, depth: 0.65, foam: 0.25, stereo: 0.75, level: 0.80 };

  function spawnRoll() {
    const fBase = 65 + rng.next01() * 110 * (0.6 + p.depth * 0.6);
    bank.spawn({
      fStart: fBase,
      fEnd: fBase * (1.03 + rng.next01() * 0.08),
      durSec: 0.08 + rng.next01() * 0.16,
      amp: 0.04 + rng.next01() * 0.05,
      pan: 0.5 + rng.nextSigned() * (0.2 + p.stereo * 0.35),
      harm: 0.04
    }, audioCtx.sampleRate || 48000, rng);
  }

  return wrapStreamEngine(
    audioCtx,
    out,
    { slewSec: 0.50, depth: 0.40, maxLfoHz: 0.6 },
    ({ n0, n1, n2, n3 }) => {
      p.swell = clamp(0.20 + n0 * 0.65, 0.05, 0.95);
      p.depth = clamp(0.30 + n1 * 0.60, 0.10, 0.95);
      p.foam = clamp(0.08 + n2 * 0.35, 0.02, 0.55);
      p.stereo = clamp(0.45 + n3 * 0.50, 0.10, 1.00);
      p.level = clamp(0.65 + n0 * 0.25, 0.30, 1.00);
    },
    () => { surge = Math.min(1, surge + 0.45); spawnRoll(); },
    (i, sr, invSr, bubOut, chL, chR) => {
      const cycleHz = 0.05 + p.swell * 0.09; // ~7..20 s Wellenzyklus
      const swellHz = 0.19 + p.swell * 0.18;
      phCycle = (phCycle + TWO_PI * cycleHz * invSr) % TWO_PI;
      phSwell = (phSwell + TWO_PI * swellHz * invSr) % TWO_PI;

      // Asymmetrische Welle: langsames Anrollen, sanftes Abflauen
      const rawWave = 0.5 + 0.5 * Math.sin(phCycle);
      const waveEnv = Math.pow(rawWave, 1.6);
      const subMod = 0.5 + 0.5 * Math.sin(phSwell);
      surge *= Math.exp(-invSr / 3.0);

      const cutSub = 85 + waveEnv * 140 * p.depth + surge * 90;
      const cutSurf = 260 + waveEnv * 620 * (0.3 + p.foam) + surge * 300;
      const aSub = lpCoeff(cutSub, sr);
      const aSurf = lpCoeff(cutSurf, sr);

      const n = rng.nextSigned();
      lpSub += aSub * (n - lpSub);
      lpSurf += aSurf * (n - lpSurf);

      const surfBand = lpSurf - lpSub;
      const bed = lpSub * (0.34 + 0.22 * p.depth) * (0.55 + 0.55 * waveEnv)
                + surfBand * p.foam * (0.25 + 0.85 * waveEnv * subMod);

      bubAcc += (1.5 + waveEnv * 6.0 * p.foam) * invSr;
      if (bubAcc >= 1) {
        bubAcc -= 1;
        if (waveEnv > 0.25 && rng.next01() < 0.45) spawnRoll();
      }

      bank.renderSample(invSr, bubOut);
      const pan = clamp(0.5 + Math.sin(phSwell) * 0.25 * p.stereo, 0.1, 0.9);
      const gain = p.level * (0.75 + surge * 0.25);

      chL[i] = softClip((bed * (1 - pan * 0.35) + bubOut[0]) * gain, 0.65);
      chR[i] = softClip((bed * (0.65 + pan * 0.35) + bubOut[1]) * gain, 0.65);
    }
  );
}
