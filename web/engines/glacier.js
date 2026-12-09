import { createCvShaper, createParamSmoother } from './cv_util.js';

// Eis- & Gletscher-Welt im 3D-Raum:
// Ruhige, kalte Eis-/Gletscherschichten, kristalline Reflexionen, 8 Zeitloops
// und seltene, räumlich lokalisierte Mikro-Crackler mit variierender Lautstärke.
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = [
  'baseHz',
  'drift',
  'shimmer',
  'crackAmt',
  'calveAmt',
  'frostHz',
  'echoDecay',
  'chaosRate',
  'space',
  'stereoW',
  'level',
];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

function wrapTwoPi(a) {
  if (!Number.isFinite(a)) return 0;
  let x = a % TWO_PI;
  if (x < 0) x += TWO_PI;
  return x;
}

function rand01() {
  return Math.random();
}

function randSigned() {
  return Math.random() * 2.0 - 1.0;
}

function randRange(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

function softClip(x, lim = 0.76) {
  if (!Number.isFinite(x)) return 0;
  const a = Math.abs(x);
  const k = lim * 0.72;
  if (a <= k) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = a - k;
  const span = lim - k;
  return sign * (k + span * (over / (over + span)));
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
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

function normParam(params, keys, fallbackNorm) {
  const raw = findParamValue(params, keys);
  if (raw === undefined) return fallbackNorm;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackNorm;
  const s = n >= 0 && n <= 1 ? n : n / 100;
  return clamp(s, 0, 1);
}

function makeBiquad(sr) {
  return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, x1: 0, x2: 0, y1: 0, y2: 0, sr };
}

function setBandpass(bq, freq, q) {
  const sr = bq.sr;
  const f = clamp(freq, 30, sr * 0.45);
  const safeQ = clamp(q, 0.5, 24.0);
  const w0 = TWO_PI * f / sr;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const alpha = sinW / (2.0 * safeQ);
  const a0 = 1.0 + alpha;
  bq.b0 = alpha / a0;
  bq.b1 = 0.0;
  bq.b2 = -alpha / a0;
  bq.a1 = (-2.0 * cosW) / a0;
  bq.a2 = (1.0 - alpha) / a0;
}

function stepBiquad(bq, x) {
  const s = Number.isFinite(x) ? x : 0.0;
  const y = bq.b0 * s + bq.b1 * bq.x1 + bq.b2 * bq.x2 - bq.a1 * bq.y1 - bq.a2 * bq.y2;
  bq.x2 = bq.x1;
  bq.x1 = s;
  bq.y2 = bq.y1;
  bq.y1 = Number.isFinite(y) ? y : 0.0;
  return bq.y1;
}

export function createEngine({ audioCtx, out }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.04, depth: 0.30, maxLfoHz: 1.4 });

  const smoother = createParamSmoother(
    {
      baseHz: 196,
      drift: 0.40,
      shimmer: 0.50,
      crackAmt: 0.42,
      calveAmt: 0.48,
      frostHz: 2400,
      echoDecay: 0.55,
      chaosRate: 0.50,
      space: 0.68,
      stereoW: 0.85,
      level: 0.70,
    },
    0.012
  );

  const bufSize = 512;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const iceLen = Math.max(32768, Math.floor(sr * 1.85));
  const iceL = new Float32Array(iceLen);
  const iceR = new Float32Array(iceLen);
  let iceIdx = 0;

  // 4 kalte Gletscher-/Eis-Schichten im 3D-Raum
  const layers = [
    { ph: randRange(0, TWO_PI), subPh: randRange(0, TWO_PI), az: randRange(-0.85, 0.85), azTarget: randRange(-0.85, 0.85), el: randRange(-0.7, 0.7), elTarget: randRange(-0.7, 0.7), ratio: 0.5,   lp: 0.0, res: makeBiquad(sr) },
    { ph: randRange(0, TWO_PI), subPh: randRange(0, TWO_PI), az: randRange(-0.85, 0.85), azTarget: randRange(-0.85, 0.85), el: randRange(-0.7, 0.7), elTarget: randRange(-0.7, 0.7), ratio: 1.0,   lp: 0.0, res: makeBiquad(sr) },
    { ph: randRange(0, TWO_PI), subPh: randRange(0, TWO_PI), az: randRange(-0.85, 0.85), azTarget: randRange(-0.85, 0.85), el: randRange(-0.7, 0.7), elTarget: randRange(-0.7, 0.7), ratio: 1.5,   lp: 0.0, res: makeBiquad(sr) },
    { ph: randRange(0, TWO_PI), subPh: randRange(0, TWO_PI), az: randRange(-0.85, 0.85), azTarget: randRange(-0.85, 0.85), el: randRange(-0.7, 0.7), elTarget: randRange(-0.7, 0.7), ratio: 2.002, lp: 0.0, res: makeBiquad(sr) },
  ];

  const frostBp = makeBiquad(sr);
  const cracklerBp = makeBiquad(sr);

  // 8 Zeitloops – crackelnde Ereignisse (0: Eissprünge, 1: Risse, 6: Splitter) laufen nur alle paar Sekunden
  const basePeriods = [4.2, 6.5, 3.8, 2.9, 2.4, 3.4, 5.4, 2.7];
  const timeLoops = basePeriods.map((p, idx) => ({
    elapsed: idx < 2 ? randRange(0.5, p) : randRange(0, p),
    period: p * randRange(0.8, 1.35),
    env: 0.0,
    az: randRange(-0.95, 0.95),
    el: randRange(-0.85, 0.85),
    subClicksLeft: 0,
    subClickTimer: 0.0,
    subClickAmp: 0.0,
  }));

  // Aktiver Einzel-Crackler (mit individueller Lautstärke & 3D-Ort)
  let cracklerPulseEnv = 0.0;
  let cracklerAz = randRange(-0.9, 0.9);
  let cracklerEl = randRange(-0.7, 0.8);
  let cracklerGain = 0.45;
  let cracklerFreq = 3200.0;

  let jitterOffset = randRange(-0.004, 0.004);
  let jitterTarget = randRange(-0.004, 0.004);
  let bubblePh = 0.0;
  let slidePh = 0.0;

  let outLpL = 0.0;
  let outLpR = 0.0;
  let outHpL = 0.0;
  let outHpR = 0.0;

  function spawnCrackler(baseStrength = 0.8, azOverride = null, elOverride = null) {
    // Stark variierende Lautstärke (von zart bis deutlich)
    const volRand = Math.pow(rand01(), 1.35);
    cracklerGain = clamp((0.12 + volRand * 0.88) * baseStrength, 0.08, 1.15);
    cracklerAz = azOverride !== null ? clamp(azOverride, -1.0, 1.0) : randRange(-0.98, 0.98);
    cracklerEl = elOverride !== null ? clamp(elOverride, -0.85, 0.85) : randRange(-0.85, 0.85);
    cracklerFreq = randRange(1600.0, 6800.0);
    cracklerPulseEnv = 1.0;
  }

  function fireLoopEvent(idx, strength = 1.0, chaos = 0.5, crackAmt = 0.42) {
    const lp = timeLoops[idx];
    if (!lp) return;
    const s = clamp(strength * randRange(0.4, 1.2), 0.15, 1.3);
    lp.env = clamp(Math.max(lp.env * 0.2, s), 0.1, 1.0);
    lp.az = randRange(-0.98, 0.98);
    lp.el = randRange(-0.85, 0.85);

    // Crackler nur bei Loops 0, 1, 6 – selten und mit feinem Mikro-Cluster
    if (idx === 0 || idx === 1 || idx === 6) {
      if (rand01() < (0.25 + 0.75 * crackAmt)) {
        spawnCrackler(s * (0.35 + 0.75 * crackAmt), lp.az, lp.el);
        lp.subClicksLeft = (idx === 6) ? (2 + Math.floor(rand01() * 3)) : (1 + Math.floor(rand01() * 2));
        lp.subClickTimer = randRange(0.008, 0.035);
        lp.subClickAmp = cracklerGain * randRange(0.35, 0.85);
      }
      // Seltene Wiederkehr: ca. alle 2.5 bis 9.5 Sekunden
      const spacing = randRange(2.4, 9.5) / (0.65 + chaos * 0.85);
      lp.period = clamp(spacing, 1.6, 12.0);
    } else {
      lp.period = clamp(basePeriods[idx] * randRange(0.75, 1.45) / (0.7 + chaos * 0.7), 0.35, 6.0);
    }
  }

  function triggerManualCrack(strength = 1.0) {
    spawnCrackler(clamp(strength * randRange(0.45, 1.05), 0.2, 1.15));
    if (rand01() < 0.55) fireLoopEvent(2, strength * 0.85, smoother.get('chaosRate'), smoother.get('crackAmt'));
    jitterTarget = randRange(-0.005, 0.005);
  }

  // Startet ohne sofortiges Dauer-Geknatter, nur ein dezenter Anfangs-Crackler
  spawnCrackler(0.45, -0.55, 0.3);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const baseHz = clamp(smoother.get('baseHz'), 80.0, 660.0);
    const drift = clamp(smoother.get('drift'), 0.0, 1.0);
    const shimmer = clamp(smoother.get('shimmer'), 0.0, 1.0);
    const crackAmt = clamp(smoother.get('crackAmt'), 0.0, 1.0);
    const calveAmt = clamp(smoother.get('calveAmt'), 0.0, 1.0);
    const frostHz = clamp(smoother.get('frostHz'), 350.0, 6400.0);
    const echoDecay = clamp(smoother.get('echoDecay'), 0.0, 1.0);
    const chaosRate = clamp(smoother.get('chaosRate'), 0.0, 1.0);
    const space = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoW = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const level = clamp(smoother.get('level'), 0.0, 1.0);

    const rateScale = 0.4 + Math.pow(chaosRate, 1.1) * 1.8;
    for (let idx = 0; idx < timeLoops.length; idx++) {
      const lp = timeLoops[idx];

      // Feine Mikro-Nachklicker eines Cracklers (wenige Millisekunden versetzt)
      if (lp.subClicksLeft > 0) {
        lp.subClickTimer -= blockSec;
        if (lp.subClickTimer <= 0.0) {
          lp.subClicksLeft -= 1;
          lp.subClickTimer = randRange(0.006, 0.028);
          spawnCrackler(lp.subClickAmp * randRange(0.4, 0.95), lp.az + randSigned() * 0.12, lp.el + randSigned() * 0.15);
          lp.subClickAmp *= 0.65;
        }
      }

      // Crackler-Loops (0, 1, 6) laufen langsam, damit es nur alle paar Sekunden crackelt
      const loopSpeed = (idx === 0 || idx === 1 || idx === 6)
        ? (0.35 + chaosRate * 0.95) * (0.25 + 0.75 * crackAmt)
        : rateScale;

      lp.elapsed += blockSec * loopSpeed;
      if (lp.elapsed >= lp.period) {
        lp.elapsed -= lp.period;
        const weight = (idx === 2)
          ? (0.2 + 0.8 * calveAmt)
          : (idx === 3 || idx === 7)
            ? (0.25 + 0.75 * shimmer)
            : (0.15 + 0.85 * crackAmt);
        if (rand01() < clamp(0.3 + weight * 0.7, 0.15, 1.0)) {
          fireLoopEvent(idx, randRange(0.35, 1.1) * (0.4 + 0.6 * weight), chaosRate, crackAmt);
        } else {
          lp.period = clamp(basePeriods[idx] * randRange(0.85, 1.6), 1.5, 12.0);
        }
      }
    }

    const driftRate = 0.015 + drift * 0.15;
    jitterTarget += randSigned() * (0.0003 + chaosRate * 0.0011);
    jitterTarget = clamp(jitterTarget, -0.009, 0.009);
    jitterOffset += (jitterTarget - jitterOffset) * (1.0 - Math.exp(-blockSec * (0.4 + drift * 1.8)));

    bubblePh = wrapTwoPi(bubblePh + TWO_PI * (4.5 + chaosRate * 14.0) * blockSec);
    slidePh = wrapTwoPi(slidePh + TWO_PI * (0.12 + drift * 0.65) * blockSec);

    const iceSmoothAlpha = clamp(1.0 - Math.exp(-blockSec / 0.0022), 0.02, 0.75);
    setBandpass(frostBp, frostHz, clamp(2.0 + shimmer * 9.0, 1.2, 18.0));
    setBandpass(cracklerBp, clamp(cracklerFreq * (0.75 + 0.5 * cracklerEl), 600.0, 11000.0), 4.5);

    const lpHz = clamp(1200.0 + shimmer * 5400.0 + timeLoops[7].env * 2800.0, 500.0, 10500.0);
    const lpAlpha = clamp((TWO_PI * lpHz) / (sr + TWO_PI * lpHz), 0.015, 0.88);
    const hpAlpha = clamp(TWO_PI * 20.0 * invSr, 0.0005, 0.03);

    const tapEarlyL = Math.floor(clamp(sr * (0.045 + 0.15 * space), 32, iceLen - 64));
    const tapEarlyR = Math.floor(clamp(sr * (0.072 + 0.21 * space), 32, iceLen - 64));
    const tapLateL = Math.floor(clamp(sr * (0.28 + 0.75 * space), 80, iceLen - 64));
    const tapLateR = Math.floor(clamp(sr * (0.39 + 0.92 * space), 80, iceLen - 64));

    const fb = clamp(0.12 + echoDecay * 0.56 * (0.4 + 0.6 * space), 0.0, 0.72);
    const wet = clamp(0.16 + space * 0.58, 0.0, 0.68);
    const dry = 1.0 - 0.15 * wet;
    const outGain = Math.pow(level, 0.72) * 0.68;

    // 3D-Lokalisation des aktuellen Cracklers (ITD + ILD + Elevation)
    const cAz = clamp(cracklerAz * (0.2 + stereoW * 0.95), -1.0, 1.0);
    const cPan = clamp(0.5 + 0.46 * cAz, 0.02, 0.98);
    const cElevScale = 1.0 + cracklerEl * 0.18 * stereoW;
    const cGainL = Math.cos(cPan * Math.PI * 0.5) * cElevScale;
    const cGainR = Math.sin(cPan * Math.PI * 0.5) * (2.0 - cElevScale);
    const cItd = Math.round(cAz * sr * 0.0009);

    const cracklerDecay = Math.exp(-blockSec / 0.0085);

    const layerMeta = layers.map((l, idx) => {
      l.az += (l.azTarget - l.az) * (1.0 - Math.exp(-blockSec * driftRate * randRange(0.6, 1.5)));
      l.el += (l.elTarget - l.el) * (1.0 - Math.exp(-blockSec * driftRate * randRange(0.5, 1.4)));
      if (rand01() < (0.01 + chaosRate * 0.03)) l.azTarget = randRange(-0.95, 0.95);
      if (rand01() < (0.01 + chaosRate * 0.03)) l.elTarget = randRange(-0.85, 0.85);

      const az = clamp(l.az * (0.2 + stereoW * 0.95), -1.0, 1.0);
      const depth = 0.45 + 0.55 * (0.5 + 0.5 * Math.cos(l.az * 2.1 + idx));
      const pan = clamp(0.5 + 0.44 * az, 0.04, 0.96);
      const gL = Math.cos(pan * Math.PI * 0.5) * (0.55 + 0.45 * depth);
      const gR = Math.sin(pan * Math.PI * 0.5) * (0.55 + 0.45 * depth);
      const itd = Math.round(az * sr * 0.0008);

      const microDetune = 1.0 + (idx - 1.5) * 0.0018 * (0.2 + drift) + jitterOffset * (0.35 + 0.65 * drift);
      const fLayer = clamp(baseHz * l.ratio * microDetune, 35.0, 2800.0);
      const fSub = clamp(fLayer * 0.5, 22.0, 1400.0);

      const resFreq = clamp(fLayer * (2.0 + shimmer * 3.5 + l.el * 0.4), 120.0, 6800.0);
      const resQ = clamp(2.5 + shimmer * 8.0, 1.5, 16.0);
      setBandpass(l.res, resFreq, resQ);

      return {
        inc: TWO_PI * fLayer * invSr,
        subInc: TWO_PI * fSub * invSr,
        gL,
        gR,
        itd,
        el: l.el,
      };
    });

    const loopDecays = [
      Math.exp(-blockSec / 0.014), // 0: Eissprünge
      Math.exp(-blockSec / 0.035), // 1: Risse
      Math.exp(-blockSec / (0.25 + calveAmt * 0.75)), // 2: Kalben/Brüche
      Math.exp(-blockSec / 0.065), // 3: Frost-Knistern
      Math.exp(-blockSec / 0.090), // 4: Luftblasen
      Math.exp(-blockSec / (0.20 + drift * 0.55)), // 5: Plattenschieben
      Math.exp(-blockSec / 0.018), // 6: Splitter-Kaskade
      Math.exp(-blockSec / 0.055), // 7: Lichtbrechungs-Blitze
    ];

    for (let i = 0; i < frames; i++) {
      for (let k = 0; k < 8; k++) {
        timeLoops[k].env *= loopDecays[k];
      }
      cracklerPulseEnv *= cracklerDecay;

      const calveEnv = timeLoops[2].env;
      const frostEnv = timeLoops[3].env;
      const bubbleEnv = timeLoops[4].env;
      const slideEnv = timeLoops[5].env;
      const flashEnv = timeLoops[7].env;

      let iceSumL = 0.0;
      let iceSumR = 0.0;

      for (let idx = 0; idx < layers.length; idx++) {
        const l = layers[idx];
        const m = layerMeta[idx];

        const surfRipple = Math.sin(l.subPh) * (0.04 + 0.14 * shimmer) + calveEnv * randSigned() * 0.09;
        l.ph = wrapTwoPi(l.ph + m.inc + surfRipple * 0.012);
        l.subPh = wrapTwoPi(l.subPh + m.subInc);

        const coldTone = Math.sin(l.ph) * 0.55 + Math.sin(l.subPh) * 0.30;
        const crystalRefraction = Math.sin(l.ph * 3.0 + Math.sin(l.subPh * 2.0) * 1.2) * (0.06 + 0.26 * shimmer) * (0.65 + 0.7 * flashEnv);
        const rawLayer = softClip(coldTone + crystalRefraction, 0.72);

        l.lp += iceSmoothAlpha * (rawLayer - l.lp);
        const ironRes = stepBiquad(l.res, rawLayer) * (0.18 + 0.45 * shimmer);
        const layerOut = softClip((l.lp * 0.72 + ironRes) * (0.28 / layers.length), 0.68);

        const idxL = (iceIdx - Math.max(0, m.itd) + iceLen) % iceLen;
        const idxR = (iceIdx - Math.max(0, -m.itd) + iceLen) % iceLen;
        const dL = iceL[idxL] || 0.0;
        const dR = iceR[idxR] || 0.0;

        const elTilt = 1.0 + m.el * 0.12 * stereoW;
        iceSumL += (layerOut * 0.65 + dL * 0.35) * m.gL * elTilt;
        iceSumR += (layerOut * 0.65 + dR * 0.35) * m.gR * (2.0 - elTilt);
      }

      // Seltener, feiner Crackler (kurze, kristall-gefilterte Mikro-Transienten statt Dauer-Rauschen)
      const rawCrackImpulse = (cracklerPulseEnv > 0.002)
        ? (randSigned() * 0.75 + Math.sin(layers[3].ph * 7.0 + cracklerPulseEnv * 9.0) * 0.25) * cracklerPulseEnv
        : 0.0;
      const cracklerTone = stepBiquad(cracklerBp, rawCrackImpulse) * cracklerGain * (0.25 + 0.75 * crackAmt);

      // Übrige ruhige Gletscher-Schichten (Kalben, Frost, Blasen, Plattenschieben, Lichtblitz)
      const calveSig = calveEnv * calveAmt * (
        Math.sin(layers[0].subPh * 0.5 + randSigned() * 0.18) * 0.30 +
        randSigned() * 0.12
      );
      const frostRaw = randSigned() * (0.012 + 0.12 * shimmer * (0.2 + 0.8 * frostEnv));
      const frostSig = stepBiquad(frostBp, frostRaw) * (0.35 + 0.65 * shimmer);
      const bubbleSig = Math.sin(bubblePh + Math.sin(bubblePh * 2.3) * 1.4) * bubbleEnv * (0.10 + 0.22 * calveAmt);
      const slideSig = Math.sin(slidePh * 1.7 + randSigned() * 0.08) * slideEnv * (0.08 + 0.20 * drift);
      const flashSig = Math.sin(layers[3].ph * 4.0 + flashEnv * 2.5) * flashEnv * shimmer * 0.20;

      const ambMono = softClip(calveSig + frostSig + bubbleSig + slideSig + flashSig, 0.72);

      // 3D-ITD-Abgriff für den Crackler
      const cIdxL = (iceIdx - Math.max(0, cItd) + iceLen) % iceLen;
      const cIdxR = (iceIdx - Math.max(0, -cItd) + iceLen) % iceLen;
      const cEchoL = (iceL[cIdxL] || 0.0) * 0.18;
      const cEchoR = (iceR[cIdxR] || 0.0) * 0.18;

      const srcL = iceSumL + ambMono * 0.5 + (cracklerTone + cEchoL) * cGainL;
      const srcR = iceSumR + ambMono * 0.5 + (cracklerTone + cEchoR) * cGainR;

      const rEarlyL = iceL[(iceIdx - tapEarlyL + iceLen) % iceLen] || 0.0;
      const rEarlyR = iceR[(iceIdx - tapEarlyR + iceLen) % iceLen] || 0.0;
      const rLateL = iceL[(iceIdx - tapLateL + iceLen) % iceLen] || 0.0;
      const rLateR = iceR[(iceIdx - tapLateR + iceLen) % iceLen] || 0.0;

      const hallL = rEarlyL * 0.4 + rLateL * 0.6;
      const hallR = rEarlyR * 0.4 + rLateR * 0.6;

      iceL[iceIdx] = softClip(srcL * 0.52 + hallR * fb * 0.72 + hallL * fb * 0.28, 0.74);
      iceR[iceIdx] = softClip(srcR * 0.52 + hallL * fb * 0.72 + hallR * fb * 0.28, 0.74);
      iceIdx = (iceIdx + 1) % iceLen;

      const mixL = srcL * dry + hallL * wet;
      const mixR = srcR * dry + hallR * wet;

      outLpL += lpAlpha * (mixL - outLpL);
      outLpR += lpAlpha * (mixR - outLpR);

      outHpL += hpAlpha * (outLpL - outHpL);
      outHpR += hpAlpha * (outLpR - outHpR);

      outL[i] = softClip((outLpL - outHpL * 0.3) * outGain, 0.78);
      outR[i] = softClip((outLpR - outHpR * 0.3) * outGain, 0.78);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.25, 0, 0.3) });

      const baseHz = clamp(
        numParam(params, ['BASE_HZ', 'base_hz', 'baseHz'], 80, 660, 196) *
          Math.pow(2, clamp(cv0 * 0.18 * shaped.amt, -0.3, 0.3)),
        80,
        660
      );
      const drift = clamp(normParam(params, ['DRIFT', 'drift'], 0.40) + 0.08 * (shaped.n1 - 0.5), 0.0, 1.0);
      const shimmer = clamp(normParam(params, ['SHIMMER', 'shimmer'], 0.50) + 0.08 * (shaped.n2 - 0.5), 0.0, 1.0);
      const crackAmt = clamp(normParam(params, ['CRACK_AMT', 'crack_amt', 'crackAmt'], 0.42) + 0.08 * (shaped.n3 - 0.5), 0.0, 1.0);
      const calveAmt = clamp(normParam(params, ['CALVE_AMT', 'calve_amt', 'calveAmt'], 0.48), 0.0, 1.0);
      const frostHz = clamp(numParam(params, ['FROST_HZ', 'frost_hz', 'frostHz'], 350, 6400, 2400), 350, 6400);
      const echoDecay = clamp(normParam(params, ['ECHO_DECAY', 'echo_decay', 'echoDecay'], 0.55), 0.0, 1.0);
      const chaosRate = clamp(normParam(params, ['CHAOS_RATE', 'chaos_rate', 'chaosRate'], 0.50), 0.0, 1.0);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.68), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.85), 0.0, 1.0);
      const level = clamp(normParam(params, ['LEVEL', 'level'], 0.70), 0.0, 1.0);

      smoother.setTargets({
        baseHz,
        drift,
        shimmer,
        crackAmt,
        calveAmt,
        frostHz,
        echoDecay,
        chaosRate,
        space,
        stereoW,
        level,
      });

      if (Math.abs(cv1) > 0.85) {
        triggerManualCrack(randRange(0.5, 0.95));
      }
    },
    onAction(actionKey) {
      if (actionKey === 'CRACK_IMP' || actionKey === 'CRACK') {
        triggerManualCrack(randRange(0.65, 1.15));
      }
    },
    onGate() {
      triggerManualCrack(randRange(0.6, 1.05));
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
