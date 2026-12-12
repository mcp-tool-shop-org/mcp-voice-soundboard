/**
 * Pure-TypeScript ITU-R BS.1770-4 / EBU R128 loudness meter, -18.0 LUFS stem normalizer,
 * and silent PCM WAV pause builder (zero external dependencies).
 *
 * Eliminates the ~8 dB vocal stem loudness swing across TTS backends (e.g. Piper vs Kokoro)
 * before concatenating procedural `[ding]` / `[pop]` / `[tada]` sound effects.
 */

import { buildWavFile } from "../orchestrator/concat.js";

/** Default target integrated loudness for spoken agent dialogue & comedy stems (EBU R128 speech). */
export const DEFAULT_SPEECH_LUFS = -18.0;

/** Default true-peak ceiling in dBFS to prevent inter-sample clipping after positive gain. */
export const DEFAULT_TRUE_PEAK_DBFS = -1.0;

export interface WavLoudnessStats {
  /** Integrated loudness in LUFS (-70.0 for silence). */
  readonly integratedLufs: number;
  /** Sample peak in dBFS (-70.0 for silence). */
  readonly peakDbfs: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sampleCount: number;
}

interface ParsedPcmWav {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly audioFormat: number; // 1 = PCM int, 3 = IEEE float
  readonly samples: Float64Array; // mono-downmixed or interleaved
  readonly channelData: Float64Array[];
}

interface BiquadCoeffs {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

/**
 * Compute ITU-R BS.1770-4 K-weighting biquad coefficients for arbitrary sample rates
 * via bilinear transform of the analog Stage 1 (+4 dB high-shelf @ 1681.97 Hz) and
 * Stage 2 (RLB high-pass @ 38.135 Hz) prototypes.
 */
function computeKWeightingFilters(sampleRate: number): [BiquadCoeffs, BiquadCoeffs] {
  // Stage 1: High-shelf pre-filter (acoustic head model)
  const f0Shelf = 1681.974450955533;
  const gDb = 3.999843853973347;
  const qShelf = 0.7071752369554196;
  const k1 = Math.tan((Math.PI * f0Shelf) / sampleRate);
  const vh = Math.pow(10, gDb / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0_1 = 1 + k1 / qShelf + k1 * k1;
  const stage1: BiquadCoeffs = {
    b0: (vh + (vb * k1) / qShelf + k1 * k1) / a0_1,
    b1: (2 * (k1 * k1 - vh)) / a0_1,
    b2: (vh - (vb * k1) / qShelf + k1 * k1) / a0_1,
    a1: (2 * (k1 * k1 - 1)) / a0_1,
    a2: (1 - k1 / qShelf + k1 * k1) / a0_1,
  };

  // Stage 2: RLB revised low-frequency B-weighting high-pass filter
  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const k2 = Math.tan((Math.PI * f0Hp) / sampleRate);
  const a0_2 = 1 + k2 / qHp + k2 * k2;
  const stage2: BiquadCoeffs = {
    b0: 1 / a0_2,
    b1: -2 / a0_2,
    b2: 1 / a0_2,
    a1: (2 * (k2 * k2 - 1)) / a0_2,
    a2: (1 - k2 / qHp + k2 * k2) / a0_2,
  };

  return [stage1, stage2];
}

function applyBiquad(input: Float64Array, c: BiquadCoeffs): Float64Array {
  const out = new Float64Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function parsePcmWav(wav: Buffer): ParsedPcmWav | null {
  if (wav.length < 44) return null;
  if (wav.toString("ascii", 0, 4) !== "RIFF") return null;
  if (wav.toString("ascii", 8, 12) !== "WAVE") return null;

  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let dataSlice: Buffer | null = null;

  let offset = 12;
  while (offset <= wav.length - 8) {
    const chunkId = wav.toString("ascii", offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= wav.length) {
      audioFormat = wav.readUInt16LE(bodyStart);
      channels = Math.max(1, wav.readUInt16LE(bodyStart + 2));
      sampleRate = Math.max(8000, wav.readUInt32LE(bodyStart + 4));
      bitsPerSample = wav.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      const bodyEnd = Math.min(bodyStart + chunkSize, wav.length);
      dataSlice = wav.subarray(bodyStart, bodyEnd);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (!dataSlice) return null;
  if (audioFormat !== 1 && audioFormat !== 3) return null;
  if (bitsPerSample !== 16 && bitsPerSample !== 32) return null;

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * channels;
  const frameCount = Math.floor(dataSlice.length / frameSize);

  const channelData: Float64Array[] = Array.from({ length: channels }, () => new Float64Array(frameCount));
  const interleaved = new Float64Array(frameCount * channels);

  for (let f = 0; f < frameCount; f++) {
    for (let ch = 0; ch < channels; ch++) {
      const bytePos = f * frameSize + ch * bytesPerSample;
      let val = 0;
      if (audioFormat === 1 && bitsPerSample === 16) {
        val = dataSlice.readInt16LE(bytePos) / 32768.0;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        val = dataSlice.readInt32LE(bytePos) / 2147483648.0;
      } else if (audioFormat === 3 && bitsPerSample === 32) {
        val = dataSlice.readFloatLE(bytePos);
      }
      channelData[ch][f] = val;
      interleaved[f * channels + ch] = val;
    }
  }

  return {
    sampleRate,
    channels,
    bitsPerSample,
    audioFormat,
    samples: interleaved,
    channelData,
  };
}

/** Measure integrated ITU-R BS.1770-4 loudness (LUFS) and peak (dBFS) on a WAV buffer. */
export function measureWavLoudness(wav: Buffer): WavLoudnessStats | null {
  const parsed = parsePcmWav(wav);
  if (!parsed) return null;

  const { sampleRate, channels, channelData, samples } = parsed;
  const frameCount = channelData[0]?.length ?? 0;
  if (frameCount === 0) {
    return { integratedLufs: -70.0, peakDbfs: -70.0, sampleRate, channels, sampleCount: 0 };
  }

  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  if (peak < 1e-7) {
    return { integratedLufs: -70.0, peakDbfs: -70.0, sampleRate, channels, sampleCount: frameCount };
  }
  const peakDbfs = 20 * Math.log10(peak);

  const [stage1, stage2] = computeKWeightingFilters(sampleRate);
  const weightedChannels = channelData.map((ch) => applyBiquad(applyBiquad(ch, stage1), stage2));

  const blockFrames = Math.max(1, Math.round(sampleRate * 0.4)); // 400 ms momentary window
  const hopFrames = Math.max(1, Math.round(sampleRate * 0.1));   // 100 ms step (75% overlap)

  const blockEnergies: number[] = [];
  if (frameCount < blockFrames) {
    // Ultra-short utterance (< 400 ms, e.g. 1-word heckle): compute mean square over active non-silent frames
    let energySum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const w = weightedChannels[ch];
      let sq = 0;
      for (let i = 0; i < frameCount; i++) sq += w[i] * w[i];
      energySum += sq / frameCount;
    }
    if (energySum > 0) blockEnergies.push(energySum);
  } else {
    for (let start = 0; start + blockFrames <= frameCount; start += hopFrames) {
      let energySum = 0;
      for (let ch = 0; ch < channels; ch++) {
        const w = weightedChannels[ch];
        let sq = 0;
        for (let i = start; i < start + blockFrames; i++) sq += w[i] * w[i];
        energySum += sq / blockFrames;
      }
      blockEnergies.push(energySum);
    }
  }

  // Absolute gate at -70 LUFS
  const absThreshold = Math.pow(10, (-70.0 + 0.691) / 10);
  const aboveAbs = blockEnergies.filter((e) => e > absThreshold);
  if (aboveAbs.length === 0) {
    return { integratedLufs: -70.0, peakDbfs, sampleRate, channels, sampleCount: frameCount };
  }

  // Relative gate at -10 LU below ungated mean
  const meanAbs = aboveAbs.reduce((a, b) => a + b, 0) / aboveAbs.length;
  const relLufs = -0.691 + 10 * Math.log10(meanAbs) - 10.0;
  const relThreshold = Math.pow(10, (relLufs + 0.691) / 10);
  const gated = aboveAbs.filter((e) => e > relThreshold);
  const finalBlocks = gated.length > 0 ? gated : aboveAbs;

  const meanGated = finalBlocks.reduce((a, b) => a + b, 0) / finalBlocks.length;
  const integratedLufs = -0.691 + 10 * Math.log10(meanGated);

  return {
    integratedLufs: Math.round(integratedLufs * 100) / 100,
    peakDbfs: Math.round(peakDbfs * 100) / 100,
    sampleRate,
    channels,
    sampleCount: frameCount,
  };
}

export interface NormalizeWavOptions {
  /** Target integrated loudness in LUFS (default: -18.0). */
  readonly targetLufs?: number;
  /** Maximum sample peak ceiling in dBFS (default: -1.0). */
  readonly maxPeakDbfs?: number;
  /** Maximum positive boost in dB to avoid amplifying near-silent noise floors (default: 24.0). */
  readonly maxBoostDb?: number;
}

/**
 * Normalize a PCM WAV buffer to target integrated loudness (-18.0 LUFS default) with a
 * hard peak ceiling (-1.0 dBFS default), returning a clean 16-bit mono PCM WAV buffer.
 * Silent or non-PCM buffers are returned unchanged.
 */
export function normalizeWavToLufs(wav: Buffer, options?: NormalizeWavOptions): Buffer {
  const parsed = parsePcmWav(wav);
  if (!parsed) return wav;

  const stats = measureWavLoudness(wav);
  if (!stats || stats.integratedLufs <= -65.0 || stats.sampleCount === 0) {
    return wav;
  }

  const targetLufs = options?.targetLufs ?? DEFAULT_SPEECH_LUFS;
  const maxPeakDbfs = options?.maxPeakDbfs ?? DEFAULT_TRUE_PEAK_DBFS;
  const maxBoostDb = options?.maxBoostDb ?? 24.0;

  const desiredGainDb = Math.min(maxBoostDb, targetLufs - stats.integratedLufs);
  let gainLinear = Math.pow(10, desiredGainDb / 20);

  // Downmix to mono (consistent with voice-soundboard-core's 16-bit mono concatWavFiles contract)
  const frameCount = parsed.channelData[0].length;
  const mono = new Float64Array(frameCount);
  let peakAfterGain = 0;

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < parsed.channels; ch++) {
      sum += parsed.channelData[ch][i];
    }
    const val = (sum / parsed.channels) * gainLinear;
    mono[i] = val;
    const abs = Math.abs(val);
    if (abs > peakAfterGain) peakAfterGain = abs;
  }

  const peakLimitLinear = Math.pow(10, maxPeakDbfs / 20);
  if (peakAfterGain > peakLimitLinear && peakAfterGain > 0) {
    const scale = peakLimitLinear / peakAfterGain;
    gainLinear *= scale;
    for (let i = 0; i < frameCount; i++) {
      mono[i] *= scale;
    }
  }

  const pcm16 = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i++) {
    const clamped = Math.max(-1.0, Math.min(1.0, mono[i]));
    const intVal = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, intVal)), i * 2);
  }

  return buildWavFile(pcm16, parsed.sampleRate);
}

/** Generate a 16-bit mono silent PCM WAV buffer of `durationMs` at `sampleRate` (default 24000 Hz). */
export function buildSilenceWav(durationMs: number, sampleRate: number = 24000): Buffer {
  const clampedMs = Math.max(0, Math.round(durationMs));
  const numSamples = Math.round((clampedMs / 1000) * sampleRate);
  const pcm16 = Buffer.alloc(numSamples * 2); // zero-filled
  return buildWavFile(pcm16, sampleRate);
}
