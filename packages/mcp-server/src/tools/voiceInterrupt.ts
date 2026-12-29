/** voice.interrupt tool — stop/rollback active audio. */

import type { VoiceInterruptResponse } from "@mcptoolshop/voice-soundboard-core";
import type { Backend } from "../backend.js";

export interface InterruptArgs {
  streamId?: string;
  reason?: string;
}

export async function handleInterrupt(
  args: InterruptArgs,
  backend?: Backend,
): Promise<VoiceInterruptResponse> {
  let interrupted = false;
  if (typeof backend?.interrupt === "function") {
    await backend.interrupt();
    interrupted = true;
  }

  return {
    interrupted,
    streamId: args.streamId,
    reason: args.reason ?? "manual",
  };
}
