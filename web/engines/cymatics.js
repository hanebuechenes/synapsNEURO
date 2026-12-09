import { createCvShaper, createParamSmoother } from './cv_util.js';

// Cymatics 2D-FDTD-Plattenresonator: direkte Regler-Wirkung mit moderater CV-Modulation
const TWO_PI = Math.PI * 2;
const GRID_N = 24;
const GRID_CELLS = GRID_N * GRID_N;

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

function softSat(x, ceiling = 0.88) {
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
    if (k in params && params[k] !== undefined && params[k] !== null) {
      return params[k];
    }
  }
  const lowerMap = {};
  for (const [k, v] of Object.entries(params)) {
    lowerMap[String(k).toLowerCase()] = v;
  }
  for (const k of keys) {
    const lk = String(k).toLowerCase();
    if (lk in lowerMap && lowerMap[lk] !== undefined && lowerMap[lk] !== null) {
      return lowerMap[lk];
    }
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
  const scaled = Math.abs(n) <= 1.0 && n >= 0 ? n : n / 100.0;
  return clamp(scaled, 0, 1);
}

export function createEngine({ audioCtx, out }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.04, depth: 0.25, maxLfoHz: 1.5 });

  const smoother = createParamSmoother(
    {
      hitX: 0.35,
      hitY: 0.40,
      scanSpd: 0.52,
      scanDep: 0.85,
      stiff: 0.64,
      decay: 0.84,
      pitch: 105,
      strikeR: 0.50,
      stereoW: 0.82,
      space: 0.52,
      deepRoom: 0.48,
      level: 0.70,
    },
    0.012
  );

  const bufSize = 512;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const uCurr = new Float32Array(GRID_CELLS);
  const uPrev = new Float32Array(GRID_CELLS);

  const roomCap = Math.max(16384, Math.floor(sr * 2.4));
  const echoL = new Float32Array(roomCap);
  const echoR = new Float32Array(roomCap);
  let echoIdx = 0;

  let clkPhase = 0.0;
  let scanPhaseX = 0.3;
  let scanPhaseY = 1.7;
  let activeHitX = 0.35;
  let activeHitY = 0.40;
  let queuedImpulse = 0.0;
  let fdtdAccum = 0.0;

  let lpOutL = 0.0;
  let lpOutR = 0.0;
  let lpDeepL = 0.0;
  let lpDeepR = 0.0;
  let hpOutL = 0.0;
  let hpOutR = 0.0;

  let pickX = 0.5;
  let pickY = 0.5;
  let lastNow = audioCtx.currentTime;

  let liveCfg = {
    hitX: 0.35,
    hitY: 0.40,
    scanSpd: 0.52,
    scanDep: 0.85,
    stiff: 0.64,
    decay: 0.84,
    pitch: 105,
    strikeR: 0.50,
    stereoW: 0.82,
    space: 0.52,
    deepRoom: 0.48,
    level: 0.70,
  };

  function excitePlate(strength = 0.85, cfg = liveCfg, jitter = true) {
    const s = clamp(strength, 0.1, 1.0);
    activeHitX = clamp(cfg.hitX + (jitter ? randSigned() * 0.12 : 0.0), 0.12, 0.88);
    activeHitY = clamp(cfg.hitY + (jitter ? randSigned() * 0.12 : 0.0), 0.12, 0.88);
    queuedImpulse = Math.max(queuedImpulse, s * 0.8);

    const cx = Math.floor(activeHitX * (GRID_N - 3)) + 1;
    const cy = Math.floor(activeHitY * (GRID_N - 3)) + 1;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = clamp(cx + dx, 1, GRID_N - 2);
        const y = clamp(cy + dy, 1, GRID_N - 2);
        const w = (dx === 0 && dy === 0) ? 1.0 : ((dx === 0 || dy === 0) ? 0.5 : 0.25);
        const idx = y * GRID_N + x;
        uCurr[idx] = clamp(uCurr[idx] + s * 0.32 * w, -0.9, 0.9);
      }
    }
  }

  function stepPlateFdtd(stiffness, decay, hitX, hitY, impulse) {
    if (impulse > 0.0005) {
      const cx = Math.floor(clamp(hitX, 0.12, 0.88) * (GRID_N - 3)) + 1;
      const cy = Math.floor(clamp(hitY, 0.12, 0.88) * (GRID_N - 3)) + 1;
      const idx = cy * GRID_N + cx;
      uCurr[idx] = clamp(uCurr[idx] + impulse * 0.11, -0.9, 0.9);
    }

    const c2 = clamp(0.04 + stiffness * 0.205, 0.04, 0.245);
    const damp = clamp(0.945 + Math.pow(decay, 1.35) * 0.0535, 0.945, 0.9992);

    for (let y = 1; y < GRID_N - 1; y++) {
      const row = y * GRID_N;
      for (let x = 1; x < GRID_N - 1; x++) {
        const idx = row + x;
        const c = uCurr[idx];
        const lap =
          uCurr[idx - 1] +
          uCurr[idx + 1] +
          uCurr[idx - GRID_N] +
          uCurr[idx + GRID_N] -
          4.0 * c;

        const next = clamp((2.0 * c - uPrev[idx] + c2 * lap) * damp, -0.9, 0.9);
        uPrev[idx] = c;
        uCurr[idx] = next;
      }
    }

    for (let i = 0; i < GRID_N; i++) {
      uCurr[i] = 0.0;
      uCurr[(GRID_N - 1) * GRID_N + i] = 0.0;
      uCurr[i * GRID_N] = 0.0;
      uCurr[i * GRID_N + (GRID_N - 1)] = 0.0;
    }
  }

  function samplePlate(nx, ny) {
    const gx = clamp(nx, 0.08, 0.92) * (GRID_N - 1);
    const gy = clamp(ny, 0.08, 0.92) * (GRID_N - 1);
    const x0 = Math.max(0, Math.min(GRID_N - 2, Math.floor(gx)));
    const y0 = Math.max(0, Math.min(GRID_N - 2, Math.floor(gy)));
    let fx = gx - x0;
    let fy = gy - y0;
    fx = fx * fx * (3.0 - 2.0 * fx);
    fy = fy * fy * (3.0 - 2.0 * fy);

    const i00 = y0 * GRID_N + x0;
    const i10 = i00 + 1;
    const i01 = i00 + GRID_N;
    const i11 = i01 + 1;

    const top = uCurr[i00] + fx * (uCurr[i10] - uCurr[i00]);
    const bot = uCurr[i01] + fx * (uCurr[i11] - uCurr[i01]);
    return top + fy * (bot - top);
  }

  excitePlate(0.95, liveCfg, true);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const cfg = liveCfg;
    const blockSec = frames * invSr;

    const hitX = clamp(cfg.hitX, 0.1, 0.9);
    const hitY = clamp(cfg.hitY, 0.1, 0.9);
    const scanSpd = clamp(cfg.scanSpd, 0.0, 1.0);
    const scanDep = clamp(cfg.scanDep, 0.0, 1.0);
    const stiff = clamp(cfg.stiff, 0.05, 0.95);
    const decay = clamp(cfg.decay, 0.05, 0.99);
    const pitchHz = clamp(cfg.pitch, 40, 440);
    const strikeRate = clamp(cfg.strikeR * 4.0, 0.0, 4.0);
    const stereoW = clamp(cfg.stereoW, 0.0, 1.0);
    const space = clamp(cfg.space, 0.0, 1.0);
    const deepRoom = clamp(cfg.deepRoom, 0.0, 1.0);

    const spdX = 0.04 + scanSpd * 2.2;
    const spdY = 0.03 + scanSpd * 1.9;
    scanPhaseX = wrapTwoPi(scanPhaseX + TWO_PI * spdX * blockSec);
    scanPhaseY = wrapTwoPi(scanPhaseY + TWO_PI * spdY * blockSec);

    const rad = 0.03 + 0.40 * scanDep;
    const targetX = clamp(hitX + rad * Math.sin(scanPhaseX), 0.1, 0.9);
    const targetY = clamp(hitY + rad * Math.cos(scanPhaseY), 0.1, 0.9);
    pickX += 0.22 * (targetX - pickX);
    pickY += 0.22 * (targetY - pickY);

    if (strikeRate > 0.01) {
      clkPhase += strikeRate * blockSec;
      if (clkPhase >= 1.0) {
        clkPhase -= 1.0;
        excitePlate(0.6 + 0.35 * rand01(), cfg, true);
      }
    }

    const stepsPerSec = clamp(pitchHz * (16.0 + stiff * 26.0), 650, 8200);
    fdtdAccum += stepsPerSec * blockSec;
    const nSteps = Math.min(20, Math.floor(fdtdAccum));
    fdtdAccum -= nSteps;

    const stepImpulse = queuedImpulse * 0.5;
    queuedImpulse *= 0.5;
    const microStir = (0.018 + 0.03 * (1.0 - decay * 0.4)) * randSigned();

    for (let s = 0; s < nSteps; s++) {
      stepPlateFdtd(stiff, decay, activeHitX, activeHitY, s === 0 ? (stepImpulse + microStir) : microStir * 0.5);
    }

    const pL = samplePlate(pickX, pickY);
    const pR = samplePlate(clamp(1.0 - pickX * 0.8, 0.1, 0.9), clamp(1.0 - pickY * 0.8, 0.1, 0.9));

    const delaySamples = Math.floor(clamp(sr * (0.02 + space * 0.18), 16, roomCap - 16));
    const deepSamples = Math.floor(clamp(sr * (0.25 + deepRoom * 1.25), 64, roomCap - 16));
    const fb = clamp((0.12 + space * 0.45) * (0.5 + 0.5 * deepRoom), 0.0, 0.62);
    const wet = clamp(space * 0.60, 0.0, 0.65);
    const dry = 1.0 - 0.18 * wet;

    const hpAlpha = clamp(TWO_PI * 75.0 * invSr, 0.001, 0.05);
    const cutHz = clamp(pitchHz * (2.2 + stiff * 10.0), 160, 8000);
    const lpAlpha = clamp((TWO_PI * cutHz) / (sr + TWO_PI * cutHz), 0.02, 0.88);

    // Pegelkurve, damit auch moderate Reglerstände (z. B. 15–30 %) klar hörbar sind
    const gainOut = Math.pow(clamp(cfg.level, 0.0, 1.0), 0.65) * 1.9;

    for (let i = 0; i < frames; i++) {
      const mid = 0.5 * (pL + pR);
      const side = 0.5 * (pL - pR) * (0.15 + 1.55 * stereoW);
      const sL = (mid + side) * 2.8;
      const sR = (mid - side) * 2.8;

      const dL = echoL[(echoIdx - delaySamples + roomCap) % roomCap] || 0.0;
      const dR = echoR[(echoIdx - delaySamples + roomCap) % roomCap] || 0.0;
      const dpL = echoL[(echoIdx - deepSamples + roomCap) % roomCap] || 0.0;
      const dpR = echoR[(echoIdx - deepSamples + roomCap) % roomCap] || 0.0;

      lpDeepL += 0.015 * (dpL - lpDeepL);
      lpDeepR += 0.015 * (dpR - lpDeepR);

      const echoMixL = dL * (1.0 - 0.5 * deepRoom) + lpDeepL * (0.5 * deepRoom);
      const echoMixR = dR * (1.0 - 0.5 * deepRoom) + lpDeepR * (0.5 * deepRoom);

      echoL[echoIdx] = softSat(sL * 0.55 + echoMixR * fb, 0.80);
      echoR[echoIdx] = softSat(sR * 0.55 + echoMixL * fb, 0.80);
      echoIdx = (echoIdx + 1) % roomCap;

      const mixL = sL * dry + echoMixL * wet;
      const mixR = sR * dry + echoMixR * wet;

      lpOutL += lpAlpha * (mixL - lpOutL);
      lpOutR += lpAlpha * (mixR - lpOutR);

      hpOutL += hpAlpha * (lpOutL - hpOutL);
      hpOutR += hpAlpha * (lpOutR - hpOutR);

      const cleanL = lpOutL - hpOutL;
      const cleanR = lpOutR - hpOutR;

      outL[i] = softSat(cleanL * gainOut, 0.88);
      outR[i] = softSat(cleanR * gainOut, 0.88);
    }
  };

  proc.connect(out);

  return {
    update({ now, f0 = 105, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.25, params = {} }) {
      const dt = Math.max(0.001, Math.min(0.25, now - lastNow));
      lastNow = now;

      // Dezentere CV-Beimischung, damit manuelle Regleränderungen nicht wegwandern
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.35, 0, 0.35) });
      const pitchFactor = Math.pow(2, clamp(cv0 * 0.15 * shaped.amt, -0.25, 0.25));

      const hitX = clamp(normParam(params, ['HIT_X', 'hit_x', 'hitX'], 0.35) + 0.05 * (shaped.n0 - 0.5), 0.05, 0.95);
      const hitY = clamp(normParam(params, ['HIT_Y', 'hit_y', 'hitY'], 0.40) + 0.05 * (shaped.n1 - 0.5), 0.05, 0.95);
      const scanSpd = clamp(normParam(params, ['SCAN_SPD', 'scan_spd', 'scanSpd'], 0.52) + 0.05 * (shaped.n1 - 0.5), 0.0, 1.0);
      const scanDep = clamp(normParam(params, ['SCAN_DEP', 'scan_dep', 'scanDep'], 0.85) + 0.05 * (shaped.n2 - 0.5), 0.0, 1.0);
      const stiff = clamp(normParam(params, ['STIFF', 'stiff'], 0.64) + 0.05 * (shaped.n2 - 0.5), 0.05, 0.95);
      const decay = clamp(normParam(params, ['DECAY', 'decay'], 0.84), 0.05, 0.99);
      const pitch = clamp(numParam(params, ['PITCH', 'pitch', 'BASE_HZ', 'baseHz'], 40, 440, Number.isFinite(f0) ? f0 : 105) * pitchFactor, 35, 680);
      const strikeR = clamp(normParam(params, ['STRIKE_R', 'strike_r', 'strikeR'], 0.50), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.82), 0.0, 1.0);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.52) + 0.05 * (shaped.n3 - 0.5), 0.0, 1.0);
      const deepRoom = clamp(normParam(params, ['DEEP_ROOM', 'deep_room', 'deepRoom'], 0.48) + 0.05 * (shaped.n3 - 0.5), 0.0, 1.0);
            const level = clamp(normParam(params, ['LEVEL', 'level'], 0.70), 0.0, 1.0);
      if (Math.abs(level - (window.__cymLastLevel ?? -1)) > 0.005) {
        window.__cymLastLevel = level;
        try { console.log('[cymatics LEVEL]', { level, rawLevel: params?.LEVEL ?? params?.level }); } catch (_) {}
      }

      smoother.setTargets({
        hitX,
        hitY,
        scanSpd,
        scanDep,
        stiff,
        decay,
        pitch,
        strikeR,
        stereoW,
        space,
        deepRoom,
        level,
      });

      liveCfg = {
        hitX: smoother.get('hitX'),
        hitY: smoother.get('hitY'),
        scanSpd: smoother.get('scanSpd'),
        scanDep: smoother.get('scanDep'),
        stiff: smoother.get('stiff'),
        decay: smoother.get('decay'),
        pitch: smoother.get('pitch'),
        strikeR: smoother.get('strikeR'),
        stereoW: smoother.get('stereoW'),
        space: smoother.get('space'),
        deepRoom: smoother.get('deepRoom'),
        level: smoother.get('level'),
      };

      if (Math.abs(cv1) > 0.88) {
        excitePlate(0.75, liveCfg, true);
      }
      void dt;
    },
    onAction(actionKey) {
      if (actionKey === 'STRIKE') {
        excitePlate(0.95, liveCfg, true);
      }
    },
    onGate() {
      excitePlate(0.75, liveCfg, true);
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
