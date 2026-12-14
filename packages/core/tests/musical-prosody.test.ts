import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  BOSSA_CLAVE_E5_16,
  CHATTERBOX_TURBO_VERIFIED_TOKENS,
  COMEDIC_VOICE_DIRECTIVE_SCHEMA,
  DEFAULT_MUSICAL_SESSION_SEED,
  JAZZ_ARCHETYPE_PROFILES,
  JAZZ_MODES,
  JAZZ_VOCAL_ARCHETYPES,
  MUSICAL_SESSION_SAMPLE_RATE,
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  PARALINGUISTIC_INTENTS,
  PIPER_SCALE_LIMITS,
  TRESILLO_E3_8,
  bjorklundEuclidean,
  buildMoodProsodyEnvelope,
  buildSynthesisRequest,
  compileMusicalVoiceDirective,
  computeClubStagePreDelayMs,
  computeEqualPowerPanGains,
  computePitchCenteringPlan,
  computeRawSphericalProximityDb,
  computeSwungPocketTiming,
  conditionMusicalStem,
  designRibbonMicEqChain,
  encodePcmWavBuffer,
  estimateAcousticPCenter,
  estimateLpcFormants,
  evaluateRibbonEqMagnitudeDb,
  extractVoidMluRestSlots,
  hzToMidi,
  kokoroSpeedFromLengthScale,
  measureActiveSpeechLoudness,
  measureChannelsLoudness,
  measureRibbonImpulseResponseDb,
  measureTruePeakDbtp,
  measureWavLoudness,
  midiToHz,
  mulberry32,
  normalizeActiveSpeechWavToLufs,
  panMonoToStereoEqualPower,
  parseDialogue,
  parsePcmWavBuffer,
  parseSsmlLite,
  renderSharedClubReverbStereo,
  resampleMonoPcm,
  resolveChordScaleTargets,
  resolveStanzaHarmonicTargets,
  resolveVoiceOrPreset,
  runPlan,
  schedulePocketSlot,
  selectHarmonicTargetMidi,
  tdPsolaPitchShift,
  trackVoicedMedianF0,
  validateMusicalVoiceDirective,
  validateVoiceProsodyDirective,
  type MusicalVoiceDirective,
} from "../src/index.js";

/**
 * Synthesize a source-filter vowel at 48 kHz using a band-limited glottal impulse train
 * passed through three 2nd-order vocal-tract formant resonators (F1, F2, F3).
 * Because formants come from fixed vocal-tract resonators rather than F0 harmonics alone,
 * LPC formant invariance under TD-PSOLA vs naive resampling is genuinely tested.
 */
function synthesizeSourceFilterVowel(options: {
  readonly f0Hz: number;
  readonly durationMs: number;
  readonly sampleRate?: number;
  readonly formantsHz?: readonly [number, number, number];
  readonly bandwidthsHz?: readonly [number, number, number];
  readonly leadingSilenceMs?: number;
  readonly preNoiseMs?: number;
  readonly preNoiseFreqHz?: number;
  readonly preNoiseAmp?: number;
  readonly preGlideMs?: number;
  readonly attackRampMs?: number;
  readonly amplitude?: number;
}): Float32Array {
  const fs = options.sampleRate ?? 48000;
  const totalSamples = Math.round((options.durationMs / 1000) * fs);
  const leadSamples = Math.round(((options.leadingSilenceMs ?? 0) / 1000) * fs);
  const noiseSamples = Math.round(((options.preNoiseMs ?? 0) / 1000) * fs);
  const glideSamples = Math.round(((options.preGlideMs ?? 0) / 1000) * fs);
  const attackSamples = Math.max(1, Math.round(((options.attackRampMs ?? 30) / 1000) * fs));
  const formants = options.formantsHz ?? [710, 1240, 2510];
  const bws = options.bandwidthsHz ?? [70, 110, 160];
  const amp = options.amplitude ?? 0.5;

  const excitation = new Float64Array(totalSamples);
  const vowelStart = leadSamples + noiseSamples + glideSamples;

  // Optional unvoiced fricative / plosive VOT aspiration segment (high ZCR)
  if (noiseSamples > 0) {
    const fNoise = options.preNoiseFreqHz ?? 7200;
    const nAmp = options.preNoiseAmp ?? 0.16;
    const rng = mulberry32(20260710);
    for (let i = 0; i < noiseSamples && leadSamples + i < totalSamples; i++) {
      const idx = leadSamples + i;
      const t = idx / fs;
      const env = Math.sin((Math.PI * i) / noiseSamples);
      // High-frequency modulated noise (> 6000 crossings/sec)
      const white = rng() * 2 - 1;
      excitation[idx] = nAmp * env * white * Math.sin(2 * Math.PI * fNoise * t);
    }
  }

  // Optional low-amplitude approximant glide (/r/, /w/, /l/) preceding main vowel rise
  let phase = 0;
  const maxHarm = Math.min(28, Math.floor((fs * 0.42) / options.f0Hz));
  if (glideSamples > 0) {
    for (let i = 0; i < glideSamples && leadSamples + noiseSamples + i < totalSamples; i++) {
      const idx = leadSamples + noiseSamples + i;
      phase += (2 * Math.PI * options.f0Hz) / fs;
      let glottal = 0;
      for (let h = 1; h <= 4; h++) {
        glottal += Math.sin(h * phase) / (h * h);
      }
      excitation[idx] = 0.08 * glottal;
    }
  }

  // Band-limited glottal pulse source with -6 dB/octave spectral tilt
  for (let idx = vowelStart; idx < totalSamples; idx++) {
    const rel = idx - vowelStart;
    const attackEnv = rel < attackSamples
      ? 0.5 * (1 - Math.cos((Math.PI * rel) / attackSamples))
      : 1.0;
    const tailRem = totalSamples - 1 - idx;
    const releaseSamples = Math.round(0.025 * fs);
    const relEnv = tailRem < releaseSamples
      ? 0.5 * (1 - Math.cos((Math.PI * tailRem) / releaseSamples))
      : 1.0;

    phase += (2 * Math.PI * options.f0Hz) / fs;
    let glottal = 0;
    for (let h = 1; h <= maxHarm; h++) {
      glottal += Math.cos(h * phase) / Math.pow(h, 0.85);
    }
    excitation[idx] = attackEnv * relEnv * glottal * 0.12;
  }

  // Parallel/cascade 3-formant all-pole vocal-tract resonator bank (applied to voiced part; unvoiced noise added directly)
  const voicedFiltered = new Float64Array(totalSamples);
  for (let f = 0; f < 3; f++) {
    const r = Math.exp((-Math.PI * bws[f]) / fs);
    const theta = (2 * Math.PI * formants[f]) / fs;
    const a1 = -2 * r * Math.cos(theta);
    const a2 = r * r;
    const b0 = 1 - r;
    const weight = f === 0 ? 1.0 : f === 1 ? 0.72 : 0.48;

    let y1 = 0;
    let y2 = 0;
    for (let i = leadSamples + noiseSamples; i < totalSamples; i++) {
      const y0 = b0 * excitation[i] - a1 * y1 - a2 * y2;
      y2 = y1;
      y1 = y0;
      voicedFiltered[i] += y0 * weight;
    }
  }

  // Normalize voiced peak to `amp` and retain raw high-frequency pre-noise
  let peakVoiced = 0;
  for (let i = leadSamples + noiseSamples; i < totalSamples; i++) {
    const a = Math.abs(voicedFiltered[i]);
    if (a > peakVoiced) peakVoiced = a;
  }
  const scale = peakVoiced > 1e-8 ? amp / peakVoiced : 1.0;

  const out = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    if (i < leadSamples + noiseSamples) {
      out[i] = excitation[i];
    } else {
      out[i] = voicedFiltered[i] * scale;
    }
  }
  return out;
}

describe("Pillar 1 — KTH Swung-Pocket Microtiming, Euclidean Grooves & P-Center Gate (Gates 2 & 3)", () => {
  it("reproduces exact KTH ride-cymbal swing ratios, offbeat shifts, soloist downbeat delays, and BUR clamping across 82–310 BPM", () => {
    const expectedRows = [
      { bpm: 82, quarter: 731.71, sr: 3.282, offFull: 194.97, offCool: 146.23, kthLag: 18.90, bur: 2.855 },
      { bpm: 108, quarter: 555.56, sr: 3.022, offFull: 139.65, offCool: 104.74, kthLag: 17.51, bur: 2.569 },
      { bpm: 132, quarter: 454.55, sr: 2.782, offFull: 107.08, offCool: 80.31, kthLag: 16.22, bur: 2.332 },
      { bpm: 180, quarter: 333.33, sr: 2.302, offFull: 65.71, offCool: 49.28, kthLag: 13.65, bur: 1.909 },
      { bpm: 240, quarter: 250.00, sr: 1.702, offFull: 32.47, offCool: 24.35, kthLag: 10.44, bur: 1.428 },
      { bpm: 310, quarter: 193.55, sr: 1.002, offFull: 0.09, offCool: 0.07, kthLag: 6.68, bur: 0.872 },
    ];

    for (const row of expectedRows) {
      const full = computeSwungPocketTiming(
        { bpm: row.bpm, timeSignature: [4, 4], kSwing: 1.0 },
        "beat_poet",
        1.0, // kArch = 1.0 baseline check
      );
      const cool = computeSwungPocketTiming(
        { bpm: row.bpm, timeSignature: [4, 4], kSwing: 0.75 },
        "beat_poet",
        1.0,
      );

      expect(full.quarterIoiMs).toBeCloseTo(row.quarter, 1);
      expect(full.srGrid).toBeCloseTo(row.sr, 3);
      expect(full.dtOffbeatMs).toBeCloseTo(row.offFull, 1);
      expect(cool.dtOffbeatMs).toBeCloseTo(row.offCool, 1);
      expect(full.kthBaselineDownbeatDelayMs).toBeCloseTo(row.kthLag, 1);
      expect(full.effectiveBur).toBeCloseTo(row.bur, 2);
    }

    // Clamping non-inverted BUR at 310 BPM prevents short-long inversion (< 1.000)
    const clamped310 = computeSwungPocketTiming(
      { bpm: 310, timeSignature: [4, 4], kSwing: 1.0, clampNonInvertedBur: true },
      "midnight_aside",
    );
    expect(clamped310.effectiveBur).toBeCloseTo(1.0, 3);
  });

  it("generates exact Björklund Euclidean E(5,16) 3rd-onset bossa clave and E(3,8) tresillo bitmasks", () => {
    expect(bjorklundEuclidean(5, 16, 2)).toEqual([...BOSSA_CLAVE_E5_16]);
    expect(bjorklundEuclidean(3, 8, 0)).toEqual([...TRESILLO_E3_8]);

    // Verify bossa E(5,16) scheduling when kSwing === 0
    const bossaPlacement = schedulePocketSlot({
      pocket: {
        bpm: 128,
        timeSignature: [4, 4],
        kSwing: 0.0,
        grooveTemplate: "bossa_e5_16",
        restSlot: {
          slotId: "bossa_slot",
          gapStartMs: 0,
          gapEndMs: 3750,
          barStart: 1,
          barSpan: 2,
        },
      },
      archetype: "midnight_aside",
      wavDurationMs: 650,
      preRollMs: 40,
    });
    expect(bossaPlacement).not.toBeNull();
    expect(bossaPlacement!.preClearanceMs).toBeGreaterThanOrEqual(150);
    expect(bossaPlacement!.postClearanceMs).toBeGreaterThanOrEqual(250);
  });

  it("Gate 2 — P-Center Beat Synchronization: aligns vowel nuclei within <= 25 ms of anchor across vowel, approximant, plosive, and sibilant onsets", () => {
    const anchorMs = 2000.0;

    // 1. Vowel-initial ("Easy...": 0 ms noise, 48 ms vocalic rise -> half-rise ~24-30 ms)
    const vowelClip = synthesizeSourceFilterVowel({
      f0Hz: 185,
      durationMs: 360,
      attackRampMs: 48,
      formantsHz: [380, 2150, 2800],
    });
    const estVowel = estimateAcousticPCenter(vowelClip, 48000);
    const trueVowelHalfRiseMs = 24.0;
    const scheduledVowelNucleus = anchorMs - estVowel.preRollMs + trueVowelHalfRiseMs;
    expect(Math.abs(scheduledVowelNucleus - anchorMs)).toBeLessThanOrEqual(25.0);

    // 2. Approximant-initial ("Right...": 6 ms leading silence + 55 ms /r/ glide + 40 ms vowel rise -> half-rise ~75 ms from onset)
    const approxClip = synthesizeSourceFilterVowel({
      f0Hz: 140,
      durationMs: 400,
      leadingSilenceMs: 6,
      preGlideMs: 55,
      attackRampMs: 40,
      formantsHz: [700, 1220, 2450],
    });
    const estApprox = estimateAcousticPCenter(approxClip, 48000);
    expect(estApprox.tOnsetMs).toBeCloseTo(6.0, 0);
    const trueApproxHalfRiseFromOnset = 55 + 20; // 75 ms after onset
    const scheduledApproxNucleus = anchorMs - estApprox.preRollMs + trueApproxHalfRiseFromOnset;
    expect(Math.abs(scheduledApproxNucleus - anchorMs)).toBeLessThanOrEqual(25.0);

    // 3. Aspirated plosive ("Take...": 75 ms VOT aspiration + 40 ms vowel rise -> half-rise ~95 ms)
    const plosiveClip = synthesizeSourceFilterVowel({
      f0Hz: 155,
      durationMs: 400,
      preNoiseMs: 75,
      preNoiseFreqHz: 5600,
      preNoiseAmp: 0.14,
      attackRampMs: 40,
      formantsHz: [480, 1950, 2600],
    });
    const estPlosive = estimateAcousticPCenter(plosiveClip, 48000);
    const truePlosiveHalfRiseFromOnset = 75 + 20; // 95 ms
    const scheduledPlosiveNucleus = anchorMs - estPlosive.preRollMs + truePlosiveHalfRiseFromOnset;
    expect(Math.abs(scheduledPlosiveNucleus - anchorMs)).toBeLessThanOrEqual(25.0);

    // 4. Sibilant-initial ("Soft...": 140 ms high-ZCR /s/ turbulence + 40 ms vowel rise -> half-rise ~160 ms)
    const sibilantClip = synthesizeSourceFilterVowel({
      f0Hz: 145,
      durationMs: 450,
      preNoiseMs: 140,
      preNoiseFreqHz: 7800,
      preNoiseAmp: 0.22,
      attackRampMs: 40,
      formantsHz: [580, 940, 2480],
    });
    const estSibilant = estimateAcousticPCenter(sibilantClip, 48000);
    const trueSibilantHalfRiseFromOnset = 140 + 20; // 160 ms
    const scheduledSibilantNucleus = anchorMs - estSibilant.preRollMs + trueSibilantHalfRiseFromOnset;
    expect(estSibilant.preRollMs).toBeGreaterThan(135);
    expect(Math.abs(scheduledSibilantNucleus - anchorMs)).toBeLessThanOrEqual(25.0);

    // Moraic Japanese safety cap on identical sibilant waveform
    const estJa = estimateAcousticPCenter(sibilantClip, 48000, { voiceId: "jf_alpha" });
    expect(estJa.moraicCapped).toBe(true);
    expect(estJa.preRollMs).toBe(25);
  });

  it("Gate 3 — Void-MLU Zero-Collision Gate: matches Session 001 (82 BPM D Dorian) & 12-bar 180 BPM bebop blues with zero soloist overlap", () => {
    // Fixture A: 4-bar 82 BPM D Dorian modal ballad (Session 001: 11,707.3 ms)
    const balladDurationMs = 4 * 4 * (60000 / 82); // 11707.32 ms
    const balladSoloist = [
      { startMs: 512.0, endMs: 4820.0 },
      { startMs: 7110.0, endMs: 10320.0 },
    ];

    const asideSlots = extractVoidMluRestSlots(balladSoloist, balladDurationMs, {
      archetype: "midnight_aside",
      bpm: 82,
    });
    expect(asideSlots).toHaveLength(2);
    expect(asideSlots[0].gapStartMs).toBeCloseTo(4820.0, 1);
    expect(asideSlots[0].gapEndMs).toBeCloseTo(7110.0, 1);
    expect(asideSlots[1].gapStartMs).toBeCloseTo(10320.0, 1);

    const asidePlacement = schedulePocketSlot({
      pocket: { bpm: 82, timeSignature: [4, 4], kSwing: 0.75 },
      archetype: "midnight_aside",
      wavDurationMs: 940.0,
      preRollMs: 77.0,
      candidateSlots: [asideSlots[0]],
    });
    expect(asidePlacement).not.toBeNull();
    // Bar 3 Beat 1 (s = 0, ~5881.6 ms anchor, ~5804.6 ms WAV start / ~278,623 samples @ 48 kHz)
    expect(asidePlacement!.barNumber).toBe(3);
    expect(asidePlacement!.subdivision8th).toBe(0);
    expect(asidePlacement!.anchorTimeMs).toBeCloseTo(5881.6, 0);
    expect(asidePlacement!.wavStartTimeMs).toBeCloseTo(5804.6, 0);
    expect(asidePlacement!.preClearanceMs).toBeGreaterThanOrEqual(150);
    expect(asidePlacement!.postClearanceMs).toBeGreaterThanOrEqual(250);

    const affirmPlacement = schedulePocketSlot({
      pocket: { bpm: 82, timeSignature: [4, 4], kSwing: 0.75 },
      archetype: "bandstand_affirm",
      wavDurationMs: 340.0,
      preRollMs: 44.0,
      candidateSlots: [asideSlots[1]],
    });
    expect(affirmPlacement).not.toBeNull();
    // Bar 4 Beat 4 (s = 6, ~10,983.5 ms anchor, ~10,939.5 ms WAV start / ~525,098 samples @ 48 kHz)
    expect(affirmPlacement!.barNumber).toBe(4);
    expect(affirmPlacement!.subdivision8th).toBe(6);
    expect(affirmPlacement!.anchorTimeMs).toBeCloseTo(10983.6, 0);
    expect(affirmPlacement!.wavStartTimeMs).toBeCloseTo(10939.6, 0);
    expect(affirmPlacement!.preClearanceMs).toBeGreaterThanOrEqual(150);
    expect(affirmPlacement!.postClearanceMs).toBeGreaterThanOrEqual(250);

    // Fixture B: 12-bar 180 BPM F-major bebop blues (16,000 ms total)
    const bebopDurationMs = 12 * 4 * (60000 / 180); // 16,000 ms
    const bebopSoloist = [
      { startMs: 120, endMs: 3850 },   // Chorus call 1 (bars 1–3)
      { startMs: 5300, endMs: 9150 },  // Chorus call 2 (bars 5–7)
      { startMs: 10600, endMs: 14100 }, // Turnaround phrase (bars 9–11)
    ];

    const bebopSlots = extractVoidMluRestSlots(bebopSoloist, bebopDurationMs, {
      archetype: "bandstand_affirm",
      bpm: 180,
    });
    expect(bebopSlots.length).toBe(3);

    for (const slot of bebopSlots) {
      const placed = schedulePocketSlot({
        pocket: { bpm: 180, timeSignature: [4, 4], kSwing: 1.0 },
        archetype: "bandstand_affirm",
        wavDurationMs: 310,
        preRollMs: 38,
        candidateSlots: [slot],
      });
      expect(placed).not.toBeNull();
      expect(placed!.preClearanceMs).toBeGreaterThanOrEqual(150);
      expect(placed!.postClearanceMs).toBeGreaterThanOrEqual(250);

      for (const note of bebopSoloist) {
        const overlaps = placed!.wavStartTimeMs < note.endMs && placed!.wavEndTimeMs > note.startMs;
        expect(overlaps).toBe(false);
      }
    }
  });
});

describe("Pillar 2 — Harmonic Intonation & TD-PSOLA Formant Invariance Gate (Gate 4)", () => {
  it("Gate 4a — centers bandstand_breath hums within <= 50 cents of active chord Root or 5th and vetoes all b9 avoid notes", () => {
    const testCases = [
      { f0Hz: 135.98, rootPc: 2, quality: "m9", mode: "dorian" as const },      // Dm9 -> D3 (146.83 Hz) or A2/A3
      { f0Hz: 160.00, rootPc: 5, quality: "maj7", mode: "ionian" as const },    // Fmaj7 -> F3 (174.61 Hz)
      { f0Hz: 188.00, rootPc: 7, quality: "13", mode: "mixolydian" as const },  // G13 -> G3 (196.00 Hz)
      { f0Hz: 210.00, rootPc: 9, quality: "7alt", mode: "altered" as const },   // A7alt -> A3 (220.00 Hz, 5th excluded!)
      { f0Hz: 152.00, rootPc: 11, quality: "m7b5", mode: "locrian" as const },  // Bm7b5 -> F3 (b5) or B2
      { f0Hz: 171.00, rootPc: 0, quality: "7sus4", mode: "mixolydian" as const }, // C7sus4 -> G3 or C3 (3rd excluded!)
      { f0Hz: 139.00, rootPc: 4, quality: "7b9", mode: "half_whole_dim" as const }, // E7b9 -> E3 or B2 (9th excluded!)
    ];

    for (const tc of testCases) {
      const humPcm = synthesizeSourceFilterVowel({
        f0Hz: tc.f0Hz,
        durationMs: 420,
        formantsHz: [520, 1180, 2450],
      });
      const beforeTrack = trackVoicedMedianF0(humPcm, 48000, { gender: "male" });
      expect(Math.abs(1200 * Math.log2(beforeTrack.voicedMedianHz / tc.f0Hz))).toBeLessThan(12);

      const harmony = {
        keyRootPc: tc.rootPc,
        mode: tc.mode,
        activeChordRootPc: tc.rootPc,
        activeChordQuality: tc.quality,
      };
      const scaleProfile = resolveChordScaleTargets(harmony, { strictRootFifthLock: true });
      const plan = computePitchCenteringPlan({
        voicedMedianHz: beforeTrack.voicedMedianHz,
        archetype: "bandstand_breath",
        harmony,
        config: { enabled: true, pullStrengthEta: 0.85 },
        voiceId: "am_onyx",
      });

      expect(plan.target).toBeDefined();
      expect(scaleProfile.excludedAvoidPcs).not.toContain(plan.target!.pitchClass);
      expect(["root", "fifth", "flat_fifth"]).toContain(plan.target!.role);

      const shifted = tdPsolaPitchShift(humPcm, 48000, plan.appliedShiftSemitones, {
        gender: "male",
      });
      const afterTrack = trackVoicedMedianF0(shifted, 48000, { gender: "male" });
      const centsError = Math.abs(1200 * Math.log2(afterTrack.voicedMedianHz / plan.target!.targetHz));
      expect(centsError).toBeLessThanOrEqual(50.0);
    }
  });

  it("Gate 4b — preserves prominent LPC vocal-tract formants within < 2.5% drift under TD-PSOLA pitch shifting", () => {
    // 135.98 Hz baritone vowel shifted +1.26 st onto D3 (~146.3 Hz)
    const origVowel = synthesizeSourceFilterVowel({
      f0Hz: 135.98,
      durationMs: 480,
      formantsHz: [710, 1340, 2515],
      bandwidthsHz: [65, 95, 140],
    });

    const shiftedUp = tdPsolaPitchShift(origVowel, 48000, 1.26, { gender: "male" });
    const shiftedDown = tdPsolaPitchShift(origVowel, 48000, -1.80, { gender: "male" });

    const f0Orig = trackVoicedMedianF0(origVowel, 48000, { gender: "male" }).voicedMedianHz;
    const f0Up = trackVoicedMedianF0(shiftedUp, 48000, { gender: "male" }).voicedMedianHz;
    const expectedUpHz = f0Orig * Math.pow(2, 1.26 / 12);
    expect(Math.abs(1200 * Math.log2(f0Up / expectedUpHz))).toBeLessThan(25);

    const formantsOrig = estimateLpcFormants(origVowel, 48000, 3);
    const formantsUp = estimateLpcFormants(shiftedUp, 48000, 3);
    const formantsDown = estimateLpcFormants(shiftedDown, 48000, 3);

    expect(formantsOrig.length).toBeGreaterThanOrEqual(2);
    expect(formantsUp.length).toBeGreaterThanOrEqual(2);
    expect(formantsDown.length).toBeGreaterThanOrEqual(2);

    for (let k = 0; k < Math.min(formantsOrig.length, formantsUp.length); k++) {
      const driftPctUp = (Math.abs(formantsUp[k] - formantsOrig[k]) / formantsOrig[k]) * 100;
      expect(driftPctUp).toBeLessThan(2.5);
    }
    for (let k = 0; k < Math.min(formantsOrig.length, formantsDown.length); k++) {
      const driftPctDown = (Math.abs(formantsDown[k] - formantsOrig[k]) / formantsOrig[k]) * 100;
      expect(driftPctDown).toBeLessThan(2.5);
    }
  });

  it("applies Schellenberg two-factor I-R multi-clause voice-leading across ii–V–I chord changes without octave jumps", () => {
    const clauses = [
      {
        voicedMedianHz: midiToHz(53), // ~F3
        harmony: {
          keyRootPc: 0,
          mode: "dorian" as const,
          activeChordRootPc: 2, // Dm7 (F3 = b3 = MIDI 53)
          activeChordQuality: "m7",
          preferredTargets: ["third" as const, "seventh" as const],
        },
      },
      {
        voicedMedianHz: midiToHz(53),
        harmony: {
          keyRootPc: 0,
          mode: "mixolydian" as const,
          activeChordRootPc: 7, // G13 (B2 = 47 or F3 = 53 b7)
          activeChordQuality: "13",
          preferredTargets: ["third" as const, "seventh" as const],
        },
      },
      {
        voicedMedianHz: midiToHz(53),
        harmony: {
          keyRootPc: 0,
          mode: "ionian" as const,
          activeChordRootPc: 0, // Cmaj7 (E3 = 52 3rd!)
          activeChordQuality: "maj7",
          preferredTargets: ["third" as const, "seventh" as const],
        },
      },
    ];

    const targets = resolveStanzaHarmonicTargets(clauses);
    expect(targets).toHaveLength(3);
    // Smooth guide-tone motion F3 (53) -> F3 (53) -> E3 (52), zero octave jumps
    expect(Math.abs(targets[1].targetMidi - targets[0].targetMidi)).toBeLessThanOrEqual(2);
    expect(Math.abs(targets[2].targetMidi - targets[1].targetMidi)).toBeLessThanOrEqual(2);
    expect(hzToMidi(targets[2].targetHz)).toBeCloseTo(targets[2].targetMidi, 4);
  });
});

describe("Pillar 3 — Club Archetypes, Reciprocal VITS<->Kokoro Speeds & Chatterbox-Turbo Guard", () => {
  it("keeps reciprocal Kokoro speed === round3(1 / piper.lengthScale) and PIPER_SCALE_LIMITS across all 4 archetypes", () => {
    for (const arch of JAZZ_VOCAL_ARCHETYPES) {
      const p = JAZZ_ARCHETYPE_PROFILES[arch];
      expect(p.baseSpeed).toBe(kokoroSpeedFromLengthScale(p.piper.lengthScale));
      expect(p.piper.noiseScale).toBeGreaterThanOrEqual(PIPER_SCALE_LIMITS.minNoiseScale);
      expect(p.piper.noiseScale).toBeLessThanOrEqual(PIPER_SCALE_LIMITS.maxNoiseScale);
      expect(p.piper.noiseW).toBeGreaterThanOrEqual(PIPER_SCALE_LIMITS.minNoiseW);
      expect(p.piper.noiseW).toBeLessThanOrEqual(PIPER_SCALE_LIMITS.maxNoiseW);
    }

    expect(JAZZ_MODES).toHaveLength(13);
    expect(PARALINGUISTIC_INTENTS).toHaveLength(9);
    expect(CHATTERBOX_TURBO_VERIFIED_TOKENS).toHaveLength(9);
  });

  it("lowers all 9 ParalinguisticIntent values cleanly and limits Chatterbox-Turbo to <= 2 verified tags per sentence", () => {
    const directive: MusicalVoiceDirective = {
      schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
      archetype: "midnight_aside",
      rawText: "Let that bass walk [whispering] [happy] — right into the bridge.",
      paralinguistics: [
        { position: "pre", intent: "sigh" },
        { position: "pre", intent: "breath_in" },
        { position: "mid_pivot", intent: "chuckle" }, // 3rd tag in same sentence -> capped at 2!
        { position: "post", intent: "beat_pause", durationMs: 450 },
      ],
      pocket: { bpm: 82, timeSignature: [4, 4], kSwing: 0.75 },
    };

    const compiled = compileMusicalVoiceDirective(directive);
    expect(compiled.backends.kokoro.blendSpec).toBe("0.70*bm_george+0.30*am_onyx");
    expect(compiled.backends.chatterboxTurbo.emittedTokens).toEqual(["[sigh]", "[gasp]"]);
    expect(compiled.backends.chatterboxTurbo.text).not.toContain("[whispering]");
    expect(compiled.backends.chatterboxTurbo.text).not.toContain("[chuckle]");
    expect(compiled.backends.kokoro.plainPhoneticText).not.toContain("[sigh]");
    expect(compiled.backends.piper.ssmlLiteText).not.toContain("[sigh]");
  });
});

describe("Pillar 4 — 3-Biquad Ribbon-Mic EQ Transfer, Sub-400 ms Active-Speech LUFS & Club Stage (Gates 5 & 6)", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("Gate 5a — matches physics-derived 3-biquad coefficients and impulse transfer (-13.44 dB @ 50 Hz, +2.47/+0.40 dB @ 190 Hz, -3.65 dB @ 6.5 kHz)", () => {
    // Raw figure-8 spherical-wave proximity equation at 160 Hz
    expect(computeRawSphericalProximityDb(160, 12)).toBeCloseTo(8.37, 1);
    expect(computeRawSphericalProximityDb(160, 18)).toBeCloseTo(5.40, 1);
    expect(computeRawSphericalProximityDb(160, 28)).toBeCloseTo(2.74, 1);

    const chain18 = designRibbonMicEqChain({ virtualMicDistanceCm: 18, hpfHz: 110, rolloffCornerHz: 6500 }, 48000);
    const chain35 = designRibbonMicEqChain({ virtualMicDistanceCm: 35, hpfHz: 110, rolloffCornerHz: 6500 }, 48000);

    // Stage 2 peaking filter gains
    expect(chain18.stage2ProximityGainDb).toBeCloseTo(2.93, 2);
    expect(chain35.stage2ProximityGainDb).toBeCloseTo(0.863, 2);

    // Exact normalized biquad coefficients check
    expect(chain18.hpfStage1.b0).toBeCloseTo(0.98987, 4);
    expect(chain18.proximityStage2.b0).toBeCloseTo(1.00610, 4);
    expect(chain35.proximityStage2.b0).toBeCloseTo(1.00179, 4);
    expect(chain18.besselRolloffStage3.b0).toBeCloseTo(0.12517, 4);

    // Impulse-tested DFT magnitude response vs analytical z-domain response
    const ir50 = measureRibbonImpulseResponseDb(50, { virtualMicDistanceCm: 18 }, 48000);
    const ir190_18 = measureRibbonImpulseResponseDb(190, { virtualMicDistanceCm: 18 }, 48000);
    const ir190_35 = measureRibbonImpulseResponseDb(190, { virtualMicDistanceCm: 35 }, 48000);
    const ir6500 = measureRibbonImpulseResponseDb(6500, { virtualMicDistanceCm: 18 }, 48000);

    expect(Math.abs(ir50 - evaluateRibbonEqMagnitudeDb(50, chain18))).toBeLessThan(0.05);
    expect(Math.abs(ir50 - -13.44)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(ir190_18 - 2.47)).toBeLessThanOrEqual(0.15);
    expect(Math.abs(ir190_35 - 0.40)).toBeLessThanOrEqual(0.15);
    expect(Math.abs(ir6500 - -3.65)).toBeLessThanOrEqual(0.3);
  });

  it("Gate 5b — normalizes 200–350 ms bandstand_affirm clips within ±0.5 LU of 1500 ms beat_poet clips beneath -1.0 dBTP ceiling", () => {
    // 260 ms total buffer containing 40 ms lead silence + 180 ms "Yeah!" burst + 40 ms tail silence
    const shortAffirmPcm = synthesizeSourceFilterVowel({
      f0Hz: 195,
      durationMs: 260,
      leadingSilenceMs: 40,
      attackRampMs: 12,
      amplitude: 0.12,
    });
    // Zero out final 40 ms so active speech is only 180 ms inside a 260 ms short WAV!
    const tailStart = Math.round(0.22 * 48000);
    for (let i = tailStart; i < shortAffirmPcm.length; i++) shortAffirmPcm[i] = 0;

    // 1500 ms beat_poet clip at a completely different initial level
    const longPoetPcm = synthesizeSourceFilterVowel({
      f0Hz: 130,
      durationMs: 1500,
      attackRampMs: 25,
      amplitude: 0.45,
    });

    const shortWav = encodePcmWavBuffer([shortAffirmPcm], 48000, 16);
    const longWav = encodePcmWavBuffer([longPoetPcm], 48000, 16);

    const targetLufs = -19.0;
    const normShort = normalizeActiveSpeechWavToLufs(shortWav, {
      targetLufs,
      maxPeakDbfs: -1.0,
    });
    const normLong = normalizeActiveSpeechWavToLufs(longWav, {
      targetLufs,
      maxPeakDbfs: -1.0,
    });

    const statsShort = measureActiveSpeechLoudness(normShort)!;
    const statsLong = measureActiveSpeechLoudness(normLong)!;

    expect(statsShort.activeSpeechGated).toBe(true);
    expect(statsLong.activeSpeechGated).toBe(false);
    expect(Math.abs(statsShort.integratedLufs - statsLong.integratedLufs)).toBeLessThanOrEqual(0.5);
    expect(statsShort.truePeakDbtp!).toBeLessThanOrEqual(-0.95);
    expect(statsLong.truePeakDbtp!).toBeLessThanOrEqual(-0.95);
  });

  it("preserves 0.00 LU stereo equal-power panning parity and reproduces geometric 3D club stage pre-delays", () => {
    const mono = synthesizeSourceFilterVowel({ f0Hz: 165, durationMs: 800, amplitude: 0.25 });
    const monoStats = measureChannelsLoudness([mono], 48000, { activeSpeechGate: true });

    for (const angle of [-45, -25, -5, 0, 12, 28, 45]) {
      const gains = computeEqualPowerPanGains(angle);
      expect(gains.gainLeft * gains.gainLeft + gains.gainRight * gains.gainRight).toBeCloseTo(1.0, 6);
      const stereo = panMonoToStereoEqualPower(mono, angle);
      const stereoStats = measureChannelsLoudness(stereo, 48000, { activeSpeechGate: true });
      expect(Math.abs(stereoStats.integratedLufs - monoStats.integratedLufs)).toBeLessThanOrEqual(0.05);
    }

    // Verified geometric first-reflection pre-delays in the 9.0m x 11.0m club (listener @ 3.5m off stage lip)
    expect(computeClubStagePreDelayMs(0.0, 1.1)).toBe(16.1);  // Front vocal (beat_poet / midnight_aside)
    expect(computeClubStagePreDelayMs(0.4, 2.9)).toBe(12.6);  // Bass bandstand (bandstand_affirm / upright bass)
    expect(computeClubStagePreDelayMs(-1.8, 2.5)).toBe(9.1);  // Piano bench (bandstand_breath / grand piano)
    expect(computeClubStagePreDelayMs(1.9, 3.6)).toBe(7.8);   // Back-right drums
  });

  it("Gate 6 — End-to-End 8-bar D Dorian (82 BPM) & F-major bebop ii–V–I–VI7alt (180 BPM) stem export + shared RT60=0.72s club mix", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsb-jazz-gate6-"));

    // Simulate 24 kHz Kokoro synthesis stem & 22.05 kHz Piper synthesis stem
    const raw24kPcm = resampleMonoPcm(
      synthesizeSourceFilterVowel({
        f0Hz: 135.98,
        durationMs: 960,
        leadingSilenceMs: 6,
        preGlideMs: 50,
        attackRampMs: 36,
        amplitude: 0.28,
      }),
      48000,
      24000,
    );
    const raw24kWav = encodePcmWavBuffer([raw24kPcm], 24000, 16);

    const raw22kPcm = resampleMonoPcm(
      synthesizeSourceFilterVowel({
        f0Hz: 170.0,
        durationMs: 320,
        attackRampMs: 18,
        amplitude: 0.22,
      }),
      48000,
      22050,
    );
    const raw22kWav = encodePcmWavBuffer([raw22kPcm], 22050, 16);

    // Session A: 8-bar D Dorian modal ballad (82 BPM, kSwing = 0.75)
    const dorianDirective: MusicalVoiceDirective = {
      schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
      sessionSeed: DEFAULT_MUSICAL_SESSION_SEED,
      cueId: "dorian_01_aside",
      archetype: "midnight_aside",
      rawText: "Right there.",
      pocket: { bpm: 82, timeSignature: [4, 4], kSwing: 0.75 },
      harmony: {
        keyRootPc: 2, // D
        mode: "dorian",
        activeChordRootPc: 2,
        activeChordQuality: "m9",
        preferredTargets: ["root", "third", "seventh"],
      },
      pitchCentering: { enabled: true },
      mix: { exportDryStem: true },
    };

    const dorianResult = await conditionMusicalStem({
      rawWav: raw24kWav,
      directive: dorianDirective,
      voiceUsed: "bm_george",
      soloistNotes: [
        { startMs: 512, endMs: 4820 },
        { startMs: 7110, endMs: 14500 },
      ],
      timelineDurationMs: 8 * 4 * (60000 / 82),
      outputDir: tempDir,
    });

    expect(dorianResult.receipt.sampleRate).toBe(MUSICAL_SESSION_SAMPLE_RATE);
    expect(dorianResult.receipt.pocket.preClearanceMs).toBeGreaterThanOrEqual(150);
    expect(dorianResult.receipt.pocket.postClearanceMs).toBeGreaterThanOrEqual(250);
    expect(dorianResult.receipt.loudness.ribbonLufs).toBeCloseTo(-20.5, 0);
    expect(dorianResult.receipt.loudness.ribbonTruePeakDbtp).toBeLessThanOrEqual(-0.95);
    expect(dorianResult.receipt.artifacts).toBeDefined();

    const dryOnDisk = await readFile(dorianResult.receipt.artifacts!.dryWavPath);
    const ribbonOnDisk = await readFile(dorianResult.receipt.artifacts!.ribbonDryWavPath);
    const receiptOnDisk = JSON.parse(
      await readFile(dorianResult.receipt.artifacts!.receiptJsonPath, "utf8"),
    );

    expect(createHash("sha256").update(dryOnDisk).digest("hex")).toBe(
      dorianResult.receipt.hashes.drySha256,
    );
    expect(createHash("sha256").update(ribbonOnDisk).digest("hex")).toBe(
      dorianResult.receipt.hashes.ribbonSha256,
    );
    expect(receiptOnDisk.cueId).toBe("dorian_01_aside");
    expect(parsePcmWavBuffer(ribbonOnDisk)?.bitsPerSample).toBe(24);

    // Session B: F-major bebop ii–V–I–VI7alt (180 BPM, kSwing = 1.0, D7alt turnaround shout)
    const bebopDirective: MusicalVoiceDirective = {
      schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
      cueId: "bebop_02_affirm",
      archetype: "bandstand_affirm",
      rawText: "Yeah!",
      pocket: {
        bpm: 180,
        timeSignature: [4, 4],
        kSwing: 1.0,
        restSlot: {
          slotId: "turnaround_bar4",
          gapStartMs: 3800,
          gapEndMs: 5333.3,
          barStart: 4,
          barSpan: 1,
        },
      },
      harmony: {
        keyRootPc: 5, // F major
        mode: "altered",
        activeChordRootPc: 2, // VI7alt = D7alt
        activeChordQuality: "7alt",
      },
      pitchCentering: { enabled: true },
      mix: { exportDryStem: true },
    };

    const bebopResult = await conditionMusicalStem({
      rawWav: raw22kWav,
      directive: bebopDirective,
      voiceUsed: "am_fenrir",
      outputDir: tempDir,
    });

    expect(bebopResult.receipt.loudness.activeSpeechGated).toBe(true);
    expect(bebopResult.receipt.loudness.ribbonLufs).toBeCloseTo(-19.0, 0);
    // D7alt excludes natural 5th (A = pc 9) and natural 4th (G = pc 7)
    expect([7, 9]).not.toContain((bebopResult.receipt.pitch.targetMidi ?? 0) % 12);

    // Render shared RT60 = 0.72 s club stereo room reverb mix and verify 0 NaNs / 0 clipped samples
    const clubMix = renderSharedClubReverbStereo(dorianResult.stereoChannels, {
      preDelayMs: dorianResult.receipt.stage.preDelayMs,
      roomSendDb: dorianResult.receipt.stage.roomSendDb,
      rt60Sec: 0.72,
    });
    for (const ch of clubMix) {
      for (let i = 0; i < ch.length; i++) {
        expect(Number.isFinite(ch[i])).toBe(true);
        expect(Math.abs(ch[i])).toBeLessThan(1.0);
      }
    }
    expect(measureTruePeakDbtp(clubMix)).toBeLessThan(0.0);
  });

  it("wires MusicalVoiceDirective and VoiceProsodyDirective cleanly through validate, buildSynthesisRequest, parseDialogue, and runPlan", async () => {
    // Archetype shorthand in resolveVoiceOrPreset & parseDialogue
    const resolved = resolveVoiceOrPreset("midnight_aside");
    expect(resolved.source).toBe("archetype");
    expect(resolved.voice.id).toBe("bm_george");
    expect(resolved.speed).toBe(0.862);

    const sheet = parseDialogue("Host: Let that bass walk.\nDrummer: Yeah!", {
      cast: {
        Host: { archetype: "midnight_aside" },
        Drummer: "bandstand_affirm",
      },
    });
    expect(sheet.cast.get("Host")).toBe("bm_george");
    expect(sheet.cast.get("Drummer")).toBe("am_fenrir");

    // Discriminated union validation
    const comedic = validateVoiceProsodyDirective({
      schemaVersion: COMEDIC_VOICE_DIRECTIVE_SCHEMA,
      mood: "dry",
      plainText: "Still works.",
      ssmlLiteText: "Still works.",
      prosody: buildMoodProsodyEnvelope("dry"),
    });
    expect(comedic.schemaVersion).toBe(COMEDIC_VOICE_DIRECTIVE_SCHEMA);

    const musical = validateMusicalVoiceDirective({
      schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
      archetype: "beat_poet",
      rawText: "Midnight smoke over fifty-second street.",
      paralinguistics: [{ position: "pre", intent: "sigh" }],
      pocket: { bpm: 96, timeSignature: [4, 4], kSwing: 0.85 },
    });
    expect(validateVoiceProsodyDirective(musical).schemaVersion).toBe(MUSICAL_VOICE_DIRECTIVE_SCHEMA);

    // Mandarin buildSynthesisRequest tonal adaptation check
    const zhReq = buildSynthesisRequest({
      musicalDirective: musical,
      voice: "zf_xiaobei",
    });
    expect(zhReq.archetype).toBe("beat_poet");
    expect(zhReq.prosody?.pitchShiftSemitones).toBe(0);

    // Orchestrator runPlan with musicalDirective conditioning
    const plan = parseSsmlLite('<speak>First line.<break time="300ms"/>Second line.</speak>');
    const vowelWav24k = encodePcmWavBuffer(
      [
        resampleMonoPcm(
          synthesizeSourceFilterVowel({ f0Hz: 140, durationMs: 420, amplitude: 0.25 }),
          48000,
          24000,
        ),
      ],
      24000,
      16,
    );
    const planRes = await runPlan({
      plan,
      synthesize: async () => ({
        audioBytesBase64: vowelWav24k.toString("base64"),
        durationMs: 420,
        sampleRate: 24000,
        format: "wav",
      }),
      options: {
        artifactMode: "base64",
        concat: true,
        preserveProsodyEvents: true,
        musicalDirective: musical,
        voiceUsed: "am_michael",
      },
    });
    expect(planRes.musicalReceipt).toBeDefined();
    expect(planRes.musicalReceipt?.sampleRate).toBe(48000);
    expect(measureWavLoudness(Buffer.from(planRes.concatBase64!, "base64"))?.sampleRate).toBe(48000);

    // Also verify runPlan single-chunk base64 & path-mode musicalDirective execution
    tempDir = await mkdtemp(join(tmpdir(), "vsb-runplan-jazz-"));
    const singlePlan = parseSsmlLite("<speak>Single chorus remark.</speak>");
    const singleBase64Res = await runPlan({
      plan: singlePlan,
      synthesize: async () => ({
        audioBytesBase64: vowelWav24k.toString("base64"),
        durationMs: 420,
        sampleRate: 24000,
        format: "wav",
      }),
      options: {
        artifactMode: "base64",
        musicalDirective: musical,
        voiceUsed: "bf_emma",
      },
    });
    expect(singleBase64Res.musicalReceipt?.sampleRate).toBe(48000);

    const pathChunkFile = join(tempDir, "chunk0.wav");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(pathChunkFile, vowelWav24k);
    const singlePathRes = await runPlan({
      plan: singlePlan,
      synthesize: async () => ({
        audioPath: pathChunkFile,
        durationMs: 420,
        sampleRate: 24000,
        format: "wav",
      }),
      options: {
        artifactMode: "path",
        outputDir: tempDir,
        musicalDirective: musical,
        voiceUsed: "am_michael",
      },
    });
    expect(singlePathRes.musicalReceipt?.sampleRate).toBe(48000);

    const multiPathRes = await runPlan({
      plan,
      synthesize: async (_text, idx) => {
        const p = join(tempDir!, `multi_${idx}.wav`);
        await writeFile(p, vowelWav24k);
        return {
          audioPath: p,
          durationMs: 420,
          sampleRate: 24000,
          format: "wav",
        };
      },
      options: {
        artifactMode: "path",
        concat: true,
        preserveProsodyEvents: true,
        outputDir: tempDir,
        musicalDirective: musical,
        voiceUsed: "am_michael",
      },
    });
    expect(multiPathRes.concatPath).toBeDefined();
    expect(multiPathRes.musicalReceipt?.sampleRate).toBe(48000);
  });

  it("validates error guards, 3/4 jazz waltz, tresillo E(3,8), female blends, and multi-line beat_poet stanzas", () => {
    expect(() => validateMusicalVoiceDirective({ schemaVersion: "wrong/v0" })).toThrow();
    expect(() =>
      validateMusicalVoiceDirective({
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        archetype: "unknown_arch",
        rawText: "Hi",
        pocket: { bpm: 100, timeSignature: [4, 4], kSwing: 0.5 },
      }),
    ).toThrow();
    expect(() =>
      validateMusicalVoiceDirective({
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        archetype: "beat_poet",
        rawText: "   ",
        pocket: { bpm: 100, timeSignature: [4, 4], kSwing: 0.5 },
      }),
    ).toThrow();
    expect(() =>
      validateMusicalVoiceDirective({
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        archetype: "beat_poet",
        rawText: "Valid",
        pocket: { bpm: 100, timeSignature: [5, 4], kSwing: 0.5 },
      }),
    ).toThrow();
    expect(() =>
      validateMusicalVoiceDirective({
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        archetype: "beat_poet",
        rawText: "Valid",
        pocket: { bpm: 100, timeSignature: [4, 4], kSwing: 0.5 },
        harmony: { keyRootPc: 0, mode: "bad_mode" as any, activeChordRootPc: 0, activeChordQuality: "m7" },
      }),
    ).toThrow();

    // Female Kokoro blend + multi-line beat_poet stanza + tresillo E(3,8) in 3/4 waltz
    const femaleCompiled = compileMusicalVoiceDirective(
      {
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        sessionSeed: 42,
        archetype: "midnight_aside",
        rawText: "Velvet shadow.\nSecond line on the bridge.",
        paralinguistics: [
          { position: "pre", intent: "hush" },
          { position: "mid_pivot", intent: "groan" },
          { position: "post", intent: "hum_attack" },
          { position: "post", intent: "throat_clear" },
          { position: "post", intent: "laugh" },
        ],
        pocket: {
          bpm: 136,
          timeSignature: [3, 4],
          kSwing: 0.0,
          grooveTemplate: "tresillo_e3_8",
          restSlot: {
            slotId: "waltz_slot",
            gapStartMs: 0,
            gapEndMs: 3600,
            barStart: 1,
            barSpan: 3,
          },
        },
        harmony: {
          keyRootPc: 0,
          mode: "whole_half_dim",
          activeChordRootPc: 0,
          activeChordQuality: "dim7",
        },
      },
      { gender: "female" },
    );
    expect(femaleCompiled.backends.kokoro.blendSpec).toBe("0.65*af_nicole+0.35*af_heart");

    const waltzPlacement = schedulePocketSlot({
      pocket: femaleCompiled.directive.pocket,
      archetype: "beat_poet",
      wavDurationMs: 800,
      preRollMs: 35,
    });
    expect(waltzPlacement).not.toBeNull();
  });
});
