// Biolumineszenz: lebendiger Schwarm, Lumineszenz-Blitze, Schatten-Phasen & Stereo-Echo
import { TWO_PI, clamp, safe, softClip, lpCoeff, createRng, createBubbleBank, wrapStreamEngine } from './water_core.js';
import { createParamSmoother } from './cv_util.js';

export function createEngine({ audioCtx, out }) {
  const rng = createRng(0x51a07b2d);
  const bank = createBubbleBank(12);
  const srInit = audioCtx.sampleRate || 48000;

  const BOID_COUNT = 14;
  const boidPos = new Float32Array(BOID_COUNT);
  const boidVel = new Float32Array(BOID_COUNT);
  const boidGlow = new Float32Array(BOID_COUNT);
  const boidPhase = new Float32Array(BOID_COUNT);

  for (let i = 0; i < BOID_COUNT; i++) {
    boidPos[i] = rng.next01();
    boidVel[i] = rng.nextSigned() * 0.35;
    boidGlow[i] = rng.next01() * 0.5;
    boidPhase[i] = rng.next01() * TWO_PI;
  }

  const echoLen = Math.max(512, Math.floor(srInit * 0.36));
  const echoL = new Float32Array(echoLen);
  const echoR = new Float32Array(echoLen);
  let echoIdx = 0;

  let phSub = rng.next01() * TWO_PI;
  let phWhale = rng.next01() * TWO_PI;
  let phWhaleMod = rng.next01() * TWO_PI;
  let phSonar = rng.next01() * TWO_PI;
  let phShadow = rng.next01() * TWO_PI;

  let envWhale = 0;
  let envSonar = 0;
  let flashEnergy = 0;
  let shadowDepth = 0;

  let lpBodyL = 0;
  let lpBodyR = 0;
  let lpEchoL = 0;
  let lpEchoR = 0;
  let bubAcc = 0;
  let swarmMean = 0.5;
  let swarmLum = 0.35;
  let stepIdx = 0;

  const p = {
    depthHz: 44,
    sonarAmt: 0.52,
    whaleFm: 0.60,
    boidClk: 0.55,
    space: 0.75,
    stereoW: 0.85,
    level: 0.80,
  };
  const smooth = createParamSmoother(p, 0.045);
  let tapLs = srInit * 0.14;
  let tapRs = srInit * 0.20;

  function spawnBioSpark(forceWhale = false) {
    const sr = audioCtx.sampleRate || 48000;
    stepIdx += 1;
    const scale = [1.0, 1.25, 1.5, 1.875, 2.0, 2.5];
    const ratio = scale[stepIdx % scale.length];
    const fBase = forceWhale
      ? clamp((135 + swarmMean * 145) * ratio * 0.5, 90, 460)
      : clamp((540 + swarmMean * 460) * ratio, 420, 1680);

    bank.spawn({
      fStart: fBase * (0.94 + rng.next01() * 0.10),
      fEnd: fBase * (forceWhale ? (0.78 + rng.next01() * 0.25) : (1.06 + rng.next01() * 0.14)),
      durSec: forceWhale ? (0.18 + rng.next01() * 0.24) : (0.04 + rng.next01() * 0.09),
      amp: (forceWhale ? 0.06 : 0.045) + rng.next01() * 0.05,
      pan: clamp(0.5 + (swarmMean - 0.5) * (0.3 + p.stereoW * 0.5) + rng.nextSigned() * 0.25, 0.05, 0.95),
      harm: forceWhale ? 0.08 : 0.03,
    }, sr, rng);
  }

  return wrapStreamEngine(
    audioCtx,
    out,
    { slewSec: 0.30, depth: 0.45, maxLfoHz: 2.0 },
    ({ n0, n1, n2, n3 }) => {
      p.depthHz = clamp(34 + n0 * 56, 32, 95);
      p.sonarAmt = clamp(0.15 + n1 * 0.80, 0.0, 1.0);
      p.whaleFm = clamp(0.15 + n2 * 0.80, 0.0, 1.0);
      p.boidClk = clamp(0.15 + n3 * 0.80, 0.0, 1.0);
      p.space = clamp(0.30 + n3 * 0.65, 0.0, 1.0);
      p.stereoW = clamp(0.45 + n1 * 0.50, 0.0, 1.0);
      p.level = clamp(0.65 + n0 * 0.25, 0.25, 1.0);
      smooth.setTargets(p);
    },
    () => {
      flashEnergy = Math.min(1.2, flashEnergy + 0.75);
      envSonar = Math.max(envSonar, 0.85);
      envWhale = Math.max(envWhale, 0.80);
      spawnBioSpark(false);
      if (rng.next01() < 0.65) spawnBioSpark(true);
    },
    (i, sr, invSr, bubOut, chL, chR) => {
      const depthHz = smooth.stepSample('depthHz', invSr, 0.05);
      const sonarAmt = smooth.stepSample('sonarAmt', invSr, 0.04);
      const whaleFm = smooth.stepSample('whaleFm', invSr, 0.04);
      const boidClk = smooth.stepSample('boidClk', invSr, 0.04);
      const space = smooth.stepSample('space', invSr, 0.08);
      const stereoW = smooth.stepSample('stereoW', invSr, 0.05);
      const level = smooth.stepSample('level', invSr, 0.03);

      // Schwarm-, Lumineszenz- und Schatten-Dynamik
      const shadowRate = 0.07 + boidClk * 0.14;
      phShadow = (phShadow + TWO_PI * shadowRate * invSr) % TWO_PI;
      const rawShadow = 0.5 - 0.5 * Math.cos(phShadow);
      const targetShadow = Math.pow(rawShadow, 1.8) * (0.35 + 0.45 * (1.0 - swarmLum));
      shadowDepth += (targetShadow - shadowDepth) * lpCoeff(2.2, sr);

      flashEnergy *= Math.exp(-invSr / (0.18 + rng.next01() * 0.25));
      envSonar *= Math.exp(-invSr / 0.075);
      envWhale *= Math.exp(-invSr / 0.52);

      // Zufällige Lumineszenz-Schübe & Richtungswechsel im Schwarm
      if (rng.next01() < (0.35 + boidClk * 1.4) * invSr) {
        flashEnergy = Math.min(1.1, flashEnergy + 0.35 + rng.next01() * 0.55);
      }
      if (rng.next01() < (0.25 + sonarAmt * 0.9) * invSr) {
        envSonar = Math.max(envSonar, 0.55 + rng.next01() * 0.45);
      }
      if (rng.next01() < (0.20 + whaleFm * 0.7) * invSr) {
        envWhale = Math.max(envWhale, 0.50 + rng.next01() * 0.50);
      }

      if (i % 16 === 0) {
        let posSum = 0;
        let glowSum = 0;
        for (let b = 0; b < BOID_COUNT; b++) {
          const drift = rng.nextSigned() * 0.45 * (0.25 + boidClk);
          const pull = (swarmMean - boidPos[b]) * 0.5;
          boidVel[b] = clamp((boidVel[b] + (pull + drift) * 0.016) * 0.985, -0.85, 0.85);
          boidPos[b] += boidVel[b] * 0.016;
          if (boidPos[b] < 0) boidPos[b] += 1;
          if (boidPos[b] >= 1) boidPos[b] -= 1;

          boidPhase[b] = (boidPhase[b] + 0.14 + boidGlow[b] * 0.25) % TWO_PI;
          const spark = rng.next01() < (0.04 + boidClk * 0.10) ? (0.4 + rng.next01() * 0.6) : 0;
          boidGlow[b] = clamp(boidGlow[b] * 0.94 + spark * 0.35 + 0.04 * (0.5 + 0.5 * Math.sin(boidPhase[b])), 0.0, 1.0);

          posSum += boidPos[b];
          glowSum += boidGlow[b];
        }
        swarmMean = posSum / BOID_COUNT;
        swarmLum = glowSum / BOID_COUNT;
      }

      // Feine Biolumineszenz-Funken & Klicks über BubbleBank
      bubAcc += (1.2 + boidClk * 14.0 + flashEnergy * 10.0) * invSr;
      if (bubAcc >= 1.0) {
        bubAcc -= 1.0;
        if (rng.next01() < 0.75) {
          spawnBioSpark(rng.next01() < 0.28 * whaleFm);
        }
      }

      const lumBoost = clamp(swarmLum * 0.65 + flashEnergy * 0.55, 0.0, 1.2);
      const shadeFactor = clamp(1.0 - shadowDepth * 0.55, 0.35, 1.0);

      // Oszillatoren: Sub + FM-Wal + weicher Sonar-Puls
      const subHz = clamp(depthHz * (0.85 + 0.30 * swarmMean), 28, 120);
      phSub = (phSub + TWO_PI * subHz * invSr) % TWO_PI;

      const whaleModHz = 1.1 + whaleFm * 4.2 + lumBoost * 1.4;
      phWhaleMod = (phWhaleMod + TWO_PI * whaleModHz * invSr) % TWO_PI;
      const whaleHz = clamp((125 + swarmMean * 125) * (0.88 + 0.24 * envWhale + 0.06 * Math.sin(phWhaleMod)), 85, 520);
      phWhale = (phWhale + TWO_PI * whaleHz * invSr) % TWO_PI;

      const sonarHz = clamp(560 + swarmMean * 360 + lumBoost * 180, 420, 1450);
      phSonar = (phSonar + TWO_PI * sonarHz * invSr) % TWO_PI;

      const subSig = (Math.sin(phSub) * 0.75 + Math.sin(phSub * 2.0) * 0.25) * (0.18 + 0.08 * lumBoost);
      const whaleSig = Math.sin(phWhale) * envWhale * (0.14 + 0.14 * whaleFm);
      const sonarSig = Math.sin(phSonar) * (envSonar * envSonar) * (0.07 + 0.11 * sonarAmt);
      const sparkSig = safe(bubOut) * (0.45 + 0.55 * lumBoost);

      const monoCore = softClip((subSig + whaleSig + sonarSig + sparkSig) * shadeFactor, 0.72);

      // Lumineszenz öffnet den Filter, Schatten dämpft ihn spürbar
      const cutBody = clamp(320 + lumBoost * 1450 - shadowDepth * 520, 140, 2600);
      const aBody = lpCoeff(cutBody, sr);

      const spread = clamp(0.25 + stereoW * 0.45 + lumBoost * 0.15, 0.15, 0.85);
      const panShift = clamp((swarmMean - 0.5) * 1.1 + Math.sin(phShadow) * 0.25, -0.75, 0.75);

      const rawL = monoCore * (0.5 - spread * 0.5 - panShift * 0.25) + sparkSig * (0.5 - panShift * 0.35);
      const rawR = monoCore * (0.5 + spread * 0.5 - panShift * 0.25) + sparkSig * (0.5 + panShift * 0.35);

      lpBodyL += aBody * (rawL - lpBodyL);
      lpBodyR += aBody * (rawR - lpBodyR);

      // Stereo-Kreuz-Echo mit weichem Tiefpass im Feedback & geslewten Tap-Zeiten
      const targetTapL = clamp(sr * (0.11 + space * 0.10), 32, echoLen - 16);
      const targetTapR = clamp(sr * (0.16 + space * 0.12), 32, echoLen - 16);
      tapLs += (targetTapL - tapLs) * (1 - Math.exp(-invSr / 0.12));
      tapRs += (targetTapR - tapRs) * (1 - Math.exp(-invSr / 0.12));
      const tapL = Math.floor(tapLs);
      const tapR = Math.floor(tapRs);
      const fb = clamp(0.18 + space * 0.28 + lumBoost * 0.08, 0.0, 0.52);
      const wet = clamp(0.16 + space * 0.32 + lumBoost * 0.08, 0.0, 0.55);

      const dL = echoL[(echoIdx - tapL + echoLen) % echoLen];
      const dR = echoR[(echoIdx - tapR + echoLen) % echoLen];

      const aEcho = lpCoeff(1150 + lumBoost * 650, sr);
      lpEchoL += aEcho * (dR - lpEchoL);
      lpEchoR += aEcho * (dL - lpEchoR);

      echoL[echoIdx] = softClip(lpBodyL * 0.42 + lpEchoL * fb, 0.62);
      echoR[echoIdx] = softClip(lpBodyR * 0.42 + lpEchoR * fb, 0.62);
      echoIdx = (echoIdx + 1) % echoLen;

      const outGain = level * (0.68 + 0.22 * lumBoost);
      chL[i] = softClip((lpBodyL * (1.0 - 0.25 * wet) + dL * wet) * outGain, 0.78);
      chR[i] = softClip((lpBodyR * (1.0 - 0.25 * wet) + dR * wet) * outGain, 0.78);
    }
  );
}
