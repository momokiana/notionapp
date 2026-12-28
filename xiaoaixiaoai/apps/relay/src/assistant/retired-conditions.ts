import { createHash } from "node:crypto";
import type { Affair, AssistantItem } from "@xiaoaixiaoai/protocol";
import { fmtTime } from "./assistant-format.ts";
import { authoredText } from "./authored-text.ts";
import { isCredential } from "./memory.ts";
import { conflictingTitle } from "./search-coverage.ts";
import { materialQuote } from "./tool-material.ts";
import type { Job } from "./work-book.ts";
import { nameAt, previousNames, retiredHandoff, spanOf, titleOf, workTitle, type PreviousName } from "./work-history.ts";
import type { Part } from "./work-sources.ts";
import { timeExcerpt } from "./work-time-literal.ts";

/** Only the two cited spans survive a withdrawal. Their versions are
 * the last one carrying the condition and the first one without it. */
export type RetiredCondition = { prior: PreviousName; change: PreviousName; binding: string };
type Items = readonly AssistantItem[];
const personal = (job: Job) => job.body?.purpose === "life" && !job.body.recipients?.length && !job.grants.length;

function binding(owner: string, id: string, before: PreviousName, after: PreviousName,
  prior: PreviousName, change: PreviousName) {
  return createHash("sha256").update(JSON.stringify([owner, id, spanOf(before), spanOf(after), prior, change])).digest("hex");
}

// A repeated phrase could belong to a different clause or audience.
// Never use a quote prefix, an adjacent sentence or a truncated copy.
function exact(item: AssistantItem | undefined, text: string, version: number) {
  if (!item || isCredential(item.text) || !text.trim() || text.length > 500 || isCredential(text)) return;
  const raw = authoredText(item.text);
  if (raw.indexOf(text) !== raw.lastIndexOf(text)) return;
  return nameAt(item, text, version, []);
}

/** Called on the proposed job after reviewConditions and schedule checks.
 * A discarded proposal writes nothing. A deletion during a permission
 * refresh, a rename or settlement of an undecided proposal isn't a
 * withdrawal of an attributed owner condition. */
export function recordWithdrawals(owner: string, prior: Job | undefined, next: Job, part: Part,
  origin: AssistantItem, items: Items) {
  if (!part.retireConditions?.length || !prior || !personal(prior) || !personal(next) ||
      prior.source.id !== next.source.id || next.source.version !== prior.source.version + 1) return;
  const before = workTitle(prior, items), after = workTitle(next, items);
  if (!before || !after) return;
  const rows: RetiredCondition[] = [];
  for (const { item, authored, basis, remove } of part.retireConditions) {
    const matches = prior.conditions.filter(c => c.item === item && c.authored === authored);
    const old = matches[0];
    if (!old || matches.length !== 1 || old.scope || old.directory || old.fragment || old.need === "retry" ||
        next.conditions.some(c => c.item === item && c.authored === authored)) continue;
    const excerpt = exact(items.find(i => i.id === item && i.ts === old.at), authored, before.version);
    const change = exact(origin, basis, after.version);
    if (!excerpt || !change || old.originalFingerprint !== excerpt.fingerprint) continue;
    const phrase = remove ?? authored;
    const start = authored.indexOf(phrase), end = start + phrase.length;
    if (start < 0 || start !== authored.lastIndexOf(phrase) || isCredential(phrase) ||
        old.subjectSpans?.some(([a, b]) => a < end && start < b) || phrase.includes(prior.body!.text)) continue;
    const span = { ...excerpt, start: excerpt.start + start, length: phrase.length };
    rows.push({ prior: span, change, binding: binding(owner, prior.source.id, before, after, span, change) });
  }
  if (rows.length) next.retired = [...prior.retired ?? [], ...rows];
}

/** The caller owns visibility. Only the agenda can supply the current
 * title of a completed work item, by rejoining its original receipt. */
export type RetiredSource = { job: Job; entry?: Affair; aliases?: string[] };

function verified({ job, entry, aliases = [] }: RetiredSource, owner: string, items: Items) {
  if (!job.retired?.length || !personal(job) || job.processing || job.verify || !!entry !== (job.state === "completed")) return [];
  const title = workTitle(job, items);
  if (!title || (entry && (job.citations?.title !== spanOf(title) ||
      job.citations.retired !== retiredHandoff(job, title)))) return [];
  const history = previousNames(job, items, grants => !grants.length);
  if (history.length !== (job.names?.length ?? 0)) return [];
  const titles = [...history.reverse(), { ref: title, text: job.body!.text }];
  const latest = entry?.text ?? job.body!.text;
  if (isCredential(latest) || isCredential(job.body!.text)) return [];
  const names = [latest, ...aliases, ...titles.map(t => t.text)];
  return job.retired.flatMap(({ prior, change, binding: proof }) => {
    if (!Number.isSafeInteger(prior.version) || prior.version < 1 || change.version !== prior.version + 1 ||
        prior.grants.length || change.grants.length) return [];
    // A name's recorded version is its final version, not its first.
    // Pauses, reservations and later edits can legitimately leave gaps.
    const before = titles.find(t => t.ref.version >= prior.version);
    const after = titles.find(t => t.ref.version >= change.version);
    if (!before || !after || proof !== binding(owner, job.source.id, before.ref, after.ref, prior, change)) return [];
    const old = titleOf(prior, items), edit = titleOf(change, items);
    if (!old || !edit || isCredential(old) || isCredential(edit)) return [];
    return [{ prior, change, before, old, edit, proof, names, latest }];
  });
}

/** A withdrawn time is an owner quotation, never a former alarm. A
 * duplicate receipt for an existing appointment cannot retroactively
 * put the new request's conditions before that appointment was saved. */
export function withdrawnTimes(entry: Affair, job: Job, owner: string, items: Items) {
  return verified({ job, entry }, owner, items).flatMap(({ prior, change, old, proof }) => {
    if (prior.at > change.at || change.at > entry.createdAt) return [];
    const text = items.find(i => i.id === prior.item && i.ts === prior.at)?.text;
    return text && timeExcerpt(text, old, [[prior.start, prior.start + prior.length]]) ? [{ old, proof }] : [];
  });
}

function citations(source: RetiredSource, owner: string, items: Items, raw: string, query: string) {
  const term = query.trim().toLowerCase();
  const matches = (s: string) => s.toLowerCase().includes(term) && !conflictingTitle(raw, s, query);
  return verified(source, owner, items).flatMap(({ prior, change, before, old, edit, proof, names, latest }) => {
    const named = names.find(matches);
    const match = named ?? [old, edit].find(matches);
    if (!match) return [];
    const subject = named && named !== latest ? named : before.text;
    const renamed = subject === latest ? "" : "（后来改为" + materialQuote(latest) + "）";
    return [{
      key: "retired/" + proof, retired: { query, title: match },
      text: "关于" + materialQuote(subject) + renamed + "，你在 " + fmtTime(prior.at) + " 说过" +
        materialQuote(old) + "。这条旧条件已撤回，改口时（" + fmtTime(change.at) + "）你说" + materialQuote(edit) + "。",
    }];
  });
}

/** Recheck the work identity, receipt, uninterrupted rename chain, owner
 * and both original utterances immediately before publishing a quote. */
export function retiredRows(owner: string, raw: string, query: unknown, items: () => Items,
  collect: (selected?: RetiredSource) => RetiredSource[]) {
  if (typeof query !== "string" || !query.trim() || query.length > 120 || !raw.includes(query) || isCredential(query)) return [];
  const transcript = items();
  return collect().flatMap(source => citations(source, owner, transcript, raw, query).map(row => ({
    ...row,
    current: () => collect(source).some(s => s.job === source.job && s.entry === source.entry &&
      citations(s, owner, items(), raw, query).some(n => n.key === row.key && n.text === row.text && n.retired.title === row.retired.title)),
  })));
}
