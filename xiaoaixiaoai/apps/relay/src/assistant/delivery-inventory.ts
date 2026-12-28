import type { DeliveryFact } from "./execution-facts.ts";
import { appointmentTime } from "./personal-schedule.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";
import { timeZone } from "./timezone.ts";

type Read = (target?: string) => { facts: DeliveryFact[]; current: () => boolean };
const category = {
  accepted: "accepted",
  running: "uncertain", queued: "uncertain", unknown: "uncertain", failed: "uncertain",
  pending: "unsent", paused: "unsent", cancelled: "unsent", expired: "unsent", rejected: "unsent",
} as const satisfies Record<DeliveryFact["state"], string>;

function status(row: DeliveryFact) {
  switch (row.state) {
    case "accepted": return "原会话已接收" + (row.replyId ? "，曾核实原文和同轮回信" :
      row.originalId ? "，曾回读原文，同轮回信未核实" : "，原文和同轮回信未核实");
    case "running": return "正在提交，接收未核实";
    case "queued": return "电脑已排队，接收未核实";
    case "unknown": return "接收结果未知";
    case "failed": return "提交出错，接收未核实";
    case "pending": return "草稿待你确认，未发送";
    case "paused": return "草稿已暂停，未发送";
    case "cancelled": return "草稿已取消，未发送";
    case "expired": return row.archived ? "确认已失效，草稿还在，未发送" : "草稿已失效，未发送";
    case "rejected": return "请求被拒绝，未发送";
  }
}

/** A saved receipt describes one card, never every message to an agent.
 * Counts cover the entire retained scope. A list includes only the rows
 * observed on that page. Every selection rechecks even the unseen members. */
export function deliveryInventory(
  { query, deliveries, target, offset = 0 }: Record<string, unknown>, raw: string, read: Read,
) {
  if (typeof query !== "string" || !query.trim() || query.length > 120 || !raw.includes(query))
    throw new Error("请逐字摘录本人本轮询问汇总范围的短语。");
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error("请使用汇总返回的 nextOffset 续查。");
  const all = deliveries === "all" && target === undefined;
  const anchored = deliveries === "same_body" && typeof target === "string" && !!target.trim() && target.length <= 256;
  if (!all && !anchored)
    throw new Error("汇总全部代发用 deliveries=all，不带 target。同文汇总用 same_body 并指定当前投递版本 target。");

  const anchor = anchored ? target : undefined;
  const snapshot = read(anchor);
  const zone = timeZone();
  const current = () => zone === timeZone() && snapshot.current();
  const rows = snapshot.facts.toSorted((a, b) => b.createdAt - a.createdAt);
  const counts = { total: rows.length, accepted: 0, uncertain: 0, unsent: 0 };
  // A paused, cancelled or expired draft is still unsent. Only a
  // currently pending version can ask the owner for approval.
  let awaitingApproval = 0;
  const names = new Map<string, Set<string>>();
  for (const row of rows) {
    counts[category[row.state]]++;
    if (row.state === "pending") awaitingApproval++;
    const name = materialQuote(row.recipient, 80);
    if (!names.has(name)) names.set(name, new Set());
    names.get(name)!.add(row.agent);
  }
  const recipient = (row: DeliveryFact) => {
    const name = materialQuote(row.recipient, 80);
    const agents = names.get(name)!;
    return name + (agents.size === 1 ? "" : "（同名会话 " + ([...agents].indexOf(row.agent) + 1) + "）");
  };
  const match = anchor && rows.find(row => row.target === anchor);
  const scope = "只统计你委托我代发、本机仍保留且当前可查的消息（含草稿）。" + (match ?
    "与 " + appointmentTime(match.createdAt) + " 给" + recipient(match) + "那条正文完全相同的" : "");
  const totals = [
    counts.accepted && "原会话已接收 " + counts.accepted + " 条",
    counts.uncertain && "接收未核实 " + counts.uncertain + " 条",
    counts.unsent && "未发送 " + counts.unsent + " 条",
  ].filter(Boolean);
  const text = scope + "共 " + counts.total + " 条" + (counts.total ? "，" + totals.join("，") + "。" : "，不能据此断定从未发送。") +
    "当前待确认 " + awaitingApproval + " 条。" + (match ? "只比较了可读正文，可能包含不同批次。" : "") +
    (counts.accepted ? "电脑窗口显示未核实。" : "") + (counts.uncertain ? "结果不确定的请勿重发。" : "");

  const key = "deliveries/" + (anchor ?? "*");
  const list = [], candidates = [];
  let budget = 28_000;
  for (let i = offset; i < rows.length && candidates.length < 20; i++) {
    const row = rows[i]!;
    const name = recipient(row);
    const line = (i + 1) + "/" + counts.total + " " + name + "，" + appointmentTime(row.createdAt) + " 创建，" + status(row) + "。";
    const candidate = {
      target: row.target, recipient: materialQuote(row.recipient, 80).slice(1, -1),
      state: row.state, category: category[row.state], createdAt: row.createdAt,
      savedReadback: row.replyId ? "reply" : row.originalId ? "original" : "unverified",
      text: line,
    };
    budget -= JSON.stringify(candidate).length + 1;
    if (budget < 0) {
      if (!candidates.length) throw new Error("这条代发记录过长，无法完整展示。");
      break;
    }
    candidates.push(candidate);
    list.push({ key: key + "/" + row.target, text: line, current, deliveryCard: row.card });
  }
  const next = offset + candidates.length;
  const page = {
    deliveries, target: anchor, counts, awaitingApproval, window: "unverified", candidates,
    nextOffset: next < rows.length ? next : undefined,
    instruction: "汇总 id 只报全范围计数。问谁时选 list，含汇总及本页逐条结果。有 nextOffset 时用相同范围续查，逐页选择 list。savedReadback 只指已存回读记录，本次未读取原会话。",
  };
  const material: ToolMaterial = { rows: [{ key, text, current, list }] };
  return { page, material };
}
