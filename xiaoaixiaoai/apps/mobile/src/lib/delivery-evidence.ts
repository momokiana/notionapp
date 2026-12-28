import type { AssistantAction, Delivery } from "@xiaoaixiaoai/protocol";

const id = (s?: string): s is string => typeof s === "string" && !!s.trim() && s.length <= 256;

/** A draft reserves a request id before it has ever been sent. A receipt
 * link and the labels on the same card must agree on what was observed. */
export function actionDelivery(action: AssistantAction) {
  const d = action.delivery;
  if (action.kind !== "send" || !d || !id(d.requestId)) return;
  if (action.state === "unknown" || action.state === "queued")
    return { requestId: d.requestId, status: action.state === "queued" && d.status === "queued" ? "queued" : "unknown" } satisfies Delivery;
  if (action.state !== "done") return;
  const newer = (s?: string) => s !== action.after && s !== action.replyToEventId ? s : undefined;
  return normalizeDelivery({ ...d, originalId: newer(d.originalId), replyId: newer(d.replyId) });
}

/** A display capability is not evidence of a visible desktop window.
 * Ignore residual fields on non-final or malformed legacy receipts. */
export function normalizeDelivery(d: Delivery): Delivery {
  const accepted = d.status === "accepted" && id(d.requestId) && id(d.turnId);
  const original = accepted && id(d.originalId);
  const reply = original && id(d.replyId) && d.replyId !== d.originalId;
  return {
    requestId: d.requestId,
    status: accepted ? "accepted" : d.status === "queued" || d.status === "rejected" ? d.status : "unknown",
    ...(d.reason && { reason: d.reason }),
    ...(accepted && { turnId: d.turnId }),
    ...(original && { originalId: d.originalId }),
    ...(reply && { replyId: d.replyId }),
  };
}

export function deliveryEvidence(d: Delivery) {
  const normalized = normalizeDelivery(d);
  const facts = [
    normalized.status === "rejected" ? "会话没有接收" : normalized.status === "accepted" ? "原会话已接收" : "尚未核实接收",
    "原文 · " + (normalized.originalId ? "已回读" : "尚未核实"),
    "电脑窗口 · 尚未核实显示",
    "本轮回信 · " + (normalized.replyId ? "已收到" : "尚未核实"),
  ];
  return { normalized, facts };
}
