import { createCvShaper, createParamSmoother } from './cv_util.js';

// Komplexe, organisch-botanische Engine: 12 gekoppelte Zellen, langsame & schnelle Rhythmen,
// verschiedene Klangvarietäten (Holz/Wurzel/Halm/Saft), weiche Hüllkurven & tiefer Stereo-Raum
const TWO_PI = Math.PI * 2;
const NUM_CELLS = 12;

// Botanische Skalen-Familien (pentatonisch, lydisch-natur, quart/quinte-weit)
const BOTANIC_SCALES = [
  [1.0, 1.122, 1.335, 1.498, 1.782, 2.0, 2.245],
  [0.75, 1.0, 1.189, 1.498, 1.682, 2.0, 2.52],
  [0.5, 1.0, 1.125, 1.333, 1.5, 1.875, 2.25],
];

// 0 = weiches Holz/Marimba, 1 = tiefe Wurzel/Swell, 2 = hohler Halm/Flöte, 3 = zarter Spross/Schwebung
const VOICE_KINDS = [0, 1, 2, 3];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function wrapTwoPi(a) {
  if (!Number.isFinite(a)) return 0;
  let x = a % TWO_PI;
  if (x < 0) x += TWO_PI;
  return x;
}

function softSat(x, lim = 0.82) {
  if (!Number.isFinite(x)) return 0;
  const ax = Math.abs(x);
  const knee = lim * 0.65;
  if (ax <= knee) return x;
  const sign = x >= 0 ? 1 : -1;
  const over = ax - knee;
  const span = lim - knee;
  return sign * (knee + span * (over / (over + span * 1.1)));
}

function numParam(params, key, min, max, fallback) {
  if (!params || !(key in params)) return fallback;
  const n = Number(params[key]);
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

function normParam(params, key, fallbackNorm) {
  if (!params || !(key in params)) return fallbackNorm;
  const n = Number(params[key]);
  if (!Number.isFinite(n)) return fallbackNorm;
  return clamp(n / 100, 0, 1);
}

function createBotanicCell(idx) {
  const spread = -0.88 + (1.76 * idx) / (NUM_CELLS - 1);
  return {
    idx,
    kind: VOICE_KINDS[idx % VOICE_KINDS.length],
    scaleIdx: idx % BOTANIC_SCALES.length,
    pot: Math.random() * 0.5,
    rateHz: 0.05 + (idx % 6) * 0.04,
    phase: Math.random() * TWO_PI,
    subPhase: Math.random() * TWO_PI,
    vibPhase: Math.random() * TWO_PI,
    freqHz: 165,
    targetFreqHz: 165,
    env: 0.0,
    targetPeak: 0.14,
    attackSec: 0.08,
    releaseSec: 0.65,
    ageSec: 10.0,
    pan: spread,
    targetPan: spread,
    lp1: 0.0,
    lp2: 0.0,
  };
}

export function createEngine({ audioCtx, out, makeNoiseBuffer }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.25, depth: 0.55, maxLfoHz: 1.5 });
  const noiseBuf = typeof makeNoiseBuffer === 'function' ? makeNoiseBuffer(audioCtx) : null;

  const smoother = createParamSmoother(
    {
      rootHz: 165,
      slowRhyth: 0.62,
      fastRhyth: 0.48,
      floraVar: 0.72,
      mycelCpl: 0.64,
      sapFlow: 0.44,
      creakSoft: 0.28,
      canopyLp: 1480,
      stereoW: 0.86,
      roomSpace: 0.68,
      reverbFb: 0.46,
      level: 0.72,
    },
    0.10
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  // Langer Stereo-Raumpuffer (bis ~2.2s) für weiche Wald-/Gewächshaus-Räume
  const roomCap = Math.max(16384, Math.floor(sr * 2.2));
  const roomL = new Float32Array(roomCap);
  const roomR = new Float32Array(roomCap);
  let roomIdx = 0;

  let lpRoomL = 0;
  let lpRoomR = 0;
  let lpDeepL = 0;
  let lpDeepR = 0;
  let lpOutL = 0;
  let lpOutR = 0;

  // Langsamer Atem-/Wachstumszyklus + schnellerer Sprosszyklus
  let slowCycle = Math.random() * TWO_PI;
  let fastCycle = Math.random() * TWO_PI;
  let sapPhase = Math.random() * TWO_PI;
  let sapFilterState = 0;
  let pendingSpore = false;
  let lastNow = audioCtx.currentTime;

  const cells = Array.from({ length: NUM_CELLS }, (_, i) => createBotanicCell(i));

  let liveCfg = {
    rootHz: 165,
    slowRhyth: 0.62,
    fastRhyth: 0.48,
    floraVar: 0.72,
    mycelCpl: 0.64,
    sapFlow: 0.44,
    creakSoft: 0.28,
    canopyLp: 1480,
    stereoW: 0.86,
    roomSpace: 0.68,
    reverbFb: 0.46,
    level: 0.72,
  };

  function exciteCell(cell, cfg, isFastPulse) {
    const scale = BOTANIC_SCALES[cell.scaleIdx % BOTANIC_SCALES.length];
    const deg = Math.floor(Math.random() * scale.length);
    const ratio = scale[deg];
    const jitter = 1.0 + (Math.random() * 2.0 - 1.0) * (0.008 + 0.025 * cfg.floraVar);

    let mult = 1.0;
    if (cell.kind === 1) mult = 0.5;
    else if (cell.kind === 2) mult = 1.5;
    else if (cell.kind === 3) mult = 1.25;

    cell.targetFreqHz = clamp(cfg.rootHz * ratio * mult * jitter, 42, 2200);
    if (cell.env < 0.01) {
      cell.freqHz = cell.targetFreqHz;
    }

    if (isFastPulse) {
      cell.attackSec = lerp(0.018, 0.065, Math.random());
      cell.releaseSec = lerp(0.14, 0.48, Math.random() * (0.4 + 0.6 * cfg.roomSpace));
      cell.targetPeak = lerp(0.05, 0.14, Math.random()) * lerp(0.55, 1.15, cfg.fastRhyth);
    } else {
      cell.attackSec = lerp(0.16, 0.55, Math.random() * (0.4 + 0.6 * cfg.slowRhyth));
      cell.releaseSec = lerp(0.75, 2.40, Math.random() * (0.35 + 0.65 * cfg.slowRhyth));
      cell.targetPeak = lerp(0.07, 0.17, Math.random()) * lerp(0.55, 1.2, cfg.slowRhyth);
    }

    if (cell.kind === 1) {
      cell.targetPeak *= 0.85;
    }

    const basePan = -0.88 + (1.76 * cell.idx) / (NUM_CELLS - 1);
    const drift = (Math.random() * 2.0 - 1.0) * 0.32 * cfg.floraVar;
    cell.targetPan = clamp((basePan + drift) * cfg.stereoW, -0.92, 0.92);
    cell.ageSec = 0.0;
  }

  function triggerSporeBurst(cfg) {
    const count = 2 + Math.floor(Math.random() * 3);
    for (let k = 0; k < count; k++) {
      const idx = Math.floor(Math.random() * NUM_CELLS);
      exciteCell(cells[idx], cfg, k % 2 === 1);
      cells[idx].pot = 0.0;
    }
  }

  function advanceBlock(blockSec, cfg) {
    if (pendingSpore) {
      pendingSpore = false;
      triggerSporeBurst(cfg);
    }

    slowCycle = wrapTwoPi(slowCycle + TWO_PI * (0.035 + 0.12 * cfg.slowRhyth) * blockSec);
    fastCycle = wrapTwoPi(fastCycle + TWO_PI * (0.35 + 1.85 * cfg.fastRhyth) * blockSec);

    const slowWave = 0.5 + 0.5 * Math.sin(slowCycle);
    const fastWave = 0.5 + 0.5 * Math.sin(fastCycle);

    for (let c = 0; c < NUM_CELLS; c++) {
      const cell = cells[c];
      const prev = cells[(c + NUM_CELLS - 1) % NUM_CELLS];

      // Wechselspiel zwischen langsamen Wachstums-/Atemwellen und schnelleren Spross-Pulsen
      const isSlowCell = c % 2 === 0;
      const rhythmDrive = isSlowCell
        ? (0.06 + 0.42 * cfg.slowRhyth) * (0.4 + 0.8 * slowWave)
        : (0.18 + 1.35 * cfg.fastRhyth) * (0.35 + 0.95 * fastWave);

      const coupling = prev.pot * (0.08 + 0.55 * cfg.mycelCpl);
      cell.pot += (rhythmDrive + coupling) * blockSec;

      if (Math.random() < 0.015 * cfg.floraVar * blockSec * 20) {
        cell.scaleIdx = (cell.scaleIdx + 1) % BOTANIC_SCALES.length;
      }

      if (cell.pot >= 1.0) {
        cell.pot = 0.0;
        exciteCell(cell, cfg, !isSlowCell);
        // Sanfte Nachbar-Kopplung über das Myzel
        if (Math.random() < 0.25 + 0.55 * cfg.mycelCpl) {
          const neighbor = cells[(c + 1) % NUM_CELLS];
          neighbor.pot = clamp(neighbor.pot + 0.35 * cfg.mycelCpl, 0.0, 0.92);
        }
      }
    }
  }

  function renderCellSample(cell, cfg) {
    cell.ageSec += invSr;
    const freqAlpha = clamp(TWO_PI * 18.0 * invSr, 0.0005, 0.03);
    cell.freqHz += freqAlpha * (cell.targetFreqHz - cell.freqHz);
    cell.pan += 0.002 * (cell.targetPan - cell.pan);

    let targetEnv = 0.0;
    if (cell.ageSec < cell.attackSec) {
      const p = clamp(cell.ageSec / Math.max(cell.attackSec, 0.005), 0.0, 1.0);
      targetEnv = cell.targetPeak * (p * p * (3.0 - 2.0 * p));
    } else {
      const relAge = Math.max(0.0, cell.ageSec - cell.attackSec);
      const decayFactor = Math.exp(-relAge / Math.max(cell.releaseSec, 0.04));
      targetEnv = cell.targetPeak * decayFactor;
    }

    const envAlpha = clamp(TWO_PI * 95.0 * invSr, 0.003, 0.08);
    cell.env += envAlpha * (targetEnv - cell.env);
    if (cell.env < 0.00002 && cell.ageSec > cell.attackSec + cell.releaseSec * 3.0) {
      cell.env = 0.0;
      return [0.0, 0.0];
    }

    cell.phase = wrapTwoPi(cell.phase + TWO_PI * cell.freqHz * invSr);
    cell.subPhase = wrapTwoPi(cell.subPhase + TWO_PI * (cell.freqHz * 0.5) * invSr);
    cell.vibPhase = wrapTwoPi(cell.vibPhase + TWO_PI * (3.8 + 2.4 * cfg.floraVar) * invSr);

    const vib = 1.0 + Math.sin(cell.vibPhase) * (0.002 + 0.006 * cfg.floraVar);
    const p1 = wrapTwoPi(cell.phase * vib);

    let raw = 0.0;
    if (cell.kind === 0) {
      // Weiches Holz / Marimba (Grundton + sanfte zweite Harmonische)
      raw = Math.sin(p1) * 0.85 + Math.sin(wrapTwoPi(p1 * 2.0)) * 0.15;
    } else if (cell.kind === 1) {
      // Tiefe Wurzel / warmer Sub-Swell
      raw = Math.sin(cell.subPhase) * 0.72 + Math.sin(p1) * 0.28;
    } else if (cell.kind === 2) {
      // Hohler Halm / weicher Atemton
      raw = Math.sin(p1) * 0.78 + Math.sin(wrapTwoPi(p1 * 3.0)) * 0.08;
    } else {
      // Zarter Spross / langsame Schwebung
      const detuned = Math.sin(wrapTwoPi(p1 * 1.004 + 0.3));
      raw = (Math.sin(p1) + detuned) * 0.52;
    }

    // Sanfter, nicht-harter Tiefpass pro Zelle
    const cutHz = clamp(cell.freqHz * lerp(1.6, 3.4, cfg.floraVar), 220, cfg.canopyLp);
    const lpA = clamp(TWO_PI * cutHz * invSr, 0.01, 0.45);
    cell.lp1 += lpA * (raw * cell.env - cell.lp1);
    cell.lp2 += lpA * (cell.lp1 - cell.lp2);

    const s = cell.lp2;
    const angle = (cell.pan * 0.5 + 0.5) * 1.5707963;
    return [s * Math.cos(angle), s * Math.sin(angle)];
  }

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const cfg = liveCfg;
    const blockSec = frames * invSr;

    advanceBlock(blockSec, cfg);

    sapPhase = wrapTwoPi(sapPhase + TWO_PI * (1.2 + cfg.sapFlow * 4.5) * blockSec);
    const sapCutHz = clamp(240 + 650 * (0.5 + 0.5 * Math.sin(sapPhase)), 180, 1200);
    const sapAlpha = clamp(TWO_PI * sapCutHz * invSr, 0.005, 0.15);

    const tapEarlyL = Math.floor(clamp(sr * lerp(0.065, 0.160, cfg.roomSpace), 32, roomCap - 16));
    const tapEarlyR = Math.floor(clamp(sr * lerp(0.095, 0.230, cfg.roomSpace), 32, roomCap - 16));
    const tapDeepL = Math.floor(clamp(sr * lerp(0.320, 0.920, cfg.roomSpace), 64, roomCap - 16));
    const tapDeepR = Math.floor(clamp(sr * lerp(0.440, 1.280, cfg.roomSpace), 64, roomCap - 16));

    const fb = clamp(cfg.reverbFb * lerp(0.25, 0.54, cfg.roomSpace), 0.0, 0.56);
    const wet = clamp(cfg.roomSpace * 0.52, 0.05, 0.55);
    const dry = 1.0 - 0.22 * wet;
    const outAlpha = clamp(TWO_PI * cfg.canopyLp * invSr, 0.02, 0.65);

    for (let i = 0; i < frames; i++) {
      let sumL = 0.0;
      let sumR = 0.0;

      for (let c = 0; c < NUM_CELLS; c++) {
        const [cL, cR] = renderCellSample(cells[c], cfg);
        sumL += cL;
        sumR += cR;
      }

      // Sanfter Saft-/Blatt-Rauschstrom (gefiltert, nie scharf)
      const nSample = noiseBuf
        ? noiseBuf.getChannelData(0)[i % noiseBuf.length]
        : (Math.random() * 2.0 - 1.0);
      sapFilterState += sapAlpha * (nSample - sapFilterState);
      const sapAmp = cfg.sapFlow * 0.065 * (0.65 + 0.35 * Math.sin(sapPhase));
      sumL += sapFilterState * sapAmp;
      sumR -= sapFilterState * sapAmp * 0.85;

      // Sehr dezentes, weiches Holz-Knistern (nur wenn CREAK_SOFT hochgedreht ist)
      if (cfg.creakSoft > 0.02 && Math.random() < 0.0022 * cfg.creakSoft) {
        const tick = (Math.random() * 2.0 - 1.0) * 0.09 * cfg.creakSoft;
        sumL += tick;
        sumR -= tick * 0.7;
      }

      // Stereo-Breite über Mid/Side sanft regeln
      const midDry = 0.5 * (sumL + sumR);
      const sideDry = 0.5 * (sumL - sumR) * cfg.stereoW;
      const dryL = midDry + sideDry;
      const dryR = midDry - sideDry;

      // Frühe + tiefe Raum-Echos aus dem Ringpuffer
      const eL = roomL[(roomIdx - tapEarlyL + roomCap) % roomCap] || 0.0;
      const eR = roomR[(roomIdx - tapEarlyR + roomCap) % roomCap] || 0.0;
      const dL = roomL[(roomIdx - tapDeepL + roomCap) % roomCap] || 0.0;
      const dR = roomR[(roomIdx - tapDeepR + roomCap) % roomCap] || 0.0;

      lpRoomL += 0.035 * (eL - lpRoomL);
      lpRoomR += 0.035 * (eR - lpRoomR);
      lpDeepL += 0.014 * (dL - lpDeepL);
      lpDeepR += 0.014 * (dR - lpDeepR);

      const echoMixL = lpRoomL * 0.58 + lpDeepL * 0.42;
      const echoMixR = lpRoomR * 0.58 + lpDeepR * 0.42;

      roomL[roomIdx] = softSat(dryL * 0.55 + echoMixR * fb, 0.78);
      roomR[roomIdx] = softSat(dryR * 0.55 + echoMixL * fb, 0.78);
      roomIdx = (roomIdx + 1) % roomCap;

      const mixL = dryL * dry + echoMixL * wet;
      const mixR = dryR * dry + echoMixR * wet;

      lpOutL += outAlpha * (mixL - lpOutL);
      lpOutR += outAlpha * (mixR - lpOutR);

      outL[i] = softSat(lpOutL * cfg.level * 1.15, 0.85);
      outR[i] = softSat(lpOutR * cfg.level * 1.15, 0.85);
    }
  };

  proc.connect(out);
  triggerSporeBurst(liveCfg);

  return {
    update({ now, f0 = 165, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.65, params = {} }) {
      const dt = Math.max(0.001, Math.min(0.25, now - lastNow));
      lastNow = now;

      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const pitchFactor = Math.pow(2, clamp(cv0 * 0.5 * (0.3 + shaped.amt), -0.8, 0.8));

      const baseRoot = numParam(params, 'ROOT_HZ', 55, 520, Number.isFinite(f0) ? f0 : 165);
      const rootHz = clamp(baseRoot * pitchFactor, 45, 720);
      const slowRhyth = clamp(normParam(params, 'SLOW_RHYTH', 0.62) + 0.25 * (shaped.n0 - 0.5), 0.0, 1.0);
      const fastRhyth = clamp(normParam(params, 'FAST_RHYTH', 0.48) + 0.25 * (shaped.n1 - 0.5), 0.0, 1.0);
      const floraVar = clamp(normParam(params, 'FLORA_VAR', 0.72) + 0.25 * (shaped.n2 - 0.5), 0.0, 1.0);
      const mycelCpl = clamp(normParam(params, 'MYCEL_CPL', 0.64) + 0.20 * (shaped.n2 - 0.5), 0.0, 1.0);
      const sapFlow = clamp(normParam(params, 'SAP_FLOW', 0.44) + 0.20 * (shaped.n0 - 0.5), 0.0, 1.0);
      const creakSoft = clamp(normParam(params, 'CREAK_SOFT', 0.28) + 0.15 * (shaped.n1 - 0.5), 0.0, 1.0);
      const canopyLp = numParam(params, 'CANOPY_LP', 320, 3200, 1480);
      const stereoW = clamp(normParam(params, 'STEREO_W', 0.86) + 0.15 * Math.abs(shaped.c3), 0.0, 1.0);
      const roomSpace = clamp(normParam(params, 'ROOM_SPACE', 0.68) + 0.25 * (shaped.n3 - 0.5), 0.0, 1.0);
      const reverbFb = clamp(normParam(params, 'REVERB_FB', 0.46) + 0.20 * (shaped.n3 - 0.5), 0.0, 1.0);
      const level = clamp(normParam(params, 'LEVEL', 0.72), 0.0, 1.0);

      smoother.setTargets({
        rootHz,
        slowRhyth,
        fastRhyth,
        floraVar,
        mycelCpl,
        sapFlow,
        creakSoft,
        canopyLp,
        stereoW,
        roomSpace,
        reverbFb,
        level,
      });

      liveCfg = {
        rootHz: smoother.get('rootHz'),
        slowRhyth: smoother.get('slowRhyth'),
        fastRhyth: smoother.get('fastRhyth'),
        floraVar: smoother.get('floraVar'),
        mycelCpl: smoother.get('mycelCpl'),
        sapFlow: smoother.get('sapFlow'),
        creakSoft: smoother.get('creakSoft'),
        canopyLp: smoother.get('canopyLp'),
        stereoW: smoother.get('stereoW'),
        roomSpace: smoother.get('roomSpace'),
        reverbFb: smoother.get('reverbFb'),
        level: smoother.get('level'),
      };

      if (Math.abs(cv1) > 0.78) {
        pendingSpore = true;
      }
      void dt;
    },
    onAction(actionKey) {
      if (actionKey === 'SPORE_TRG') {
        pendingSpore = true;
      }
    },
    onGate() {
      pendingSpore = true;
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
