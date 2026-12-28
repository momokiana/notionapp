import { randomUUID } from "node:crypto";
import type { Affair, AffairCommand } from "@xiaoaixiaoai/protocol";
import { active, changeAffair, future } from "./affairs.ts";
import { utcOffset, zonedParts } from "./timezone.ts";
import { compareTimeLiteral, timeLiteral } from "./work-time-literal.ts";
import { fmtClock, fmtTime } from "./assistant-format.ts";
import type { AppointmentChoice, LifeOperation, Report, SourceChoice } from "./personal-proposal.ts";
import type { AppointmentScope } from "./appointment-scope.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import type { Terms } from "./recipient-routing.ts";
import type { Selection } from "./work-context.ts";
import { checkBody } from "./draft-controls.ts";
import { isCredential } from "./memory.ts";
import type { ScheduleDecision } from "./work-schedule.ts";

/** A wall clock from the structured tool in the configured IANA time zone.
 * Round-trip candidate offsets so impossible dates, DST gaps and repeated
 * local times cannot silently roll forward or select an arbitrary instant. */
export function scheduleTime(local: string, now: number): number {
  const utc = Date.parse(local + ":00Z");
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 16) !== local)
    throw new Error("请核对日期和时刻，格式 YYYY-MM-DDTHH:mm。");
  const offsets = new Set([utcOffset(utc - 86400000), utcOffset(utc), utcOffset(utc + 86400000)]);
  const instants = [...offsets].flatMap(offset => {
    const time = Date.parse(local + ":00" + offset);
    return utcOffset(time) === offset ? [time] : [];
  });
  if (instants.length !== 1) throw new Error("当地时区没有唯一对应的时刻，请换个时间。");
  return future(instants[0], now);
}

/** Owner-only evidence. Keep the original quote and its source separate
 * from both the confirmed outbound message and public agenda snapshots. */
export type CompletionGoal = { version: string; conditions: { item: string; text: string }[] };

export function reportTerms(report: Report | null | undefined, now: number,
  quote: Selection["quoteCondition"], previous?: CompletionGoal): Terms {
  let completionGoal: CompletionGoal | undefined;
  if (report?.when === "completion") {
    if (report.append && !previous) throw new Error("未找到可补充的原条件，请核对跟进对象和完整要求。");
    const conditions = [...(report.append ? previous!.conditions : []), quote(report.condition)];
    if (conditions.length > 12 || conditions.reduce((n, c) => n + c.text.length, 0) > 4000)
      throw new Error("这项跟进的条件过多，请核对并重新指定完整要求。");
    completionGoal = { version: randomUUID(), conditions };
  }
  return {
    completionGoal,
    dueAt: report && report.when !== "completion" ? scheduleTime(report.at, now) : undefined,
    onCompletion: report?.when === "completion" || undefined,
    onlyIfPending: report?.when === "noReply" || report?.when === "noResult" || undefined,
    onlyIfNoReply: report?.when === "noReply" || undefined,
  };
}

type Change = Extract<AffairCommand, { op: "create" } | { id: string }>;
// This is an internal owner-turn operation. It is deliberately unavailable
// through the untrusted, device-facing AffairCommand channel.
export type AppointmentEdit = { op: "edit"; id: string; version: number; text: string; dueAt?: number };
type Appointment = Pick<Affair, "kind" | "text" | "dueAt">;
type Claim = (id: string, version: number) => void;
type Pending = { command: Change | AppointmentEdit; prior?: Affair; retained?: Affair[]; separate?: boolean;
  claim?: Claim; check: () => void };
export type AppointmentSlot = {
  kind: "reminder" | "todo"; dueAt?: number; startedAt?: number; resume?: string;
} & Partial<ScheduleDecision>;
export const validCountdown = (minutes: unknown): minutes is number =>
  typeof minutes === "number" && Math.round(minutes * 60_000) > 0 && minutes <= 14 * 24 * 60;
type Authorize = (text: string, slot: AppointmentSlot, source?: SourceChoice) => Claim;
type Scope = AppointmentScope & { quoteLife: (text: string) => void };
type Creation = AppointmentScope & AppointmentChoice & { source?: SourceChoice; edited?: Set<string> };

export class UnverifiedWrite extends Error {}

/** Never extract a time from nearby prose. A proposed revision can use
 * the verified appointment as its anchor. With no numerical clock, keep
 * its local time on a date-only move. Compare durations at the precision
 * of the minute-resolution destination, including timers with seconds. */
function matchesRevision(at: string, basis: NonNullable<AppointmentSlot["basis"]>,
  dueAt: number, { prior, now }: { prior: Affair; now: number }) {
  const value = timeLiteral(basis);
  if (value.kind === "clock") return compareTimeLiteral(at, basis) === "consistent";
  if (value.kind === "duration") {
    const minute = (t: number) => Math.floor(t / 60_000);
    const matches = (t: number) => minute(t) === minute(dueAt);
    return matches(now + value.milliseconds) || (prior.dueAt !== undefined &&
      (matches(prior.dueAt + value.milliseconds) || matches(prior.dueAt - value.milliseconds)));
  }
  if (value.kind === "mixed" || prior.dueAt === undefined) return false;
  const before = zonedParts(prior.dueAt), after = zonedParts(dueAt);
  return before.hour === after.hour && before.minute === after.minute;
}

/** Reading an appointment identifies it, but is not evidence for a new
 * clock. Both new and revised time citations must belong to this owner
 * message. Only the pending-job path has older attributed conditions. */
export function checkCurrentTime(slot: Pick<AppointmentSlot, "at" | "basis" | "dueAt">,
  accept: (text: string) => void, revision?: { prior: Affair; now: number }) {
  const { at, basis, dueAt } = slot;
  if (!at || !basis?.length || basis.some(c => c.item !== undefined) ||
      (revision && typeof at === "string" && dueAt ? !matchesRevision(at, basis, dueAt, revision) :
        compareTimeLiteral(at, basis, typeof at === "object" && dueAt ? zonedParts(dueAt) : undefined) === "conflict"))
    throw new ChoiceRequired("新时刻和本人这次的要求还没有对应上，日程未变。", {
      code: "appointment_time_required",
      instruction: "只查不改时不要提交。确实需要新时刻，basis 逐条填 {authored: 本人本轮要求的新时间原话}。改期只引用新钟点或相对原安排、现在的时长，别混入旧值。只换日期保留原钟点。无法核实的新时刻请向本人确认。只改标题时 edit 省略 at 和 basis。",
    });
  for (const c of basis) accept(c.authored);
}

export function appointmentVersion(entry: Affair) {
  return entry.version ?? 1;
}

/** Project the same transition in preflight and at the single durable write.
 * Updating an already announced todo must not rearm its original deadline. */
export function editAppointment(prior: Affair, command: AppointmentEdit, now: number): Affair {
  if (prior.id !== command.id || prior.agent || (prior.kind !== "reminder" && prior.kind !== "todo") ||
      (prior.state !== "waiting" && prior.state !== "paused") || isCredential(prior.text) ||
      !Number.isSafeInteger(command.version) || command.version < 1 ||
      appointmentVersion(prior) !== command.version)
    throw new Error("私人事项已经变化或无法修改，请重新核对。");
  checkBody(command.text, 500);
  const text = command.text.trim();
  const dueAt = command.dueAt === undefined ? prior.dueAt : future(command.dueAt, now);
  if (text === prior.text && dueAt === prior.dueAt) return prior;
  return { ...prior, text, dueAt, reportedAt: dueAt === prior.dueAt ? prior.reportedAt : undefined };
}

// The tool, the clock representation and the caller are not part of an
// appointment's identity. A paused reminder still occupies its slot.
export function appointmentKey(item: Appointment) {
  return JSON.stringify([item.kind, item.text.trim(), item.dueAt]);
}

function sameAppointment(entries: readonly Affair[], item: Appointment, except?: string) {
  const target = appointmentKey(item);
  return entries.find(f => !f.agent && f.id !== except && active(f) && appointmentKey(f) === target);
}

export function checkAppointmentSlot(entries: readonly Affair[], item: Affair) {
  if (sameAppointment(entries, item, item.id))
    throw new Error("该时刻已有相同事项，请核对现有安排。");
}

export function newAppointment(
  authorize: Authorize, entries: readonly Affair[], kind: "reminder" | "todo", text: string, dueAt: number | undefined,
  scope: Creation,
): Pending {
  checkBody(text, 500);
  const command = { op: "create", kind, text: text.trim(), dueAt } as const;
  const prior = sameAppointment(entries, command);
  const choice = { text: command.text, source: scope.source, addition: scope.addition, retain: scope.retain };
  const retained = scope.create(kind, choice, entries, prior, scope.edited);
  const snapshot = scope.projection(kind)?.snapshot;
  // Other tools (including a timer) may run between preflight and commit.
  // A newly inspected record or a changed projection requires a new choice.
  const check = () => {
    if (scope.projection(kind)?.snapshot !== snapshot) throw new Error("日程已变化，请重新核对。");
    scope.create(kind, choice, entries, prior, scope.edited);
  };
  return { command, prior, retained, separate: !!scope.addition, claim: authorize(text, { kind, dueAt }), check };
}

export function personalSchedule(
  authorize: Authorize, operations: LifeOperation[], now: number, entries: readonly Affair[],
  scope: Scope,
) {
  const changes: Pending[] = [];
  const edited = new Set(operations.flatMap(op => op.op === "edit" ? [op.target] : []));
  const targets = new Set<string>();
  const slots = new Map<string, string | null>();
  for (const op of operations) {
    const dueAt = op.at ? scheduleTime(op.at, now) : undefined;
    if (!("target" in op)) {
      const slot = appointmentKey({ kind: op.op, text: op.text, dueAt });
      // Collapse only a byte-identical copy of an already authorized
      // operation in this proposal. A persisted match still needs a claim.
      const source = op.source;
      const identity = JSON.stringify([op.text, op.retain, op.addition, op.basis, op.resume, !source || source === "new" ? source : "new" in source
        ? { new: source.new.map(r => [r.id, r.version]), snapshot: source.snapshot, request: source.request } : [source.id, source.version]]);
      if (slots.get(slot) === identity) continue;
      const pending = newAppointment((text, slot) => authorize(text, { ...slot, at: op.at, basis: op.basis, resume: op.resume }, op.source),
        entries, op.op, op.text, dueAt,
        { ...scope, retain: op.retain, addition: op.addition, source, edited });
      if (slots.has(slot) || (pending.prior && targets.has(pending.prior.id)))
        throw new Error("同一事项不能同时新建和修改。");
      if (pending.prior) targets.add(pending.prior.id);
      slots.set(slot, identity);
      changes.push(pending);
      continue;
    }
    const matches = entries.filter(f => !f.agent && active(f) && f.id === op.target);
    const prior = matches[0];
    if (matches.length !== 1 || !prior || targets.has(prior.id))
      throw new Error("请选择唯一的现有私人事项，每次只改一次。");
    if (op.version !== appointmentVersion(prior))
      throw new Error("私人事项已经变化或版本不符，请重新核对。");
    const check = () => {
      if (!scope.read(prior)) throw new ChoiceRequired("还没核对到要修改的那条提醒或待办，原安排保持不变。", {
        code: "appointment_read_required", target: op.target, version: op.version,
        instruction: "先 read_execution 核对当前原项。只有符合本人要求才复制返回的 target 和 version 重提计划。",
      });
    };
    check();
    targets.add(prior.id);
    const command: Change | AppointmentEdit = op.op === "edit"
      ? { op: "edit", id: prior.id, version: op.version, text: op.text, dueAt }
      : { op: op.op, id: prior.id, dueAt };
    if (command.op === "edit") scope.quoteLife(command.text);
    const changed = command.op === "edit" ? editAppointment(prior, command, now) : changeAffair(prior, command, now);
    if (command.op === "reschedule" || command.op === "edit") {
      checkAppointmentSlot(entries, changed);
      if (changed.dueAt !== prior.dueAt || op.basis)
        checkCurrentTime({ at: op.at, dueAt: changed.dueAt, basis: op.basis }, scope.quoteLife, { prior, now });
      const slot = appointmentKey(changed);
      if (slots.has(slot)) throw new Error("请核对同一时刻重复的安排。");
      slots.set(slot, null);
    }
    changes.push({ prior, command, check });
  }
  if (changes.some(change => change.retained?.some(f => targets.has(f.id))))
    throw new Error("不能同时保留和变更同一个事项。请核对原项后再安排。");
  return changes;
}

export function appointmentTime(t: number) {
  return t % 60_000 ? fmtClock(t) : fmtTime(t);
}

// Manual and imported entries predate model-side body validation. They
// remain usable in the agenda but can't be a route back to credentials.
export function appointmentLabel(text: string) {
  return isCredential(text) ? "含敏感内容，请到事务查看" : text;
}

function receipt(item: Affair, op: Pending["command"]["op"], duplicate: boolean, separate = false) {
  const label = item.kind === "todo" ? "待办" : "提醒";
  const time = item.dueAt ? appointmentTime(item.dueAt) : "";
  const at = time ? "，" + time : "";
  const paused = item.state === "paused" ? "，仍在暂停" : "";
  const title = "「" + appointmentLabel(item.text) + "」";
  const applied = { cancel: "已取消", done: "已完成", pause: "已暂停", resume: "已恢复",
    reschedule: "已改到 " + time + paused, edit: "已更新" + at + paused };
  const note = op === "create"
    ? label + (duplicate ? "已存在" + paused : "已记录") + at + title +
      (separate && !duplicate ? "，这是另加的一条。" : "。")
    : title + (duplicate ? "无需重复调整" + at + paused : applied[op]) + "。";
  return { id: item.id, note, duplicate, item };
}

/** A fresh snapshot is supplied before *each* write, including after a
 * previous step yielded. Agenda replaces records on every state transition,
 * so a pause followed by a resume cannot revive an old proposal. A retried
 * create can acknowledge an existing entry without blocking other work. */
export async function applyAppointment(
  { command, prior, claim, retained, separate }: Pending,
  entries: readonly Affair[],
  apply: (command: Change) => Promise<Affair | undefined>,
  edit?: (command: AppointmentEdit, prior: Affair) => Affair,
) {
  if ((prior && !entries.includes(prior)) || retained?.some(f => !entries.includes(f)))
    throw new Error("私人事项已变化，请重新核对。");
  if (command.op === "create") {
    if (!claim) throw new Error("未核对事项来源。");
    const existing = sameAppointment(entries, command);
    if (existing) {
      claim(existing.id, appointmentVersion(existing));
      return receipt(existing, command.op, true);
    }
  } else {
    if (!prior || prior.id !== command.id || !active(prior) || prior.agent)
      throw new Error("私人事项已变化，请重新核对。");
    if ((command.op === "pause" && prior.state === "paused") ||
        (command.op === "resume" && prior.state !== "paused") ||
        (command.op === "reschedule" && prior.dueAt === command.dueAt))
      return receipt(prior, command.op, true);
  }
  if (command.op === "edit") {
    if (!edit || !prior) throw new Error("没有核对到原事项。");
    const saved = edit(command, prior);
    const dueAt = command.dueAt ?? prior.dueAt;
    const duplicate = saved === prior;
    if (saved.id !== prior.id || saved.agent || saved.kind !== prior.kind || saved.state !== prior.state ||
        saved.text !== command.text.trim() || saved.dueAt !== dueAt ||
        appointmentVersion(saved) !== command.version + (duplicate ? 0 : 1))
      throw new UnverifiedWrite("没有核实到这项修改的保存结果，请在事务里核对。");
    return receipt(saved, command.op, duplicate);
  }
  const saved = await apply(command);
  if (!saved || saved.agent || (command.op === "create"
    ? appointmentKey(saved) !== appointmentKey(command)
    : saved.id !== command.id))
    throw new UnverifiedWrite("没有核实到这项安排的保存结果，请在事务里核对。");
  claim?.(saved.id, appointmentVersion(saved));
  return receipt(saved, command.op, false, separate);
}
