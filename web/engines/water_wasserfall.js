// Wasserfall: kraftvoller, breiter Fallstrom + Gischt-/Blasen-Sprudeln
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
      const gain = (typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72))) <= 0.01 ? 0.0 : Math.pow(clamp(typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72)), 0, 1), 0.72) * 1.65;

      chL[i] = softClip((bed * 0.92 + bubOut[0]) * gain, 0.90);
      chR[i] = softClip((bed * 1.08 + bubOut[1]) * gain, 0.90);
    }
  );
}
