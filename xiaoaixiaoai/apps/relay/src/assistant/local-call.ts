/**
 * Real-time voice call backed by the user's own local Windows GPU host
 * (FunASR Paraformer + GPT-SoVITS v2ProPlus) bridged over hostd WebSocket RPCs.
 * Speaks the exact same WebSocket event & PCM protocol as MOSS-Live / OpenAI Realtime.
 */
import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import type { LiveRelayEvent, Notice } from "@xiaoaixiaoai/protocol";
import type { Assistant } from "./assistant.ts";
import type { VoiceSession } from "./voice-turns.ts";
import { claimCall, releaseCall } from "./calls.ts";
import {
  clip, extractVoiceMood, inferVoiceMood, normalizeSpokenForTts, streamPrefetchedClauses, type VoiceMood,
} from "./speech.ts";

export interface LocalLiveConfig {
  provider: "local";
  model: string;
  speed?: number;
  hostId?: string;
}

const INPUT_SAMPLE_RATE = 16_000;
const OUTPUT_SAMPLE_RATE = 48_000;
/** 40 ms at 16 kHz mono PCM16LE = 640 samples = 1280 bytes. */
const VAD_FRAME_BYTES = 1280;
const VAD_START_RMS = 0.010;
const VAD_STOP_RMS = 0.006;
const VAD_START_FRAMES = 3;
const VAD_STOP_FRAMES = 19; // ~760 ms silence hang-time
const VAD_MAX_FRAMES = 500; // 20 s max single utterance
const VAD_PREROLL_FRAMES = 6; // 240 ms pre-roll
const MIN_SPEECH_BYTES = 3200; // >= 100 ms speech required to call ASR

const asBuffer = (d: RawData): Buffer => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d));

function frameRms(buf: Buffer): number {
  const samples = Math.floor(buf.length / 2);
  if (samples <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const s = buf.readInt16LE(i) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

// Bound each synthesis request, not the answer. Use UTF-16 units for both
// the stored offsets and the spoken expansion (e.g. a run of percentages).
const CLAUSE_LIMIT = 120;
const hasWords = /[\p{L}\p{N}_]/u;

function clauseBoundary(text: string, limit: number) {
  // Leave enough of the tail for a separate utterance. Prefer a pause or
  // word break near the limit, then a complete character in unspaced text.
  const end = Math.min(limit, text.length - 6);
  let fallback = 0;
  for (let i = end; i >= end / 2; i--) {
    const left = text[i - 1]!, right = text[i]!;
    if (/[\uDC00-\uDFFF]/.test(right)) continue;
    if (/[\p{Ps}\p{Pi}]/u.test(left) || /[\p{Pe}\p{Pf}\p{M}。，、；：！？.,!?:;]/u.test(right)) continue;
    fallback ||= i;
    if (/[\s\p{Pe}\p{Pf}，、；：,:;]/u.test(left)) return i;
  }
  return fallback || end - Number(/[\uDC00-\uDFFF]/.test(text[end]!));
}

function boundedClauses(text: string) {
  const pieces: string[] = [];
  let limit = CLAUSE_LIMIT;
  while (text) {
    const end = text.length <= limit ? text.length : clauseBoundary(text, limit);
    const piece = text.slice(0, end);
    if (normalizeSpokenForTts(piece).length > CLAUSE_LIMIT) {
      limit = Math.floor(end / 2);
      continue;
    }
    pieces.push(piece);
    text = text.slice(end);
    limit = CLAUSE_LIMIT;
  }
  return pieces;
}

/** Keep the source slices lossless. Only the synthesizer receives normalized
 * speech. Captions, option offsets, citations and the final playback receipt
 * all refer to the exact same published text. */
export function splitSpeakableSentences(text: string): string[] {
  const combined: string[] = [];
  if (!text.trim()) return [];
  for (const [piece] of text.matchAll(/[^。！？!?；;\n]*(?:[。！？!?；;\n]+[\p{Pe}\p{Pf}"']*|$)/gu)) {
    if (!piece) continue;
    // The local worker emits no audio for a punctuation-only request.
    // Keep consecutive delimiters and stand-alone quote marks with speech.
    const previous = combined.at(-1);
    if (previous && (!hasWords.test(piece) || !hasWords.test(previous) || Array.from(previous.trim()).length < 6)) {
      combined[combined.length - 1] += piece;
    } else {
      combined.push(piece);
    }
  }
  if (combined.length > 1 && Array.from(combined.at(-1)!.trim()).length < 4) {
    const tail = combined.pop()!;
    combined[combined.length - 1] = `${combined[combined.length - 1]}${tail}`;
  }
  return combined.flatMap(boundedClauses);
}

/** Chunk receipts arrive in playback order on one socket. A duplicate
 * cannot advance the heard prefix into the next, possibly unrelated clause. */
class Playback {
  text = "";
  sent = 0;
  played = 0;
  sentMs = 0;
  done = false;
  private clauses: { end: number; chunks: number }[] = [];

  append(sentence: string, chunks: number) {
    this.text += sentence;
    this.clauses.push({ end: this.text.length, chunks: this.sent + chunks });
  }

  prefix() {
    const heard = this.clauses.findLast(c => c.chunks <= this.played);
    if (heard) return this.text.slice(0, heard.end).trim();
    // Barge-in during the first clause has no exact word timing. Keep
    // the existing short estimate bounded to that clause and mark it partial.
    const first = this.clauses[0];
    if (!first) return "";
    const chars = Array.from(this.text.slice(0, first.end).trim());
    return chars.slice(0, Math.ceil(chars.length * (this.played ? this.played / first.chunks : 0.25))).join("");
  }
}

export class LocalVoiceCall {
  private readonly id = randomUUID();
  private readonly session: VoiceSession;
  private readonly phone: WebSocket;
  private readonly deviceId: string;
  private readonly cfg: LocalLiveConfig;
  private readonly assistant: Assistant;
  private readonly log: (m: string) => void;
  private readonly hostId: string | undefined;
  private readonly detach: () => void;

  private ready = false;
  private ended = false;
  private micEnabled = true;
  private turnSeq = 0;
  private turnChain: Promise<void> = Promise.resolve();
  private listening?: ReturnType<Assistant["beginVoiceInput"]>;

  // Streaming VAD state over 40 ms 16 kHz mono frames.
  private residual: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private preroll: Buffer[] = [];
  private speechChunks: Buffer[] = [];
  private speechBytes = 0;
  private speechFrames = 0;
  private hitFrames = 0;
  private silenceFrames = 0;
  private userSpeaking = false;

  // Active turn / barge-in cancellation & phone playback tracking.
  private epoch = 0;
  private activeAbort: AbortController | null = null;
  private activeVoiceReqIds = new Set<string>();
  private activeRunId: string | null = null;
  private activeTurnId: string | null = null;
  private playback = new Playback();
  private activeVoiceLineTurnId: string | null = null;
  private activeVoiceLineRecorded = false;
  private playbackTimer: NodeJS.Timeout | null = null;
  private pendingNotices: Array<{ line: string; mood: VoiceMood }> = [];

  constructor(phone: WebSocket, deviceId: string, cfg: LocalLiveConfig, assistant: Assistant, log: (m: string) => void) {
    this.phone = phone;
    this.deviceId = deviceId;
    this.session = { deviceId };
    this.cfg = cfg;
    this.assistant = assistant;
    this.log = log;

    claimCall(this);
    const host = assistant.findVoiceHost(cfg.hostId);
    this.hostId = host?.id;
    this.detach = assistant.attachVoice({ notice: (n) => this.onNotice(n) });

    phone.on("message", (data, binary) => this.onPhoneMessage(data, binary));
    phone.on("close", () => this.stop("手机断开了"));
    phone.on("error", () => this.stop("手机断开了"));

    if (!host) {
      this.fail("电脑未在线或未开启本地语音服务。");
      return;
    }

    this.toPhone({ action: "media.output.configured", data: { sample_rate: OUTPUT_SAMPLE_RATE, channels: 1 } });
    this.toPhone({ action: "relay.state", data: { state: "connecting" } });
    void this.warmup(host.id);
  }

  private toPhone(msg: LiveRelayEvent | { action: string; data?: unknown }): void {
    if (this.phone.readyState === WebSocket.OPEN) {
      this.phone.send(JSON.stringify(msg));
    }
  }

  private async warmup(hostId: string): Promise<void> {
    try {
      await this.assistant.callVoiceHost(hostId, "voice.warmup", {}, 90_000);
      if (this.ended) return;
      this.ready = true;
      this.toPhone({ action: "relay.state", data: { state: "ready" } });
    } catch (e) {
      this.fail(`本地语音启动失败：${clip((e as Error).message, 80)}`);
    }
  }

  private onPhoneMessage(data: RawData, binary: boolean): void {
    if (this.ended) return;
    if (binary) {
      if (!this.ready || !this.micEnabled) return;
      this.feedAudio(asBuffer(data));
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.action === "relay.hangup") {
      this.stop("挂断了");
      return;
    }
    if (msg.action === "ping") {
      this.toPhone({ action: "pong", data: { ...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}) } });
      return;
    }
    if (msg.action === "playback.chunk.completed" || msg.action === "playback.completed" || msg.action === "playback.stopped") {
      const runId = this.activeRunId;
      if (!runId || msg.run_id !== runId || msg.turn_id !== this.activeTurnId) return;
      const audio = this.playback;
      if (msg.action === "playback.chunk.completed") {
        if (audio.played < audio.sent && msg.chunk_id === `${runId}-${audio.played}`) audio.played++;
      } else if (msg.action === "playback.stopped") {
        this.activeAbort?.abort();
        this.finishPlayback(runId, true);
      } else if (audio.done) this.finishPlayback(runId, false);
      return;
    }
    if (msg.action === "mic_state" && typeof msg.enabled === "boolean") {
      this.micEnabled = msg.enabled;
      if (!this.micEnabled) {
        if (this.userSpeaking) this.finishSpeech();
        else {
          this.hitFrames = 0;
          this.preroll = [];
          this.residual = Buffer.alloc(0);
        }
      }
    }
  }

  private feedAudio(chunk: Buffer): void {
    const combined = this.residual.length ? Buffer.concat([this.residual, chunk]) : chunk;
    let offset = 0;
    while (offset + VAD_FRAME_BYTES <= combined.length) {
      const frame = combined.subarray(offset, offset + VAD_FRAME_BYTES);
      offset += VAD_FRAME_BYTES;
      this.processVadFrame(Buffer.from(frame));
    }
    this.residual = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
  }

  private processVadFrame(frame: Buffer): void {
    const rms = frameRms(frame);
    if (!this.userSpeaking) {
      this.preroll.push(frame);
      if (this.preroll.length > VAD_PREROLL_FRAMES) this.preroll.shift();
      if (rms >= VAD_START_RMS) {
        this.hitFrames++;
        if (this.hitFrames >= VAD_START_FRAMES) {
          this.startSpeech();
        }
      } else {
        this.hitFrames = 0;
      }
      return;
    }

    this.speechChunks.push(frame);
    this.speechBytes += frame.length;
    this.speechFrames++;
    if (rms < VAD_STOP_RMS) this.silenceFrames++;
    else this.silenceFrames = 0;

    if (this.silenceFrames >= VAD_STOP_FRAMES || this.speechFrames >= VAD_MAX_FRAMES) {
      this.finishSpeech();
    }
  }

  private startSpeech(): void {
    this.userSpeaking = true;
    this.hitFrames = 0;
    this.silenceFrames = 0;
    this.speechFrames = this.preroll.length;
    this.speechChunks = this.preroll.slice();
    this.speechBytes = this.speechChunks.reduce((n, b) => n + b.length, 0);
    this.preroll = [];
    this.turnSeq++;

    this.interruptActiveTurn();
    this.listening = this.assistant.beginVoiceInput(this.deviceId);
    if (!this.listening) {
      this.fail("手机授权已失效。");
      return;
    }
    this.log(`local-call: speech start turn=${this.turnSeq} dev=${this.deviceId}`);
    this.toPhone({ action: "input.speech.started", data: { turn: this.turnSeq } });
  }

  private finishSpeech(): void {
    if (!this.userSpeaking) return;
    const pcm = Buffer.concat(this.speechChunks);
    const turnNum = this.turnSeq;
    this.userSpeaking = false;
    this.speechChunks = [];
    this.speechBytes = 0;
    this.speechFrames = 0;
    this.silenceFrames = 0;
    this.toPhone({ action: "input.speech.stopped", data: { turn: turnNum } });

    const input = this.listening;
    if (!input || input.signal.aborted || pcm.length < MIN_SPEECH_BYTES) {
      input?.finish();
      this.toPhone({ action: "input.transcript.done", data: { text: "", turn: turnNum } });
      this.drainPendingNotice();
      return;
    }
    const myEpoch = ++this.epoch;
    this.turnChain = this.turnChain
      .then(() => this.handleUtterance(turnNum, pcm, myEpoch, input.signal))
      .finally(input.finish)
      .catch((e) => {
        if (!this.ended) this.log(`local-call: turn error ${(e as Error).message}`);
      });
  }

  private clearPlaybackTimer(): void {
    if (this.playbackTimer) {
      clearTimeout(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  private recordSpokenLine(text: string, interrupted: boolean): void {
    if (this.activeVoiceLineRecorded || !this.activeVoiceLineTurnId) return;
    const clean = text.trim();
    if (!clean) return;
    this.activeVoiceLineRecorded = true;
    this.assistant.voiceLine("assistant", interrupted ? `${clean}…` : clean, this.activeVoiceLineTurnId, this.session, interrupted);
  }

  private beginPlayback(runId: string, turnId: string, line: string | null) {
    this.clearPlaybackTimer();
    this.activeRunId = runId;
    this.activeTurnId = turnId;
    this.activeVoiceLineTurnId = line;
    this.activeVoiceLineRecorded = !line;
    this.activeVoiceReqIds.clear();
    this.playback = new Playback();
    this.activeAbort = new AbortController();
    return this.activeAbort;
  }

  private finishStream(runId: string, ac: AbortController) {
    if (this.activeAbort !== ac) return;
    this.activeAbort = null;
    this.activeVoiceReqIds.clear();
    if (this.activeRunId === runId) {
      const audio = this.playback;
      if (!audio.sent || ac.signal.aborted || this.ended) this.finishPlayback(runId, true);
      else if (!audio.done) this.interruptActiveTurn();
      else {
        // The stream finished; the phone may still be playing. A timer
        // releases a lost receipt, but never vouches for unplayed speech.
        const waitMs = Math.ceil(audio.sentMs) + 1500;
        this.playbackTimer = setTimeout(() => this.finishPlayback(runId, audio.played !== audio.sent), waitMs);
      }
    }
    this.drainPendingNotice();
  }

  private finishPlayback(runId: string, stopped: boolean): void {
    if (runId !== this.activeRunId) return;
    this.clearPlaybackTimer();
    if (!stopped && this.playback.done && this.playback.sent) {
      this.recordSpokenLine(this.playback.text, false);
    }
    this.activeRunId = null;
    this.activeTurnId = null;
    this.playback = new Playback();
    this.activeVoiceLineTurnId = null;
    this.activeVoiceLineRecorded = false;
    this.drainPendingNotice();
  }

  private drainPendingNotice(): void {
    if (this.ended || this.userSpeaking || this.activeAbort || this.activeRunId || !this.pendingNotices.length) return;
    const nextNotice = this.pendingNotices.shift()!;
    const noticeEpoch = ++this.epoch;
    this.turnChain = this.turnChain.then(() => this.speakNotice(nextNotice.line, noticeEpoch, nextNotice.mood)).catch(() => {});
  }

  private interruptActiveTurn(withdrawn = false): void {
    this.epoch++;
    if (!this.activeAbort && !this.activeRunId) return;
    const runId = this.activeRunId;
    const turnId = this.activeTurnId ?? String(this.turnSeq);
    const voiceReqIds = [...this.activeVoiceReqIds];
    const wasAudible = this.playback.sent > 0;
    const partialText = wasAudible && !withdrawn ? this.playback.prefix() : "";
    if (wasAudible && partialText) {
      this.recordSpokenLine(partialText, true);
    }
    this.clearPlaybackTimer();
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.activeRunId = null;
    this.activeTurnId = null;
    this.activeVoiceReqIds.clear();
    this.playback = new Playback();
    this.activeVoiceLineTurnId = null;
    this.activeVoiceLineRecorded = false;

    if (runId) {
      this.toPhone({ action: "response.audio.stop", data: { run_id: runId, turn_id: turnId, reason: "interrupted" } });
      if (wasAudible) {
        this.toPhone({ action: "response.interrupted", data: { run_id: runId, turn_id: turnId, text: partialText } });
      }
    }
    if (this.hostId) {
      for (const voiceReqId of voiceReqIds) {
        void this.assistant.callVoiceHost(this.hostId, "voice.cancel", { requestId: voiceReqId }, 5_000).catch(() => {});
      }
    }
  }

  private async handleUtterance(turnNum: number, pcm: Buffer, myEpoch: number, incoming: AbortSignal): Promise<void> {
    if (this.ended || !this.hostId || myEpoch !== this.epoch) return;
    if (incoming.aborted) {
      this.toPhone({ action: "input.transcript.done", data: { text: "", turn: turnNum } });
      return;
    }
    const runId = randomUUID();
    const turnKey = String(turnNum);
    const voiceLineTurnId = `${this.id}-${turnNum}`;
    const asrReqId = randomUUID().toLowerCase();
    const ac = this.beginPlayback(runId, turnKey, voiceLineTurnId);
    this.activeVoiceReqIds.add(asrReqId);

    let taskId: string | null = null;
    let lastStep = "";
    try {
      const asr = await this.assistant
        .callVoiceHost(
          this.hostId,
          "voice.transcribe",
          { requestId: asrReqId, audioBase64: pcm.toString("base64"), sampleRate: INPUT_SAMPLE_RATE },
          60_000,
        )
        .finally(() => {
          this.activeVoiceReqIds.delete(asrReqId);
        });
      if (this.ended || ac.signal.aborted || myEpoch !== this.epoch || asr.cancelled) return;

      // A typed request or voice note can supersede this call while ASR
      // is pending, even when the call's own epoch has not changed.
      const userText = incoming.aborted ? "" : asr.text.trim();
      this.toPhone({ action: "input.transcript.done", data: { text: userText, turn: turnNum } });
      if (!userText) return;

      let replyMood: VoiceMood | undefined;
      const reply = await this.assistant.speakTurn(userText, {
        turnId: voiceLineTurnId,
        call: this.session,
        signal: ac.signal,
        deferRecord: true,
        onWithdraw: () => {
          if (runId !== this.activeRunId) return;
          this.interruptActiveTurn(true);
          this.drainPendingNotice();
        },
        onMood: (m) => {
          replyMood = m;
        },
        onStep: (step) => {
          if (this.ended || ac.signal.aborted || myEpoch !== this.epoch) return;
          taskId ??= randomUUID();
          lastStep = step;
          this.toPhone({ action: "relay.task", data: { id: taskId, title: step, status: "running" } });
        },
      });
      if (taskId) {
        this.toPhone({ action: "relay.task", data: { id: taskId, title: lastStep || "好了", status: "done" } });
        taskId = null;
      }
      if (this.ended || ac.signal.aborted || myEpoch !== this.epoch || !reply.trim()) return;

      await this.speakReply(reply.trim(), runId, turnKey, ac.signal, myEpoch, replyMood);
      if (this.playback.done && !this.ended && !ac.signal.aborted && myEpoch === this.epoch) {
        this.toPhone({ action: "response.ended", data: { run_id: runId, turn_id: turnKey, status: "completed" } });
      }
    } catch (e) {
      if (taskId) {
        this.toPhone({ action: "relay.task", data: { id: taskId, title: lastStep || "没成", status: "failed" } });
      }
      if (!this.ended && !ac.signal.aborted && myEpoch === this.epoch) {
        this.log(`local-call: error ${(e as Error).message}`);
        this.toPhone({ action: "error", data: { error: { code: "local_voice_failed" } } });
      }
    } finally {
      this.finishStream(runId, ac);
    }
  }

  private async speakReply(
    text: string,
    runId: string,
    turnKey: string,
    signal: AbortSignal,
    myEpoch: number,
    explicitMood?: VoiceMood,
  ): Promise<void> {
    const hostId = this.hostId;
    if (!hostId) return;
    const sentences = splitSpeakableSentences(text);
    if (!sentences.length) return;
    const mood = explicitMood ?? inferVoiceMood(text);
    const audio = this.playback;

    const isAborted = () => this.ended || signal.aborted || myEpoch !== this.epoch || runId !== this.activeRunId;

    const completed = await streamPrefetchedClauses({
      clauses: sentences,
      isAborted,
      onStartReq: (reqId) => {
        this.activeVoiceReqIds.add(reqId);
      },
      onFinishReq: (reqId) => {
        this.activeVoiceReqIds.delete(reqId);
      },
      synthesize: (sentence, reqId) => {
        const spoken = normalizeSpokenForTts(sentence) || sentence;
        return this.assistant.callVoiceHost(
          hostId,
          "voice.synthesize",
          {
            requestId: reqId,
            text: spoken,
            mood,
            ...(typeof this.cfg.speed === "number" ? { speed: this.cfg.speed } : {}),
          },
          90_000,
        );
      },
      onClause: (sentence, res) => {
        if (isAborted()) return false;
        if (!res.chunksBase64.length || res.chunksBase64.some(chunk => !chunk))
          throw new Error("语音合成没有返回完整音频。");
        audio.append(sentence, res.chunksBase64.length);
        if (!audio.sent) {
          this.toPhone({ action: "response.audio.started", data: { run_id: runId, turn_id: turnKey } });
        }
        this.toPhone({ action: "output.transcript.updated", data: { text: audio.text, run_id: runId, turn_id: turnKey } });

        const rate = typeof res.sampleRate === "number" && res.sampleRate > 0 ? res.sampleRate : OUTPUT_SAMPLE_RATE;
        for (const b64 of res.chunksBase64) {
          if (isAborted() || this.phone.readyState !== WebSocket.OPEN) return false;
          const pcmBuf = Buffer.from(b64, "base64");
          audio.sentMs += (pcmBuf.length / 2 / rate) * 1000;
          this.toPhone({ action: "response.audio.context", data: { chunk_id: `${runId}-${audio.sent++}`, run_id: runId, turn_id: turnKey } });
          this.phone.send(pcmBuf, { binary: true });
        }
        return true;
      },
    });

    if (isAborted()) return;
    if (!completed) throw new Error("语音合成未完成。");
    audio.done = true;
    this.toPhone({ action: "output.transcript.done", data: { text: audio.text, run_id: runId, turn_id: turnKey,
      ...(this.activeVoiceLineTurnId ? { itemId: `v-assistant-${this.activeVoiceLineTurnId}` } : {}),
    } });
    if (audio.sent) {
      this.toPhone({ action: "response.audio.done", data: { run_id: runId, turn_id: turnKey } });
    }
  }

  private async speakNotice(line: string, myEpoch: number, mood?: VoiceMood): Promise<void> {
    if (this.ended || !this.ready || !this.hostId || myEpoch !== this.epoch) return;
    const runId = randomUUID();
    const turnKey = `n-${++this.turnSeq}`;
    const ac = this.beginPlayback(runId, turnKey, null);
    try {
      await this.speakReply(line, runId, turnKey, ac.signal, myEpoch, mood);
      if (this.playback.done && !this.ended && !ac.signal.aborted && myEpoch === this.epoch) {
        this.toPhone({ action: "response.ended", data: { run_id: runId, turn_id: turnKey, status: "completed" } });
      }
    } finally {
      this.finishStream(runId, ac);
    }
  }

  private onNotice(n: Notice): void {
    if (!this.ready || this.ended) return;
    const { mood: parsedMood, text: cleanBody } = extractVoiceMood(n.body);
    const line = cleanBody.startsWith("到点了") ? cleanBody : `对了，${cleanBody}`;
    const mood = parsedMood ?? inferVoiceMood(cleanBody, { verdict: n.verdict });
    const busy = this.userSpeaking || !!this.activeAbort || !!this.activeRunId;
    this.toPhone({ action: "relay.notice", data: { id: n.id, line, how: busy ? "next" : "now" } });
    if (busy) {
      this.pendingNotices = [...this.pendingNotices, { line, mood }].slice(-3);
      return;
    }
    const myEpoch = ++this.epoch;
    this.turnChain = this.turnChain.then(() => this.speakNotice(line, myEpoch, mood)).catch(() => {});
  }

  private fail(message: string): void {
    if (this.ended) return;
    this.toPhone({ action: "relay.state", data: { state: "error", message } });
    this.stop(message);
  }

  stop(why: string): void {
    if (this.ended) return;
    this.ended = true;
    this.listening?.finish();
    releaseCall(this);
    this.detach();
    this.epoch++;
    this.clearPlaybackTimer();
    if (this.playback.sent && !this.activeVoiceLineRecorded) {
      const complete = this.playback.done && this.playback.played === this.playback.sent;
      this.recordSpokenLine(complete ? this.playback.text : this.playback.prefix(), !complete);
    }
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.activeRunId = null;
    this.playback = new Playback();
    this.toPhone({ action: "relay.state", data: { state: "closed", message: why } });
    try {
      this.phone.close(1000, "call ended");
    } catch {}
    if (this.hostId) {
      void this.assistant.callVoiceHost(this.hostId, "voice.release", {}, 10_000).catch(() => {});
    }
    this.log(`local-call: ended (${why}) ${this.deviceId}`);
  }
}
