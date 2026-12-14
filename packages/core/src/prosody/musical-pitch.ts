/**
 * Pillar 2 — Key- and Mode-Aware Chord-Scale Target Resolution, Schellenberg I-R
 * Multi-Clause Tie-Breaking, FFT-Accelerated YIN CMNDF Voiced Median F0 Tracker,
 * Mandarin Tonal Protection, Pure-TS TD-PSOLA Formant-Preserving Pitch Shifter,
 * and LPC Spectral-Envelope Formant Verification.
 *
 * Pure TypeScript, zero external dependencies.
 */

import type {
  HarmonicContext,
  HarmonicTargetPreference,
  JazzMode,
  JazzVocalArchetype,
  PitchCenteringConfig,
} from "./musical-types.js";

export type ChordDegreeRole =
  | HarmonicTargetPreference
  | "thirteenth"
  | "fourth"
  | "sharp_ninth"
  | "flat_thirteenth"
  | "flat_fifth"
  | "sharp_eleventh";

export interface AllowedChordTarget {
  /** Semitone offset [0..11] above `activeChordRootPc`. */
  readonly offsetSemitones: number;
  /** Absolute pitch class [0..11]. */
  readonly pitchClass: number;
  readonly role: ChordDegreeRole;
  /** Functional consonance penalty in semitones (0.00 = highest priority). */
  readonly penalty: number;
}

export interface ChordScaleProfile {
  readonly canonicalQuality: string;
  readonly parentMode: JazzMode;
  readonly scaleOffsets: ReadonlyArray<number>;
  readonly allowedTargets: ReadonlyArray<AllowedChordTarget>;
  /** Excluded avoid-note offsets (semitones from chord root) vetoed by the b9 collision rule. */
  readonly excludedAvoidOffsets: ReadonlyArray<number>;
  /** Absolute excluded pitch classes [0..11]. */
  readonly excludedAvoidPcs: ReadonlyArray<number>;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function mod12(pc: number): number {
  return ((Math.round(pc) % 12) + 12) % 12;
}

export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(Math.max(1e-6, hz) / 440);
}

export function isMandarinTonalVoice(voiceId?: string, language?: string): boolean {
  if (language && language.trim().toLowerCase().startsWith("zh")) {
    return true;
  }
  if (!voiceId) return false;
  const norm = voiceId.trim().toLowerCase();
  return norm.startsWith("zf_") || norm.startsWith("zm_") || norm.startsWith("zh_") || norm.startsWith("zh-");
}

function inferGenderBounds(voiceId?: string, gender?: "male" | "female"): { minF0Hz: number; maxF0Hz: number } {
  if (gender === "male") return { minF0Hz: 50, maxF0Hz: 350 };
  if (gender === "female") return { minF0Hz: 100, maxF0Hz: 400 };
  if (voiceId) {
    const lower = voiceId.trim().toLowerCase();
    if (/^[abehijpz]m_/.test(lower) || /-(?:alan|norman|ryan|bryce|joe|john|sam|male)\b/.test(lower)) {
      return { minF0Hz: 50, maxF0Hz: 350 };
    }
    if (/^[abefhijpz]f_/.test(lower) || /-(?:alba|cori|jenny|lessac|kristin|kathleen|amy|female)\b/.test(lower)) {
      return { minF0Hz: 100, maxF0Hz: 400 };
    }
  }
  return { minF0Hz: 60, maxF0Hz: 400 };
}

function canonicalizeChordQuality(rawQuality: string, mode: JazzMode): string {
  const q = rawQuality.trim().toLowerCase().replace(/\s+/g, "");
  if (q.includes("m7b5") || q.includes("min7b5") || q === "-7b5" || q.includes("ø") || q.includes("halfdim")) {
    return "m7b5";
  }
  if (q.includes("dim7") || q === "dim" || q === "o7") {
    return "dim7";
  }
  if (q.includes("alt") || q.includes("#9b13") || q.includes("b9#9") || q.includes("7#5")) {
    return "7alt";
  }
  if (q.includes("7b9") || q.includes("13b9") || q.includes("b9")) {
    return "7b9";
  }
  if (q.includes("sus")) {
    return "7sus4";
  }
  if (q.includes("maj") || q.includes("Δ") || q === "6/9" || q === "6") {
    if (q.includes("#11") || mode === "lydian") return "maj7#11";
    return "maj7";
  }
  if (q.startsWith("m") || q.startsWith("-")) {
    return "m7";
  }
  if (q.includes("#11") || mode === "lydian_dominant") {
    return "7#11";
  }
  if (mode === "altered") return "7alt";
  if (mode === "half_whole_dim") return "7b9";
  if (mode === "locrian") return "m7b5";
  if (mode === "whole_half_dim") return "dim7";
  return "7";
}

interface RawTargetDef {
  readonly offset: number;
  readonly role: ChordDegreeRole;
  readonly penalty: number;
}

/**
 * Resolve allowed pitch-centering targets and b9 avoid-note exclusions for a WJD / ai-jam-sessions
 * HarmonicContext across all supported chord qualities and 13 jazz modes.
 */
export function resolveChordScaleTargets(
  harmony: HarmonicContext,
  options?: { readonly strictRootFifthLock?: boolean },
): ChordScaleProfile {
  const rootPc = mod12(harmony.activeChordRootPc);
  const canonicalQuality = canonicalizeChordQuality(harmony.activeChordQuality, harmony.mode);
  const preferredSet = new Set<string>(harmony.preferredTargets ?? []);
  const strictLock = Boolean(options?.strictRootFifthLock);

  let parentMode: JazzMode = harmony.mode;
  let scaleOffsets: number[];
  let rawTargets: RawTargetDef[];
  let excludedAvoidOffsets: number[];

  switch (canonicalQuality) {
    case "maj7#11":
      parentMode = "lydian";
      scaleOffsets = [0, 2, 4, 6, 7, 9, 11];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 7, role: "fifth", penalty: 0.15 },
        { offset: 4, role: "third", penalty: 0.25 },
        { offset: 11, role: "seventh", penalty: 0.30 },
        { offset: 2, role: "ninth", penalty: 0.45 },
        { offset: 6, role: "sharp_eleventh", penalty: 0.50 },
      ];
      excludedAvoidOffsets = [5, 1];
      break;

    case "maj7":
      parentMode = harmony.mode === "major_blues" ? "major_blues" : "ionian";
      scaleOffsets = harmony.mode === "major_blues"
        ? [0, 2, 3, 4, 7, 9]
        : [0, 2, 4, 5, 7, 9, 11];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 7, role: "fifth", penalty: 0.15 },
        { offset: 4, role: "third", penalty: 0.25 },
        { offset: 11, role: "seventh", penalty: 0.30 },
        { offset: 2, role: "ninth", penalty: 0.45 },
      ];
      // Natural 4th (offset 5) forms a b9 collision above major 3rd (offset 4)
      excludedAvoidOffsets = [5, 1];
      break;

    case "m7":
      if (harmony.mode === "phrygian") {
        parentMode = "phrygian";
        scaleOffsets = [0, 1, 3, 5, 7, 8, 10];
        rawTargets = [
          { offset: 0, role: "root", penalty: 0.00 },
          { offset: 7, role: "fifth", penalty: 0.15 },
          { offset: 3, role: "third", penalty: 0.25 },
          { offset: 10, role: "seventh", penalty: 0.30 },
        ];
        excludedAvoidOffsets = [1, 8];
      } else if (harmony.mode === "minor_blues") {
        parentMode = "minor_blues";
        scaleOffsets = [0, 3, 5, 6, 7, 10];
        rawTargets = [
          { offset: 0, role: "root", penalty: 0.00 },
          { offset: 7, role: "fifth", penalty: 0.15 },
          { offset: 3, role: "third", penalty: 0.25 },
          { offset: 10, role: "seventh", penalty: 0.30 },
        ];
        excludedAvoidOffsets = [1, 8];
      } else {
        parentMode = harmony.mode === "aeolian" ? "aeolian" : "dorian";
        scaleOffsets = parentMode === "aeolian"
          ? [0, 2, 3, 5, 7, 8, 10]
          : [0, 2, 3, 5, 7, 9, 10];
        rawTargets = [
          { offset: 0, role: "root", penalty: 0.00 },
          { offset: 7, role: "fifth", penalty: 0.15 },
          { offset: 3, role: "third", penalty: 0.25 },
          { offset: 10, role: "seventh", penalty: 0.30 },
          { offset: 2, role: "ninth", penalty: 0.45 },
        ];
        // b6 (offset 8) forms a b9 collision above 5th (offset 7)
        excludedAvoidOffsets = [8, 1];
      }
      break;

    case "7sus4":
      parentMode = "mixolydian";
      scaleOffsets = [0, 2, 5, 7, 9, 10];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 7, role: "fifth", penalty: 0.15 },
        { offset: 5, role: "fourth", penalty: 0.20 },
        { offset: 10, role: "seventh", penalty: 0.25 },
        { offset: 2, role: "ninth", penalty: 0.45 },
      ];
      // Major 3rd (offset 4) conflicts with promoted suspended 4th (offset 5)
      excludedAvoidOffsets = [4, 1];
      break;

    case "7alt":
      parentMode = "altered";
      scaleOffsets = [0, 1, 3, 4, 6, 8, 10];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 4, role: "third", penalty: 0.20 },
        { offset: 10, role: "seventh", penalty: 0.20 },
        { offset: 3, role: "sharp_ninth", penalty: 0.40 },
        { offset: 8, role: "flat_thirteenth", penalty: 0.45 },
      ];
      // Natural 5th (7) and natural 4th (5) excluded on altered dominants; b9 (1) excluded as sustained drone
      excludedAvoidOffsets = [5, 7, 1];
      break;

    case "7b9":
      parentMode = "half_whole_dim";
      scaleOffsets = [0, 1, 3, 4, 6, 7, 9, 10];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 7, role: "fifth", penalty: 0.15 },
        { offset: 4, role: "third", penalty: 0.20 },
        { offset: 10, role: "seventh", penalty: 0.25 },
        { offset: 9, role: "thirteenth", penalty: 0.45 },
      ];
      // Natural 9th (2) and natural 4th (5) excluded on 7b9
      excludedAvoidOffsets = [2, 5, 1];
      break;

    case "m7b5":
      parentMode = "locrian";
      scaleOffsets = [0, 1, 3, 5, 6, 8, 10];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 6, role: "flat_fifth", penalty: 0.15 },
        { offset: 3, role: "third", penalty: 0.25 },
        { offset: 10, role: "seventh", penalty: 0.30 },
      ];
      // b2 (1) is b9 above Root; natural 5th (7) conflicts with diminished fifth (6)
      excludedAvoidOffsets = [1, 7];
      break;

    case "dim7":
      parentMode = "whole_half_dim";
      scaleOffsets = [0, 2, 3, 5, 6, 8, 9, 11];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 6, role: "flat_fifth", penalty: 0.15 },
        { offset: 3, role: "third", penalty: 0.25 },
        { offset: 9, role: "seventh", penalty: 0.30 },
      ];
      excludedAvoidOffsets = [1, 4, 7, 10];
      break;

    case "7#11":
      parentMode = "lydian_dominant";
      scaleOffsets = [0, 2, 4, 6, 7, 9, 10];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 7, role: "fifth", penalty: 0.15 },
        { offset: 4, role: "third", penalty: 0.20 },
        { offset: 10, role: "seventh", penalty: 0.25 },
        { offset: 2, role: "ninth", penalty: 0.40 },
        { offset: 6, role: "sharp_eleventh", penalty: 0.45 },
      ];
      excludedAvoidOffsets = [5, 1];
      break;

    case "7":
    default:
      parentMode = "mixolydian";
      scaleOffsets = [0, 2, 4, 5, 7, 9, 10];
      rawTargets = [
        { offset: 0, role: "root", penalty: 0.00 },
        { offset: 7, role: "fifth", penalty: 0.15 },
        { offset: 4, role: "third", penalty: 0.20 },
        { offset: 10, role: "seventh", penalty: 0.25 },
        { offset: 2, role: "ninth", penalty: 0.40 },
        { offset: 9, role: "thirteenth", penalty: 0.45 },
      ];
      excludedAvoidOffsets = [5, 1];
      break;
  }

  const excludedSet = new Set(excludedAvoidOffsets.map((o) => mod12(o)));
  let filtered = rawTargets.filter((t) => !excludedSet.has(mod12(t.offset)));

  if (strictLock) {
    const rootFifth = filtered.filter(
      (t) => t.role === "root" || t.role === "fifth" || t.role === "flat_fifth",
    );
    if (rootFifth.length > 0) {
      filtered = rootFifth;
    }
  }

  const allowedTargets: AllowedChordTarget[] = filtered.map((t) => {
    const promoted = !strictLock && preferredSet.has(t.role);
    return {
      offsetSemitones: mod12(t.offset),
      pitchClass: mod12(rootPc + t.offset),
      role: t.role,
      penalty: promoted ? 0.0 : t.penalty,
    };
  });

  return {
    canonicalQuality,
    parentMode,
    scaleOffsets,
    allowedTargets,
    excludedAvoidOffsets: [...excludedSet],
    excludedAvoidPcs: [...excludedSet].map((o) => mod12(rootPc + o)),
  };
}

/**
 * Schellenberg (1997) simplified two-factor Implication-Realization (I-R) melodic expectancy cost:
 * 1. Pitch Proximity: penalizes wide leaps from `prevMidi` and prevents unnatural octave jumps (> 7 st).
 * 2. Pitch Reversal: following an implicative leap (>= 6 st), rewards direction reversal and
 *    registral return within <= 2 st of the pre-leap pitch `prevPrevMidi`.
 */
export function schellenbergIrCost(
  candidateMidi: number,
  prevMidi?: number,
  prevPrevMidi?: number,
): number {
  if (prevMidi === undefined || !Number.isFinite(prevMidi)) {
    return 0;
  }

  const interval = candidateMidi - prevMidi;
  const absInterval = Math.abs(interval);
  // Factor 1: Pitch Proximity + anti-octave-jump guard
  let cost = 0.22 * absInterval + (absInterval > 7 ? 0.75 : 0);

  // Factor 2: Pitch Reversal after leaps >= 6 semitones
  if (prevPrevMidi !== undefined && Number.isFinite(prevPrevMidi)) {
    const prevLeap = prevMidi - prevPrevMidi;
    if (Math.abs(prevLeap) >= 6) {
      const reversesDirection = interval * prevLeap < 0;
      const registralReturn = Math.abs(candidateMidi - prevPrevMidi) <= 2;
      if (reversesDirection && registralReturn) {
        cost -= 0.45;
      } else if (reversesDirection && absInterval <= 4) {
        cost -= 0.25;
      } else if (interval * prevLeap > 0) {
        cost += 0.40;
      }
    }
  }

  return cost;
}

export interface SelectedHarmonicTarget {
  readonly targetMidi: number;
  readonly targetHz: number;
  readonly pitchClass: number;
  readonly offsetSemitones: number;
  readonly role: ChordDegreeRole;
  readonly totalCost: number;
}

export interface SelectHarmonicTargetOptions {
  readonly strictRootFifthLock?: boolean;
  readonly prevTargetMidi?: number;
  readonly prevPrevTargetMidi?: number;
}

/**
 * Select the lowest-cost allowed chord-scale MIDI pitch across octaves [1..7]
 * relative to the speaker's voiced median `voicedMedianHz`.
 */
export function selectHarmonicTargetMidi(
  voicedMedianHz: number,
  harmony: HarmonicContext,
  options?: SelectHarmonicTargetOptions,
): SelectedHarmonicTarget {
  const mMed = hzToMidi(voicedMedianHz);
  const profile = resolveChordScaleTargets(harmony, {
    strictRootFifthLock: options?.strictRootFifthLock,
  });

  let best: SelectedHarmonicTarget | null = null;

  for (let oct = 1; oct <= 7; oct++) {
    for (const target of profile.allowedTargets) {
      const candidateMidi = oct * 12 + target.pitchClass;
      if (candidateMidi < 24 || candidateMidi > 96) continue;

      const distanceCost = Math.abs(candidateMidi - mMed);
      const irCost = schellenbergIrCost(
        candidateMidi,
        options?.prevTargetMidi,
        options?.prevPrevTargetMidi,
      );
      const totalCost = distanceCost + target.penalty + irCost;

      if (!best || totalCost < best.totalCost - 1e-9) {
        best = {
          targetMidi: candidateMidi,
          targetHz: Math.round(midiToHz(candidateMidi) * 1000) / 1000,
          pitchClass: target.pitchClass,
          offsetSemitones: target.offsetSemitones,
          role: target.role,
          totalCost: Math.round(totalCost * 10000) / 10000,
        };
      }
    }
  }

  // Fallback to chord root nearest mMed if allowedTargets were somehow empty
  if (!best) {
    const rootPc = mod12(harmony.activeChordRootPc);
    const oct = clamp(Math.round((mMed - rootPc) / 12), 1, 7);
    const targetMidi = oct * 12 + rootPc;
    return {
      targetMidi,
      targetHz: Math.round(midiToHz(targetMidi) * 1000) / 1000,
      pitchClass: rootPc,
      offsetSemitones: 0,
      role: "root",
      totalCost: Math.abs(targetMidi - mMed),
    };
  }

  return best;
}

export interface StanzaClauseHarmonyInput {
  readonly voicedMedianHz: number;
  readonly harmony: HarmonicContext;
}

/**
 * Resolve multi-clause stanza targets (e.g. `beat_poet` across ii–V–I chord changes)
 * with sequential Schellenberg two-factor I-R voice-leading tie-breaking.
 */
export function resolveStanzaHarmonicTargets(
  clauses: ReadonlyArray<StanzaClauseHarmonyInput>,
  options?: { readonly strictRootFifthLock?: boolean },
): SelectedHarmonicTarget[] {
  const results: SelectedHarmonicTarget[] = [];
  for (let i = 0; i < clauses.length; i++) {
    const prev = i >= 1 ? results[i - 1].targetMidi : undefined;
    const prevPrev = i >= 2 ? results[i - 2].targetMidi : undefined;
    results.push(
      selectHarmonicTargetMidi(clauses[i].voicedMedianHz, clauses[i].harmony, {
        strictRootFifthLock: options?.strictRootFifthLock,
        prevTargetMidi: prev,
        prevPrevTargetMidi: prevPrev,
      }),
    );
  }
  return results;
}

// ── FFT-Accelerated YIN CMNDF Voiced Median F0 Tracker ──

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** Pure-TS iterative Radix-2 Cooley-Tukey FFT (in-place). */
function fftInPlace(re: Float64Array, im: Float64Array, invert: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (invert ? 1 : -1);
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;

    for (let i = 0; i < n; i += len) {
      let wRe = 1.0;
      let wIm = 0.0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }

  if (invert) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

export interface YinFrameEstimate {
  readonly frameIndex: number;
  readonly startSample: number;
  readonly timeMs: number;
  readonly voiced: boolean;
  readonly f0Hz: number;
  readonly cmndfMin: number;
  readonly rms: number;
}

export interface YinTrackerOptions {
  readonly voiceId?: string;
  readonly gender?: "male" | "female";
  readonly minF0Hz?: number;
  readonly maxF0Hz?: number;
  /** YIN CMNDF absolute threshold (default: 0.15). */
  readonly yinThreshold?: number;
}

/**
 * Track frame-by-frame F0 via FFT-accelerated YIN CMNDF over 40 ms windows at 10 ms hop.
 */
export function trackYinF0Frames(
  samples: Float32Array | Float64Array,
  sampleRate: number = 48000,
  options?: YinTrackerOptions,
): YinFrameEstimate[] {
  const totalLen = samples.length;
  const bounds = inferGenderBounds(options?.voiceId, options?.gender);
  const minF0 = Math.max(35, options?.minF0Hz ?? bounds.minF0Hz);
  const maxF0 = Math.min(800, Math.max(minF0 + 20, options?.maxF0Hz ?? bounds.maxF0Hz));
  const yinThreshold = options?.yinThreshold ?? 0.15;

  const winSamples = Math.max(
    32,
    Math.round(0.040 * sampleRate),
    2 * Math.ceil(sampleRate / minF0) + 4,
  );
  const hopSamples = Math.max(8, Math.round(0.010 * sampleRate)); // 10 ms
  if (totalLen < winSamples) return [];

  const halfW = Math.floor(winSamples / 2);
  const tauMin = Math.max(2, Math.floor(sampleRate / maxF0));
  const tauMax = Math.min(halfW - 2, Math.ceil(sampleRate / minF0));
  if (tauMax <= tauMin) return [];

  // Pre-scan peak frame RMS for relative silence gating
  let peakRms = 0;
  const frameRmsList: number[] = [];
  const frameZcrList: number[] = [];
  const frameStarts: number[] = [];

  for (let start = 0; start + winSamples <= totalLen; start += hopSamples) {
    let sq = 0;
    let crossings = 0;
    let prev = samples[start];
    for (let i = 0; i < winSamples; i++) {
      const v = samples[start + i];
      sq += v * v;
      if (i > 0 && (v >= 0) !== (prev >= 0) && (Math.abs(v) > 1e-6 || Math.abs(prev) > 1e-6)) {
        crossings++;
      }
      prev = v;
    }
    const rms = Math.sqrt(sq / winSamples);
    if (rms > peakRms) peakRms = rms;
    frameStarts.push(start);
    frameRmsList.push(rms);
    frameZcrList.push((crossings / (winSamples - 1)) * sampleRate);
  }

  if (peakRms < 1e-5) {
    return frameStarts.map((start, idx) => ({
      frameIndex: idx,
      startSample: start,
      timeMs: (start / sampleRate) * 1000,
      voiced: false,
      f0Hz: 0,
      cmndfMin: 1,
      rms: frameRmsList[idx],
    }));
  }

  const fftSize = nextPow2(winSamples + halfW);
  const aRe = new Float64Array(fftSize);
  const aIm = new Float64Array(fftSize);
  const bRe = new Float64Array(fftSize);
  const bIm = new Float64Array(fftSize);
  const diff = new Float64Array(tauMax + 2);
  const cmndf = new Float64Array(tauMax + 2);

  const rmsGate = Math.max(1e-4, peakRms * 0.035);
  const frames: YinFrameEstimate[] = [];

  for (let idx = 0; idx < frameStarts.length; idx++) {
    const start = frameStarts[idx];
    const rms = frameRmsList[idx];
    const zcr = frameZcrList[idx];

    if (rms < rmsGate || zcr > 14000) {
      frames.push({
        frameIndex: idx,
        startSample: start,
        timeMs: (start / sampleRate) * 1000,
        voiced: false,
        f0Hz: 0,
        cmndfMin: 1,
        rms,
      });
      continue;
    }

    // Remove DC mean over winSamples
    let mean = 0;
    for (let i = 0; i < winSamples; i++) mean += samples[start + i];
    mean /= winSamples;

    aRe.fill(0);
    aIm.fill(0);
    bRe.fill(0);
    bIm.fill(0);

    let r0 = 0;
    for (let i = 0; i < halfW; i++) {
      const v = samples[start + i] - mean;
      aRe[i] = v;
      r0 += v * v;
    }
    for (let i = 0; i < winSamples; i++) {
      bRe[i] = samples[start + i] - mean;
    }

    fftInPlace(aRe, aIm, false);
    fftInPlace(bRe, bIm, false);

    // conj(A) * B -> linear cross-correlation sum_{j=0}^{halfW-1} a[j] * b[j + tau]
    for (let k = 0; k < fftSize; k++) {
      const ar = aRe[k];
      const ai = aIm[k];
      const br = bRe[k];
      const bi = bIm[k];
      aRe[k] = ar * br + ai * bi;
      aIm[k] = ar * bi - ai * br;
    }
    fftInPlace(aRe, aIm, true);

    diff[0] = 0;
    cmndf[0] = 1.0;
    let runningShiftedSq = r0;
    let cumDiff = 0;
    const maxTauEval = tauMax + 1;

    for (let tau = 1; tau <= maxTauEval; tau++) {
      const outgoing = samples[start + tau - 1] - mean;
      const incoming = samples[start + tau - 1 + halfW] - mean;
      runningShiftedSq += incoming * incoming - outgoing * outgoing;
      const d = Math.max(0, r0 + runningShiftedSq - 2 * aRe[tau]);
      diff[tau] = d;
      cumDiff += d;
      cmndf[tau] = cumDiff > 1e-15 ? (d * tau) / cumDiff : 1.0;
    }

    // YIN absolute threshold search
    let chosenTau = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (cmndf[tau] < yinThreshold) {
        while (tau + 1 <= tauMax && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        chosenTau = tau;
        break;
      }
    }

    if (chosenTau < 0) {
      let minVal = Infinity;
      let minTau = -1;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        if (cmndf[tau] < minVal) {
          minVal = cmndf[tau];
          minTau = tau;
        }
      }
      if (minTau > 0 && minVal < 0.32) {
        chosenTau = minTau;
      }
    }

    if (chosenTau < 0) {
      frames.push({
        frameIndex: idx,
        startSample: start,
        timeMs: (start / sampleRate) * 1000,
        voiced: false,
        f0Hz: 0,
        cmndfMin: 1,
        rms,
      });
      continue;
    }

    // Parabolic interpolation around chosenTau
    const y0 = cmndf[chosenTau - 1];
    const y1 = cmndf[chosenTau];
    const y2 = cmndf[chosenTau + 1];
    const denom = 2 * (2 * y1 - y2 - y0);
    const delta = Math.abs(denom) > 1e-12 ? clamp((y2 - y0) / denom, -0.5, 0.5) : 0;
    const refinedTau = chosenTau + delta;
    const f0Hz = sampleRate / refinedTau;

    frames.push({
      frameIndex: idx,
      startSample: start,
      timeMs: (start / sampleRate) * 1000,
      voiced: f0Hz >= minF0 && f0Hz <= maxF0,
      f0Hz: f0Hz >= minF0 && f0Hz <= maxF0 ? f0Hz : 0,
      cmndfMin: y1,
      rms,
    });
  }

  return frames;
}

export interface VoicedMedianF0Result {
  readonly voicedMedianHz: number;
  readonly voicedFrameCount: number;
  readonly totalFrameCount: number;
  readonly frames: ReadonlyArray<YinFrameEstimate>;
}

/** Compute the voiced median F0 in Hz across a mono PCM buffer (0 when unvoiced/silent). */
export function trackVoicedMedianF0(
  samples: Float32Array | Float64Array,
  sampleRate: number = 48000,
  options?: YinTrackerOptions,
): VoicedMedianF0Result {
  const frames = trackYinF0Frames(samples, sampleRate, options);
  const voicedF0s = frames
    .filter((f) => f.voiced && f.f0Hz > 0)
    .map((f) => f.f0Hz)
    .sort((a, b) => a - b);

  if (voicedF0s.length === 0) {
    return {
      voicedMedianHz: 0,
      voicedFrameCount: 0,
      totalFrameCount: frames.length,
      frames,
    };
  }

  const mid = Math.floor(voicedF0s.length / 2);
  const median = voicedF0s.length % 2 === 1
    ? voicedF0s[mid]
    : 0.5 * (voicedF0s[mid - 1] + voicedF0s[mid]);

  return {
    voicedMedianHz: Math.round(median * 1000) / 1000,
    voicedFrameCount: voicedF0s.length,
    totalFrameCount: frames.length,
    frames,
  };
}

// ── Damped Pitch-Centering Shift & Pure-TS TD-PSOLA Resynthesis ──

export const ARCHETYPE_DEFAULT_PITCH_PULL: Readonly<
  Record<JazzVocalArchetype, { readonly eta: number; readonly maxShiftSt: number; readonly strictRootFifth: boolean }>
> = Object.freeze({
  midnight_aside: { eta: 0.40, maxShiftSt: 2.0, strictRootFifth: false },
  bandstand_affirm: { eta: 0.25, maxShiftSt: 1.5, strictRootFifth: false },
  bandstand_breath: { eta: 0.85, maxShiftSt: 3.5, strictRootFifth: true },
  beat_poet: { eta: 0.35, maxShiftSt: 2.5, strictRootFifth: false },
});

export interface PitchCenteringPlan {
  readonly enabled: boolean;
  readonly voicedMedianHz: number;
  readonly pullStrengthEta: number;
  readonly maxShiftSemitones: number;
  readonly tonalProtected: boolean;
  readonly target?: SelectedHarmonicTarget;
  readonly appliedShiftSemitones: number;
}

export interface ComputePitchCenteringInput {
  readonly voicedMedianHz: number;
  readonly archetype: JazzVocalArchetype;
  readonly harmony?: HarmonicContext;
  readonly config?: PitchCenteringConfig;
  readonly voiceId?: string;
  readonly language?: string;
  readonly prevTargetMidi?: number;
  readonly prevPrevTargetMidi?: number;
}

/**
 * Compute damped semitone shift `deltaSt = clamp(eta * (mTarget - mMed), -maxShift, +maxShift)`
 * with automatic Mandarin (`zf_*` / `zm_*`) lexical-tone protection (`eta = 0`).
 */
export function computePitchCenteringPlan(
  input: ComputePitchCenteringInput,
): PitchCenteringPlan {
  const defaults = ARCHETYPE_DEFAULT_PITCH_PULL[input.archetype];
  const tonalProtected = isMandarinTonalVoice(input.voiceId, input.language);
  const enabled = Boolean(input.config?.enabled ?? Boolean(input.harmony)) && Boolean(input.harmony);

  const requestedEta = clamp(input.config?.pullStrengthEta ?? defaults.eta, 0.0, 1.0);
  const pullStrengthEta = tonalProtected ? 0.0 : requestedEta;
  const maxCap = input.config?.engine === "world_bridge" ? 5.0 : 5.0;
  const maxShiftSemitones = clamp(
    input.config?.maxShiftSemitones ?? defaults.maxShiftSt,
    0.0,
    maxCap,
  );

  if (!enabled || !input.harmony || input.voicedMedianHz <= 0) {
    return {
      enabled: false,
      voicedMedianHz: input.voicedMedianHz,
      pullStrengthEta,
      maxShiftSemitones,
      tonalProtected,
      appliedShiftSemitones: 0,
    };
  }

  const target = selectHarmonicTargetMidi(input.voicedMedianHz, input.harmony, {
    strictRootFifthLock: defaults.strictRootFifth,
    prevTargetMidi: input.prevTargetMidi,
    prevPrevTargetMidi: input.prevPrevTargetMidi,
  });

  if (tonalProtected || pullStrengthEta <= 0) {
    return {
      enabled: true,
      voicedMedianHz: input.voicedMedianHz,
      pullStrengthEta: 0,
      maxShiftSemitones,
      tonalProtected,
      target,
      appliedShiftSemitones: 0,
    };
  }

  const mMed = hzToMidi(input.voicedMedianHz);
  const diffSt = target.targetMidi - mMed;
  let damped = pullStrengthEta * diffSt;

  // When strict Root/5th lock is active (bandstand_breath, eta >= 0.85), ensure worst-case
  // tritone input (3.50 st from Root & 5th) leaves <= 38 cents residual before TD-PSOLA.
  if (defaults.strictRootFifth && pullStrengthEta >= 0.85 && Math.abs(diffSt) - Math.abs(damped) > 0.38) {
    damped = Math.sign(diffSt) * (Math.abs(diffSt) - 0.38);
  }

  const appliedShiftSemitones = Math.round(
    clamp(damped, -maxShiftSemitones, maxShiftSemitones) * 10000,
  ) / 10000;

  return {
    enabled: true,
    voicedMedianHz: input.voicedMedianHz,
    pullStrengthEta,
    maxShiftSemitones,
    tonalProtected,
    target,
    appliedShiftSemitones,
  };
}

/**
 * Pure-TypeScript Time-Domain Pitch-Synchronous Overlap-Add (TD-PSOLA; Moulines & Charpentier, 1990).
 *
 * Extracts `2 * T_0` Hann-windowed pitch-period grains centered on consistent-polarity glottal
 * peaks and repositions them at `T_syn = T_0 / 2^(semitoneShift/12)` while passing unvoiced
 * consonants unchanged, keeping vocal-tract formants invariant.
 */
export function tdPsolaPitchShift(
  input: Float32Array | Float64Array,
  sampleRate: number = 48000,
  semitoneShift: number = 0,
  options?: YinTrackerOptions,
): Float32Array {
  const totalLen = input.length;
  const out = Float32Array.from(input);
  if (totalLen < 128 || Math.abs(semitoneShift) < 1e-4) {
    return out;
  }

  const frames = trackYinF0Frames(input, sampleRate, options);
  if (frames.length === 0) return out;

  const winSamples = Math.max(32, Math.round(0.040 * sampleRate));
  const hopSamples = Math.max(8, Math.round(0.010 * sampleRate));
  const bounds = inferGenderBounds(options?.voiceId, options?.gender);
  const minF0 = Math.max(35, options?.minF0Hz ?? bounds.minF0Hz);
  const maxF0 = Math.min(800, Math.max(minF0 + 20, options?.maxF0Hz ?? bounds.maxF0Hz));
  const tauMin = Math.max(4, Math.floor(sampleRate / maxF0));
  const tauMax = Math.max(tauMin + 2, Math.ceil(sampleRate / minF0));

  // Smooth voiced F0 track with 3-point median filter and bridge single-frame dropouts
  const f0Smooth = new Float64Array(frames.length);
  const isVoiced = new Uint8Array(frames.length);
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].voiced && frames[i].f0Hz > 0) {
      isVoiced[i] = 1;
      const neighbors: number[] = [frames[i].f0Hz];
      if (i > 0 && frames[i - 1].voiced) neighbors.push(frames[i - 1].f0Hz);
      if (i + 1 < frames.length && frames[i + 1].voiced) neighbors.push(frames[i + 1].f0Hz);
      neighbors.sort((a, b) => a - b);
      f0Smooth[i] = neighbors[Math.floor(neighbors.length / 2)];
    }
  }
  for (let i = 1; i < frames.length - 1; i++) {
    if (!isVoiced[i] && isVoiced[i - 1] && isVoiced[i + 1]) {
      const ratio = f0Smooth[i + 1] / f0Smooth[i - 1];
      if (ratio > 0.8 && ratio < 1.25) {
        isVoiced[i] = 1;
        f0Smooth[i] = 0.5 * (f0Smooth[i - 1] + f0Smooth[i + 1]);
      }
    }
  }

  // Collect contiguous voiced frame spans
  const spans: Array<{ fStart: number; fEnd: number }> = [];
  let idx = 0;
  while (idx < frames.length) {
    if (!isVoiced[idx]) {
      idx++;
      continue;
    }
    const fStart = idx;
    while (idx < frames.length && isVoiced[idx]) idx++;
    spans.push({ fStart, fEnd: idx - 1 });
  }
  if (spans.length === 0) return out;

  const beta = Math.pow(2, semitoneShift / 12);

  const localF0AtSample = (sampleIdx: number, fStart: number, fEnd: number): number => {
    const fFloat = clamp((sampleIdx - winSamples / 2) / hopSamples, fStart, fEnd);
    const f0Idx = Math.floor(fFloat);
    const f1Idx = Math.min(fEnd, f0Idx + 1);
    const frac = fFloat - f0Idx;
    const v0 = f0Smooth[f0Idx] || f0Smooth[fStart];
    const v1 = f0Smooth[f1Idx] || v0;
    return v0 + frac * (v1 - v0);
  };

  for (const { fStart, fEnd } of spans) {
    const vStart = fStart === 0 ? 0 : frames[fStart].startSample;
    const vEnd = fEnd === frames.length - 1
      ? totalLen
      : Math.min(totalLen, frames[fEnd].startSample + winSamples);
    const spanLen = vEnd - vStart;
    if (spanLen < tauMin * 3) continue;

    // Determine dominant glottal peak polarity across the voiced span
    let posPeakSum = 0;
    let negPeakSum = 0;
    let inSqSum = 0;
    for (let i = vStart; i < vEnd; i++) {
      const s = input[i];
      inSqSum += s * s;
      if (s > 0) posPeakSum += s * s * s;
      else negPeakSum += (-s) * (-s) * (-s);
    }
    const pol = posPeakSum >= negPeakSum ? 1.0 : -1.0;
    const spanRms = Math.sqrt(inSqSum / spanLen);
    if (spanRms < 1e-6) continue;

    // Step 1: Pitch-mark (glottal epoch) detection
    const initT0 = clamp(Math.round(sampleRate / localF0AtSample(vStart, fStart, fEnd)), tauMin, tauMax);
    const firstSearchEnd = Math.min(vEnd, vStart + initT0);
    let anchor = vStart;
    let bestAnchorVal = -Infinity;
    for (let i = vStart; i < firstSearchEnd; i++) {
      const val = pol * input[i];
      if (val > bestAnchorVal) {
        bestAnchorVal = val;
        anchor = i;
      }
    }

    const marks: number[] = [anchor];
    let curr = anchor;
    while (curr < vEnd - 1) {
      const t0 = clamp(Math.round(sampleRate / localF0AtSample(curr, fStart, fEnd)), tauMin, tauMax);
      const minNext = curr + Math.max(2, Math.round(0.75 * t0));
      const maxNext = curr + Math.round(1.25 * t0);
      if (minNext >= vEnd) break;

      const searchEnd = Math.min(vEnd - 1, maxNext);
      const expected = curr + t0;
      const radius = Math.max(1, 0.25 * t0);
      let bestIdx = Math.min(vEnd - 1, expected);
      let bestScore = -Infinity;

      for (let n = minNext; n <= searchEnd; n++) {
        const penalty = 0.15 * spanRms * (Math.abs(n - expected) / radius);
        const score = pol * input[n] - penalty;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = n;
        }
      }
      marks.push(bestIdx);
      curr = bestIdx;
    }

    if (marks.length < 3) continue;

    // Step 2: TD-PSOLA 2*T_ana Hann-grain overlap-add at synthesis period T_syn = T_ana / beta
    const synthSpan = new Float64Array(spanLen);
    // Include one leading virtual synthesis mark before marks[0] so vStart..marks[0] is covered
    const firstPeriod = clamp(marks[1] - marks[0], tauMin, tauMax);
    let sPos = marks[0] - firstPeriod / beta;
    while (sPos > vStart - firstPeriod / beta) {
      sPos -= firstPeriod / beta;
    }

    let nearestK = 0;
    while (sPos < vEnd + firstPeriod) {
      while (
        nearestK + 1 < marks.length &&
        Math.abs(marks[nearestK + 1] - sPos) <= Math.abs(marks[nearestK] - sPos)
      ) {
        nearestK++;
      }

      const tk = marks[nearestK];
      const prevDiff = nearestK > 0 ? tk - marks[nearestK - 1] : marks[1] - marks[0];
      const nextDiff = nearestK + 1 < marks.length ? marks[nearestK + 1] - tk : prevDiff;
      const tAna = clamp(Math.round(0.5 * (prevDiff + nextDiff)), tauMin, tauMax);

      const sCenter = Math.round(sPos);
      const halfL = tAna;

      for (let d = -halfL; d <= halfL; d++) {
        const src = tk + d;
        const dst = sCenter + d;
        if (src >= 0 && src < totalLen && dst >= vStart && dst < vEnd) {
          const w = 0.5 * (1.0 + Math.cos((Math.PI * d) / halfL));
          synthSpan[dst - vStart] += w * input[src];
        }
      }

      sPos += tAna / beta;
    }

    // Step 3: Interior RMS match (constant scalar gain preserves LTI formant spectrum) + 5 ms boundary crossfade
    const margin = Math.min(Math.floor(spanLen / 4), initT0);
    let outSq = 0;
    let inInteriorSq = 0;
    const countInterior = Math.max(1, spanLen - 2 * margin);
    for (let i = margin; i < spanLen - margin; i++) {
      outSq += synthSpan[i] * synthSpan[i];
      const orig = input[vStart + i];
      inInteriorSq += orig * orig;
    }
    const outRms = Math.sqrt(outSq / countInterior);
    const inInteriorRms = Math.sqrt(inInteriorSq / countInterior);
    const gain = outRms > 1e-7 ? clamp(inInteriorRms / outRms, 0.35, 2.5) : 1.0;

    const fadeSamples = Math.min(Math.round(0.005 * sampleRate), Math.floor(spanLen / 4));
    const fadeStart = vStart === 0 ? 0 : fadeSamples;
    const fadeEnd = vEnd === totalLen ? 0 : fadeSamples;

    for (let i = 0; i < spanLen; i++) {
      const shifted = synthSpan[i] * gain;
      const orig = input[vStart + i];
      let alpha = 1.0;
      if (fadeStart > 0 && i < fadeStart) {
        alpha = 0.5 * (1.0 - Math.cos((Math.PI * i) / fadeStart));
      } else if (fadeEnd > 0 && i >= spanLen - fadeEnd) {
        const rem = spanLen - 1 - i;
        alpha = 0.5 * (1.0 - Math.cos((Math.PI * rem) / fadeEnd));
      }
      out[vStart + i] = orig * (1.0 - alpha) + shifted * alpha;
    }
  }

  return out;
}

/**
 * Pure-TypeScript LPC Spectral-Envelope Formant Peak Estimator (Levinson-Durbin autocorrelation method).
 *
 * Resamples/decimates to 12 kHz analysis rate (order p = 14) with 0.97 pre-emphasis and Hamming
 * windowing, then locates the prominent vocal-tract resonance peaks (F1, F2, F3) in [220, 4400] Hz.
 */
export function estimateLpcFormants(
  samples: Float32Array | Float64Array,
  sampleRate: number = 48000,
  maxFormants: number = 3,
): number[] {
  if (samples.length < 256) return [];

  // Decimate/resample middle voiced region to ~12 kHz for crisp vocal-tract pole allocation
  const targetRate = 12000;
  const ratio = sampleRate / targetRate;
  const decimatedLen = Math.floor(samples.length / ratio);
  if (decimatedLen < 128) return [];

  // Simple anti-alias boxcar/triangular lowpass prior to decimation
  const dec = new Float64Array(decimatedLen);
  const halfTaps = Math.max(1, Math.round(ratio));
  for (let i = 0; i < decimatedLen; i++) {
    const center = Math.round(i * ratio);
    let acc = 0;
    let wSum = 0;
    for (let k = -halfTaps; k <= halfTaps; k++) {
      const idx = center + k;
      if (idx >= 0 && idx < samples.length) {
        const w = 1 - Math.abs(k) / (halfTaps + 1);
        acc += samples[idx] * w;
        wSum += w;
      }
    }
    dec[i] = wSum > 0 ? acc / wSum : 0;
  }

  // Extract central active window (up to 120 ms = 1440 samples @ 12 kHz)
  const winLen = Math.min(decimatedLen, Math.round(0.120 * targetRate));
  const start = Math.floor((decimatedLen - winLen) / 2);

  // Pre-emphasis (1 - 0.97 z^-1) + Hamming window
  const windowed = new Float64Array(winLen);
  for (let i = 0; i < winLen; i++) {
    const curr = dec[start + i];
    const prev = i > 0 ? dec[start + i - 1] : curr;
    const hamming = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (winLen - 1));
    windowed[i] = (curr - 0.97 * prev) * hamming;
  }

  // Autocorrelation R[0..order]
  const order = 14;
  const r = new Float64Array(order + 1);
  for (let lag = 0; lag <= order; lag++) {
    let sum = 0;
    for (let i = 0; i < winLen - lag; i++) {
      sum += windowed[i] * windowed[i + lag];
    }
    r[lag] = sum;
  }
  if (r[0] <= 1e-12) return [];

  // Levinson-Durbin recursion -> LPC denominator A(z) = 1 + sum_{k=1..order} a[k] z^-k
  const a = new Float64Array(order + 1);
  const aPrev = new Float64Array(order + 1);
  a[0] = 1.0;
  let err = r[0];

  for (let m = 1; m <= order; m++) {
    let acc = r[m];
    for (let k = 1; k < m; k++) {
      acc += a[k] * r[m - k];
    }
    const kappa = -acc / err;
    aPrev.set(a);
    a[m] = kappa;
    for (let k = 1; k < m; k++) {
      a[k] = aPrev[k] + kappa * aPrev[m - k];
    }
    err *= 1.0 - kappa * kappa;
    if (err <= 1e-12) break;
  }

  // Evaluate all-pole LPC log power spectrum on a 2 Hz grid [220..4400 Hz]
  const minHz = 220;
  const maxHz = 4400;
  const stepHz = 2;
  const gridCount = Math.floor((maxHz - minHz) / stepHz) + 1;
  const powerDb = new Float64Array(gridCount);

  for (let g = 0; g < gridCount; g++) {
    const freq = minHz + g * stepHz;
    const w = (2 * Math.PI * freq) / targetRate;
    let re = 1.0;
    let im = 0.0;
    for (let k = 1; k <= order; k++) {
      re += a[k] * Math.cos(w * k);
      im -= a[k] * Math.sin(w * k);
    }
    const magSq = Math.max(1e-12, re * re + im * im);
    powerDb[g] = -10 * Math.log10(magSq);
  }

  const formants: number[] = [];
  for (let g = 1; g < gridCount - 1; g++) {
    if (powerDb[g] > powerDb[g - 1] && powerDb[g] >= powerDb[g + 1]) {
      // Parabolic peak refinement
      const y0 = powerDb[g - 1];
      const y1 = powerDb[g];
      const y2 = powerDb[g + 1];
      const denom = 2 * (2 * y1 - y2 - y0);
      const delta = Math.abs(denom) > 1e-9 ? clamp((y2 - y0) / denom, -0.5, 0.5) : 0;
      const freq = minHz + (g + delta) * stepHz;
      // Enforce minimum 200 Hz separation between distinct formant peaks
      if (formants.length === 0 || freq - formants[formants.length - 1] >= 200) {
        formants.push(Math.round(freq * 10) / 10);
        if (formants.length >= maxFormants) break;
      }
    }
  }

  return formants;
}
