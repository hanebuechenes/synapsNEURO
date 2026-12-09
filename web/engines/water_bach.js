// Bach: lebendige Strömung, kleine Minnaert-Bläschen & feines Plätschern
import { TWO_PI, clamp, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

export function createEngine({ audioCtx, out }) {
  const rng = createRng(0x22b3c4d5);
  const bank = createBubbleBank(14);

  let lpStream = 0;
  let lpRipple = 0;
  let phFlow = rng.next01() * TWO_PI;
  let phEddy = rng.next01() * TWO_PI;
  let bubAcc = 0;
  let burst = 0;

  const p = { flow: 0.45, bubbles: 0.75, pitch: 0.50, eddy: 0.40, stereo: 0.75, level: 0.80 };

  function spawnBrookBubble() {
    const r = rng.next01();
    const pScale = 0.75 + p.pitch * 0.65;
    // Minnaert-ähnliche kleine Blasen (höher = kürzer & kleiner, kein langes Quietschen)
    const fStart = (180 + r * 420) * pScale;
    const fEnd = fStart * (1.10 + rng.next01() * 0.18);
    const durSec = clamp(0.032 - (fStart / 1800) * 0.016 + rng.next01() * 0.012, 0.010, 0.042);

    bank.spawn({
      fStart,
      fEnd,
      durSec,
      amp: (0.045 + rng.next01() * 0.055) * (0.65 + 0.5 * p.bubbles),
      pan: 0.5 + rng.nextSigned() * (0.25 + p.stereo * 0.40),
      harm: 0.04
    }, audioCtx.sampleRate || 48000, rng);
  }

  return wrapStreamEngine(
    audioCtx,
    out,
    { slewSec: 0.30, depth: 0.45, maxLfoHz: 1.5 },
    ({ n0, n1, n2, n3 }) => {
      p.flow = clamp(0.20 + n0 * 0.60, 0.05, 0.90);
      p.bubbles = clamp(0.35 + n1 * 0.60, 0.10, 0.95);
      p.pitch = clamp(0.25 + n2 * 0.55, 0.05, 0.95);
      p.eddy = clamp(0.20 + n2 * 0.55, 0.05, 0.90);
      p.stereo = clamp(0.50 + n3 * 0.45, 0.10, 1.00);
      p.level = clamp(0.68 + n0 * 0.24, 0.30, 1.00);
    },
    () => { burst = Math.max(burst, 4); spawnBrookBubble(); },
    (i, sr, invSr, bubOut, chL, chR) => {
      phFlow = (phFlow + TWO_PI * (0.16 + p.eddy * 0.22) * invSr) % TWO_PI;
      phEddy = (phEddy + TWO_PI * (1.2 + p.eddy * 2.2) * invSr) % TWO_PI;

      const sFlow = 0.5 + 0.5 * Math.sin(phFlow);
      const sEddy = Math.sin(phEddy);

      const aStream = lpCoeff(180 + p.flow * 260 + sFlow * 90, sr);
      const aRipple = lpCoeff(720 + p.flow * 650 + sEddy * 220, sr);

      const n = rng.nextSigned();
      lpStream += aStream * (n - lpStream);
      lpRipple += aRipple * (n - lpRipple);

      // Dezentes Bach-Rauschen als klares Bett, nicht als Windwand
      const streamBed = lpStream * (0.14 + p.flow * 0.14) + (lpRipple - lpStream) * (0.05 + p.flow * 0.07);

      const cluster = 0.35 + 0.9 * Math.pow(0.5 + 0.5 * Math.sin(phFlow * 2.3), 2);
      bubAcc += (7.0 + p.bubbles * 18.0) * cluster * invSr;

      if (burst > 0 && rng.next01() < 0.35) {
        burst--;
        spawnBrookBubble();
      }

      if (bubAcc >= 1) {
        bubAcc -= 1;
        if (rng.next01() < clamp(0.40 + p.bubbles * 0.55, 0.15, 0.96)) {
          spawnBrookBubble();
          if (rng.next01() < p.eddy * 0.35) burst = 1 + (rng.next01() < 0.5 ? 1 : 0);
        }
      }

      bank.renderSample(invSr, bubOut);
      const pan = clamp(0.5 + sEddy * 0.22 * p.stereo, 0.1, 0.9);
      const gain = p.level * 0.82;

      chL[i] = softClip((streamBed * (1 - pan * 0.3) + bubOut[0]) * gain, 0.65);
      chR[i] = softClip((streamBed * (0.7 + pan * 0.3) + bubOut[1]) * gain, 0.65);
    }
  );
}
