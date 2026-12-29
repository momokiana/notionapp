import { agentKey, effectiveAgentStatus, sameProjectTarget, type Agent, type ProjectLink } from "./index.ts";
import { encodeRuntimeLocalId, encodeRuntimeSessionKey, parseRuntimeTarget } from "./runtime-target.ts";

/** A view of currently visible sessions. Neither a saved assignment nor a grant target. */
export type ProjectMembership = Pick<ProjectLink, "agent" | "session" | "device" | "harness" | "cwd" | "where" | "title"> & {
  id: string;
  project: string;
  source: "manual" | "runtime" | "cwd";
  role?: string;
  goal?: string;
  status: Agent["status"];
  updatedAt: number;
};

function inferred(a: Agent) {
  if (a.key !== agentKey(a.deviceId, a.source, a.localId) || !a.deviceId || !a.localId) return;
  if (a.source === "runtime") {
    // A host publishes the same target in two encodings. Never group on the
    // workspace title alone, or reinterpret inconsistent runtime metadata as a cwd.
    const target = parseRuntimeTarget(a.localId);
    if (!target) return;
    const { runtime, projectId, sessionId } = target;
    if (a.harness !== runtime || a.localId !== encodeRuntimeLocalId(runtime, projectId, sessionId) ||
        a.sessionKey !== encodeRuntimeSessionKey(runtime, projectId, sessionId)) return;
    // Hosts without a known workspace use a shared catch-all bucket.
    if ((runtime === "codex" && projectId === "cxp_default") ||
        (runtime === "antigravity" && projectId === "agp_default")) return;
    const project = a.where?.trim();
    if (!project || /[\p{Cc}]/u.test(project)) return;
    return { source: "runtime" as const, project, id: JSON.stringify(["runtime", a.deviceId, runtime, projectId]) };
  }
  // Terminals have no runtime project id. Require an absolute directory on
  // this host, preserving spelling and case instead of guessing a repo root.
  const cwd = a.cwd;
  if (!cwd || /[\p{Cc}]/u.test(cwd)) return;
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])/.test(cwd);
  if (!windows && !cwd.startsWith("/")) return;
  const path = (windows ? cwd.replaceAll("\\", "/") : cwd).replace(/\/+$/, "");
  const parts = path.split("/");
  const project = parts.at(-1);
  if (!project?.trim() || parts.length < 2 || parts.some(p => p === "." || p === "..")) return;
  return { source: "cwd" as const, project, id: JSON.stringify(["cwd", a.deviceId, path]) };
}

/** Resolve only a caller's visible agents. Project ids are grouping keys,
 * never addresses for dispatch, follow-up, access checks or saved settings. */
export function projectDirectory(agents: readonly Agent[], links: readonly ProjectLink[]): ProjectMembership[] {
  const keys = new Set<string>();
  const sessions = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const a of agents) {
    if (keys.has(a.key)) ambiguous.add(a.key);
    keys.add(a.key);
    if (!a.sessionKey || a.isShell) continue;
    const identity = JSON.stringify([a.deviceId, a.sessionKey]);
    const prior = sessions.get(identity);
    if (prior !== undefined) { ambiguous.add(prior); ambiguous.add(a.key); }
    sessions.set(identity, a.key);
  }
  const rows: ProjectMembership[] = [];
  for (const a of agents) {
    if (a.isShell || !a.sessionKey?.trim() || ambiguous.has(a.key)) continue;
    const link = links.find(l => sameProjectTarget(l, a));
    const group = link ? {
      source: "manual" as const, id: JSON.stringify(["manual", link.project]),
      project: link.project, role: link.role, goal: link.goal,
    } : inferred(a);
    if (!group) continue;
    rows.push({
      ...group, agent: a.key, session: a.sessionKey, device: a.deviceId, harness: a.harness,
      cwd: a.cwd, where: a.where, title: a.title || link?.title || "未命名会话",
      status: effectiveAgentStatus(a), updatedAt: a.updatedAt,
    });
  }
  return rows;
}
