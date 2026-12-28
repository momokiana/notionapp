import { DSH_DIRECTORY_PAGE_SIZE, isRuntimeId, type DshDirectoryEntry, type RuntimeSessionState } from "@xiaoaixiaoai/protocol";

export interface DshFollow { hostId: string; sessionId: string; remind: boolean }
export interface DshFollowStore { server: string; viewer: string; items: DshFollow[] }
export const FOLLOW_LIMIT = DSH_DIRECTORY_PAGE_SIZE;
const NONE: DshFollow[] = [];

/** Pairing scopes the phone's bookmarks; only opaque IDs, never title/history. */
export function followsFor(saved: DshFollowStore | null, server: string | null, viewer: string | undefined): DshFollow[] {
  return server && viewer && saved?.server === server && saved.viewer === viewer && Array.isArray(saved.items) &&
    saved.items.length <= FOLLOW_LIMIT && saved.items.every((x) => x && isRuntimeId(x.hostId) && isRuntimeId(x.sessionId) && typeof x.remind === "boolean") ? saved.items : NONE;
}

export function updateFollow(items: DshFollow[], hostId: string, sessionId: string, mode: "follow" | "unfollow" | "remind" | "mute"): DshFollow[] | null {
  if (!isRuntimeId(hostId) || !isRuntimeId(sessionId)) return null;
  const at = items.findIndex((s) => s.hostId === hostId && s.sessionId === sessionId);
  if (mode === "follow") return at >= 0 ? items : items.length < FOLLOW_LIMIT ? [...items, { hostId, sessionId, remind: false }] : null;
  if (at === -1) return items;
  if (mode === "unfollow") return items.filter((_, i) => i !== at);
  return items.map((s, i) => i === at ? { ...s, remind: mode === "remind" } : s);
}

/** Only a continuously observed running → idle is a notice. It isn't a task-success signal. */
export function observedIdle(previous: ReadonlyMap<string, RuntimeSessionState>, entries: DshDirectoryEntry[], subscribed: ReadonlySet<string>) {
  const observed = new Map<string, RuntimeSessionState>();
  let count = 0;
  for (const e of entries) {
    if (e.archived || !subscribed.has(e.session.id)) continue;
    const effState: RuntimeSessionState =
      e.session.state === "idle" && (e.session.subagentsWorking ?? 0) > 0 ? "running" : e.session.state;
    if (previous.get(e.session.id) === "running" && effState === "idle") count++;
    observed.set(e.session.id, effState);
  }
  return { observed, count };
}
