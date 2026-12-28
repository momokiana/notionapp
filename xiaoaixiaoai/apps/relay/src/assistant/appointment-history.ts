import type { Affair, AssistantItem } from "@xiaoaixiaoai/protocol";
import { isCredential } from "./memory.ts";
import { appointmentVersion, type AppointmentEdit } from "./personal-schedule.ts";
import { completedConditions, nameAt, spanOf, titleChain, workTitle, type PreviousName } from "./work-history.ts";
import { conflictingTitle } from "./search-coverage.ts";
import type { Job } from "./work-book.ts";

// Stored only on the agenda row. A span carries no executable wording,
// target or new permission. The last span is the anchor for the next edit.
export type AppointmentNames = { owner: string; names: PreviousName[] };
export type SavedEdit = AppointmentEdit & { owner: string; titles?: AppointmentNames };
// Only title or clock changes, never a log of status transitions. The
// superseded title stays in the transcript. A clock alone cannot link a
// new name to an earlier work item or to another appointment.
type Revision = { version: number; before: number | null; after: number | null; rename?: string };
export type AppointmentRevisions = {
  owner: string; target: string; kind: Affair["kind"]; createdAt: number; changes: Revision[];
};
type Entry = Affair & { titles?: AppointmentNames; revisions?: AppointmentRevisions };

function changes(entry: Entry, owner: string) {
  const log = entry.revisions;
  return log && log.owner === owner && log.target === entry.id && log.kind === entry.kind &&
    log.createdAt === entry.createdAt ? log.changes : [];
}

/** Called by Agenda at its only commit point. A manual control with no
 * known author must not credit the previous author with the change. */
export function recordRevision(prior: Entry, next: Entry, owner?: string): AppointmentRevisions | undefined {
  const renamed = prior.text !== next.text;
  if (!renamed && prior.dueAt === next.dueAt) return prior.revisions;
  if (!owner || isCredential(prior.text) || isCredential(next.text)) return;
  const revision: Revision = {
    version: appointmentVersion(prior), before: prior.dueAt ?? null, after: next.dueAt ?? null,
  };
  if (renamed) {
    const current = next.titles?.names.at(-1);
    if (!current || next.titles?.owner !== owner || current.version !== revision.version + 1) return;
    revision.rename = spanOf(current);
  }
  return { owner, target: prior.id, createdAt: prior.createdAt, kind: prior.kind,
    changes: [...changes(prior, owner), revision] };
}

/** Walk backwards through committed changes only. Work before handoff
 * never established an earlier time or title in the agenda. A missing
 * rename citation ends the chain, including on a return to the same name. */
export function priorAppointments(entry: Entry, owner: string, items: readonly AssistantItem[]) {
  const history = changes(entry, owner);
  const names = appointmentNames(entry, owner, items);
  let index = 0, title = entry.text, dueAt = entry.dueAt ?? null, version = appointmentVersion(entry);
  // Undefined is a pre-clock citation. Null is a verified untimed todo.
  const result: { version: number; title: string; dueAt?: number | null }[] = [];
  if (entry.revisions && !history.length) return result;
  for (let i = history.length - 1; i >= 0; i--) {
    const change = history[i]!;
    if (!Number.isSafeInteger(change.version) || change.version < 1 || change.version >= version ||
        change.after !== dueAt || (change.before !== null && !Number.isSafeInteger(change.before))) return result;
    if (change.rename) {
      const after = names[index++], before = names[index];
      if (!after || !before || after.text !== title || after.ref.version !== change.version + 1 ||
          spanOf(after.ref) !== change.rename || before.ref.following !== change.rename) return result;
      title = before.text;
    } else if (change.before === dueAt) return result;
    version = change.version;
    dueAt = change.before;
    result.push({ version, title, dueAt });
  }
  // Older releases recorded only the two adjacent title citations. A
  // later reschedule might have happened, so only attest to a rename.
  while (names[index + 1]) {
    const after = names[index++]!, before = names[index]!;
    if (after.ref.version > version || before.ref.following !== spanOf(after.ref)) break;
    version = after.ref.version - 1;
    result.push({ version, title: before.text });
  }
  return result;
}

// Agenda normalizes only the outside whitespace of a personal excerpt.
function handoff(job: Job, items: readonly AssistantItem[]) {
  const title = workTitle(job, items);
  if (!title || !job.body) return;
  const body = job.body.text;
  const anchor = { ...title, start: title.start + body.length - body.trimStart().length, length: body.trim().length };
  return { title, anchor };
}

/** This chain contains only owner-authored, independent life excerpts.
 * Losing a citation, changing owners or missing an intervening edit ends
 * the chain. Never bridge it by searching other turns for matching text. */
export function appointmentNames(entry: Entry, owner: string, items: readonly AssistantItem[]) {
  const history = entry.titles;
  if (!history || history.owner !== owner || entry.agent || isCredential(entry.text)) return [];
  const names = titleChain(history.names, appointmentVersion(entry), items, grants => !grants.length);
  return names[0]?.text === entry.text ? names : [];
}

/** Join through the receipt at read time. Work and appointment versions
 * are independent. An edited entry must also retain the original handoff
 * span on the same device. A matching title elsewhere is never a bridge. */
export function appointmentOrigins(entry: Entry, owner: string, items: readonly AssistantItem[], receipts: Job[] = []) {
  const names: { text: string; ref: PreviousName; job?: Job }[] = appointmentNames(entry, owner, items);
  const jobs: { job: Job; title: PreviousName }[] = [];
  const first = names.at(-1);
  if (entry.agent || isCredential(entry.text) ||
      (entry.titles && (!first || names.length !== entry.titles.names.length))) return { names, jobs };
  for (const job of receipts) {
    const body = job.body?.text;
    if (!body || body.trim() !== (first?.text ?? entry.text)) continue;
    const source = handoff(job, items);
    if (!source || (first && spanOf(first.ref) !== spanOf(source.anchor))) continue;
    const { title } = source;
    const previous = titleChain(job.names ?? [], title.version - 1, items, grants => !grants.length, title);
    for (const name of previous) names.push({ ...name, job });
    // A retained condition can predate every rename. A disconnected
    // suffix can still explain its own names, never an older condition.
    if (previous.length === (job.names?.length ?? 0)) jobs.push({ job, title });
  }
  return { names, jobs };
}

export function appointmentHistory(entry: Entry, owner: string, items: readonly AssistantItem[], receipts?: Job[]) {
  return appointmentOrigins(entry, owner, items, receipts).names;
}

/** Search one job at a time. Two requests can have the same business
 * receipt, but neither one's old name identifies the other's conditions.
 * A phrase found only in a condition exposes just that quotation. */
export function appointmentConditions(entry: Entry, origins: ReturnType<typeof appointmentOrigins>,
  items: readonly AssistantItem[], raw: string, query: string) {
  const term = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(term) && !conflictingTitle(raw, text, query);
  return origins.jobs.flatMap(({ job, title }) => {
    const aliases = origins.names.filter(n => !n.job || n.job === job).map(n => n.text);
    const subject = [entry.text, ...aliases].find(matches);
    return completedConditions(job, title, items, entry.dueAt).flatMap(n => {
      if (!subject && !matches(n.authored)) return [];
      return [{ job, evidence: n, match: subject ?? n.authored, former: subject !== entry.text ? subject : undefined }];
    });
  });
}

/** Called only after preflight, with the exact entry fenced for this write.
 * Creation (including timers) leaves an owner-scoped work receipt. A
 * manual entry can instead be cited in full by the owner during the edit. */
export function savedEdit(
  command: AppointmentEdit, prior: Entry, owner: string, origin: AssistantItem,
  items: readonly AssistantItem[], savedLife: (id: string, text: string) => Job | undefined,
): SavedEdit {
  const text = command.text.trim();
  if (text === prior.text) return { ...command, owner };
  const next = nameAt(origin, text, command.version + 1, []);
  if (!next) return { ...command, owner };
  const names = appointmentNames(prior, owner, items).map(n => n.ref).reverse();
  if (!names.length) {
    // A broken or foreign history cannot be restored by cycling through
    // the original name. Only a new owner quotation can start a new one.
    const job = prior.titles ? undefined : savedLife(prior.id, prior.text);
    const source = job && handoff(job, items)?.anchor;
    const first = source ? { ...source, version: command.version } : nameAt(origin, prior.text, command.version, []);
    if (first) names.push(first);
  }
  const last = names.at(-1);
  if (last) names[names.length - 1] = { ...last, following: spanOf(next) };
  return { ...command, owner, titles: { owner, names: [...names, next] } };
}
