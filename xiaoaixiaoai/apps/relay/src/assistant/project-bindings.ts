import {
  sameProjectTarget,
  sameRuntimeObservation,
  sanitizeRuntimeObservation,
  type Agent,
  type Affair,
  type AffairCommand,
  type BriefSource,
  type Device,
  type ProjectLink,
  type RpcResult,
} from "@xiaoaixiaoai/protocol";

export type ProjectCommand = Extract<AffairCommand, { op: "bind" | "unbind" }>;
type Page = RpcResult<"session.events">;
export type ProjectView = {
  agents: () => readonly Agent[];
  devices: () => readonly Device[];
  links: () => readonly ProjectLink[];
  affairs: () => readonly Affair[];
  read: (a: Agent) => Promise<Page>;
};

export function projectFor(links: readonly ProjectLink[], a: Agent) {
  return links.find((link) => sameProjectTarget(link, a));
}

export function projectName(link: ProjectLink) {
  return `${link.project} · ${link.role}`;
}

export function namedProject(links: readonly ProjectLink[], ref: string) {
  return links.filter((l) =>
    [l.project, l.role, projectName(l), l.project + "的" + l.role, l.project + "/" + l.role].includes(ref),
  );
}

export function sameConversation(a: Agent, b: Agent | undefined) {
  return (
    !!b &&
    !a.isShell &&
    !b.isShell &&
    !!a.sessionKey &&
    a.sessionKey === b.sessionKey &&
    a.key === b.key &&
    a.deviceId === b.deviceId &&
    a.source === b.source &&
    a.localId === b.localId &&
    a.harness === b.harness &&
    a.cwd === b.cwd &&
    a.where === b.where
  );
}

export function sourceFor(a: Agent, label: string, event?: string, at?: number): BriefSource {
  return { agent: a.key, session: a.sessionKey!, label, ...(event ? { event } : {}), ...(at ? { at } : {}) };
}

export function validPage(a: Agent, current: Agent | undefined, page: Page) {
  return (
    sameConversation(a, current) &&
    page.sessionKey === a.sessionKey &&
    page.events.every((e) => e.session === a.sessionKey)
  );
}

/** Directory snapshots and the RPC are independent reads. Only a running
 * turn can advance in place, and only up to the evidence being cited.
 * This permits reading progress, never a send, reply or lifecycle change. */
export function runningWindow(a: Agent, live: Agent | undefined, now: number, through = now) {
  if (!live || !sameConversation(a, live) || a.turn !== live.turn ||
      !Number.isSafeInteger(through) || through > now) return false;
  const before = sanitizeRuntimeObservation(a.observation);
  const after = sanitizeRuntimeObservation(live.observation);
  return before?.phase === "running" && after?.phase === "running" &&
    before.turnId === after.turnId && before.startedAt === after.startedAt &&
    before.at! <= after.at! && after.at! <= through;
}

/** The reply and draft path deliberately requires the exact snapshot. */
export function currentReply(a: Agent, page: Page, turnId?: string) {
  if (a.observation === undefined && page.observation === undefined) return true;
  const observation = sanitizeRuntimeObservation(page.observation);
  return !!observation && observation.phase !== "unknown" && observation.turnId === turnId &&
    sameRuntimeObservation(observation, a.observation);
}
