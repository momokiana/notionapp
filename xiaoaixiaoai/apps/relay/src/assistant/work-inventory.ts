import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";
import type { Grants, Job } from "./work-book.ts";
import type { SourceRef } from "./personal-proposal.ts";
import { fmtTime } from "./assistant-format.ts";
import { previousNames } from "./work-history.ts";
import { retiredRows } from "./retired-conditions.ts";
import { displayedConditions, priorSchedule, scheduleView } from "./work-schedule.ts";
import { displayExcerpts } from "./work-citations.ts";
import { measuredExcerpt, pendingChanges, type Original } from "./work-time-amendments.ts";
import { conflictingTitle } from "./search-coverage.ts";
import { isCredential } from "./memory.ts";

type History = {
  owner: string;
  raw: string;
  jobs: () => Job[];
  allowed: (grants: Grants) => boolean;
  items: () => readonly AssistantItem[];
};

const stages = {
  pending: ["待补充", "还在等你补充"],
  retained: ["条件已暂存", "的条件已暂存，还没有办理"],
  review: ["改动待核对", "有改动待核对，暂缓办理"],
  retry: ["待重试", "还有步骤待重试"],
  paused: ["已暂停", "已暂停"],
  taken: ["已接手", "已交由你接手"],
  verify: ["结果待核实", "上次被打断，仍需核对实际记录"],
  processing: ["办理中", "正在办理，结果未核实"],
} as const;

function stage(job: Job): keyof typeof stages {
  if (job.processing) return "processing";
  if (job.verify) return "verify";
  if (job.state === "taken" || job.state === "paused") return job.state;
  const schedule = scheduleView(job);
  if (job.unresolved?.length || schedule === "review") return "review";
  if (job.conditions.some(c => c.need === "retry")) return "retry";
  // "Open" is not a missing field. A dated proposal can be deliberately
  // deferred even when the owner has supplied the requested conditions.
  if (schedule) return "retained";
  return "pending";
}

const status = (job: Job) => stages[stage(job)][1];

/** A work group, a question, a condition, a receipt and an appointment
 * can each refer to several jobs or to none. Count only the accessible
 * job identities, before paging. Revalidate even the empty set. */
export function workInventory({ inventory = "all", query }: Record<string, unknown>, raw: string,
  liveJobs: () => Job[], amendments?: (job: Job) => Original[] | undefined): ToolMaterial {
  if (inventory !== "all" && inventory !== "pending") throw new Error("请选择未办委托 all 或待补充 pending。");
  if (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 120 ||
      !raw.includes(query) || isCredential(query))) throw new Error("按现标题统计请摘录本人本轮所问的对象原话。");
  const select = () => liveJobs().filter(job => {
    const kind = stage(job);
    if (inventory === "pending" && kind !== "pending" && kind !== "review" && kind !== "retained") return false;
    if (!query) return true;
    const title = job.body?.text;
    if (!title || isCredential(title) || !title.toLowerCase().includes(query.toLowerCase())) return false;
    if (conflictingTitle(raw, title, query)) throw new Error("请保留本人原话中对事项的限定再查。");
    return true;
  });
  const jobs = select();
  const members = new Set(jobs);
  const current = () => {
    const fresh = select();
    return fresh.length === members.size && fresh.every(job => members.has(job));
  };
  const counts = new Map<keyof typeof stages, number>();
  for (const job of jobs) {
    const key = stage(job);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const summary = [...counts].map(([key, count]) => stages[key][0] + " " + count + " 项");
  const scope = inventory === "all" ? "未办结委托" :
    counts.has("retained") ? "待补充、核对改动或已暂存的委托" : "待补充或核对改动的委托";
  const text = "本端当前可查的" + (query ? "现标题含" + materialQuote(query, 120) + "的" : "") +
    scope + "共 " + jobs.length + " 项" +
    (summary.length > 1 || counts.has("retained") || (inventory === "all" && jobs.length) ? "，其中" + summary.join("、") : "") + "。";
  // A count never exposes a body. Even an explicit full list keeps
  // messages, draft instructions and unattributed conversation private.
  const list = jobs.map(job => {
    const label = !job.body ? "未定事项" : job.body.purpose === "life" ? materialQuote(job.body.text)
      : job.body.purpose === "message" ? "捎话委托" : "拟稿委托";
    const readNote = () => amendments && stage(job) === "review" ? clockNotes(job, amendments(job)) : "";
    const note = readNote();
    return { key: "work/" + job.source.id, text: label + status(job) + "。",
      current: note ? () => current() && note === readNote() : current,
      detail: conditionReport(job) + note };
  });
  return { rows: [{ key: JSON.stringify(["work-count", inventory, query]), text, current, list }] };
}

// Show complete, time-only clauses from a verified amendment as quotations
// on request. Do not disclose adjoining words, infer which clock won, or
// turn a read-only report into approval to use any of them.
function clockNotes(job: Job, amendments: Original[] = []) {
  const changes = pendingChanges(job);
  return amendments.flatMap(original => {
    const change = changes.find(c => c.item === original.item);
    if (!change || isCredential(original.authored)) return [];
    const quoted = displayExcerpts(original.authored).map(text => text.replace(/[\p{P}\s]+$/u, "").trim())
      .filter(s => s && measuredExcerpt(change, original, s));
    return quoted.length ? ["你在 " + fmtTime(original.at) + " 的改口原话里还提过" +
      [...new Set(quoted)].slice(-3).map(s => materialQuote(s)).join("、") + "，时间尚未核定。"] : [];
  }).slice(-2).join("");
}

// Dates can be relative. Preserve both the owner's words and when they
// were said. These are attributed conditions, not a scheduled reminder.
function details(job: Job) {
  if (job.body?.purpose !== "life") return "";
  const conditions = displayedConditions(job).filter(c =>
    !c.scope && !c.fragment && !c.directory && !c.subjectSpans?.length && c.need !== "retry" &&
    c.authored.trim() && !c.authored.includes(job.body!.text));
  const unresolved = job.unresolved?.flatMap(a => a.unassigned && a.conditions ?
    a.conditions.map(text => materialQuote(text, 60) + "是否用于这件事还没确定。") : []) ?? [];
  return (priorSchedule(job) ? "改名前的时刻未沿用，当前时间待核对。" : "") +
    (conditions.length > 3 ? "最近三条条件中，" : "") +
    conditions.slice(-3).map(c => "你在 " + fmtTime(c.at) + " 提过" + materialQuote(c.authored, 100) + "。").join("") +
    unresolved.slice(-3).join("");
}

/** These are the owner's surviving terms and the status of binding
 * them to a time. Don't infer a missing field from an old question,
 * or pronounce a pending time an active reminder. */
function conditionReport(job: Job) {
  if (job.body?.purpose !== "life" || job.processing || job.verify) return "";
  const recorded = details(job);
  const clock = scheduleView(job);
  if (clock === "review") return priorSchedule(job) ? recorded : recorded + "原时刻需重新核对。";
  if (!clock) return recorded + "还没排定完整的提醒时间。";
  if (!clock.at) return recorded + "这项不定时。";
  const time = typeof clock.at === "string" ? clock.at.replace("T", " ") : "开始后 " + clock.at.in_minutes + " 分钟";
  return recorded + "暂定 " + time + "，尚未安排。";
}

/** A work id controls a job. Only a selected observation can describe its
 * status. Offer the same page the model read, and only disclose prior names
 * on an explicit owner-authored search. Neither proves execution. */
export function workMaterials(h: History, page: SourceRef[], query: unknown = "", offset: unknown = 0,
  history?: unknown): ToolMaterial | undefined {
  // The caller pages these together with receipt-backed quotations.
  if (history === "retired") return { rows: retiredRows(h.owner, h.raw, query, h.items, selected =>
    h.jobs().flatMap(job => job.retired?.length && job.state !== "completed" &&
      (!selected || selected.job === job) && h.allowed(job.grants) ? [{ job }] : [])) };
  if (typeof query !== "string" || (query && (!query.trim() || !h.raw.includes(query))) || query.length > 120) return;
  const items = h.items();
  const rows = [];
  const visible = new Map(page.map(ref => [ref.id, ref.version]));
  const active = [];
  let matched = false;
  for (const job of h.jobs()) {
    if (!job.body || job.processing || !h.allowed(job.grants)) continue;
    // A completed personal job's title is only the name at handoff.
    // The agenda owns its current state, including subsequent edits.
    if (job.state === "completed" && job.body.purpose === "life") continue;
    const current = () => h.allowed(job.grants) && h.jobs().includes(job);
    const title = job.body.text;
    if (visible.get(job.source.id) === job.source.version && title.includes(query) &&
        !conflictingTitle(h.raw, title, query))
      active.push({ text: "委托" + materialQuote(title) + status(job) + "。" + details(job), work: query || undefined, current });
    if (!query) continue;
    if (job.state === "cancelled" && title.includes(query)) {
      matched = true;
      if (!conflictingTitle(h.raw, title, query))
        rows.push({ text: "这项委托" + materialQuote(title) + "已取消。", work: query, current });
    }
    const reported = new Set([title]);
    for (const { ref, text: prior } of previousNames(job, items, h.allowed)) {
      if (!prior.includes(query) || reported.has(prior)) continue;
      matched = true;
      if (conflictingTitle(h.raw, prior, query)) continue;
      reported.add(prior);
      rows.push({
        text: "这项委托从" + materialQuote(prior) + "改为" + materialQuote(title) + "，旧版本不再等待办理。",
        work: query,
        current: () => current() && previousNames(job, h.items(), h.allowed).some(n => n.ref === ref && n.text === prior),
      });
    }
  }
  const from = typeof offset === "number" ? offset : 0;
  return { rows: [...active, ...rows.slice(from, from + 12)], matched, replaces: "work:" + query + ":" + from };
}
