import { RuntimeError, INVALID, OFFLINE, UNKNOWN } from "./runtime-errors.ts";
import { ImageArtifacts } from "./image-artifacts.ts";
import { DispatchLedger } from "./dispatch-ledger.ts";
import { originalRequest } from "./original-request.ts";
import { runtimeOf, parseRuntimeTarget, encodeRuntimeSessionKey, encodeRuntimeLocalId } from "./runtime-target.ts";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  DSH_ARCHIVE,
  DSH_DIRECTORY_PAGE_SIZE,
  isRuntimeId,
  isRuntimeRequestId,
  RUNTIME_DETAIL_LIMIT,
  RUNTIME_SESSION_TEXT_LIMIT,
  RUNTIME_TASK_EVENTS_LIMIT,
  type DshDirectoryReply,
  type LaunchOption,
  type RuntimeCatalog,
  type RuntimeProject,
  type OriginalRequest,
  type RuntimeSession,
  type RuntimeSessionAnswer,
  type RuntimeSessionDetail,
  type RuntimeSessionReceipt,
  type RuntimeSessionSend,
  type RuntimeTaskEvent,
  type SessionRuntime,
  type SpaceInfo,
  type SubSession,
} from "@xiaoaixiaoai/protocol";
import { AntigravityRuntime } from "./antigravity-runtime.ts";
import { CodexDesktopRuntime } from "./codex-desktop.ts";
import { CodexRuntimeError } from "./codex-runtime.ts";
import type { LocalVoiceBridge } from "./local-voice.ts";
import type { RuntimeKnownFolder, RuntimeCreatedSession, RuntimeAdapter } from "./runtime-adapter.ts";
import { runtimeConfig } from "./runtime-config.ts";
import { exact } from "./runtime-input.ts";
import { projects } from "./runtime-catalog.ts";
import { directoryRequest, directoryReply } from "./runtime-directory.ts";
import { sanitizeDetail } from "./runtime-detail.ts";
import { DshRuntime } from "./dsh-runtime.ts";

export { RuntimeError, encodeRuntimeSessionKey, encodeRuntimeLocalId, parseRuntimeTarget, DshRuntime };
export type {
  RuntimeKnownFolder,
  RuntimeCreateInput,
  RuntimeCreatedSession,
  RuntimeAdapter,
} from "./runtime-adapter.ts";

const RUNTIMES: readonly SessionRuntime[] = ["dsh", "codex", "antigravity"];

function sessionPolicy(adapter: RuntimeAdapter) {
  return { codexDesktop: adapter instanceof CodexDesktopRuntime, allowAntigravitySend: adapter.sendEnabled === true };
}

export interface UnifiedRuntimeEntry {
  runtime: SessionRuntime;
  projectId: string;
  projectTitle: string;
  session: RuntimeSession;
}

export class RuntimeSessions {
  private loading?: Promise<RuntimeCatalog>;
  private ledger: DispatchLedger;
  readonly viewerId: string;
  readonly viewerIds: readonly string[];
  readonly allowAllViewers: boolean;
  readonly publishAgents: boolean;
  readonly allowAssistant: boolean;
  readonly imageOutputDirs: readonly string[];
  private readonly images: ImageArtifacts;
  readonly localVoice?: LocalVoiceBridge;
  private readonly adapters: Partial<Record<SessionRuntime, RuntimeAdapter>>;
  constructor(
    viewerId: string,
    adapters: Partial<Record<SessionRuntime, RuntimeAdapter>>,
    ledgerDir: string,
    options: {
      publishAgents?: boolean;
      allowAssistant?: boolean;
      allowAllViewers?: boolean;
      viewerIds?: string[];
      imageOutputDirs?: string[];
      localVoice?: LocalVoiceBridge;
    } = {},
  ) {
    this.viewerId = viewerId;
    this.viewerIds = Array.isArray(options.viewerIds) ? [...options.viewerIds] : [];
    this.allowAllViewers = options.allowAllViewers === true;
    this.adapters = { ...adapters };
    this.ledger = new DispatchLedger(ledgerDir);
    this.publishAgents = options.publishAgents === true;
    this.allowAssistant = options.allowAssistant === true;
    this.imageOutputDirs = [...(options.imageOutputDirs ?? [])];
    this.images = new ImageArtifacts(this.imageOutputDirs);
    this.localVoice = options.localVoice;
  }

  isAllowedViewer(id: string): boolean {
    return this.allowAllViewers || id === this.viewerId || this.viewerIds.includes(id);
  }

  /** Collect non-archived sessions across configured runtimes, prioritized by live state and recency. */
  async unifiedEntries(): Promise<UnifiedRuntimeEntry[]> {
    const rankState: Record<RuntimeSession["state"], number> = {
      attention: 0,
      running: 1,
      idle: 2,
      unknown: 3,
      inactive: 4,
    };
    const perRuntime = await Promise.all(
      RUNTIMES.map(async (runtime): Promise<UnifiedRuntimeEntry[]> => {
        const adapter = this.adapters[runtime];
        if (!adapter) return [];
        const collected: UnifiedRuntimeEntry[] = [];
        try {
          if (typeof adapter.browse === "function") {
            let after: string | undefined;
            for (let pageIndex = 0; pageIndex < 6; pageIndex++) {
              const page = await this.browse({ runtime, view: "sessions", ...(after ? { after } : {}) });
              if (page.view !== "sessions") break;
              for (const entry of page.entries) {
                if (entry.archived || entry.project.id === DSH_ARCHIVE) continue;
                collected.push({
                  runtime,
                  projectId: entry.project.id,
                  projectTitle: entry.project.title,
                  session: entry.session,
                });
              }
              if (!page.next) break;
              after = page.next;
            }
            if (adapter instanceof DshRuntime && after) {
              // A verified session can sort beyond the bounded project preview.
              // Resolve those IDs through the same permission-filtered directory.
              const known = new Set(collected.map((e) => e.session.id));
              const missing = adapter.pinnedSessions().filter((id) => !known.has(id));
              while (missing.length) {
                const page = await this.browse({
                  runtime,
                  view: "exact",
                  sessionIds: missing.splice(0, DSH_DIRECTORY_PAGE_SIZE),
                });
                if (page.view !== "exact") break;
                for (const entry of page.entries) {
                  if (
                    entry.archived ||
                    entry.project.id === DSH_ARCHIVE ||
                    !adapter.originalWindow(entry.project.id, entry.session.id)
                  )
                    continue;
                  collected.push({
                    runtime,
                    projectId: entry.project.id,
                    projectTitle: entry.project.title,
                    session: entry.session,
                  });
                }
              }
            }
          } else {
            const list = projects(runtime, await adapter.list(), sessionPolicy(adapter));
            for (const project of list) {
              for (const s of project.sessions) {
                collected.push({
                  runtime,
                  projectId: project.id,
                  projectTitle: project.title,
                  session: s,
                });
              }
            }
          }
        } catch {
          return [];
        }
        const effRank = (e: UnifiedRuntimeEntry) =>
          e.session.state === "idle" && (e.session.subagentsWorking ?? 0) > 0
            ? rankState.running
            : rankState[e.session.state];
        collected.sort((a, b) => effRank(a) - effRank(b) || (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0));
        return adapter instanceof CodexDesktopRuntime ? collected :
          collected.filter((entry, i) => i < 80 || adapter.originalWindow?.(entry.projectId, entry.session.id));
      }),
    );
    return perRuntime.flat();
  }
  list(): Promise<RuntimeCatalog> {
    if (this.loading) return this.loading;
    this.loading = Promise.all(
      RUNTIMES.flatMap((runtime) => {
        const adapter = this.adapters[runtime];
        if (!adapter) return [];
        return [
          Promise.resolve()
            .then(() => adapter.list())
            .then((ps) => ({ runtime, online: true, projects: projects(runtime, ps, sessionPolicy(adapter)) }))
            .catch(() => ({ runtime, online: false, projects: [] as RuntimeProject[] })),
        ];
      }),
    )
      .then((rs) => ({
        runtimes: rs.map(({ runtime, online }) => ({ runtime, online })),
        projects: rs.flatMap((r) => r.projects),
      }))
      .finally(() => {
        this.loading = undefined;
      });
    return this.loading;
  }
  get hasDirectory(): boolean {
    return this.adapters.dsh instanceof DshRuntime;
  }
  get hasCreate(): boolean {
    return RUNTIMES.some((runtime) => {
      const adapter = this.adapters[runtime];
      return (
        adapter !== undefined &&
        typeof adapter.create === "function" &&
        (runtime === "dsh" || adapter.sendEnabled === true)
      );
    });
  }
  get hasTaskEvents(): boolean {
    return Object.values(this.adapters).some((adapter) => typeof adapter?.taskEvents === "function");
  }

  async createOptions(): Promise<{ launchers: LaunchOption[]; spaces: SpaceInfo[]; folders: string[] }> {
    const LAUNCHER_META: Record<SessionRuntime, LaunchOption> = {
      dsh: { id: "dsh", label: "DSH", takesTask: true },
      codex: { id: "codex", label: "Codex", takesTask: true },
      antigravity: { id: "antigravity", label: "Antigravity（反重力）", takesTask: true },
    };
    const launchers: LaunchOption[] = [];
    const spacesMap = new Map<string, SpaceInfo>();
    const foldersSet = new Set<string>();
    await Promise.all(
      RUNTIMES.map(async (runtime) => {
        const adapter = this.adapters[runtime];
        if (!adapter || typeof adapter.create !== "function" || (runtime !== "dsh" && adapter.sendEnabled !== true))
          return;
        launchers.push(LAUNCHER_META[runtime]);
        if (typeof adapter.knownFolders !== "function") return;
        let known: RuntimeKnownFolder[] = [];
        try {
          known = await adapter.knownFolders();
        } catch {
          known = [];
        }
        for (const f of known) {
          if (!spacesMap.has(f.id)) {
            spacesMap.set(f.id, {
              id: f.id,
              name: f.title,
              ...(f.path ? { folder: f.path } : {}),
              tabs: 0,
              terminals: 0,
            });
          }
          if (f.path) foldersSet.add(f.path);
        }
      }),
    );
    launchers.sort((a, b) => RUNTIMES.indexOf(a.id as SessionRuntime) - RUNTIMES.indexOf(b.id as SessionRuntime));
    return { launchers, spaces: [...spacesMap.values()], folders: [...foldersSet] };
  }

  async createSession(input: {
    runtime: SessionRuntime;
    projectId?: string;
    cwd?: string;
    task?: string;
  }): Promise<RuntimeCreatedSession & { runtime: SessionRuntime }> {
    const adapter = this.adapters[input.runtime];
    if (!adapter) throw OFFLINE();
    if (typeof adapter.create !== "function" || (input.runtime !== "dsh" && adapter.sendEnabled !== true)) {
      throw new RuntimeError("forbidden", "当前运行时未开放远程新建会话。");
    }
    let cleanTask: string | undefined;
    if (typeof input.task === "string") {
      if (
        input.task.length > RUNTIME_SESSION_TEXT_LIMIT ||
        /[\uD800-\uDFFF]/u.test(input.task) ||
        input.task.includes("\0")
      )
        throw INVALID();
      cleanTask = input.task.trim() || undefined;
    }
    let resolvedCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
    if (resolvedCwd === "~") resolvedCwd = homedir();
    if (input.runtime !== "dsh" && !resolvedCwd && input.projectId && typeof adapter.knownFolders === "function") {
      try {
        const known = await adapter.knownFolders();
        resolvedCwd = known.find((f) => f.id === input.projectId)?.path;
      } catch {}
    }
    if (input.runtime !== "dsh" && !resolvedCwd) resolvedCwd = homedir();
    const requestId = randomUUID().toLowerCase();
    try {
      const created = await adapter.create({
        ...(input.projectId && isRuntimeId(input.projectId) ? { projectId: input.projectId } : {}),
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        ...(cleanTask ? { task: cleanTask } : {}),
        requestId,
      });
      return { ...created, runtime: input.runtime };
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      throw UNKNOWN();
    }
  }

  async interrupt(target: {
    runtime: SessionRuntime;
    projectId: string;
    sessionId: string;
  }): Promise<{ interrupted: boolean }> {
    if (!isRuntimeId(target.projectId) || !isRuntimeId(target.sessionId)) throw INVALID();
    const adapter = this.adapters[target.runtime];
    if (!adapter) throw OFFLINE();
    if (target.runtime === "antigravity" && adapter.sendEnabled !== true) {
      throw new RuntimeError("forbidden", "Antigravity 会话未开启控制授权。");
    }
    if (typeof adapter.interrupt !== "function") {
      throw new RuntimeError("unsupported", "当前运行时暂不支持远程停止运行中的任务。");
    }
    try {
      return await adapter.interrupt(target.projectId, target.sessionId);
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      throw UNKNOWN();
    }
  }

  async taskEvents(): Promise<RuntimeTaskEvent[]> {
    const lists = await Promise.all(
      Object.values(this.adapters)
        .filter((adapter): adapter is RuntimeAdapter => typeof adapter?.taskEvents === "function")
        .map((adapter) =>
          Promise.resolve()
            .then(() => adapter.taskEvents!())
            .catch(() => [] as RuntimeTaskEvent[]),
        ),
    );
    return lists.flat().slice(-RUNTIME_TASK_EVENTS_LIMIT);
  }

  browse(input: unknown): Promise<DshDirectoryReply> {
    const req = directoryRequest(input);
    const runtime = req.runtime ?? "dsh";
    const adapter = this.adapters[runtime];
    if (!adapter || typeof adapter.browse !== "function") {
      throw new RuntimeError("unsupported", "这台电脑没有配置所选运行时的会话目录。");
    }
    const allowAg = runtime === "antigravity" && adapter.sendEnabled === true;
    return Promise.resolve()
      .then(() => adapter.browse!(req))
      .then((reply) => directoryReply(reply, req, allowAg));
  }

  async detail(input: unknown): Promise<RuntimeSessionDetail> {
    return (await this.conversation(input)).detail;
  }

  async conversation(input: unknown, before?: string) {
    const p = exact(input, ["runtime", "projectId", "sessionId", "limit"]);
    const runtime = runtimeOf(p.runtime);
    if (
      !runtime ||
      !isRuntimeId(p.projectId) ||
      !isRuntimeId(p.sessionId) ||
      (p.limit !== undefined &&
        (typeof p.limit !== "number" ||
          !Number.isSafeInteger(p.limit) ||
          p.limit < 1 ||
          p.limit > RUNTIME_DETAIL_LIMIT))
    ) {
      throw INVALID();
    }
    const adapter = this.adapters[runtime];
    if (!adapter) throw OFFLINE();
    if (typeof adapter.detail !== "function") {
      throw new RuntimeError("unsupported", "当前运行时暂不支持读取会话详情。");
    }
    const { detail: raw, positions, nextBefore, images } = adapter instanceof CodexDesktopRuntime
      ? await adapter.conversation(p.projectId, p.sessionId, p.limit, before)
      : { detail: await adapter.detail(p.projectId, p.sessionId, p.limit), positions: undefined, nextBefore: null, images: undefined };
    if (raw.project.id !== p.projectId || raw.session.id !== p.sessionId) throw OFFLINE();
    const detail = sanitizeDetail(
      runtime,
      raw as unknown as Record<string, unknown>,
      sessionPolicy(adapter),
    );
    if (this.publishAgents && this.allowAssistant) await this.images.annotate(detail.messages, images);
    return { detail, positions, nextBefore };
  }

  async imageChunk(session: string, event: string, artifact: string, offset: number) {
    const target = parseRuntimeTarget(session);
    if (!this.publishAgents || !this.allowAssistant || !target ||
        session !== encodeRuntimeSessionKey(target.runtime, target.projectId, target.sessionId) ||
        typeof event !== "string" || !event || event.length > 128 ||
        typeof artifact !== "string" || !/^[a-f0-9]{64}$/.test(artifact)) throw INVALID();
    const adapter = this.adapters[target.runtime];
    if (adapter instanceof CodexDesktopRuntime) {
      const { message, images } = await adapter.outputEvent(target.projectId, target.sessionId, event);
      return this.images.chunk(message, images, artifact, offset);
    }
    const page = await this.detail({ ...target, limit: RUNTIME_DETAIL_LIMIT });
    const matches = page.messages.filter(m => m.id === event);
    if (matches.length !== 1 || !matches[0]!.artifacts?.some(i => i.id === artifact)) throw OFFLINE();
    return this.images.chunk(matches[0]!, undefined, artifact, offset);
  }

  async children(input: {
    runtime: SessionRuntime;
    projectId: string;
    sessionId: string;
    sub?: string;
  }): Promise<SubSession[]> {
    const adapter = this.adapters[input.runtime];
    if (!adapter || typeof adapter.children !== "function") return [];
    let querySessionId = input.sessionId;
    if (input.sub) {
      const parsed = parseRuntimeTarget(input.sub);
      if (!parsed || parsed.runtime !== input.runtime) return [];
      const allowed = await this.descends(input.runtime, parsed.sessionId, input.sessionId);
      if (!allowed) return [];
      querySessionId = parsed.sessionId;
    }
    const raw = await adapter.children(querySessionId);
    return raw.map((c) => ({
      key: encodeRuntimeSessionKey(input.runtime, input.projectId, c.sessionId),
      parent: encodeRuntimeSessionKey(input.runtime, input.projectId, c.parent),
      ...(c.parentCall ? { parentCall: c.parentCall } : {}),
      harness: c.harness,
      ...(c.title ? { title: c.title } : {}),
      ...(c.preview ? { preview: c.preview } : {}),
      ...(c.model ? { model: c.model } : {}),
      status: c.status,
      ...(c.statusSince !== undefined ? { statusSince: c.statusSince } : {}),
      ...(c.startedAt !== undefined ? { startedAt: c.startedAt } : {}),
      updatedAt: c.updatedAt,
      ...(c.costUsd !== undefined ? { costUsd: c.costUsd } : {}),
      children: c.children,
    }));
  }

  async descends(runtime: SessionRuntime, sessionId: string, rootSessionId: string): Promise<boolean> {
    if (sessionId === rootSessionId) return true;
    const adapter = this.adapters[runtime];
    if (!adapter || typeof adapter.descends !== "function") return false;
    return await adapter.descends(sessionId, rootSessionId);
  }

  antigravityDesktopReady(project: string, session: string, title: string) {
    const ag = this.adapters.antigravity;
    return ag instanceof AntigravityRuntime && ag.originalReady(project, session, title);
  }

  originalWindow(runtime: SessionRuntime, project: string, session: string) {
    const adapter = this.adapters[runtime];
    return !!adapter?.enqueue && !!adapter.recoverTurn && !!adapter.originalWindow?.(project, session);
  }

  original(p: OriginalRequest, caller: string, lookup: boolean) {
    return originalRequest(p, caller, lookup, this.adapters, this.ledger);
  }

  async send(input: unknown): Promise<RuntimeSessionReceipt> {
    const p = exact(input, ["runtime", "projectId", "sessionId", "requestId", "input"]);
    const runtime = runtimeOf(p.runtime);
    if (
      !runtime ||
      !isRuntimeId(p.projectId) ||
      !isRuntimeId(p.sessionId) ||
      !isRuntimeRequestId(p.requestId) ||
      typeof p.input !== "string" ||
      p.input.length > RUNTIME_SESSION_TEXT_LIMIT ||
      /[\uD800-\uDFFF]/u.test(p.input) ||
      !p.input.trim() ||
      p.input.includes("\0")
    )
      throw INVALID();
    if (runtime === "antigravity" && this.adapters.antigravity?.sendEnabled !== true)
      throw new RuntimeError("forbidden", "Antigravity 会话当前仅支持查看，不支持从手机发送消息。");
    const adapter = this.adapters[runtime];
    if (!adapter) throw OFFLINE();
    if (adapter instanceof CodexDesktopRuntime) throw new RuntimeError("forbidden", "请从原会话发送。");
    // Canonicalize public request IDs and exclude extra input fields from the fence.
    const target: RuntimeSessionSend = {
      runtime,
      projectId: p.projectId,
      sessionId: p.sessionId,
      requestId: p.requestId.toLowerCase(),
      text: p.input,
    };
    const digest = createHash("sha256")
      .update(JSON.stringify([this.viewerId, target.runtime, target.projectId, target.sessionId, target.text]))
      .digest("hex");
    let old: RuntimeSessionReceipt | undefined;
    try {
      old = this.ledger.claim(target.requestId, digest);
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      throw OFFLINE();
    }
    if (old) return old;
    let result: RuntimeSessionReceipt;
    try {
      result = await this.ledger.write(target, () => adapter.send(target));
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      if (e instanceof CodexRuntimeError) {
        if (["thread_busy", "thread_not_loaded", "thread_state_unverified"].includes(e.code))
          throw new RuntimeError("not_found", "未确认这是当前运行时的空闲 Codex 会话，没有发送。");
        if (e.code === "thread_not_allowed" || e.code === "read_only")
          throw new RuntimeError("forbidden", "这个会话未授权发送。");
        if (e.code === "turn_rejected") throw new RuntimeError("bad_request", "Codex 拒绝了这次请求，没有确认接收。");
      }
      throw UNKNOWN();
    }
    if (result?.accepted !== true || result.requestId !== target.requestId) throw UNKNOWN();
    const receipt: RuntimeSessionReceipt = {
      accepted: true,
      requestId: target.requestId,
      ...(isRuntimeId(result.receiptId) ? { receiptId: result.receiptId } : {}),
    };
    try {
      this.ledger.record(target.requestId, receipt);
    } catch {
      /* the claim still prevents a duplicate */
    }
    return receipt;
  }

  async answer(input: unknown): Promise<RuntimeSessionReceipt> {
    const p = exact(input, ["runtime", "projectId", "sessionId", "requestId", "callId", "answers"]);
    const runtime = runtimeOf(p.runtime);
    if (
      !runtime ||
      !isRuntimeId(p.projectId) ||
      !isRuntimeId(p.sessionId) ||
      !isRuntimeRequestId(p.requestId) ||
      typeof p.callId !== "string" ||
      !p.callId.length ||
      p.callId.length > 128 ||
      !Array.isArray(p.answers) ||
      p.answers.length === 0 ||
      p.answers.length > 16
    ) {
      throw INVALID();
    }
    if (runtime === "antigravity" && this.adapters.antigravity?.sendEnabled !== true)
      throw new RuntimeError("forbidden", "Antigravity 会话当前仅支持查看，不支持从手机回答问题。");
    const answers = p.answers.map((raw) => {
      const a = exact(raw, ["id", "selected", "custom"]);
      if (
        typeof a.id !== "string" ||
        !a.id.length ||
        a.id.length > 128 ||
        !Array.isArray(a.selected) ||
        a.selected.length > 32 ||
        !a.selected.every((s) => typeof s === "string" && s.length > 0 && s.length <= 512) ||
        (a.custom !== undefined &&
          (typeof a.custom !== "string" || a.custom.length > 2000 || /[\0\uD800-\uDFFF]/u.test(a.custom)))
      ) {
        throw INVALID();
      }
      return {
        id: a.id,
        selected: a.selected as string[],
        ...(typeof a.custom === "string" && a.custom.trim() ? { custom: a.custom } : {}),
      };
    });
    const adapter = this.adapters[runtime];
    if (!adapter) throw OFFLINE();
    if (typeof adapter.answer !== "function") {
      throw new RuntimeError("unsupported", "当前运行时不支持从手机直接提交选择。");
    }
    const target: RuntimeSessionAnswer = {
      runtime,
      projectId: p.projectId,
      sessionId: p.sessionId,
      requestId: p.requestId.toLowerCase(),
      callId: p.callId,
      answers,
    };
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          "answer",
          this.viewerId,
          target.runtime,
          target.projectId,
          target.sessionId,
          target.callId,
          target.answers,
        ]),
      )
      .digest("hex");
    let old: RuntimeSessionReceipt | undefined;
    try {
      old = this.ledger.claim(target.requestId, digest);
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      throw OFFLINE();
    }
    if (old) return old;
    let result: RuntimeSessionReceipt;
    try {
      result = await this.ledger.write(target, () => adapter.answer!(target));
    } catch (e) {
      if (e instanceof RuntimeError) throw e;
      throw UNKNOWN();
    }
    if (result?.accepted !== true || result.requestId !== target.requestId) throw UNKNOWN();
    const receipt: RuntimeSessionReceipt = {
      accepted: true,
      requestId: target.requestId,
      ...(isRuntimeId(result.receiptId) ? { receiptId: result.receiptId } : {}),
    };
    try {
      this.ledger.record(target.requestId, receipt);
    } catch {
      /* the claim still prevents a duplicate */
    }
    return receipt;
  }
  close() {
    for (const adapter of Object.values(this.adapters)) adapter.close?.();
    this.localVoice?.close();
  }
}

export function loadRuntimeSessions(path: string | undefined): RuntimeSessions | undefined {
  const options = runtimeConfig(path);
  return options && new RuntimeSessions(...options);
}
