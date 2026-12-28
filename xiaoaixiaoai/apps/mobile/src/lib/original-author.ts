import type { Affair, Agent, AssistantItem, ConvEvent, Delivery } from "@xiaoaixiaoai/protocol";
import type { Pending } from "./manual-request";

export function sameOrigin(a: Agent, origin: NonNullable<Affair["origin"]>) {
  return (
    origin.device === a.deviceId &&
    origin.harness === a.harness &&
    origin.cwd === a.cwd &&
    origin.where === a.where
  );
}

/** One exact, complete user turn. Repeated text, duplicate user records or
 * an unconfirmed submission never become evidence of who sent it. */
export function confirmedOriginal(
  events: readonly ConvEvent[],
  id: string,
  session: string,
  turn: string | undefined,
  text?: string,
) {
  if (!turn || !id || !session) return false;
  const matches = events.filter(
    (e) => e.session === session && e.turnId === turn && e.kind === "user_message" && !e.synthetic,
  );
  const actual = matches[0];
  return (
    matches.length === 1 && events.filter(e => e.id === id).length === 1 &&
    actual?.kind === "user_message" &&
    actual.id === id &&
    !actual.partial &&
    !actual.truncated &&
    (text === undefined || actual.text === text)
  );
}

/** Original transcripts and previews must agree about authorship. Even a
 * matching text and turn cannot establish the sender across workspaces. */
export function originalAuthor(
  a: Agent,
  event: ConvEvent,
  events: readonly ConvEvent[],
  items: readonly AssistantItem[],
  affairs: readonly Affair[],
  pending?: Pending,
  receipt?: Delivery,
) {
  if (event.kind !== "user_message") return "对方原话";
  if (!a.sessionKey || event.session !== a.sessionKey || !a.key.startsWith(a.deviceId + "/") ||
      !confirmedOriginal(events, event.id, event.session, event.turnId, event.text)) return "用户原文";

  const sent = items.some(({ action, agentSessionKey }) => {
    const d = action?.delivery;
    return agentSessionKey === event.session && action?.agent === a.key && action.kind === "send" &&
      (!action.device || action.device === a.deviceId) && (!action.origin || sameOrigin(a, action.origin)) &&
      action.state === "done" && d?.status === "accepted" && d.turnId === event.turnId && action.text === event.text &&
      event.id !== action.after && event.id !== action.replyToEventId &&
      (d.originalId === undefined || d.originalId === event.id);
  }) || affairs.some(f =>
    f.kind === "follow" && f.session === event.session && f.agent === a.key && f.actionId &&
    (!f.origin || sameOrigin(a, f.origin)) && f.turnId === event.turnId && f.text === event.text
  );
  const phone = pending?.request.agent === a.key && pending.request.session === event.session &&
    ((receipt?.status === "accepted" && receipt.requestId === pending.request.requestId &&
      receipt.originalId === event.id && receipt.turnId === event.turnId && pending.request.input === event.text) ||
     pending.previous?.some(s => s.id === event.id && s.turn === event.turnId));
  if (sent && phone) return "用户原文";
  return sent ? "爱弥斯代发" : phone ? "我 · 手机" : "用户原文";
}
