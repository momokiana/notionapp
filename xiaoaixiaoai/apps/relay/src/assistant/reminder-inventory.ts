import type { Affair } from "@xiaoaixiaoai/protocol";
import { isCredential } from "./memory.ts";
import { appointmentLabel, appointmentTime, appointmentVersion } from "./personal-schedule.ts";
import { timeZone } from "./timezone.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";
import { conflictingTitle } from "./search-coverage.ts";
import { ChoiceRequired } from "./tool-choice.ts";

type Entry = ToolMaterial["rows"][number] & { id: string };

export function reminderIdentity({ id, text }: { id: string; text: string }) {
  return { id, appointment: isCredential(text) ? undefined : { target: id, title: text } };
}

type Timer = Affair & { dueAt: number };
const state = (f: Timer, now: number) => f.state === "paused" ? "已暂停" : f.dueAt <= now ? "已到时" : "";

/** Only committed personal timers participate. A saved but paused timer
 * remains independently quotable, as does a timer awaiting its due tick. */
export function reminderInventory(
  { date, time, query, offset = 0 }: Record<string, unknown>, read: () => readonly Affair[], now: () => number,
  status: () => Entry[], raw?: string,
) {
  if (date !== undefined && (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date))
    throw new Error("请提供有效的本地日期，格式 YYYY-MM-DD。");
  if (time !== undefined && (!date || typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)))
    throw new Error("按时刻核对时请同时指定本地日期 date 和 24 小时时刻 time（HH:mm）。");
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error("请使用清单返回的 offset 续查。");
  if (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 120 ||
      !raw?.includes(query) || isCredential(query)))
    throw new Error("按标题统计时，请从本人本轮原话摘录明确所问的对象。");
  const filter = typeof query === "string" ? query : undefined;
  const matches = (title: string) => !filter ||
    (!isCredential(title) && title.toLowerCase().includes(filter.toLowerCase()));
  const zone = timeZone();
  const day = date && new Intl.DateTimeFormat("sv-SE", { timeZone: zone });
  const minute = time && new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const timers = () => read().filter((f): f is Timer =>
    f.kind === "reminder" && !f.agent && matches(f.text) && (f.state === "waiting" || f.state === "paused") &&
    f.reportedAt === undefined && Number.isSafeInteger(f.dueAt) && (!day || day.format(f.dueAt) === date) &&
    (!minute || minute.format(f.dueAt) === time));
  const at = now();
  const members = new Map<Timer, number>();
  const list: Entry[] = [], other: Entry[] = [];
  for (const f of timers().sort((a, b) => a.dueAt - b.dueAt)) {
    if (filter && conflictingTitle(raw!, f.text, filter)) throw new ChoiceRequired("请核对要统计的标题。", {
      code: "reminder_scope_required",
      instruction: "这个片段匹配的提醒与本人原话的限定不一致。请保留人名等限定，用本轮完整对象重查。泛问全部生效提醒时不填 query。",
    });
    const note = state(f, at);
    const version = appointmentVersion(f);
    const { id, appointment } = reminderIdentity(f);
    const row = {
      id, appointment: appointment && { ...appointment, version, date }, key: "timer/" + f.id,
      text: materialQuote(appointmentLabel(f.text)) + "的提醒定在 " + appointmentTime(f.dueAt) +
        (note ? "（" + note + "）。" : "。"),
      current: () => timeZone() === zone && read().includes(f) && appointmentVersion(f) === version && state(f, now()) === note,
    };
    if (note) other.push(row);
    else {
      members.set(f, version);
      list.push(row);
    }
  }
  // Agenda replaces the entire record on every revision, including
  // pause → resume. Recheck the whole scope even for a count of zero.
  const current = () => {
    if (zone !== timeZone()) return false;
    const at = now();
    const fresh = timers().filter(f => !state(f, at));
    return fresh.length === members.size && fresh.every(f => members.get(f) === appointmentVersion(f));
  };
  const text = (date ? date + " " : "") + (time ? time + " " : "") +
    (filter ? "可查标题含" + materialQuote(filter, 120) + "的" : "") +
    "当前生效的生活提醒" +
    (list.length ? "" : "清单为空，") + "共 " + list.length + " 条。";

  // The model has a bounded tool-result window. Page individual choices,
  // never the evidence backing the complete inventory or its count.
  const states = date || filter ? [] : status().map(row => ({ ...row, key: "status/" + row.id }));
  const all = [...list, ...other, ...states];
  const page: Entry[] = [];
  let budget = 30_000;
  for (let i = offset; i < all.length; i++) {
    const row = all[i]!;
    budget -= row.id.length + row.text.length + JSON.stringify(row.text).length + 100;
    if (budget < 0) break;
    page.push(row);
  }
  const next = offset + page.length;
  const out = [
    "汇总的 id 只报总数，list 编号含总数和全部生效的生活提醒，all 还列出暂停、到时和范围内的状态提醒。按需选入 finish_turn.materials。只问某条时用 {id, topic:本人本轮所问对象原话}。" +
      (date ? "查改名前或改期前的版本，复制相应单条的 target、version 到 read_appointment_history。" :
        "本次是所有日期合计。需按天统计时，分别用 date=YYYY-MM-DD 查询再选择各天的汇总。"),
    ...page.map(row => row.id + " | " + row.text),
    ...(next < all.length ? ["单条资料还有下一页，offset=" + next] : []),
  ].join("\n");
  // Each selected row checks its identity and live version. Count the
  // wider scope too, so an added paused or state reminder cannot go missing.
  const complete = () => current() && timers().length === list.length + other.length &&
    (!!date || !!filter || status().length === states.length);
  const key = "reminder-count/" + JSON.stringify([date, time, filter]);
  const heading = { key, work: filter, text: text + "以下是本次范围内的全部提醒。", current: complete };
  const summary = { key, work: filter, text, current, list, all: [heading, ...all] };
  return { out, step: "看了提醒", material: { rows: [summary, ...page] } };
}
