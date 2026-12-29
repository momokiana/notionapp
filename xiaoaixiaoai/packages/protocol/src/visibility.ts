import type { Agent, AgentGrant, Affair, AssistantAction, AssistantItem, AssistantState, Device } from "./index.ts";

export function sameOrigin(a: Agent, origin: NonNullable<Affair["origin"]>) {
  return (
    origin.device === a.deviceId &&
    origin.harness === a.harness &&
    origin.cwd === a.cwd &&
    origin.where === a.where
  );
}

export function grantPresent(grant: AgentGrant, agents?: readonly Agent[]) {
  const target = grant.target;
  const matches = agents?.filter(agent => agent.key === target.agent);
  const agent = matches?.[0];
  return matches?.length === 1 && !!agent && !agent.isShell && agent.sessionKey === target.session &&
    sameOrigin(agent, target);
}

export function heldDraft(action: AssistantAction) {
  return action.kind === "send" && action.state === "cancelled" && action.held === true;
}

type DraftSnapshot = Pick<AssistantState, "items" | "discardableDrafts" | "grants">;

/** Presence can trigger a refresh. It cannot grant access to the draft. */
export function hasDraftRecipient(item: AssistantItem, agents?: readonly Agent[]) {
  const a = item.action;
  if (!a?.agent || !a.origin || !item.agentSessionKey || !agents) return false;
  const matched = agents.filter(agent => agent.key === a.agent);
  const agent = matched[0];
  return matched.length === 1 && !!agent && !agent.isShell && agent.sessionKey === item.agentSessionKey &&
    sameOrigin(agent, a.origin);
}

/** Reset and failed refresh clear the viewer projection. Keep even the
 * archived recipient and its link private until a matching grant returns. */
function readGrant(grants: AssistantState["grants"], item: AssistantItem) {
  const a = item.action;
  if (item.role !== "assistant" || a?.kind !== "send" ||
      !a.agent || !item.agentSessionKey || !a.origin || !a.device || a.device !== a.origin.device ||
      !Number.isSafeInteger(a.grantVersion)) return;
  const origin = a.origin;
  return grants?.find(g => g.version === a.grantVersion && g.target.agent === a.agent &&
    g.target.session === item.agentSessionKey && g.target.device === a.device &&
    g.target.harness === origin.harness && g.target.cwd === origin.cwd && g.target.where === origin.where &&
    g.capabilities.includes("read"));
}

export function historyGrant(s: DraftSnapshot, item: AssistantItem) {
  if (s.discardableDrafts && s.items.find(i => i.id === item.id) === item) return readGrant(s.grants, item);
}

/** The chat is shared. Only the paired REST view identifies which send
 * versions belong on this device's work list. Live presence can narrow
 * that view, never extend it. No projection means no inferred count. */
export function viewerSends(
  s: Pick<AssistantState, "items" | "visibleSends" | "grants">,
  live: { link: string; devices: Record<string, Pick<Device, "online">>; agents: Record<string, Agent[]> },
  now = Date.now(),
) {
  const items: AssistantItem[] = [];
  let expiresAt: number | undefined;
  if (live.link !== "online" || !s.visibleSends || !s.grants) return { items, expiresAt, available: false };
  const ids = new Set(s.visibleSends);
  for (const item of s.items) {
    const a = item.action;
    if (!a?.id || !ids.has(a.id) || a.supervisionId || !a.device || !live.devices[a.device]?.online ||
        !hasDraftRecipient(item, live.agents[a.device])) continue;
    const grant = readGrant(s.grants, item);
    if (!grant) continue;
    if (grant.expiresAt !== null) {
      if (!(grant.expiresAt > now)) continue;
      expiresAt = Math.min(grant.expiresAt, expiresAt ?? Infinity);
    }
    items.push(item);
  }
  return { items, expiresAt, available: true };
}
