import { assistantDraftPassage, type Agent, type AgentGrant, type AssistantDraftSuggestion, type AssistantItem, type AssistantState } from "@xiaoaixiaoai/protocol";
import { sameOrigin } from "./original-author.ts";
import { viewerSends } from "./assistant-sync.ts";

type Snapshot = Pick<AssistantState, "items" | "visibleSends" | "grants" | "draftSuggestions">;
type Live = Parameters<typeof viewerSends>[1];
type Source = NonNullable<AssistantDraftSuggestion["source"]>;

function matches(row: AssistantDraftSuggestion, item: AssistantItem) {
  const a = item.action;
  return item.id === row.itemId && item.role === "assistant" && a?.kind === "send" && a.state === "pending" &&
    !a.held && !a.supervisionId && a.doneAt === undefined && !!a.id && a.id === row.actionId &&
    a.delivery?.status === "unknown" && !a.delivery.turnId && !a.delivery.originalId && !a.delivery.replyId &&
    !!a.delivery.requestId && a.delivery.requestId === row.requestId;
}

function samePassage(source: Source, items: readonly AssistantItem[]) {
  if (!source.replyId || !source.version || !Number.isSafeInteger(source.start) || source.start < 0 ||
      (source.section !== undefined && source.section !== "passage") ||
      typeof source.text !== "string" || !source.text.trim() || source.text.length > 2000 ||
      (source.option !== undefined && (!Number.isSafeInteger(source.option) || source.option < 1 || source.option > 12)))
    return false;
  if (items.some(i => i.dialogue?.excluded && i.dialogue.version === source.version &&
      (i.dialogue.quotationOf ?? i.id) === source.replyId)) return false;
  const reply = items.find(i => i.id === source.replyId);
  // A lookup can legitimately reach further back than the phone's recent
  // page. The relay owns legacy fingerprints. If the original is on
  // this page, the passage and any available version must agree.
  if (!reply) return true;
  const d = reply.dialogue;
  const body = assistantDraftPassage(reply);
  return !!body && source.section === body.section && source.start >= body.start &&
    (!d ? reply.replyOrigin === "conversation" :
      (!reply.replyOrigin || reply.replyOrigin === "conversation") &&
      d.deviceId === source.deviceId && d.version === source.version) &&
    body.text.slice(source.start, source.start + source.text.length) === source.text;
}

function hasBasis(source: Source, item: AssistantItem, s: Snapshot) {
  const refs = source.grantVersions;
  return Number.isFinite(source.expiresAt) && Array.isArray(refs) &&
    refs.every(ref => ref?.agent && Number.isSafeInteger(ref.version) && s.grants?.some(g =>
      g.target.agent === ref.agent && g.version === ref.version && g.capabilities.includes("read"))) &&
    refs.some(ref => ref.agent === item.action?.agent && ref.version === item.action?.grantVersion) &&
    samePassage(source, s.items);
}

/** Keep only the paired, current projection in the volatile store. It is
 * intentionally separate from AssistantItem, quoted chat and local drafts. */
export function currentSuggestions(s: Snapshot, deviceId: string | null) {
  return s.draftSuggestions?.flatMap(row => {
    const item = s.items.find(item => matches(row, item));
    if (!item) return [];
    const { source, ...marker } = row;
    if (!deviceId || !source || source.deviceId !== deviceId || !s.visibleSends?.includes(row.actionId) ||
        !hasBasis(source, item, s)) return [marker];
    return [row];
  });
}

export function grantPresent(grant: AgentGrant, agents?: readonly Agent[]) {
  const target = grant.target;
  const matches = agents?.filter(agent => agent.key === target.agent);
  const agent = matches?.[0];
  return matches?.length === 1 && !!agent && !agent.isShell && agent.sessionKey === target.session &&
    sameOrigin(agent, target);
}

/** A separate original session can also have supplied the suggestion.
 * Losing any dependency withdraws the excerpt without changing the draft,
 * its editor, or the relay's approval policy for paired viewers. */
export function draftSuggestion(s: Snapshot, item: AssistantItem, live: Live, deviceId: string | null, now: number) {
  if (!s.items.includes(item)) return;
  const row = s.draftSuggestions?.find(r => matches(r, item));
  if (!row) return;
  const source = row.source;
  const unavailable = { text: undefined, option: undefined, expiresAt: undefined };
  if (!source || !deviceId || source.deviceId !== deviceId || !hasBasis(source, item, s) ||
      !viewerSends({ ...s, items: [item] }, live, now).items.length) return unavailable;
  let expiresAt = source.expiresAt;
  if (expiresAt <= now) return unavailable;
  for (const { agent, version } of source.grantVersions) {
    const grant = s.grants?.find(g => g.target.agent === agent && g.version === version);
    if (!grant?.capabilities.includes("read") || !live.devices[grant.target.device]?.online ||
        !grantPresent(grant, live.agents[grant.target.device])) return unavailable;
    if (grant.expiresAt !== null) {
      if (!(grant.expiresAt > now)) return unavailable;
      expiresAt = Math.min(expiresAt, grant.expiresAt);
    }
  }
  return { text: source.text, option: source.option, expiresAt };
}
