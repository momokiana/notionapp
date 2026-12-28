import { createHash } from "node:crypto";
import { statSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isRuntimeId, isRuntimeRequestId, type RuntimeProject, type RuntimeSessionDetail, type RuntimeSessionMessage } from "@xiaoaixiaoai/protocol";
import { normalizeCwd, projectForCwd, readTailLines } from "./codex-local-runtime.ts";
import { CodexRuntimeError } from "./codex-runtime.ts";
import { enqueueDesktop, type QueueResult } from "./codex-queue.ts";
import type { RuntimeSessionSend, RuntimeSessionReceipt } from "@xiaoaixiaoai/protocol";

export interface DesktopThread { id: string; cwd: string; name: string; canSend: boolean }
const invalid = () => new CodexRuntimeError("thread_state_unverified");
export class DesktopRefusal extends Error {
  constructor(reason: QueueResult) {
    super(reason === "busy" ? "原会话已有消息排队，本次未发送。" :
      reason === "mismatch" ? "会话或最新原话已变化，本次未发送。请刷新后核对。" :
      "未连接到桌面版 Codex 原生队列，本次未发送。请检查桌面应用及版本。");
  }
}

// Only turn-scoped public chat events. Never project injected instructions, reasoning,
// tool results, or text that appeared before the first complete turn boundary in the tail.
export function desktopTranscript(thread: string, lines: string[]) {
  const messages: RuntimeSessionMessage[] = [];
  let turn: string | undefined;
  let done = false;
  let seenUser = false;
  let invalidTurn = false;
  const add = (role: "user"|"assistant", text: string, ts: number, partial = false, clientId?: string) => {
    if (!turn || !text.trim()) return;
    const id = createHash("sha256").update(JSON.stringify([thread, turn, role, text])).digest("hex");
    messages.push({ id, role, turnId: turn, ...(clientId ? {clientId} : {}), text: text.slice(0,64000), ...(text.length > 64000 ? {truncated:true} : {}),
      ...(partial ? {partial:true} : {}), ...(Number.isFinite(ts) ? {ts} : {}) });
  };
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { throw invalid(); }
    const p = event?.payload;
    if (event?.type !== "event_msg" || !p) continue;
    if (p.thread_id && p.thread_id !== thread) throw invalid();
    if (p.type === "thread_rolled_back") { messages.length = 0; turn = undefined; done = false; continue; }
    const ts = Date.parse(event.timestamp);
    if (p.type === "task_started") {
      if (!isRuntimeId(p.turn_id)) throw invalid();
      turn = p.turn_id;
      done = seenUser = invalidTurn = false;
      continue;
    }
    if (!turn || (p.turn_id && p.turn_id !== turn)) continue;
    if (p.type === "turn_aborted") { invalidTurn = true; continue; }
    if (p.type === "user_message" && typeof p.message === "string") {
      if (seenUser || done) invalidTurn = true;
      seenUser = true;
      add("user",p.message,ts,!!p.images?.length || !!p.local_images?.length);
    }
    if (p.type === "item_completed" && p.item?.type === "UserMessage") {
      if (p.thread_id !== thread || p.turn_id !== turn || !Array.isArray(p.item.content)) throw invalid();
      const parts: string[] = [];
      let partial = false;
      for (const part of p.item.content) {
        if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
        else partial = true;
      }
      const text = parts.join("");
      if (done || seenUser || !text.trim()) invalidTurn = true;
      seenUser = true;
      add("user", text || "（非文字消息）", ts, partial || parts.length !== 1,
        isRuntimeRequestId(p.item.client_id) ? p.item.client_id : undefined);
    }
    if (p.type === "item_completed" && p.item?.type === "FunctionCallOutput" &&
        p.item.namespace === "codex_app" && p.item.kind === "delegation" &&
        ["create_thread","send_message_to_thread"].includes(p.item.name) && typeof p.item.output === "string") {
      const delegated = /<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/.exec(p.item.output);
      if (delegated && !seenUser) { add("user",delegated[1]!,ts); seenUser = true; }
    }
    if (p.type === "task_complete" && p.turn_id === turn && !done) {
      done = true;
      if (typeof p.last_agent_message === "string") add("assistant",p.last_agent_message,ts);
    }
  }
  const last = messages.at(-1);
  const ready = !!turn && done && !invalidTurn && last?.turnId === turn && last.role === "assistant" && !last.truncated;
  return { messages, ready, running: !!turn && !done && !invalidTurn };
}

export class CodexDesktopRuntime {
  private readonly home: string;
  private readonly allowed = new Map<string, DesktopThread>();
  private readonly writing = new Set<string>();
  private closed = false;
  private readonly uncertain = new Map<string, string>();
  private readonly invoke: typeof enqueueDesktop;

  constructor(home: string, threads: DesktopThread[], invoke = enqueueDesktop) {
    if (!isAbsolute(home) || !threads.length || threads.length > 32) throw invalid();
    this.home = realpathSync(home);
    this.invoke = invoke;
    for (const t of threads) {
      if (!isRuntimeId(t.id) || this.allowed.has(t.id) || !isAbsolute(t.cwd) || !t.name.trim() ||
          t.name.length > 120 || t.name !== t.name.trim() || /[\p{Cc}\p{Cf}]/u.test(t.name)) throw invalid();
      this.allowed.set(t.id,{...t});
    }
  }

  private target(projectId: string, id: string) {
    const t = this.allowed.get(id);
    if (this.closed || !t || projectForCwd(t.cwd).id !== projectId) throw invalid();
    return t;
  }

  private read(t: DesktopThread) {
    const db = new DatabaseSync(join(this.home,"state_5.sqlite"),{readOnly:true});
    try {
      const row = db.prepare("SELECT rollout_path,cwd,name,title,archived,thread_source FROM threads WHERE id=?").get(t.id);
      if (!row || row.archived || typeof row.cwd !== "string" || normalizeCwd(row.cwd) !== normalizeCwd(t.cwd) ||
          typeof row.rollout_path !== "string" || (row.name || row.title) !== t.name ||
          (row.thread_source && !["user","agent_created_thread"].includes(String(row.thread_source)))) throw invalid();
      const duplicate = db.prepare("SELECT 1 FROM threads WHERE id<>? AND (name=? OR title=?) LIMIT 1").get(t.id,t.name,t.name);
      if (duplicate) throw invalid();
      const file = realpathSync(row.rollout_path);
      // Desktop can index both Win32 and extended-length paths in the same
      // profile. Compare both canonical paths in the same Windows namespace.
      const path = relative(toNamespacedPath(join(this.home, "sessions")), toNamespacedPath(file));
      if (isAbsolute(path) || path.startsWith("..") || !basename(file).endsWith("-"+t.id+".jsonl")) throw invalid();
      const info = statSync(file);
      const transcript = desktopTranscript(t.id,readTailLines(file,2*1024*1024));
      if (info.size !== statSync(file).size) throw invalid();
      return {...transcript,file,length:info.size,updatedAt:Math.trunc(info.mtimeMs)};
    } finally { db.close(); }
  }

  originalWindow(projectId: string, id: string) {
    return this.target(projectId,id).canSend;
  }

  async detail(projectId: string, id: string, limit=60): Promise<RuntimeSessionDetail> {
    const t = this.target(projectId,id);
    const page = this.read(t);
    const canSend = t.canSend && page.ready && !this.writing.has(id) && !this.uncertain.has(id);
    // Keep a contiguous tail within the relay frame budget, including escaped text.
    const messages = page.messages.slice(-Math.max(1,Math.min(limit,100)));
    let bytes = 0;
    for (let i=messages.length-1; i>=0; i--) {
      bytes += Buffer.byteLength(JSON.stringify(messages[i]));
      if (bytes > 900 * 1024) { messages.splice(0,i+1); break; }
    }
    return { runtime:"codex",project:projectForCwd(t.cwd),
      session:{id,title:t.name,state:page.ready ? "idle" : page.running ? "running" : "unknown",canSend,updatedAt:page.updatedAt},
      pendingQuestions:[], messages };
  }

  async list(): Promise<RuntimeProject[]> {
    const projects = new Map<string,RuntimeProject>();
    for (const t of this.allowed.values()) {
      try {
        const project = projectForCwd(t.cwd);
        const page = await this.detail(project.id,t.id,1);
        if (!projects.has(project.id)) projects.set(project.id,{...project,runtime:"codex",sessions:[]});
        projects.get(project.id)!.sessions.push(page.session);
      } catch { /* A renamed, moved, ambiguous or missing thread cannot be used. */ }
    }
    return [...projects.values()];
  }

  // Generic sends have no conversation anchor. Only original() can dispatch.
  async send(_input: RuntimeSessionSend): Promise<RuntimeSessionReceipt> {
    throw new CodexRuntimeError("read_only");
  }

  recoverTurn(projectId: string, id: string, requestId: string, text: string, after: string | null) {
    const page = this.read(this.target(projectId, id));
    const anchor = page.messages.findIndex(m => m.id === after && m.role === "assistant");
    const matches = page.messages.filter(m => m.role === "user" && m.clientId === requestId);
    const q = matches[0];
    if (anchor < 0 || matches.length !== 1 || !q?.turnId || q.text !== text || q.partial || q.truncated ||
        page.messages.indexOf(q) <= anchor || q.turnId === page.messages[anchor]!.turnId ||
        page.messages.some(m => m !== q && m.turnId === q.turnId && m.role === "user")) return;
    if (this.uncertain.get(id) === requestId) this.uncertain.delete(id);
    return q.turnId;
  }

  async enqueue(input: RuntimeSessionSend, after: string | null): Promise<RuntimeSessionReceipt | undefined> {
    const t = this.target(input.projectId, input.sessionId);
    const { requestId, text } = input;
    if (!after || !t.canSend || input.runtime !== "codex" || !isRuntimeRequestId(requestId) || !text.trim() ||
        text.trimStart().startsWith("/") || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw invalid();
    if (this.writing.has(t.id) || this.uncertain.has(t.id)) throw new CodexRuntimeError("thread_busy");
    const fresh = () => {
      if (this.closed) return false;
      try {
        const page = this.read(t);
        return page.ready && page.messages.at(-1)?.id === after && !page.messages.some(m => m.clientId === requestId);
      } catch { return false; }
    };
    if (!fresh()) throw invalid();
    this.writing.add(t.id);
    try {
      const result = await this.invoke({ home: this.home, threadId: t.id, name: t.name, cwd: t.cwd, text, requestId }, fresh)
        .catch(() => "unknown" as const);
      if (result !== "unknown" && result !== "queued") throw new DesktopRefusal(result);
      this.uncertain.set(t.id, requestId);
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
  close() { this.closed=true; }
}
