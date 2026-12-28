import type { WebSocket } from "ws";
import type { Assistant } from "./assistant.ts";
import type { RealtimeConfig } from "./realtime.ts";
import { LocalVoiceCall, type LocalLiveConfig } from "./local-call.ts";

export { endAllCalls } from "./calls.ts";

// Preserve the configuration contract without opening a second decision
// channel. Audio adapters must supply transcription and render Astra's reply.
export type LiveConfig = MossLiveConfig | RealtimeConfig | LocalLiveConfig;

export function startCall(phone: WebSocket, deviceId: string, cfg: LiveConfig, assistant: Assistant, log: (m: string) => void): void {
  if (cfg.provider !== "local") {
    phone.close(1008, "Astra requires a transcription-only adapter");
    return;
  }
  new LocalVoiceCall(phone, deviceId, cfg, assistant, log);
}

export interface MossLiveConfig {
  provider?: "moss-live";
  url: string;
  apiKey: string;
  model: string;
  /** Voice id for change_voice; the model's default voice when unset. */
  voice?: string;
  /** Speaking rate, 0.5–1.5 (1 is normal). */
  speed?: number;
  /** Least time between two refreshes of the voice's instructions. */
  refreshGapMs?: number;
}
