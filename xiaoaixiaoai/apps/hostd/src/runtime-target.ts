import { isRuntimeId, type SessionRuntime } from "@xiaoaixiaoai/protocol";
/** Encode a runtime target into an unambiguous `Agent.localId` (`~` is excluded from `isRuntimeId`). */
export function encodeRuntimeLocalId(runtime: SessionRuntime, projectId: string, sessionId: string): string {
  return `${runtime}~${projectId}~${sessionId}`;
}

/** Encode a runtime target into an unambiguous `Agent.sessionKey` / `SessionInfo.key`. */
export function encodeRuntimeSessionKey(runtime: SessionRuntime, projectId: string, sessionId: string): string {
  return `runtime~${runtime}~${projectId}~${sessionId}`;
}

/** Parse either `localId` (`<runtime>~<projectId>~<sessionId>`) or `sessionKey` (`runtime~...`). */
export function parseRuntimeTarget(
  value: string,
): { runtime: SessionRuntime; projectId: string; sessionId: string } | null {
  if (typeof value !== "string" || !value) return null;
  const raw = value.startsWith("runtime~") ? value.slice("runtime~".length) : value;
  const parts = raw.split("~");
  if (parts.length !== 3) return null;
  const runtime = runtimeOf(parts[0]);
  if (!runtime || !isRuntimeId(parts[1]) || !isRuntimeId(parts[2])) return null;
  return { runtime, projectId: parts[1], sessionId: parts[2] };
}

export function runtimeOf(value: unknown): SessionRuntime | undefined {
  return value === "dsh" || value === "codex" || value === "antigravity" ? value : undefined;
}
