import { randomUUID } from "node:crypto";
import { heldSubject, matches, sameDirectory, source, type Group, type Job } from "./work-book.ts";
import { displayExcerpts } from "./work-citations.ts";
import { compatible, sameConditions, stale, type Alternative, type MissingChoice, type Part, type Slot } from "./work-sources.ts";

export const sameChoice = (a: Alternative, b: Alternative) =>
  a.item === b.item && a.text === b.text && a.boundTo === b.boundTo && a.unassigned === b.unassigned &&
  compatible(a, b) && compatible(b, a) && sameConditions(a, b);

/** A proposal may be attached to several possible subjects before the
 * owner resolves the list. Picking A for the first edit can release A
 * from the second edit, only if the latter still has a live independent
 * home. Nothing assigns it to B or authorizes B's old wording. */
export function pendingConflicts(rows: Part[], active: Slot[], bindings: Map<Part, Slot>,
  edits: Map<Part, Alternative> | undefined, resolved: (a: Alternative) => boolean, saving = false) {
  const chosen = new Set([...bindings.values()].map(s => s.source.id));
  const pending: (MissingChoice & { part: Alternative })[] = [];
  const candidates = (proposal: Alternative) => active.filter(s =>
    s.unresolved?.some(a => sameChoice(a, proposal)));
  for (const [index, part] of rows.entries()) {
    const target = bindings.get(part);
    const edit = edits?.get(part);
    for (const slot of active) {
      const selected = slot.source.id === target?.source.id;
      if (!selected && (slot.text !== part.text || !compatible(slot, part))) continue;
      const conflict = slot.unresolved?.find(proposal => {
        if (target && proposal.boundTo && proposal.boundTo !== target.source.id) return false;
        if (resolved(proposal)) return false;
        // The owner can supply another fact (e.g. the date) while the
        // choice remains open. This neither settles the choice nor lets a
        // claim execute the old values. The same subject retains the hold.
        if (saving && selected && proposal.unassigned && part.text === slot.text) return false;
        if (!selected || !edit || !isReplacement(part, slot, edit, proposal)) return true;
        return !candidates(proposal).some(s => !chosen.has(s.source.id));
      });
      if (!conflict) continue;
      pending.push({ index, part: conflict, canAdd: !conflict.boundTo, candidates: candidates(conflict) });
      break;
    }
  }
  return pending;
}

function isReplacement(part: Part, slot: Slot, edit: Alternative, other: Alternative) {
  // A selected original condition can distinguish two edits even when the
  // proposed titles coincide. A title alone cannot split such a pair.
  const distinct = other.text !== edit.text ||
    (part.resolves?.conditions !== undefined && !sameConditions(edit, other));
  return part.text !== slot.text && !other.boundTo && other.item === edit.item &&
    distinct && slot.unresolved?.some(a => sameChoice(a, edit));
}

export function sharedChoice(owner: string, authored: string | undefined, excerpt: Alternative, candidates: Slot[],
  jobs: ReadonlyMap<string, Job>, versions: ReadonlyMap<string, number>): Group {
  const scope = candidates.map(({ source }) => ({ ...source, item: jobs.get(source.id)!.from.item }));
  const grants = (excerpt.recipients ?? []).map<[string, number]>(key => {
    const version = versions.get(key);
    if (version === undefined) throw stale();
    return [key, version];
  });
  const clause = authored && authored.length <= 320 ? { authored, directory: [...versions] } : undefined;
  return { id: randomUUID(), revision: randomUUID(), owner, origin: excerpt.item, jobs: [],
    shared: { excerpt, scope, grants, clause } };
}

// A clause shared by several open decisions would duplicate the whole
// list on every entry and expose a settled neighbour's text on lookup.
export function singleClauses(raw: string, words: string[]) {
  const distinct = [...new Set(words)];
  const clauses = new Map<string, string>();
  for (const text of displayExcerpts(raw, distinct)) {
    const matches = distinct.filter(word => text.includes(word));
    if (matches.length === 1 && matches[0] !== text) clauses.set(matches[0]!, text);
  }
  return clauses;
}

/** One persisted excerpt and a list of possible addresses, never a set of
 * per-job writes. Use the same alternatives as local decisions for binding,
 * claim checks and settlement. Show the unresolved question only once. */
export function sharedChoices(owned: Group[], current: ReadonlyMap<string, Job>, versions: ReadonlyMap<string, number>) {
  const byJob = new Map<Job, Alternative[]>();
  const visible = new Set<Group>();
  for (const group of owned) {
    const hold = group.shared;
    if (!hold || !matches(hold.grants, versions)) continue;
    for (const ref of hold.scope) {
      const job = current.get(ref.id);
      if (!job?.body || !heldSubject(job, ref) || !compatible(job.body, hold.excerpt)) continue;
      const pending = byJob.get(job) ?? [];
      pending.push(hold.excerpt);
      byJob.set(job, pending);
      visible.add(group);
    }
  }
  return {
    visible,
    // A page can contain only unresolved excerpts. An explicit lookup of
    // one of them must also be able to retrieve its actual candidates.
    related(group: Group, query: string) {
      return group.jobs.some(j => byJob.get(j)?.some(a =>
        a.text.includes(query) || a.item === query || a.conditions?.some(c => c.includes(query))));
    },
    slot(job: Job) {
      const slot = source(job);
      const pending = byJob.get(job);
      if (pending) slot.unresolved = [...slot.unresolved ?? [], ...pending];
      return slot;
    },
    describe(group: Group) {
      if (!visible.has(group)) return;
      const { excerpt, clause, scope } = group.shared!;
      const { item, at, text, purpose, recipients, conditions, boundTo } = excerpt;
      const authored = clause && sameDirectory(clause.directory, versions) ? clause.authored : undefined;
      return { item, at, text, purpose, recipients, conditions, authored, candidates: scope.length,
        ...(excerpt.conditionOnly && { conditionOnly: true }),
        ...(boundTo && { boundTo }) };
    },
  };
}
