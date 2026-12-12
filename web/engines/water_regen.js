// Regen: dichter stochastischer Tropfen-Teppich + feines hochfrequentes Prasseln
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
      const gain = (typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72))) <= 0.01 ? 0.0 : Math.pow(clamp(typeof levelNorm === 'number' ? levelNorm : (typeof level === 'number' ? level : (typeof cfg !== 'undefined' && cfg && cfg.level !== undefined ? cfg.level : 0.72)), 0, 1), 0.72) * 1.65;

      chL[i] = softClip((patterBed * 0.85 + bubOut[0]) * gain, 0.90);
      chR[i] = softClip((patterBed * 1.15 + bubOut[1]) * gain, 0.90);
    }
  );
}
