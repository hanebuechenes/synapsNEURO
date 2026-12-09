// Wasserfall: kraftvoller, breiter Fallstrom + Gischt-/Blasen-Sprudeln
import { TWO_PI, clamp, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

export function createEngine({ audioCtx, out }) {
  const rng = createRng(0x55e6f708);
  const bank = createBubbleBank(14);

  let lpDeep = 0;
  let lpMid = 0;
  let lpSpray = 0;
  let phChurn = rng.next01() * TWO_PI;
  let bubAcc = 0;

  const p = { power: 0.60, spray: 0.45, churn: 0.45, stereo: 0.80, level: 0.78 };

  function spawnChurnBubble() {
    const fStart = 95 + rng.next01() * 340 * (0.7 + p.spray * 0.6);
    bank.spawn({
      fStart,
      fEnd: fStart * (1.06 + rng.next01() * 0.16),
      durSec: 0.015 + rng.next01() * 0.045,
      amp: (0.045 + rng.next01() * 0.065) * (0.6 + 0.5 * p.power),
      pan: 0.5 + rng.nextSigned() * (0.30 + p.stereo * 0.42),
      harm: 0.06
    }, audioCtx.sampleRate || 48000, rng);
  }

  return wrapStreamEngine(
    audioCtx,
    out,
    { slewSec: 0.35, depth: 0.42, maxLfoHz: 1.0 },
    ({ n0, n1, n2, n3 }) => {
      p.power = clamp(0.30 + n0 * 0.65, 0.10, 0.98);
      p.spray = clamp(0.15 + n1 * 0.65, 0.05, 0.95);
      p.churn = clamp(0.20 + n2 * 0.60, 0.05, 0.90);
      p.stereo = clamp(0.50 + n3 * 0.45, 0.10, 1.00);
      p.level = clamp(0.65 + n0 * 0.25, 0.30, 1.00);
    },
    () => { for (let k = 0; k < 5; k++) spawnChurnBubble(); },
    (i, sr, invSr, bubOut, chL, chR) => {
      phChurn = (phChurn + TWO_PI * (0.25 + p.churn * 0.65) * invSr) % TWO_PI;
      const churnEnv = 0.82 + 0.18 * Math.sin(phChurn);

      const n = rng.nextSigned();
      lpDeep += lpCoeff(130 + p.power * 90, sr) * (n - lpDeep);
      lpMid += lpCoeff(680 + p.power * 520, sr) * (n - lpMid);
      lpSpray += lpCoeff(2400 + p.spray * 1800, sr) * (n - lpSpray);

      const bed =
        lpDeep * (0.28 + p.power * 0.25) +
        (lpMid - lpDeep) * (0.16 + p.power * 0.16) +
        (lpSpray - lpMid) * p.spray * 0.14;

      bubAcc += (12 + p.power * 26) * churnEnv * invSr;
      while (bubAcc >= 1) {
        bubAcc -= 1;
        if (rng.next01() < 0.65) spawnChurnBubble();
      }

      bank.renderSample(invSr, bubOut);
      const gain = p.level * 0.78 * churnEnv;

      chL[i] = softClip((bed * 0.92 + bubOut[0]) * gain, 0.65);
      chR[i] = softClip((bed * 1.08 + bubOut[1]) * gain, 0.65);
    }
  );
}
