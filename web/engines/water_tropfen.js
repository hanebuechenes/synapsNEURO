// Tropfen: einzelne, klare Wasser-Tropfen / Bläschen mit Pausen und sanftem Raum
import { clamp, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';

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
      const gain = (typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72))) <= 0.01 ? 0.0 : Math.pow(clamp(typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72)), 0, 1), 0.72) * 1.65;

      chL[i] = softClip((amb + bubOut[0]) * gain, 0.90);
      chR[i] = softClip((amb + bubOut[1]) * gain, 0.90);
    }
  );
}
