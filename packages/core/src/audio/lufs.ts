/**
 * Pure-TypeScript ITU-R BS.1770-4 / EBU R128 loudness meter, sub-500 ms Active-Speech
 * K-weighted VAD loudness gate, 4x oversampled true-peak (dBTP) limiter, -18.0 LUFS
 * stem normalizer, and PCM WAV codec helpers (zero external dependencies).
 *
 * Eliminates the ~8 dB vocal stem loudness swing across TTS backends (e.g. Piper vs Kokoro)
 * and prevents +2.80 LU zero-pad over-boosting on sub-400 ms bandstand affirmations.
 */

import { buildWavFile } from "../orchestrator/concat.js";

/** Default target integrated loudness for spoken agent dialogue & comedy stems (EBU R128 speech). */
export const DEFAULT_SPEECH_LUFS = -18.0;

/** Default true-peak ceiling in dBFS / dBTP to prevent inter-sample clipping after positive gain. */
export const DEFAULT_TRUE_PEAK_DBFS = -1.0;

/** Duration threshold (ms) below which Active-Speech 20 ms K-weighted VAD gating engages. */
export const ACTIVE_SPEECH_VAD_THRESHOLD_MS = 500;

/** Relative sub-block VAD gate (-25 dB below peak 20 ms K-weighted sub-block energy). */
export const ACTIVE_SPEECH_VAD_REL_DB = -25.0;

export interface WavLoudnessStats {
  /** Integrated (or active-speech gated) loudness in LUFS (-70.0 for silence). */
  readonly integratedLufs: number;
  /** Sample peak in dBFS (-70.0 for silence). */
  readonly peakDbfs: number;
  /** 4x oversampled inter-sample true peak in dBTP (-70.0 for silence). */
  readonly truePeakDbtp?: number;
  /** True when sub-500 ms 20 ms K-weighted VAD gating was used. */
  readonly activeSpeechGated?: boolean;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sampleCount: number;
}

export interface ParsedPcmWav {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly audioFormat: number; // 1 = PCM int, 3 = IEEE float
  readonly samples: Float64Array; // interleaved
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

/** Precompute 4-phase 12-tap Hann-windowed sinc polyphase interpolator for 4x true-peak metering. */
const TRUE_PEAK_PHASES: ReadonlyArray<Float64Array> = (() => {
  const taps = 12;
  const phases: Float64Array[] = [];
  for (let p = 1; p <= 3; p++) {
    const frac = p / 4; // 0.25, 0.50, 0.75
    const coeffs = new Float64Array(taps);
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      // Sample offsets -5 .. +6 around n: delay = (k - 5) - frac
      const x = k - 5 - frac;
      const sinc = Math.abs(x) < 1e-9 ? 1.0 : Math.sin(Math.PI * x) / (Math.PI * x);
      const winPos = (x + 6) / 12;
      const hann = winPos > 0 && winPos < 1 ? 0.5 * (1 - Math.cos(2 * Math.PI * winPos)) : 0;
      const val = sinc * hann;
      coeffs[k] = val;
      sum += val;
    }
    if (Math.abs(sum) > 1e-9) {
      for (let k = 0; k < taps; k++) coeffs[k] /= sum;
    }
    phases.push(coeffs);
  }
  return phases;
})();

/**
 * Measure 4x oversampled linear true peak across one or more PCM channels (ITU-R BS.1770-4 Annex 2).
 */
export function measureTruePeakLinear(channels: ReadonlyArray<Float32Array | Float64Array>): number {
  let maxPeak = 0;
  for (const ch of channels) {
    const len = ch.length;
    if (len === 0) continue;

    for (let i = 0; i < len; i++) {
      const abs0 = Math.abs(ch[i]);
      if (abs0 > maxPeak) maxPeak = abs0;

      // Only evaluate inter-sample phases near significant local amplitude (> 0.25 * maxPeak)
      if (abs0 < maxPeak * 0.25 && i > 0 && Math.abs(ch[i - 1]) < maxPeak * 0.25) {
        continue;
      }

      for (let p = 0; p < 3; p++) {
        const coeffs = TRUE_PEAK_PHASES[p];
        let acc = 0;
        for (let k = 0; k < 12; k++) {
          const idx = i + k - 5;
          if (idx >= 0 && idx < len) {
            acc += ch[idx] * coeffs[k];
          }
        }
        const absP = Math.abs(acc);
        if (absP > maxPeak) maxPeak = absP;
      }
    }
  }
  return maxPeak;
}

/** Measure 4x oversampled true peak in dBTP (-70.0 for silence). */
export function measureTruePeakDbtp(channels: ReadonlyArray<Float32Array | Float64Array>): number {
  const peak = measureTruePeakLinear(channels);
  if (peak < 1e-7) return -70.0;
  return Math.round(20 * Math.log10(peak) * 100) / 100;
}

/** Parse 16-bit, 24-bit, or 32-bit PCM / IEEE Float WAV buffers into per-channel Float64Arrays. */
export function parsePcmWavBuffer(wav: Buffer): ParsedPcmWav | null {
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
  if (bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) return null;
  if (audioFormat === 3 && bitsPerSample !== 32) return null;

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
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const b0 = dataSlice[bytePos];
        const b1 = dataSlice[bytePos + 1];
        const b2 = dataSlice[bytePos + 2];
        let int24 = b0 | (b1 << 8) | (b2 << 16);
        if (int24 & 0x800000) int24 |= ~0xffffff;
        val = int24 / 8388608.0;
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

/** Encode mono or multi-channel Float32/Float64 PCM arrays into a 16-bit or 24-bit RIFF WAVE Buffer. */
export function encodePcmWavBuffer(
  channelData: ReadonlyArray<Float32Array | Float64Array>,
  sampleRate: number,
  bitsPerSample: 16 | 24 = 16,
): Buffer {
  const channels = Math.max(1, channelData.length);
  const frameCount = channelData[0]?.length ?? 0;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frameCount * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);

  let o = 0;
  buf.write("RIFF", o); o += 4;
  buf.writeUInt32LE(36 + dataSize, o); o += 4;
  buf.write("WAVE", o); o += 4;
  buf.write("fmt ", o); o += 4;
  buf.writeUInt32LE(16, o); o += 4;
  buf.writeUInt16LE(1, o); o += 2; // PCM integer
  buf.writeUInt16LE(channels, o); o += 2;
  buf.writeUInt32LE(sampleRate, o); o += 4;
  buf.writeUInt32LE(sampleRate * blockAlign, o); o += 4;
  buf.writeUInt16LE(blockAlign, o); o += 2;
  buf.writeUInt16LE(bitsPerSample, o); o += 2;
  buf.write("data", o); o += 4;
  buf.writeUInt32LE(dataSize, o); o += 4;

  for (let f = 0; f < frameCount; f++) {
    for (let ch = 0; ch < channels; ch++) {
      const raw = channelData[ch][f] ?? 0;
      const clamped = Math.max(-1.0, Math.min(1.0, Number.isFinite(raw) ? raw : 0));
      if (bitsPerSample === 16) {
        const s16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, s16)), o);
        o += 2;
      } else {
        const s24 = clamped < 0 ? Math.round(clamped * 8388608) : Math.round(clamped * 8388607);
        const c24 = Math.max(-8388608, Math.min(8388607, s24));
        buf[o] = c24 & 0xff;
        buf[o + 1] = (c24 >> 8) & 0xff;
        buf[o + 2] = (c24 >> 16) & 0xff;
        o += 3;
      }
    }
  }

  return buf;
}

export interface MeasureLoudnessOptions {
  /**
   * Engage sub-500 ms Active-Speech K-weighted VAD gating (20 ms sub-blocks at 10 ms hop
   * within -25 dB of peak sub-block energy) to prevent +2.80 LU silence-dilution bias on
   * short bandstand shouts ("Yeah!", "Mm-hmm!"). Default: false on legacy `measureWavLoudness`,
   * true on `measureActiveSpeechLoudness`.
   */
  readonly activeSpeechGate?: boolean;
  /** Compute 4x oversampled inter-sample true peak (`truePeakDbtp`). */
  readonly includeTruePeak?: boolean;
}

/** Measure loudness on raw per-channel PCM arrays using BS.1770-4 or sub-500 ms Active-Speech VAD gating. */
export function measureChannelsLoudness(
  channelData: ReadonlyArray<Float32Array | Float64Array>,
  sampleRate: number,
  options?: MeasureLoudnessOptions,
): WavLoudnessStats {
  const channels = channelData.length;
  const frameCount = channelData[0]?.length ?? 0;
  if (channels === 0 || frameCount === 0) {
    return {
      integratedLufs: -70.0,
      peakDbfs: -70.0,
      ...(options?.includeTruePeak ? { truePeakDbtp: -70.0 } : {}),
      activeSpeechGated: false,
      sampleRate,
      channels,
      sampleCount: 0,
    };
  }

  let peak = 0;
  const f64Channels: Float64Array[] = [];
  for (let ch = 0; ch < channels; ch++) {
    const src = channelData[ch];
    const dst = src instanceof Float64Array ? src : Float64Array.from(src);
    f64Channels.push(dst);
    for (let i = 0; i < dst.length; i++) {
      const abs = Math.abs(dst[i]);
      if (abs > peak) peak = abs;
    }
  }

  if (peak < 1e-7) {
    return {
      integratedLufs: -70.0,
      peakDbfs: -70.0,
      ...(options?.includeTruePeak ? { truePeakDbtp: -70.0 } : {}),
      activeSpeechGated: false,
      sampleRate,
      channels,
      sampleCount: frameCount,
    };
  }

  const peakDbfs = 20 * Math.log10(peak);
  const truePeakDbtp = options?.includeTruePeak ? measureTruePeakDbtp(f64Channels) : undefined;

  const [stage1, stage2] = computeKWeightingFilters(sampleRate);
  const weightedChannels = f64Channels.map((ch) => applyBiquad(applyBiquad(ch, stage1), stage2));

  const durationMs = (frameCount / sampleRate) * 1000;
  const absThreshold = Math.pow(10, (-70.0 + 0.691) / 10);

  // Sub-500 ms Active-Speech K-weighted VAD path (20 ms sub-blocks @ 10 ms hop, -25 dB relative peak gate)
  if (options?.activeSpeechGate && durationMs < ACTIVE_SPEECH_VAD_THRESHOLD_MS) {
    const subBlock = Math.max(1, Math.round(0.020 * sampleRate));
    const subHop = Math.max(1, Math.round(0.010 * sampleRate));
    const subEnergies: number[] = [];

    if (frameCount <= subBlock) {
      let eSum = 0;
      for (let ch = 0; ch < channels; ch++) {
        const w = weightedChannels[ch];
        let sq = 0;
        for (let i = 0; i < frameCount; i++) sq += w[i] * w[i];
        eSum += sq / frameCount;
      }
      if (eSum > 0) subEnergies.push(eSum);
    } else {
      for (let start = 0; start + subBlock <= frameCount; start += subHop) {
        let eSum = 0;
        for (let ch = 0; ch < channels; ch++) {
          const w = weightedChannels[ch];
          let sq = 0;
          for (let i = start; i < start + subBlock; i++) sq += w[i] * w[i];
          eSum += sq / subBlock;
        }
        subEnergies.push(eSum);
      }
    }

    let peakSubEnergy = 0;
    for (const e of subEnergies) {
      if (e > peakSubEnergy) peakSubEnergy = e;
    }
    if (peakSubEnergy <= absThreshold) {
      return {
        integratedLufs: -70.0,
        peakDbfs: Math.round(peakDbfs * 100) / 100,
        ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
        activeSpeechGated: true,
        sampleRate,
        channels,
        sampleCount: frameCount,
      };
    }

    const vadThreshold = Math.max(
      absThreshold,
      peakSubEnergy * Math.pow(10, ACTIVE_SPEECH_VAD_REL_DB / 10),
    );
    const activeBlocks = subEnergies.filter((e) => e >= vadThreshold);
    const meanActive = activeBlocks.reduce((a, b) => a + b, 0) / activeBlocks.length;
    const integratedLufs = -0.691 + 10 * Math.log10(meanActive);

    return {
      integratedLufs: Math.round(integratedLufs * 100) / 100,
      peakDbfs: Math.round(peakDbfs * 100) / 100,
      ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
      activeSpeechGated: true,
      sampleRate,
      channels,
      sampleCount: frameCount,
    };
  }

  // Standard two-stage gated ITU-R BS.1770-4 (400 ms momentary blocks @ 100 ms step)
  const blockFrames = Math.max(1, Math.round(sampleRate * 0.4));
  const hopFrames = Math.max(1, Math.round(sampleRate * 0.1));

  const blockEnergies: number[] = [];
  if (frameCount < blockFrames) {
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

  const aboveAbs = blockEnergies.filter((e) => e > absThreshold);
  if (aboveAbs.length === 0) {
    return {
      integratedLufs: -70.0,
      peakDbfs: Math.round(peakDbfs * 100) / 100,
      ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
      activeSpeechGated: false,
      sampleRate,
      channels,
      sampleCount: frameCount,
    };
  }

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
    ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
    activeSpeechGated: false,
    sampleRate,
    channels,
    sampleCount: frameCount,
  };
}

/** Measure integrated ITU-R BS.1770-4 loudness (LUFS) and peak (dBFS) on a WAV buffer. */
export function measureWavLoudness(
  wav: Buffer,
  options?: MeasureLoudnessOptions,
): WavLoudnessStats | null {
  const parsed = parsePcmWavBuffer(wav);
  if (!parsed) return null;
  return measureChannelsLoudness(parsed.channelData, parsed.sampleRate, options);
}

/**
 * Measure active-speech loudness on a WAV buffer: uses standard two-stage BS.1770-4 on stems >= 500 ms
 * and 20 ms K-weighted VAD sub-block gating (-25 dB relative threshold) on stems < 500 ms,
 * including 4x oversampled true-peak (`truePeakDbtp`).
 */
export function measureActiveSpeechLoudness(wav: Buffer): WavLoudnessStats | null {
  return measureWavLoudness(wav, { activeSpeechGate: true, includeTruePeak: true });
}

export interface NormalizeWavOptions {
  /** Target integrated loudness in LUFS (default: -18.0). */
  readonly targetLufs?: number;
  /** Maximum sample/true-peak ceiling in dBFS / dBTP (default: -1.0). */
  readonly maxPeakDbfs?: number;
  /** Maximum positive boost in dB to avoid amplifying near-silent noise floors (default: 24.0). */
  readonly maxBoostDb?: number;
  /** Engage sub-500 ms Active-Speech 20 ms K-weighted VAD gate. */
  readonly activeSpeechGate?: boolean;
  /** Enforce 4x oversampled true-peak (`dBTP`) ceiling rather than sample-peak only. */
  readonly useTruePeak?: boolean;
  /** Output bit depth (default: 16). */
  readonly bitsPerSample?: 16 | 24;
}

/**
 * Normalize raw mono PCM samples in memory using Active-Speech K-weighted VAD (< 500 ms)
 * or gated BS.1770-4 (>= 500 ms) and 4x oversampled true-peak ceiling (-1.0 dBTP default).
 */
export function normalizeMonoPcmActiveSpeech(
  samples: Float32Array | Float64Array,
  sampleRate: number,
  options?: {
    readonly targetLufs?: number;
    readonly truePeakCeilingDbtp?: number;
    readonly maxBoostDb?: number;
  },
): {
  readonly samples: Float32Array;
  readonly statsAfter: WavLoudnessStats;
  readonly appliedGainDb: number;
} {
  const targetLufs = options?.targetLufs ?? DEFAULT_SPEECH_LUFS;
  const ceilingDbtp = options?.truePeakCeilingDbtp ?? DEFAULT_TRUE_PEAK_DBFS;
  const maxBoostDb = options?.maxBoostDb ?? 24.0;

  const before = measureChannelsLoudness([samples], sampleRate, {
    activeSpeechGate: true,
    includeTruePeak: true,
  });

  if (before.integratedLufs <= -65.0 || before.sampleCount === 0) {
    return {
      samples: Float32Array.from(samples),
      statsAfter: before,
      appliedGainDb: 0,
    };
  }

  const desiredGainDb = Math.min(maxBoostDb, targetLufs - before.integratedLufs);
  let gainLinear = Math.pow(10, desiredGainDb / 20);

  const truePeakBefore = measureTruePeakLinear([samples]);
  const ceilingLinear = Math.pow(10, ceilingDbtp / 20);
  if (truePeakBefore * gainLinear > ceilingLinear && truePeakBefore > 0) {
    gainLinear = ceilingLinear / truePeakBefore;
  }

  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = Math.max(-1.0, Math.min(1.0, samples[i] * gainLinear));
  }

  const statsAfter = measureChannelsLoudness([out], sampleRate, {
    activeSpeechGate: true,
    includeTruePeak: true,
  });

  return {
    samples: out,
    statsAfter,
    appliedGainDb: Math.round(20 * Math.log10(Math.max(1e-9, gainLinear)) * 100) / 100,
  };
}

/**
 * Normalize a PCM WAV buffer to target integrated loudness (-18.0 LUFS default) with a
 * hard peak ceiling (-1.0 dBFS / dBTP default), returning a clean mono PCM WAV buffer.
 * Silent or non-PCM buffers are returned unchanged.
 */
export function normalizeWavToLufs(wav: Buffer, options?: NormalizeWavOptions): Buffer {
  const parsed = parsePcmWavBuffer(wav);
  if (!parsed) return wav;

  // Downmix to mono first so loudness measurement matches output channel count
  const frameCount = parsed.channelData[0]?.length ?? 0;
  if (frameCount === 0) return wav;

  const monoRaw = new Float64Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < parsed.channels; ch++) {
      sum += parsed.channelData[ch][i];
    }
    monoRaw[i] = sum / parsed.channels;
  }

  const stats = measureChannelsLoudness([monoRaw], parsed.sampleRate, {
    activeSpeechGate: options?.activeSpeechGate,
    includeTruePeak: options?.useTruePeak,
  });
  if (stats.integratedLufs <= -65.0 || stats.sampleCount === 0) {
    return wav;
  }

  const targetLufs = options?.targetLufs ?? DEFAULT_SPEECH_LUFS;
  const maxPeakDbfs = options?.maxPeakDbfs ?? DEFAULT_TRUE_PEAK_DBFS;
  const maxBoostDb = options?.maxBoostDb ?? 24.0;

  const desiredGainDb = Math.min(maxBoostDb, targetLufs - stats.integratedLufs);
  let gainLinear = Math.pow(10, desiredGainDb / 20);

  const mono = new Float64Array(frameCount);
  let peakAfterGain = 0;

  for (let i = 0; i < frameCount; i++) {
    const val = monoRaw[i] * gainLinear;
    mono[i] = val;
    const abs = Math.abs(val);
    if (abs > peakAfterGain) peakAfterGain = abs;
  }

  if (options?.useTruePeak) {
    peakAfterGain = Math.max(peakAfterGain, measureTruePeakLinear([mono]));
  }

  const peakLimitLinear = Math.pow(10, maxPeakDbfs / 20);
  if (peakAfterGain > peakLimitLinear && peakAfterGain > 0) {
    const scale = peakLimitLinear / peakAfterGain;
    gainLinear *= scale;
    for (let i = 0; i < frameCount; i++) {
      mono[i] *= scale;
    }
  }

  const bits = options?.bitsPerSample ?? 16;
  if (bits === 24) {
    return encodePcmWavBuffer([mono], parsed.sampleRate, 24);
  }

  const pcm16 = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i++) {
    const clamped = Math.max(-1.0, Math.min(1.0, mono[i]));
    const intVal = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, intVal)), i * 2);
  }

  return buildWavFile(pcm16, parsed.sampleRate);
}

/**
 * Normalize a WAV stem using Active-Speech K-weighted VAD (< 500 ms) or gated BS.1770-4 (>= 500 ms)
 * and 4x oversampled true-peak limiting (-1.0 dBTP default).
 */
export function normalizeActiveSpeechWavToLufs(
  wav: Buffer,
  options?: Omit<NormalizeWavOptions, "activeSpeechGate" | "useTruePeak">,
): Buffer {
  return normalizeWavToLufs(wav, {
    ...options,
    activeSpeechGate: true,
    useTruePeak: true,
  });
}

/** Generate a 16-bit mono silent PCM WAV buffer of `durationMs` at `sampleRate` (default 24000 Hz). */
export function buildSilenceWav(durationMs: number, sampleRate: number = 24000): Buffer {
  const clampedMs = Math.max(0, Math.round(durationMs));
  const numSamples = Math.round((clampedMs / 1000) * sampleRate);
  const pcm16 = Buffer.alloc(numSamples * 2); // zero-filled
  return buildWavFile(pcm16, sampleRate);
}
