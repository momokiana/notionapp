import { assistantPassageName, assistantPlaybackText, type AssistantItem, type Device } from "@xiaoaixiaoai/protocol";
import type { EventInput } from "../eventlog.ts";
import {
  clip,
  playbackCue,
  extractVoiceMood,
  inferVoiceMood,
  noEmoji,
  normalizeSpokenForTts,
  oneLine,
  streamPrefetchedClauses,
  stripMd,
  type VoiceMood,
} from "./speech.ts";
import { splitSpeakableSentences } from "./local-call.ts";
import type { AssistantHost } from "./assistant-ports.ts";
import { newId } from "./assistant-format.ts";

/** Extracts clean, concise speakable clauses for normal-chat dual-track TTS. */
export function chatSpeechSentences(raw: string): string[] {
  const withoutCode = raw.replace(/```[\s\S]*?```/g, "，代码写在消息里了，").replace(/https?:\/\/\S+/g, "链接");
  const stripped = noEmoji(stripMd(withoutCode).replace(/^\s*(?:[-*•·]|\d+[.)、])\s+/gm, ""));
  const collapsed = oneLine(stripped);
  if (!collapsed) return [];
  return splitSpeakableSentences(collapsed);
}

interface Ports {
  items: () => readonly AssistantItem[];
  closed: () => boolean;
  event: (e: EventInput) => void;
  findVoiceHost: (id?: string) => Device | undefined;
  callVoiceHost: AssistantHost["call"];
  host: Pick<AssistantHost, "toViewers">;
  calls: () => number;
}

export class ChatSpeech {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  private activeChatSpeech: {
    utteranceId: string;
    itemId: string;
    hostId: string;
    reqIds: Set<string>;
    ac: AbortController;
  } | null = null;
  get speaking() {
    return !!this.activeChatSpeech;
  }
  /** Pre-warms local ASR/TTS on the online voice host while no live call is running. */
  warmupVoice(): void {
    if (this.ports.closed() || this.ports.calls() > 0) return;
    const host = this.ports.findVoiceHost();
    if (!host) return;
    void this.ports.callVoiceHost(host.id, "voice.warmup", {}, 90_000).catch(() => {});
  }

  /** Stops any in-flight normal-chat dual-track TTS stream, optionally releasing GPU VRAM. */
  stopFor(itemId: string) {
    if (this.activeChatSpeech?.itemId === itemId) this.stopChatSpeech();
  }

  stopChatSpeech(release = false): void {
    const active = this.activeChatSpeech;
    this.activeChatSpeech = null;
    if (active) {
      active.ac.abort();
      this.ports.host.toViewers({
        type: "assistant_speech",
        itemId: active.itemId,
        utteranceId: active.utteranceId,
        phase: "stop",
      });
      const ids = active.reqIds.size ? [...active.reqIds] : [undefined];
      for (const reqId of ids) {
        void this.ports
          .callVoiceHost(active.hostId, "voice.cancel", reqId ? { requestId: reqId } : {}, 5_000)
          .catch(() => {});
      }
    }
    if (release && this.ports.calls() === 0) {
      const hostId = active?.hostId ?? this.ports.findVoiceHost()?.id;
      if (hostId) {
        void this.ports.callVoiceHost(hostId, "voice.release", {}, 10_000).catch(() => {});
      }
    }
  }

  /** Streams local Aemeath TTS for an assistant or notice item over /v1/ws. */
  speakItem(itemId: string, rawText?: string, explicitMood?: VoiceMood, adviceVersion?: string): { utteranceId: string } | null {
    if (this.ports.closed() || this.ports.calls() > 0) return null;
    const item = this.ports.items().find(x => x.id === itemId);
    if (adviceVersion !== undefined && !item?.dialogue) return null;
    const sourceText = item?.dialogue ? assistantPlaybackText(item, adviceVersion) : rawText ?? item?.text;
    if (!sourceText || (item?.dialogue && rawText !== undefined && rawText.trim() !== sourceText)) return null;
    const { mood: parsedMood, text: cleanSource } = item?.notice
      ? extractVoiceMood(sourceText) : { mood: undefined, text: sourceText };
    const cue = adviceVersion !== undefined ? "下面是我的" + assistantPassageName(item!.dialogue!) + "，不代表收发结果。" :
      item?.via === "voice" ? "" : playbackCue(item?.dialogue);
    const sentences = chatSpeechSentences(cue + cleanSource);
    if (!sentences.length) return null;
    const host = this.ports.findVoiceHost();
    if (!host) return null;

    const mood = explicitMood ?? parsedMood ?? inferVoiceMood(cleanSource);
    this.stopChatSpeech(false);
    const utteranceId = newId("sp");
    const ac = new AbortController();
    const reqIds = new Set<string>();
    const cur: { utteranceId: string; itemId: string; hostId: string; reqIds: Set<string>; ac: AbortController } = {
      utteranceId,
      itemId,
      hostId: host.id,
      reqIds,
      ac,
    };
    this.activeChatSpeech = cur;
    this.ports.host.toViewers({ type: "assistant_speech", itemId, utteranceId, phase: "start", sampleRate: 48_000 });

    const isAborted = () =>
      this.ports.closed() ||
      cur.ac.signal.aborted ||
      this.activeChatSpeech?.utteranceId !== utteranceId ||
      this.ports.calls() > 0;

    void (async () => {
      try {
        const completed = await streamPrefetchedClauses({
          clauses: sentences,
          isAborted,
          onStartReq: (reqId) => {
            reqIds.add(reqId);
          },
          onFinishReq: (reqId) => {
            reqIds.delete(reqId);
          },
          synthesize: (sentence, reqId) => {
            const spoken = normalizeSpokenForTts(sentence) || sentence;
            return this.ports.callVoiceHost(
              host.id,
              "voice.synthesize",
              { requestId: reqId, text: spoken, mood },
              90_000,
            );
          },
          onClause: (_sentence, res) => {
            const sampleRate = res.sampleRate || 48_000;
            for (const pcmBase64 of res.chunksBase64) {
              if (isAborted()) return false;
              this.ports.host.toViewers({
                type: "assistant_speech",
                itemId,
                utteranceId,
                phase: "chunk",
                sampleRate,
                pcmBase64,
              });
            }
            return true;
          },
        });
        if (completed && this.activeChatSpeech?.utteranceId === utteranceId && !cur.ac.signal.aborted) {
          this.activeChatSpeech = null;
          this.ports.host.toViewers({ type: "assistant_speech", itemId, utteranceId, phase: "done" });
        }
      } catch (e) {
        if (this.activeChatSpeech?.utteranceId === utteranceId && !cur.ac.signal.aborted) {
          const msg = clip((e as Error).message, 80);
          this.activeChatSpeech = null;
          this.ports.event({ kind: "voice", level: "warn", msg: `chat speak failed: ${msg}` });
          this.ports.host.toViewers({ type: "assistant_speech", itemId, utteranceId, phase: "stop", error: msg });
        }
      }
    })();

    return { utteranceId };
  }
}
