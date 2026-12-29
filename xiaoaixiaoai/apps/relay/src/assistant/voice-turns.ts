import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import type { EventInput } from "../eventlog.ts";
import { authoredText } from "./conversation-context.ts";
import type { ConversationContext } from "./conversation-context.ts";
import { newId } from "./assistant-format.ts";
import type { AssistantThread } from "./assistant-thread.ts";
import type { OwnerTurn } from "./owner-turn.ts";
import type { RunModel, Script } from "./assistant-ports.ts";
import {
  playbackCue,
  inferVoiceMood,
  type VoiceMood,
} from "./speech.ts";

// A fresh object per connection. Identity binds the utterance to this call,
// while the authenticated device scopes drafts across calls on one phone.
export type VoiceSession = { readonly deviceId: string };
const voiceOwner = (call?: VoiceSession) => call?.deviceId ?? "";
interface Ports {
  thread: Pick<AssistantThread, "signal" | "enqueue" | "put" | "entries">;
  personal: OwnerTurn["respond"];
  owner: (id?: string) => boolean;
  receive: (question: AssistantItem, owner: string, actor: string | undefined) => void;
  signalFor: (question: AssistantItem) => AbortSignal;
  begin: (question: AssistantItem) => void;
  finish: (question: AssistantItem) => void;
  context: Pick<ConversationContext, "remember" | "messagesFromThread" | "speechCheck">;
  run: RunModel;
  now: () => number;
  closed: () => boolean;
  setBusy: (busy: boolean, label?: string) => void;
  event: (e: EventInput) => void;
}
export class VoiceTurns {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }
  clear() {
    this.latest?.controller.abort();
    this.latest = undefined;
    this.voiceSource = undefined;
  }
  // A stored voice note, a provider's task description and a transcript
  // from another call cannot stand in for the current live utterance.
  private latest?: { item: AssistantItem; call?: VoiceSession; controller: AbortController; used: boolean };
  private readonly withdrawn = new WeakSet<AssistantItem>();
  // A transcript may be committed only after playback. Link a brief to that
  // exact utterance, never to an interrupted phrase or the next speaker.
  private voiceSource?: Pick<AssistantItem, "sources" | "replyOrigin" | "dialogue" | "supervisionId"> & {
    publication?: Awaited<ReturnType<RunModel>>["publication"];
    consulted?: Awaited<ReturnType<RunModel>>["consulted"];
    aside?: string;
    cueLength: number;
    citationCurrent?: () => boolean;
    current?: () => boolean;
    onWithdraw?: () => void;
    turnId?: string;
    request: AssistantItem;
    text: string;
    signal: AbortSignal;
  };

  withdraw(owner: string, version: string) {
    const link = this.voiceSource;
    if (!link?.dialogue || link.dialogue.deviceId !== owner) return;
    if (link.dialogue.version !== version && link.current?.() !== false) return;
    // Keep the fence on this exact utterance after cancellation, including
    // across the next turn and late or repeated playback acknowledgements.
    this.withdrawn.add(link.request);
    this.voiceSource = undefined;
    link.onWithdraw?.();
  }

  private playback(request: AssistantItem, run: Omit<Awaited<ReturnType<RunModel>>, "steps" | "tools" | "actions">,
    signal: AbortSignal, turnId?: string, onWithdraw?: () => void): Script {
    const cue = playbackCue(run.dialogue);
    const say = cue + run.text;
    const current = run.dialogue?.quotationOf ? run.citationCurrent ?? (() => false) : run.dialogue &&
      this.ports.context.speechCheck(run.dialogue.deviceId, request, run.aside ?? run.text);
    this.voiceSource = { request, signal, turnId, text: say, sources: run.sources, replyOrigin: run.replyOrigin,
      dialogue: run.dialogue, citationCurrent: run.citationCurrent, current, onWithdraw, aside: run.aside,
      cueLength: cue.length, publication: run.publication, consulted: run.consulted, supervisionId: run.supervisionId };
    return { say, keep: run.keep ?? "" };
  }

  // Only an actual foreground
  // turn reserves a version for model review, including time in the queue.
  private async enqueue<T>(question: AssistantItem, signal: AbortSignal, task: () => Promise<T>) {
    const release = () => this.ports.finish(question);
    this.ports.begin(question);
    signal.addEventListener("abort", release, { once: true });
    try {
      return await this.ports.thread.enqueue(task);
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  /** Transcript lines from a voice call join the same thread. */
  voiceLine(role: "user" | "assistant", text: string, key?: string, call?: VoiceSession, interrupted = false): AssistantItem | undefined {
    if (!this.ports.owner(call?.deviceId)) return;
    const clean = text.trim();
    if (!clean) return;
    const id = key ? `v-${role}-${key}` : newId(role === "user" ? "u" : "a");
    const old = this.ports.thread.entries.find((x) => x.id === id);
    if (old && role === "assistant") return old;
    if (role === "user" && old?.text === clean) return old;
    const utterance = key && role === "assistant"
      ? this.ports.thread.entries.find(i => i.id === `v-user-${key}`) : undefined;
    const request = role === "assistant" && this.latest && this.latest.call === call
      ? (utterance ?? this.latest.item) : undefined;
    if ((utterance && this.withdrawn.has(utterance)) || (request && this.withdrawn.has(request))) return;
    const link = this.voiceSource;
    if (role === "assistant" && (!request || !link || request !== link.request || link.signal.aborted ||
      (link.turnId !== undefined && link.turnId !== key))) return;
    if (link?.dialogue && request === link.request && link.current?.() === false) {
      this.withdraw(link.dialogue.deviceId, link.dialogue.version);
      return;
    }
    // The caller acknowledges only what actually played. An attachment
    // pasted into an acknowledgement is neither speech nor a new answer.
    this.voiceSource = undefined;
    const matches = role === "assistant" && !interrupted && link && clean === link.text;
    if (role === "assistant" && !matches &&
        !(interrupted && clean.length > 1 && clean.endsWith("…") && link?.text.startsWith(clean.slice(0, -1)))) return;
    const { sources, replyOrigin, dialogue, supervisionId } = matches ? link : {};
    const stored = this.ports.thread.put({
      id,
      ts: old?.ts ?? this.ports.now(),
      role,
      text: matches ? clean : clean.slice(0, 4000),
      via: "voice",
      ...(request?.memoryOnly || old?.memoryOnly ? { memoryOnly: true } : {}),
      ...(sources?.length ? { sources } : {}),
      ...(replyOrigin && { replyOrigin }),
      ...(dialogue && { dialogue }),
      ...(supervisionId && { supervisionId }),
    });
    if (matches && request) this.ports.context.remember(voiceOwner(call), request, stored, link);
    if (role === "user") {
      if (old && this.latest?.item !== old) return stored;
      this.latest?.controller.abort();
      this.latest = { item: stored, call, controller: new AbortController(), used: stored.text !== clean };
      if (stored.text === clean) this.ports.receive(stored, voiceOwner(call), call?.deviceId);
      this.ports.event({ kind: "live.heard", msg: `transcript chars=${clean.length}` });
    }
    return stored;
  }

  /**
   * Work handed over by the voice call. The backend writes the line; the voice
   * says it as it is (4.2): `say` is spoken, `keep` is for follow-up questions.
   */
  async delegate(
    _objective: string,
    context: Array<{ role: string; content: string }>,
    signal: AbortSignal,
    call?: VoiceSession,
  ): Promise<Script> {
    if (signal.aborted) return { say: "", keep: "" };
    const transcript = context.findLast((m) => m.role === "user")?.content.trim() ?? "";
    const latest = this.latest;
    const lastVoice = () => this.ports.thread.entries.findLast((i) => i.role === "user" && i.via === "voice");
    const refused = { say: "我没能核对这次通话里你的原话，请再说一遍。", keep: "" };
    if (
      !latest ||
      latest.used ||
      latest.call !== call ||
      latest.item !== lastVoice() ||
      latest.item.text !== transcript
    )
      return refused;
    // Claim synchronously so duplicate events cannot enqueue a second write.
    latest.used = true;
    signal = AbortSignal.any([signal, this.ports.thread.signal, latest.controller.signal, this.ports.signalFor(latest.item)]);
    const current = latest.item;
    const owner = voiceOwner(call);
    const spoken = authoredText(current.text);
    const stale = () => signal.aborted || this.ports.closed() || current !== lastVoice();
    const task = async (): Promise<Script> => {
      if (stale()) return refused;
      const personal = this.ports.personal(current);
      if (stale()) return refused;
      if (personal) return this.playback(current, { text: personal }, signal);
      // Reuse the local privacy-filtered conversation. No provider-supplied
      // objective or context is copied into the model's prompt or grants.
      const messages = this.ports.context.messagesFromThread(owner, current);
      this.ports.setBusy(true, "语音任务");
      const t0 = Date.now();
      try {
        const run = await this.ports.run(messages, {
          question: current,
          owner,
          occasion: "call",
          signal,
          userText: spoken,
          delegated: true,
        });
        if (stale()) return refused;
        const script = this.playback(current, run, signal);
        // 4.11: how long, and how much the voice was given to say.
        this.ports.event({
          kind: "assistant.turn",
          msg: `voice task ${Date.now() - t0}ms say=${script.say.length} keep=${script.keep.length}`,
          data: {
            occasion: "call",
            ms: Date.now() - t0,
            tools: run.tools.join(",") || undefined,
          },
        });
        return script;
      } catch (e) {
        if (stale()) return refused;
        this.ports.event({
          kind: "assistant.turn",
          level: "error",
          msg: `call task failed after ${Date.now() - t0}ms`,
        });
        throw e;
      } finally {
        this.ports.setBusy(false);
      }
    };
    return this.enqueue(current, signal, task);
  }

  /** Answers one transcribed utterance in a local voice call and returns the clean spoken line. */
  async speakTurn(
    userText: string,
    opts: {
      turnId?: string;
      call?: VoiceSession;
      signal: AbortSignal;
      onStep?: (step: string) => void;
      deferRecord?: boolean;
      onMood?: (mood: VoiceMood) => void;
      onWithdraw?: () => void;
    },
  ): Promise<string> {
    if (opts.signal.aborted) return "";
    const cleanIn = userText.trim();
    if (!cleanIn) return "";
    // Capture the question before queuing. A newer phone message may already
    // be in the shared thread when a slow preceding call releases the queue.
    const owner = voiceOwner(opts.call);
    const question = this.voiceLine("user", cleanIn, opts.turnId, opts.call);
    if (!question || this.latest?.item !== question || this.latest.used || this.latest.call !== opts.call) return "";
    opts = { ...opts, signal: AbortSignal.any([opts.signal, this.ports.thread.signal, this.ports.signalFor(question)]) };
    this.latest.used = true;
    const task = async (): Promise<string> => {
      if (opts.signal.aborted || !question || !this.ports.thread.entries.includes(question) || this.ports.closed())
        return "";
      const messages = this.ports.context.messagesFromThread(owner, question);
      this.ports.setBusy(true, "语音通话");
      const t0 = Date.now();
      let emittedSteps = 0;
      const emitSteps = (steps: string[]) => {
        while (emittedSteps < steps.length) {
          const step = steps[emittedSteps++];
          if (step) opts.onStep?.(step);
        }
      };
      try {
        const personal = this.ports.personal(question);
        if (opts.signal.aborted || this.ports.closed() || !this.ports.thread.entries.includes(question)) return "";
        if (personal) {
          opts.onMood?.("soft");
          this.playback(question, { text: personal }, opts.signal, opts.turnId);
          if (!opts.signal.aborted && !opts.deferRecord) this.voiceLine("assistant", personal, opts.turnId, opts.call);
          return personal;
        }
        const run = await this.ports.run(messages, {
          question,
          owner,
          occasion: "call",
          userText: authoredText(cleanIn),
          signal: opts.signal,
          onDraft: (_text, steps) => emitSteps(steps),
        });
        if (opts.signal.aborted || this.ports.closed() || !this.ports.thread.entries.includes(question)) return "";
        emitSteps(run.steps);
        const { say: cleanOut } = this.playback(question, run, opts.signal, opts.turnId, opts.deferRecord ? opts.onWithdraw : undefined);
        opts.onMood?.(run.mood ?? inferVoiceMood(cleanOut));
        if (!opts.signal.aborted && !opts.deferRecord) this.voiceLine("assistant", cleanOut, opts.turnId, opts.call);
        this.ports.event({
          kind: "assistant.turn",
          msg: `local call ${Date.now() - t0}ms`,
          data: {
            occasion: "call",
            ms: Date.now() - t0,
            tools: run.tools.join(",") || undefined,
          },
        });
        return cleanOut;
      } catch (e) {
        if (!opts.signal.aborted) {
          this.ports.event({
            kind: "assistant.turn",
            level: "error",
            msg: `local call failed after ${Date.now() - t0}ms`,
          });
        }
        if (opts.signal.aborted || this.ports.closed() || !this.ports.thread.entries.includes(question)) return "";
        return this.playback(question, { text: "这轮对话已变化，我先没继续。请再核对一下。" }, opts.signal, opts.turnId).say;
      } finally {
        this.ports.setBusy(false);
      }
    };
    return this.enqueue(question, opts.signal, task);
  }
}
