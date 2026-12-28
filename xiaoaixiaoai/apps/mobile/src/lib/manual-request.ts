import type { Delivery, OriginalRequest } from "@xiaoaixiaoai/protocol";
import { normalizeDelivery } from "./delivery-evidence.ts";

type SentId = { id: string; turn: string };
export type Pending = { request: OriginalRequest; result: Delivery; previous?: SentId[] };

export function verifiedReceipt(request: OriginalRequest, result?: Delivery): Delivery {
  if (result?.requestId !== request.requestId) return { requestId: request.requestId, status: "unknown" };
  // Only reconcileDelivery, using the independently loaded transcript, can
  // supply original/reply IDs. A submission response or storage row cannot.
  const { requestId, status, turnId, reason } = result;
  return normalizeDelivery({ requestId, status, turnId, reason });
}

export function restoredRequest(raw: string, agent: string, session: string, validId: (id: string) => boolean): Pending {
  const row = JSON.parse(raw) as Pending;
  const r = row?.request;
  if (!r || r.agent !== agent || r.session !== session || !validId(r.requestId) ||
      typeof r.input !== "string" || !r.input.trim() || row.result?.requestId !== r.requestId)
    throw new Error("请求与当前会话不匹配");
  return {
    request: r, result: verifiedReceipt(r, row.result),
    previous: Array.isArray(row.previous)
      ? row.previous.filter(s => typeof s?.id === "string" && typeof s.turn === "string" && s.id && s.turn).slice(-40) : [],
  };
}
