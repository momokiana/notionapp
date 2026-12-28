import { scheduleTime, validCountdown, type AppointmentSlot } from "./personal-schedule.ts";
import type { SourceChoice } from "./personal-proposal.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import type { Job } from "./work-book.ts";
import { activeConditions, subjectSpans } from "./work-citations.ts";
import { coversOwnerText, hasOwnerText, uniqueOwnerSpan } from "./authored-text.ts";
import { checkBody } from "./draft-controls.ts";
import { isSource, type Part } from "./work-sources.ts";
import { compareTimeLiteral, timeLiteral, type TimeLiteral } from "./work-time-literal.ts";
import { measuredExcerpt, pendingChanges, pendingTime, verifiedChange, type Amendment, type ClockChange } from "./work-time-amendments.ts";
import { zonedParts } from "./timezone.ts";

type Citation = { item: string; authored: string };
type Moment = string | null | { in_minutes: number };
export type ScheduleDecision = { at: Moment; basis: { item?: string; authored: string }[] };
type Bound = { at: Moment; dueAt: number | null; basis: Citation[];
  /** The title changed after binding. Preserve this decision for comparison
   * only. The owner turn that changed the subject may change its time too. */
  carriedBy?: ClockChange[] | string };
// Preserve which surviving utterances predated a withdrawn clock. They can
// supplement its replacement, but are not by themselves a new decision.
type RetiredTime = { at: Moment } | Extract<TimeLiteral, { kind: "clock" | "duration" }>;
type Withdrawal = { withdrawn: string[]; dueAt: null; basis: []; carriedBy?: ClockChange[];
  /** Never projected as evidence. Only detects re-selection after a split write. */
  previous?: RetiredTime };
export type WorkSchedule = "review" | Bound | Withdrawal;
type Origin = { id: string; ts: number };

const matches = (a: Citation, b: Citation) => a.item === b.item && a.authored === b.authored;
const duration = (at: unknown): at is { in_minutes: number } =>
  !!at && typeof at === "object" && "in_minutes" in at && Object.keys(at).length === 1 &&
  validCountdown(at.in_minutes);
const sameMoment = (a: Moment, b: Moment) => a === b || (duration(a) && duration(b) && a.in_minutes === b.in_minutes);

function reusesTime(previous: RetiredTime, at: Moment, basis: Citation[]) {
  if ("at" in previous) return sameMoment(previous.at, at);
  const literal = timeLiteral(basis);
  return previous.kind === "clock" ? literal.kind === "clock" &&
    previous.hour === literal.hour && previous.minute === literal.minute :
    literal.kind === "duration" && previous.milliseconds === literal.milliseconds;
}

// Astra selects what belongs to this request. A separate, attributed
// excerpt accounts for its own words only. A partial overlap must not
// hide an omitted qualifier at either end of the selected request.
function completeRequest(raw: string, text: string, peers: readonly string[]) {
  const selected = uniqueOwnerSpan(raw, text);
  if (!selected || !hasOwnerText(text)) return false;
  const spans = [selected];
  for (const phrase of peers) {
    const span = uniqueOwnerSpan(raw, phrase);
    if (span && (span.end <= selected.start || span.start >= selected.end)) spans.push(span);
  }
  return coversOwnerText(raw, spans);
}

/** Astra interprets the owner's words once. A job version carries both
 * that interpretation and its supporting citations. Never expose a retired
 * citation after a correction, a change of scope or a cold restart. */
function current(job: Job) {
  const saved = job.schedule;
  if (!saved || saved === "review") return saved;
  if ("withdrawn" in saved || !Array.isArray(saved.basis) || (saved.at !== null && !saved.basis.length)) return "review";
  const conditions = activeConditions(job);
  if (!saved.basis.every(ref => conditions.filter(n => matches(n, ref)).length === 1)) return "review";
  return compareTimeLiteral(saved.at, saved.basis) === "conflict" ? "review" : saved;
}

export function scheduleView(job: Job) {
  const saved = current(job);
  if (!saved || saved === "review") return saved;
  if (saved.carriedBy) return "review";
  return { at: saved.at, basis: saved.basis };
}

export function priorSchedule(job: Job) {
  const saved = current(job);
  const pending = pendingTime(job);
  if (saved && saved !== "review" && pending) return { at: saved.at, basis: saved.basis, ...pending };
}

/** Pending-time evidence belongs in the model's comparison, never in
 * the owner's list of settled conditions under the new subject. */
export function displayedConditions(job: Job) {
  const prior = priorSchedule(job);
  return prior ? job.conditions.filter(n => !prior.basis.some(ref => matches(n, ref))) : job.conditions;
}

export const amendmentHint = "priorSchedule 只供比较，timeReview 表示旧时间已撤回。用最新 changedIn 作 query 精确 search_work，一次核对 questions 中各次改口原话。" +
  "以全部改口为准。未撤回且时间确实不变才可复制原 at 和 basis。漏记改期时用当前 source 和 update_work，conditions 填 []，" +
  "retireConditions 逐条撤换旧时刻并摘录本轮采纳依据，已经撤回填 []。schedule.basis 引用 {item:实际说出时间的那条原话编号,authored:完整时间片段}。" +
  "若原话缺失，不能套用旧值。本人本轮重给时间可直接换新。办理时另填 resume，不重问已知时间。";

function review(job?: Job, reason?: "conflict" | "indeterminate" | "reuse") {
  const active = job ? activeConditions(job) : [];
  const previous = job && priorSchedule(job);
  let budget = 12_000;
  const conditions = active.slice(0, 12).flatMap(({ item, authored }) => {
    const length = JSON.stringify({ item, authored }).length;
    if (length > budget) return [];
    budget -= length;
    return [{ item, authored }];
  });
  return new ChoiceRequired("时刻和当前委托尚未核对，这一步没有办理。", {
    code: "work_schedule_required",
    ...(job && { source: { ...job.source }, text: job.body?.text, schedule: structuredClone(scheduleView(job)),
      priorSchedule: previous, ...(!previous && { timeReview: pendingTime(job) }),
      active: conditions, more: active.length - conditions.length }),
    instruction: (reason === "reuse" ? "选中的时间与撤回的原时刻相同。请核对本轮全部原话中的否定、限制和后续改口，不能只截取数字。" +
      "若本人明确重新采用这一时刻，用同一 source 重提 update_work，在 conditions 和 schedule.basis 的 authored 中都逐字引用本轮包含时刻的完整要求，其他事项单独列出。" +
      "若本人已否定原时刻，不要重提它，查证实际改期或只保留待核对状态。" :
      reason === "conflict" ? "提交的时刻或时长与 basis 的数字不符。请核对本人选定的时间与换算，不要套用旧值。" :
      reason === "indeterminate" ? "依据不足以直接补时。先核对本人是否要求办理，不能把询问当成授权。" +
        "若已明确，用 update_work 单独绑定 schedule，再按新 source 办理，不要重复提问。" : "") +
      "先核对最新 source。尚无 schedule 且有可比数字时，重提 plan_commitments 的 life 项或 set_reminder，" +
      "basis 逐条引用本项有效条件 {item,authored} 或本轮时间原话 {authored}，只补充不改口。" +
      "已有 schedule 按原时刻办，不重复填 basis。" + (job && pendingTime(job) ? amendmentHint : "") +
      "改口或 review 先用 update_work 和当前 source，填 schedule.at、basis，" +
      "本轮新增条件也写入 conditions，无新增填 []。改日期、钟点或时长须用 retireConditions 指明被取代的时间条件，保留仍有效的依据。" +
      "撤回后需有新的时间依据。本人明确改用已有时刻时，也引用本轮选择原话。倒计时用 at:{in_minutes:分钟数}，无时限待办用 at:null。" +
      "更新后用新版本办理。可 search_work 核对。没给时间只问缺项，不重问已知条件。",
  });
}

/** Called after attribution and retirement, before the version is saved.
 * The only historical addition allowed is a measured time selected from
 * this subject's verified amendment, when replacing its prior binding.
 * It is a condition, never authority to proceed. */
export function bindSchedule(job: Job, prior: Job | undefined, part: Part, origin: Origin,
  amendment?: Amendment) {
  const saved = current(job);
  const decision = part.schedule;
  const old = prior && current(prior);
  const bound = old && old !== "review" ? old : undefined;
  const pending = prior ? pendingChanges(prior) : [];
  const incoming = prior?.body?.text !== part.text ? amendment?.incoming : undefined;
  const append = (next?: ClockChange) => next ? [...pending.filter(n => n.item !== next.item), next] : pending;
  const hold = () => {
    if (saved && saved !== "review" && incoming)
      job.schedule = { ...saved, carriedBy: append(incoming) };
  };
  const replaced = bound && bound.at !== null &&
    part.retireConditions?.some(c => bound.basis.some(ref => matches(c, ref)));
  const withdrawal = prior?.schedule && prior.schedule !== "review" && "withdrawn" in prior.schedule
    ? prior.schedule : undefined;
  const removed = replaced || (!bound && part.retireConditions?.some(n => timeLiteral([n]).kind !== "none"));
  const withdrawn = removed && prior ? [...new Set(activeConditions(prior).map(n => n.item))] : withdrawal?.withdrawn;
  const literal = removed && !bound && timeLiteral(part.retireConditions ?? []);
  const previous = replaced ? { at: bound.at } :
    literal && (literal.kind === "clock" || literal.kind === "duration") ? literal : withdrawal?.previous;
  // A separate update can save a clock before binding it. Check that
  // evidence while the owner turn is available, not just at binding time.
  const checkReuse = (refs: Citation[]) => {
    if (!previous || !amendment) return;
    const matching = refs.filter(n => "at" in previous ? compareTimeLiteral(previous.at, [n]) === "consistent" :
      reusesTime(previous, null, [n]));
    const latest = matching.filter(n => n.item === origin.id);
    const peers = [part.text, prior?.body?.text ?? "", ...amendment.peers ?? []];
    if ((decision && !matching.length) ||
      (latest.length && !latest.some(n => completeRequest(amendment.raw, n.authored, peers)))) throw review(prior, "reuse");
  };
  if (decision === undefined) {
    if (withdrawn) {
      // A withdrawal may be a separate write. Consume the old binding,
      // not the outstanding owner turns that can justify its replacement.
      const fresh = activeConditions(job).filter(n => n.item === origin.id);
      checkReuse(fresh);
      const explicit = fresh.some(n => timeLiteral([n]).kind !== "none");
      const change = incoming ?? (removed && amendment?.incoming?.spans ? amendment.incoming : undefined);
      const history = explicit ? [] : append(change);
      job.schedule = { withdrawn, dueAt: null, basis: [], previous, ...(history.length && { carriedBy: history }) };
    } else if (saved && saved !== "review" && saved.at !== null && incoming) hold();
    else if (saved !== undefined) job.schedule = saved;
    else if (part.retireConditions?.length) job.schedule = "review";
    return;
  }
  if ((prior && !isSource(part.source)) || !decision || typeof decision !== "object" ||
    Object.keys(decision).some(k => k !== "at" && k !== "basis") ||
    (decision.at !== null && typeof decision.at !== "string" && !duration(decision.at)) ||
    !Array.isArray(decision.basis) || decision.basis.length > 12 ||
    (decision.at !== null && !decision.basis.length)) throw review(prior);
  const active = activeConditions(job);
  const basis: Citation[] = [];
  let recovered: (Citation & { at: number }) | undefined;
  for (const entry of decision.basis) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => k !== "item" && k !== "authored") ||
      (entry.item === undefined && !part.conditions?.includes(entry.authored))) throw review(prior);
    const ref = { item: entry.item === undefined ? origin.id : entry.item, authored: entry.authored };
    if (basis.some(n => matches(n, ref))) throw review(prior);
    if (active.filter(n => matches(n, ref)).length !== 1) {
      const change = pending.find(n => n.item === ref.item);
      const original = amendment?.reviewed?.find(n => n.item === ref.item);
      if ((!replaced && !withdrawal) || !change || !original || recovered || part.text !== prior?.body?.text ||
          (previous && reusesTime(previous, decision.at, [ref])) || typeof ref.authored !== "string" ||
          !measuredExcerpt(change, original, ref.authored) || compareTimeLiteral(decision.at, [ref]) !== "consistent" ||
          prior.conditions.some(n => n.item === ref.item && n.authored.includes(ref.authored))) throw review(prior);
      recovered = { ...ref, at: original.at };
    }
    basis.push(ref);
  }
  let dueAt: number | null = null;
  if (typeof decision.at === "string") {
    try { dueAt = scheduleTime(decision.at, origin.ts); }
    catch { throw review(prior); }
  }
  if (compareTimeLiteral(decision.at, basis) === "conflict") throw review(prior, "conflict");
  // A concrete local date and clock are one decision. Supplementary
  // conditions must not silently change either the time or its witnesses.
  // A clock with no date yet remains a condition until Astra can bind it.
  if (bound && prior) {
    if (bound.at !== null && !replaced &&
        (!sameMoment(bound.at, decision.at) || bound.basis.length !== basis.length)) throw review(prior);
    if (decision.at !== null && bound.basis.some(ref =>
      active.some(n => matches(n, ref)) && !basis.some(n => matches(n, ref)))) throw review(prior);
    if (bound.at === null && decision.at !== null) {
      const previous = activeConditions(prior);
      if (!basis.some(n => !previous.some(ref => matches(n, ref)))) throw review(prior);
    }
  }
  if (decision.at !== null && (pending.length || (bound?.at && incoming)) &&
      (!amendment || !verifiedChange(pending, amendment, !!incoming, !!(replaced || withdrawal), decision.at, basis, origin.id))) {
    // Preserve the rename when an attempted blind copy of the old time
    // is invalid. Neither title is then executable.
    if (bound && !replaced && incoming) return hold();
    throw review(prior);
  }
  if (withdrawn && decision.at !== null && !recovered) {
    const fresh = basis.filter(n => !withdrawn.includes(n.item));
    if (!fresh.length || (withdrawal && timeLiteral(fresh).kind === "none")) throw review(prior);
    if (previous && reusesTime(previous, decision.at, fresh)) checkReuse(fresh);
  }
  if (recovered) job.conditions = [...job.conditions, { ...recovered, subjectSpans: [] }];
  job.schedule = { at: decision.at, dueAt, basis };
}

/** A one-step answer may only complete an unbound job. Amendments, held
 * decisions and changes to a bound time still go through update_work.
 * WorkSelection verifies the new private spans with the whole proposal. */
function supplement(job: Job, source: SourceChoice, { at, basis }: AppointmentSlot, origin: Origin, raw: string) {
  if (!basis?.length || !at || job.schedule !== undefined) throw review(job);
  const conditions = [...job.conditions];
  const texts: string[] = [];
  for (const { item, authored } of basis) if (item === undefined) {
    checkBody(authored, 500);
    if (!raw.includes(authored)) throw review(job);
    texts.push(authored);
    if (!conditions.some(n => n.item === origin.id && n.authored === authored))
      conditions.push({ item: origin.id, at: origin.ts, authored, subjectSpans: subjectSpans(raw, job.body!.text, authored) });
  }
  const proposed = { ...job, conditions };
  bindSchedule(proposed, job, { ...job.body!, source, conditions: texts, schedule: { at, basis } }, origin);
  return { schedule: proposed.schedule!, conditions };
}

/** Seal the same selected witnesses on a direct reservation. An immediate
 * booking may fail between reservation and receipt, just like a deferred
 * booking. Losing its time here would let a retry silently change it. */
export function initialSchedule(job: Job, slot: AppointmentSlot | undefined, origin: Origin, raw: string) {
  if (!slot?.at || !slot.basis?.length) return;
  const conditions = [...job.conditions];
  const basis: Citation[] = [];
  for (const { authored } of slot.basis) {
    const ref = { item: origin.id, authored };
    if (!conditions.some(c => matches(c, ref))) conditions.push({ ...ref, at: origin.ts,
      subjectSpans: subjectSpans(raw, job.body!.text, authored) });
    if (!basis.some(c => matches(c, ref))) basis.push(ref);
  }
  job.conditions = conditions;
  job.schedule = { at: slot.at, basis, dueAt: slot.dueAt! };
}

/** A remembered clock says when. Neither the prior job version nor a
 * previous promise to wait is a present request to start the clock. */
export function checkResume(raw: string, resume: string | undefined, job?: Job, peers: readonly string[] = []) {
  if (resume && job && completeRequest(raw, resume, peers)) {
    checkBody(resume, 2000);
    return;
  }
  throw new ChoiceRequired("原时间仍有记录，还没核对本轮是否要办理，未设提醒。", {
    code: "work_resume_required", source: job?.source,
    instruction: "以前的委托只提供条件。本人只是查进度、讨论或暂缓时不办理，用 search_work 的 inventory=pending 和 details 说明现状。" +
      "本人确实要求按旧时间续办，沿用最新 source，在该项的 resume 逐字引用本轮要求现在办理的完整原话，不省略前后改口或限制。同批其他事项分别引用，合起来覆盖本轮原话。新建事项不用 resume。",
  });
}

/** Return a patch for the reservation transaction, never mutate the job
 * during preflight. The slot comes from the actual business command, also
 * for countdowns and idempotent matches with an existing appointment. */
export function checkSchedule(job: Job, source: SourceChoice | undefined, slot: AppointmentSlot | undefined,
  origin: Origin, raw: string, peers: readonly string[] = []) {
  if (slot?.resume !== undefined)
    checkResume(raw, slot.resume, job, peers.filter(text => !slot.basis?.some(n => n.authored === text)));
  if (job.schedule === undefined && !slot?.basis && (!slot || (slot.kind === "todo" && slot.dueAt === undefined))) return;
  if (!isSource(source) || source.id !== job.source.id || source.version !== job.source.version ||
      !slot) throw review(job);
  const patch = slot.basis && supplement(job, source, slot, origin, raw);
  const schedule = current(patch ? { ...job, ...patch } : job);
  if (!schedule || schedule === "review" || schedule.carriedBy) throw review(job);
  let timerEnd;
  if (duration(schedule.at)) {
    if (slot.kind !== "reminder" || !duration(slot.at) || slot.at.in_minutes !== schedule.at.in_minutes ||
        slot.startedAt === undefined || slot.dueAt !== slot.startedAt + Math.round(schedule.at.in_minutes * 60_000))
      throw review(job);
    timerEnd = zonedParts(slot.dueAt);
  } else if (schedule.at === null ? slot.kind !== "todo" || slot.dueAt !== undefined :
      !schedule.dueAt || slot.dueAt !== schedule.dueAt) throw review(job);
  // A single-step supplement needs a comparable measurement. An idiom,
  // conversion or relative shift can be resolved by Astra in update_work
  // and then claimed through the resulting version, even in this same turn.
  const comparison = compareTimeLiteral(schedule.at, schedule.basis, timerEnd);
  if (comparison === "conflict" || (patch && comparison === "indeterminate")) throw review(job, comparison);
  if (slot.resume === undefined && schedule.at !== null && !schedule.basis.some(n => n.item === origin.id))
    checkResume(raw, slot.resume, job);
  if (timerEnd) return { conditions: patch?.conditions ?? job.conditions, schedule: { ...schedule, dueAt: slot.dueAt! } };
  return patch;
}
