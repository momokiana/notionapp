import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DesktopImages } from "./image-artifacts.ts";
import { setTimeout as delay } from "node:timers/promises";
import { isRuntimeRequestId, type RuntimeProject, type RuntimeSessionDetail } from "@xiaoaixiaoai/protocol";
import { DesktopDirectory, type DesktopDiscovery } from "./codex-desktop-directory.ts";
import { RuntimeError } from "./runtime-errors.ts";
import { DesktopLog, type DesktopPage } from "./codex-desktop-log.ts";
import { desktopSource, type DesktopThread } from "./codex-desktop-source.ts";
import { projectForCwd } from "./codex-local-runtime.ts";
import { CodexRuntimeError } from "./codex-runtime.ts";
import { enqueueDesktop, type QueueResult } from "./codex-queue.ts";
import type { RuntimeSessionSend, RuntimeSessionReceipt } from "@xiaoaixiaoai/protocol";

export type { DesktopThread };
const invalid = () => new CodexRuntimeError("thread_state_unverified");
export class DesktopRefusal extends Error {
  constructor(reason: QueueResult) {
    super(reason === "busy" ? "原会话已有消息排队，本次未发送。" :
      reason === "mismatch" ? "会话或最新原话已变化，本次未发送。请刷新后核对。" :
      "未连接到桌面版 Codex 原生队列，本次未发送。请检查桌面应用及版本。");
  }
}

export { desktopTranscript } from "./codex-desktop-transcript.ts";

type WindowPage = DesktopPage & { segment: string };
type Pending = { requestId: string; after: string; segment: string; offset: number; digest: string };

function confirmedAnchor(page: WindowPage, after: string, pending?: Pending) {
  const anchor = page.locate(after);
  if (!anchor || anchor.role !== "assistant" || anchor.partial || anchor.truncated || !page.verifiable(anchor.turnId)) return;
  if (pending && (pending.after !== after || pending.segment !== page.segment ||
      pending.offset !== anchor.offset || pending.digest !== anchor.digest)) return;
  return anchor;
}

export class CodexDesktopRuntime {
  private readonly home: string;
  private readonly directory: DesktopDirectory;
  private readonly log = new DesktopLog();
  private readonly activity = new DesktopLog(true);
  private readonly cursors = new Map<string, { segment: string; ordinal: number; size: number }>();
  private readonly writing = new Set<string>();
  private closed = false;
  private readonly uncertain = new Map<string, Pending>();
  private readonly invoke: typeof enqueueDesktop;

  constructor(home: string, threads: DesktopThread[], invoke = enqueueDesktop, discovery?: DesktopDiscovery) {
    if (!isAbsolute(home)) throw invalid();
    this.home = realpathSync.native(home);
    this.directory = new DesktopDirectory(this.home, threads, discovery);
    this.invoke = invoke;
  }

  private target(projectId: string, id: string) {
    const t = this.directory.get(id);
    if (this.closed || !t || projectForCwd(t.cwd).id !== projectId) throw invalid();
    return t;
  }

  private source(t: DesktopThread) {
    if (this.closed) throw invalid();
    const source = desktopSource(this.home, t);
    const prior = this.cursors.get(t.id);
    if (prior && prior.segment !== source.segment &&
        (source.firstOrdinal === undefined || source.firstOrdinal < prior.ordinal ||
          source.priorBytes === undefined || (source.firstOrdinal === prior.ordinal && source.priorBytes !== prior.size)))
      throw invalid();
    return source;
  }

  private read(t: DesktopThread, expected?: string, background = false) {
    // The index can advance while an asynchronous cold read yields.
    // Re-resolve it here and at the native queue's final write boundary.
    const source = this.source(t);
    if (expected && source.segment !== expected) throw invalid();
    const log = t.statusOnly ? this.activity : this.log;
    const page = log.read(t.id, source.file, source.firstOrdinal, source.anchorScope, background);
    if (page.dev !== source.dev || page.ino !== source.ino) throw invalid();
    if (page.nextOrdinal !== undefined && page.observation.phase !== "unknown")
      this.cursors.set(t.id, { segment: source.segment, ordinal: page.nextOrdinal, size: page.size });
    return { ...page, segment: source.segment };
  }

  originalWindow(projectId: string, id: string) {
    const t = this.directory.get(id);
    return !this.closed && !!t?.canSend && projectForCwd(t.cwd).id === projectId;
  }

  private session(t: DesktopThread, page: WindowPage): RuntimeSessionDetail["session"] {
    const { observation } = page;
    const state = observation.phase === "unknown" ? "unknown" : page.running ? "running" : "idle";
    return { id: t.id, title: t.name, state, observation, ...(page.through ? { updatedAt: page.through } : {}),
      canSend: t.canSend && this.available(t.id, page) };
  }

  async detail(projectId: string, id: string, limit=60): Promise<RuntimeSessionDetail> {
    return (await this.conversation(projectId, id, limit)).detail;
  }

  private async openConversation(projectId: string, id: string) {
    const t = this.target(projectId,id);
    if (t.statusOnly) throw new RuntimeError("forbidden", "此会话仅共享运行状态。");
    const source = this.source(t);
    await this.log.prepare(t.id, source.file, source.firstOrdinal, source.anchorScope);
    if (this.target(projectId, id).statusOnly) throw invalid();
    const page = this.read(t, source.segment);
    const images: DesktopImages = {
      base: join(this.home, "generated_images"), thread: t.id, read: page.image,
      generations: new Map(page.records.flatMap(r => r.generated ? [[r.id, r.generated] as const] : [])),
    };
    return { t, page, images };
  }

  async outputEvent(projectId: string, id: string, event: string) {
    const { page, images } = await this.openConversation(projectId, id);
    const message = page.locate(event);
    if (!message || message.role !== "assistant") throw invalid();
    return { message, images };
  }

  async conversation(projectId: string, id: string, limit = 60, before?: string) {
    const { t, page, images } = await this.openConversation(projectId, id);
    const { messages, positions, nextBefore } = page.readPage(Math.max(1, Math.min(limit, 100)), before);
    const session = this.session(t, page);
    if (before !== undefined) session.canSend = false;
    const detail: RuntimeSessionDetail = { runtime: "codex", project: projectForCwd(t.cwd),
      session, pendingQuestions: [], messages };
    return { detail, positions, nextBefore, images };
  }

  async list(): Promise<RuntimeProject[]> {
    if (this.closed) return [];
    const projects = new Map<string,RuntimeProject>();
    const visible = this.directory.refresh();
    const readable = new Set<string>(), status = new Set<string>();
    for (const t of visible.values()) {
      const project = projectForCwd(t.cwd);
      let session: RuntimeSessionDetail["session"];
      try {
        session = t.ownerHash
          ? this.session(t, this.read(t, undefined, true))
          : (await this.detail(project.id, t.id, 1)).session;
      } catch {
        // An owner-scoped directory entry can precede the local log. Publish
        // its identity only. Never turn a failed read into an idle or done event.
        if (!t.ownerHash) continue;
        session = { id: t.id, title: t.name, state: "unknown", canSend: false,
          observation: { source: "codexDesktop", phase: "unknown" } };
      }
      (t.statusOnly ? status : readable).add(t.id);
      if (!projects.has(project.id)) projects.set(project.id,{...project,runtime:"codex",sessions:[]});
      projects.get(project.id)!.sessions.push(session);
    }
    this.log.retain(readable);
    this.activity.retain(status);
    for (const id of this.cursors.keys()) if (!visible.has(id)) this.cursors.delete(id);
    return [...projects.values()];
  }

  // Generic sends have no conversation anchor. Only original() can dispatch.
  async send(_input: RuntimeSessionSend): Promise<RuntimeSessionReceipt> {
    throw new CodexRuntimeError("read_only");
  }

  private available(id: string, page: WindowPage, requestId?: string) {
    if (!page.ready || (!requestId && this.writing.has(id))) return false;
    // The durable ledger fences retries of the original request. Its uncertain
    // outcome also fences this position, until a verified newer reply appears.
    const pending = this.uncertain.get(id);
    if (!pending) return true;
    if (pending.requestId === requestId) return false;
    const prior = confirmedAnchor(page, pending.after, pending);
    const latest = page.records.at(-1);
    return !!prior && !!latest && latest.turnId !== prior.turnId && latest.offset > prior.offset;
  }

  recoverTurn(projectId: string, id: string, requestId: string, text: string, after: string | null) {
    const t = this.target(projectId, id);
    if (!t.canSend || !after || !isRuntimeRequestId(requestId)) return;
    const page = this.read(t);
    const pending = this.uncertain.get(id);
    const own = pending?.requestId === requestId ? pending : undefined;
    const anchor = confirmedAnchor(page, after, own);
    if (!anchor) return;
    const matches = page.records.filter(m => m.role === "user" && m.clientId === requestId);
    if (matches.length !== 1) return;
    // This is proof of one exact input, not proof of a reply or of task success.
    const q = page.locate(matches[0]!.id);
    if (!q || q.text !== text || q.partial || q.truncated || !page.verifiable(q.turnId) ||
        q.offset <= anchor.offset || q.ts < anchor.ts || q.turnId === anchor.turnId) return;
    if (own) this.uncertain.delete(id);
    return q.turnId;
  }

  async enqueue(input: RuntimeSessionSend, after: string | null): Promise<RuntimeSessionReceipt | undefined> {
    const t = this.target(input.projectId, input.sessionId);
    const { requestId, text } = input;
    if (!after || !t.canSend || input.runtime !== "codex" || !isRuntimeRequestId(requestId) || !text.trim() ||
        text.trimStart().startsWith("/") || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw invalid();
    if (this.writing.has(t.id)) throw new CodexRuntimeError("thread_busy");
    const preflight = (expected?: Pending): Pending | undefined => {
      try {
        const page = this.read(t, expected?.segment);
        if (!this.available(t.id, page, requestId) || page.messages.at(-1)?.id !== after ||
            page.records.some(m => m.clientId === requestId)) return;
        const anchor = confirmedAnchor(page, after, expected);
        if (anchor) return { requestId, after, segment: page.segment, offset: anchor.offset, digest: anchor.digest };
      } catch { return; }
    };
    const position = preflight();
    if (!position) throw invalid();
    const fresh = () => !!preflight(position);
    this.writing.add(t.id);
    try {
      const result = await this.invoke({ home: this.home, threadId: t.id, name: t.name, cwd: t.cwd, text, requestId }, fresh)
        .catch(() => "unknown" as const);
      if (result !== "unknown" && result !== "queued") throw new DesktopRefusal(result);
      this.uncertain.set(t.id, position);
      // Usually Desktop consumes the queue within a second. After dispatch a
      // transient read error can never be reported as a definitive rejection.
      for (const wait of [0, 300, 500, 900]) {
        if (wait) await delay(wait);
        if (this.closed) break;
        try {
          const receiptId = this.recoverTurn(input.projectId, t.id, requestId, text, after);
          if (receiptId) return { accepted: true, requestId, receiptId };
        } catch { /* Desktop may still be appending the turn. */ }
      }
      if (result === "queued") return;
      throw new CodexRuntimeError("turn_acceptance_unknown");
    } finally { this.writing.delete(t.id); }
  }
  close() { this.closed = true; this.log.clear(); this.activity.clear(); this.cursors.clear(); }
}
