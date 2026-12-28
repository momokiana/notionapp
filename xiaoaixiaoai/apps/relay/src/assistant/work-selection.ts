import { randomUUID } from "node:crypto";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { checkBody } from "./draft-controls.ts";
import type { DraftBoundaries, DraftScope } from "./draft-instruction.ts";
import type { DraftContent, SourceChoice } from "./personal-proposal.ts";
import { checkCurrentTime, type AppointmentSlot } from "./personal-schedule.ts";
import { checkResume, checkSchedule, initialSchedule } from "./work-schedule.ts";
import { change, revise, type Group, type Job, type WorkBook } from "./work-book.ts";
import type { WorkBinding, WorkChoices } from "./work-choices.ts";
import { createJob } from "./work-details.ts";
import { lifeReceipts } from "./work-history.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { checkRepeated, stale, validateSpans, type Citation, type Part, type Purpose } from "./work-sources.ts";

type Claim = { part: Part; slot?: AppointmentSlot; timing?: ReturnType<typeof checkSchedule>;
  group?: Group; job?: Job; done?: boolean; received?: boolean; scope?: DraftScope; created?: boolean };
type Input = {
  owner: string;
  origin: AssistantItem;
  raw: string;
  versions: ReadonlyMap<string, number>;
  book: WorkBook;
  now: () => number;
  authorized: (job: Job) => boolean;
  reserved: Part[];
  drafts: DraftBoundaries;
  cited: Citation[];
  group?: Group;
  choices: WorkChoices;
};

/** Bind all sources before any write. A durable reservation closes the crash
 * window between applying a business operation and receiving its receipt.
 * An abandoned reservation never becomes a runnable source on restart. */
export function selectWork(input: Input) {
  const { owner, origin, raw, versions, book, choices, reserved, authorized } = input;
  const claims: Claim[] = [];
  const edits: Part[] = [];
  const conditions: Citation[] = [];
  const operation = randomUUID();
  let binding: WorkBinding | undefined, started = false;
  let draftReview = "";
  const save = (changes: { before?: Group; after: Group }[], removals?: { before: Group }[]) => {
    // Only a new reservation depends on the full read set. A receipt or
    // release must still be saved if another, unrelated list changed.
    if (removals) book.save([...changes, ...removals], "resolved", started ? undefined : owner);
    else book.save(changes);
    for (const { before, after } of changes) {
      choices.advance(before, after);
      for (const c of claims) if (c.group === before || c.group === after) {
        c.group = after;
        c.job = after.jobs.find(j => j.source.id === c.job?.source.id);
      }
    }
  };
  const claim = (purpose: Purpose, text: string, recipient?: string, source?: SourceChoice, slot?: AppointmentSlot, scope?: DraftScope) => {
    if (binding) throw stale();
    checkBody(text, purpose === "instruction" ? 2000 : purpose === "life" ? 500 : 4000);
    if (purpose === "life" ? !!recipient : !recipient || !versions.has(recipient)) throw stale();
    const part: Part = { purpose, text, recipients: recipient ? [recipient] : undefined, source };
    const row: Claim = { part, slot, scope };
    if (slot?.resume) conditions.push({ purpose: "life", text: slot.resume });
    for (const ref of slot?.basis ?? []) if (ref.item === undefined)
      conditions.push({ purpose: "life", text: ref.authored });
    claims.push(row);
    return (id: string) => {
      if (!started || row.received || !row.group || !row.job || !id) throw stale();
      // The business operation has already succeeded. Never turn a failed
      // receipt write back into an ordinary retry.
      row.received = true;
      reserved.push(part);
      const group = book.latest(row.group);
      const job = group?.jobs.find(j => j.source.id === row.job!.source.id && j.processing === operation);
      if (!group || !job) throw stale();
      const rest = claims.filter(c => c !== row && !c.done && c.job === row.job);
      const grants = recipient ? job.grants.filter(([key]) => key === recipient) : [];
      const receipts = [...job.receipts ?? [], { id, grants, ...(!recipient && { item: origin.id }) }];
      const remaining = rest.flatMap(c => c.part.recipients ?? []);
      const update = change(job, input.now(), rest.length
        ? { receipts, body: { ...job.body!, recipients: remaining },
          grants: job.grants.filter(([key]) => remaining.includes(key)) }
        : { receipts, state: "completed", processing: undefined, grants });
      save([{ before: group, after: revise(group, group.jobs.map(j => j === job ? update : j)) }]);
      row.done = true;
    };
  };
  const claimDraft = ({ message, instruction, source, apart, resume }: DraftContent, recipient: string) =>
    message ? claim("message", message, recipient, source) :
      instruction ? claim("instruction", instruction, recipient, source, undefined, { apart, resume }) : undefined;
  // An existing appointment already has its own identity and version. Its
  // replacement wording participates in the private/work span fence, but a
  // failed edit must never become a new, retryable job.
  const quoteLife = (text: string) => {
    if (binding) throw stale();
    checkBody(text, 500);
    if (!raw.includes(text)) throw new Error("请使用本人本轮提供的事项原文。");
    edits.push({ purpose: "life", text });
  };
  // Keep notification criteria apart from both outgoing and personal spans.
  const quoteCondition = (text: string) => {
    if (binding) throw stale();
    checkBody(text, 1000);
    if (!raw.includes(text)) throw new Error("report.condition 只能使用本人本轮对这项通知的连续原话。");
    conditions.push({ purpose: "notification", text });
    return { item: origin.id, text };
  };
  const verifySources = (otherCitations?: Citation[]) => {
    const pending = claims.filter(c => !c.done);
    const parts = pending.map(c => c.part);
    const current = pending.map(c => ({ purpose: c.part.purpose, text: c.scope?.resume ?? c.part.text }));
    const context = [...input.cited, ...reserved, ...(otherCitations ?? []), ...(started ? [] : [...edits, ...conditions])];
    const citations = [...context, ...current].filter(p => raw.includes(p.text));
    validateSpans(raw, citations);
    // The full batch was authorized together. A shared excerpt may legitimately
    // drive a reminder and a todo, or two distinct recipients in that batch.
    const earlier = reserved.filter(r => !claims.some(c => c.part === r) && !edits.includes(r));
    checkRepeated(parts, earlier);
    if (!started) {
      // A current owner excerpt, separated from the private citations
      // above, is enough to retire a pending approval. Do not let an
      // incomplete proposal create a resumable alternative in bind().
      if (otherCitations && claims.every(({part, scope}) => part.purpose === "instruction" &&
          !part.source && !scope?.resume && raw.includes(part.text))) return;
      draftReview = input.drafts.check(claims, context);
      // New rows have no old group to compare. Recheck their conflict
      // witnesses too, in case the owner cancelled a job after preflight.
      const next = choices.bind(parts, input.group, "claim");
      // An execution consumes a version. It cannot edit that version's
      // body, even when the owner just repeated the new wording or both
      // source versions are current. Amend first, then use its receipt.
      const unsettled = parts.flatMap((part, index) => {
        const evidence = next.evidence.get(part);
        const prior = next.selected.get(part)?.job;
        return (prior && prior.body!.text !== part.text) || (evidence && evidence.item !== origin.id)
          ? [{ index, item: evidence?.item, text: part.text.slice(0, 96),
            ...(prior && { source: prior.source, current: prior.body!.text.slice(0, 96) }) }] : [];
      });
      if (unsettled.length) {
        next.deferEdits();
        throw new ChoiceRequired("旧委托的改动还没有核对，尚未办理。", {
          code: "work_amendment_required", parts: unsettled,
          instruction: "请先核对当前正文和 source 是否配错。办已有事项用它自己的最新版本，不得改写其他事项。确需改口先用 update_work 指定原项 source 和本次 conditions，无新条件填 []，再按返回的新版本办理。需要原话或原序用 search_work 查证。",
        }, true);
      }
      return { next, peers: citations.map(c => c.text) };
    }
  };
  // A proposed correction can invalidate a pending confirmation before
  // its sibling operations are ready. Do not bind or reserve any job
  // here. The full proposal still needs its own joint verification.
  const checkSources = (otherCitations: Citation[]) => {
    if (started || binding) throw stale();
    verifySources(otherCitations);
  };
  const check = () => {
    const verified = verifySources();
    if (verified) {
      const { next, peers } = verified;
      for (const c of claims) {
        const selected = next.selected.get(c.part);
        if (binding && c.job !== selected?.job) throw stale();
        if (!selected && c.slot?.resume !== undefined) checkResume(raw, c.slot.resume);
        if (selected && c.part.purpose === "life")
          c.timing = checkSchedule(selected.job, c.part.source, c.slot, origin, raw, peers);
        else if (c.slot?.basis) checkCurrentTime(c.slot, text => {
          checkBody(text, 500);
          if (!raw.includes(text)) throw new Error("时间依据需要本轮本人提供的原话。");
        });
        if (selected) Object.assign(c, selected);
      }
      binding = next;
    }
    for (const c of claims) if (!c.done && c.group &&
      (!c.job || !book.current(c.group) || !c.group.jobs.includes(c.job) || !authorized(c.job))) throw stale();
  };
  const begin = () => {
    if (started) throw stale();
    check();
    const changes: { before?: Group; after: Group }[] = [];
    for (const before of new Set(claims.map(c => c.group))) {
      // Reserving a selected action owns its body, never other clauses in
      // the turn. The business receipt records what actually took effect.
      const jobs = (before?.jobs ?? []).map(job => {
        const selected = claims.filter(c => c.job === job);
        if (!selected.length) return job;
        const recipients = selected.flatMap(c => c.part.recipients ?? []);
        const body = job.body!;
        return change(job, origin.ts, {
          ...selected[0]?.timing,
          processing: operation, body: recipients.length ? { ...body, recipients } : body,
          grants: job.grants.filter(([key]) => recipients.includes(key)),
        });
      });
      if (!before) for (const c of claims.filter(c => !c.group)) {
        const job = { ...createJob(origin, versions, c.part, undefined, binding!.evidence.get(c.part)), processing: operation };
        initialSchedule(job, c.slot, origin, raw);
        if (!authorized(job)) throw stale();
        c.job = job;
        c.created = true;
        jobs.push(job);
      }
      validateSpans(raw, jobs.flatMap(j => j.state === "open" && j.body && authorized(j) &&
        raw.includes(j.body.text) ? [j.body] : []));
      const after = before ? revise(before, jobs) :
        { id: randomUUID(), revision: randomUUID(), owner, origin: origin.id, jobs };
      changes.push({ before, after });
    }
    save(changes, binding!.settle(changes));
    reserved.push(...edits);
    input.cited.push(...conditions);
    started = true;
  };

  const finish = (complete: boolean, _completed: string[], uncertain = false, withheld?: string) => {
    if (!started) return;
    const changes: { before: Group; after: Group }[] = [];
    const removals: { before: Group }[] = [];
    for (const selected of new Set(claims.flatMap(c => c.group && !c.done ? [c.group] : []))) {
      // A concurrent control or grant change may replace one job while
      // siblings still carry this reservation. Release just our own jobs.
      const before = book.latest(selected);
      if (!before?.jobs.some(j => j.processing === operation)) continue;
      const jobs = before.jobs.map(j => {
        if (j.processing !== operation) return j;
        // A writer's refusal isn't a failed transport. Do not invent a
        // retryable request. Keep existing work, paused at its own version.
        const rejected = withheld && claims.find(c => !c.done && c.part.purpose === "instruction" &&
          c.part.recipients?.includes(withheld) && c.job?.source.id === j.source.id);
        if (rejected) {
          reserved.push(rejected.part);
          return rejected.created ? undefined : change(j, input.now(), { processing: undefined, state: "paused" });
        }
        // Only a known failure is immediately eligible for an explicit retry.
        // Uncertain outcomes require a new manual decision and fresh version.
        const verify = complete || uncertain || claims.some(c =>
          c.received && !c.done && c.job?.source.id === j.source.id);
        return change(j, input.now(), {
          processing: undefined, state: verify ? "taken" : "open", verify: verify || undefined,
          conditions: [...j.conditions, { item: origin.id, at: origin.ts, authored: "", need: "retry" }],
        });
      }).filter(j => j !== undefined);
      if (jobs.length) changes.push({ before, after: revise(before, jobs) });
      else removals.push({ before });
    }
    save(changes, removals.length ? removals : undefined);
  };
  const savedLife = (id: string, text: string) => lifeReceipts(book.owned(owner)).get(id)
    ?.find(job => job.body?.text.trim() === text);
  return { claim, claimDraft, quoteLife, quoteCondition, savedLife, checkSources, check, begin, finish,
    get draftReview() { return draftReview; } };
}
