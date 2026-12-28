import type { Agent, AssistantAction, AssistantItem, AssistantReplyCorrection, AssistantState, Device } from "@xiaoaixiaoai/protocol";
import { sameOrigin } from "./original-author.ts";

type Live = { items: AssistantItem[]; busy: boolean; busyLabel: string | null };

export function byPublication(a: AssistantItem, b: AssistantItem) {
  return (a.order ?? a.ts) - (b.order ?? b.ts);
}

/** A final cancellation cannot be undone. A held draft, in contrast, can
 * still be resumed. An expired card may be renewed under a new action id. */
export function finalDraftCancellation(item: AssistantItem) {
  const a = item.action;
  return item.role === "assistant" && a?.kind === "send" && a.state === "cancelled" && !a.held;
}

/** The relay retains both the action id and the original, unsubmitted
 * request id on discard. A held card or a delivery cannot acknowledge it. */
export function discardReceipt(item: AssistantItem, result?: AssistantItem) {
  const prior = item.action;
  const a = result?.action;
  return !!result && !!prior && !!a && finalDraftCancellation(result) &&
    result.id === item.id && result.agentSessionKey === item.agentSessionKey &&
    a.id === prior.id && a.agent === prior.agent && a.grantVersion === prior.grantVersion &&
    a.doneAt === undefined && a.delivery?.status === "unknown" && a.delivery.requestId === prior.delivery?.requestId &&
    !a.delivery.turnId && !a.delivery.originalId && !a.delivery.replyId;
}

/** Reconcile a REST read with socket updates received while it was in flight.
 * Keep only changed local rows; untouched rows missing in the read were cleared remotely. */
export function reconcileAssistantRead(before: Live, current: Live, state: AssistantState): AssistantState {
  const old = new Map(before.items.map((item) => [item.id, item]));
  const items = new Map(state.items.map((item) => [item.id, item]));
  for (const item of current.items) {
    const read = items.get(item.id);
    if (read?.dialogue?.excluded || (read && finalDraftCancellation(read))) continue;
    if (read?.action?.state === "expired" && state.discardableDrafts?.includes(read.action.id) &&
        read.action.id === item.action?.id && item.action.state === "pending") continue;
    if (item !== old.get(item.id) || (read && (item.dialogue?.excluded || finalDraftCancellation(item))))
      items.set(item.id, item);
  }
  const busy = current.busy !== before.busy || current.busyLabel !== before.busyLabel ? current.busy : state.busy;
  return { ...state, busy, items: [...items.values()].sort(byPublication).slice(-200) };
}

export function correctionTarget(items: readonly AssistantItem[], command: AssistantReplyCorrection) {
  const found = items.find(i => i.id === command.id);
  if (!found || found.role !== "assistant" || found.action || found.notice || found.error ||
      !found.dialogue?.version || found.dialogue.excluded || found.dialogue.version !== command.version)
    throw new Error("这句答复已变化，请核对原话。");
  return found;
}

/** A changed draft can be saved even on a read-only connection.
 * Confirmation always refers to a version that is already on the relay. */
export function draftButton(action: AssistantAction, body: string, available: boolean) {
  if (action.state !== "pending" || action.held) return { op: "confirm", disabled: true } as const;
  if (action.kind !== "send") return { op: "confirm", disabled: false } as const;
  const changed = !action.supervisionId && action.text !== body;
  return {
    op: changed ? "save" : "confirm",
    disabled: !body.trim() || body.length > 4000 || (!changed && !available),
  } as const;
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

/** Ownership and the original proof are private to the relay. Only the
 * authenticated read may enable discard. A broadcast, even one with the
 * same recipient and text, cannot issue a control or revive approval. */
export function canDiscardDraft(s: DraftSnapshot, item: AssistantItem, now = Date.now()) {
  const a = item.action;
  if (item.role !== "assistant" || a?.kind !== "send" || a.state !== "expired" || a.held ||
      a.supervisionId || a.doneAt !== undefined || !a.id || !s.discardableDrafts?.includes(a.id) ||
      (a.replyToEventId ?? a.after) === undefined) return false;
  const d = a.delivery;
  if (d?.status !== "unknown" || !d.requestId || d.turnId || d.originalId || d.replyId) return false;
  const grant = historyGrant(s, item);
  return !!grant && (grant.expiresAt === null || grant.expiresAt > now);
}

/** The socket may have delivered a more recent draft, cancellation, or reply
 * while the HTTP response was in flight. A late response cannot restore a card. */
export function pendingActionIsCurrent(
  items: AssistantItem[], id: string, itemId: string,
  options: { allowRunning?: boolean; cancel?: boolean } = {},
) {
  const current = items.find((it) => it.id === itemId);
  return (
    current?.action?.id === id &&
    (current.action.state === "pending" ||
      (options.cancel === true && heldDraft(current.action)) ||
      (options.allowRunning === true && current.action.state === "running"))
  );
}
