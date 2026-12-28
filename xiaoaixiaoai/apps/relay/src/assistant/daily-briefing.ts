import type { BriefSchedule, BriefSource } from "@xiaoaixiaoai/protocol";
import type { WakeEngine } from "./wake-engine.ts";
import type { ProjectView } from "./project-bindings.ts";
import { projectFor } from "./project-bindings.ts";
import type { Publish, Settings } from "./project-updates.ts";
import { timeZone, zonedParts } from "./timezone.ts";

function localDate(ts: number, zone: string) {
  const { hour, minute } = zonedParts(ts, zone);
  return { date: new Date(ts).toLocaleDateString("sv-SE", { timeZone: zone }), minutes: hour * 60 + minute };
}

export function setBriefTime(time: string | null, now: number, zone = timeZone()): BriefSchedule | undefined {
  if (time === null) return;
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("请用 09:30 这样的时间。");
  const when = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const { date, minutes } = localDate(now, zone);
  return { time, enabledAt: now, zone, ...(minutes >= when ? { lastDay: date } : {}) };
}

export function briefingDue(schedule: BriefSchedule, now: number) {
  const { date, minutes } = localDate(now, schedule.zone);
  if (now < schedule.enabledAt || (schedule.lastDay && schedule.lastDay >= date)) return;
  const target = Number(schedule.time.slice(0, 2)) * 60 + Number(schedule.time.slice(3));
  return minutes >= target ? date : undefined;
}

type DailyOptions = {
  store: Settings;
  wake: WakeEngine;
  now: () => number;
  available: () => boolean;
  view: ProjectView;
  emit: Publish;
  covered: (sources: BriefSource[]) => void;
  reset: () => void;
  log: (message: string) => void;
};

/** The opted-in local day is reserved before publishing. A schedule change,
 * quiet time or shutdown during host I/O invalidates the in-flight brief. */
export class DailyBriefing {
  private readonly options: DailyOptions;
  private schedule?: BriefSchedule;
  private running = false;

  constructor(options: DailyOptions) {
    this.options = options;
    this.schedule = options.store.getSetting<BriefSchedule | null>("assistantBriefing") ?? undefined;
  }

  get current() {
    return this.schedule;
  }

  set(time: string | null) {
    this.save(setBriefTime(time, this.options.now()));
  }

  private save(schedule: BriefSchedule | undefined) {
    this.options.store.putSetting("assistantBriefing", schedule ?? null);
    this.schedule = schedule;
    this.options.reset();
  }

  /** While true, the digest must wait for this read to deduplicate its sources. */
  tick(now: number): boolean {
    if (this.running) return true;
    const schedule = this.schedule;
    if (!schedule || !this.options.available()) return false;
    const day = briefingDue(schedule, now);
    if (!day) return false;
    // Claim before any host/model I/O, including absence or failure of Astra.
    const reserved = { ...schedule, lastDay: day };
    this.save(reserved);
    this.running = true;
    void this.publish(reserved, day)
      .catch(() => this.options.log("项目简报暂时无法生成"))
      .finally(() => {
        this.running = false;
      });
    return true;
  }

  private async publish(schedule: BriefSchedule, day: string) {
    const { view, wake, now, available, emit, covered } = this.options;
    if (!wake.available) return;
    const targets = view.agents().flatMap((a) => {
      if (!projectFor(view.links(), a)) return [];
      const target = wake.target(a);
      return target ? [target] : [];
    });
    const result = await wake.assess({
      kind: "daily", targets, heading: { title: "每日项目简报", stage: "简报" },
      facts: { day, zone: schedule.zone, task: "生成每日项目简报，按需查原文，区分已核实结果和待核实内容。" },
      current: () => this.schedule === schedule && available() && localDate(now(), schedule.zone).date === day,
    });
    if (!result?.current()) return;
    await emit({
      kind: "progress", service: "daily", stage: result.stage, title: result.title,
      body: result.body, details: result.details, verdict: result.verdict,
      grantVersions: result.grantVersions,
    }, undefined, result.sources);
    covered(result.sources);
  }
}
