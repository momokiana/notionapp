import type { Affair, AffairCommand, AssistantAction, Reminder } from "@xiaoaixiaoai/protocol";

export const openAffair = (f: Affair) => f.state !== "done" && f.state !== "cancelled";

export const localTime = (ts: number) => {
  const d = new Date(ts);
  return new Date(ts - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace("T", " ");
};
export function futureLocalTime(value: string, now: number) {
  const clean = value.trim().replace("T", " ").replace(/：/g, ":");
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(clean)) return;
  const result = Date.parse(clean.replace(" ", "T"));
  if (!Number.isFinite(result) || localTime(result) !== clean || result <= now) return;
  // Ambiguous fall-back wall clocks (including a half hour shift) need a specific instant.
  const diff = (new Date(result + 86400000).getTimezoneOffset() - new Date(result).getTimezoneOffset()) * 60000;
  if (diff > 0 && localTime(result + diff) === clean) return;
  return result;
}
export function affairGroup(a: Affair, now: number) {
  if (!openAffair(a)) return "已结束";
  if (a.state === "paused") return "已暂停";
  if (a.state === "decision") return "等你决定";
  if (a.dueAt && !a.reportedAt && !(a.onlyIfNoReply && a.replyReceivedAt !== undefined && a.replyReceivedAt <= a.dueAt)) {
    if (a.dueAt < new Date(now).setHours(0, 0, 0, 0)) return "已到期";
    if (a.dueAt >= new Date(now).setHours(24, 0, 0, 0)) return "之后";
    return "今天";
  }
  return a.kind === "follow" ? "跟进中" : "待办";
}

export const agendaOrder = ["等你决定", "已到期", "今天", "待办", "之后", "跟进中", "已暂停", "已结束"];
export function agenda(entries: Affair[], now: number) {
  return agendaOrder
    .map((title) => {
      const items = entries
        .filter((a) => affairGroup(a, now) === title)
        .sort((a, b) =>
          title === "已结束"
            ? (b.reportedAt ?? b.createdAt) - (a.reportedAt ?? a.createdAt)
            : (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
              (b.latestAt ?? b.createdAt) - (a.latestAt ?? a.createdAt),
        );
      return { title, items };
    })
    .filter((group) => group.items.length > 0);
}

export function shortTime(ts: number, now: number) {
  const day = localTime(ts);
  return day.slice(day.slice(0, 10) === localTime(now).slice(0, 10) ? 11 : 5);
}

// Use phone-local calendar boundaries, including the nights when the clock changes.
export function daybook(affairs: Affair[], reminders: Reminder[], now: number, selected = "") {
  const day = new Date(now);
  const date = `${day.getMonth() + 1}月${day.getDate()}日　星期${"日一二三四五六"[day.getDay()]}`;
  const records = new Map(affairs.map(a => [a.id, a]));
  for (const r of reminders)
    if (!r.agent && r.dueAt && !records.has(r.id))
      records.set(r.id, { ...r, kind: "reminder", state: "waiting" });
  const focus = records.get(selected);
  const groups = agenda([...records.values()].filter(a => a !== focus), now);
  const sections: { title: string; items: Affair[]; folded?: boolean; timed?: boolean }[] = [];
  if (focus) sections.push({ title: "刚才的约定", items: [focus] });
  for (const g of groups) {
    if (g.title === "今天") {
      for (const a of g.items) {
        const hour = new Date(a.dueAt!).getHours();
        const title = hour < 6 ? "凌晨" : hour < 12 ? "上午" : hour < 18 ? "下午" : "晚上";
        const last = sections.at(-1);
        if (last?.title === title) last.items.push(a);
        else sections.push({ title, items: [a], timed: true });
      }
    } else sections.push({ ...g, folded: ["之后", "跟进中", "已暂停", "已结束"].includes(g.title) });
  }
  const first = sections[0];
  const next = first?.timed && first.items[0]?.dueAt;
  const minutes = next ? Math.ceil((next - now) / 60000) : 0;
  const hint = !first || first.folded || first.title === "待办" ? "今天没有定时安排，慢慢来吧。"
    : next && minutes > 0 ? (minutes < 60 ? `下一件事在 ${minutes} 分钟后` : `下一件事在 ${shortTime(next, now)}`) : "";
  return { date, records, sections, hint, focus };
}

export function newEntry(text: string, time: string, now: number): AffairCommand {
  const content = text.trim();
  if (!content) throw new Error("先写下想记的事吧。");
  const dueAt = futureLocalTime(time, now);
  if (time.trim() && !dueAt) throw new Error("请填一个明确的未来时间，例如 " + localTime(now + 3600000));
  return dueAt ? { op: "create", text: content, kind: "reminder", dueAt } : { op: "create", text: content, kind: "todo" };
}

type Agreement = Pick<AssistantAction, "onlyIfNoReply" | "onlyIfPending" | "onCompletion">;
export type ReportCondition = "always" | "pending" | "silent";

export function reportCondition(agreement: Agreement): ReportCondition {
  return agreement.onlyIfNoReply ? "silent" : agreement.onlyIfPending ? "pending" : "always";
}

export const reportLabels: Record<ReportCondition, string> = {
  always: "到时汇报",
  pending: "没结果才提醒",
  silent: "没回信才提醒",
};

function withCompletion(agreement: Agreement, deadline?: string) {
  return [deadline, agreement.onCompletion && "核实完成后通知"].filter(Boolean).join(" · ");
}

export function reportPlan(agreement: Agreement, dueAt: number | undefined, now: number) {
  const condition = reportCondition(agreement);
  const deadline = dueAt ? shortTime(dueAt, now) + " " + (condition === "always" ? "汇报进展" : reportLabels[condition]) : undefined;
  return withCompletion(agreement, deadline);
}

export function followSchedule(f: Affair, now: number) {
  if (f.kind !== "follow" || (!f.dueAt && !f.onCompletion)) return;
  if (!f.dueAt) return (openAffair(f) ? "" : "原约定 ") + withCompletion(f);
  if (f.onlyIfNoReply && f.replyReceivedAt !== undefined && f.replyReceivedAt <= f.dueAt)
    return withCompletion(f, "已收到回信，" + shortTime(f.dueAt, now) + " 不再提醒");
  if (f.reportedAt || !openAffair(f)) return "原约定 " + withCompletion(f, shortTime(f.dueAt, now));
  const agreement = reportPlan(f, f.dueAt, now);
  return f.onlyIfPending && f.state === "replied" && !f.problem ? "原约定 " + agreement : agreement;
}

export function quickTimes(now: number) {
  const today = new Date(now).setHours(20, 0, 0, 0);
  return [
    { key: localTime(Math.ceil(now / 60_000) * 60_000 + 15 * 60_000), title: "15 分钟后" },
    ...(today > now ? [{ key: localTime(today), title: "今晚八点" }] : []),
    { key: localTime(new Date(now).setHours(33, 0, 0, 0)), title: "明早九点" },
  ];
}

export function followDeadline(value: string, condition: ReportCondition, now = Date.now()) {
  if (!value.trim()) return {};
  const dueAt = futureLocalTime(value, now);
  if (!dueAt) throw new Error("请填一个明确的未来时间，例如 " + localTime(now + 3600000));
  return { dueAt, onlyIfPending: condition !== "always", onlyIfNoReply: condition === "silent" };
}

// The server owns the report condition. Changing a time never re-creates
// the follow, resubmits a message or overwrites a later takeover.
export function changeTime(target: Affair, current: Affair | undefined, value: string, now: number): AffairCommand {
  if (!current || current.id !== target.id || current.kind !== target.kind ||
      current.state !== target.state || current.takeover !== target.takeover ||
      current.text !== target.text || current.dueAt !== target.dueAt ||
      current.reportedAt !== target.reportedAt || current.onCompletion !== target.onCompletion ||
      reportCondition(current) !== reportCondition(target))
    throw new Error("这件事刚有变化，先看一下最新的约定吧。");
  const dueAt = futureLocalTime(value, now);
  if (!dueAt) throw new Error("请填一个明确的未来时间，例如 " + localTime(now + 3600000));
  return { op: "reschedule", id: target.id, dueAt };
}
