import { RuntimeError, INVALID, OFFLINE, UNKNOWN } from "./runtime-errors.ts";
import { privateDirectory } from "./runtime-files.ts";
import { lstatSync } from "node:fs";
import { request } from "node:http";
import { dirname, isAbsolute, normalize } from "node:path";
import {
  DSH_ARCHIVE,
  DSH_UNFILED,
  isRuntimeId,
  isRuntimeRequestId,
  RUNTIME_TASK_EVENTS_LIMIT,
  RUNTIME_TASK_EVENT_KINDS,
  type DshDirectoryReply,
  type DshDirectoryRequest,
  type RuntimeProject,
  type RuntimeSession,
  type RuntimeSessionAnswer,
  type RuntimeSessionDetail,
  type RuntimeSessionReceipt,
  type RuntimeSessionSend,
  type RuntimeTaskEvent,
} from "@xiaoaixiaoai/protocol";
import type {
  RuntimeKnownFolder,
  RuntimeCreateInput,
  RuntimeCreatedSession,
  RuntimeAdapter,
} from "./runtime-adapter.ts";
import { row, exact, label } from "./runtime-input.ts";
import { states, projects } from "./runtime-catalog.ts";
import { directoryReply } from "./runtime-directory.ts";
import { sanitizeDetail } from "./runtime-detail.ts";

const MAX_REPLY = 1024 * 1024;
const uid = process.getuid?.();
export class DshRuntime implements RuntimeAdapter {
  private readonly socket: string;
  private readonly originals = new Map<string, string>();
  constructor(socket: string, verifiedSessions: { projectId: string; sessionId: string }[] = []) {
    if (verifiedSessions.length > 100) throw INVALID();
    for (const item of verifiedSessions) {
      const pair = exact(item, ["projectId", "sessionId"]);
      if (
        !isRuntimeId(pair.projectId) ||
        !isRuntimeId(pair.sessionId) ||
        pair.projectId === DSH_ARCHIVE ||
        this.originals.has(pair.sessionId)
      )
        throw INVALID();
      this.originals.set(pair.sessionId, pair.projectId);
    }
    if (
      process.platform !== "linux" ||
      !isAbsolute(socket) ||
      normalize(socket) !== socket ||
      Buffer.byteLength(socket) > 103 ||
      /[\x00-\x1f]/.test(socket)
    )
      throw INVALID();
    this.socket = socket;
  }

  private exchange(
    path:
      | "/v1/catalog"
      | "/v1/send"
      | "/v2/browse"
      | "/v3/task-events"
      | "/v4/detail"
      | "/v4/answer"
      | "/v5/create"
      | "/v5/cancel"
      | "/v6/submit"
      | "/v6/receipt",
    body?: string,
  ): Promise<unknown> {
    const mutating =
      path === "/v6/submit" ||
      path === "/v1/send" ||
      path === "/v4/answer" ||
      path === "/v5/create" ||
      path === "/v5/cancel";
    try {
      const s = lstatSync(this.socket);
      if (!s.isSocket() || s.uid !== uid || (s.mode & 0o777) !== 0o600 || !privateDirectory(dirname(this.socket)))
        throw OFFLINE();
    } catch {
      return Promise.reject(OFFLINE());
    }
    return new Promise((resolve, reject) => {
      const failed = () => reject(mutating ? UNKNOWN() : OFFLINE());
      const req = request(
        {
          socketPath: this.socket,
          method: body === undefined ? "GET" : "POST",
          path,
          agent: false,
          headers:
            body === undefined
              ? undefined
              : { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
          signal: AbortSignal.timeout(8_000),
        },
        (res) => {
          if (res.statusCode !== 200) {
            const isV5 = path === "/v5/create" || path === "/v5/cancel";
            if (isV5 && res.statusCode === 501) {
              res.resume();
              reject(new RuntimeError("unsupported", "请更新这台电脑的 DSH 连接插件。"));
              return;
            }
            if (isV5 && res.statusCode === 404) {
              const errChunks: Buffer[] = [];
              let errLen = 0;
              res.on("data", (c: Buffer) => {
                if (errLen < 1024) {
                  errChunks.push(c);
                  errLen += c.length;
                }
              });
              res.on("end", () => {
                try {
                  const parsed = JSON.parse(Buffer.concat(errChunks).toString("utf8")) as { error?: string };
                  if (parsed?.error === "route_not_found") {
                    reject(new RuntimeError("unsupported", "请更新这台电脑的 DSH 连接插件。"));
                    return;
                  }
                } catch {}
                reject(new RuntimeError("not_found", "目标不在线、问题已过期或不在允许的项目中。"));
              });
              return;
            }
            res.resume();
            // 4xx responses are explicit refusal by the pinned local bridge, not a delivery receipt.
            if (mutating && res.statusCode === 400) reject(INVALID());
            else if (mutating && res.statusCode === 403)
              reject(new RuntimeError("forbidden", "这个 DSH 会话未授权执行该操作。"));
            else if (mutating && (res.statusCode === 404 || res.statusCode === 409))
              reject(new RuntimeError("not_found", "目标不在线、问题已过期或不在允许的项目中。"));
            else if (
              (path === "/v2/browse" || path === "/v4/detail" || path === "/v4/answer") &&
              res.statusCode === 404
            ) {
              reject(
                path === "/v4/detail"
                  ? new RuntimeError("not_found", "未找到目标会话或当前 DSH 插件版本较旧。")
                  : new RuntimeError("unsupported", "请更新这台电脑的 DSH 连接插件。"),
              );
            } else failed();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            if ((size += chunk.length) > MAX_REPLY) {
              failed();
              req.destroy();
            } else chunks.push(chunk);
          });
          res.on("error", failed);
          res.on("aborted", failed);
          res.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              failed();
            }
          });
        },
      );
      req.on("error", failed);
      req.end(body);
    });
  }

  async list(): Promise<RuntimeProject[]> {
    return projects("dsh", row(await this.exchange("/v1/catalog"))?.projects);
  }

  private activeReads = 0;

  async browse(input: DshDirectoryRequest): Promise<DshDirectoryReply> {
    if (this.activeReads >= 3) throw new RuntimeError("offline", "DSH 目录正忙，请稍后刷新。");
    this.activeReads++;
    const { runtime: _ignoredRuntime, ...wireInput } = input;
    try {
      return directoryReply(await this.exchange("/v2/browse", JSON.stringify(wireInput)), input);
    } finally {
      this.activeReads--;
    }
  }

  async detail(projectId: string, sessionId: string, limit = 60): Promise<RuntimeSessionDetail> {
    const reply = row(await this.exchange("/v4/detail", JSON.stringify({ projectId, sessionId, limit })));
    if (!reply) throw OFFLINE();
    return sanitizeDetail("dsh", reply);
  }

  async taskEvents(): Promise<RuntimeTaskEvent[]> {
    const reply = row(await this.exchange("/v3/task-events", "{}"));
    if (
      !reply ||
      Object.keys(reply).length !== 1 ||
      !Array.isArray(reply.events) ||
      reply.events.length > RUNTIME_TASK_EVENTS_LIMIT
    )
      throw OFFLINE();
    const seen = new Set<string>();
    return reply.events.map((value: unknown) => {
      const e = row(value);
      if (
        !e ||
        Object.keys(e).length !== 3 ||
        !isRuntimeRequestId(e.eventId) ||
        !isRuntimeRequestId(e.requestId) ||
        e.eventId !== e.eventId.toLowerCase() ||
        e.requestId !== e.requestId.toLowerCase() ||
        seen.has(e.eventId) ||
        !RUNTIME_TASK_EVENT_KINDS.some((kind) => kind === e.kind)
      )
        throw OFFLINE();
      seen.add(e.eventId);
      return { eventId: e.eventId, requestId: e.requestId, kind: e.kind as RuntimeTaskEvent["kind"] };
    });
  }

  pinnedSessions() {
    return [...this.originals.keys()];
  }

  originalWindow(projectId: string, sessionId: string) {
    return this.originals.get(sessionId) === projectId;
  }

  async enqueue(
    { projectId, sessionId, requestId, text }: RuntimeSessionSend,
    after: string | null,
  ): Promise<RuntimeSessionReceipt | undefined> {
    if (!this.originalWindow(projectId, sessionId) || !after) throw INVALID();
    const result = row(
      await this.exchange("/v6/submit", JSON.stringify({ projectId, sessionId, requestId, text, after })),
    );
    if (result?.status !== "queued" || result.requestId !== requestId) throw UNKNOWN();
    return undefined;
  }

  async recoverTurn(projectId: string, sessionId: string, requestId: string, text: string, after: string | null) {
    if (!this.originalWindow(projectId, sessionId) || !after) return;
    const result = row(
      await this.exchange("/v6/receipt", JSON.stringify({ projectId, sessionId, requestId, text, after })),
    );
    if (result?.status === "accepted" && result.requestId === requestId && isRuntimeId(result.turnId))
      return result.turnId;
  }

  async send({ projectId, sessionId, requestId, text }: RuntimeSessionSend): Promise<RuntimeSessionReceipt> {
    const result = row(await this.exchange("/v1/send", JSON.stringify({ projectId, sessionId, requestId, text })));
    if (result?.accepted !== true || result.requestId !== requestId) throw UNKNOWN();
    return { accepted: true, requestId };
  }

  async answer({
    projectId,
    sessionId,
    requestId,
    callId,
    answers,
  }: RuntimeSessionAnswer): Promise<RuntimeSessionReceipt> {
    const result = row(
      await this.exchange("/v4/answer", JSON.stringify({ projectId, sessionId, requestId, callId, answers })),
    );
    if (result?.accepted !== true || result.requestId !== requestId) throw UNKNOWN();
    return { accepted: true, requestId };
  }

  async knownFolders(): Promise<RuntimeKnownFolder[]> {
    const reply = await this.browse({ runtime: "dsh", view: "projects" });
    if (reply.view !== "projects") return [];
    return reply.projects
      .filter((p) => p.id !== DSH_UNFILED && p.id !== DSH_ARCHIVE)
      .map((p) => ({ id: p.id, title: p.title }));
  }

  async create({ projectId, cwd, task, requestId }: RuntimeCreateInput): Promise<RuntimeCreatedSession> {
    const result = row(
      await this.exchange(
        "/v5/create",
        JSON.stringify({
          ...(projectId ? { projectId } : {}),
          ...(cwd ? { cwd } : {}),
          ...(task ? { task } : {}),
          ...(requestId ? { requestId } : {}),
        }),
      ),
    );
    if (!result || !isRuntimeId(result.projectId) || !isRuntimeId(result.sessionId)) throw UNKNOWN();
    const stateStr =
      typeof result.state === "string" && states.has(result.state)
        ? (result.state as RuntimeSession["state"])
        : task
          ? "running"
          : "idle";
    const projectTitle =
      typeof result.projectTitle === "string" && result.projectTitle.trim()
        ? label(result.projectTitle, "DSH")
        : undefined;
    return {
      projectId: result.projectId,
      ...(projectTitle ? { projectTitle } : {}),
      sessionId: result.sessionId,
      title: label(task || projectTitle, `DSH ${result.sessionId.slice(0, 8)}`),
      state: stateStr,
      ...(isRuntimeId(result.receiptId) ? { receiptId: result.receiptId } : {}),
    };
  }

  async interrupt(projectId: string, sessionId: string): Promise<{ interrupted: boolean }> {
    const result = row(await this.exchange("/v5/cancel", JSON.stringify({ projectId, sessionId })));
    if (!result || typeof result.interrupted !== "boolean") throw UNKNOWN();
    return { interrupted: result.interrupted };
  }
}
