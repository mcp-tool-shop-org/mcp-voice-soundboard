/**
 * Pillar 1 — Swung-Pocket Microtiming, 4-Step Acoustic P-Center Pre-Roll Estimator,
 * Björklund Euclidean Groove Filters, and Void-MLU Rest-Slot Scheduler.
 *
 * Pure TypeScript, zero external dependencies.
 */

import type {
  JazzVocalArchetype,
  PocketGridContext,
  RestSlotSpec,
} from "./musical-types.js";

/** Archetype lay-back multipliers on KTH tempo-proportional soloist downbeat delay. */
export const ARCHETYPE_K_ARCH: Readonly<Record<JazzVocalArchetype, number>> = Object.freeze({
  midnight_aside: 1.48,
  bandstand_breath: 1.16,
  beat_poet: 0.95,
  bandstand_affirm: 0.42,
});

/** Minimum raw Void-MLU rest gap span (ms) required per archetype. */
export const ARCHETYPE_MIN_VOID_GAP_MS: Readonly<Record<JazzVocalArchetype, number>> = Object.freeze({
  bandstand_affirm: 450,
  bandstand_breath: 450,
  midnight_aside: 950,
  beat_poet: 1500,
});

/** Preferred 8th-note subdivisions (0..7) in 4/4 per archetype (priority-ordered). */
export const ARCHETYPE_PREFERRED_SUBDIVISIONS_4_4: Readonly<
  Record<JazzVocalArchetype, ReadonlyArray<number>>
> = Object.freeze({
  midnight_aside: [2, 4, 0, 3],
  bandstand_affirm: [6, 7, 3],
  bandstand_breath: [2, 4, 5],
  beat_poet: [7, 3, 0, 4],
});

/** Preferred 8th-note subdivisions (0..5) in 3/4 jazz waltz per archetype. */
export const ARCHETYPE_PREFERRED_SUBDIVISIONS_3_4: Readonly<
  Record<JazzVocalArchetype, ReadonlyArray<number>>
> = Object.freeze({
  midnight_aside: [2, 4, 0, 3],
  bandstand_affirm: [4, 5, 3],
  bandstand_breath: [2, 4, 3],
  beat_poet: [5, 3, 0, 2],
});

/** Default soloist decay pre-guard (ms) before a scheduled vocal WAV may start. */
export const DEFAULT_VOID_PRE_GUARD_MS = 150 as const;

/** Default soloist pickup post-guard (ms) after a scheduled vocal WAV ends. */
export const DEFAULT_VOID_POST_GUARD_MS = 250 as const;

/** Mora-timed Japanese (jf_* and jm_*) maximum P-center pre-roll safety cap in ms. */
export const JAPANESE_MORAIC_MAX_PREROLL_MS = 25 as const;

/** Björklund E(5,16) rotated to its 3rd onset: bossa nova clave [3, 3, 4, 3, 3]. */
export const BOSSA_CLAVE_E5_16: ReadonlyArray<0 | 1> = Object.freeze([
  1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0,
]);

/** Björklund E(3,8): Afro-Cuban tresillo [3, 3, 2]. */
export const TRESILLO_E3_8: ReadonlyArray<0 | 1> = Object.freeze([
  1, 0, 0, 1, 0, 0, 1, 0,
]);

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/**
 * Generate a maximally even Euclidean rhythm bitmask E(pulses, steps) via E. Björklund's
 * algorithm, optionally rotated so the `rotateToOnsetIndex`-th onset (0-indexed) lands on step 0.
 *
 * Examples:
 * - `bjorklundEuclidean(5, 16, 2)` -> `[1,0,0,1,0,0,1,0,0,0,1,0,0,1,0,0]` (bossa clave, 3rd onset)
 * - `bjorklundEuclidean(3, 8, 0)`  -> `[1,0,0,1,0,0,1,0]` (tresillo)
 */
export function bjorklundEuclidean(
  pulses: number,
  steps: number,
  rotateToOnsetIndex: number = 0,
): Array<0 | 1> {
  const n = Math.max(1, Math.floor(steps));
  const k = Math.max(0, Math.min(n, Math.floor(pulses)));
  if (k === 0) return Array.from({ length: n }, () => 0 as const);
  if (k === n) return Array.from({ length: n }, () => 1 as const);

  let groups: Array<Array<0 | 1>> = [];
  for (let i = 0; i < k; i++) groups.push([1]);
  for (let i = 0; i < n - k; i++) groups.push([0]);

  let headCount = k;
  while (groups.length - headCount > 1) {
    const remainderCount = groups.length - headCount;
    const pairCount = Math.min(headCount, remainderCount);
    const next: Array<Array<0 | 1>> = [];
    for (let i = 0; i < pairCount; i++) {
      next.push([...groups[i], ...groups[headCount + i]]);
    }
    for (let i = pairCount; i < headCount; i++) {
      next.push(groups[i]);
    }
    for (let i = headCount + pairCount; i < groups.length; i++) {
      next.push(groups[i]);
    }
    groups = next;
    headCount = pairCount;
  }

  const flat = groups.flat();
  if (rotateToOnsetIndex <= 0) return flat;

  const onsetPositions: number[] = [];
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === 1) onsetPositions.push(i);
  }
  const rotIdx = onsetPositions[rotateToOnsetIndex % onsetPositions.length] ?? 0;
  return [...flat.slice(rotIdx), ...flat.slice(0, rotIdx)];
}

export interface SwungPocketTiming {
  readonly bpm: number;
  readonly quarterIoiMs: number;
  readonly eighthIoiMs: number;
  readonly sixteenthIoiMs: number;
  /** KTH ride-cymbal grid swing ratio: max(1.0, -0.01 * bpm + 4.1019). */
  readonly srGrid: number;
  /** Swung offbeat shift (ms) from nominal 8th midpoint. */
  readonly dtOffbeatMs: number;
  /** KTH baseline soloist downbeat delay (ms) at kArch = 1.0. */
  readonly kthBaselineDownbeatDelayMs: number;
  /** Archetype-scaled downbeat pocket lag (ms), optionally clamped to prevent inverted BUR. */
  readonly dtDownMs: number;
  /** Effective soloist beat-upbeat ratio incorporating downbeat delay and offbeat shift. */
  readonly effectiveBur: number;
}

/**
 * Compute KTH dual-plane swung-pocket timing parameters for a given PocketGridContext
 * and JazzVocalArchetype (Friberg, Gulz & Wettebrandt, 2023; Corcoran & Frieler, 2021).
 */
export function computeSwungPocketTiming(
  pocket: PocketGridContext,
  archetype: JazzVocalArchetype,
  kArchOverride?: number,
): SwungPocketTiming {
  const bpm = clamp(pocket.bpm, 40, 320);
  const kSwing = clamp(pocket.kSwing, 0, 1);
  const quarterIoiMs = 60000 / bpm;
  const eighthIoiMs = 30000 / bpm;
  const sixteenthIoiMs = 15000 / bpm;

  const srGrid = Math.max(1.0, -0.01 * bpm + 4.1019);
  const dtOffbeatMs = kSwing * eighthIoiMs * ((srGrid - 1.0) / (srGrid + 1.0));
  const kthBaselineDownbeatDelayMs = Math.max(0.0, -0.0536 * bpm + 23.3);
  const kArch = kArchOverride ?? ARCHETYPE_K_ARCH[archetype];

  const rawDownMs = pocket.downbeatLagOverrideMs !== undefined
    ? Math.max(0.0, pocket.downbeatLagOverrideMs)
    : kArch * kthBaselineDownbeatDelayMs;

  const dtDownMs = pocket.clampNonInvertedBur && kSwing > 0
    ? Math.min(rawDownMs, dtOffbeatMs)
    : rawDownMs;

  const downbeatSpan = eighthIoiMs + dtOffbeatMs - dtDownMs;
  const upbeatSpan = eighthIoiMs - dtOffbeatMs + dtDownMs;
  const effectiveBur = upbeatSpan > 1e-6 ? downbeatSpan / upbeatSpan : srGrid;

  return {
    bpm,
    quarterIoiMs,
    eighthIoiMs,
    sixteenthIoiMs,
    srGrid,
    dtOffbeatMs,
    kthBaselineDownbeatDelayMs,
    dtDownMs,
    effectiveBur,
  };
}

export function isJapaneseMoraicVoice(voiceId?: string, language?: string): boolean {
  if (language && language.trim().toLowerCase().startsWith("ja")) {
    return true;
  }
  if (!voiceId) return false;
  const norm = voiceId.trim().toLowerCase();
  return norm.startsWith("jf_") || norm.startsWith("jm_") || norm.startsWith("ja_") || norm.startsWith("ja-");
}

export interface PCenterEstimatorOptions {
  readonly voiceId?: string;
  readonly language?: string;
  /** Maximum pre-roll cap in ms for non-Japanese voices (default: 250 ms). */
  readonly maxPreRollMs?: number;
}

export interface PCenterEstimate {
  /** Sample index of detected -32 dB broadband acoustic onset. */
  readonly onsetSample: number;
  /** Broadband acoustic onset time from buffer start in ms. */
  readonly tOnsetMs: number;
  /** Perceptual vowel-rise center time from buffer start in ms. */
  readonly tPCenterMs: number;
  /** Pre-roll offset `tPCenterMs - tOnsetMs` applied to the silence-trimmed WAV buffer (ms). */
  readonly preRollMs: number;
  /** True when Japanese moraic cap (<= 25 ms) clamped a larger raw pre-roll. */
  readonly moraicCapped: boolean;
  /** View/slice of the input PCM starting at `onsetSample`. */
  readonly trimmedSamples: Float32Array;
}

interface SimpleBiquad {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

function designButterworthBandpass(
  fLowHz: number,
  fHighHz: number,
  sampleRate: number,
): SimpleBiquad {
  const f0 = Math.sqrt(fLowHz * fHighHz);
  const q = f0 / Math.max(1, fHighHz - fLowHz);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b1: 0,
    b2: -alpha / a0,
    a1: (-2 * Math.cos(w0)) / a0,
    a2: (1 - alpha) / a0,
  };
}

function runBiquadForward(samples: Float64Array, c: SimpleBiquad): Float64Array {
  const out = new Float64Array(samples.length);
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = c.b0 * x + z1;
    z1 = c.b1 * x - c.a1 * y + z2;
    z2 = c.b2 * x - c.a2 * y;
    out[i] = y;
  }
  return out;
}

/** Zero-phase forward-backward (`filtfilt`) biquad filter with zero group delay. */
function runZeroPhaseBiquad(samples: Float64Array, c: SimpleBiquad): Float64Array {
  if (samples.length === 0) return samples;
  const fwd = runBiquadForward(samples, c);
  const rev = new Float64Array(fwd.length);
  for (let i = 0; i < fwd.length; i++) {
    rev[i] = fwd[fwd.length - 1 - i];
  }
  const bwd = runBiquadForward(rev, c);
  const out = new Float64Array(bwd.length);
  for (let i = 0; i < bwd.length; i++) {
    out[i] = bwd[bwd.length - 1 - i];
  }
  return out;
}

/**
 * Zero-dependency 4-Step Acoustic P-Center Pre-Roll Estimator.
 *
 * 1. Leading-silence trim at -32 dB relative to peak 40 ms broadband frame energy,
 *    followed by zero-phase 2nd-order Butterworth vowel-band filtering (300–1200 Hz).
 * 2. 40 ms sliding vowel-band energy & broadband zero-crossing rate (ZCR) at 1 ms hop,
 *    smoothed with a 6-point (6 ms) moving-average filter.
 * 3. Fricative-masked positive first difference suppressing /s/, /ʃ/, /f/, and aspiration turbulence.
 * 4. First-syllable vowel-rise peak selection accounting for the 40 ms window midpoint,
 *    with Japanese (jf_* and jm_*) moraic safety cap (preRollMs <= 25 ms).
 */
export function estimateAcousticPCenter(
  input: Float32Array | Float64Array,
  sampleRate: number = 48000,
  options?: PCenterEstimatorOptions,
): PCenterEstimate {
  const totalLen = input.length;
  const asFloat32 = input instanceof Float32Array ? input : Float32Array.from(input);
  if (totalLen === 0 || sampleRate <= 0) {
    return {
      onsetSample: 0,
      tOnsetMs: 0,
      tPCenterMs: 0,
      preRollMs: 0,
      moraicCapped: false,
      trimmedSamples: asFloat32,
    };
  }

  const winSamples = Math.max(4, Math.round(0.040 * sampleRate)); // 40 ms (1920 @ 48 kHz)
  const halfWin = Math.floor(winSamples / 2);                     // 20 ms midpoint offset
  const hopSamples = Math.max(1, Math.round(0.001 * sampleRate)); // 1 ms (48 @ 48 kHz)

  // Prefix sum of broadband squared samples for O(1) 40 ms and 1 ms frame energies
  const prefixBroadSq = new Float64Array(totalLen + 1);
  for (let i = 0; i < totalLen; i++) {
    const s = input[i];
    prefixBroadSq[i + 1] = prefixBroadSq[i] + s * s;
  }

  let peak40MsEnergy = 0;
  if (totalLen <= winSamples) {
    peak40MsEnergy = prefixBroadSq[totalLen] / totalLen;
  } else {
    for (let start = 0; start + winSamples <= totalLen; start += hopSamples) {
      const e = (prefixBroadSq[start + winSamples] - prefixBroadSq[start]) / winSamples;
      if (e > peak40MsEnergy) peak40MsEnergy = e;
    }
  }

  if (peak40MsEnergy <= 1e-12) {
    return {
      onsetSample: 0,
      tOnsetMs: 0,
      tPCenterMs: 0,
      preRollMs: 0,
      moraicCapped: false,
      trimmedSamples: asFloat32,
    };
  }

  // Step 1a: -32 dB broadband onset detection at 1 ms hop resolution
  const onsetThreshold = peak40MsEnergy * Math.pow(10, -32 / 10);
  let onsetSample = 0;
  for (let start = 0; start < totalLen; start += hopSamples) {
    const end = Math.min(totalLen, start + hopSamples);
    const hopEnergy = (prefixBroadSq[end] - prefixBroadSq[start]) / Math.max(1, end - start);
    if (hopEnergy >= onsetThreshold) {
      onsetSample = start;
      break;
    }
  }

  const tOnsetMs = (onsetSample / sampleRate) * 1000;
  const trimmedSamples = asFloat32.subarray(onsetSample);
  const trimmedLen = trimmedSamples.length;
  if (trimmedLen < hopSamples * 2) {
    return {
      onsetSample,
      tOnsetMs,
      tPCenterMs: tOnsetMs,
      preRollMs: 0,
      moraicCapped: false,
      trimmedSamples,
    };
  }

  // Step 1b: Pass initial 350 ms (+ 20 ms lookahead for centered 40 ms window) through
  // zero-phase 2nd-order Butterworth 300–1200 Hz vowel-band filter
  const maxScanMs = 350;
  const analysisSamplesCount = Math.min(
    trimmedLen,
    Math.round(((maxScanMs + 25) / 1000) * sampleRate),
  );
  const rawSlice = new Float64Array(analysisSamplesCount);
  for (let i = 0; i < analysisSamplesCount; i++) {
    rawSlice[i] = trimmedSamples[i];
  }
  const bpf = designButterworthBandpass(300, 1200, sampleRate);
  const vowelBand = runZeroPhaseBiquad(rawSlice, bpf);

  // Pad by halfWin (20 ms) of leading zeros before `onsetSample` so frame `m` evaluates
  // the 40 ms window centered at `m * hopSamples` (directly accounting for the 40 ms midpoint).
  const paddedLen = halfWin + analysisSamplesCount + halfWin;
  const paddedVowelSq = new Float64Array(paddedLen + 1);
  const paddedCross = new Int32Array(paddedLen + 1);
  let prevSample = 0;
  for (let i = 0; i < paddedLen; i++) {
    const srcIdx = i - halfWin;
    const broadVal = srcIdx >= 0 && srcIdx < analysisSamplesCount ? rawSlice[srcIdx] : 0;
    const vowelVal = srcIdx >= 0 && srcIdx < analysisSamplesCount ? vowelBand[srcIdx] : 0;
    paddedVowelSq[i + 1] = paddedVowelSq[i] + vowelVal * vowelVal;
    const cross = i > 0 && (broadVal >= 0) !== (prevSample >= 0) && (Math.abs(broadVal) > 1e-6 || Math.abs(prevSample) > 1e-6)
      ? 1
      : 0;
    paddedCross[i + 1] = paddedCross[i] + cross;
    prevSample = broadVal;
  }

  // Step 2: 40 ms sliding vowel-band energy & broadband ZCR at 1 ms hop
  const maxHopFrames = Math.min(
    maxScanMs,
    Math.max(1, Math.floor(analysisSamplesCount / hopSamples)),
  );
  const vowelEnergy = new Float64Array(maxHopFrames);
  const broadbandZcr = new Float64Array(maxHopFrames);

  for (let m = 0; m < maxHopFrames; m++) {
    // Window centered at `halfWin + m * hopSamples` -> [m * hopSamples, m * hopSamples + winSamples) in padded coords
    const start = m * hopSamples;
    const end = Math.min(paddedLen, start + winSamples);
    const span = Math.max(1, end - start);
    vowelEnergy[m] = (paddedVowelSq[end] - paddedVowelSq[start]) / span;
    broadbandZcr[m] = ((paddedCross[end] - paddedCross[start + 1]) / Math.max(1, span - 1)) * sampleRate;
  }

  // 6-point (6 ms) centered moving-average smoothing on E_vowel
  const smoothEnergy = new Float64Array(maxHopFrames);
  for (let m = 0; m < maxHopFrames; m++) {
    const kStart = Math.max(0, m - 2);
    const kEnd = Math.min(maxHopFrames - 1, m + 3);
    let sum = 0;
    for (let k = kStart; k <= kEnd; k++) sum += vowelEnergy[k];
    smoothEnergy[m] = sum / (kEnd - kStart + 1);
  }

  // Step 3: Fricative-masked positive first difference
  const maskedDiff = new Float64Array(maxHopFrames);
  let globalPeakScore = 0;
  for (let m = 1; m < maxHopFrames; m++) {
    const dE = Math.max(0, smoothEnergy[m] - smoothEnergy[m - 1]);
    // 4th-order ZCR suppression mask centered at 3200 crossings/sec
    const zcrRatio = broadbandZcr[m] / 3200.0;
    const fricMask = 1.0 / (1.0 + zcrRatio * zcrRatio * zcrRatio * zcrRatio);
    const score = dE * fricMask;
    maskedDiff[m] = score;
    if (score > globalPeakScore) {
      globalPeakScore = score;
    }
  }

  // Step 4: Locate first-syllable vowel-rise peak m*
  let bestM = 0;
  if (globalPeakScore > 0) {
    const enterLobeThreshold = globalPeakScore * 0.25;
    const exitLobeThreshold = globalPeakScore * 0.08;
    let inFirstSyllableLobe = false;
    let lobeEnterM = 0;
    let bestLobeScore = -1;

    for (let m = 1; m < maxHopFrames; m++) {
      const s = maskedDiff[m];
      if (!inFirstSyllableLobe && s >= enterLobeThreshold) {
        inFirstSyllableLobe = true;
        lobeEnterM = m;
      }
      if (inFirstSyllableLobe) {
        if (s > bestLobeScore) {
          bestLobeScore = s;
          bestM = m;
        }
        // Once the first vowel nucleus rise finishes (at least 18 ms after entering lobe), lock onto it
        if (m - lobeEnterM >= 18 && s <= exitLobeThreshold) {
          break;
        }
      }
    }
  }

  const rawLagMs = (bestM * hopSamples * 1000) / sampleRate;
  const maxGeneralCap = options?.maxPreRollMs ?? 250;
  const cappedGeneralMs = clamp(rawLagMs, 0, maxGeneralCap);

  const isJa = isJapaneseMoraicVoice(options?.voiceId, options?.language);
  const moraicCapped = isJa && cappedGeneralMs > JAPANESE_MORAIC_MAX_PREROLL_MS;
  const preRollMs = moraicCapped ? JAPANESE_MORAIC_MAX_PREROLL_MS : cappedGeneralMs;
  const tPCenterMs = tOnsetMs + rawLagMs;

  return {
    onsetSample,
    tOnsetMs: Math.round(tOnsetMs * 100) / 100,
    tPCenterMs: Math.round(tPCenterMs * 100) / 100,
    preRollMs: Math.round(preRollMs * 100) / 100,
    moraicCapped,
    trimmedSamples,
  };
}

export interface SoloistNoteInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface ExtractVoidMluOptions {
  readonly archetype: JazzVocalArchetype;
  readonly bpm: number;
  readonly timeSignature?: readonly [4, 4] | readonly [3, 4];
  readonly preGuardMs?: number;
  readonly postGuardMs?: number;
  /** Include initial [0, firstNote.startMs] lead-in gap before soloist enters (default: false). */
  readonly includeLeadIn?: boolean;
}

/**
 * Merge overlapping soloist MIDI/audio note intervals and extract Void-MLU rest slots
 * exceeding the archetype's minimum span and usable guard clearance.
 */
export function extractVoidMluRestSlots(
  noteIntervals: ReadonlyArray<SoloistNoteInterval>,
  timelineDurationMs: number,
  options: ExtractVoidMluOptions,
): RestSlotSpec[] {
  const totalMs = Math.max(0, timelineDurationMs);
  const beatsPerBar = options.timeSignature?.[0] ?? 4;
  const barMs = beatsPerBar * (60000 / clamp(options.bpm, 40, 320));
  const minGapMs = ARCHETYPE_MIN_VOID_GAP_MS[options.archetype];
  const preGuardMs = options.preGuardMs ?? DEFAULT_VOID_PRE_GUARD_MS;
  const postGuardMs = options.postGuardMs ?? DEFAULT_VOID_POST_GUARD_MS;

  const valid = noteIntervals
    .map((n) => ({
      startMs: clamp(Math.min(n.startMs, n.endMs), 0, totalMs),
      endMs: clamp(Math.max(n.startMs, n.endMs), 0, totalMs),
    }))
    .filter((n) => n.endMs > n.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const interval of valid) {
    const last = merged[merged.length - 1];
    if (last && interval.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, interval.endMs);
    } else {
      merged.push({ ...interval });
    }
  }

  const rawGaps: Array<{ gapStartMs: number; gapEndMs: number }> = [];
  if (merged.length === 0) {
    rawGaps.push({ gapStartMs: 0, gapEndMs: totalMs });
  } else {
    if (options.includeLeadIn && merged[0].startMs > 0) {
      rawGaps.push({ gapStartMs: 0, gapEndMs: merged[0].startMs });
    }
    for (let i = 0; i < merged.length - 1; i++) {
      rawGaps.push({ gapStartMs: merged[i].endMs, gapEndMs: merged[i + 1].startMs });
    }
    const tail = merged[merged.length - 1];
    if (tail.endMs < totalMs) {
      rawGaps.push({ gapStartMs: tail.endMs, gapEndMs: totalMs });
    }
  }

  const slots: RestSlotSpec[] = [];
  for (let i = 0; i < rawGaps.length; i++) {
    const { gapStartMs, gapEndMs } = rawGaps[i];
    const span = gapEndMs - gapStartMs;
    if (span < minGapMs || span <= preGuardMs + postGuardMs) {
      continue;
    }
    const barStart = Math.floor(gapStartMs / barMs) + 1;
    const barEnd = Math.max(barStart, Math.ceil(gapEndMs / barMs));
    slots.push({
      slotId: `void_mlu_${String(slots.length + 1).padStart(2, "0")}`,
      gapStartMs: Math.round(gapStartMs * 100) / 100,
      gapEndMs: Math.round(gapEndMs * 100) / 100,
      barStart,
      barSpan: Math.max(1, barEnd - barStart + 1),
    });
  }

  return slots;
}

export interface ScheduledPocketPlacement {
  readonly slotId: string;
  /** 1-indexed measure number containing the anchor beat. */
  readonly barNumber: number;
  /** 8th-note subdivision index inside the bar (0..7 in 4/4, 0..5 in 3/4). */
  readonly subdivision8th: number;
  /** Target perceptual beat anchor in ms (incorporating swung offbeat or soloist downbeat lag). */
  readonly anchorTimeMs: number;
  /** Scheduled start time of the silence-trimmed WAV buffer (`anchorTimeMs - preRollMs`). */
  readonly wavStartTimeMs: number;
  /** Scheduled end time of the silence-trimmed WAV buffer (`wavStartTimeMs + wavDurationMs`). */
  readonly wavEndTimeMs: number;
  /** Exact 48 kHz sample offset for timeline mixing. */
  readonly wavStartSample48k: number;
  /** Clearance after previous soloist note release (`>= preGuardMs`). */
  readonly preClearanceMs: number;
  /** Clearance before next soloist phrase pickup (`>= postGuardMs`). */
  readonly postClearanceMs: number;
  /** Composite metrical & structural turnaround score. */
  readonly score: number;
}

export interface SchedulePocketSlotInput {
  readonly pocket: PocketGridContext;
  readonly archetype: JazzVocalArchetype;
  readonly wavDurationMs: number;
  readonly preRollMs: number;
  /** Candidate rest slots (defaults to `[pocket.restSlot]` if provided). */
  readonly candidateSlots?: ReadonlyArray<RestSlotSpec>;
  readonly preGuardMs?: number;
  readonly postGuardMs?: number;
  readonly sampleRate?: number;
}

function subdivisionWeight(
  archetype: JazzVocalArchetype,
  subdiv8th: number,
  beatsPerBar: 4 | 3,
): number {
  const prefs = beatsPerBar === 3
    ? ARCHETYPE_PREFERRED_SUBDIVISIONS_3_4[archetype]
    : ARCHETYPE_PREFERRED_SUBDIVISIONS_4_4[archetype];
  const idx = prefs.indexOf(subdiv8th);
  if (idx === 0) return 1.0;
  if (idx === 1) return 0.92;
  if (idx === 2) return 0.85;
  if (idx === 3) return 0.78;
  return 0.35;
}

function turnaroundWeight(barNumber: number, subdiv8th: number, beatsPerBar: 4 | 3): number {
  const lastEighth = beatsPerBar * 2 - 1;
  // 8-bar structural turnaround or pickup into 8-bar boundary
  if (barNumber % 8 === 0 || (barNumber % 8 === 1 && subdiv8th === 0)) {
    return 0.35;
  }
  // 4-bar turnaround measure or downbeat of new 4-bar sub-phrase
  if (barNumber % 4 === 0 || (barNumber % 4 === 1 && subdiv8th === 0)) {
    return 0.25;
  }
  // 2-bar phrase boundary or anacrusis pickup
  if ((barNumber % 2 === 1 && subdiv8th === 0) || (barNumber % 2 === 0 && subdiv8th >= lastEighth - 1)) {
    return 0.18;
  }
  return 0.05;
}

/**
 * Score all feasible metrical anchors across candidate Void-MLU rest slots and select
 * the highest-scoring zero-collision placement respecting `preGuardMs` and `postGuardMs`.
 * Returns `null` if no rest slot can accommodate `wavDurationMs` within guard margins.
 */
export function schedulePocketSlot(
  input: SchedulePocketSlotInput,
): ScheduledPocketPlacement | null {
  const { pocket, archetype, wavDurationMs, preRollMs } = input;
  const preGuardMs = input.preGuardMs ?? DEFAULT_VOID_PRE_GUARD_MS;
  const postGuardMs = input.postGuardMs ?? DEFAULT_VOID_POST_GUARD_MS;
  const sampleRate = input.sampleRate ?? 48000;

  const slots: ReadonlyArray<RestSlotSpec> = input.candidateSlots
    ?? (pocket.restSlot ? [pocket.restSlot] : []);

  if (slots.length === 0) {
    return null;
  }

  const timing = computeSwungPocketTiming(pocket, archetype);
  const beatsPerBar = pocket.timeSignature[0];
  const barMs = beatsPerBar * timing.quarterIoiMs;
  const eighthsPerBar = beatsPerBar * 2;
  const sixteenthsPerBar = beatsPerBar * 4;

  const useStraightEuclidean =
    pocket.kSwing === 0 &&
    (pocket.grooveTemplate === "bossa_e5_16" || pocket.grooveTemplate === "tresillo_e3_8");

  let best: ScheduledPocketPlacement | null = null;

  for (const slot of slots) {
    if (slot.gapEndMs - slot.gapStartMs < ARCHETYPE_MIN_VOID_GAP_MS[archetype]) {
      continue;
    }

    const safeStart = slot.gapStartMs + preGuardMs;
    const safeEnd = slot.gapEndMs - postGuardMs;
    if (safeEnd - safeStart < wavDurationMs) {
      continue;
    }

    const minBarIdx = Math.max(0, Math.floor(slot.gapStartMs / barMs) - 1);
    const maxBarIdx = Math.ceil(slot.gapEndMs / barMs) + 1;

    for (let b = minBarIdx; b <= maxBarIdx; b++) {
      const barNumber = b + 1;
      const barStartMs = b * barMs;

      if (useStraightEuclidean) {
        const mask = pocket.grooveTemplate === "bossa_e5_16" ? BOSSA_CLAVE_E5_16 : TRESILLO_E3_8;
        for (let s16 = 0; s16 < sixteenthsPerBar; s16++) {
          const globalStep = (b * sixteenthsPerBar + s16) % mask.length;
          if (mask[globalStep] !== 1) continue;

          const anchorTimeMs = barStartMs + s16 * timing.sixteenthIoiMs + timing.dtDownMs;
          const wavStartTimeMs = anchorTimeMs - preRollMs;
          const wavEndTimeMs = wavStartTimeMs + wavDurationMs;

          if (wavStartTimeMs + 1e-6 < safeStart || wavEndTimeMs - 1e-6 > safeEnd) {
            continue;
          }

          const approxSubdiv8th = Math.min(eighthsPerBar - 1, Math.floor(s16 / 2));
          const preClearanceMs = wavStartTimeMs - slot.gapStartMs;
          const postClearanceMs = slot.gapEndMs - wavEndTimeMs;
          const balanceBonus = 0.05 * Math.min(1, Math.min(preClearanceMs, postClearanceMs) / 500);
          const score =
            subdivisionWeight(archetype, approxSubdiv8th, beatsPerBar) +
            turnaroundWeight(barNumber, approxSubdiv8th, beatsPerBar) +
            balanceBonus;

          if (!best || score > best.score) {
            best = {
              slotId: slot.slotId,
              barNumber,
              subdivision8th: approxSubdiv8th,
              anchorTimeMs: Math.round(anchorTimeMs * 100) / 100,
              wavStartTimeMs: Math.round(wavStartTimeMs * 100) / 100,
              wavEndTimeMs: Math.round(wavEndTimeMs * 100) / 100,
              wavStartSample48k: Math.round((wavStartTimeMs / 1000) * sampleRate),
              preClearanceMs: Math.round(preClearanceMs * 100) / 100,
              postClearanceMs: Math.round(postClearanceMs * 100) / 100,
              score: Math.round(score * 10000) / 10000,
            };
          }
        }
      } else {
        for (let s = 0; s < eighthsPerBar; s++) {
          const nominalGridMs = barStartMs + s * timing.eighthIoiMs;
          const microShiftMs = s % 2 === 0 ? timing.dtDownMs : timing.dtOffbeatMs;
          const anchorTimeMs = nominalGridMs + microShiftMs;
          const wavStartTimeMs = anchorTimeMs - preRollMs;
          const wavEndTimeMs = wavStartTimeMs + wavDurationMs;

          if (wavStartTimeMs + 1e-6 < safeStart || wavEndTimeMs - 1e-6 > safeEnd) {
            continue;
          }

          const preClearanceMs = wavStartTimeMs - slot.gapStartMs;
          const postClearanceMs = slot.gapEndMs - wavEndTimeMs;
          const balanceBonus = 0.05 * Math.min(1, Math.min(preClearanceMs, postClearanceMs) / 500);
          const score =
            subdivisionWeight(archetype, s, beatsPerBar) +
            turnaroundWeight(barNumber, s, beatsPerBar) +
            balanceBonus;

          if (!best || score > best.score) {
            best = {
              slotId: slot.slotId,
              barNumber,
              subdivision8th: s,
              anchorTimeMs: Math.round(anchorTimeMs * 100) / 100,
              wavStartTimeMs: Math.round(wavStartTimeMs * 100) / 100,
              wavEndTimeMs: Math.round(wavEndTimeMs * 100) / 100,
              wavStartSample48k: Math.round((wavStartTimeMs / 1000) * sampleRate),
              preClearanceMs: Math.round(preClearanceMs * 100) / 100,
              postClearanceMs: Math.round(postClearanceMs * 100) / 100,
              score: Math.round(score * 10000) / 10000,
            };
          }
        }
      }
    }
  }

  return best;
}
