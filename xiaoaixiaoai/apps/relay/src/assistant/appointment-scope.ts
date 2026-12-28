import { randomUUID } from "node:crypto";
import type { Affair, AssistantItem } from "@xiaoaixiaoai/protocol";
import { active } from "./affairs.ts";
import { appointmentHistory } from "./appointment-history.ts";
import { AppointmentComparison } from "./appointment-comparison.ts";
import { appointmentVersion } from "./personal-schedule.ts";
import { isCredential } from "./memory.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { citedOutside } from "./work-citations.ts";
import { isSource } from "./work-sources.ts";
import type { Job } from "./work-book.ts";
import type { AppointmentChoice, SourceChoice } from "./personal-proposal.ts";

type Kind = "reminder" | "todo" | "pending";
type Proposal = AppointmentChoice & { text: string; source?: SourceChoice };
type Model = {
  owner: string; raw: string; entries: () => readonly Affair[]; items: () => readonly AssistantItem[];
  receipts: () => Map<string, Job[]>; read: (entry: Affair) => boolean;
  prior?: string; addressed: ReadonlySet<string>;
};

/** A turn-local inventory describes the existing appointments that a
 * separate creation will leave in place. A work item that hasn't chosen
 * a reminder or todo yet must also account for the live agenda. No names
 * are inferred from the category, the previous turn or the row count. */
export function appointmentScope(input: Model) {
  const { raw, read } = input;
  const comparison = new AppointmentComparison();
  const offers = new Map<Kind, { members: Affair[]; snapshot: string }>();
  const applies = (entry: Affair, kind: Kind) => !entry.agent && !isCredential(entry.text) &&
    (kind === "pending" ? entry.kind === "reminder" || entry.kind === "todo" : entry.kind === kind);

  const projection = (kind: Kind) => {
    const members = input.entries().filter(a => applies(a, kind) &&
      (active(a) || (a.state === "cancelled" && raw.includes(a.text))));
    if (!members.length) {
      offers.delete(kind);
      return;
    }
    let offer = offers.get(kind);
    if (!offer || offer.members.length !== members.length || members.some((a, i) => a !== offer!.members[i])) {
      offer = { members, snapshot: randomUUID() };
      offers.set(kind, offer);
    }
    return { snapshot: offer.snapshot, count: members.length };
  };

  /** A version proves the identity of a row. The decision to keep that
   * row and add another has a different source, the owner's current words.
   * Revalidate both, even for a prospective job that can't yet run. */
  const create = (kind: Kind, proposal: Proposal, entries = input.entries(), prior?: Affair, edited?: Set<string>) => {
    const { text, retain, addition, source } = proposal;
    const rows = entries.filter(f => f !== prior && !edited?.has(f.id) && applies(f, kind));
    const live = rows.filter(active);
    const receipts = input.receipts();
    const items = input.items();
    const matches = (name: string) => name === text || citedOutside(raw, name, [text]);
    // Retired titles remain searchable even when the last title was
    // cancelled. A prior title can never become an edit credential.
    // A snapshot of the agenda contains no bodies. It cannot establish
    // that the caller compared a new proposal to any concrete appointment.
    // The previous turn's verified handoffs survive process exit. A focus
    // can require a read, never grant the right to edit or choose a target.
    // An already separate pending job has its own identity. Its handoff
    // cannot be used to skip a named or inspected agenda row. Requiring
    // another read of a different completed sibling would disclose its
    // private title when the pending source alone resolves the question.
    const addressed = (entry: Affair) => !isSource(source) && (input.addressed.has(entry.id) || (input.prior &&
      receipts.get(entry.id)?.some(j => j.receipts?.some(r => r.id === entry.id && r.item === input.prior))));
    const related = rows.filter(entry => (active(entry) && (read(entry) || matches(entry.text) || addressed(entry))) ||
      (entry.state === "cancelled" && entry.text === text) ||
      appointmentHistory(entry, input.owner, items, receipts.get(entry.id))
        .some(n => n.text !== entry.text && matches(n.text)));
    if (!related.length && retain) throw new Error("要保留的旧项已经变化，请重新核对。");
    const explicitlyKept = !related.length || (typeof retain === "string" ? comparison.covers(retain, related)
      : retain?.length === related.length && related.every(f => read(f) &&
        retain.some(r => r.target === f.id && r.version === appointmentVersion(f))));
    const view = projection(kind);
    const cancelled = related.some(a => a.state === "cancelled" && a.text === text);
    const independent = addition ? view && (!cancelled || raw.includes(text)) &&
      addition.snapshot === view.snapshot && raw.includes(addition.request) &&
      (raw.includes(text) ? addition.request.includes(text) : isSource(source) || kind === "pending")
      : !!prior || (!live.length && !cancelled);
    if (independent && explicitlyKept) return related.length ? related : undefined;
    throw new ChoiceRequired(related.length ? "已有相关的私人事项，需要先核对是改动还是另加。"
      : "请先区分另加一件还是改动旧项。", {
      code: "appointment_choice_required",
      instruction: "若是指代旧项，先 read_execution，用读到的 target 和 version 在 plan_commitments 修改。改正文用 edit，改期用 reschedule，不先另建委托。" +
        "保留旧项另办才传 addition，snapshot 复制 additions 对应的快照，request 逐字摘录本轮独立要求，含本轮新标题。" +
        (kind === "pending" ? "另记待补才将 additions.pending 的 snapshot 和 request 一起放入该项的 addition。" : "") +
        (related.length ? "另建还须逐项 read_execution 后附 retain。有 compare 可直接用它调用 read_execution，读完各页再选最后的 retain。已取消的旧标题必须由本人本轮重新提出，查询旧事不重建。" : "") +
        "本轮未重复正文时核对待补原话，request 摘录本人续办要求。来源不能证明是新增，原意不清先问本人。",
      ...(related.length ? {
        ...(related.length > 1 && { compare: comparison.offer(related), count: related.length }),
        ...(related.length <= 12 && { retain: related.map(f => ({ target: f.id, version: appointmentVersion(f) })) }),
        ...(raw.includes(text) && { text }),
      } : { candidates: live.slice(-12).map(f => ({ target: f.id, version: appointmentVersion(f) })) }),
      additions: { [kind]: view },
    });
  };
  return { read, projection, create, compare: (args: Record<string, unknown>) => comparison.read(args, input.entries) };
}
export type AppointmentScope = ReturnType<typeof appointmentScope>;
