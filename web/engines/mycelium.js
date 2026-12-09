import { createCvShaper, createParamSmoother } from './cv_util.js';

const MY_TWO_PI = Math.PI * 2;
const SCALE_RATIOS = [1.0, 1.125, 1.25, 1.5, 1.667, 2.0, 2.25, 2.667];
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];
const GRID_W = 16;
const GRID_H = 16;
const GRID_CELLS = GRID_W * GRID_H;
const HYPHAE_COUNT = 8;
const PLUCK_VOICES = 8;
const SPORE_VOICES = 8;
const PARAM_KEYS = [
  'moisture', 'toxicity', 'space', 'sporeRm', 'fmDepth',
  'spores', 'root', 'stereo', 'level', 'clkStep', 'seed'
];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

function wrapTwoPi(a) {
  if (!Number.isFinite(a)) return 0;
  let x = a % MY_TWO_PI;
  if (x < 0) x += MY_TWO_PI;
  return x;
}

function softLimit(x, ceiling = 0.52) {
  if (!Number.isFinite(x)) return 0;
  const lim = Math.max(ceiling, 0.05);
  const ax = Math.abs(x);
  const knee = lim * 0.72;
  if (ax <= knee) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = ax - knee;
  const span = lim - knee;
  return sign * (knee + span * (over / (over + span)));
}

function findParamValue(params, keys) {
  if (!params || typeof params !== 'object') return undefined;
  for (const k of keys) {
    if (k in params && params[k] !== undefined && params[k] !== null) return params[k];
  }
  const lower = {};
  for (const [k, v] of Object.entries(params)) {
    lower[String(k).toLowerCase()] = v;
  }
  for (const k of keys) {
    const lk = String(k).toLowerCase();
    if (lk in lower && lower[lk] !== undefined && lower[lk] !== null) return lower[lk];
  }
  return undefined;
}

function numParam(params, keys, min, max, fallback) {
  const raw = findParamValue(params, keys);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

function normParam(params, keys, fallbackNorm) {
  const raw = findParamValue(params, keys);
  if (raw === undefined) return fallbackNorm;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackNorm;
  const s = n >= 0 && n <= 1 ? n : n / 100;
  return clamp(s, 0, 1);
}

export function createEngine({ audioCtx, out }) {
  const sr = clamp(audioCtx.sampleRate || 48000, 8000, 192000);
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.035, depth: 0.35, maxLfoHz: 1.5 });

  const smoother = createParamSmoother(
    {
      moisture: 0.55,
      toxicity: 0.35,
      space: 0.68,
      sporeRm: 0.75,
      fmDepth: 0.45,
      spores: 0.48,
      root: 0,
      stereo: 0.82,
      level: 0.65,
      clkStep: 0,
      seed: 1337,
    },
    0.015
  );

  let rng = 0x13579bdf >>> 0;
  let currentSeed = 1337;

  function reseed(newSeed) {
    const s = Math.max(1, Math.min(9999, Math.round(Number(newSeed) || 1337))) >>> 0;
    currentSeed = s;
    rng = ((Math.imul(s, 2654435761) ^ 0xa5a5a5a5) >>> 0);
    if (rng === 0) rng = 0x13579bdf;
  }

  function rand01() {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  }

  function randSigned() {
    return rand01() * 2.0 - 1.0;
  }

  const myceliumGrid = new Uint8Array(GRID_CELLS);
  const nutrientGrid = new Uint8Array(GRID_CELLS);
  const hyphaX = new Int32Array(HYPHAE_COUNT);
  const hyphaY = new Int32Array(HYPHAE_COUNT);
  const hyphaDir = new Int32Array(HYPHAE_COUNT);
  let activeNodesCount = 0;

  function seedNutrients(chaosNorm) {
    for (let i = 0; i < GRID_CELLS; i++) {
      myceliumGrid[i] = 0;
      const r = rand01();
      let nVal = 0;
      if (r < 0.28 + 0.14 * chaosNorm) {
        nVal = Math.min(255, Math.max(0, Math.floor(90 + rand01() * 165)));
      }
      nutrientGrid[i] = nVal;
    }

    activeNodesCount = 0;
    for (let h = 0; h < HYPHAE_COUNT; h++) {
      const x = Math.floor(rand01() * GRID_W) % GRID_W;
      const y = Math.floor(rand01() * GRID_H) % GRID_H;
      const d = Math.floor(rand01() * 4.0) & 3;
      hyphaX[h] = x;
      hyphaY[h] = y;
      hyphaDir[h] = d;

      const idx = y * GRID_W + x;
      if (myceliumGrid[idx] === 0) activeNodesCount++;
      myceliumGrid[idx] = 220;
    }
  }

  const plucks = Array.from({ length: PLUCK_VOICES }, () => ({
    active: false,
    carrierPhase: 0.0,
    modPhase: 0.0,
    baseFreq: 123.47,
    env: 0.0,
    envDecay: 0.9995,
    fmIndex: 0.5,
    brightness: 0.5,
    lpState: 0.0,
    pan: 0.5,
    amp: 0.1,
  }));

  const spores = Array.from({ length: SPORE_VOICES }, () => ({
    active: false,
    phase: 0.0,
    freq: 1200.0,
    env: 0.0,
    decay: 0.98,
    lpState: 0.0,
    pan: 0.5,
    amp: 0.05,
  }));

  const echoLen = Math.max(8192, Math.floor(sr * 0.85));
  const echoBufL = new Float32Array(echoLen);
  const echoBufR = new Float32Array(echoLen);
  let echoWriteIdx = 0;
  let echoLpL = 0.0;
  let echoLpR = 0.0;
  let echoHpL = 0.0;
  let echoHpR = 0.0;

  let breathPhaseSlow = rand01() * MY_TWO_PI;
  let breathPhaseMid = rand01() * MY_TWO_PI;
  let breathPhaseFast = rand01() * MY_TWO_PI;
  let eventSamplesAcc = 0.0;
  let nextEventSec = 0.45;
  let toxBurstEnv = 0.0;

  reseed(currentSeed);
  seedNutrients(0.35);

  function scheduleNextEvent(moistureNorm, toxicityNorm, breathVal) {
    const r = rand01();
    const minSec = 0.07;
    const maxSec = 2.80;

    let baseSec;
    if (r < 0.28 + 0.25 * toxicityNorm) {
      baseSec = minSec + rand01() * (0.45 - 0.20 * moistureNorm);
    } else if (r < 0.72) {
      baseSec = 0.25 + rand01() * (1.15 - 0.55 * moistureNorm);
    } else {
      baseSec = 0.85 + rand01() * (maxSec - 1.10 * moistureNorm);
    }

    const breathMod = 0.65 + 0.70 * breathVal;
    nextEventSec = clamp(baseSec * breathMod, 0.06, 3.60);
    eventSamplesAcc = 0.0;
  }

  function triggerPluck(freqHz, fmDepth, brightness, decayRate, pan, amp) {
    let slot = -1;
    let minEnv = 1e9;
    for (let i = 0; i < PLUCK_VOICES; i++) {
      if (!plucks[i].active) {
        slot = i;
        break;
      }
      if (plucks[i].env < minEnv) {
        minEnv = plucks[i].env;
        slot = i;
      }
    }
    if (slot < 0) return;

    const v = plucks[slot];
    v.active = true;
    v.carrierPhase = rand01() * MY_TWO_PI;
    v.modPhase = rand01() * MY_TWO_PI;
    v.baseFreq = clamp(freqHz, 65.0, 1520.0);
    v.env = 1.0;
    v.envDecay = clamp(decayRate, 0.9990, 0.99990);
    v.fmIndex = clamp(fmDepth, 0.0, 5.5);
    v.brightness = clamp(brightness, 0.15, 1.0);
    v.lpState = 0.0;
    v.pan = clamp(pan, 0.05, 0.95);
    v.amp = clamp(amp, 0.03, 0.26);
  }

  function triggerSpore(freqHz, decayRate, pan, amp) {
    let slot = -1;
    let minEnv = 1e9;
    for (let i = 0; i < SPORE_VOICES; i++) {
      if (!spores[i].active) {
        slot = i;
        break;
      }
      if (spores[i].env < minEnv) {
        minEnv = spores[i].env;
        slot = i;
      }
    }
    if (slot < 0) return;

    const s = spores[slot];
    s.active = true;
    s.phase = rand01() * MY_TWO_PI;
    s.freq = clamp(freqHz, 620.0, 3800.0);
    s.env = 1.0;
    s.decay = clamp(decayRate, 0.955, 0.994);
    s.lpState = 0.0;
    s.pan = clamp(pan, 0.05, 0.95);
    s.amp = clamp(amp, 0.02, 0.12);
  }

  function stepGrowth(moistureNorm, toxicityNorm, rootSemis, stereoNorm, breathVal, fmNorm, sporeNorm) {
    const semiFactor = 1.0 + rootSemis * 0.05946;
    const rootHz = clamp(123.47 * semiFactor, 60.0, 260.0);

    if (rand01() < 0.25 + 0.55 * moistureNorm) {
      const rIdx = Math.floor(rand01() * GRID_CELLS) % GRID_CELLS;
      nutrientGrid[rIdx] = Math.min(255, Math.floor(nutrientGrid[rIdx] + 50.0 + rand01() * 110.0));
    }

    const activeH = Math.min(HYPHAE_COUNT, 1 + Math.floor(rand01() * HYPHAE_COUNT));

    for (let h = 0; h < activeH; h++) {
      if (toxicityNorm > 0.04 && rand01() < toxicityNorm * 0.30) {
        const curIdx = hyphaY[h] * GRID_W + hyphaX[h];
        if (myceliumGrid[curIdx] > 0) {
          myceliumGrid[curIdx] = 0;
          if (activeNodesCount > 0) activeNodesCount--;
        }
        hyphaX[h] = Math.floor(rand01() * GRID_W) % GRID_W;
        hyphaY[h] = Math.floor(rand01() * GRID_H) % GRID_H;
        hyphaDir[h] = Math.floor(rand01() * 4.0) & 3;
        toxBurstEnv = Math.max(toxBurstEnv, 0.25 + rand01() * 0.55 * toxicityNorm);

        if (sporeNorm > 0.03 && rand01() < 0.30 + 0.60 * sporeNorm) {
          const sFreq = 720.0 + rand01() * 2700.0;
          const sDec = 0.960 + rand01() * 0.032;
          const sPan = clamp(0.5 + randSigned() * 0.48 * stereoNorm, 0.05, 0.95);
          triggerSpore(sFreq, sDec, sPan, 0.03 + rand01() * 0.07 * sporeNorm);
        }
      }

      if (rand01() < 0.25 + toxicityNorm * 0.55) {
        const delta = rand01() < 0.5 ? 1 : 3;
        hyphaDir[h] = (hyphaDir[h] + delta) & 3;
      }

      const nx = (hyphaX[h] + DX[hyphaDir[h]] + GRID_W) % GRID_W;
      const ny = (hyphaY[h] + DY[hyphaDir[h]] + GRID_H) % GRID_H;
      hyphaX[h] = nx;
      hyphaY[h] = ny;

      const idx = ny * GRID_W + nx;
      if (myceliumGrid[idx] === 0) {
        activeNodesCount++;
      }
      myceliumGrid[idx] = 255;

      const pan = clamp(0.5 + randSigned() * 0.45 * stereoNorm, 0.05, 0.95);

      if (nutrientGrid[idx] > 25 || rand01() < 0.20 + 0.45 * moistureNorm * breathVal) {
        const nStrength =
          nutrientGrid[idx] > 25 ? nutrientGrid[idx] / 255.0 : 0.25 + rand01() * 0.65;
        if (nutrientGrid[idx] > 25) {
          nutrientGrid[idx] = Math.floor(nutrientGrid[idx] * (0.20 + 0.35 * rand01()));
        }

        const scaleIdx = Math.floor(rand01() * 8.0) & 7;
        const octShift = rand01() < 0.22 ? 0.5 : rand01() > 0.82 ? 1.5 : 1.0;
        const detune = 1.0 + randSigned() * (0.015 + 0.06 * toxicityNorm);
        const freq = rootHz * SCALE_RATIOS[scaleIdx] * octShift * detune;

        const fmDepth =
          (0.15 + rand01() * fmNorm * 4.4) * (0.4 + 0.7 * nStrength + 0.5 * toxicityNorm);
        const brightness = clamp(0.20 + rand01() * 0.75 * fmNorm + 0.20 * toxicityNorm, 0.15, 1.0);
        const decay = 0.99915 + rand01() * 0.00070;
        const amp = clamp(
          (0.06 + rand01() * 0.16 * nStrength) * (0.50 + 0.60 * breathVal),
          0.03,
          0.25
        );
        triggerPluck(freq, fmDepth, brightness, decay, pan, amp);
      }

      if (sporeNorm > 0.03 && rand01() < 0.15 + 0.50 * sporeNorm * (0.4 + 0.8 * breathVal)) {
        const scaleIdx = Math.floor(rand01() * 8.0) & 7;
        const sFreq = clamp(
          rootHz * SCALE_RATIOS[scaleIdx] * (2.0 + rand01() * 4.0) + rand01() * 1200.0,
          650.0,
          3600.0
        );
        const sDec = 0.958 + rand01() * 0.034;
        triggerSpore(sFreq, sDec, pan, 0.025 + rand01() * 0.075 * sporeNorm);
      }
    }

    for (let i = 0; i < GRID_CELLS; i++) {
      if (myceliumGrid[i] > 0) {
        const drop = Math.floor(1.0 + rand01() * (2.0 + toxicityNorm * 16.0));
        if (myceliumGrid[i] <= drop) {
          myceliumGrid[i] = 0;
          if (activeNodesCount > 0) activeNodesCount--;
        } else {
          myceliumGrid[i] -= drop;
        }
      }
    }

    if (activeNodesCount < 3) {
      seedNutrients(toxicityNorm);
    }
  }

  function triggerSporeBurst() {
    toxBurstEnv = 0.85;
    const mo = clamp(smoother.get('moisture'), 0.0, 1.0);
    const tx = clamp(smoother.get('toxicity'), 0.0, 1.0);
    const rt = clamp(smoother.get('root'), -12.0, 12.0);
    const st = clamp(smoother.get('stereo'), 0.0, 1.0);
    const fm = clamp(smoother.get('fmDepth'), 0.0, 1.0);
    const sp = clamp(smoother.get('spores'), 0.0, 1.0);
    for (let k = 0; k < 3; k++) {
      stepGrowth(mo, tx, rt, st, 0.8, fm, sp);
    }
  }

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.015);
    }

    const moistureNorm = clamp(smoother.get('moisture'), 0.0, 1.0);
    const toxicityNorm = clamp(smoother.get('toxicity'), 0.0, 1.0);
    const spaceNorm = clamp(smoother.get('space'), 0.0, 1.0);
    const sporeRmNorm = clamp(smoother.get('sporeRm'), 0.0, 1.0);
    const fmNorm = clamp(smoother.get('fmDepth'), 0.0, 1.0);
    const sporeNorm = clamp(smoother.get('spores'), 0.0, 1.0);
    const rootSemis = clamp(smoother.get('root'), -12.0, 12.0);
    const stereoNorm = clamp(smoother.get('stereo'), 0.0, 1.0);
    const levelNorm = clamp(smoother.get('level'), 0.0, 1.0);
    const nextSeed = Math.max(1, Math.min(9999, Math.round(smoother.get('seed'))));

    if (nextSeed !== currentSeed) {
      reseed(nextSeed);
      seedNutrients(toxicityNorm);
    }

    const incSlow = MY_TWO_PI * (0.045 + 0.06 * moistureNorm) * invSr;
    const incMid = MY_TWO_PI * (0.170 + 0.25 * toxicityNorm) * invSr;
    const incFast = MY_TWO_PI * (0.730 + 1.40 * toxicityNorm) * invSr;

    const toxDecay = Math.exp(-blockSec / 1.4);
    toxBurstEnv = clamp(toxBurstEnv * toxDecay, 0.0, 1.0);

    const maxTap = Math.max(8, echoLen - 8);
    const tap1L = clamp(Math.floor(sr * (0.19 + 0.06 * stereoNorm)), 512, maxTap);
    const tap1R = clamp(Math.floor(sr * (0.29 + 0.08 * stereoNorm)), 512, maxTap);
    const tap2L = clamp(Math.floor(sr * (0.43 + 0.11 * spaceNorm)), 1024, maxTap);
    const tap2R = clamp(Math.floor(sr * (0.57 + 0.14 * spaceNorm)), 1024, maxTap);

    const echoFeedback = clamp(0.32 + spaceNorm * 0.44, 0.10, 0.76);
    const echoWet = spaceNorm * 0.65;
    const sporeEchoMul = 0.25 + sporeRmNorm * 1.45;
    const outGain = levelNorm * 0.45;

    for (let i = 0; i < frames; i++) {
      breathPhaseSlow = wrapTwoPi(breathPhaseSlow + incSlow);
      breathPhaseMid = wrapTwoPi(breathPhaseMid + incMid);
      breathPhaseFast = wrapTwoPi(breathPhaseFast + incFast);

      const bSlow = 0.5 + 0.5 * Math.sin(breathPhaseSlow);
      const bMid = 0.5 + 0.5 * Math.sin(breathPhaseMid);
      const bFast = 0.5 + 0.5 * Math.sin(breathPhaseFast);
      const breathVal = clamp(0.55 * bSlow + 0.30 * bMid + 0.15 * bFast, 0.0, 1.0);

      eventSamplesAcc += 1.0;
      if (eventSamplesAcc >= nextEventSec * sr) {
        stepGrowth(moistureNorm, toxicityNorm, rootSemis, stereoNorm, breathVal, fmNorm, sporeNorm);
        scheduleNextEvent(moistureNorm, toxicityNorm, breathVal);
      }

      let dryL = 0.0;
      let dryR = 0.0;
      let sporeSendL = 0.0;
      let sporeSendR = 0.0;

      for (let pIdx = 0; pIdx < PLUCK_VOICES; pIdx++) {
        const v = plucks[pIdx];
        if (!v.active) continue;

        const modSig = Math.sin(v.modPhase);
        v.modPhase = wrapTwoPi(v.modPhase + MY_TWO_PI * (v.baseFreq * 2.0) * invSr);

        const instFreq = clamp(
          v.baseFreq + modSig * v.baseFreq * 0.24 * v.fmIndex * v.env,
          40.0,
          3400.0
        );
        v.carrierPhase = wrapTwoPi(v.carrierPhase + MY_TWO_PI * instFreq * invSr);

        const rawVoice = Math.sin(v.carrierPhase) * v.env * v.amp;
        const lpCoeff = clamp(0.22 + 0.65 * v.brightness * v.env, 0.12, 0.92);
        v.lpState += lpCoeff * (rawVoice - v.lpState);

        dryL += v.lpState * (1.0 - v.pan);
        dryR += v.lpState * v.pan;

        v.env *= v.envDecay;
        if (v.env < 0.0007) {
          v.active = false;
          v.env = 0.0;
        }
      }

      for (let sIdx = 0; sIdx < SPORE_VOICES; sIdx++) {
        const s = spores[sIdx];
        if (!s.active) continue;

        s.phase = wrapTwoPi(s.phase + MY_TWO_PI * s.freq * invSr);
        const rawSpore = Math.sin(s.phase) * s.env * s.amp;
        s.lpState += 0.45 * (rawSpore - s.lpState);

        const spL = s.lpState * (1.0 - s.pan);
        const spR = s.lpState * s.pan;

        dryL += spL * 0.45;
        dryR += spR * 0.45;
        sporeSendL += spL * sporeEchoMul;
        sporeSendR += spR * sporeEchoMul;

        s.env *= s.decay;
        if (s.env < 0.0008) {
          s.active = false;
          s.env = 0.0;
        }
      }

      const r1L = (echoWriteIdx - tap1L + echoLen) % echoLen;
      const r1R = (echoWriteIdx - tap1R + echoLen) % echoLen;
      const r2L = (echoWriteIdx - tap2L + echoLen) % echoLen;
      const r2R = (echoWriteIdx - tap2R + echoLen) % echoLen;

      const eL = 0.65 * (echoBufL[r1L] || 0.0) + 0.35 * (echoBufL[r2L] || 0.0);
      const eR = 0.65 * (echoBufR[r1R] || 0.0) + 0.35 * (echoBufR[r2R] || 0.0);

      echoLpL += 0.32 * (eL - echoLpL);
      echoLpR += 0.32 * (eR - echoLpR);

      echoHpL += 0.015 * (echoLpL - echoHpL);
      echoHpR += 0.015 * (echoLpR - echoHpR);

      const fbL = echoLpL - echoHpL;
      const fbR = echoLpR - echoHpR;

      const inL = dryL + sporeSendL + (0.65 * fbL + 0.35 * fbR) * echoFeedback;
      const inR = dryR + sporeSendR + (0.65 * fbR + 0.35 * fbL) * echoFeedback;

      echoBufL[echoWriteIdx] = clamp(inL, -1.5, 1.5);
      echoBufR[echoWriteIdx] = clamp(inR, -1.5, 1.5);
      echoWriteIdx = (echoWriteIdx + 1) % echoLen;

      const mixL = dryL + fbL * echoWet;
      const mixR = dryR + fbR * echoWet;

      outL[i] = softLimit(mixL * outGain, 0.52);
      outR[i] = softLimit(mixR * outGain, 0.52);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const baseMoisture = normParam(params, ['MOISTURE', 'moisture'], 0.55);
      const baseToxicity = normParam(params, ['TOXICITY', 'toxicity'], 0.35);
      const baseSpace = normParam(params, ['SPACE', 'space'], 0.68);
      const baseSporeRm = normParam(params, ['SPORE_RM', 'spore_rm', 'sporeRm'], 0.75);
      const baseFmDepth = normParam(params, ['FM_DEPTH', 'fm_depth', 'fmDepth'], 0.45);
      const baseSpores = normParam(params, ['SPORES', 'spores'], 0.48);
      const baseRoot = numParam(params, ['ROOT', 'root'], -12, 12, 0);
      const baseStereo = normParam(params, ['STEREO', 'stereo'], 0.82);
      const baseLevel = normParam(params, ['LEVEL', 'level'], 0.65);
      const clkStepOn = numParam(params, ['CLK_STEP', 'clk_step', 'clkStep'], 0, 1, 0) !== 0;
      const baseSeed = numParam(params, ['SEED', 'seed'], 1, 9999, 1337);

      smoother.setTargets({
        moisture: clamp(baseMoisture + 0.25 * shaped.c0, 0, 1),
        toxicity: clamp(baseToxicity + 0.25 * shaped.c1, 0, 1),
        space: clamp(baseSpace + 0.20 * shaped.c2, 0, 1),
        sporeRm: clamp(baseSporeRm + 0.20 * shaped.c3, 0, 1),
        fmDepth: clamp(baseFmDepth + 0.20 * (shaped.n1 - 0.5), 0, 1),
        spores: clamp(baseSpores + 0.20 * (shaped.n2 - 0.5), 0, 1),
        root: clamp(Math.round(baseRoot + shaped.c0 * 4), -12, 12),
        stereo: baseStereo,
        level: baseLevel,
        clkStep: clkStepOn ? 1 : 0,
        seed: Math.round(baseSeed),
      });

      if (clkStepOn && Math.abs(cv1) > 0.78) {
        const bVal = 0.5 + 0.5 * Math.sin(breathPhaseSlow);
        stepGrowth(baseMoisture, baseToxicity, baseRoot, baseStereo, bVal, baseFmDepth, baseSpores);
      }
      if (Math.abs(cv2) > 0.85) {
        triggerSporeBurst();
      }
    },
    onAction(actionKey) {
      if (actionKey === 'SPORE_BR' || actionKey === 'SPORE' || actionKey === 'TRIG') {
        triggerSporeBurst();
      }
    },
    onGate() {
      triggerSporeBurst();
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
