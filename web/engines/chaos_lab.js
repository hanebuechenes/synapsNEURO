import { createCvShaper, createParamSmoother } from './cv_util.js';

// Portierung von engine_chaos_lab.cpp (synapsESP):
// Lorenz / Rössler / Chua Attraktoren, Velvet / Geiger / LFSR / Crackle Noise,
// sanftes Wavefolding, langsamer Drift & Stereo-Raum
const TWO_PI = Math.PI * 2;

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

function levelSoftLimit(x, ceiling = 0.72) {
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

function foldWave(x, drive) {
  let v = x * (1.0 + drive * 2.8);
  let guard = 0;
  while ((v > 1.5 || v < -1.5) && guard < 8) {
    if (v > 1.5) v = 3.0 - v;
    if (v < -1.5) v = -3.0 - v;
    guard += 1;
  }
  return Math.sin(clamp(v, -1.5, 1.5) * 1.5707963);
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

export function createEngine({ audioCtx, out }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.22, depth: 0.55, maxLfoHz: 1.5 });

  const smoother = createParamSmoother(
    {
      attract: 0,
      noiseTp: 0,
      chaosRt: 0.48,
      noiseLv: 0.42,
      foldDrv: 0.38,
      cutoff: 0.58,
      baseHz: 95,
      space: 0.64,
      deepRoom: 0.56,
      stereoW: 0.84,
      driftSlw: 0.62,
      level: 0.65,
    },
    0.10
  );

  const bufSize = 1024;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  // Stereo-Raumpuffer (bis ~2.4s) für tiefen Raum ohne Schärfe
  const roomCap = Math.max(16384, Math.floor(sr * 2.45));
  const echoL = new Float32Array(roomCap);
  const echoR = new Float32Array(roomCap);
  let echoIdx = 0;

  let ax = 0.1;
  let ay = -0.1;
  let az = 15.0;

  let lfsrState = 0xace1;
  let velvetAccum = 0.0;
  let geigerEnv = 0.0;
  let crackleEnv = 0.0;
  let crackleHold = 0.0;
  let burstEnv = 0.25;
  let corePhase = 0.0;
  let slowPhase = 0.3;

  let lpL = 0.0;
  let lpR = 0.0;
  let lpDeepL = 0.0;
  let lpDeepR = 0.0;

  let prevAttract = 0;
  let pendingBurst = 0.0;
  let lastNow = audioCtx.currentTime;

  let liveCfg = {
    attract: 0,
    noiseTp: 0,
    chaosRt: 0.48,
    noiseLv: 0.42,
    foldDrv: 0.38,
    cutoff: 0.58,
    baseHz: 95,
    space: 0.64,
    deepRoom: 0.56,
    stereoW: 0.84,
    driftSlw: 0.62,
    level: 0.65,
  };

  function resetAttractor(mode) {
    if (mode === 1) {
      ax = 0.1 + randSigned() * 0.2;
      ay = 0.0 + randSigned() * 0.2;
      az = 0.1 + rand01() * 0.2;
    } else if (mode === 2) {
      ax = 0.35 + randSigned() * 0.15;
      ay = -0.05 + randSigned() * 0.10;
      az = -0.25 + randSigned() * 0.15;
    } else {
      ax = 0.1 + randSigned() * 0.25;
      ay = -0.1 + randSigned() * 0.25;
      az = 12.0 + rand01() * 8.0;
    }
  }

  function triggerBurst(strength = 0.75) {
    const s = clamp(strength, 0.1, 1.0);
    burstEnv = Math.max(burstEnv, s);
    ax = clamp(ax + randSigned() * 0.55 * s, -30, 30);
    ay = clamp(ay + randSigned() * 0.55 * s, -35, 35);
    az = clamp(az + randSigned() * 1.2 * s, -5, 55);
    geigerEnv = Math.max(geigerEnv, 0.75 * s);
    crackleEnv = Math.max(crackleEnv, 0.65 * s);
  }

  resetAttractor(0);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const cfg = liveCfg;
    const blockSec = frames * invSr;

    if (pendingBurst > 0.0) {
      triggerBurst(pendingBurst);
      pendingBurst = 0.0;
    }

    const attractMode = Math.round(clamp(cfg.attract, 0, 2));
    if (attractMode !== prevAttract) {
      prevAttract = attractMode;
      resetAttractor(attractMode);
    }

    const noiseType = Math.round(clamp(cfg.noiseTp, 0, 3));
    burstEnv *= clamp(1.0 - 1.4 * blockSec, 0.75, 0.9995);

    slowPhase = wrapTwoPi(slowPhase + TWO_PI * (0.015 + 0.09 * cfg.driftSlw) * blockSec);
    const slowMod = Math.sin(slowPhase);

    const dt = (0.00035 + cfg.chaosRt * 0.0068) * (0.75 + 0.25 * slowMod + 0.35 * burstEnv);

    const echoTapL = Math.floor(clamp(sr * (0.055 + 0.140 * cfg.space), 32, roomCap - 16));
    const echoTapR = Math.floor(clamp(sr * (0.085 + 0.185 * cfg.space), 32, roomCap - 16));
    const deepTapL = Math.floor(clamp(sr * (0.350 + 0.950 * cfg.deepRoom), 64, roomCap - 16));
    const deepTapR = Math.floor(clamp(sr * (0.480 + 1.250 * cfg.deepRoom), 64, roomCap - 16));

    const echoFb = clamp((0.16 + 0.38 * cfg.space) * (0.6 + 0.4 * cfg.deepRoom), 0.0, 0.56);
    const echoWet = clamp(0.14 + 0.42 * cfg.space, 0.05, 0.58);

    const geigerDec = Math.exp(-1.0 / Math.max(0.004 * sr, 1.0));
    const crackleDec = Math.exp(-1.0 / Math.max(0.015 * sr, 1.0));

    let normX = 0.0;
    let normY = 0.0;
    let normZ = 0.0;

    for (let i = 0; i < frames; i++) {
      if (attractMode === 1) {
        const a = 0.2;
        const b = 0.2;
        const c = 5.7;
        const dx = -ay - az;
        const dy = ax + a * ay;
        const dz = b + az * (ax - c);
        ax = clamp(ax + dx * dt * 7.5, -25, 25);
        ay = clamp(ay + dy * dt * 7.5, -25, 25);
        az = clamp(az + dz * dt * 7.5, -5, 35);
        normX = clamp(ax / 12.0, -1, 1);
        normY = clamp(ay / 12.0, -1, 1);
        normZ = clamp(az / 22.0, -1, 1);
      } else if (attractMode === 2) {
        const alpha = 15.6;
        const beta = 28.0;
        const m0 = -1.143;
        const m1 = -0.714;
        const hx = m1 * ax + 0.5 * (m0 - m1) * (Math.abs(ax + 1.0) - Math.abs(ax - 1.0));
        const dx = alpha * (ay - ax - hx);
        const dy = ax - ay + az;
        const dz = -beta * ay;
        ax = clamp(ax + dx * dt * 1.4, -4, 4);
        ay = clamp(ay + dy * dt * 1.4, -4, 4);
        az = clamp(az + dz * dt * 1.4, -6, 6);
        normX = clamp(ax / 2.5, -1, 1);
        normY = clamp(ay / 1.5, -1, 1);
        normZ = clamp(az / 4.0, -1, 1);
      } else {
        const sigma = 10.0;
        const rho = 28.0;
        const beta = 2.6667;
        const dx = sigma * (ay - ax);
        const dy = ax * (rho - az) - ay;
        const dz = ax * ay - beta * az;
        ax = clamp(ax + dx * dt * 3.8, -30, 30);
        ay = clamp(ay + dy * dt * 3.8, -35, 35);
        az = clamp(az + dz * dt * 3.8, -5, 55);
        normX = clamp(ax / 18.0, -1, 1);
        normY = clamp(ay / 22.0, -1, 1);
        normZ = clamp((az - 20.0) / 22.0, -1, 1);
      }

      const instHz = clamp(cfg.baseHz * (1.0 + 0.28 * normX * cfg.foldDrv + 0.04 * slowMod), 20, 2200);
      corePhase = wrapTwoPi(corePhase + TWO_PI * instHz * invSr);

      const rawCore = 0.55 * Math.sin(corePhase + normY * 1.35) + 0.45 * normX;
      const folded = foldWave(rawCore, cfg.foldDrv + burstEnv * 0.22);

      let noiseSample = 0.0;
      if (noiseType === 0) {
        velvetAccum += (0.012 + cfg.chaosRt * 0.11) * (1.0 + 0.8 * burstEnv);
        if (velvetAccum >= 1.0) {
          velvetAccum -= 1.0;
          noiseSample = rand01() < 0.5 ? 0.75 : -0.75;
        }
      } else if (noiseType === 1) {
        const clickProb = (0.0015 + cfg.chaosRt * 0.032) * (1.0 + 1.6 * burstEnv);
        if (rand01() < clickProb) {
          geigerEnv = Math.max(geigerEnv, 0.30 + 0.60 * rand01());
        }
        geigerEnv *= geigerDec;
        noiseSample = geigerEnv * randSigned();
      } else if (noiseType === 2) {
        if (rand01() < (0.06 + cfg.chaosRt * 0.72)) {
          const bit = ((lfsrState >> 0) ^ (lfsrState >> 2) ^ (lfsrState >> 3) ^ (lfsrState >> 5)) & 1;
          lfsrState = ((lfsrState >> 1) | (bit << 15)) & 0xffff;
        }
        noiseSample = ((lfsrState & 0xff) / 127.5) - 1.0;
      } else {
        if (rand01() < (0.004 + cfg.chaosRt * 0.038) * (1.0 + burstEnv)) {
          crackleEnv = Math.max(crackleEnv, 0.22 + 0.65 * rand01());
          crackleHold = randSigned() * 0.7;
        }
        crackleEnv *= crackleDec;
        noiseSample = crackleEnv * (0.65 * crackleHold + 0.35 * randSigned());
      }

      const mixMono = folded * (1.0 - 0.55 * cfg.noiseLv) + noiseSample * (0.12 + 0.78 * cfg.noiseLv);

      const cutHz = clamp(
        110 + cfg.cutoff * 4200 + normZ * 1100 * cfg.foldDrv + 350 * slowMod,
        60,
        6500
      );
      const lpAlpha = clamp((TWO_PI * cutHz) / (sr + TWO_PI * cutHz), 0.002, 0.80);

      const pan = clamp(0.5 + 0.44 * normY * cfg.stereoW, 0.05, 0.95);
      const inL = mixMono * (1.0 - pan) * 1.25;
      const inR = mixMono * pan * 1.25;

      const dL = echoL[(echoIdx - echoTapL + roomCap) % roomCap] || 0.0;
      const dR = echoR[(echoIdx - echoTapR + roomCap) % roomCap] || 0.0;
      const dpL = echoL[(echoIdx - deepTapL + roomCap) % roomCap] || 0.0;
      const dpR = echoR[(echoIdx - deepTapR + roomCap) % roomCap] || 0.0;

      lpDeepL += 0.012 * (dpL - lpDeepL);
      lpDeepR += 0.012 * (dpR - lpDeepR);

      const mixEchoL = dL * (1.0 - 0.45 * cfg.deepRoom) + lpDeepL * (0.45 * cfg.deepRoom);
      const mixEchoR = dR * (1.0 - 0.45 * cfg.deepRoom) + lpDeepR * (0.45 * cfg.deepRoom);

      echoL[echoIdx] = levelSoftLimit(inL * 0.42 + mixEchoR * echoFb, 0.58);
      echoR[echoIdx] = levelSoftLimit(inR * 0.42 + mixEchoL * echoFb, 0.58);
      echoIdx = (echoIdx + 1) % roomCap;

      const dry = 1.0 - 0.25 * echoWet;
      const outSampleL = inL * dry + mixEchoL * echoWet;
      const outSampleR = inR * dry + mixEchoR * echoWet;

      lpL += lpAlpha * (outSampleL - lpL);
      lpR += lpAlpha * (outSampleR - lpR);

      outL[i] = levelSoftLimit(lpL * cfg.level * 0.65, 0.72);
      outR[i] = levelSoftLimit(lpR * cfg.level * 0.65, 0.72);
    }
  };

  proc.connect(out);

  return {
    update({ now, f0 = 95, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.6, params = {} }) {
      const dt = Math.max(0.001, Math.min(0.25, now - lastNow));
      lastNow = now;

      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt });
      const pitchFactor = Math.pow(2, clamp(cv0 * 0.45 * (0.3 + shaped.amt), -0.75, 0.75));

      const attract = Math.round(numParam(params, 'ATTRACT', 0, 2, 0));
      const noiseTp = Math.round(numParam(params, 'NOISE_TP', 0, 3, 0));
      const chaosRt = clamp(normParam(params, 'CHAOS_RT', 0.48) + 0.22 * (shaped.n1 - 0.5), 0.0, 1.0);
      const noiseLv = clamp(normParam(params, 'NOISE_LV', 0.42) + 0.20 * (shaped.n2 - 0.5), 0.0, 1.0);
      const foldDrv = clamp(normParam(params, 'FOLD_DRV', 0.38) + 0.20 * (shaped.n0 - 0.5), 0.0, 1.0);
      const cutoff = clamp(normParam(params, 'CUTOFF', 0.58) + 0.22 * (shaped.n2 - 0.5), 0.0, 1.0);
      const baseHz = clamp(numParam(params, 'BASE_HZ', 28, 440, Number.isFinite(f0) ? f0 : 95) * pitchFactor, 20, 620);
      const space = clamp(normParam(params, 'SPACE', 0.64) + 0.22 * (shaped.n3 - 0.5), 0.0, 1.0);
      const deepRoom = clamp(normParam(params, 'DEEP_ROOM', 0.56) + 0.18 * (shaped.n3 - 0.5), 0.0, 1.0);
      const stereoW = clamp(normParam(params, 'STEREO_W', 0.84) + 0.12 * Math.abs(shaped.c3), 0.0, 1.0);
      const driftSlw = clamp(normParam(params, 'DRIFT_SLW', 0.62) + 0.15 * (shaped.n1 - 0.5), 0.0, 1.0);
      const level = clamp(normParam(params, 'LEVEL', 0.65), 0.0, 1.0);

      smoother.setTargets({
        attract,
        noiseTp,
        chaosRt,
        noiseLv,
        foldDrv,
        cutoff,
        baseHz,
        space,
        deepRoom,
        stereoW,
        driftSlw,
        level,
      });

      liveCfg = {
        attract: Math.round(smoother.get('attract')),
        noiseTp: Math.round(smoother.get('noiseTp')),
        chaosRt: smoother.get('chaosRt'),
        noiseLv: smoother.get('noiseLv'),
        foldDrv: smoother.get('foldDrv'),
        cutoff: smoother.get('cutoff'),
        baseHz: smoother.get('baseHz'),
        space: smoother.get('space'),
        deepRoom: smoother.get('deepRoom'),
        stereoW: smoother.get('stereoW'),
        driftSlw: smoother.get('driftSlw'),
        level: smoother.get('level'),
      };

      if (Math.abs(cv1) > 0.80) {
        pendingBurst = 0.75;
      }
      void dt;
    },
    onAction(actionKey) {
      if (actionKey === 'BURST') {
        pendingBurst = 0.85;
      }
    },
    onGate() {
      pendingBurst = 0.75;
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
