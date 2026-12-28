import { INVALID, OFFLINE } from "./runtime-errors.ts";
import { runtimeOf } from "./runtime-target.ts";
import {
  DSH_ARCHIVE,
  DSH_UNFILED,
  DSH_DIRECTORY_PAGE_SIZE,
  DSH_DIRECTORY_SEARCH_LIMIT,
  isRuntimeId,
  type DshDirectoryProject,
  type DshDirectoryReply,
  type DshDirectoryRequest,
  type RuntimeSession,
  type SessionRuntime,
} from "@xiaoaixiaoai/protocol";
import { row, exact, label } from "./runtime-input.ts";
import { states, sessionTelemetry, subagentCounts } from "./runtime-catalog.ts";

export function directoryRequest(value: unknown): DshDirectoryRequest {
  const v = row(value);
  const rt = v?.runtime;
  if (rt !== undefined && !runtimeOf(rt)) throw INVALID();
  const withRt = rt === undefined ? {} : { runtime: rt as SessionRuntime };
  if (v?.view === "exact") {
    exact(v, ["view", "sessionIds", "runtime"]);
    if (
      !Array.isArray(v.sessionIds) ||
      !v.sessionIds.length ||
      v.sessionIds.length > DSH_DIRECTORY_PAGE_SIZE ||
      !v.sessionIds.every(isRuntimeId) ||
      new Set(v.sessionIds).size !== v.sessionIds.length
    )
      throw INVALID();
    return { ...withRt, view: "exact", sessionIds: v.sessionIds };
  }
  if (v?.view !== "projects" && v?.view !== "sessions") throw INVALID();
  const cursor = v.after;
  if (cursor !== undefined && !isRuntimeId(cursor)) throw INVALID();
  const page = cursor === undefined ? {} : { after: cursor };
  if (v.view === "projects") {
    exact(v, ["view", "after", "runtime"]);
    return { ...withRt, view: "projects", ...page };
  }
  exact(v, ["view", "after", "projectId", "search", "runtime"]);
  const { search, projectId } = v;
  if (
    (projectId !== undefined && !isRuntimeId(projectId)) ||
    (search !== undefined &&
      (typeof search !== "string" ||
        search.length > DSH_DIRECTORY_SEARCH_LIMIT ||
        /[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(search)))
  )
    throw INVALID();
  return {
    ...withRt,
    view: "sessions",
    ...page,
    ...(projectId !== undefined && { projectId }),
    ...(search !== undefined && { search }),
  };
}

export function directoryReply(
  value: unknown,
  input: DshDirectoryRequest,
  allowAntigravitySend = false,
): DshDirectoryReply {
  const v = row(value);
  if (!v || v.view !== input.view || (v.scope !== "profile" && v.scope !== "selected")) throw OFFLINE();
  if (v.runtime !== undefined && !runtimeOf(v.runtime)) throw OFFLINE();
  const scope = v.scope;
  const replyRuntime = runtimeOf(v.runtime) ?? input.runtime;
  const withReplyRt = v.runtime !== undefined ? { runtime: v.runtime as SessionRuntime } : {};
  const named = (raw: unknown, fallback: string): DshDirectoryProject => {
    const r = row(raw);
    if (!r || !isRuntimeId(r.id)) throw OFFLINE();
    if (r.runtime !== undefined && !runtimeOf(r.runtime)) throw OFFLINE();
    const safe =
      typeof r.title === "string" && !/[/\\\uD800-\uDFFF]/u.test(r.title) ? label(r.title, fallback) : fallback;
    return { id: r.id, title: safe, ...(r.runtime !== undefined ? { runtime: r.runtime as SessionRuntime } : {}) };
  };
  const bounded = (raw: unknown): unknown[] => {
    if (!Array.isArray(raw) || raw.length > DSH_DIRECTORY_PAGE_SIZE) throw OFFLINE();
    return raw;
  };
  const paged = (ids: string[], after?: string) => {
    let previous = after ?? "";
    for (const id of ids) {
      if (id <= previous) throw OFFLINE();
      previous = id;
    }
    if (v.next === undefined) return {};
    if (ids.length !== DSH_DIRECTORY_PAGE_SIZE || !isRuntimeId(v.next) || v.next !== ids.at(-1)) throw OFFLINE();
    return { next: v.next };
  };
  if (input.view === "projects") {
    const rows = bounded(v.projects).map((p) => named(p, "未命名项目"));
    if (scope === "selected" && rows.some((p) => p.id === DSH_ARCHIVE || p.id === DSH_UNFILED)) throw OFFLINE();
    return {
      ...withReplyRt,
      view: "projects",
      scope,
      projects: rows,
      ...paged(
        rows.map((p) => p.id),
        input.after,
      ),
    };
  }
  const seen = new Set<string>();
  const entries = bounded(v.entries).map((raw) => {
    const item = row(raw);
    if (item?.runtime !== undefined && !runtimeOf(item.runtime)) throw OFFLINE();
    const project = named(item?.project, "未命名项目");
    const s = row(item?.session);
    const sessionName = named(s, "未命名会话");
    const entryRuntime = runtimeOf(item?.runtime) ?? project.runtime ?? replyRuntime;
    const isDsh = entryRuntime === undefined || entryRuntime === "dsh";
    if (
      !s ||
      typeof s.state !== "string" ||
      !states.has(s.state) ||
      typeof item?.archived !== "boolean" ||
      seen.has(sessionName.id) ||
      (isDsh ? item.archived !== (project.id === DSH_ARCHIVE) : project.id === DSH_ARCHIVE) ||
      (scope === "selected" && (item.archived || project.id === DSH_UNFILED))
    )
      throw OFFLINE();
    seen.add(sessionName.id);
    const state = item.archived ? "inactive" : (s.state as RuntimeSession["state"]);
    const canSend =
      !item.archived &&
      s.canSend === true &&
      (entryRuntime !== "antigravity" || allowAntigravitySend) &&
      (state === "idle" ||
        state === "running" ||
        state === "attention" ||
        (scope === "profile" && entryRuntime !== "codex" && state === "inactive"));
    const updatedAt =
      typeof s.updatedAt === "number" && Number.isSafeInteger(s.updatedAt) && s.updatedAt > 0 ? s.updatedAt : undefined;
    return {
      ...(item.runtime !== undefined ? { runtime: item.runtime as SessionRuntime } : {}),
      project,
      session: {
        id: sessionName.id,
        title: sessionName.title,
        state,
        canSend,
        ...sessionTelemetry(s),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...subagentCounts(s),
      },
      archived: item.archived,
    };
  });
  if (input.view === "exact") {
    if (v.next !== undefined || entries.some((e) => !input.sessionIds.includes(e.session.id))) throw OFFLINE();
    return { ...withReplyRt, view: "exact", scope, entries };
  }
  if (input.projectId !== undefined && entries.some((e) => e.project.id !== input.projectId)) throw OFFLINE();
  return {
    ...withReplyRt,
    view: "sessions",
    scope,
    entries,
    ...paged(
      entries.map((e) => e.session.id),
      input.after,
    ),
  };
}
