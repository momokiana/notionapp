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

/** Historical lines remain readable. Only an event from the observed
 * turn may be linked as its current reply or used in a progress report. */
export function currentReply(a: Agent, page: Page, turnId?: string) {
  if (a.observation === undefined && page.observation === undefined) return true;
  const observation = sanitizeRuntimeObservation(page.observation);
  return !!observation && observation.phase !== "unknown" && observation.turnId === turnId &&
    sameRuntimeObservation(observation, a.observation);
}
