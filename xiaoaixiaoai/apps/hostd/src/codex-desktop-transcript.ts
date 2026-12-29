import { createHash } from "node:crypto";
import {
  isRuntimeId, MEDIA_LIMITS, type RuntimeObservation, type RuntimeSessionMessage,
} from "@xiaoaixiaoai/protocol";
import { row } from "./runtime-input.ts";
import { publicCommentary } from "./codex-desktop-progress.ts";
import { completedImage, IMAGE_ONLY, IMAGE_INTERRUPTED, type Generation } from "./codex-image.ts";

export interface Transcript {
  messages: RuntimeSessionMessage[];
  observation: RuntimeObservation;
  ready: boolean;
  running: boolean;
  /** Latest public event including scoped input and progress. */
  through: number;
}

export function unknownTranscript(): Transcript {
  return {
    observation: { source: "codexDesktop", phase: "unknown" },
    messages: [], ready: false, running: false, through: 0,
  };
}

export interface LogPosition { offset: number; length: number; digest: string }
export interface DesktopRecord extends LogPosition {
  generated?: readonly Generation[];
  id: string;
  role: "user" | "assistant";
  turnId: string;
  ts: number;
  clientId?: string;
  partial?: boolean;
  truncated?: boolean;
}

/** Index metadata only. No unbounded transcript text or private JSON. */
export interface PublicRow extends DesktopRecord {
  phase?: RuntimeSessionMessage["phase"];
  priorInput?: number;
}

interface Input {
  text: string;
  partial?: boolean;
  clientId?: string;
  itemId?: string;
}

// Whitelist public chat content only. Never project arbitrary tool output,
// reasoning or the internal metadata around a delegation.
function userInput(p: Record<string, unknown>, thread: string, turn: string): Input | undefined {
  if (p.type === "user_message") {
    if (typeof p.message !== "string" || !p.message.trim()) return { text: "（非文字消息）", partial: true };
    return { text: p.message, partial: [p.images, p.local_images].some(v => Array.isArray(v) && v.length > 0) };
  }
  if (p.type !== "item_completed") return;
  const item = row(p.item);
  if (item?.type === "UserMessage") {
    if (p.thread_id !== thread || p.turn_id !== turn || !Array.isArray(item.content)) {
      throw new Error("Unverified desktop input");
    }
    const parts: string[] = [];
    for (const entry of item.content) {
      const part = row(entry);
      if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
    }
    const text = parts.join("");
    return {
      text: text.trim() ? text : "（非文字消息）",
      partial: !text.trim() || parts.length !== 1 || item.content.length !== 1,
      clientId: isRuntimeId(item.client_id) ? item.client_id : undefined,
      itemId: isRuntimeId(item.id) ? item.id : undefined,
    };
  }
  if (p.thread_id === thread && p.turn_id === turn &&
      item?.type === "FunctionCallOutput" && item.namespace === "codex_app" && item.kind === "delegation" &&
      (item.name === "create_thread" || item.name === "send_message_to_thread") && typeof item.output === "string") {
    const delegated = /<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/.exec(item.output);
    if (delegated) return { text: delegated[1]! };
  }
}

export function recordText(thread: string, ref: PublicRow, event: unknown) {
  const raw = row(event);
  if (!raw) return;
  if (ref.phase === "commentary") return publicCommentary(raw, thread, ref.turnId)?.text;
  if (raw.type !== "event_msg") return;
  const p = row(raw.payload);
  if (!p) return;
  if (ref.role === "user") return userInput(p, thread, ref.turnId)?.text;
  if (p.type === "turn_aborted" && p.turn_id === ref.turnId && ref.generated?.length) return IMAGE_INTERRUPTED;
  if (p.type === "task_complete" && p.turn_id === ref.turnId) {
    if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) return p.last_agent_message;
    if (ref.generated?.length) return IMAGE_ONLY;
  }
}

interface InputProof {
  count: number;
  native: boolean;
  ordered: boolean;
}

/** A stream of progress must not evict the instruction it relates to. Keep
 * the latest two inputs, so a turn with an interruption cannot suddenly look
 * like an isolated question and answer. Keep the original order and bounds. */
export function desktopTail<T extends Pick<RuntimeSessionMessage, "role" | "turnId">>(messages: T[], limit: number): T[] {
  if (limit <= 0) return [];
  if (messages.length <= limit) return messages;
  if (limit < 3) return messages.slice(-limit);
  const turn = messages.at(-1)!.turnId;
  const keep = new Set(messages.filter(m => m.turnId === turn && m.role === "user").slice(-2));
  for (let i = messages.length - 1; i >= 0 && keep.size < limit; i--) keep.add(messages[i]!);
  return messages.filter(m => keep.has(m));
}

/** Pure, ordered projection shared by in-memory replay and the append-only
 * reader. The display tail has a size limit. Receipt evidence does not. */
export class DesktopProjection {
  private readonly thread: string;
  private readonly limit: number;
  private readonly segment?: string;
  private messages: RuntimeSessionMessage[] = [];
  private mirror?: { digest: string; sources: Set<string> };
  // Only native inputs and terminal replies enter the proof index. The
  // display index points to these same rows and also to public progress.
  readonly records: DesktopRecord[] = [];
  readonly history: PublicRow[] = [];
  private readonly proofs = new Map<string, InputProof>();
  private readonly ids = new Map<string, string>();
  private readonly occurrences = new Map<string, number>();
  private turn?: Required<RuntimeObservation>;
  private outputs: Generation[] = [];
  private latest = 0;
  start?: LogPosition;

  constructor(thread: string, limit = Infinity, segment?: string) {
    this.thread = thread;
    this.limit = limit;
    this.segment = segment;
  }

  /** A complete single legacy input is still supported. Multiple inputs
   * require distinct, scoped native items and client IDs in physical order. */
  verifiable(turnId: string): boolean {
    const proof = this.proofs.get(turnId);
    return !!proof && proof.ordered && (proof.count === 1 || (proof.count > 1 && proof.native));
  }

  /** Only the bounded display tail needs validating for commentary. It can
   * neither anchor a send nor displace a native input from the proof index. */
  progressPositions() {
    return this.history.slice(-this.limit).filter(m => m.phase === "commentary" && m.turnId === this.turn?.turnId);
  }

  private conflict(turnId: string) {
    const proof = this.proofs.get(turnId);
    if (proof) proof.ordered = false;
  }

  private claim(key: string, turnId: string) {
    const prior = this.ids.get(key);
    if (prior) {
      this.conflict(prior);
      this.conflict(turnId);
    } else this.ids.set(key, turnId);
  }

  // A new start can re-establish observation after a gap. Old message anchors
  // and requests cannot cross it, and previous turn IDs cannot be reopened.
  gap() {
    for (const proof of this.proofs.values()) proof.ordered = false;
    this.messages.length = this.records.length = this.history.length = 0;
    this.start = this.turn = undefined;
    this.outputs = [];
    this.mirror = undefined;
    this.ids.clear();
  }

  private add(ref: LogPosition, turnId: string, role: "user" | "assistant", input: Input, ts: number, source?: string) {
    const { text, partial, clientId } = input;
    const kind = source ? "commentary" : role;
    const key = this.segment ? [this.thread, this.segment, turnId, kind, text] : [this.thread, turnId, kind, text];
    const original = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    // Some versions write both a response item and a corresponding public
    // event. Collapse mirrors, while preserving repeated messages on one wire.
    if (source && this.mirror?.digest === original && !this.mirror.sources.has(source)) {
      this.mirror.sources.add(source);
      return;
    }
    this.mirror = source ? { digest: original, sources: new Set([source]) } : undefined;
    const count = this.occurrences.get(original) ?? 0;
    this.occurrences.set(original, count + 1);
    const id = count ? createHash("sha256").update(original + ":" + count).digest("hex") : original;
    const meta = {
      id, role, turnId, ts, ...(clientId ? { clientId } : {}), ...(partial ? { partial: true } : {}),
      ...(text.length > 64_000 ? { truncated: true } : {}),
    };
    const message: RuntimeSessionMessage = { ...meta, text: text.slice(0, 64_000),
      ...(source ? { phase: "commentary", partial: true } : role === "assistant" && !partial ? { phase: "final_answer" } : {}) };
    const previous = this.history.at(-1);
    const priorInput = previous?.turnId !== turnId ? undefined :
      previous.role === "user" ? this.history.length - 1 : previous.priorInput;
    const position = { ...ref, ...meta, phase: message.phase, priorInput, partial: message.partial,
      ...(role === "assistant" && !source && this.outputs.length ? { generated: this.outputs } : {}) };
    this.history.push(position);
    if (!source) this.records.push(position);
    this.messages.push(message);
    this.messages = desktopTail(this.messages, this.limit);
    return true;
  }

  append(raw: unknown, ref: LogPosition) {
    const event = row(raw);
    if (!event) return this.gap();
    if (event.type !== "event_msg" && event.type !== "response_item") return;
    const ts = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
    const active = this.turn;
    if (this.limit && active?.phase === "running" && ts >= Math.max(active.at, this.latest)) {
      const progress = publicCommentary(event, this.thread, active.turnId);
      if (progress && this.add(ref, active.turnId, "assistant", progress, ts, progress.source))
        active.at = ts;
    }
    if (event.type !== "event_msg") return;
    const p = row(event.payload);
    if (!p) return this.gap();
    if (p.thread_id !== undefined && p.thread_id !== this.thread) throw new Error("Unverified desktop thread");
    if (p.type === "thread_rolled_back") return this.gap();
    if (p.type === "task_started") {
      this.outputs = [];
      if (!isRuntimeId(p.turn_id) || !(ts > 0)) return this.gap();
      if (this.proofs.has(p.turn_id) || ts < this.latest) {
        this.conflict(p.turn_id);
        if (this.turn) this.conflict(this.turn.turnId);
        return;
      }
      this.proofs.set(p.turn_id, {count: 0, native: true, ordered: true});
      this.turn = {source:"codexDesktop", phase:"running", turnId:p.turn_id, startedAt:ts, at:ts};
      this.latest = ts;
      this.start = ref;
      this.mirror = undefined;
      this.occurrences.clear();
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    const terminal = p.type === "task_complete" || p.type === "turn_aborted";
    if (p.turn_id !== undefined && p.turn_id !== turn.turnId) {
      // A known older turn's late end cannot close a newer turn. A terminal
      // with no corresponding start cannot reassert the prior idle window.
      if (!this.proofs.has(String(p.turn_id))) {
        this.conflict(turn.turnId);
        if (terminal && turn.phase !== "running") this.gap();
      }
      return;
    }
    if (terminal) {
      if (p.turn_id !== turn.turnId || !(ts >= this.latest)) return this.gap();
      const phase = p.type === "task_complete" ? "completed" : "interrupted";
      if (turn.phase !== "running") {
        if (turn.phase !== phase) this.gap();
        this.conflict(turn.turnId);
        return;
      }
      this.turn = { ...turn, phase, at: ts };
      this.latest = ts;
      this.outputs = this.outputs.filter(o => o.ts <= ts);
      if (this.limit && phase === "completed") {
        const text = typeof p.last_agent_message === "string" && p.last_agent_message.trim()
          ? p.last_agent_message : this.outputs.length ? IMAGE_ONLY : undefined;
        if (text) this.add(ref, turn.turnId, "assistant", { text }, ts);
      } else if (this.limit && this.outputs.length) {
        // Completed images survive cancellation. Never make this a final
        // reply, a writable anchor or a claim that the task succeeded.
        this.add(ref, turn.turnId, "assistant", { text: IMAGE_INTERRUPTED, partial: true }, ts);
      }
      this.outputs = [];
      return;
    }
    if (!this.limit) return;
    const image = completedImage(raw, this.thread, turn.turnId);
    if (image && turn.phase === "running" && ts >= turn.startedAt &&
        this.outputs.length < MEDIA_LIMITS.files && !this.outputs.some(o => o.id === image.id)) {
      this.outputs.push({ id: image.id, turn: turn.turnId, ts, offset: ref.offset, length: ref.length });
    }
    const input = userInput(p, this.thread, turn.turnId);
    if (!input) return;
    if (turn.phase !== "running" || !(ts >= turn.startedAt)) return this.gap();
    const proof = this.proofs.get(turn.turnId)!;
    proof.count++;
    if (!input.itemId || !input.clientId) proof.native = false;
    if (input.itemId) this.claim("item:" + input.itemId, turn.turnId);
    if (input.clientId) this.claim("client:" + input.clientId, turn.turnId);
    if (input.partial || !input.text.trim() || input.text.length > 64_000 || ts < this.latest) proof.ordered = false;
    this.latest = Math.max(this.latest, ts);
    if (input.text.trim()) this.add(ref, turn.turnId, "user", input, ts);
  }

  snapshot(): Transcript {
    const turn = this.turn;
    if (!turn) return unknownTranscript();
    const last = this.messages.at(-1);
    const ready = this.verifiable(turn.turnId) && turn.phase === "completed" &&
      last?.turnId === turn.turnId && last.phase === "final_answer" && !last.partial && !last.truncated;
    return { messages: this.messages.map(m => ({...m})), ready, running: turn.phase === "running",
      observation: { ...turn }, through: Math.max(this.latest, turn.at) };
  }
}

export function desktopTranscript(thread: string, lines: string[]): Transcript {
  const projection = new DesktopProjection(thread);
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { event = undefined; }
    projection.append(event, { offset: 0, length: 0, digest: "" });
  }
  return projection.snapshot();
}
