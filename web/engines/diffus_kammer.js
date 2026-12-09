import { createCvShaper, createParamSmoother } from './cv_util.js';

// Portierung von engine_diffus_kammer.cpp:
// Diffuser Kammer-Resonator mit Mehrfach-Taps, Dämpfung, Drift & Impuls-Anregung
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

function randSigned() {
  return Math.random() * 2.0 - 1.0;
}

function softClip(x, lim = 0.65) {
  if (!Number.isFinite(x)) return 0;
  const a = Math.abs(x);
  const k = lim * 0.75;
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

export function createEngine({ audioCtx, out }) {
  const sr = audioCtx.sampleRate || 48000;
  const invSr = 1.0 / sr;
  const shapeCv = createCvShaper({ slewSec: 0.05, depth: 0.35, maxLfoHz: 1.5 });

  const smoother = createParamSmoother(
    {
      dampHz: 1650,
      diffuse: 0.68,
      driftRt: 0.36,
      exciteAm: 0.48,
      space: 0.74,
      stereoW: 0.88,
      level: 0.72,
    },
    0.02
  );

  const bufSize = 512;
  const proc = audioCtx.createScriptProcessor(bufSize, 0, 2);

  const echoLen = Math.max(8192, Math.floor(sr * 0.45));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let breathPhase = 0.0;
  let exciteEnv = 0.0;
  let lpL = 0.0;
  let lpR = 0.0;

  let liveCfg = {
    dampHz: 1650,
    diffuse: 0.68,
    driftRt: 0.36,
    exciteAm: 0.48,
    space: 0.74,
    stereoW: 0.88,
    level: 0.72,
  };

  function triggerImpulse(strength = 1.0) {
    exciteEnv = clamp(Math.max(exciteEnv, strength), 0.0, 1.0);
  }

  triggerImpulse(0.85);

  proc.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const frames = outL.length;
    const cfg = liveCfg;
    const blockSec = frames * invSr;

    breathPhase = wrapTwoPi(breathPhase + TWO_PI * (0.04 + cfg.driftRt * 0.30) * blockSec);
    const breathWave = 0.5 + 0.5 * Math.sin(breathPhase);

    const lpAlpha = clamp(TWO_PI * cfg.dampHz * (0.7 + 0.5 * breathWave) * invSr, 0.015, 0.80);
    const excDecay = Math.exp(-1.0 / Math.max(0.03 * sr, 1.0));

    const tapL1 = Math.floor(clamp(sr * (0.045 + 0.060 * cfg.space), 24, echoLen - 32));
    const tapL2 = Math.floor(clamp(sr * (0.082 + 0.085 * cfg.space), 24, echoLen - 32));
    const tapR1 = Math.floor(clamp(sr * (0.062 + 0.075 * cfg.space), 24, echoLen - 32));
    const tapR2 = Math.floor(clamp(sr * (0.104 + 0.095 * cfg.space), 24, echoLen - 32));

    const fb = clamp(0.22 + 0.33 * cfg.diffuse * cfg.space, 0.0, 0.52);
    const wet = clamp(0.20 + 0.34 * cfg.space, 0.0, 0.52);
    const spread = 0.25 + 0.45 * cfg.stereoW;
    const dry = 1.0 - 0.25 * wet;
    const outScale = cfg.level * 0.52;

    for (let i = 0; i < frames; i++) {
      exciteEnv *= excDecay;
      if (Math.abs(exciteEnv) < 1e-24) exciteEnv = 0.0;

      const amp = 0.16 + 0.16 * exciteEnv * cfg.exciteAm;
      const rawL = randSigned() * amp;
      const rawR = randSigned() * amp;

      lpL += lpAlpha * (rawL - lpL);
      lpR += lpAlpha * (rawR - lpR);

      const iL1 = (echoIdx - tapL1 + echoLen) % echoLen;
      const iL2 = (echoIdx - tapL2 + echoLen) % echoLen;
      const iR1 = (echoIdx - tapR1 + echoLen) % echoLen;
      const iR2 = (echoIdx - tapR2 + echoLen) % echoLen;

      const reflL = 0.5 * (echoL[iL1] + echoR[iL2]);
      const reflR = 0.5 * (echoR[iR1] + echoL[iR2]);

      const sL = lpL * (0.5 + spread * 0.5) + lpR * (0.5 - spread * 0.5);
      const sR = lpR * (0.5 + spread * 0.5) + lpL * (0.5 - spread * 0.5);

      echoL[echoIdx] = softClip(sL * 0.45 + reflL * fb, 0.65);
      echoR[echoIdx] = softClip(sR * 0.45 + reflR * fb, 0.65);
      echoIdx = (echoIdx + 1) % echoLen;

      outL[i] = softClip((sL * dry + reflL * wet) * outScale, 0.68);
      outR[i] = softClip((sR * dry + reflR * wet) * outScale, 0.68);
    }
  };

  proc.connect(out);

  return {
    update({ now, cv0 = 0, cv1 = 0, cv2 = 0, cv3 = 0, modAmt = 0.5, params = {} }) {
      const shaped = shapeCv({ now, cv0, cv1, cv2, cv3, modAmt: clamp(modAmt * 0.5, 0, 0.6) });

      const dampHz = clamp(
        numParam(params, ['DAMP_HZ', 'damp_hz', 'dampHz'], 300, 4400, 1650) *
          Math.pow(2, clamp(cv0 * 0.35 * shaped.amt, -0.5, 0.5)),
        300,
        4400
      );
      const diffuse = clamp(normParam(params, ['DIFFUSE', 'diffuse'], 0.68) + 0.10 * (shaped.n1 - 0.5), 0.0, 1.0);
      const driftRt = clamp(normParam(params, ['DRIFT_RT', 'drift_rt', 'driftRt'], 0.36) + 0.10 * (shaped.n2 - 0.5), 0.0, 1.0);
      const exciteAm = clamp(normParam(params, ['EXCITE_AM', 'excite_am', 'exciteAm'], 0.48), 0.0, 1.0);
      const space = clamp(normParam(params, ['SPACE', 'space'], 0.74) + 0.10 * (shaped.n3 - 0.5), 0.0, 1.0);
      const stereoW = clamp(normParam(params, ['STEREO_W', 'stereo_w', 'stereoW'], 0.88), 0.0, 1.0);
      const level = clamp(normParam(params, ['LEVEL', 'level'], 0.72), 0.0, 1.0);

      smoother.setTargets({ dampHz, diffuse, driftRt, exciteAm, space, stereoW, level });

      liveCfg = {
        dampHz: smoother.get('dampHz'),
        diffuse: smoother.get('diffuse'),
        driftRt: smoother.get('driftRt'),
        exciteAm: smoother.get('exciteAm'),
        space: smoother.get('space'),
        stereoW: smoother.get('stereoW'),
        level: smoother.get('level'),
      };

      if (Math.abs(cv1) > 0.82) {
        triggerImpulse(0.85);
      }
    },
    onAction(actionKey) {
      if (actionKey === 'PING_TRG' || actionKey === 'PING') {
        triggerImpulse(1.0);
      }
    },
    onGate() {
      triggerImpulse(0.9);
    },
    destroy() {
      try {
        proc.onaudioprocess = null;
        proc.disconnect();
      } catch (_) {}
    },
  };
}
