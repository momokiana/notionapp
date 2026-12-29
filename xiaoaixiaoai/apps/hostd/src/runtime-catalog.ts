import { OFFLINE } from "./runtime-errors.ts";
import {
  isRuntimeId,
  sanitizeRuntimeObservation,
  type ModelQuota,
  type QuotaWindow,
  type RuntimeProject,
  type RuntimeSession,
  type SessionRuntime,
} from "@xiaoaixiaoai/protocol";
import { row, label } from "./runtime-input.ts";

export const states = new Set(["running", "idle", "inactive", "attention", "unknown"]);

export interface SessionPolicy {
  codexDesktop?: boolean;
  allowAntigravitySend?: boolean;
}

/** Catalog and transcript must project the same source evidence. Only the
 * configured desktop adapter can supply desktop lifecycle events. */
export function sessionActivity(
  runtime: SessionRuntime,
  raw: Record<string, unknown>,
  policy: SessionPolicy,
): Pick<RuntimeSession, "state" | "canSend" | "observation"> {
  const state = raw.state as RuntimeSession["state"];
  const canSend = (runtime !== "antigravity" || policy.allowAntigravitySend === true) && raw.canSend === true;
  if (runtime !== "codex" || !policy.codexDesktop) return { state, canSend: canSend && state !== "unknown" };
  const observation = sanitizeRuntimeObservation(raw.observation) ?? { source: "codexDesktop", phase: "unknown" };
  const phase = observation.phase;
  return {
    observation,
    state: phase === "running" ? "running" : phase === "waiting" ? "attention" : phase === "unknown" ? "unknown" : "idle",
    canSend: canSend && state === "idle" && phase === "completed",
  };
}

function sanitizeQuotaWindow(raw: unknown): QuotaWindow | undefined {
  const w = row(raw);
  if (!w || typeof w.remainingPercent !== "number" || !Number.isFinite(w.remainingPercent)) return undefined;
  const remainingPercent = Math.max(0, Math.min(100, Math.round(w.remainingPercent * 10) / 10));
  return {
    remainingPercent,
    ...(typeof w.windowMinutes === "number" && Number.isSafeInteger(w.windowMinutes) && w.windowMinutes > 0
      ? { windowMinutes: w.windowMinutes }
      : {}),
    ...(typeof w.resetsAt === "number" && Number.isSafeInteger(w.resetsAt) && w.resetsAt > 0
      ? { resetsAt: w.resetsAt }
      : {}),
    ...(typeof w.label === "string" && w.label.trim() ? { label: label(w.label, "") } : {}),
  };
}

function sanitizeModelQuota(raw: unknown): ModelQuota | undefined {
  const q = row(raw);
  if (!q || typeof q.available !== "boolean") return undefined;
  const primary = sanitizeQuotaWindow(q.primary);
  const secondary = sanitizeQuotaWindow(q.secondary);
  const balance = typeof q.balance === "string" && q.balance.trim() ? label(q.balance, "").slice(0, 32) : undefined;
  const plan = typeof q.plan === "string" && q.plan.trim() ? label(q.plan, "").slice(0, 60) : undefined;
  const updatedAt =
    typeof q.updatedAt === "number" && Number.isSafeInteger(q.updatedAt) && q.updatedAt > 0 ? q.updatedAt : undefined;
  const note = typeof q.note === "string" && q.note.trim() ? label(q.note, "").slice(0, 120) : undefined;
  if (!q.available && !note && !plan) return undefined;
  if (q.available && !primary && !secondary && !balance) return undefined;
  return {
    available: q.available,
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
    ...(balance ? { balance } : {}),
    ...(plan ? { plan } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(note ? { note } : {}),
  };
}

export function sessionTelemetry(
  raw: Record<string, unknown>,
): Pick<RuntimeSession, "model" | "contextTokens" | "contextLimit" | "modelQuota"> {
  const model = typeof raw.model === "string" && raw.model.trim() ? label(raw.model, "").slice(0, 80) : undefined;
  const contextTokens =
    typeof raw.contextTokens === "number" && Number.isSafeInteger(raw.contextTokens) && raw.contextTokens >= 0
      ? raw.contextTokens
      : undefined;
  const contextLimit =
    typeof raw.contextLimit === "number" && Number.isSafeInteger(raw.contextLimit) && raw.contextLimit > 0
      ? raw.contextLimit
      : undefined;
  const modelQuota = sanitizeModelQuota(raw.modelQuota);
  return {
    ...(model ? { model } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(modelQuota ? { modelQuota } : {}),
  };
}

export function subagentCounts(raw: Record<string, unknown>): { subagents?: number; subagentsWorking?: number } {
  const out: { subagents?: number; subagentsWorking?: number } = {};
  if (typeof raw.subagents === "number" && Number.isSafeInteger(raw.subagents) && raw.subagents >= 0) {
    out.subagents = raw.subagents;
  }
  if (
    typeof raw.subagentsWorking === "number" &&
    Number.isSafeInteger(raw.subagentsWorking) &&
    raw.subagentsWorking >= 0
  ) {
    out.subagentsWorking = raw.subagentsWorking;
  }
  return out;
}

/** Never accept paths, history, prompts, or executable values returned by a bridge. */
export function projects(runtime: SessionRuntime, value: unknown, policy: SessionPolicy = {}): RuntimeProject[] {
  // Local desktop membership isn't a remote bridge response. Keep the
  // bridge limits for external adapters and validate every row in both cases.
  const localDesktop = runtime === "codex" && policy.codexDesktop;
  if (!Array.isArray(value) || (!localDesktop && value.length > 20)) throw OFFLINE();
  const projectIds = new Set<string>();
  let count = 0;
  return value.map((raw) => {
    const p = row(raw);
    if (!p || !isRuntimeId(p.id) || projectIds.has(p.id) || !Array.isArray(p.sessions)) throw OFFLINE();
    projectIds.add(p.id);
    const sessionIds = new Set<string>();
    const sessions: RuntimeSession[] = p.sessions.map((rawSession: unknown) => {
      const s = row(rawSession);
      if (
        (!localDesktop && ++count > 100) ||
        !s ||
        !isRuntimeId(s.id) ||
        sessionIds.has(s.id) ||
        typeof s.state !== "string" ||
        !states.has(s.state)
      )
        throw OFFLINE();
      sessionIds.add(s.id);
      return {
        id: s.id,
        title: label(s.title, "未命名会话"),
        ...sessionActivity(runtime, s, policy),
        ...sessionTelemetry(s),
        ...(typeof s.updatedAt === "number" && Number.isSafeInteger(s.updatedAt) && s.updatedAt > 0
          ? { updatedAt: s.updatedAt }
          : {}),
        ...subagentCounts(s),
      };
    });
    return { runtime, id: p.id, title: label(p.title, "未命名项目"), sessions };
  });
}
