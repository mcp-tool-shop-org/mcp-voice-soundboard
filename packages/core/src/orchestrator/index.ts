/** Orchestrator module — multi-chunk synthesis pipeline. */

export {
  type SynthesizeFn,
  type PlanSegmentContext,
  type ChunkArtifact,
  type RunPlanOptions,
  type SpeechResult,
  type OrchestratorWarning,
} from "./types.js";

export {
  type RunPlanInput,
  runPlan,
} from "./runner.js";

export {
  type EmotionSynthesisContext,
  type EmotionSynthesizeFn,
  type RunEmotionPlanInput,
  runEmotionPlan,
} from "./emotionRunner.js";

export { concatWavFiles, concatWavBase64, buildWavFile } from "./concat.js";
