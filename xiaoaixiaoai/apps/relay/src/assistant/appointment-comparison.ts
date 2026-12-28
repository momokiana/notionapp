import { randomUUID } from "node:crypto";
import type { Affair } from "@xiaoaixiaoai/protocol";
import { appointmentTime, appointmentVersion } from "./personal-schedule.ts";

/** An agenda may be longer than a single plan. Bind the choice to keep
 * its members to the exact version set behind the comparison, not just
 * to a count or the last page read. A cursor cannot edit a member or
 * grant permission to publish its private title. */
export class AppointmentComparison {
  private readonly pages = new Map<string, { entries: Affair[]; offset: number }>();
  private readonly retained = new Map<string, Affair[]>();

  offer(entries: Affair[], offset = 0) {
    const target = randomUUID();
    this.pages.set(target, { entries, offset });
    return { target };
  }

  read(input: Record<string, unknown>, current: () => readonly Affair[]) {
    const page = typeof input.target === "string" && this.pages.get(input.target);
    if (!page) return;
    const { entries, offset } = page;
    const available = new Set(current());
    if (Object.keys(input).length !== 1 || !entries.every(f => available.has(f)))
      throw new Error("比较范围已变化，请按最新日程核对。");
    const rows = entries.slice(offset, offset + 12).map(f => ({
      target: f.id, version: appointmentVersion(f), kind: f.kind, state: f.state, body: f.text,
      due: f.dueAt && appointmentTime(f.dueAt),
    }));
    const end = offset + rows.length;
    const next = end < entries.length ? this.offer(entries, end) : undefined;
    const retain = next ? undefined : randomUUID();
    if (retain) this.retained.set(retain, entries);
    return JSON.stringify({ rows, total: entries.length, next, retain, instruction: next
      ? "用 next 单独调用 read_execution，继续核对原项。"
      : "只有本人要求保留这些原项另加新事项时，将 retain 和 addition 一并提交。若是修改，按具体对象单独 read_execution，再用读到的 target 和 version 修改。" });
  }

  covers(receipt: string, current: Affair[]) {
    const reviewed = this.retained.get(receipt);
    return !!reviewed && current.length === reviewed.length && current.every((row, i) => row === reviewed[i]);
  }
}
