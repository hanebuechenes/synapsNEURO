// Bach: lebendige Strömung, kleine Minnaert-Bläschen & feines Plätschern
import { TWO_PI, clamp, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo)); }
function resolveParam(params, keys) {
  if (!params || typeof params !== 'object') return undefined;
  for (const k of keys) if (k in params && params[k] != null && params[k] !== '') return params[k];
  const low = Object.fromEntries(Object.entries(params).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of keys) { const lk = k.toLowerCase(); if (lk in low && low[lk] != null && low[lk] !== '') return low[lk]; }
  return undefined;
}
function extractBrainInfluence(payload, params) {
  const raw = (payload && (payload.brain || payload.brainState)) || (params && (params.brain || params._brain)) ||
    (payload && payload.nodeData && (payload.nodeData.brain || payload.nodeData.brain_state)) || null;
  const e = resolveParam(params, ['BRAIN_ENERGY', 'brain_energy', 'coherence']);
  const t = resolveParam(params, ['BRAIN_TENSION', 'brain_tension', 'stagnation']);
  const n = resolveParam(params, ['BRAIN_NOVELTY', 'brain_novelty', 'novelty']);
  const b = raw && typeof raw === 'object' ? raw : {};
  return {
    active: Boolean(raw || e !== undefined || t !== undefined || n !== undefined),
    energy: clamp(Number(b.energy ?? b.coherence ?? e ?? 0.5), 0, 1),
    tension: clamp(Number(b.tension ?? b.stagnation ?? b.flux_trend ?? t ?? 0.5), 0, 1),
    novelty: clamp(Number(b.novelty ?? b.reward ?? n ?? 0.5), 0, 1),
  };
}
function extractCvinSignal(payload, params) {
  const rcv = (payload && (payload.cvin ?? payload.cvIn)) ?? resolveParam(params, ['CVIN', 'cvin', 'cv_in']) ??
    (payload && payload.nodeData && (payload.nodeData.cvin ?? payload.nodeData.cv_in));
  let val = 0;
  if (typeof rcv === 'number' && Number.isFinite(rcv)) val = clamp(Math.abs(rcv) > 1.5 ? rcv / 5.0 : rcv, -1.5, 1.5);
  else if (typeof rcv === 'string' && rcv.trim()) { const x = Number(rcv); if (Number.isFinite(x)) val = clamp(Math.abs(x) > 1.5 ? x / 5.0 : x, -1.5, 1.5); }
  else if (rcv && typeof rcv === 'object') val = clamp(Number(rcv.value ?? rcv.cv ?? rcv.level ?? 0) || 0, -1.5, 1.5);
  const rg = (payload && (payload.cvinGate ?? payload.cvInGate)) ?? resolveParam(params, ['CVIN_GATE', 'cvin_gate', 'cvinGate']);
  const gate = typeof rg === 'boolean' ? rg : typeof rg === 'number' ? rg > 0.5 :
    typeof rg === 'string' ? ['1', 'true', 'on', 'high', 'gate'].includes(rg.trim().toLowerCase()) : Math.abs(val) > 0.72;
  return { value: val, mag: clamp(Math.abs(val), 0, 1.5), gate };
}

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
      const gain = (typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72))) <= 0.01 ? 0.0 : Math.pow(clamp(typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72)), 0, 1), 0.72) * 1.65;

      chL[i] = softClip((streamBed * (1 - pan * 0.3) + bubOut[0]) * gain, 0.90);
      chR[i] = softClip((streamBed * (0.7 + pan * 0.3) + bubOut[1]) * gain, 0.90);
    }
  );
}
