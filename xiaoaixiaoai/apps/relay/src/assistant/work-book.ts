import { createHash, randomUUID } from "node:crypto";
import type { AssistantItem, AssistantWork, AssistantWorkCommand } from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { Permissions } from "./permissions.ts";
import type { SourceRef } from "./personal-proposal.ts";
import { displayedConditions, priorSchedule, type WorkSchedule } from "./work-schedule.ts";
import { pendingChanges } from "./work-time-amendments.ts";
import type { Need } from "./work-question.ts";
import { stale, type Alternative, type Part, type Slot } from "./work-sources.ts";
import { authorizedNames, recordWorkHistory, type PreviousName } from "./work-history.ts";
import type { RetiredCondition } from "./retired-conditions.ts";

export type Grants = [string, number][];
export type Ordinal = { item: string; index: number; total: number };
type QuestionPlace = Ordinal & { at: number; version: number; subject: string };
export type Evidence = {
  item: string; at: number; authored: string; need?: Need | "retry";
  /** Original transcript at attribution, for subsequent quotations only. */
  originalFingerprint?: string;
  /** Half-open offsets of the item's own body within this owner citation.
   * Empty marks an independent condition. Missing on legacy records. */
  subjectSpans?: [number, number][];
  fragment?: true; directory?: Grants; scope?: string[];
};

// A work item owns the exact words which can be used for its purpose, their
// origin and grant versions. Evidence is for reasoning only. General queries
// can have a subject without supplying any executable words.
export type Job = {
  source: SourceRef;
  state: AssistantWork["state"];
  from: { item: string; at: number; offset?: number };
  /** First mention in the owner's list. A position, never the retired body. */
  introduced?: Job["from"];
  /** Original exclusive end, tied to the initial utterance. A repeated
   * mention retains membership but cannot establish a position. */
  listing?: { item: string; end?: number; fixed?: Pick<Ordinal, "index" | "total"> };
  /** This subject's position in the actual question. Contains no other
   * member's identity, words, conditions or permissions. */
  question?: QuestionPlace;
  body?: Pick<Part, "purpose" | "text" | "recipients">;
  grants: Grants;
  conditions: Evidence[];
  schedule?: WorkSchedule;
  names?: PreviousName[];
  /** Read-only owner citations. Never a condition, source or schedule. */
  retired?: RetiredCondition[];
  /** Exact owner spans at handoff, never another copy of the conversation. */
  citations?: { title: string; conditions: string[]; retired?: string };
  unresolved?: Alternative[];
  updatedAt: number;
  processing?: string;
  verify?: boolean;
  receipts?: { id: string; grants: Grants; item?: string }[];
};
export type QuestionOrder = {
  item: string; at: number; need?: Need; focus?: string; options: string[];
  scope: SourceRef[]; grants: Grants; addressed?: true;
};
// Short, non-executable evidence for an unanswered amendment. Unlike the
// excerpt itself, surrounding words are not independently attributed to a
// purpose or recipient. They must retire with the original directory.
export type ChoiceReference = {
  item: string; at: number; authored: string; texts: string[]; directory: Grants; fingerprint: string;
  order?: Pick<QuestionOrder, "item" | "at" | "options" | "need" | "focus" | "addressed"> & {
    scope: { id: string; item: string }[];
  };
};
// A follow-up may have no individually attributed subject. Even with one
// active job it is not evidence on that job. Its scope can only shrink by
// discarding the whole follow-up, never by moving it to a surviving sibling.
export type Supplement = (Evidence | { item: string; at: number; fingerprint: string; related?: SourceRef[] }) &
  { directory: Grants; scope: string[] };
// A correction that does not yet address a single list. It owns no job,
// cannot supply an executable source and is settled in the same transaction
// as the eventual decision. Never duplicate its text on all the candidates.
export type SharedChoice = {
  excerpt: Alternative;
  scope: (SourceRef & { item: string })[];
  grants: Grants;
  clause?: { authored: string; directory: Grants };
};
export type Group = {
  id: string; revision: string; owner: string; origin: string; jobs: Job[];
  order?: QuestionOrder; supplements?: Supplement[]; reference?: ChoiceReference[];
  shared?: SharedChoice;
};
export type Ports = {
  now: () => number;
  store: Pick<Store, "listAssistantWork" | "writeAssistantWork" | "listAssistantItems" | "getSetting" | "putSetting">;
  permissions: Pick<Permissions, "owner" | "snapshot" | "list" | "issuerCurrent">;
  items: () => readonly AssistantItem[];
  current: (item: AssistantItem, dependencies?: readonly string[]) => boolean;
  mark: (item: AssistantItem, state: NonNullable<AssistantItem["clarification"]>) => void;
};

export function source(job: Job): Slot {
  if (!job.body) throw stale();
  return { ...job.body, source: job.source, ...(job.unresolved && { unresolved: job.unresolved }) };
}

export function change(job: Job, at: number, patch: Partial<Job>): Job {
  const next = { ...job, ...patch, source: { id: job.source.id, version: job.source.version + 1 }, updatedAt: at };
  // A later change back to the same wording must not resurrect its address.
  if (next.question && (!live(next) || !sameSubject(next, next.question))) delete next.question;
  return next;
}

export const live = (job: Job) => job.state !== "cancelled" && job.state !== "completed";
// Pausing and resuming the same wording must not release an unresolved
// change. A new subject or a terminal state cannot inherit the relation.
export function heldSubject(job: Job, ref: SharedChoice["scope"][number]) {
  return live(job) && job.source.id === ref.id && job.from.item === ref.item && job.source.version >= ref.version;
}
export const available = (job: Job) => job.state === "open" && !job.processing;
export const matches = (grants: Grants, versions: ReadonlyMap<string, number>) =>
  grants.every(([key, version]) => versions.get(key) === version);
export const sameDirectory = (grants: Grants, versions: ReadonlyMap<string, number>) =>
  grants.length === versions.size && matches(grants, versions);

// The identity of an option excludes volatile business versions, conditions
// and holds. Bind the exact body, its provenance and the approved audience.
function subject(job: Job, { item, at, index, total, version }: Omit<QuestionPlace, "subject">) {
  const { body, from, grants } = job;
  return createHash("sha256").update(JSON.stringify([job.source.id, item, at, index, total, version,
    from.item, from.at, from.offset, body?.purpose, body?.text, body?.recipients, grants])).digest("hex");
}

export function withQuestion(job: Job, order: QuestionOrder, index: number): Job {
  const place = { item: order.item, at: order.at, index, total: order.options.length, version: job.source.version };
  return { ...job, question: { ...place, subject: subject(job, place) } };
}

function sameSubject(job: Job, place: QuestionPlace) {
  return job.body && job.source.version >= place.version && place.subject === subject(job, place);
}

export function questionPlace(job: Job, versions: ReadonlyMap<string, number>) {
  if (job.question && available(job) && !job.verify && matches(job.grants, versions) &&
      sameSubject(job, job.question)) return job.question;
}

// Only a complete, unchanged display may disclose its labels and focus.
// Individual numeric addresses survive independently. Legacy displays
// without per-subject evidence still require the original version fence.
export function currentQuestion<T extends QuestionOrder | NonNullable<ChoiceReference["order"]>>(
  order: T | undefined, current: ReadonlyMap<string, Job>, versions: ReadonlyMap<string, number>) {
  if (!order || ("grants" in order && !matches(order.grants, versions))) return;
  const seen = new Set<number>();
  for (const ref of order.scope) {
    const job = current.get(ref.id);
    if (!job || !available(job) || job.verify || !matches(job.grants, versions)) return;
    if ("item" in ref && job.from.item !== ref.item) return;
    if (!order.addressed) {
      if ("version" in ref && job.source.version !== ref.version) return;
      continue;
    }
    const place = questionPlace(job, versions);
    if (!place || place.item !== order.item || place.at !== order.at || place.total !== order.options.length ||
        ("version" in ref && place.version !== ref.version) || seen.has(place.index)) return;
    seen.add(place.index);
  }
  if (!order.addressed || seen.size === order.options.length) return order;
}

export const firstItem = (job: Job) => job.listing?.item ?? (job.introduced ?? job.from).item;

// First mentions only. A duplicate, overlap or missing witness makes the
// whole order ambiguous. A frozen rank contains no peer identity or words.
export function rankList(item: string, jobs: Job[], result: Map<Job, Ordinal>) {
  if (jobs.some(j => j.listing?.fixed)) {
    if (jobs.every(j => j.listing?.fixed))
      for (const job of jobs) result.set(job, { item, ...job.listing!.fixed! });
    return;
  }
  if (jobs.length < 2) return;
  const rows = jobs.map(job => ({ job, first: job.introduced ?? job.from, end: job.listing?.end }));
  rows.sort((a, b) => (a.first.offset ?? -1) - (b.first.offset ?? -1));
  if (!rows.every(({ first, end }, i) => first.item === item && first.at === rows[0]!.first.at &&
    first.offset !== undefined && end !== undefined && end > first.offset &&
    (!i || first.offset >= rows[i - 1]!.end!))) return;
  rows.forEach(({ job }, i) => result.set(job, { item, index: i + 1, total: rows.length }));
}

function view(job: Job): AssistantWork {
  const title = job.body?.text ?? job.conditions[0]?.authored ?? "待核对的事项";
  const details = [...new Set(displayedConditions(job).filter(n => !n.scope && !n.fragment)
    .map(n => n.authored).filter(s => s && s !== title))];
  if (priorSchedule(job)) details.unshift("改名前的时刻未沿用，当前时间待核对。");
  if (job.verify) details.unshift("上次处理被打断，恢复前请先核对实际记录。");
  if (job.unresolved?.length) details.unshift(...job.unresolved.map(a => a.unassigned ?
    "「" + a.conditions?.[0] + "」是否用于这件事还没确定。" : "「" + a.text + "」是新增还是更正？"));
  return { ...job.source, state: job.state, title, updatedAt: job.updatedAt, ...(job.verify && { verify: true }),
    details: details.length ? details : undefined };
}

type Mutation = { before?: Group; after?: Group };
export function revise(group: Group, jobs: Job[], origin = group.origin): Group {
  const supplements = group.supplements?.filter(n => n.scope.every(id => {
    const previous = group.jobs.find(j => j.source.id === id);
    const current = jobs.find(j => j.source.id === id);
    if (!current || !live(current)) return false;
    if (previous?.body?.text === current.body?.text) return true;
    // Only a pending clock can keep its own exact amendment pointer
    // across a second rename. Every other member is still a scope fence.
    return "fingerprint" in n && pendingChanges(current).some(c => c.item === n.item);
  }));
  const reference = group.reference?.filter(r => r.texts.every(text => jobs.some(j =>
    live(j) && j.unresolved?.some(a => a.item === r.item && a.text === text))));
  return { ...group, revision: randomUUID(), jobs, origin, supplements, reference };
}

/** The durable aggregate is authoritative. Chat markers are projections and
 * may already have been pruned when an old job changes. Each mutation replaces
 * only changed jobs, so a captured job is a useful in-process version fence. */
export class WorkBook {
  private readonly p: Ports;
  private readonly groups = new Map<string, Group>();
  private directory = new Map<string, number>();

  constructor(p: Ports) {
    this.p = p;
    const recovered: Mutation[] = [];
    for (const before of p.store.listAssistantWork<Group>()) {
      this.groups.set(before.id, before);
      if (before.jobs.some(j => j.processing)) {
        const after = revise(before, before.jobs.map(j => j.processing
          ? change(j, p.now(), { processing: undefined, state: "taken", verify: true }) : j));
        recovered.push({ before, after });
      }
    }
    this.save(recovered);
    this.refresh();
    // Legacy transcript markers lack an owner and scoped source. Never
    // manufacture a job or a fresh grant from an old chat line.
    for (const item of p.items()) if (item.clarification?.state === "open") this.project(item.id, "expired");
  }

  private project(id: string, fallback: "expired" | "resolved" | "dismissed") {
    const item = this.p.items().find(i => i.id === id);
    if (!item) return;
    const remaining = [...this.groups.values()].flatMap(g => g.origin === id ? g.jobs.filter(live) : []);
    const open = remaining.length > 0;
    if (!item.clarification && remaining.every(j => j.processing)) return;
    const state = open ? "open" : fallback;
    if (item.clarification?.state !== state || item.clarification.expiresAt !== undefined)
      this.p.mark(item, { state });
  }

  save(changes: Mutation[], fallback: "expired" | "resolved" | "dismissed" = "resolved", observedOwner?: string) {
    if (!changes.length) return;
    for (const { before, after } of changes) {
      if (this.groups.get((before ?? after)!.id) !== before) throw stale();
      if (after) recordWorkHistory(before, after, this.p.items());
    }
    const observed = observedOwner === undefined ? undefined : {
      owner: observedOwner, revisions: new Map(this.owned(observedOwner).map(g => [g.id, g.revision])),
    };
    this.p.store.writeAssistantWork(changes.map(({ before, after }) =>
      ({ id: (before ?? after)!.id, previous: before?.revision, value: after })), observed);
    const origins = new Set<string>();
    for (const { before, after } of changes) {
      if (before) origins.add(before.origin);
      if (after) {
        this.groups.set(after.id, after);
        origins.add(after.origin);
      } else this.groups.delete(before!.id);
    }
    for (const id of origins) this.project(id, fallback);
  }

  // On cold startup a valid grant's computer may not yet have reconnected.
  // Keep such work inaccessible until its exact target is revalidated. Once
  // observed online, loss of that target permanently retires its old sources.
  refresh(clear = false) {
    const current = this.p.permissions.snapshot("read");
    const retained = new Map(this.p.permissions.list().flatMap(g =>
      g.capabilities.includes("read") && (g.expiresAt === null || g.expiresAt > this.p.now()) &&
      this.p.permissions.issuerCurrent(g) ? [[g.version, g.target.agent] as const] : []));
    const valid = (scope: Grants) => scope.every(([key, version]) =>
      current.get(key) === version || (!current.has(key) && this.directory.get(key) !== version && retained.get(version) === key));
    // Before revocation physically removes a member, freeze only the
    // remaining jobs' own numeric ranks. A later refresh cannot renumber
    // them or recover the retired identities or text from their positions.
    const affected = new Map<string, Map<string, Job[]>>();
    for (const group of this.groups.values()) for (const job of group.jobs) {
      if (!job.body || !job.grants.length || valid(job.grants)) continue;
      const items = affected.get(group.owner) ?? new Map<string, Job[]>();
      items.set(firstItem(job), []);
      affected.set(group.owner, items);
    }
    const fixed = new Map<Job, Ordinal>();
    if (affected.size) for (const group of this.groups.values()) {
      const items = affected.get(group.owner);
      if (items) for (const job of group.jobs) if (job.body) items.get(firstItem(job))?.push(job);
    }
    for (const items of affected.values()) for (const [item, jobs] of items) rankList(item, jobs, fixed);
    const changes: Mutation[] = [];
    const subjects = new Map<string, Map<string, Job>>();
    for (const g of this.groups.values()) if (g.shared) subjects.set(g.owner, new Map());
    if (subjects.size) for (const g of this.groups.values()) {
      const jobs = subjects.get(g.owner);
      if (jobs) for (const j of g.jobs) if (live(j) && valid(j.grants)) jobs.set(j.source.id, j);
    }
    for (const before of this.groups.values()) {
      if (clear || !this.p.permissions.owner(before.owner)) {
        changes.push({ before });
        continue;
      }
      if (before.shared) {
        const { scope, grants, clause } = before.shared;
        const remaining = scope.filter(ref => {
          const j = subjects.get(before.owner)?.get(ref.id);
          return j && heldSubject(j, ref);
        });
        if (!remaining.length || !valid(grants)) changes.push({ before });
        else if (remaining.length !== scope.length || (clause && !sameDirectory(clause.directory, current))) {
          const shared = { ...before.shared, scope: remaining,
            clause: clause && sameDirectory(clause.directory, current) ? clause : undefined };
          changes.push({ before, after: { ...before, revision: randomUUID(), shared } });
        }
        continue;
      }
      const jobs: Job[] = [];
      for (const job of before.jobs) {
        if (!valid(job.grants) || (!job.body && !sameDirectory(job.grants, current))) continue;
        const conditions = job.conditions.filter(n => !n.directory || sameDirectory(n.directory, current));
        const receipts = job.receipts?.filter(r => valid(r.grants));
        const names = authorizedNames(job, valid);
        const next = conditions.length !== job.conditions.length || receipts?.length !== job.receipts?.length || names !== job.names
          ? change(job, this.p.now(), { conditions, receipts, names }) : job;
        if (next.listing && affected.get(before.owner)?.has(next.listing.item)) {
          const rank = fixed.get(job);
          const listing = rank && { item: rank.item, fixed: { index: rank.index, total: rank.total } };
          jobs.push({ ...next, listing });
        } else jobs.push(next);
      }
      const dropOrder = before.order && !valid(before.order.grants);
      const dropContext = before.supplements?.some(n => !sameDirectory(n.directory, current));
      const dropReference = before.reference?.some(n => !sameDirectory(n.directory, current));
      if (dropOrder || dropContext || dropReference ||
          jobs.length !== before.jobs.length || jobs.some((job, i) => before.jobs[i] !== job)) {
        const after = jobs.length ? revise(before, jobs) : undefined;
        if (dropOrder && after) delete after.order;
        if (dropContext && after) after.supplements = after.supplements?.filter(n => sameDirectory(n.directory, current));
        if (dropReference && after) after.reference = after.reference?.filter(n => sameDirectory(n.directory, current));
        changes.push({ before, after });
      }
    }
    this.save(changes, "expired");
    this.directory = current;
    return current;
  }

  owned(owner: string) {
    if (!this.p.permissions.owner(owner)) throw stale();
    return [...this.groups.values()].filter(g => g.owner === owner);
  }

  current(g: Group) { return this.groups.get(g.id) === g; }

  latest(g: Group) { return this.groups.get(g.id); }

  list(owner: string) {
    const versions = this.refresh();
    return this.owned(owner).flatMap(g => g.jobs.filter(j => matches(j.grants, versions)).map(view))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  control(owner: string, cmd: AssistantWorkCommand, manual = true) {
    if (!cmd || typeof cmd !== "object" || !Number.isSafeInteger(cmd.version) ||
        Object.keys(cmd).some(k => !["id", "version", "op"].includes(k))) throw stale();
    const versions = this.refresh();
    const before = this.owned(owner).find(g => g.jobs.some(job => job.source.id === cmd.id));
    const job = before?.jobs.find(job => job.source.id === cmd.id);
    if (!before || !job || job.source.version !== cmd.version || !live(job) || !matches(job.grants, versions)) throw stale();
    if (!manual && job.verify && cmd.op === "resume") throw new Error("上次处理被打断，需要本人先核对实际记录再恢复。");
    let state: AssistantWork["state"];
    switch (cmd.op) {
      case "pause": if (job.state !== "open") throw stale(); state = "paused"; break;
      case "takeover": if (job.state === "taken") throw stale(); state = "taken"; break;
      case "resume": if (job.state === "open") throw stale(); state = "open"; break;
      case "cancel": state = "cancelled"; break;
      default: throw stale();
    }
    const next = change(job, this.p.now(), { state, processing: undefined,
      unresolved: state === "cancelled" ? undefined : job.unresolved,
      verify: state !== "open" && state !== "cancelled" && (job.verify || !!job.processing) || undefined });
    const after = revise(before, before.jobs.map(j => j === job ? next : j));
    this.save([{ before, after }], state === "cancelled" ? "dismissed" : "resolved");
    return { before, after, job: next };
  }
}
