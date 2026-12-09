import { createCvShaper, createParamSmoother } from './cv_util.js';

// Mehrstimmige Liquid- & Ferrofluid-3D-Engine:
// Zähe Fluid-Schichten, Kapillar-/Tropfen-Dynamik, magnetische Feld-Wirbel,
// Rosensweig-Spitzen & 3D-Raumverteilung (ITD/ILD/Raum) ohne Sirenen-Sweeps.
const TWO_PI = Math.PI * 2;
const PARAM_KEYS = ['fieldHz', 'spikeDens', 'viscosity', 'fluxMod', 'space', 'stereoW', 'level'];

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

function softClip(x, lim = 0.78) {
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
  const f = clamp(freq, 25, sr * 0.44);
  const safeQ = clamp(q, 0.3, 18.0);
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
  const shapeCv = createCvShaper({ slewSec: 0.03, depth: 0.30, maxLfoHz: 1.8 });

  const smoother = createParamSmoother(
    {
      fieldHz: 240,
      spikeDens: 0.55,
      viscosity: 0.62,
      fluxMod: 0.52,
      space: 0.68,
      stereoW: 0.85,
      level: 0.72,
    },
    0.012
  );

  const bufSize = 512;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  // 3D-Raum-Puffer für frühe Reflexionen, ITD und späte Diffusions-Fahne
  const roomLen = Math.max(32768, Math.floor(sr * 1.6));
  const roomL = new Float32Array(roomLen);
  const roomR = new Float32Array(roomLen);
  let roomIdx = 0;

  // Mehrere eigenständige Stimmen im 3D-Raum (kein Sirenen-Sweep, sondern echte Schichten):
  // 0: Zähes Grund-Fluid & magnetische Schwerkraft (links-unten -> hinten)
  // 1: Kapillar-Wellen & Tropfen-Verschmelzung (rechts-oben -> vorn)
  // 2: Ferro-Wirbel & Rosensweig-Kanten (halb-links -> oben)
  // 3: Mikro-Entladungen & Oberflächenspannung (halb-rechts -> hinten-oben)
  const voices = [
    { ph: 0.2, ph2: 1.1, azPh: 0.4, elPh: 0.9, dropEnv: 0.5, lp: 0.0, lp2: 0.0, bp: makeBiquad(sr) },
    { ph: 1.7, ph2: 2.6, azPh: 2.2, elPh: 1.5, dropEnv: 0.6, lp: 0.0, lp2: 0.0, bp: makeBiquad(sr) },
    { ph: 3.1, ph2: 0.5, azPh: 3.9, elPh: 2.8, dropEnv: 0.4, lp: 0.0, lp2: 0.0, bp: makeBiquad(sr) },
    { ph: 4.6, ph2: 3.8, azPh: 5.1, elPh: 4.2, dropEnv: 0.5, lp: 0.0, lp2: 0.0, bp: makeBiquad(sr) },
  ];

  let eventAccum = 0.0;
  let nextEventAt = 0.14;
  let spikePulse = 0.5;
  let ripplePulse = 0.5;
  let outLpL = 0.0;
  let outLpR = 0.0;
  let outHpL = 0.0;
  let outHpR = 0.0;

  function triggerFlux(strength = 1.0) {
    const s = clamp(strength, 0.2, 1.3);
    const vPick = Math.floor(rand01() * voices.length);
    voices[vPick].dropEnv = clamp(Math.max(voices[vPick].dropEnv * 0.35, s), 0.2, 1.0);
    spikePulse = clamp(spikePulse * 0.35 + s * 0.85, 0.1, 1.0);
    ripplePulse = clamp(ripplePulse * 0.4 + s * 0.75, 0.1, 1.0);
    nextEventAt = clamp(0.05 + rand01() * 0.55, 0.04, 0.9);
  }

  triggerFlux(0.95);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const blockSec = frames * invSr;

    for (const k of PARAM_KEYS) {
      smoother.stepSample(k, blockSec, 0.012);
    }

    const fieldHz = clamp(smoother.get('fieldHz'), 35.0, 1800.0);
    const spikeDens = clamp(smoother.get('spikeDens'), 0.0, 1.0);
    const viscosity = clamp(smoother.get('viscosity'), 0.0, 1.0);
    const fluxMod = clamp(smoother.get('fluxMod'), 0.0, 1.0);
    const space = clamp(smoother.get('space'), 0.0, 1.0);
    const stereoW = clamp(smoother.get('stereoW'), 0.0, 1.0);
    const level = clamp(smoother.get('level'), 0.0, 1.0);

    // Organische Tropfen-/Feld-Ereignisse ohne festen Rhythmus
    eventAccum += blockSec * (0.45 + fluxMod * 3.4);
    if (eventAccum >= nextEventAt) {
      eventAccum = 0.0;
      triggerFlux(0.4 + 0.7 * rand01());
    }

    // Zähigkeit bestimmt Trägheit & weiche Dämpfung der Flüssigkeit
    const viscTau = 0.00035 + Math.pow(viscosity, 1.45) * 0.014;
    const viscAlpha = clamp(1.0 - Math.exp(-blockSec / Math.max(viscTau, 0.0002)), 0.01, 0.9);

    const dropTau = 0.03 + viscosity * 0.45 + (1.0 - fluxMod) * 0.15;
    const dropDecay = Math.exp(-blockSec / Math.max(dropTau, 0.02));
    const spikeDecay = Math.exp(-blockSec / Math.max(0.012 + (1.0 - viscosity) * 0.12, 0.008));

    // Unharmonische, fließende Schichten (keine Tonleiter, kein Sirenen-Glissando)
    const fBase = clamp(fieldHz, 35.0, 1800.0);
    const ratios = [0.48, 1.13, 1.87, 2.94];
    const modRatios = [1.61, 2.43, 3.71, 5.19];

    const voiceMeta = voices.map((v, idx) => {
      // Langsame, unterschiedliche 3D-Bahnen pro Stimme
      v.azPh = wrapTwoPi(v.azPh + TWO_PI * (0.035 + idx * 0.017 + fluxMod * 0.09) * blockSec);
      v.elPh = wrapTwoPi(v.elPh + TWO_PI * (0.024 + idx * 0.013 + fluxMod * 0.07) * blockSec);

      const az = Math.sin(v.azPh) * (0.35 + stereoW * 0.95);
      const depth = 0.5 + 0.5 * Math.cos(v.azPh);
      const elev = Math.sin(v.elPh);

      // 3D-ITD (Laufzeitunterschied links/rechts bis ~0.8 ms)
      const itdSamples = Math.round(clamp(az, -1.0, 1.0) * sr * 0.0008);

      // 3D-ILD (Pegel & Raumtiefe)
      const pan = clamp(0.5 + 0.44 * clamp(az, -1.0, 1.0), 0.04, 0.96);
      const gL = Math.cos(pan * Math.PI * 0.5) * (0.55 + 0.45 * depth);
      const gR = Math.sin(pan * Math.PI * 0.5) * (0.55 + 0.45 * depth);

      // Feste, zähe Grundfrequenzen pro Stimme (kein Glissando)
      const fV = clamp(fBase * ratios[idx], 22.0, 3200.0);
      const fM = clamp(fV * modRatios[idx] * (0.85 + 0.35 * fluxMod), 40.0, 6800.0);

      // Resonanz-Bandpass pro Stimme für flüssige Körper & Spitzen-Kanten
      const bpFreq = clamp(fV * (1.5 + spikeDens * 2.5 + elev * 0.4), 70.0, 5200.0);
      const bpQ = clamp(1.2 + viscosity * 4.5 + spikeDens * 2.0, 0.8, 10.0);
      setBandpass(v.bp, bpFreq, bpQ);

      return {
        incV: TWO_PI * fV * invSr,
        incM: TWO_PI * fM * invSr,
        itdSamples,
        gL,
        gR,
        elev,
      };
    });

    const outLpHz = clamp(650.0 + spikeDens * 6800.0 + ripplePulse * 1400.0, 300.0, 10500.0);
    const outLpAlpha = clamp((TWO_PI * outLpHz) / (sr + TWO_PI * outLpHz), 0.01, 0.88);
    const outHpAlpha = clamp(TWO_PI * 26.0 * invSr, 0.0005, 0.04);

    const tapEarlyL = Math.floor(clamp(sr * (0.03 + 0.14 * space), 24, roomLen - 64));
    const tapEarlyR = Math.floor(clamp(sr * (0.055 + 0.19 * space), 24, roomLen - 64));
    const tapLateL = Math.floor(clamp(sr * (0.22 + 0.62 * space), 64, roomLen - 64));
    const tapLateR = Math.floor(clamp(sr * (0.31 + 0.78 * space), 64, roomLen - 64));

    const fb = clamp(0.16 + space * 0.42 * (0.4 + 0.6 * viscosity), 0.0, 0.60);
    const wet = clamp(0.14 + space * 0.56, 0.0, 0.66);
    const dry = 1.0 - 0.15 * wet;
    const outGain = Math.pow(level, 0.72) * 0.72;

    for (let i = 0; i < frames; i++) {
      spikePulse *= spikeDecay;
      ripplePulse *= dropDecay;

      let mixV_L = 0.0;
      let mixV_R = 0.0;

      for (let vIdx = 0; vIdx < voices.length; vIdx++) {
        const v = voices[vIdx];
        const m = voiceMeta[vIdx];

        v.dropEnv *= dropDecay;
        v.ph = wrapTwoPi(v.ph + m.incV);
        v.ph2 = wrapTwoPi(v.ph2 + m.incM);

        // Flüssigkeits-Welle: weich gesättigte Welle + Kapillar-Krümmung + zähe Nachführung
        const liquidWave = Math.sin(v.ph + Math.sin(v.ph2) * (0.45 + 0.85 * fluxMod) * v.dropEnv);
        const capillary = Math.sin(v.ph2 + liquidWave * 1.4) * (0.15 + 0.35 * fluxMod);

        // Ferro-Spitzen: schmale, unregelmäßige Spitzen statt breitem Rauschen
        const spikeShape = Math.pow(Math.abs(Math.sin(v.ph2 * 1.7 + liquidWave * 1.8)), 2.2 + (1.0 - viscosity) * 2.5);
        const ferroSpike = (spikeShape * 2.0 - 1.0) * (0.10 + 0.42 * spikeDens * (0.2 + 0.8 * v.dropEnv));

        // Feine, sparsame Mikro-Entladungen (kein dauerhaftes Rausch-Geballer)
        const microHit = (rand01() < (0.0002 + Math.pow(spikeDens, 1.4) * 0.008 * (0.2 + 0.8 * spikePulse)))
          ? randSigned() * (0.3 + 0.5 * rand01()) * spikeDens
          : 0.0;

        const rawVoice = softClip((liquidWave * 0.55 + capillary + ferroSpike + microHit) * (0.45 + 0.45 * v.dropEnv), 0.78);

        // Zähigkeit (VISCOSITY) glättet die Flüssigkeit
        v.lp += viscAlpha * (rawVoice - v.lp);
        const viscousBody = rawVoice * (1.0 - viscosity * 0.68) + v.lp * (0.32 + viscosity * 0.68);

        // Bandpass-Körper der Stimme
        const resBody = stepBiquad(v.bp, viscousBody) * (0.35 + 0.35 * spikeDens);
        const voiceOut = softClip((viscousBody * 0.7 + resBody) * (0.34 / voices.length), 0.72);

        // 3D-Laufzeitversatz (ITD) über Raum-Puffer
        const idxL = (roomIdx - Math.max(0, m.itdSamples) + roomLen) % roomLen;
        const idxR = (roomIdx - Math.max(0, -m.itdSamples) + roomLen) % roomLen;
        const dlyL = roomL[idxL] || 0.0;
        const dlyR = roomR[idxR] || 0.0;

        const elevBalance = 1.0 + m.elev * 0.12 * stereoW;
        mixV_L += (voiceOut * 0.68 + dlyL * 0.32) * m.gL * elevBalance;
        mixV_R += (voiceOut * 0.68 + dlyR * 0.32) * m.gR * (2.0 - elevBalance);
      }

      // 3D-Raum-Reflexionen (frühe Wände + späte weite Hallfahne)
      const rEarlyL = roomL[(roomIdx - tapEarlyL + roomLen) % roomLen] || 0.0;
      const rEarlyR = roomR[(roomIdx - tapEarlyR + roomLen) % roomLen] || 0.0;
      const rLateL = roomL[(roomIdx - tapLateL + roomLen) % roomLen] || 0.0;
      const rLateR = roomR[(roomIdx - tapLateR + roomLen) % roomLen] || 0.0;

      const hallL = rEarlyL * 0.42 + rLateL * 0.58;
      const hallR = rEarlyR * 0.42 + rLateR * 0.58;

      roomL[roomIdx] = softClip(mixV_L * 0.54 + hallR * fb * 0.7 + hallL * fb * 0.3, 0.74);
      roomR[roomIdx] = softClip(mixV_R * 0.54 + hallL * fb * 0.7 + hallR * fb * 0.3, 0.74);
      roomIdx = (roomIdx + 1) % roomLen;

      const combL = mixV_L * dry + hallL * wet;
      const combR = mixV_R * dry + hallR * wet;

      outLpL += outLpAlpha * (combL - outLpL);
      outLpR += outLpAlpha * (combR - outLpR);

      outHpL += outHpAlpha * (outLpL - outHpL);
      outHpR += outHpAlpha * (outLpR - outHpR);

      outL[i] = softClip((outLpL - outHpL * 0.35) * outGain, 0.78);
      outR[i] = softClip((outLpR - outHpR * 0.35) * outGain, 0.78);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.3, 0, 0.35) });

      const fieldHz = clamp(
        numParam(params, ['FIELD_HZ', 'field_hz', 'fieldHz'], 35, 1800, 240) *
          Math.pow(2, clamp(cv0 * 0.25 * shaped.amt, -0.4, 0.4)),
        35,
        1800
      );
      const spikeDens = clamp(normParam(params, ['SPIKE_DENS', 'spike_dens', 'spikeDens'], 0.55) + 0.08 * (shaped.n1 - 0.5), 0.0, 1.0);
      const viscosity = clamp(normParam(params, ['VISCOSITY', 'viscosity'], 0.62) + 0.08 * (shaped.n2 - 0.5), 0.0, 1.0);
      const fluxMod = clamp(normParam(params, ['FLUX_MOD', 'flux_mod', 'fluxMod'], 0.52) + 0.08 * (shaped.n3 - 0.5), 0.0, 1.0);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.68), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.85), 0.0, 1.0);
      const level = clamp(normParam(params, ['LEVEL', 'level'], 0.72), 0.0, 1.0);

      smoother.setTargets({ fieldHz, spikeDens, viscosity, fluxMod, space, stereoW, level });

      if (Math.abs(cv1) > 0.82) {
        triggerFlux(0.95);
      }
    },
    onAction(actionKey) {
      if (actionKey === 'FLUX_TRG' || actionKey === 'FLUX') {
        triggerFlux(1.1);
      }
    },
    onGate() {
      triggerFlux(1.0);
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
