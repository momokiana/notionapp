import { randomUUID } from "node:crypto";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { fmtClock } from "./assistant-format.ts";
import type { ExecutionFacts } from "./execution-facts.ts";
import type { WorkOrder } from "./personal-proposal.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { materialQuote } from "./tool-material.ts";
import { citedOutside } from "./work-citations.ts";

type Lookup = ReturnType<ExecutionFacts["open"]>["pendingDrafts"];
type Version = ReturnType<Lookup>[number];

function unchanged(before: Version[], after: Version[]) {
  return before.length === after.length && before.every(({ item, fact, provisional }, i) =>
    item === after[i]!.item && fact.target === after[i]!.fact.target &&
    fact.state === after[i]!.fact.state && provisional === after[i]!.provisional);
}

/** A turn-local choice between changing a particular version and keeping
 * every existing card. A recipient match authorizes neither operation. */
export class DraftTargets {
  private readonly raw: string;
  private readonly lookup: Lookup;
  private readonly offers = new Map<string, { snapshot: string; versions: Version[] }>();
  private readonly reviewed = new Map<string, AssistantItem>();

  constructor(raw: string, lookup: Lookup) {
    this.raw = raw;
    this.lookup = lookup;
  }

  get touched() { return this.reviewed.size > 0; }

  observe(item: AssistantItem) {
    if (!this.reviewed.has(item.id)) this.reviewed.set(item.id, item);
  }

  // The router has already fixed the exact session, device and grant.
  // Even a proposal initially made against an empty set must be checked
  // again after the host read and any asynchronous composition.
  select(agent: string, order: WorkOrder) {
    const versions = this.lookup(agent);
    const { separate } = order;
    if (versions.length || separate) {
      if (!versions.length) throw new Error("先前的待确认草稿已变化，请重新核对。");
      for (const row of versions) if (!row.provisional) this.observe(row.item);
      let offer = this.offers.get(agent);
      if (!offer || !unchanged(offer.versions, versions)) {
        offer = { snapshot: randomUUID(), versions };
        this.offers.set(agent, offer);
      }
      const blocked = versions.some(row => row.provisional || row.fact.state !== "pending");
      if (blocked || !separate || separate.snapshot !== offer.snapshot ||
          (order.message && !/[\p{L}\p{N}]/u.test(separate.request.replaceAll(order.message, ""))) ||
          !citedOutside(this.raw, separate.request, order.message ? [order.message] : [])) {
        const preview = versions.slice(0, 32);
        throw new ChoiceRequired("请先核对要改的草稿，或确认另拟一份。", {
          code: "draft_target_required", agent,
          drafts: preview.map(({ fact, provisional }) => ({
            target: fact.target, createdAt: fact.createdAt, state: provisional ? "restoring" : fact.state,
            priorApprovals: fact.priorApprovals,
          })),
          omitted: versions.length - preview.length,
          ...(!blocked && { snapshot: offer.snapshot }),
          instruction: "此提案未执行，尚未核对同批日程。待确认原卡仍对应原文，暂停或恢复核对中的版本不能确认。用 read_execution 核对目标，有省略时查 search_execution。改稿把 work 换成 revision 并传当前 target，保留其他安排。只有本人明确另拟才用 work.separate，填 snapshot 和本轮另拟要求 request，保留全部原稿。不清楚就问本人。",
        });
      }
    }
    return () => {
      if (!unchanged(versions, this.lookup(agent))) throw new Error("待确认草稿已变化，请重新核对。");
    };
  }

  // Keep the outcome across a failed schedule, an empty commit or another
  // read. Expose no unrelated body in text, speech or the provider history.
  receipts(replaced: ReadonlySet<string>) {
    const paused: string[] = [], pending: string[] = [];
    const live = new Map<string, Version[]>();
    let stale = false;
    for (const [card, item] of this.reviewed) {
      if (replaced.has(card)) continue;
      const agent = item.action!.agent!;
      const rows = live.get(agent) ?? this.lookup(agent);
      live.set(agent, rows);
      const index = rows.findIndex(row => row.fact.card === card && !row.provisional);
      if (index < 0) {
        stale = true;
        continue;
      }
      const { fact, item: current } = rows[index]!;
      const label = "给" + materialQuote(fact.recipient, 80) + "的原稿（" + fmtClock(fact.createdAt) +
        (rows.length > 1 ? "，按待发卡片顺序第 " + (index + 1) + " 份" : "") + "）";
      if (fact.state === "paused") paused.push(label + "改稿未完成，已暂停，旧确认已失效。没有发送。");
      else pending.push(label + (current === item
        ? "没有改动，仍待确认。点原卡会按原文尝试发送。"
        : "已换过版本，当前版本仍待确认。请先核对新卡上的正文。") +
        (fact.priorApprovals ? "更早版本的确认已失效。" : ""));
    }
    const lines = [...paused.slice(0, 4), ...pending.slice(0, 4)];
    if (paused.length > 4) lines.push("另有 " + (paused.length - 4) + " 份已暂停，旧确认已失效。");
    if (pending.length > 4) lines.push("另有 " + (pending.length - 4) + " 份仍待确认，请逐一核对原卡。");
    if (stale) lines.push("原稿或权限已变化，请重新核对当前卡片。");
    return lines;
  }
}
