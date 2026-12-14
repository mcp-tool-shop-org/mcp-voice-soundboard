/**
 * Pillar 4 — Physics-Derived 3-Biquad Figure-8 Ribbon-Mic EQ Chain (48 kHz),
 * Polyphase Sinc Resampling, Equal-Power Stereo Panning, 3D Jazz-Club Geometric
 * Pre-Delay & Shared Room Reverb Bus, and Dry / Ribbon-Dry / Receipt Stem Conditioner.
 *
 * Pure TypeScript, zero external dependencies.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_SPEECH_LUFS,
  DEFAULT_TRUE_PEAK_DBFS,
  encodePcmWavBuffer,
  measureChannelsLoudness,
  normalizeMonoPcmActiveSpeech,
  parsePcmWavBuffer,
} from "./lufs.js";
import {
  DEFAULT_MUSICAL_SESSION_SEED,
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  type MusicalCueReceipt,
  type MusicalVoiceDirective,
  type RestSlotSpec,
  type RibbonMixConfig,
} from "../prosody/musical-types.js";
import {
  computeSwungPocketTiming,
  estimateAcousticPCenter,
  extractVoidMluRestSlots,
  schedulePocketSlot,
  type SoloistNoteInterval,
} from "../prosody/musical-pocket.js";
import {
  computePitchCenteringPlan,
  tdPsolaPitchShift,
  trackVoicedMedianF0,
} from "../prosody/musical-pitch.js";
import {
  JAZZ_ARCHETYPE_PROFILES,
  resolveRibbonMixConfig,
  validateMusicalVoiceDirective,
} from "../prosody/musical-compiler.js";

export const MUSICAL_SESSION_SAMPLE_RATE = 48000 as const;

/** Wood-paneled small jazz club acoustic specification (9.0 m x 11.0 m x 3.4 m = 336.6 m^3). */
export const CLUB_ROOM_ACOUSTICS = Object.freeze({
  widthMeters: 9.0,
  lengthMeters: 11.0,
  ceilingMeters: 3.4,
  volumeCubicMeters: 336.6,
  listenerOffsetMeters: 3.5,
  speedOfSoundMps: 343.0,
  rt60Sec: 0.72,
  reverbReturnHpfHz: 180.0,
});

/** Canonical stage coordinates (xMeters, depthMeters) and verified geometric pre-delays. */
export const CLUB_STAGE_POSITIONS = Object.freeze({
  front_vocal: { xMeters: 0.0, depthMeters: 1.1, preDelayMs: 16.1 },
  bass_bandstand: { xMeters: 0.4, depthMeters: 2.9, preDelayMs: 12.6 },
  piano_bench: { xMeters: -1.8, depthMeters: 2.5, preDelayMs: 9.1 },
  drums_back_right: { xMeters: 1.9, depthMeters: 3.6, preDelayMs: 7.8 },
});

export interface NormalizedBiquadCoeffs {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

export interface RibbonMicEqChain {
  readonly sampleRate: number;
  readonly hpfStage1: NormalizedBiquadCoeffs;
  readonly proximityStage2: NormalizedBiquadCoeffs;
  readonly besselRolloffStage3: NormalizedBiquadCoeffs;
  readonly stage2ProximityGainDb: number;
  readonly stage3BesselCornerHz: number;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/**
 * Raw spherical-wave proximity boost (dB) of an ideal bidirectional figure-8 velocity
 * (pressure-gradient) ribbon element at distance `distanceCm` relative to `refDistanceMeters` (0.60 m):
 *
 *   G_raw(f, r) = 10 * log10( (1 + 1 / (k * r)^2) / (1 + 1 / (k * r_ref)^2) ),  k = 2 * pi * f / c
 */
export function computeRawSphericalProximityDb(
  freqHz: number,
  distanceCm: number,
  refDistanceMeters: number = 0.60,
  speedOfSoundMps: number = CLUB_ROOM_ACOUSTICS.speedOfSoundMps,
): number {
  const r = clamp(distanceCm, 8, 200) / 100.0;
  const rRef = Math.max(0.1, refDistanceMeters);
  const k = (2 * Math.PI * Math.max(10, freqHz)) / speedOfSoundMps;
  const kr = k * r;
  const krRef = k * rRef;
  const num = 1.0 + 1.0 / (kr * kr);
  const den = 1.0 + 1.0 / (krRef * krRef);
  return 10.0 * Math.log10(num / den);
}

/**
 * Compute preamp-coupled Stage 2 peaking proximity lift (dB @ 190 Hz, Q = 0.68)
 * from `virtualMicDistanceCm` in [12, 60] cm.
 *
 * Yields +2.930 dB at 18 cm (`midnight_aside`), +0.863 dB at 35 cm (`bandstand_affirm`),
 * and 0.000 dB at the 60 cm far-field reference.
 */
export function computeRibbonProximityPeakingDb(virtualMicDistanceCm: number): number {
  const clampedCm = clamp(virtualMicDistanceCm, 12, 60);
  if (clampedCm >= 60) return 0.0;
  return 0.62 * computeRawSphericalProximityDb(185.0, clampedCm, 0.60);
}

/**
 * Design the 3-biquad Figure-8 Ribbon-Mic conditioning cascade via Robert Bristow-Johnson's
 * Audio EQ Cookbook bilinear-transform equations:
 * - Stage 1: 2nd-order Butterworth HPF (`hpfHz = 110 Hz`, `Q = 0.7071`) -> -13.44 dB @ 50 Hz
 * - Stage 2: Spherical-wave Peaking EQ (`190 Hz`, `Q = 0.68`, distance-scaled gain)
 * - Stage 3: 2nd-order Bessel LPF (`7350 Hz` for `6500 Hz` shoulder, `Q = 0.5774`) -> -3.65 dB @ 6.5 kHz
 */
export function designRibbonMicEqChain(
  config?: Partial<Pick<RibbonMixConfig, "virtualMicDistanceCm" | "hpfHz" | "rolloffCornerHz">>,
  sampleRate: number = MUSICAL_SESSION_SAMPLE_RATE,
): RibbonMicEqChain {
  const fs = Math.max(16000, sampleRate);
  const hpfHz = clamp(config?.hpfHz ?? 110, 20, 400);
  const distanceCm = clamp(config?.virtualMicDistanceCm ?? 18, 12, 60);
  const shoulderHz = clamp(config?.rolloffCornerHz ?? 6500, 2500, fs * 0.42);

  // Stage 1: 110 Hz 2nd-order Butterworth HPF (Q = 1/sqrt(2))
  const qHpf = Math.SQRT1_2;
  const w1 = (2 * Math.PI * hpfHz) / fs;
  const cos1 = Math.cos(w1);
  const alpha1 = Math.sin(w1) / (2 * qHpf);
  const a0_1 = 1.0 + alpha1;
  const hpfStage1: NormalizedBiquadCoeffs = {
    b0: ((1.0 + cos1) * 0.5) / a0_1,
    b1: -(1.0 + cos1) / a0_1,
    b2: ((1.0 + cos1) * 0.5) / a0_1,
    a1: (-2.0 * cos1) / a0_1,
    a2: (1.0 - alpha1) / a0_1,
  };

  // Stage 2: 190 Hz Peaking EQ (Q = 0.68) scaled from physical spherical-wave proximity equation
  const stage2ProximityGainDb = computeRibbonProximityPeakingDb(distanceCm);
  const aLin = Math.pow(10.0, stage2ProximityGainDb / 40.0);
  const qPeak = 0.68;
  const w2 = (2 * Math.PI * 190.0) / fs;
  const cos2 = Math.cos(w2);
  const alpha2 = Math.sin(w2) / (2 * qPeak);
  const a0_2 = 1.0 + alpha2 / aLin;
  const proximityStage2: NormalizedBiquadCoeffs = {
    b0: (1.0 + alpha2 * aLin) / a0_2,
    b1: (-2.0 * cos2) / a0_2,
    b2: (1.0 - alpha2 * aLin) / a0_2,
    a1: (-2.0 * cos2) / a0_2,
    a2: (1.0 - alpha2 / aLin) / a0_2,
  };

  // Stage 3: Maximally-flat-delay 2nd-order Bessel LPF (Q = 1/sqrt(3) = 0.5774; 7350 Hz @ 6500 Hz shoulder)
  const stage3BesselCornerHz = Math.min(fs * 0.45, shoulderHz * (7350.0 / 6500.0));
  const qBessel = 0.5774;
  const w3 = (2 * Math.PI * stage3BesselCornerHz) / fs;
  const cos3 = Math.cos(w3);
  const alpha3 = Math.sin(w3) / (2 * qBessel);
  const a0_3 = 1.0 + alpha3;
  const besselRolloffStage3: NormalizedBiquadCoeffs = {
    b0: ((1.0 - cos3) * 0.5) / a0_3,
    b1: (1.0 - cos3) / a0_3,
    b2: ((1.0 - cos3) * 0.5) / a0_3,
    a1: (-2.0 * cos3) / a0_3,
    a2: (1.0 - alpha3) / a0_3,
  };

  return {
    sampleRate: fs,
    hpfStage1,
    proximityStage2,
    besselRolloffStage3,
    stage2ProximityGainDb,
    stage3BesselCornerHz,
  };
}

/** Run a single normalized biquad filter using Direct-Form II Transposed state equations. */
export function runBiquadDf2T(
  input: Float32Array | Float64Array,
  c: NormalizedBiquadCoeffs,
): Float64Array {
  const len = input.length;
  const out = new Float64Array(len);
  let z1 = 0.0;
  let z2 = 0.0;
  for (let i = 0; i < len; i++) {
    const x = input[i];
    const y = c.b0 * x + z1;
    z1 = c.b1 * x - c.a1 * y + z2;
    z2 = c.b2 * x - c.a2 * y;
    out[i] = y;
  }
  return out;
}

/** Cascade all 3 Direct-Form II Transposed biquads of the Figure-8 Ribbon-Mic EQ chain. */
export function applyRibbonMicEq(
  input: Float32Array | Float64Array,
  config?: Partial<Pick<RibbonMixConfig, "virtualMicDistanceCm" | "hpfHz" | "rolloffCornerHz">>,
  sampleRate: number = MUSICAL_SESSION_SAMPLE_RATE,
): Float32Array {
  const chain = designRibbonMicEqChain(config, sampleRate);
  const s1 = runBiquadDf2T(input, chain.hpfStage1);
  const s2 = runBiquadDf2T(s1, chain.proximityStage2);
  const s3 = runBiquadDf2T(s2, chain.besselRolloffStage3);
  return Float32Array.from(s3);
}

function evalSingleBiquadMagSq(freqHz: number, c: NormalizedBiquadCoeffs, sampleRate: number): number {
  const w = (2 * Math.PI * freqHz) / sampleRate;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);

  const numRe = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const numIm = -(c.b1 * sin1 + c.b2 * sin2);
  const denRe = 1.0 + c.a1 * cos1 + c.a2 * cos2;
  const denIm = -(c.a1 * sin1 + c.a2 * sin2);

  const numSq = numRe * numRe + numIm * numIm;
  const denSq = Math.max(1e-18, denRe * denRe + denIm * denIm);
  return numSq / denSq;
}

/** Evaluate exact z-domain transfer magnitude (dB) of the 3-biquad Ribbon-Mic EQ chain at `freqHz`. */
export function evaluateRibbonEqMagnitudeDb(
  freqHz: number,
  chain: RibbonMicEqChain,
): number {
  const m1 = evalSingleBiquadMagSq(freqHz, chain.hpfStage1, chain.sampleRate);
  const m2 = evalSingleBiquadMagSq(freqHz, chain.proximityStage2, chain.sampleRate);
  const m3 = evalSingleBiquadMagSq(freqHz, chain.besselRolloffStage3, chain.sampleRate);
  return 10.0 * Math.log10(Math.max(1e-18, m1 * m2 * m3));
}

/**
 * Impulse-test the actual time-domain 3-biquad DF-II-T cascade at `freqHz` by filtering a
 * 4096-sample Dirac impulse `[1, 0, ...]` and evaluating its discrete Fourier transform in dB.
 */
export function measureRibbonImpulseResponseDb(
  freqHz: number,
  config?: Partial<Pick<RibbonMixConfig, "virtualMicDistanceCm" | "hpfHz" | "rolloffCornerHz">>,
  sampleRate: number = MUSICAL_SESSION_SAMPLE_RATE,
): number {
  const n = 4096;
  const impulse = new Float32Array(n);
  impulse[0] = 1.0;
  const ir = applyRibbonMicEq(impulse, config, sampleRate);

  const w = (2 * Math.PI * freqHz) / sampleRate;
  let re = 0.0;
  let im = 0.0;
  for (let i = 0; i < n; i++) {
    const v = ir[i];
    if (Math.abs(v) < 1e-15) continue;
    re += v * Math.cos(w * i);
    im -= v * Math.sin(w * i);
  }
  const magSq = Math.max(1e-18, re * re + im * im);
  return 10.0 * Math.log10(magSq);
}

// ── Polyphase Windowed-Sinc Resampling to 48 kHz ──

const HALF_BAND_2X_ODD_TAPS = (() => {
  // 32-zero-crossing Blackman-windowed half-band sinc interpolator for exact 24 kHz -> 48 kHz (2x)
  const halfPairs = 16;
  const coeffs = new Float64Array(halfPairs * 2);
  let sum = 0;
  for (let k = 0; k < halfPairs * 2; k++) {
    // Sample offsets from midpoint: -15.5, -14.5, ..., -0.5, +0.5, ..., +15.5
    const x = k - halfPairs + 0.5;
    const sinc = Math.sin(Math.PI * x) / (Math.PI * x);
    const u = (k + 0.5) / (halfPairs * 2);
    const blackman = 0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u);
    const v = sinc * blackman;
    coeffs[k] = v;
    sum += v;
  }
  for (let k = 0; k < coeffs.length; k++) coeffs[k] /= sum;
  return coeffs;
})();

/**
 * High-precision windowed-sinc resampler converting 24 kHz (Kokoro/Chatterbox), 22.05 kHz (Piper),
 * or arbitrary mono PCM rates to the 48,000 Hz jazz-session master rate.
 */
export function resampleMonoPcm(
  samples: Float32Array | Float64Array,
  srcSampleRate: number,
  dstSampleRate: number = MUSICAL_SESSION_SAMPLE_RATE,
): Float32Array {
  const srcLen = samples.length;
  if (srcLen === 0 || srcSampleRate <= 0 || dstSampleRate <= 0) {
    return new Float32Array(0);
  }
  if (srcSampleRate === dstSampleRate) {
    return Float32Array.from(samples);
  }

  // Fast exact 2x polyphase path (24,000 Hz -> 48,000 Hz)
  if (dstSampleRate === srcSampleRate * 2) {
    const out = new Float32Array(srcLen * 2);
    const halfPairs = HALF_BAND_2X_ODD_TAPS.length / 2;
    for (let i = 0; i < srcLen; i++) {
      out[i * 2] = samples[i];
      let acc = 0;
      for (let k = 0; k < HALF_BAND_2X_ODD_TAPS.length; k++) {
        const srcIdx = clamp(i - halfPairs + 1 + k, 0, srcLen - 1);
        acc += samples[srcIdx] * HALF_BAND_2X_ODD_TAPS[k];
      }
      out[i * 2 + 1] = acc;
    }
    return out;
  }

  // General windowed-sinc resampler (e.g. 22,050 Hz -> 48,000 Hz 320/147 rational ratio)
  const ratio = dstSampleRate / srcSampleRate;
  const dstLen = Math.max(1, Math.round(srcLen * ratio));
  const out = new Float32Array(dstLen);
  const cutoff = Math.min(1.0, ratio) * 0.94;
  const halfZeros = 14;
  const support = halfZeros / Math.min(1.0, ratio);

  for (let n = 0; n < dstLen; n++) {
    const srcPos = n / ratio;
    const kMin = Math.ceil(srcPos - support);
    const kMax = Math.floor(srcPos + support);
    let acc = 0.0;
    let wSum = 0.0;

    for (let k = kMin; k <= kMax; k++) {
      const dx = srcPos - k;
      const x = dx * cutoff;
      const sinc = Math.abs(x) < 1e-9 ? 1.0 : Math.sin(Math.PI * x) / (Math.PI * x);
      const normPos = 0.5 * (1.0 + dx / support);
      const win = normPos > 0 && normPos < 1
        ? 0.42 - 0.5 * Math.cos(2 * Math.PI * normPos) + 0.08 * Math.cos(4 * Math.PI * normPos)
        : 0.0;
      const w = sinc * win * cutoff;
      const clampedIdx = k < 0 ? 0 : (k >= srcLen ? srcLen - 1 : k);
      acc += samples[clampedIdx] * w;
      wSum += w;
    }

    out[n] = Math.abs(wSum) > 1e-9 ? acc / wSum : 0;
  }

  return out;
}

// ── Equal-Power Stereo Panning & 3D Club Stage Geometry ──

export interface EqualPowerPanGains {
  readonly panAngleDeg: number;
  readonly gainLeft: number;
  readonly gainRight: number;
}

/**
 * Equal-power stereo pan law over [-45, +45] degrees (`0 deg` = center `gL = gR = sqrt(0.5) = -3.01 dB`).
 * Preserves `gL^2 + gR^2 === 1.0` so BS.1770-4 stereo loudness matches mono stem loudness to 0.00 LU.
 */
export function computeEqualPowerPanGains(panAngleDeg: number): EqualPowerPanGains {
  const clamped = clamp(panAngleDeg, -45, 45);
  const theta = ((clamped + 45.0) / 90.0) * (Math.PI * 0.5);
  return {
    panAngleDeg: clamped,
    gainLeft: Math.cos(theta),
    gainRight: Math.sin(theta),
  };
}

/** Pan a mono PCM buffer onto a stereo [left, right] pair using equal-power gains. */
export function panMonoToStereoEqualPower(
  mono: Float32Array | Float64Array,
  panAngleDeg: number,
): [Float32Array, Float32Array] {
  const { gainLeft, gainRight } = computeEqualPowerPanGains(panAngleDeg);
  const len = mono.length;
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const s = mono[i];
    left[i] = s * gainLeft;
    right[i] = s * gainRight;
  }
  return [left, right];
}

/**
 * Compute geometric first-reflection side-wall pre-delay (ms) inside the 9.0 m x 11.0 m
 * wood-paneled jazz club with listener table 3.5 m off the stage lip:
 * - `(0.0 m, 1.1 m)` front vocal -> `16.1 ms`
 * - `(+0.4 m, 2.9 m)` bass bandstand -> `12.6 ms`
 * - `(-1.8 m, 2.5 m)` piano bench -> `9.1 ms`
 * - `(+1.9 m, 3.6 m)` back-right drums -> `7.8 ms`
 */
export function computeClubStagePreDelayMs(
  xMeters: number,
  stageDepthMeters: number,
): number {
  const halfWidth = CLUB_ROOM_ACOUSTICS.widthMeters * 0.5; // 4.5 m
  const x = clamp(xMeters, -halfWidth + 0.3, halfWidth - 0.3);
  const depth = clamp(stageDepthMeters, 0.0, 7.0);
  const dy = depth + CLUB_ROOM_ACOUSTICS.listenerOffsetMeters;

  const nearestWallX = x >= 0 ? halfWidth : -halfWidth;
  const imageX = 2.0 * nearestWallX - x;

  const dDirect = Math.hypot(x, dy);
  const dReflected = Math.hypot(imageX, dy);
  const preDelayMs = ((dReflected - dDirect) / CLUB_ROOM_ACOUSTICS.speedOfSoundMps) * 1000.0;
  return Math.round(Math.max(0.5, preDelayMs) * 10) / 10;
}

/**
 * Shared small-club stereo Schroeder/comb-allpass reverb send processor
 * (`RT60 = 0.72 s`, geometric pre-delay, `180 Hz` return HPF so bass tails stay tight).
 */
export function renderSharedClubReverbStereo(
  dryStereo: readonly [Float32Array, Float32Array],
  options: {
    readonly preDelayMs: number;
    readonly roomSendDb: number;
    readonly rt60Sec?: number;
    readonly sampleRate?: number;
    readonly wetReturnTrimDb?: number;
  },
): [Float32Array, Float32Array] {
  const sampleRate = options.sampleRate ?? MUSICAL_SESSION_SAMPLE_RATE;
  const len = dryStereo[0].length;
  const rt60 = clamp(options.rt60Sec ?? CLUB_ROOM_ACOUSTICS.rt60Sec, 0.2, 2.5);
  const sendGain = Math.pow(10, clamp(options.roomSendDb, -60, 0) / 20);
  const wetTrim = Math.pow(10, clamp(options.wetReturnTrimDb ?? -14.0, -40, 0) / 20);
  const preDelaySamples = Math.max(1, Math.round((Math.max(0, options.preDelayMs) / 1000) * sampleRate));

  // Mono-summed pre-delayed send with stereo decorrelated feedback combs
  const delayed = new Float64Array(len);
  for (let i = preDelaySamples; i < len; i++) {
    const srcIdx = i - preDelaySamples;
    delayed[i] = 0.5 * (dryStereo[0][srcIdx] + dryStereo[1][srcIdx]) * sendGain;
  }

  // 180 Hz Butterworth return HPF so upright bass band (41–110 Hz) stays tight
  const wHp = (2 * Math.PI * CLUB_ROOM_ACOUSTICS.reverbReturnHpfHz) / sampleRate;
  const cosHp = Math.cos(wHp);
  const alphaHp = Math.sin(wHp) / (2 * Math.SQRT1_2);
  const a0Hp = 1 + alphaHp;
  const hpf: NormalizedBiquadCoeffs = {
    b0: ((1 + cosHp) * 0.5) / a0Hp,
    b1: -(1 + cosHp) / a0Hp,
    b2: ((1 + cosHp) * 0.5) / a0Hp,
    a1: (-2 * cosHp) / a0Hp,
    a2: (1 - alphaHp) / a0Hp,
  };
  const hpInput = runBiquadDf2T(delayed, hpf);

  const combDelaysL = [1423, 1657, 1879, 2111].map((d) => Math.max(16, Math.round((d * sampleRate) / 48000)));
  const combDelaysR = [1459, 1693, 1913, 2143].map((d) => Math.max(16, Math.round((d * sampleRate) / 48000)));

  const runCombs = (delays: readonly number[]): Float64Array => {
    const acc = new Float64Array(len);
    for (const delay of delays) {
      const buf = new Float64Array(delay);
      const g = Math.pow(10, (-3.0 * delay) / (rt60 * sampleRate));
      let lpState = 0;
      let ptr = 0;
      for (let i = 0; i < len; i++) {
        const rd = buf[ptr];
        // Gentle high-frequency wood absorption damping in feedback loop
        lpState = 0.72 * rd + 0.28 * lpState;
        buf[ptr] = hpInput[i] + lpState * g;
        acc[i] += rd * 0.25;
        ptr++;
        if (ptr >= delay) ptr = 0;
      }
    }
    return acc;
  };

  const wetL = runCombs(combDelaysL);
  const wetR = runCombs(combDelaysR);

  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    outL[i] = clamp(dryStereo[0][i] + wetL[i] * wetTrim, -0.98, 0.98);
    outR[i] = clamp(dryStereo[1][i] + wetR[i] * wetTrim, -0.98, 0.98);
  }
  return [outL, outR];
}

// ── Full 4-Pillar Stem Conditioner & Dry / Ribbon-Dry / Receipt Exporter ──

export interface ConditionMusicalStemInput {
  readonly rawWav: Buffer;
  readonly directive: MusicalVoiceDirective;
  readonly voiceUsed: string;
  readonly language?: string;
  readonly gender?: "male" | "female";
  readonly candidateSlots?: ReadonlyArray<RestSlotSpec>;
  readonly soloistNotes?: ReadonlyArray<SoloistNoteInterval>;
  readonly timelineDurationMs?: number;
  /** Sandboxed directory for `<cueId>.dry.wav`, `<cueId>.ribbon-dry.wav`, `<cueId>.receipt.json`. */
  readonly outputDir?: string;
  /** Emit equal-power stereo for `ribbonDryWav` (default: false -> mono WAV compatible with concatWavFiles). */
  readonly stereoOutput?: boolean;
  /** Output bit depth for exported stems (default: 24 when exporting dry stems, 16 otherwise). */
  readonly bitsPerSample?: 16 | 24;
  readonly prevTargetMidi?: number;
  readonly prevPrevTargetMidi?: number;
}

export interface ConditionedMusicalStemResult {
  /** 48 kHz post-TD-PSOLA, pre-EQ dry stem normalized to -18.0 LUFS (-1.0 dBTP ceiling). */
  readonly dryWav: Buffer;
  /** 48 kHz post-3-biquad Ribbon-Mic EQ stem normalized to archetype target LUFS. */
  readonly ribbonDryWav: Buffer;
  /** 48 kHz equal-power panned stereo stem ready for trio summing & shared room reverb. */
  readonly stereoPannedWav: Buffer;
  readonly stereoChannels: readonly [Float32Array, Float32Array];
  readonly receipt: MusicalCueReceipt;
}

function sanitizeCueId(raw?: string): string {
  if (raw && raw.trim()) {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    if (cleaned.length > 0) return cleaned;
  }
  return `musical_cue_${randomUUID().slice(0, 8)}`;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Execute the complete post-synthesis 48 kHz DSP conditioning pipeline:
 * 1. Polyphase sinc upsample to 48,000 Hz
 * 2. YIN voiced median F0 tracking + chord-scale target selection + TD-PSOLA formant-preserving pitch shift
 * 3. 4-step Acoustic P-Center pre-roll estimation (with Japanese <= 25 ms moraic cap) & Void-MLU pocket placement
 * 4. Dry stem (-18.0 LUFS active-speech gated) + 3-biquad Ribbon-Mic EQ stem (archetype target LUFS, -1.0 dBTP)
 * 5. Equal-power stereo panning, geometric club pre-delay metadata, SHA-256 hashing, and optional sandboxed export.
 */
export async function conditionMusicalStem(
  input: ConditionMusicalStemInput,
): Promise<ConditionedMusicalStemResult> {
  const valid = validateMusicalVoiceDirective(input.directive);
  const profile = JAZZ_ARCHETYPE_PROFILES[valid.archetype];
  const mix = resolveRibbonMixConfig(valid.archetype, valid.mix);
  const cueId = sanitizeCueId(valid.cueId);
  const sessionSeed = valid.sessionSeed ?? DEFAULT_MUSICAL_SESSION_SEED;

  const parsed = parsePcmWavBuffer(input.rawWav);
  if (!parsed || (parsed.channelData[0]?.length ?? 0) === 0) {
    throw new Error("conditionMusicalStem requires a non-empty valid PCM WAV buffer");
  }

  // Downmix input to mono if stereo, then upsample to 48,000 Hz session rate
  const srcFrames = parsed.channelData[0].length;
  const srcMono = new Float64Array(srcFrames);
  for (let i = 0; i < srcFrames; i++) {
    let s = 0;
    for (let ch = 0; ch < parsed.channels; ch++) s += parsed.channelData[ch][i];
    srcMono[i] = s / parsed.channels;
  }
  const pcm48k = resampleMonoPcm(srcMono, parsed.sampleRate, MUSICAL_SESSION_SAMPLE_RATE);

  // Pillar 2: YIN voiced median F0 + chord-scale target + TD-PSOLA pitch centering
  const f0Track = trackVoicedMedianF0(pcm48k, MUSICAL_SESSION_SAMPLE_RATE, {
    voiceId: input.voiceUsed,
    gender: input.gender,
  });

  const pitchPlan = computePitchCenteringPlan({
    voicedMedianHz: f0Track.voicedMedianHz,
    archetype: valid.archetype,
    harmony: valid.harmony,
    config: valid.pitchCentering,
    voiceId: input.voiceUsed,
    language: input.language,
    prevTargetMidi: input.prevTargetMidi,
    prevPrevTargetMidi: input.prevPrevTargetMidi,
  });

  const pitchCentered48k =
    pitchPlan.enabled && Math.abs(pitchPlan.appliedShiftSemitones) >= 1e-3
      ? tdPsolaPitchShift(pcm48k, MUSICAL_SESSION_SAMPLE_RATE, pitchPlan.appliedShiftSemitones, {
          voiceId: input.voiceUsed,
          gender: input.gender,
        })
      : pcm48k;

  // Pillar 1: 4-step Acoustic P-Center Pre-Roll & Void-MLU Pocket Scheduling
  const pCenterEst = estimateAcousticPCenter(pitchCentered48k, MUSICAL_SESSION_SAMPLE_RATE, {
    voiceId: input.voiceUsed,
    language: input.language,
  });

  // Use leading-silence-trimmed PCM when scheduling into a rest slot so wavStartTimeMs = anchor - preRollMs
  const activeStem48k = pCenterEst.trimmedSamples.length > 0 ? pCenterEst.trimmedSamples : pitchCentered48k;
  const wavSampleCount48k = activeStem48k.length;
  const wavDurationMs = Math.round((wavSampleCount48k / MUSICAL_SESSION_SAMPLE_RATE) * 1000 * 100) / 100;

  const pocketTiming = computeSwungPocketTiming(valid.pocket, valid.archetype, profile.kArch);
  let extractedSlots: ReadonlyArray<RestSlotSpec> | undefined = input.candidateSlots;
  if (!extractedSlots && input.soloistNotes && input.timelineDurationMs) {
    extractedSlots = extractVoidMluRestSlots(input.soloistNotes, input.timelineDurationMs, {
      archetype: valid.archetype,
      bpm: valid.pocket.bpm,
      timeSignature: valid.pocket.timeSignature,
    });
  }

  const scheduled = schedulePocketSlot({
    pocket: valid.pocket,
    archetype: valid.archetype,
    wavDurationMs,
    preRollMs: pCenterEst.preRollMs,
    candidateSlots: extractedSlots,
    sampleRate: MUSICAL_SESSION_SAMPLE_RATE,
  });

  const defaultSubdiv = profile.preferredSubdivisions4_4[0] ?? 0;
  const fallbackAnchorMs = Math.max(
    pCenterEst.preRollMs,
    defaultSubdiv * pocketTiming.eighthIoiMs +
      (defaultSubdiv % 2 === 0 ? pocketTiming.dtDownMs : pocketTiming.dtOffbeatMs),
  );
  const anchorTimeMs = scheduled ? scheduled.anchorTimeMs : Math.round(fallbackAnchorMs * 100) / 100;
  const wavStartTimeMs = scheduled
    ? scheduled.wavStartTimeMs
    : Math.round(Math.max(0, anchorTimeMs - pCenterEst.preRollMs) * 100) / 100;
  const wavStartSample48k = scheduled
    ? scheduled.wavStartSample48k
    : Math.round((wavStartTimeMs / 1000) * MUSICAL_SESSION_SAMPLE_RATE);

  // Pillar 4a: Dry stem (-18.0 LUFS active-speech gated, -1.0 dBTP ceiling)
  const dryNorm = normalizeMonoPcmActiveSpeech(activeStem48k, MUSICAL_SESSION_SAMPLE_RATE, {
    targetLufs: DEFAULT_SPEECH_LUFS,
    truePeakCeilingDbtp: DEFAULT_TRUE_PEAK_DBFS,
  });

  // Pillar 4b: 3-biquad Figure-8 Ribbon-Mic EQ + archetype target LUFS staging
  const ribbonFiltered = mix.enabled
    ? applyRibbonMicEq(activeStem48k, mix, MUSICAL_SESSION_SAMPLE_RATE)
    : activeStem48k;

  const ribbonNorm = normalizeMonoPcmActiveSpeech(ribbonFiltered, MUSICAL_SESSION_SAMPLE_RATE, {
    targetLufs: mix.targetLufs,
    truePeakCeilingDbtp: mix.truePeakCeilingDbtp,
  });

  const panGains = computeEqualPowerPanGains(mix.panAngleDeg);
  const stereoChannels = panMonoToStereoEqualPower(ribbonNorm.samples, mix.panAngleDeg);
  const stereoStats = measureChannelsLoudness(stereoChannels, MUSICAL_SESSION_SAMPLE_RATE, {
    activeSpeechGate: true,
    includeTruePeak: true,
  });

  const exportBits: 16 | 24 = input.bitsPerSample ?? (mix.exportDryStem ? 24 : 16);
  const dryWav = encodePcmWavBuffer([dryNorm.samples], MUSICAL_SESSION_SAMPLE_RATE, exportBits);
  const stereoPannedWav = encodePcmWavBuffer(stereoChannels, MUSICAL_SESSION_SAMPLE_RATE, exportBits);
  const ribbonDryWav = input.stereoOutput
    ? stereoPannedWav
    : encodePcmWavBuffer([ribbonNorm.samples], MUSICAL_SESSION_SAMPLE_RATE, exportBits);

  const stageX = profile.stagePositionMeters[0];
  const stageDepth = mix.stageDepthMeters;
  const preDelayMs = computeClubStagePreDelayMs(stageX, stageDepth);

  const drySha256 = sha256Hex(dryWav);
  const ribbonSha256 = sha256Hex(ribbonDryWav);

  let artifacts:
    | {
        readonly dryWavPath: string;
        readonly ribbonDryWavPath: string;
        readonly receiptJsonPath: string;
      }
    | undefined;

  if (mix.exportDryStem && input.outputDir) {
    await mkdir(input.outputDir, { recursive: true, mode: 0o700 });
    const dryWavPath = join(input.outputDir, `${cueId}.dry.wav`);
    const ribbonDryWavPath = join(input.outputDir, `${cueId}.ribbon-dry.wav`);
    const receiptJsonPath = join(input.outputDir, `${cueId}.receipt.json`);
    artifacts = { dryWavPath, ribbonDryWavPath, receiptJsonPath };
  }

  const receipt: MusicalCueReceipt = {
    schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
    cueId,
    sessionSeed,
    archetype: valid.archetype,
    voiceUsed: input.voiceUsed,
    sampleRate: MUSICAL_SESSION_SAMPLE_RATE,
    anchorTimeMs,
    wavStartTimeMs,
    wavStartSample48k,
    wavDurationMs,
    wavSampleCount48k,
    pCenter: {
      onsetMs: pCenterEst.tOnsetMs,
      pCenterMs: pCenterEst.tPCenterMs,
      preRollMs: pCenterEst.preRollMs,
      moraicCapped: pCenterEst.moraicCapped,
    },
    pocket: {
      bpm: pocketTiming.bpm,
      srGrid: Math.round(pocketTiming.srGrid * 1000) / 1000,
      dtOffbeatMs: Math.round(pocketTiming.dtOffbeatMs * 100) / 100,
      dtDownMs: Math.round(pocketTiming.dtDownMs * 100) / 100,
      effectiveBur: Math.round(pocketTiming.effectiveBur * 1000) / 1000,
      barNumber: scheduled ? scheduled.barNumber : 1,
      subdivision8th: scheduled ? scheduled.subdivision8th : defaultSubdiv,
      ...(scheduled
        ? {
            slotId: scheduled.slotId,
            preClearanceMs: scheduled.preClearanceMs,
            postClearanceMs: scheduled.postClearanceMs,
          }
        : {}),
    },
    pitch: {
      enabled: pitchPlan.enabled,
      voicedMedianHz: pitchPlan.voicedMedianHz,
      ...(pitchPlan.target
        ? {
            targetMidi: pitchPlan.target.targetMidi,
            targetHz: pitchPlan.target.targetHz,
            targetDegree: pitchPlan.target.role,
          }
        : {}),
      appliedShiftSemitones: pitchPlan.appliedShiftSemitones,
      pullStrengthEta: pitchPlan.pullStrengthEta,
      tonalProtected: pitchPlan.tonalProtected,
    },
    loudness: {
      dryLufs: dryNorm.statsAfter.integratedLufs,
      dryTruePeakDbtp: dryNorm.statsAfter.truePeakDbtp ?? dryNorm.statsAfter.peakDbfs,
      ribbonLufs: input.stereoOutput
        ? stereoStats.integratedLufs
        : ribbonNorm.statsAfter.integratedLufs,
      ribbonTruePeakDbtp: input.stereoOutput
        ? (stereoStats.truePeakDbtp ?? stereoStats.peakDbfs)
        : (ribbonNorm.statsAfter.truePeakDbtp ?? ribbonNorm.statsAfter.peakDbfs),
      targetLufs: mix.targetLufs,
      truePeakCeilingDbtp: mix.truePeakCeilingDbtp,
      activeSpeechGated: Boolean(ribbonNorm.statsAfter.activeSpeechGated),
    },
    stage: {
      virtualMicDistanceCm: mix.virtualMicDistanceCm,
      panAngleDeg: panGains.panAngleDeg,
      gainLeft: Math.round(panGains.gainLeft * 100000) / 100000,
      gainRight: Math.round(panGains.gainRight * 100000) / 100000,
      stagePositionMeters: profile.stagePositionMeters,
      stageDepthMeters: stageDepth,
      preDelayMs,
      roomSendDb: mix.roomSendDb,
      clubRt60Sec: CLUB_ROOM_ACOUSTICS.rt60Sec,
      pianoCompDuckDb: profile.pianoCompDuckDb,
    },
    hashes: {
      drySha256,
      ribbonSha256,
    },
    ...(artifacts ? { artifacts } : {}),
  };

  if (artifacts) {
    await writeFile(artifacts.dryWavPath, dryWav, { mode: 0o600 });
    await writeFile(artifacts.ribbonDryWavPath, ribbonDryWav, { mode: 0o600 });
    await writeFile(artifacts.receiptJsonPath, JSON.stringify(receipt, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  return {
    dryWav,
    ribbonDryWav,
    stereoPannedWav,
    stereoChannels,
    receipt,
  };
}
