import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { available, change, currentQuestion, live, revise, source, type Group, type Job, type WorkBook } from "./work-book.ts";
import { AdditionOffers, checkAdditions, coverageFor, orderedChoices, partialCoverage } from "./work-conflicts.ts";
import { pendingConflicts, sameChoice, sharedChoice, sharedChoices, singleClauses } from "./work-holds.ts";
import { workPositions } from "./work-positions.ts";
import { displayExcerpts, subjectSpans } from "./work-citations.ts";
import { fingerprint } from "./work-details.ts";
import { materialQuote } from "./tool-material.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import {
  associate, compatible, isSource, location, sameConditions, stale, WorkChoiceRequired,
  type Alternative, type MissingChoice, type Part,
} from "./work-sources.ts";

type Write = { before?: Group; after: Group };
type Context = {
  book: WorkBook;
  owner: string;
  origin: AssistantItem;
  raw: string;
  authorized: (job: Job) => boolean;
  versions: ReadonlyMap<string, number>;
};

/** The same source decision precedes a saved question, a proposed plan and
 * an immediate timer. A visible group is a concurrency boundary, never a
 * replacement target. Only observations made here admit source versions. */
export class WorkChoices {
  private readonly context: Context;
  private readonly admitted = new Map<string, Group>();
  private readonly shownCancellations = new Set<string>();
  private readonly offers = new AdditionOffers();

  constructor(context: Context) { this.context = context; }

  admit(group: Group) { this.admitted.set(group.revision, group); }

  advance(before: Group | undefined, after: Group) {
    // A timer and a draft can share a group within one turn. Only advance
    // aliases across our own reservations and receipts, never a conflict.
    for (const [id, g] of this.admitted) if (g === before) this.admitted.set(id, after);
    this.admit(after);
  }

  get(id: unknown) {
    const group = typeof id === "string" && this.admitted.get(id);
    if (!group || !this.context.book.current(group)) throw stale();
    return group;
  }

  groups() {
    return [...new Set(this.admitted.values())].filter(g => this.context.book.current(g));
  }

  // Freeze the display at the moment of ambiguity, before the hold rotates
  // every candidate's version. Its original scope may span several groups.
  // Keep just clauses that contain an actual proposed excerpt, never an
  // arbitrary prior turn or an attached mobile quotation.
  private references(groups: Group[], holds: Map<string, Alternative[]>) {
    if (!holds.size) return () => [];
    const { raw, origin, versions } = this.context;
    const current = new Map(groups.flatMap(g => g.jobs.filter(this.eligible).map(j => [j.source.id, j] as const)));
    const orders = groups.flatMap(group => {
      const order = currentQuestion(group.order, current, versions);
      if (!order) return [];
      const { item, at, need, focus, options, addressed } = order;
      const scope = order.scope.map(({ id }) => ({ id, item: current.get(id)!.from.item }));
      return [{ item, at, need, focus, options, scope, addressed }];
    });
    // A repeated word cannot identify which clause the owner meant. In
    // particular a short token must not bring back every sentence containing
    // it. Quote each unambiguous excerpt at most once.
    const words = new Set([...holds.values()].flatMap(rows => rows.flatMap(a =>
      a.offset === undefined ? [] : [a.text])));
    const clauses = displayExcerpts(raw, [...words]);
    const key = fingerprint(raw);
    return (group: Group) => {
      const ids = new Set(group.jobs.flatMap(j => holds.has(j.source.id) ? [j.source.id] : []));
      const pending = new Set([...ids].flatMap(id => holds.get(id)!.map(a => a.text)));
      const displays = orders.filter(o => o.scope.some(s => ids.has(s.id)));
      return clauses.flatMap(authored => {
        const texts = [...pending].filter(t => words.has(t) && authored.includes(t));
        if (!texts.length || authored.length > 320) return [];
        const order = displays.length === 1 ? displays[0] : undefined;
        return [{ item: origin.id, at: origin.ts, authored, texts, directory: [...versions], order, fingerprint: key }];
      });
    };
  }

  private protect(missing: MissingChoice[], groups: Group[], record = true) {
    const { origin, raw, book, owner, versions } = this.context;
    const holds = new Map<string, Alternative[]>();
    const changes: Write[] = [];
    const jobsById = new Map(groups.flatMap(g => g.jobs.map(job => [job.source.id, job] as const)));
    const existing = book.owned(owner).filter(g => g.shared);
    const clauses = record && missing.some(m => m.shared) ? singleClauses(raw, missing.map(m => m.part.text)) : undefined;
    for (const issue of missing) {
      const { part, candidates, retain, shared, boundTo, conditionOnly } = issue;
      if (!record || (!conditionOnly && !raw.includes(part.text))) continue;
      const { text, purpose, recipients, conditions } = part;
      const excerpt: Alternative = { item: origin.id, at: origin.ts, text, purpose, recipients, conditions,
        ...(conditionOnly ? { conditionOnly } : location(raw, text)),
        ...(boundTo && { boundTo }),
        conditionSpans: conditions?.map(c => subjectSpans(raw, text, c)) };
      if (existing.some(g => sameChoice(g.shared!.excerpt, excerpt))) continue;
      if (shared) {
        const held = { ...excerpt, ...(retain?.length && { preserve: true as const }) };
        const clause = held.offset === undefined ? undefined : clauses?.get(text);
        const after = sharedChoice(owner, clause, held, candidates, jobsById, versions);
        // An immediate retry can supply the omitted conditions before
        // deciding which old ones they replace. Refine this owner's exact
        // bound proposal, never a second subject or another utterance.
        const before = boundTo && conditions?.length ? existing.find(g => {
          const a = g.shared!.excerpt;
          return !a.conditions && sameChoice(a, { ...excerpt, conditions: undefined });
        }) : undefined;
        if (before) after.id = before.id;
        changes.push({ before, after });
        existing.push(after);
        continue;
      }
      const coverage = coverageFor(issue, missing, origin.id);
      if (coverage) excerpt.coverage = coverage;
      for (const { source } of candidates) {
        const rows = holds.get(source.id) ?? [];
        rows.push(retain?.some(s => s.source.id === source.id) ? { ...excerpt, preserve: true } : excerpt);
        holds.set(source.id, rows);
      }
    }
    // A process exit after this response cannot turn the previous wording
    // back into an implicit, text-only instruction. No new job is created.
    const targets = new Map<string, { job: Job; group: Group }>();
    const reference = this.references(groups, holds);
    for (const before of groups) {
      const jobs = before.jobs.map(job => {
        const additions = holds.get(job.source.id);
        if (!additions) return job;
        const unresolved = [...job.unresolved ?? []];
        for (const a of additions) {
          const i = unresolved.findIndex(b => sameChoice(a, b));
          if (i < 0) unresolved.push(a);
          else if (a.preserve && !unresolved[i]!.preserve) unresolved[i] = { ...unresolved[i]!, preserve: true };
        }
        return unresolved.every((u, i) => u === job.unresolved?.[i]) ? job : change(job, origin.ts, { unresolved });
      });
      const group = jobs.some((j, i) => j !== before.jobs[i]) ? revise(before, jobs) : before;
      if (group !== before) {
        group.reference = [...group.reference ?? [], ...reference(before)];
        changes.push({ before, after: group });
      }
      for (const job of jobs) targets.set(job.source.id, { job, group });
    }
    book.save(changes, "resolved", owner);
    return targets;
  }

  private requireChoice(missing: MissingChoice[], groups: Group[], record = true, pending: MissingChoice[] = []): never {
    const { book } = this.context;
    const targets = this.protect([...missing, ...pending], groups, record);
    const current = new Map([...targets].flatMap(([id, { job }]) => this.eligible(job) ? [[id, job] as const] : []));
    const positions = workPositions(book.owned(this.context.owner), current, this.context.versions, this.context.authorized);
    // A large batch must still fit in the model's tool result. Keep every
    // decision and its complete offer, bounding only the sample of targets.
    const limit = Math.min(6, Math.floor(24 / missing.length));
    const choices = missing.map(({ index, part, candidates, canAdd, retain, cancelled, indirect, request }) => {
      const options = candidates.slice(0, limit).map(slot => {
        const { group, job } = targets.get(slot.source.id)!;
        this.admit(group);
        const places = positions.forSource(job.source);
        return { text: slot.text.slice(0, 96), source: job.source,
          introducedAt: (job.introduced ?? job.from).at, ...(places.length && { positions: places }) };
      });
      const required = retain?.map(s => targets.get(s.source.id)!.job.source) ?? [];
      if (cancelled) this.shownCancellations.add(cancelled.id);
      return { index, purpose: part.purpose, text: part.text.slice(0, 96), canAdd, indirect,
        ...((required.length || cancelled) && { create: this.offers.issue(part, required, cancelled) }),
        ...(request && { requestRequired: true as const }),
        ...(cancelled && { cancelled: true as const }),
        options, more: candidates.length - options.length };
    });
    throw new WorkChoiceRequired(structuredClone(choices));
  }

  private eligible = (job: Job) => !!job.body && available(job) && this.context.authorized(job);
  private canSettle = (job: Job) => live(job) && !job.processing && this.context.authorized(job);

  keep(input: Record<string, unknown>) {
    const { id, version, item, text, conditions, basis } = input;
    if (!isSource({ id, version }) || typeof item !== "string" ||
        (conditions !== undefined && (!Array.isArray(conditions) || conditions.length > 12)) ||
        Object.keys(input).some(k => !["id", "version", "op", "item", "text", "conditions", "basis"].includes(k))) throw stale();
    const job = this.groups().flatMap(g => g.jobs).find(j =>
      j.source.id === id && j.source.version === version && this.canSettle(j));
    if (!job?.body) throw stale();
    const { book, owner, versions } = this.context;
    const owned = book.owned(owner);
    const shared = sharedChoices(owned, new Map([[job.source.id, job]]), versions);
    const choices = shared.slot(job).unresolved?.filter(a => a.item === item && (text === undefined || a.text === text) &&
      (conditions === undefined || sameConditions(a, { conditions })));
    if (!choices || choices.length !== 1) throw stale();
    const choice = choices[0]!;
    if (choice.unassigned || basis !== undefined) {
      if (item === this.context.origin.id || typeof basis !== "string" || !basis.trim() ||
          basis.length > 500 || !this.context.raw.includes(basis)) throw stale();
    }
    const changes: Write[] = [];
    const removals = this.settlement(owned, shared.visible, a =>
      a.coverage?.id === choice.coverage?.id && sameChoice(a, choice))(changes);
    book.save([...changes, ...removals], "resolved", owner);
    for (const { after } of changes) this.admit(after);
    return choice.unassigned ? "已从" + materialQuote(job.body.text, 40) + "排除" +
      materialQuote(choice.conditions![0]!, 60) + "，尚未办理。" : "已放下这次未决改动，原事项保留，尚未办理。";
  }

  bind(rows: Part[], group: Group | undefined, use: "ask" | "amend" | "claim") {
    const { book, owner, raw, authorized, origin } = this.context;
    const eligible = this.eligible;
    const candidates = group ? [group] : this.groups();
    if (group && (!book.current(group) || !group.jobs.some(j => available(j) && authorized(j)))) throw stale();
    const jobs = candidates.flatMap(g => g.jobs.filter(eligible));
    const owned = book.owned(owner);
    const held = owned.flatMap(g => g.jobs.filter(j =>
      j.body && (j.state === "paused" || j.state === "taken" || j.processing) && authorized(j)).map(source));
    if (rows.some(part => held.some(j => j.purpose === part.purpose && j.text === part.text &&
        (!isSource(part.source) || part.source.id === j.source.id) &&
        (part.purpose === "life" || part.recipients?.some(key => j.recipients?.includes(key))))))
      throw new Error("这项工作已暂停、由本人接手或仍需核对，不能重复执行。");
    // A page boundary must not silently mean "new". Only scoped, open
    // entries are eligible, and a hidden target must be shown before use.
    const all = owned.filter(g => g.jobs.some(eligible));
    const current = new Map(all.flatMap(g => g.jobs.filter(eligible).map(j => [j.source.id, j] as const)));
    const shared = sharedChoices(owned, current, this.context.versions);
    const active = [...current.values()].map(shared.slot);
    const positions = orderedChoices(active, workPositions(owned, current, this.context.versions, authorized));
    const cancelled = owned.flatMap(g => g.jobs.filter(j => j.body && j.state === "cancelled" && authorized(j)));
    const { bindings, missing, evidence } = associate(rows, jobs.map(shared.slot), raw, !!group, active, origin.id);
    checkAdditions(raw, rows, active, cancelled, this.shownCancellations,
      { bindings, missing, evidence, offered: positions.offered, offers: this.offers });
    // Validate all of a proposed edit before requiring explicit addresses.
    // An omitted source carries no permission to change anything. It must
    // still protect the same competing versions as a plan or a question.
    if (use === "amend") for (const [index, part] of rows.entries()) {
      if (part.source || missing.some(m => m.part === part)) continue;
      const exact = bindings.get(part);
      missing.push({ index, part, candidates: exact ? [exact] : [], canAdd: raw.includes(part.text) });
    }
    if (use !== "claim") positions.amendments(raw, rows, bindings, missing);
    for (const issue of missing) issue.shared ||= !positions.together(issue.candidates);
    const resolved = (a: Alternative) => {
      // A claim has no way to make a decision about retained conditions.
      if (a.conditionOnly && use === "claim") return false;
      const assignments = rows.filter(part => {
        if (!part.source || a.text !== part.text || !compatible(a, part)) return false;
        if (a.boundTo && bindings.get(part)?.source.id !== a.boundTo) return false;
        const excerpt = evidence.get(part);
        if (a.unassigned) return !!excerpt && sameChoice(a, excerpt);
        if (!excerpt) return !a.coverage && !part.resolves && a.item === origin.id;
        if (a.item === excerpt.item && a.coverage?.id !== excerpt.coverage?.id) return false;
        if (sameChoice(a, excerpt)) return true;
        return compatible(part, a) && part.resolves?.supersedes?.includes(a.item);
      });
      if (assignments.length > 1 && assignments.some(p => p.resolves)) {
        const scope = a.coverage;
        if (!scope?.repeated || assignments.some(p => !bindings.has(p) || evidence.get(p)?.coverage?.id !== scope.id))
          throw stale();
      }
      return assignments.length > 0;
    };

    // A current version identifies a candidate, not the owner's decision.
    // Do not consume, copy, or re-bind its old text while its alternative
    // remains unresolved, even if the old words also occur in today's input.
    const pending = pendingConflicts(rows, active, bindings, use === "amend" ? evidence : undefined, resolved, use !== "claim");
    // The old body cannot be executed if the owner supplied a different
    // one and the proposed edit stopped before saving (missing conditions
    // or an attempted edit inside a claim). Reuse a pending decision with
    // exactly this scope. No version is consumed and the caller can repair
    // the same proposal. Never import another job's body by mismatched id.
    const proposedEdits = (undecided?: ReadonlySet<number>) => {
      const holds: MissingChoice[] = [];
      for (const [index, part] of rows.entries()) {
        const saved = bindings.get(part);
        if (!saved || missing.some(m => m.part === part)) continue;
        const prior = evidence.get(part);
        if (prior && !(undecided?.has(index) && prior.item === origin.id && prior.boundTo === saved.source.id &&
            !prior.conditions && part.conditions?.length)) continue;
        const conditionOnly = saved.text === part.text;
        if (conditionOnly ? !undecided?.has(index) :
            !raw.includes(part.text) || active.some(s => s.text === part.text && compatible(s, part))) continue;
        holds.push({ index, part, candidates: [saved], canAdd: false, shared: true, boundTo: saved.source.id,
          ...(conditionOnly && { conditionOnly: true }) });
      }
      return holds;
    };
    const unassigned = pending.flatMap(({ part, index }) => {
      if (!part.unassigned) return [];
      const slot = bindings.get(rows[index]!);
      return [{ index, source: slot?.source, item: part.item, conditions: part.conditions }];
    });
    if (unassigned.length) throw new ChoiceRequired("补充条件的归属还未核对，尚未办理。", {
      code: "work_assignment_required", parts: structuredClone(unassigned),
      instruction: "请核对对应事项的 unresolved。本人已明确该条件属于此项，用 update_work 的 resolves 填 item 和本轮本人原话 basis。已明确不适用，此项用 control_work.keep 指定 item 和 basis。没有依据时，保留其他已知信息，只问该条件是否适用。不能照办之前的时间。",
    }, true);
    if (pending.length) this.requireChoice(pending, all, false);
    if (missing.length) this.requireChoice(missing, all, true, proposedEdits());
    const selected = new Map<Part, { job: Job; group: Group }>();
    for (const [part, saved] of bindings) {
      const job = jobs.find(j => j.source === saved.source)!;
      selected.set(part, { job, group: candidates.find(g => g.jobs.includes(job))! });
    }
    const deferEdits = (undecided?: ReadonlySet<number>) => {
      const holds = proposedEdits(undecided);
      if (holds.length) this.protect(holds, all);
    };
    // A successful edit replaces its own job in the write set. Restrict
    // only the secondary cleanup of unselected copies, never preflight.
    const partial = partialCoverage(raw, origin.id, bindings, evidence);
    const settle = this.settlement(owned, shared.visible, a => !(a.coverage && partial.has(a.coverage.id)) && resolved(a));
    return { selected, evidence, deferEdits, settle };
  }

  // Settle every copy of this particular choice with the actual edit or
  // reservation. Mere preflight, discussion and failed plans cannot do so.
  private settlement(all: Group[], shared: Set<Group>, resolved: (a: Alternative) => boolean) {
    const { origin } = this.context;
    // Pause and takeover prohibit execution. They must not hold a second
    // copy of a decision that could be replayed after resume.
    const related = all.filter(g => g.jobs.some(j => this.canSettle(j) && j.unresolved?.some(resolved)));
    const settle = (changes: Write[]) => {
      for (const before of related) {
        const edit = changes.find(w => w.before === before);
        const group = edit?.after ?? before;
        const jobs = group.jobs.map(job => {
          if (!job.unresolved?.some(resolved) || !this.canSettle(job)) return job;
          const remaining = job.unresolved.filter(a => !resolved(a));
          return change(job, origin.ts, { unresolved: remaining.length ? remaining : undefined });
        });
        if (!jobs.some((j, i) => group.jobs[i] !== j)) continue;
        if (edit) edit.after = revise(group, jobs);
        else changes.push({ before, after: revise(before, jobs) });
      }
      return [...shared].filter(g => resolved(g.shared!.excerpt)).map(before => ({ before }));
    };
    return settle;
  }
}

export type WorkBinding = ReturnType<WorkChoices["bind"]>;
