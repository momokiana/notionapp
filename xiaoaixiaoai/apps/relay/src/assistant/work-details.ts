import { createHash, randomUUID } from "node:crypto";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import {
  available, change, currentQuestion, firstItem, live, matches, questionPlace, rankList, sameDirectory, source,
  type ChoiceReference, type Evidence, type Group, type Job, type Ordinal, type Supplement,
} from "./work-book.ts";
import { authoredText } from "./conversation-context.ts";
import { heldConditions, retained, subjectSpans } from "./work-citations.ts";
import type { Need } from "./work-question.ts";
import { priorSchedule, scheduleView } from "./work-schedule.ts";
import { pendingChanges, pendingTime } from "./work-time-amendments.ts";
import { location, stale, validateSpans, type Alternative, type Part } from "./work-sources.ts";

type Versions = ReadonlyMap<string, number>;
const witness = (origin: AssistantItem) => ({ item: origin.id, at: origin.ts });
export const fingerprint = (raw: string) => createHash("sha256").update(raw).digest("hex");

export function createJob(origin: AssistantItem, versions: Versions, part?: Part, previous?: Job, excerpt?: Alternative,
  revised?: Evidence[]): Job {
  const grants = !part ? [...versions] : (part.recipients ?? []).map(key => {
    const version = versions.get(key);
    if (version === undefined) throw stale();
    return [key, version] as [string, number];
  });
  const body = part && { purpose: part.purpose, text: part.text, recipients: part.recipients };
  if (excerpt?.conditionOnly && (excerpt.boundTo !== previous?.source.id || previous?.body?.text !== part?.text)) throw stale();
  const from = excerpt && !excerpt.conditionOnly ? { item: excerpt.item, at: excerpt.at, ...(excerpt.offset !== undefined && { offset: excerpt.offset }) } :
    previous?.body?.text === part?.text && previous ? previous.from :
      { ...witness(origin), ...(part && location(authoredText(origin.text), part.text)) };
  const conditions = revised ?? [...retained(previous, body?.text),
    ...heldConditions(excerpt).filter(c => !part?.conditions?.includes(c.authored))];
  if (previous) {
    const first = previous.introduced ?? previous.from;
    const introduced = sameDirectory(previous.grants, new Map(grants)) &&
      (first.item !== from.item || first.offset !== from.offset) ? first : undefined;
    const pending = previous.unresolved?.filter(a => a.unassigned && (!excerpt?.unassigned || a.item !== excerpt.item));
    return change(previous, origin.ts, { body, from, grants, introduced, conditions,
      unresolved: pending?.length ? pending : undefined });
  }
  const listing = part && { item: from.item, end: from.item === origin.id && from.offset !== undefined
    ? from.offset + part.text.length : undefined };
  return { source: { id: randomUUID(), version: 1 }, body, state: "open", from, grants, listing,
    conditions, updatedAt: origin.ts };
}

/** Only the model can attribute conditions to a named item. For older
 * clients that only identify subjects, keep the owner's unassigned words
 * together under the full directory and group fence. */
export function annotate(
  jobs: Job[], edits: Map<Job, Part>, raw: string, origin: AssistantItem, versions: Versions,
  need?: Need, retired: string[] = [], outside: Part[] = [], explicit = false,
) {
  const active = jobs.filter(j => available(j) && matches(j.grants, versions));
  const named = active.flatMap(j => j.body ? [source(j)] : []);
  validateSpans(raw, [
    ...named.filter(p => raw.includes(p.text)),
    ...[...edits.values()].flatMap(p => (p.conditions ?? []).map(text => ({ ...p, text }))),
  ]);
  const supplements: Supplement[] = [];
  // Only the group may own unattributed material. A multi-group turn has
  // no such common owner. Keep its other words in the conversation only.
  if (!explicit && !outside.length && !retired.length && named.length &&
      !named.some(p => p.text === raw) && ![...edits.values()].some(p => p.conditions)) {
    supplements.push({ ...witness(origin), authored: raw, need,
      scope: active.map(j => j.source.id), directory: [...versions] });
  }
  const updated = jobs.map(job => {
    if (!active.includes(job) || (edits.size && !edits.has(job))) return job;
    const changed = edits.get(job);
    if (explicit && !changed?.conditions) return job;
    const conditions = [...job.conditions];
    let texts = changed?.conditions;
    if (!texts) {
      if (job.body?.purpose === "life") return job;
      if (!job.body) texts = outside.length ? [] : [raw];
      else texts = raw.includes(job.body.text) ? [job.body.text] : [];
    }
    for (const authored of texts) if (!conditions.some(c => c.item === origin.id && c.authored === authored))
      conditions.push({ ...witness(origin), authored, need,
        subjectSpans: job.body ? subjectSpans(raw, job.body.text, authored) : [] });
    if (job.conditions.length === conditions.length) return job;
    return changed || job.from.item === origin.id ? { ...job, conditions } : change(job, origin.ts, { conditions });
  });
  return { jobs: updated, supplements };
}

// A partial amendment can mention more than one group without repeating
// the subjects, or leave a renamed subject's time unbound. Keep a pointer,
// never a second copy of that turn. The
// original group, outside versions and directory must all survive lookup.
export function keepUnassigned(
  group: Group, jobs: Job[], raw: string, origin: AssistantItem, versions: Versions,
) {
  if (raw.length > 2000 || !jobs.some(j => available(j) &&
      (pendingTime(j)?.changedIn === origin.id || !j.conditions.some(c => c.item === origin.id)))) return;
  const local = group.jobs.filter(live);
  const related = jobs.filter(j => !local.includes(j)).map(j => j.source);
  (group.supplements ??= []).push({ ...witness(origin), fingerprint: fingerprint(raw), directory: [...versions],
    scope: local.map(j => j.source.id), ...(related.length && { related }) });
}

export function conditionsFor(job: Job, visible: Job[]) {
  return job.conditions.filter(n => !n.scope || n.scope.every(id => visible.some(j => j.source.id === id)));
}

type Lookup = { query: string; items: readonly AssistantItem[] };

function originalText(ref: { item: string; at: number; fingerprint: string }, lookup: Lookup) {
  const original = lookup.items.find(i => i.id === ref.item && i.ts === ref.at && i.role === "user");
  if (!original) return;
  const raw = authoredText(original.text);
  if (fingerprint(raw) === ref.fingerprint) return raw;
}

// An exact lookup can include adjoining clauses from the same sentence.
// They stay in the transcript: after pruning or replacement there is no
// fallback to another message, a quote prefix or a nearby turn.
function surrounding(ref: ChoiceReference, lookup?: Lookup) {
  if (!lookup || !ref.texts.includes(lookup.query)) return;
  const raw = originalText(ref, lookup);
  if (!raw) return;
  const at = raw.indexOf(ref.authored);
  if (at < 0 || raw.lastIndexOf(ref.authored) !== at) return;
  const end = at + ref.authored.length;
  const before = raw.slice(Math.max(0, at - 120), at).split(/[。！？!?；;\r\n]/u).at(-1) ?? "";
  const after = /[。！？!?；;\r\n]$/u.test(ref.authored) ? "" :
    /^[^。！？!?；;\r\n]*[。！？!?；;]?/u.exec(raw.slice(end, end + 120))?.[0] ?? "";
  if (before || after) return before + ref.authored + after;
}

// Rank first mentions, not groups, tool calls, visible rows or receipts.
// A single owner utterance can create jobs in several writes. Even a
// completed job contributes only a numeric span, never its retired text.
export function originalLists(groups: Group[], current: ReadonlyMap<string, Job>, authorized: (j: Job) => boolean) {
  const lists = new Map<string, Job[]>();
  for (const job of current.values()) if (job.listing) lists.set(job.listing.item, []);
  for (const g of groups) for (const n of g.supplements ?? []) if ("fingerprint" in n) lists.set(n.item, []);
  for (const group of groups) for (const job of group.jobs)
    if (job.body) lists.get(firstItem(job))?.push(job);
  const ordinals = new Map<Job, Ordinal>();
  for (const [item, jobs] of lists) if (jobs.every(authorized)) rankList(item, jobs, ordinals);
  return { lists, ordinals };
}

export function project(g: Group, versions: Versions, current: ReadonlyMap<string, Job>,
  { lists, ordinals }: ReturnType<typeof originalLists>, lookup?: Lookup) {
  const jobs = g.jobs.filter(j => current.get(j.source.id) === j);
  const address = (job: Job) => {
    const place = questionPlace(job, versions);
    return place && { kind: "question" as const, item: place.item, index: place.index };
  };
  const parts = jobs.flatMap(job => job.body ? [{
    ...job.body, source: job.source, state: job.state, from: job.from, verify: job.verify,
    ...(job.introduced && { introduced: job.introduced }),
    ...(ordinals.has(job) && { ordinal: ordinals.get(job) }),
    ...(job.question && { question: address(job) }),
    ...(job.unresolved && { unresolved: job.unresolved.map(({ conditionSpans, preserve, coverage, ...alternative }) => alternative) }),
    ...(job.schedule && { schedule: scheduleView(job), priorSchedule: priorSchedule(job) }),
    ...(job.schedule && job.schedule !== "review" && "withdrawn" in job.schedule && { timeReview: pendingTime(job) }),
    conditions: conditionsFor(job, jobs).filter(n => !n.scope).map(n =>
      ({ item: n.item, at: n.at, authored: n.authored, need: n.need, ...(n.fragment && { fragment: true }) })),
  }] : []);
  const questions = new Map<string, Pick<Evidence, "item" | "at" | "authored" | "need"> & {
    unassigned?: boolean; amendment?: true;
  }>();
  const unassigned: { item: string; at: number }[] = [];
  const requested = new Set<string>();
  if (lookup?.query) for (const job of jobs) if (pendingTime(job)?.changedIn === lookup.query)
    for (const ref of pendingChanges(job)) requested.add(ref.item);
  for (const n of g.supplements ?? []) {
    const { item, at, scope, directory } = n;
    if (!sameDirectory(directory, versions) || !scope.every(id => jobs.some(j => j.source.id === id))) continue;
    if ("fingerprint" in n) {
      if (n.related?.some(ref => current.get(ref.id)?.source.version !== ref.version)) continue;
      // The same utterance may have produced a further group after this
      // pointer was saved. Its words were never inside the pointer's scope.
      if (lists.get(item)?.some(j => !scope.includes(j.source.id) &&
          !n.related?.some(ref => ref.id === j.source.id))) continue;
      const authored = lookup && originalText(n, lookup);
      if (!authored) continue;
      unassigned.push({ item, at });
      if (lookup?.query === item || requested.has(item)) questions.set(item, {
        item, at, authored, unassigned: true, ...(requested.has(item) && { amendment: true }),
      });
    } else questions.set(JSON.stringify([item, n.authored]), { item, at, authored: n.authored, need: n.need, unassigned: true });
  }
  for (const job of jobs) for (const { item, at, authored, need, scope } of conditionsFor(job, jobs)) {
    if (!job.body || scope)
      questions.set(JSON.stringify([item, authored]), { item, at, authored, need, ...(scope && { unassigned: true }) });
  }
  const completed = g.jobs.flatMap(j => j.receipts?.filter(r => matches(r.grants, versions)).map(r => r.id) ?? []);
  const topics = jobs.filter(j => !j.body).map(j => ({ source: j.source, state: j.state }));
  const choice = currentQuestion(g.order, current, versions);
  const order = choice
    ? { item: choice.item, at: choice.at, need: choice.need, focus: choice.focus, options: choice.options }
    : undefined;
  // The historical display explains an ordinal but never exports old source
  // versions. Retire it rather than renumber it when a subject disappears.
  const reference = (g.reference ?? []).flatMap(ref => {
    const { item, at, authored, directory, texts, order: prior } = ref;
    if (!sameDirectory(directory, versions) || !texts.every(text => jobs.some(j =>
      j.unresolved?.some(a => a.item === item && a.text === text)))) return [];
    const order = prior && currentQuestion(prior, current, versions)
      ? { item: prior.item, at: prior.at, options: prior.options, need: prior.need, focus: prior.focus } : undefined;
    const context = surrounding(ref, lookup);
    return [{ item, at, authored, ...(order && { order }), ...(context && { context }) }];
  });
  return { id: g.revision, parts, questions: [...questions.values()], completed, ...(topics.length ? { topics } : {}),
    ...(order && { order }), ...(reference.length && { reference }), ...(unassigned.length && { unassigned }) };
}
