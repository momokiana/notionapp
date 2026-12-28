import type { Job } from "./work-book.ts";
import { compareTimeLiteral, timeExcerpt, timeLiteral } from "./work-time-literal.ts";
import type { ScheduleDecision } from "./work-schedule.ts";

type Span = [number, number];
export type ClockChange = {
  item: string;
  spans?: Span[];
  /** Between two subjects. May contradict a blind carry, never a selectable time. */
  unassigned?: Span;
};
export type Original = { item: string; at: number; authored: string };
export type Amendment = { incoming?: ClockChange; raw: string; reviewed?: Original[]; peers?: string[] };

// The full turn stays in the transcript behind the existing group and
// directory checks. Only positions in that exact text survive a rename.
// Old single-change records have no range; never silently discard them.
export function pendingChanges(job: Job): ClockChange[] {
  const schedule = job.schedule;
  if (!schedule || schedule === "review" || !("carriedBy" in schedule)) return [];
  const held = schedule.carriedBy;
  return typeof held === "string" ? [{ item: held }] : held ?? [];
}

export function pendingTime(job: Job) {
  const changes = pendingChanges(job);
  const changedIn = changes.at(-1)?.item;
  return changedIn ? { changedIn, amendments: changes.length } : undefined;
}

/** Limit recovery to the named subject and exclude other cited conditions.
 * Neither the previous nor the replacement title is a time condition. */
export function changeAt(job: Job, previous: string, raw: string, item: string, outside: string[]): ClockChange {
  const title = job.body?.text;
  if (!title) return { item };
  const start = job.from.item === item ? job.from.offset : raw.indexOf(title);
  if (start === undefined || start < 0 || start !== raw.lastIndexOf(title)) return { item };
  const end = start + title.length;
  let left = 0, right = raw.length;
  for (const term of outside) {
    if (!term || term === previous || term === title) continue;
    const after = raw.indexOf(term, end);
    if (after !== -1 && after < right) right = after;
    const before = raw.lastIndexOf(term, start - term.length);
    if (before >= 0 && before + term.length <= start) left = Math.max(left, before + term.length);
  }
  // A time after a different job but before either name of this job
  // needs explicit attribution. A separator cannot supply it.
  let unassigned: Span | undefined;
  if (left) {
    const prior = raw.indexOf(previous, left);
    const anchor = prior >= left && prior + previous.length <= start ? prior : start;
    if (left < anchor) unassigned = [left, anchor];
    left = anchor;
  }
  const spans: Span[] = [];
  for (const [a, b] of [[left, start], [end, right]] as Span[]) {
    let from = a;
    for (let i = raw.indexOf(previous, a); i >= 0 && i + previous.length <= b; i = raw.indexOf(previous, from)) {
      if (i > from) spans.push([from, i]);
      from = i + previous.length;
    }
    if (from < b) spans.push([from, b]);
  }
  return { item, spans, ...(unassigned && { unassigned }) };
}

function statements(change: ClockChange, raw: string) {
  const words = change.spans?.map(([from, to]) => ({ authored: raw.slice(from, to) }));
  if (change.unassigned) words?.push({ authored: raw.slice(...change.unassigned) });
  return words;
}

// An unchanged time can have many witnesses (date, clock, duration).
// Reject a blind copy on conflicting numbers. Never decide which number
// should win, read a day period, or infer an instruction from prose.
function canCarry(at: ScheduleDecision["at"], change: ClockChange, raw: string) {
  const words = statements(change, raw);
  if (!words) return false;
  return timeLiteral(words).kind === "none" || compareTimeLiteral(at, words) === "consistent";
}

/** Select a time only from measured evidence. A newer owner measurement
 * can stand on its own. Reusing a prior decision needs the whole chain
 * and no numerically incompatible statement after the selected witness.
 * A current request to proceed cannot itself supply a missing clock. */
export function verifiedChange(
  pending: ClockChange[], amendment: Amendment, renaming: boolean, replacing: boolean,
  at: ScheduleDecision["at"], basis: { item: string; authored: string }[], item: string,
) {
  const measured = (id: string) => compareTimeLiteral(at, basis.filter(b => b.item === id)) === "consistent";
  if (replacing && measured(item)) return true;
  const selected = replacing ? pending.findLastIndex(c => measured(c.item)) : -1;
  if (replacing && selected < 0) return false;
  if (renaming && amendment.incoming && !canCarry(at, amendment.incoming, amendment.raw)) return false;
  return pending.every((change, index) => {
    const original = amendment.reviewed?.find(n => n.item === change.item);
    return original && (index <= selected || canCarry(at, change, original.authored));
  });
}

export function measuredExcerpt(change: ClockChange, original: Original, quote: string) {
  return !!change.spans && timeExcerpt(original.authored, quote, change.spans);
}
