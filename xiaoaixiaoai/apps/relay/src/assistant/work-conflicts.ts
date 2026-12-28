import { createHash, randomUUID } from "node:crypto";
import type { Addition, SourceRef } from "./personal-proposal.ts";
import type { Job } from "./work-book.ts";
import type { workPositions } from "./work-positions.ts";
import { citedOutside } from "./work-citations.ts";
import { compatible, sameConditions, stale, type Alternative, type MissingChoice, type Part, type Slot } from "./work-sources.ts";

function sameBody(part: Part, old: Part) {
  return old.purpose === part.purpose && (part.purpose === "life"
    ? old.text.trim() === part.text.trim() : old.text === part.text);
}

// An unlocated proposal can cover several members of one ordered
// list. Record that fact at preflight. Later jobs with the same title and
// overlapping displays cannot expand its membership. Retries after a hold
// rotates versions still refer to the same decision.
export function coverageFor(issue: MissingChoice, batch: MissingChoice[], origin: string) {
  const { candidates, part, shared, boundTo } = issue;
  // Omitted conditions still await their first attribution. An explicit
  // list (including []) is a decision that a retry can later change.
  if (shared || boundTo || part.purpose !== "life" || candidates.length < 2) return;
  const ids = new Set(candidates.map(s => s.source.id));
  // Identical rows in one batch are different from one row retried twice.
  // Keep the multiplicity without assigning the rows to jobs by array index.
  const overlap = batch.filter(other => other !== issue && other.candidates.some(s => ids.has(s.source.id)));
  const repeated = overlap.length > 0;
  if ((!repeated && !part.conditions) || overlap.some(other =>
    other.shared || other.boundTo || !sameBody(part, other.part) || !sameConditions(part, other.part) ||
    other.candidates.length !== ids.size || other.candidates.some(s => !ids.has(s.source.id)))) return;
  const key = JSON.stringify([origin, part.text, part.conditions ?? [], [...ids].sort()]);
  return { id: createHash("sha256").update(key).digest("hex"), repeated };
}

/** Adding conditions to just one member of an initially unlocated change
 * does not account for the other members. A direct name or an independent
 * owner citation can establish that the change was for one subject only.
 * The chosen job is updated normally. Leave the original question on any
 * unaccounted candidates, without attaching the new conditions to them. */
export function partialCoverage(raw: string, origin: string,
  bindings: Map<Part, Slot>, evidence: Map<Part, Alternative>) {
  const partial = new Set<string>();
  for (const [part, slot] of bindings) {
    const proposal = evidence.get(part);
    if (!proposal?.coverage || sameBody(part, slot)) continue;
    const refined = proposal.item === origin && part.conditions?.some(text =>
      text !== part.text && !proposal.conditions?.includes(text) && citedOutside(raw, text, [part.text]));
    if (!proposal.coverage.repeated && !refined) continue;
    const basis = part.resolves?.basis;
    const quoted = [part.text, ...part.conditions ?? []];
    if ((!proposal.coverage.repeated && citedOutside(raw, slot.text, quoted)) ||
        (basis && !quoted.includes(basis) && citedOutside(raw, basis, quoted))) continue;
    // A paused subject is absent from the active set. Do not clear its
    // outstanding question either. Every edited job drops its own copy.
    partial.add(proposal.coverage.id);
  }
  return partial;
}

/** A source is an address. In a list, an indirect amendment also has
 * an address in the owner's utterance or in the assistant's question.
 * Astra chooses the list and position. Both must denote the same version.
 * An isolated row cannot create a list by a process of elimination. */
export function orderedChoices(active: Slot[], positions: ReturnType<typeof workPositions>) {
  const lists = new Map<string, Slot[]>();
  const put = (key: string, slot: Slot) => {
    const list = lists.get(key) ?? [];
    list.push(slot);
    lists.set(key, list);
  };
  for (const slot of active) for (const { kind, item } of positions.forSource(slot.source))
    put(kind + "/" + item, slot);
  const byId = new Map(active.map(slot => [slot.source.id, slot]));
  for (const [i, scope] of positions.scopes.entries()) {
    for (const id of scope) {
      const slot = byId.get(id);
      if (slot) put("scope/" + i, slot);
    }
  }
  const competing = new Map<string, Set<Slot>>();
  for (const list of lists.values()) for (const slot of list) {
    const peers = list.filter(s => s !== slot && compatible(s, slot));
    if (peers.length) {
      const set = competing.get(slot.source.id) ?? new Set([slot]);
      for (const peer of peers) set.add(peer);
      competing.set(slot.source.id, set);
    }
  }
  return {
    offered: new Set([...positions.offered, ...competing.keys()]),
    // Two lists can have opposite orders and still concern exactly the
    // same subjects. An overlap alone never connects two separate lists.
    together(candidates: Slot[]) {
      return candidates.length < 2 || (candidates.length <= 16 && [...lists.values()]
        .some(list => list.length >= candidates.length && candidates.every(s => list.includes(s))));
    },
    amendments(raw: string, rows: Part[], bindings: Map<Part, Slot>, missing: MissingChoice[]) {
      const bodies = rows.map(p => p.text);
      for (const [index, part] of rows.entries()) {
        const bound = bindings.get(part);
        if (!bound) continue;
        if (part.position !== undefined) {
          const target = positions.resolve(part.position);
          if (!target) throw stale();
          if (target.id !== bound.source.id || target.version !== bound.source.version) {
            const other = byId.get(target.id);
            if (!other || !compatible(other, part) || sameBody(part, bound) || sameBody(part, other)) throw stale();
            // Neither of two conflicting, live addresses wins. The attempted
            // edit is still real and must survive a restart; leave the original
            // versions untouched so Astra can correct either address.
            missing.push({ index, part, candidates: [bound, other], canAdd: false,
              indirect: true, shared: true });
          }
          continue;
        }
        if (sameBody(part, bound) || citedOutside(raw, bound.text, bodies)) continue;
        const peers = competing.get(bound.source.id);
        if (!peers) continue;
        const candidates = [...peers].filter(s => compatible(s, part));
        missing.push({ index, part, candidates, canAdd: false, indirect: true });
      }
    },
  };
}

/** Owned by a single WorkChoices instance, hence never reusable across a
 * turn, owner, or restart. Keep only a digest and an opaque handle here.
 * Rebuild the full set for every check, including at reservation time. */
export class AdditionOffers {
  private readonly snapshots = new Map<string, string>();

  private offer(part: Part, retained: SourceRef[], cancelled?: SourceRef, issue = false): Addition {
    const complete = cancelled ? [...retained, cancelled] : retained;
    if (retained.length <= 16) return { new: complete };
    const versions = retained.map(({ id, version }) => [id, version] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    const key = createHash("sha256").update(JSON.stringify([
      part.purpose, part.text, part.recipients?.toSorted(), versions, cancelled,
    ])).digest("hex");
    if (issue && !this.snapshots.has(key)) this.snapshots.set(key, randomUUID());
    const snapshot = this.snapshots.get(key);
    if (!snapshot) throw stale();
    const preview = retained.slice(0, 6);
    if (cancelled) preview.push(cancelled);
    return { new: preview, snapshot };
  }

  issue(part: Part, retained: SourceRef[], cancelled?: SourceRef) {
    return this.offer(part, retained, cancelled, true);
  }

  check(part: Part, supplied: Addition, retained: SourceRef[], cancelled?: SourceRef) {
    const expected = this.offer(part, retained, cancelled);
    if (supplied.snapshot !== expected.snapshot || supplied.new.length !== expected.new.length ||
        !expected.new.every(r => supplied.new.some(p => p.id === r.id && p.version === r.version))) throw stale();
  }
}

// A cancellation never provides an executable body. For this very same
// owner-supplied body and audience, one terminal version is enough to fence
// recreation, even after years of successive cancellations. No old content,
// conditions or recipient list is returned in the repair instruction.
function cancellation(part: Part, cancelled: Job[]) {
  let found: Job | undefined;
  for (const job of cancelled) {
    const old = job.body!;
    if (!sameBody(part, old) || (part.purpose !== "life" &&
      !part.recipients?.some(key => old.recipients?.includes(key)))) continue;
    if (!found || job.updatedAt >= found.updatedAt) found = job;
  }
  return found?.source;
}

/** An addition cannot silently decide the fate of another cited entity or
 * split a held, earlier correction. The model may instead edit its source,
 * or explicitly preserve the other versions and allocate a new identity.
 * An open question can be answered by position without any literal overlap.
 * Preserve its scope without deciding which option, if any, was intended. */
export function checkAdditions(
  raw: string, rows: Part[], active: Slot[], cancelled: Job[], shown: Set<string>,
  choices: { bindings: Map<Part, Slot>; missing: MissingChoice[]; evidence: Map<Part, Alternative>;
    offered: Set<string>; offers: AdditionOffers },
) {
  const { bindings, missing, evidence, offered, offers } = choices;
  const selected = new Set([...bindings.values()].map(s => s.source.id));
  const bodies = rows.map(p => p.text);
  for (const [index, part] of rows.entries()) {
    if (bindings.has(part)) continue;
    const here = raw.includes(part.text);
    const previous = cancellation(part, cancelled);
    if (previous && !here) throw new Error("重新建立已取消的事项需要本人本轮明确提供原文。");
    const available = active.filter(s => !selected.has(s.source.id) && compatible(s, part));
    const named = available.filter(s => (!bodies.includes(s.text) && citedOutside(raw, s.text, bodies)) ||
      (here && sameBody(part, s)));
    // Mentioning a sibling is not evidence against an indirect change to
    // the rest of the list ("the first one changes, keep B"). An explicit
    // addition accounts for both named and position-addressable versions.
    const referenced = available.filter(s => (here && offered.has(s.source.id)) || named.includes(s) ||
      s.unresolved?.some(a => (!here || a.preserve) && a.text === part.text && compatible(a, part)));
    // A task introduced on its own still has an identity. "new" says
    // where the words came from, not whether the owner is changing an
    // earlier subject. Offer that distinction before allocating a second
    // identity. With no actual reference the decision belongs to the
    // utterance, outside the individual jobs. The outstanding choice
    // must be settled before a later claim can execute the old values.
    const inventory = !referenced.length && !previous &&
      part.purpose === "life" && here && raw.trim() !== part.text.trim();
    const retain = inventory ? available : referenced;
    const request = retain.length > 0 && part.purpose === "life" && raw.trim() !== part.text.trim();
    const provided = typeof part.source === "object" && "new" in part.source ? part.source : undefined;
    if (provided) {
      offers.check(part, provided, retain.map(s => s.source), previous);
      const words = provided.request;
      // A version set can be copied from the offer. The independent
      // instruction has to come from this owner utterance instead.
      const cited = words !== undefined && raw.includes(words) &&
        (!here || (words.includes(part.text) && (!request || words.trim() !== part.text.trim())));
      if ((!request && words === undefined || cited) && (!previous || shown.has(previous.id))) {
        if (previous) evidence.delete(part);
        continue;
      }
    }
    if (!retain.length && !previous) continue;
    let issue = missing.find(row => row.part === part);
    if (!issue) {
      issue = { index, part, candidates: retain, canAdd: true };
      missing.push(issue);
    }
    issue.candidates = retain;
    issue.retain = retain;
    if (inventory && part.source) issue.shared = true;
    issue.request = request;
    // A named subject and an implicit one derive from different evidence.
    // Keep the question outside those jobs until Astra chooses which was
    // being edited. Never rotate a sibling's version just for being nearby.
    if (named.length && retain.some(s => !named.includes(s))) issue.shared = true;
    issue.cancelled = previous;
  }
}
