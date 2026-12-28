import { randomUUID } from "node:crypto";
import type { AssistantItem, AssistantWorkCommand } from "@xiaoaixiaoai/protocol";
import {
  available, change, live, matches, revise, sameDirectory, source, WorkBook,
  type Group, type Job, type Ports,
} from "./work-book.ts";
import { annotate, createJob, keepUnassigned, originalLists, project } from "./work-details.ts";
import { activeConditions, reviewConditions } from "./work-citations.ts";
import { amendmentHint, bindSchedule, priorSchedule } from "./work-schedule.ts";
import { changeAt, pendingChanges, pendingTime, type Original } from "./work-time-amendments.ts";
import type { AppointmentScope } from "./appointment-scope.ts";
import { attachQuestion, requestedField, type Need, type Question, type QuestionTerms } from "./work-question.ts";
import { materialQuote } from "./tool-material.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { WorkChoices } from "./work-choices.ts";
import { sharedChoices } from "./work-holds.ts";
import { lifeReceipts } from "./work-history.ts";
import { recordWithdrawals } from "./retired-conditions.ts";
import { workInventory, workMaterials } from "./work-inventory.ts";
import { selectWork } from "./work-selection.ts";
import { DraftBoundaries } from "./draft-instruction.ts";
import { checkParts, checkRepeated, isSource, stale, validateSpans, type Citation, type Part } from "./work-sources.ts";

type Activity = {
  reads: string[];
  immediate: string[];
  cards?: string[];
  appointments?: string[];
  reviewed?: Array<{ agent: string; session?: string; event?: string }>;
  outcome: "no_commit" | "check_records" | "interrupted" | "clarification";
};
export type Clarification = { focus?: unknown; parts?: unknown; continuation?: unknown; mode?: unknown; source?: unknown; need?: unknown };
const pageSize = 12;
const appointmentIndex = "assistantAppointmentReferences";
type AppointmentReference = { owner: string; item: string; targets: string[] };

export class WorkContext {
  private readonly p: Ports;
  private readonly book: WorkBook;
  private appointments: AppointmentReference[];
  private readonly recent = new Map<string, {
    origin: AssistantItem;
    activity: Activity;
    selected?: { origin: AssistantItem; targets: Set<string>; appointmentVersions?: ReadonlyMap<string, number> };
  }>();

  constructor(p: Ports) {
    this.p = p;
    this.book = new WorkBook(p);
    this.appointments = p.store.getSetting<AppointmentReference[]>(appointmentIndex) ?? [];
  }

  // Only the last set of appointments actually presented to this owner.
  // No private bodies, grants or executable references persist here. The
  // index can require a new read after restart, never satisfy one or
  // establish that a later question is about one of these identities.
  private rememberAppointments(owner?: string, item?: string, targets?: string[]) {
    if (!owner && !this.appointments.length) return;
    const items = new Set(this.p.items().map(i => i.id));
    const keep = owner ? this.appointments.filter(a => a.owner !== owner && items.has(a.item)) : [];
    if (owner && item && targets?.length && items.has(item))
      keep.push({ owner, item, targets: [...new Set(targets)] });
    this.p.store.putSetting(appointmentIndex, keep);
    this.appointments = keep;
  }

  expire(clear = false) {
    this.book.refresh(clear);
    if (clear) this.rememberAppointments();
    for (const [key, last] of this.recent) {
      if (clear || !this.p.current(last.origin)) this.recent.delete(key);
      else if (last.selected && !this.p.current(last.selected.origin)) delete last.selected;
    }
  }

  list(owner: string) { return this.book.list(owner); }

  control(owner: string, command: AssistantWorkCommand) {
    this.book.control(owner, command);
  }

  open(owner: string, origin: AssistantItem, raw: string, versions: ReadonlyMap<string, number>) {
    this.expire();
    const { p, book } = this;
    const reserved: Part[] = [];
    const drafts = new DraftBoundaries(raw);
    // An updated condition is still private in the next tool call. Its
    // subject is not consumed until a business operation actually succeeds.
    const cited: Citation[] = [];
    // Once a multi-subject change is saved, a later question in this turn
    // must not reinterpret the same words, even after a sibling finishes.
    let mixedAmendment = false;
    const immediate: string[] = [];
    const authorized = (job: Job) => matches(job.grants, versions) && p.current(origin, job.grants.map(([key]) => key));
    const ready = (g: Group) => g.jobs.filter(j => available(j) && authorized(j));
    const choices = new WorkChoices({ book, owner, origin, raw, authorized, versions });
    // A version may refer to a partly attributed amendment. Only reading
    // that owner's exact turn admits the missing evidence, for this version
    // in this model turn. Never retain the raw conversation in the job.
    const reviewed = new WeakSet<Job>();
    const search = (args: { query?: unknown; offset?: unknown } = {}, admit = true) => {
      const { query = "", offset = 0 } = args;
      if (typeof query !== "string" || query.length > 500 || typeof offset !== "number" ||
          !Number.isSafeInteger(offset) || offset < 0) throw stale();
      if (!p.current(origin, [])) throw stale();
      book.refresh();
      const owned = book.owned(owner);
      const active = owned.filter(group => group.shared || group.jobs.some(j => live(j) && authorized(j)));
      const current = new Map(active.flatMap(g => g.jobs.filter(j => live(j) && authorized(j))
        .map(j => [j.source.id, j] as const)));
      let items = p.items();
      if (query && [...current.values()].some(j => pendingChanges(j).some(c => c.item === query))) {
        // A history clear can outrun a cached projection. For an explicit
        // amendment lookup intersect the same bounded transcript window.
        // A current owner utterance can still be awaiting publication.
        const stored = new Map(p.store.listAssistantItems<AssistantItem>(items.length).map(i => [i.id, i]));
        items = items.filter(i => {
          const row = stored.get(i.id);
          return i === origin || (row?.ts === i.ts && row.role === i.role && row.text === i.text);
        });
      }
      const context = p.current(origin) ? { query, items } : undefined;
      const lists = originalLists(owned, current, authorized);
      const holds = sharedChoices(owned, current, versions);
      const results = active.flatMap(group => {
        const shared = holds.describe(group);
        if (group.shared && !shared) return [];
        const row = { ...project(group, versions, current, lists, context), ...(shared && { shared }) };
        return !query || shared?.text.includes(query) || shared?.authored?.includes(query) || shared?.item === query ||
          shared?.conditions?.some(c => c.includes(query)) || holds.related(group, query) ||
          row.parts.some(part => part.text.includes(query) || part.unresolved?.some(a => a.text.includes(query)) ||
            part.unresolved?.some(a => a.item === query || a.conditions?.some(c => c.includes(query))) ||
            part.conditions.some(c => c.authored.includes(query))) ||
          row.questions.some(q => q.authored.includes(query)) || row.unassigned?.some(n => n.item === query) ||
          row.order?.options.some(v => v.includes(query)) ||
          row.reference?.some(n => n.authored.includes(query) || n.order?.options.some(v => v.includes(query)))
          ? [{ group, row }] : [];
      });
      const end = Math.max(0, results.length - offset);
      const page = results.slice(Math.max(0, end - pageSize), end);
      // Only attest to observations that fit in the model's tool result.
      const complete = admit && query && JSON.stringify(page.map(p => p.row)).length <= 32_000;
      return page.map(({ group, row }) => {
        if (admit && !group.shared) choices.admit(group);
        if (complete) for (const part of row.parts) if ((part.priorSchedule ?? part.timeReview)?.changedIn === query) {
          const job = current.get(part.source.id)!;
          if (pendingChanges(job).every(c => row.unassigned?.some(n => n.item === c.item))) reviewed.add(job);
        }
        return structuredClone(row);
      });
    };
    const amendments = (job: Job, use: "display" | "bind"): Original[] | undefined => {
      const pending = pendingChanges(job);
      if (!pending.length) return;
      if (use === "bind") {
        if (pending.every(n => n.item === origin.id)) return [{ item: origin.id, at: origin.ts, authored: raw }];
        if (!reviewed.has(job)) return;
      }
      const query = pendingTime(job)?.changedIn;
      if (!query) return;
      // Revalidate transcript, directory and scope immediately before use.
      const row = search({ query }, false).find(r => r.parts.some(part =>
        part.source.id === job.source.id && part.source.version === job.source.version));
      if (!row) return;
      const originals: Original[] = [];
      for (const change of pending) {
        const ref = row.unassigned?.find(n => n.item === change.item);
        const original = ref && row.questions.find(n => n.item === ref.item && n.at === ref.at && n.amendment);
        if (!original || (change.item === job.from.item && original.at !== job.from.at)) return;
        originals.push(original);
      }
      return originals;
    };
    const inventory = (args: Record<string, unknown>) => workInventory(args, raw, () => {
      if (!p.current(origin, [])) throw stale();
      book.refresh();
      return book.owned(owner).flatMap(g => g.jobs.filter(job => live(job) && authorized(job)));
    }, args.inventory === undefined ? undefined : job => amendments(job, "display"));
    const lookup = (args: Record<string, unknown>, admit = true) => {
      // A history query cannot admit a source, expand the pending work
      // page or review a prior amendment for schedule changes.
      if (args.history !== undefined) {
        if (args.history !== "retired" || !p.current(origin, [])) throw stale();
        book.refresh();
      }
      const work = args.history === "retired" ? [] : search(args, admit);
      const material = workMaterials({
        owner, raw, jobs: () => book.owned(owner).flatMap(g => g.jobs), items: p.items,
        allowed: grants => matches(grants, versions) && p.current(origin, grants.map(([key]) => key)),
      }, work.flatMap(group => group.parts.map(part => part.source)), args.query, args.offset, args.history);
      return { work, material };
    };
    // Historical receipts are read-only. Looking up an execution must
    // never admit a work group or change the set of claimable sources.
    const savedLife = () => {
      if (!p.current(origin, [])) throw stale();
      return lifeReceipts(book.owned(owner));
    };
    const visible = search();
    const control = (input: unknown) => {
      if (input && typeof input === "object" && "op" in input && input.op === "keep")
        return choices.keep(input as Record<string, unknown>);
      const cmd = input as AssistantWorkCommand;
      if (!cmd || !choices.groups().some(g => g.jobs.some(j => j.source.id === cmd.id &&
          j.source.version === cmd.version && authorized(j)))) throw stale();
      const { job, after } = book.control(owner, cmd, false);
      choices.admit(after);
      return "委托" + materialQuote(job.body?.text ?? "这项工作") +
        { pause: "已暂停", resume: "已恢复，尚未执行", takeover: "已交由你接手", cancel: "已取消" }[cmd.op] +
        (job.verify ? "。之前的办理结果仍需核实。" : "。");
    };
    const dismiss = (id: unknown, ref?: unknown) => {
      if (!p.current(origin) || !sameDirectory([...versions], book.refresh())) throw stale();
      const before = choices.get(id);
      // Advance aliases are for a plan's own receipts only. A group that
      // just lost a member cannot turn an old dismissal into a new one.
      if (before.revision !== id) throw stale();
      const active = before.jobs.filter(j => live(j) && authorized(j));
      if (!active.length) throw stale();
      if (ref === undefined && before.jobs.length > 1)
        throw new ChoiceRequired("还没有放下任何委托，请逐项核对。", {
          code: "work_dismissal_required", target: before.revision,
          instruction: "请核对本人原话和当前待补充事项，按要放下的每一项提供 source，多项用数组。不能用组编号代替逐项选择。",
          options: active.map(j => ({ source: j.source, state: j.state, text: j.body?.text.slice(0, 96) })),
        });
      const refs = ref === undefined ? [active[0]!.source] : Array.isArray(ref) ? ref : [ref];
      if (!refs.length || refs.length > 16 || !refs.every(isSource)) throw stale();
      const selected = active.filter(j => refs.some(r => j.source.id === r.id && j.source.version === r.version));
      if (selected.length !== refs.length) throw stale();
      const jobs = before.jobs.map(j => !selected.includes(j) ? j :
        change(j, p.now(), { state: "cancelled", processing: undefined, unresolved: undefined }));
      book.save([{ before, after: revise(before, jobs) }], "dismissed");
      const names = selected.slice(0, 3).map(j => materialQuote(j.body?.text ?? "待核对的事项", 40));
      const detail = "已放下委托" + names.join("、") + (selected.length > 3 ? "等 " + selected.length + " 项" : "") + "。";
      return { detail, dismissed: selected.map(j => j.source.id) };
    };
    const persist = (checked: Part[], appointments?: AppointmentScope, asking?: {
      group?: Group; need?: Need; question: Question; subjects: Part[]; focus?: unknown;
    }) => {
      const { group, need, question, subjects = checked, focus } = asking ?? {};
      if (!p.current(origin) || !sameDirectory([...versions], book.refresh())) throw stale();
      // One item addresses one display. A retry may not silently put a
      // second set of labels under a question the owner already saw.
      if (question?.order && book.owned(owner).some(g => g.order?.item === origin.id ||
          g.jobs.some(j => j.question?.item === origin.id))) throw stale();
      const quotes = [...checked.filter(p => raw.includes(p.text)),
        ...(question?.assignment ? [{ purpose: "life" as const, text: question.assignment }] : []),
        ...checked.flatMap(p => p.resolves?.basis ? [{ ...p, text: p.resolves.basis }] : []),
        ...checked.flatMap(p => p.conditions?.map(text => ({ ...p, text })) ?? []),
        ...checked.flatMap(p => p.retireConditions?.filter(r => raw.includes(r.basis)).map(r => ({ ...p, text: r.basis })) ?? [])];
      validateSpans(raw, [...reserved.filter(p => raw.includes(p.text)), ...cited, ...quotes]);
      checkRepeated(checked, reserved);
      const binding = choices.bind(checked, group, question ? "ask" : "amend");
      for (const part of checked) if (part.purpose === "life" && !binding.selected.has(part))
        appointments?.create("pending", part);
      const topic = group && ready(group).some(j => !j.body) ? group : undefined;
      const grouped = new Map<Group | undefined, Part[]>();
      for (const part of checked) {
        const before = binding.selected.get(part)?.group ?? topic;
        const rows = grouped.get(before) ?? [];
        rows.push(part);
        grouped.set(before, rows);
      }
      if (!checked.length) grouped.set(group, []);
      // A quote from another job can occur in the same clause, including a
      // paused job or a job outside this page. It is not a condition here.
      const owned = book.owned(owner);
      const mentioned = owned.flatMap(g => g.jobs.flatMap(j =>
        live(j) && j.body && raw.includes(j.body.text) && authorized(j) ? [{ g, j }] : []));
      // The model may amend a single group while the same clause also
      // refers to a job in another group by pronoun or ordinal.
      const sole = checked.length === 1 ? binding.selected.get(checked[0]!)?.job : undefined;
      const explicit = mixedAmendment || (!question && (checked.length > 1 ||
        owned.some(g => g.jobs.some(j => live(j) && j !== sole))));
      // The first new job may be only the first tool call of an
      // enumeration. Do not give it the rest of the owner's sentence.
      const requireConditions = explicit || (!question && !sole);
      // A selected job identifies the subject, not which words of a
      // multi-item message belong to it. An omitted field and an explicit
      // "no new conditions" are different decisions. Ask before minting
      // versions, including when the owner uses only an ordinal.
      const missing = checked.flatMap((part, index) => {
        const prior = binding.selected.get(part)?.job;
        if (part.purpose !== "life" || !prior || part.conditions || binding.evidence.get(part)?.conditions ||
          prior.conditions.some(c => c.item === origin.id && !c.scope) || raw.trim() === part.text.trim()) return [];
        // A named subject does not assign the rest of this turn to it.
        // An update must state which words to keep, even for a single job.
        const named = raw.includes(part.text);
        const needsReview = named && activeConditions(prior).length > 0;
        const ambiguous = !question || need === "defer" && (requireConditions || !named ||
          owned.some(g => g.jobs.some(j => live(j) && j !== prior)));
        return needsReview || ambiguous ? [{ index, source: prior.source }] : [];
      });
      if (missing.length) {
        binding.deferEdits(new Set(missing.map(n => n.index)));
        throw new ChoiceRequired("还未核对各项条件，原委托没有变动。", {
          code: "work_conditions_required", parts: missing,
          instruction: "请按本人原话逐项核对并用相同 source 重提。把本轮给该项的时间和限制逐字放进 conditions。没有新增条件才填空数组。已有条件时一并用 retireConditions 指定被取代的原话，全部保留填 []。已给过的不用追问。若无法判断归属，请只问缺少的信息。",
        }, true);
      }
      const { issues, revised } = reviewConditions(checked, binding.selected, binding.evidence, origin.id, raw);
      if (issues.length) {
        binding.deferEdits(new Set(issues.map(n => n.index)));
        throw new ChoiceRequired("原有条件还没有核对，这次更新尚未保存。", {
          code: "work_condition_revision_required", parts: structuredClone(issues),
          instruction: "按本人原话核对每一项的旧条件与待定改动。原条件全保留就填 retireConditions: []。撤回或取代则在该数组中逐条复制旧 item、authored，并用 basis 摘录本轮改口依据。只撤回一句中的部分内容再用 remove。新条件逐条填入 conditions，无新增填 []。用同一 source 重提整批，不要重问已提供的信息。不全可 search_work 查证。",
        }, !issues.some(issue => issue.mismatch));
      }
      const touched = new Map<Part, string>();
      const changes = [...grouped].map(([before, rows]) => {
        const edits = new Map<Job, Part>();
        const replaced = new Map<Job, Job>();
        const added: Job[] = [], retired: string[] = [];
        for (const part of rows) {
          const old = binding.selected.get(part)?.job;
          const job = createJob(origin, versions, part, old, binding.evidence.get(part), revised.get(part));
          if (old) {
            if (replaced.has(old)) throw stale();
            replaced.set(old, job);
            if (old.body!.text !== part.text) retired.push(old.body!.text);
          } else added.push(job);
          edits.set(job, part);
          touched.set(part, job.source.id);
        }
        if (!before && !added.length) added.push(createJob(origin, versions));
        const jobs = [...(before?.jobs ?? []).map(j => {
          if (added.length && !j.body && available(j) && authorized(j))
            return change(j, p.now(), { state: "completed" });
          return replaced.get(j) ?? j;
        }), ...added];
        if (jobs.filter(live).length > 16 || ![...added, ...edits.keys()].every(authorized)) throw stale();
        const outside = [...reserved, ...checked.filter(p => !rows.includes(p)),
          ...mentioned.flatMap(({ g, j }) => g !== before || !available(j) ? [source(j)] : [])];
        const next = annotate(jobs, edits, raw, origin, versions, need, retired, outside,
          requireConditions || !!question?.assignment);
        for (const part of rows) if (part.purpose === "life") {
          const current = next.jobs.find(j => j.source.id === touched.get(part))!;
          const prior = binding.selected.get(part)?.job;
          const previous = prior?.body?.text;
          const peers = checked.filter(p => p !== part).flatMap(p => [p.text, ...p.conditions ?? []]);
          const incoming = previous && (previous !== part.text || part.retireConditions?.length) ? changeAt(current, previous, raw, origin.id,
            [...mentioned.map(m => m.j.body!.text), ...peers]) : undefined;
          try { bindSchedule(current, prior, part, origin, { raw, incoming, peers,
            reviewed: prior && part.schedule ? amendments(prior, "bind") : undefined }); }
          catch (error) {
            if (part.conditions?.length || (part.retireConditions?.length && !(prior && priorSchedule(prior))))
              binding.deferEdits(new Set([checked.indexOf(part)]));
            throw error;
          }
          recordWithdrawals(owner, prior, current, part, origin, p.items());
        }
        const after: Group = before ? revise(before, next.jobs, origin.id) :
          { id: randomUUID(), revision: randomUUID(), owner, origin: origin.id, jobs: next.jobs };
        if (next.supplements.length) after.supplements = [...after.supplements ?? [], ...next.supplements];
        if (!rows.length && !after.order?.addressed) delete after.order;
        return { before, after };
      });
      const removals = binding.settle(changes);
      const held = changes.filter(c => c.after.jobs.some(j => pendingTime(j)?.changedIn === origin.id));
      if ((requireConditions && !mixedAmendment) || held.length) {
        const updated = new Set(changes.map(c => c.before));
        const jobs = [...changes.flatMap(c => c.after.jobs), ...owned.filter(g => !updated.has(g)).flatMap(g => g.jobs)]
          .filter(live);
        if ((held.length || jobs.length > 1 || jobs[0]?.body?.text !== raw) && jobs.every(authorized))
          for (const { after } of held.length ? held : [changes[0]!])
            keepUnassigned(after, jobs, raw, origin, versions);
      }
      if (question) attachQuestion(question, need, subjects, origin, changes.map(c => c.after), ready, touched, versions, focus);
      const current = new Map(changes.flatMap(c => c.after.jobs.map(job => [job.source.id, job] as const)));
      const updates = checked.map(part => {
        const id = touched.get(part);
        const job = id === undefined ? undefined : current.get(id);
        if (!job?.body || !authorized(job)) throw stale();
        const prior = binding.selected.get(part)?.job.body?.text;
        const adopted = binding.evidence.get(part);
        return { source: { ...job.source }, text: job.body.text, created: !binding.selected.has(part),
          ...(priorSchedule(job) && { timeUnresolved: true }),
          ...(prior && prior !== job.body.text && { previous: prior }),
          ...(adopted?.unassigned && { adopted: adopted.conditions?.[0] }) };
      });
      book.save([...changes, ...removals], "resolved", owner);
      mixedAmendment = explicit;
      cited.push(...quotes);
      for (const { source } of updates) {
        const job = current.get(source.id)!;
        for (const c of job.conditions) if (c.item === origin.id && !c.scope && c.authored && raw.includes(c.authored))
          cited.push({ purpose: job.body!.purpose, text: c.authored });
      }
      for (const { after } of changes)
        if (after.jobs.some(j => updates.some(u => u.source.id === j.source.id))) choices.admit(after);
      return updates;
    };

    const ask = (input: Clarification, render: (parts: Part[], terms?: QuestionTerms) => Question,
      appointments?: AppointmentScope) => {
      const { continuation, mode } = input;
      if (input.source !== undefined || (mode !== undefined && mode !== "new" && mode !== "continue")) throw stale();
      const need = requestedField(input.need);
      const checked = checkParts(raw, input.parts, versions, drafts);
      // The grouping hint is not a decision about each member. In a
      // mixed turn only the individual source can preserve or replace a
      // previously introduced job.
      if (mode === "new" && (continuation !== undefined || checked.some(p => isSource(p.source)))) throw stale();
      const group = continuation === undefined ? undefined : choices.get(continuation);
      if (mode === "continue" && !group && !checked.some(p => isSource(p.source))) throw stale();
      const subjects = checked.length || !group ? checked : ready(group).flatMap(j => j.body ? [source(j)] : []);
      const terms = new Map<Part, string[]>();
      if (group && !checked.length) for (const part of subjects) {
        const job = ready(group).find(j => j.source === part.source);
        if (job?.body?.purpose === "life") terms.set(part, [
          ...activeConditions(job).map(c => c.authored),
          ...job.unresolved?.flatMap(a => a.unassigned ? a.conditions ?? [] : []) ?? [],
        ]);
      }
      const question = render(subjects, terms);
      const changes = persist(checked, appointments, { group, need, question, subjects, focus: input.focus });
      // A deferred question may name no subject at all. For private tasks
      // acknowledge the saved identities, especially the one just replaced.
      // Never turn outgoing message bodies into unsolicited voice previews.
      const additional = changes.filter((c, i) => c.created && checked[i]?.addition);
      if (need === "defer" && changes.length && checked.every(p => p.purpose === "life") &&
          (!input.focus || additional.length || changes.some(c => c.previous))) {
        const saved = changes.slice(0, 3).map(({ text, previous, created }, i) => {
          const part = checked[i]!;
          const detail = part.conditions?.slice(0, 3).map(c => materialQuote(c, 48)).join("、");
          return (previous ? materialQuote(previous, 40) + "改为" : created && part.addition ? "另记" : "") + materialQuote(text, 40) +
            (detail ? "（" + detail + "）" : part.retireConditions?.length ? "（已撤回指定条件）" : "");
        });
        return "待补的事记下了，" + saved.join("、") +
          (changes.length > 3 ? "等 " + changes.length + " 项" : "") + "。等你想好了再告诉我就好。";
      }
      return (additional.length ? "另记了 " + additional.length + " 项待补的事。" : "") + question.text;
    };

    const amend = (input: Record<string, unknown>, appointments?: AppointmentScope) => {
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).some(k => k !== "parts")) throw stale();
      const checked = checkParts(raw, input.parts, versions, drafts);
      if (!checked.length) throw new Error("请逐项指定新增或选择要更新的委托版本。");
      const changes = persist(checked, appointments);
      const receipts = changes.map(({ source, previous, text, adopted, created, timeUnresolved }, i) => {
        const title = materialQuote(text, 40);
        const conditions = adopted ? [adopted, ...checked[i]!.conditions ?? []] : checked[i]!.conditions;
        const changed = checked[i]!.retireConditions?.length;
        const detail = changed ? (previous ? materialQuote(previous, 40) + "改为" : "") + title +
          (conditions?.length ? "，已撤回指定旧条件，新条件为" + conditions.map(c => materialQuote(c, 64)).join("、")
            : "，已撤回指定条件")
          : previous ? materialQuote(previous, 40) + "改为" + title
          : conditions?.length ? title + "补充了" + conditions.map(c => materialQuote(c, 64)).join("、") : title;
        const effect = created ? checked[i]!.addition ? "另记了一项待补委托" : "已新增待补委托" : "委托内容已更新";
        return { work: source.id, note: effect + "，" + detail + "。" +
          (timeUnresolved ? "原时刻仍有记录，未套用到新事项。" : "") };
      });
      return { detail: receipts.map(r => r.note).join("\n"), changes, receipts,
        ...(changes.some(c => c.timeUnresolved) && { instruction: "改名已保存，原时刻尚未沿用。本轮明确给出的时间可用新 source 更新，新增时间填入 conditions，撤换旧时间用 retireConditions，schedule 写新值及依据。" + amendmentHint + "只记不办时不要安排提醒。" }) };
    };

    const select = (continuation?: unknown) => selectWork({
      owner, origin, raw, versions, book, now: p.now, reserved, cited, authorized, choices, drafts,
      group: continuation === undefined ? undefined : choices.get(continuation),
    });
    const last = this.recent.get(owner);
    const previous = last?.activity;
    const prior = this.appointments.find(a => a.owner === owner && p.items().some(i => i.id === a.item));
    const addressed = new Set(prior?.targets);
    // Preserve the exact versions behind an exchange through discussion.
    // This is only a reference: it never chooses a target or grants access.
    const referenced = (target: string, expectedOrigin?: string, appointmentVersion?: number) => {
      const selected = last?.selected;
      if (!selected?.targets.has(target) || !p.current(selected.origin)) return;
      // A draft has a new target for each version. A private appointment
      // keeps the same id through renaming, rescheduling and pause/resume.
      if (appointmentVersion !== undefined && selected.appointmentVersions?.get(target) !== appointmentVersion) return;
      if (expectedOrigin !== undefined && selected.origin.id !== expectedOrigin) return;
      return selected.origin === last?.origin ? "previous" : "earlier";
    };
    const record = ({ appointmentVersions, ...activity }: Activity & {
      appointmentVersions?: ReadonlyMap<string, number>;
    }, conversation = false) => {
      if (!p.current(origin)) return;
      if (activity.appointments?.length) this.rememberAppointments(owner, origin.id, activity.appointments);
      const targets = new Set(activity.appointments);
      if (activity.cards?.length) for (const item of p.items()) {
        if (item.action && activity.cards.includes(item.id)) targets.add(item.action.id);
      }
      let selected = targets.size ? { origin, targets, appointmentVersions } : conversation ? last?.selected : undefined;
      // A project read may continue the same conversation, but can never
      // introduce a draft reference. Intersect the exact previous versions
      // with the sessions whose original events were actually observed.
      if (!targets.size && !conversation && last?.selected && activity.outcome === "no_commit" &&
          !activity.immediate.length && activity.reviewed?.length) {
        const prior = last.selected;
        for (const { action, agentSessionKey } of p.items()) {
          if (!action || !agentSessionKey || !prior.targets.has(action.id)) continue;
          if (activity.reviewed.some(r => r.event && r.agent === action.agent && r.session === agentSessionKey))
            targets.add(action.id);
        }
        if (targets.size) selected = { origin: prior.origin, targets };
      }
      this.recent.set(owner, { origin, activity, selected });
    };
    const effects = { cards: [] as string[], appointments: [] as string[] };
    return { visible, ask, amend, select, previous, referenced, addressed, record, immediate, effects, dismiss, control, search, lookup, inventory, savedLife };
  }
}

export type WorkSession = ReturnType<WorkContext["open"]>;
export type Selection = ReturnType<WorkSession["select"]>;
