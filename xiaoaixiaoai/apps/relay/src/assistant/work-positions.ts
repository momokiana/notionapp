import type { SourceRef } from "./personal-proposal.ts";
import {
  available, currentQuestion, matches, questionPlace, sameDirectory, type ChoiceReference, type Group, type Job,
} from "./work-book.ts";
import { originalLists } from "./work-details.ts";
import { compatible, isSource } from "./work-sources.ts";

/** A one-based address in one particular list. An owner message and the
 * question it prompted can share an item id and have opposite orders. */
export type WorkPosition = { kind: "owner" | "question"; item: string; index: number };

export function isWorkPosition(value: unknown): value is WorkPosition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { kind, item, index } = value as WorkPosition;
  return Object.keys(value).length === 3 && ["kind", "item", "index"].every(key => Object.hasOwn(value, key)) &&
    (kind === "owner" || kind === "question") && typeof item === "string" && !!item.trim() &&
    item.length <= 128 && Number.isSafeInteger(index) && index > 0;
}

type Display = NonNullable<ChoiceReference["order"]> | NonNullable<Group["order"]>;
const validOffset = (n: number | undefined) => n !== undefined && Number.isSafeInteger(n) && n >= 0;

// Scope order is incidental. Map the labels actually displayed, requiring
// a complete one-to-one correspondence. Even an exact label can also be a
// fragment of a sibling. Recipient options name agents, never jobs.
export function displayed(order: Display, jobs: ReadonlyMap<string, Job>) {
  const { need, options, scope } = order;
  if (("grants" in order && order.grants.length && !order.addressed) || need === "recipient" || need === "session" ||
      need === "time_and_recipient" || need === "defer" || options.length < 2 ||
      options.length > 4 || options.length !== scope.length) return;
  const members = scope.map(s => jobs.get(s.id));
  const rows: Job[] = [];
  for (const label of options) {
    if (!label.trim()) return;
    const targets = members.filter(j => j?.body?.text.includes(label));
    const target = targets[0];
    if (!target || targets.length !== 1 || rows.includes(target)) return;
    rows.push(target);
  }
  return rows;
}

// Holding a correction advances the candidates' versions. A historical
// display survives only through that pending correction and its original
// subjects. A neighbouring unresolved job cannot keep a dead display alive.
function heldQuestion(group: Group, ref: ChoiceReference, jobs: ReadonlyMap<string, Job>,
  versions: ReadonlyMap<string, number>) {
  const { directory, texts, authored } = ref;
  const order = currentQuestion(ref.order, jobs, versions);
  if (!order || !sameDirectory(directory, versions) || new Set(directory.map(([k]) => k)).size !== directory.length) return;
  const members = order.scope.map(s => jobs.get(s.id)!);
  // Copies may each hold a different subset of the same correction. Check
  // each excerpt across the display, with a live anchor in this group.
  let anchored = false;
  for (const text of texts) {
    if (!text || !authored.includes(text)) return;
    const pending = members.filter(j => j.unresolved?.some(a => a.item === ref.item && a.at === ref.at &&
      a.text === text && validOffset(a.offset) && compatible(j.body!, a)));
    if (!pending.length) return;
    if (pending.some(j => group.jobs.includes(j))) anchored = true;
  }
  if (anchored) return order;
}

/** Build from the entire owner's book, including closed neighbours, and
 * its current eligible jobs. The caller still has to check the observed
 * source id/version, the requested operation and its citations separately. */
export function workPositions(owned: readonly Group[], current: ReadonlyMap<string, Job>,
  versions: ReadonlyMap<string, number>, authorized: (job: Job) => boolean) {
  const unique = new Map<string, Job | undefined>();
  const oneOwner = owned.every(g => g.owner === owned[0]?.owner);
  for (const group of owned) for (const job of group.jobs) {
    const { id } = job.source;
    unique.set(id, unique.has(id) ? undefined : job);
  }
  const permitted = (job: Job) => oneOwner && unique.get(job.source.id) === job && isSource(job.source) &&
    matches(job.grants, versions) && authorized(job) && (!available(job) || current.get(job.source.id) === job);
  const jobs = new Map([...current].filter(([id, j]) =>
    id === j.source.id && j.body && available(j) && !j.verify && permitted(j)));

  const positions = new Map<string, SourceRef>();
  const sources = new Map<string, WorkPosition[]>();
  const key = ({ kind, item, index }: WorkPosition) => JSON.stringify([kind, item, index]);
  const add = (job: Job, position: WorkPosition) => {
    if (!isWorkPosition(position) || jobs.get(job.source.id) !== job) return;
    positions.set(key(position), job.source);
    const list = sources.get(job.source.id) ?? [];
    list.push(position);
    sources.set(job.source.id, list);
  };

  // A cross-group hold can save the very same display in several groups.
  // Identical copies coalesce. Conflicting copies invalidate the whole item.
  const questions = new Map<string, { at: number; total: number; rows: Map<number, Job> } | null>();
  const place = (job: Job, item: string, at: number, index: number, total: number) => {
    const prior = questions.get(item);
    if (prior === null) return;
    const entry = prior ?? { at, total, rows: new Map<number, Job>() };
    const known = entry.rows.get(index);
    if (entry.at !== at || entry.total !== total || (known && known !== job) ||
        (!known && [...entry.rows.values()].includes(job))) {
      questions.set(item, null);
      return;
    }
    entry.rows.set(index, job);
    questions.set(item, entry);
  };
  const offered = new Set<string>();
  const scopes = new Map<string, readonly string[]>();
  const record = (order: Display) => {
    const { item, at, scope } = order;
    if (scope.length < 2 || new Set(scope.map(s => s.id)).size !== scope.length) return;
    // Ambiguous labels do not erase the fact that a choice was offered.
    for (const { id } of scope) offered.add(id);
    const ids = scope.map(s => s.id).sort();
    scopes.set(JSON.stringify(ids), ids);
    const rows = displayed(order, jobs);
    if (!rows) questions.set(item, null);
    else rows.forEach((job, i) => place(job, item, at, i + 1, rows.length));
  };
  for (const group of owned) {
    const live = currentQuestion(group.order, jobs, versions);
    if (live && live.scope.some(s => group.jobs.includes(jobs.get(s.id)!))) record(live);
    for (const ref of group.reference ?? []) {
      const held = heldQuestion(group, ref, jobs, versions);
      if (held) record(held);
    }
  }
  // An incomplete display no longer supplies any labels or a group of
  // candidates. Surviving jobs retain only their own original addresses.
  for (const job of jobs.values()) {
    const own = questionPlace(job, versions);
    if (own) place(job, own.item, own.at, own.index, own.total);
  }
  for (const [item, question] of questions)
    question?.rows.forEach((job, index) => add(job, { kind: "question", item, index }));

  const { lists, ordinals } = originalLists([...owned], jobs, permitted);
  for (const [item, members] of lists) {
    const total = members.length && ordinals.get(members[0]!)?.total;
    if (!total || !Number.isSafeInteger(total) || total < 2) continue;
    const seen = new Set<number>();
    for (const job of members) {
      const rank = ordinals.get(job);
      if (!rank || rank.total !== total || !Number.isSafeInteger(rank.index) || rank.index < 1 || rank.index > total) break;
      const { offset } = job.introduced ?? job.from;
      if (!job.listing?.fixed && (!validOffset(offset) || !validOffset(job.listing?.end))) break;
      seen.add(rank.index);
    }
    // A frozen rank may have gaps after revocation. Never fill them in.
    if (seen.size === members.length) for (const job of members)
      add(job, { kind: "owner", item, index: ordinals.get(job)!.index });
  }
  return {
    offered: offered as ReadonlySet<string>,
    scopes: [...scopes.values()],
    resolve(value: unknown): SourceRef | undefined {
      const source = isWorkPosition(value) && positions.get(key(value));
      return source ? { ...source } : undefined;
    },
    forSource(source: SourceRef): WorkPosition[] {
      if (!isSource(source) || jobs.get(source.id)?.source.version !== source.version) return [];
      return (sources.get(source.id) ?? []).map(p => ({ ...p }));
    },
  };
}
