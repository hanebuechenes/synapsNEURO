// Regen: dichter stochastischer Tropfen-Teppich + feines hochfrequentes Prasseln
import { TWO_PI, clamp, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

export function createEngine({ audioCtx, out }) {
  const rng = createRng(0x44d5e6f7);
  const bank = createBubbleBank(16);

  let lpBase = 0;
  let lpHi = 0;
  let phGust = rng.next01() * TWO_PI;
  let dropAcc = 0;

  const p = { density: 0.65, brightness: 0.55, gust: 0.30, stereo: 0.80, level: 0.78 };

  function spawnRainDrop() {
    const fStart = 420 + rng.next01() * 1100 * (0.5 + p.brightness * 0.9);
    bank.spawn({
      fStart,
      fEnd: fStart * (0.92 + rng.next01() * 0.18),
      durSec: 0.006 + rng.next01() * 0.012,
      amp: (0.025 + rng.next01() * 0.035) * (0.5 + 0.6 * p.density),
      pan: 0.5 + rng.nextSigned() * (0.35 + p.stereo * 0.45),
      harm: 0.02
    }, audioCtx.sampleRate || 48000, rng);
  }

  return wrapStreamEngine(
    audioCtx,
    out,
    { slewSec: 0.35, depth: 0.40, maxLfoHz: 0.8 },
    ({ n0, n1, n2, n3 }) => {
      p.density = clamp(0.25 + n0 * 0.70, 0.05, 0.98);
      p.brightness = clamp(0.25 + n1 * 0.65, 0.05, 0.95);
      p.gust = clamp(0.10 + n2 * 0.55, 0.0, 0.80);
      p.stereo = clamp(0.55 + n3 * 0.40, 0.10, 1.00);
      p.level = clamp(0.65 + n0 * 0.25, 0.30, 1.00);
    },
    () => { for (let k = 0; k < 4; k++) spawnRainDrop(); },
    (i, sr, invSr, bubOut, chL, chR) => {
      phGust = (phGust + TWO_PI * (0.12 + p.gust * 0.15) * invSr) % TWO_PI;
      const gustEnv = 1.0 - p.gust * 0.25 * (0.5 - 0.5 * Math.sin(phGust));

      const n = rng.nextSigned();
      lpBase += lpCoeff(320, sr) * (n - lpBase);
      lpHi += lpCoeff(2200 + p.brightness * 2400, sr) * (n - lpHi);

      const patterBed = (lpHi - lpBase) * (0.08 + p.density * 0.12) * gustEnv;

      dropAcc += (25 + p.density * 85) * gustEnv * invSr;
      while (dropAcc >= 1) {
        dropAcc -= 1;
        spawnRainDrop();
      }

      bank.renderSample(invSr, bubOut);
      const gain = p.level * 0.80;

      chL[i] = softClip((patterBed * 0.85 + bubOut[0]) * gain, 0.65);
      chR[i] = softClip((patterBed * 1.15 + bubOut[1]) * gain, 0.65);
    }
  );
}
