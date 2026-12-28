import type { Permissions } from "./permissions.ts";
import type { Reminder } from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import { reminderIdentity, reminderInventory } from "./reminder-inventory.ts";
import type { Turn } from "./assistant-ports.ts";
import { checkBody } from "./draft-controls.ts";
import { isTimeBasis } from "./owner-tools.ts";
import { isAppointmentChoice } from "./personal-proposal.ts";
import { applyAppointment, appointmentLabel, newAppointment, validCountdown } from "./personal-schedule.ts";
import { newId } from "./assistant-format.ts";
import type { Agenda } from "./agenda.ts";
import { projectFor, projectName } from "./project-bindings.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";

interface Ports {
  now: () => number;
  reset: () => void;
  permissions: Permissions;
  agenda: () => Agenda;
  event: (e: EventInput) => void;
  store: Pick<Store, "listReminders" | "deleteReminder" | "putReminder">;
}

export class ReminderBook {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
    this.reminders = ports.store.listReminders<Reminder>();
  }

  private reminders: Reminder[];
  restore() {
    const timers = this.reminders.filter(r => !r.agent && r.dueAt && Number.isFinite(r.dueAt));
    if (!timers.length) return;
    this.ports.agenda().importTimers(timers);
    for (const timer of timers) this.ports.store.deleteReminder(timer.id);
    const removed = new Set(timers);
    this.reminders = this.reminders.filter(r => !removed.has(r));
  }

  get entries(): readonly Reminder[] {
    return this.reminders;
  }
  cancelReminder(id: string): boolean {
    if (!this.reminders.some(r => r.id === id)) return this.ports.agenda().cancelReminder(id);
    const had = this.ports.store.deleteReminder(id);
    this.reminders = this.reminders.filter((r) => r.id !== id);
    if (had) this.ports.reset();
    return had;
  }

  private addReminder(r: Reminder): void {
    this.ports.store.putReminder(r.id, r);
    this.reminders.push(r);
    this.ports.reset();
    this.ports.event({ kind: "reminder", msg: "status reminder created" });
  }

  async invoke(name: string, input: Record<string, unknown>, turn: Turn): Promise<{ out: string; step?: string; material?: ToolMaterial }> {
    switch (name) {
      case "set_reminder": {
        const { text, in_minutes: minutes, agent, until } = input;
        if (!turn.reminder || typeof text !== "string") throw new Error("请指定本人提供的提醒正文。");
        if (agent === undefined) {
          if (until !== undefined || !validCountdown(minutes))
            throw new Error("倒计时必须是 14 天内的正数分钟。");
          const startedAt = this.ports.now(), dueAt = startedAt + Math.round(minutes * 60_000);
          const agenda = this.ports.agenda();
          if (!isAppointmentChoice(input)) throw new Error("请核对新增依据或要保留的提醒版本。");
          const { basis, resume } = input;
          if (resume !== undefined && (typeof resume !== "string" || !resume.trim() || resume.length > 2000))
            throw new Error("请核对本轮续办倒计时的本人原话。");
          if (basis !== undefined && !isTimeBasis(basis)) throw new Error("请核对倒计时的本人原话依据。");
          const pending = newAppointment((body, slot) => turn.reminder!.authorize(body,
            { ...slot, startedAt, at: { in_minutes: minutes }, basis, resume }), agenda.entries, "reminder", text, dueAt,
            { ...turn.reminder.appointments, source: turn.reminder.source, retain: input.retain, addition: input.addition });
          const result = await applyAppointment(pending, agenda.entries, command => agenda.change(command));
          return { out: result.note, step: result.duplicate ? "核对了已有提醒" : "设了一个提醒" };
        }
        if (input.retain !== undefined || input.addition !== undefined || input.resume !== undefined || minutes !== undefined || input.basis !== undefined ||
            (until !== "blocked" && until !== "finished"))
          throw new Error("状态提醒需要指定 blocked 或 finished，不能同时设倒计时。");
        const a = turn.projectScope?.agents.find(a => a.key === agent);
        if (!a || !turn.versions.has(a.key)) throw new Error("没有授权的会话。");
        const grantVersion = this.ports.permissions.require(a, "follow", turn.versions.get(a.key));
        this.ports.permissions.require(a, "background", grantVersion);
        this.ports.permissions.require(a, "notify", grantVersion);
        checkBody(text, 500);
        const claim = turn.reminder.authorize(text);
        const existing = this.reminders.find(r => r.agent === a.key && r.grantVersion === grantVersion &&
          r.until === until && r.text.trim() === text.trim());
        if (existing) {
          claim(existing.id);
          return { out: "状态提醒已存在（" + existing.id + "）。", step: "核对了已有提醒" };
        }
        const r = { id: newId("r"), agent: a.key, grantVersion, text: text.trim(), createdAt: this.ports.now(), until } as const;
        this.addReminder(r);
        claim(r.id);
        const when = until === "blocked" ? "它需要你的时候" : "它停下来的时候";
        return { out: `定好了，${when}提醒（${r.id}）。`, step: "设了一个提醒" };
      }
      case "list_reminders": {
        return reminderInventory(input, () => this.ports.agenda().entries, this.ports.now, () =>
          this.reminders.filter(r => r.agent && r.grantVersion !== undefined &&
            r.grantVersion === turn.versions.get(r.agent)).map(r => {
            const scope = turn.projectScope!;
            const a = scope.agents.find(a => a.key === r.agent)!;
            const link = projectFor(scope.links, a);
            const label = link ? projectName(link) : a.title || "未命名会话";
            const when = r.until === "blocked" ? "卡住等人时" : "停下时";
            return { ...reminderIdentity(r), text: "状态提醒" + materialQuote(appointmentLabel(r.text)) +
              "，在" + materialQuote(label, 120) + when + "提醒。", current: () => this.reminders.includes(r) };
          }), turn.userText);
      }
      default:
        throw new Error("未知工具。");
    }
  }
}
