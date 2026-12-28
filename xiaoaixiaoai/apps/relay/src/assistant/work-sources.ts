import { checkBody } from "./draft-controls.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { type DraftBoundaries, validApart } from "./draft-instruction.ts";
import { isAppointmentChoice, type Addition, type AppointmentChoice, type SourceChoice, type SourceRef } from "./personal-proposal.ts";
import type { WorkPosition } from "./work-positions.ts";
import type { ScheduleDecision } from "./work-schedule.ts";

export type Purpose = "message" | "instruction" | "life";
type Resolution = { item: string; conditions?: string[]; supersedes?: string[]; basis?: string };
// The enclosing source identifies the job and its version. A reference is
// meaningful only inside that job, never as an address into the transcript.
export type ConditionRetirement = { item: string; authored: string; basis: string; remove?: string };
export type Part = AppointmentChoice & {
  purpose: Purpose;
  text: string;
  recipients?: string[];
  source?: SourceChoice;
  position?: WorkPosition;
  conditions?: string[];
  retireConditions?: ConditionRetirement[];
  schedule?: ScheduleDecision;
  resolves?: Resolution;
};
// The owner supplied this excerpt but its relationship to prior work is
// undecided. It is not an executable slot or a general-purpose chat quote.
export type Alternative = Omit<Part, "source" | "resolves" | "position" | "retireConditions" | "schedule" | keyof AppointmentChoice> & {
  item: string; at: number; offset?: number; conditionSpans?: [number, number][][];
  /** Equal words in two explicitly addressed edits are two decisions.
   * An unaddressed proposal shared by multiple candidates has no such id. */
  boundTo?: string;
  /** Opaque identity of an unbound proposal on its original ordered set.
   * Not an execution source or a list of other jobs. */
  coverage?: { id: string; repeated: boolean };
  /** The text here labels the already identified subject. Only the
   * conditions, never that label, are new quotations from this item. */
  conditionOnly?: true;
  /** The owner was asked which subject a condition belongs to. It is a
   * possibility on each named subject, never a condition by elimination. */
  unassigned?: true;
  /** This candidate must be explicitly preserved to make this an addition.
   * The hold changes versions and hence invalidates the original question. */
  preserve?: true;
};
// A unique literal occurrence in one utterance can establish relative
// position. Neither tool array order nor a repeated occurrence can do so.
export function location(raw: string, text: string) {
  const offset = raw.indexOf(text);
  return offset >= 0 && offset === raw.lastIndexOf(text) ? { offset } : {};
}
export type Slot = Omit<Part, "source"> & { source: SourceRef; unresolved?: Alternative[] };
export const stale = () => new Error("这份待补充的委托已变化或失效，请重新说明。");

export function isSource(ref: unknown): ref is SourceRef {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return false;
  const r = ref as SourceRef;
  return typeof r.id === "string" && !!r.id.trim() && r.id.length < 128 && Number.isSafeInteger(r.version) &&
    r.version > 0 && Object.keys(r).length === 2;
}

export function isSourceChoice(ref: unknown): ref is SourceChoice {
  if (ref === "new" || isSource(ref)) return true;
  if (!ref || typeof ref !== "object" || Array.isArray(ref) || !("new" in ref) || !Object.hasOwn(ref, "new") ||
      Object.keys(ref).some(k => k !== "new" && k !== "snapshot" && k !== "request")) return false;
  if ("snapshot" in ref && (typeof ref.snapshot !== "string" || ref.snapshot.length !== 36)) return false;
  if ("request" in ref && (typeof ref.request !== "string" || !ref.request.trim() || ref.request.length > 1000)) return false;
  const rows = ref.new;
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 17 && rows.every(isSource) &&
    new Set(rows.map(r => r.id)).size === rows.length;
}

export function compatible(saved: Part, part: Part) {
  return saved.purpose === part.purpose && (part.purpose === "life" ||
    !!part.recipients?.every(key => saved.recipients?.includes(key)));
}

export function sameConditions(a: Pick<Part, "conditions">, b: Pick<Part, "conditions">) {
  const first = a.conditions ?? [], second = b.conditions ?? [];
  return first.length === second.length && first.every((s, i) => s === second[i]);
}

function isResolution(value: unknown): value is Resolution {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(k => k !== "item" && k !== "conditions" && k !== "supersedes" && k !== "basis")) return false;
  const { item, conditions, supersedes = [], basis } = value as Resolution;
  if (basis !== undefined && (typeof basis !== "string" || !basis.trim() || basis.length > 500)) return false;
  if (conditions !== undefined && (!Array.isArray(conditions) || conditions.length > 12 ||
      !conditions.every(text => typeof text === "string" && text.length <= 500))) return false;
  if (!Array.isArray(supersedes) || supersedes.length > 16) return false;
  const ids = [item, ...supersedes];
  return ids.every(id => typeof id === "string" && !!id.trim() && id.length <= 128) &&
    new Set(supersedes).size === supersedes.length;
}

// Identical words can correct two different jobs, or repeat a correction
// with a changed time. Only the selected utterance supplies conditions.
// Extra IDs retire copies of superseded utterances without importing them.
function excerptFor(part: Part, quoted: Alternative[], index: number, origin: string) {
  const options = [...new Map(quoted.map(a =>
    [JSON.stringify([a.item, a.conditions ?? [], a.recipients?.slice().sort()]), a])).values()];
  const choice = part.resolves;
  if (choice) {
    const scoped = options.filter(a => compatible(part, a));
    const selected = scoped.filter(a => a.item === choice.item &&
      (!choice.conditions || sameConditions(choice, a)));
    if (selected.length !== 1 || choice.supersedes?.some(id =>
        !scoped.some(a => a.item === id && a !== selected[0]))) throw stale();
    return selected[0]!;
  }
  if (!options.length) throw stale();
  if (options.length === 1) return options[0]!;
  // During an immediate retry, a fresh exact citation of the attributed
  // conditions can distinguish two excerpts from the same owner message.
  if (part.conditions?.length && options.every(a => a.item === origin)) {
    const matches = options.filter(a => sameConditions(part, a));
    if (matches.length === 1) return matches[0]!;
  }
  throw new ChoiceRequired("同样的改动提过多次，还没有确定用哪一次。", {
    code: "work_excerpt_required", index, text: part.text.slice(0, 96),
    instruction: "用 search_work 核对本人各次原话，update_work 逐项指定 source 和 resolves.item。同一 item 有多条同文改动时，再把对应的 conditions 复制到 resolves.conditions。只有同一事项被取代的旧说法才列入 resolves.supersedes。若属不同事项，同批分别指定，保存后按最新 source 办理。",
    options: options.slice(0, 16).map(({ item, at, conditions = [] }) =>
      ({ item, at, ...(conditions.join("").length <= 320 && { conditions }) })),
    more: Math.max(0, options.length - 16),
  });
}

export function referenced(slots: Slot[], ref: unknown): Slot {
  if (!isSource(ref)) throw stale();
  const existing = slots.find(s => s.source.id === ref.id);
  if (!existing || existing.source.version !== ref.version) throw stale();
  return existing;
}

export type MissingChoice = {
  index: number; part: Part; candidates: Slot[]; canAdd: boolean;
  request?: boolean;
  retain?: Slot[]; cancelled?: SourceRef; indirect?: true; shared?: boolean; boundTo?: string; conditionOnly?: true;
};
type Feedback = { index: number; text: string; purpose: Purpose; canAdd: boolean;
  options: Array<{ text: string; source: SourceRef; positions?: WorkPosition[] }>; more: number;
  create?: Addition; requestRequired?: true; cancelled?: true; indirect?: true };

export class WorkChoiceRequired extends ChoiceRequired<{
  code: "work_source_required"; instruction: string; choices: Feedback[];
}> {
  constructor(choices: Feedback[]) {
    super("待补充事项无法唯一核对，这一步还没有办理。", {
      code: "work_source_required",
      instruction: '按本人原话逐项重试，去掉旧 continuation 和 mode。接续或改口复制最新 source。未点名的多项改口还要按 positions 填 position。本人原序用 owner，爱弥斯提问用 question，按实际顺序选 kind、item 和 index，不按工具数组下标猜。indirect 且无可核验位置时，请本人指明原名。确实保留旧项另加且 canAdd 时，有 create 就复制为 source，含 snapshot 时只列了部分版本。requestRequired 时还要在 source 内补 request，逐字摘录本人本轮要求另加的完整原话，包含本轮的新标题和指示。若是改口则选原项，绝不为了通过核验而另建。无 create 才填 source="new"。cancelled 需要本人本轮明确重新委托。先用 update_work 保存改口和条件，再按新版本办理。未决时不能照办旧文。本人明确放弃改动才可 control_work.keep 并指定 item。文字可能截短，可用 search_work 核对。只有依据不足才问本人。',
      choices,
    }, true);
  }
}

/** The model chooses whether a new excerpt adds to or edits the work.
 * Exact, scoped citations can continue unchanged text. A matching purpose,
 * audience, or elimination of other rows can never authorize a replacement. */
export function associate(rows: Part[], slots: Slot[], raw: string, continuing: boolean, active: Slot[], origin: string) {
  const bindings = new Map<Part, Slot>();
  const evidence = new Map<Part, Alternative>();
  const missing: MissingChoice[] = [];
  const uses = new Map<Slot, Part[]>();
  const bind = (part: Part, saved: Slot) => {
    const prior = uses.get(saved) ?? [];
    if (!compatible(saved, part) || prior.some(other => other.text !== part.text ||
      !part.recipients || part.recipients.some(key => other.recipients?.includes(key)))) throw stale();
    bindings.set(part, saved);
    uses.set(saved, [...prior, part]);
  };
  for (const [index, part] of rows.entries()) {
    if (part.source !== undefined && !isSourceChoice(part.source)) throw stale();
    const here = raw.includes(part.text);
    const requested = isSource(part.source) ? referenced(slots, part.source) : undefined;
    const candidates = (requested ? [requested] : slots).filter(s => compatible(s, part));
    const exact = candidates.filter(s => s.text === part.text);
    const quoted = candidates.flatMap(s => s.unresolved?.filter(a =>
      a.text === part.text && compatible(a, part) && (!a.conditionOnly || requested?.source.id === a.boundTo) &&
      (!a.unassigned || part.resolves?.item === a.item)) ?? []);
    if (part.source !== undefined) {
      if (part.resolves || quoted.length || (!here && requested?.text !== part.text)) {
        // Cross-turn recovery requires an exact, still authorized excerpt.
        const selected = excerptFor(part, quoted, index, origin);
        if (selected.unassigned && (!part.resolves?.basis || selected.item === origin ||
            !raw.includes(part.resolves.basis))) throw stale();
        evidence.set(part, selected);
      }
      if (requested) bind(part, requested);
      continue;
    }
    // A second identical source outside the current page is still an
    // independent job. Only a selected group can restrict that comparison.
    const equal = continuing ? exact : active.filter(s => s.text === part.text && compatible(s, part));
    if ((!here || continuing) && exact.length === 1 && equal.length === 1 && !exact[0]!.unresolved?.length) {
      bind(part, exact[0]!);
      continue;
    }
    if (!here && !exact.length && !quoted.length)
      throw new Error("请使用本人当前原文，或同一用途和收件范围内待补充的原文。");
    const possible = here ? active.filter(s => compatible(s, part)) : (continuing ? candidates : active).filter(s =>
      compatible(s, part) && (s.text === part.text || s.unresolved?.some(a => a.text === part.text && compatible(a, part))));
    if (possible.length) missing.push({ index, part, candidates: possible, canAdd: here || !!quoted.length });
    else if (continuing && slots.some(s => s.purpose === part.purpose)) throw stale();
  }
  // Reserve exact citations across the whole batch before presenting edit
  // choices. An unchanged sibling must keep its version in either row order.
  const used = new Map([...uses].map(([slot, parts]) => [slot.source.id, parts]));
  for (const row of missing) row.candidates = row.candidates.filter(slot => {
    const prior = used.get(slot.source.id);
    return !prior || prior.every(r => r.text === row.part.text &&
      row.part.recipients?.every(key => !r.recipients?.includes(key)));
  });
  return { bindings, evidence, missing };
}

function retirements(part: Part) {
  const rows = part.retireConditions;
  if (rows === undefined) return;
  if (part.purpose !== "life" || !isSource(part.source) || !part.conditions ||
      !Array.isArray(rows) || rows.length > 12) throw stale();
  return rows.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        !["item", "authored", "basis"].every(k => Object.hasOwn(row, k)) ||
        Object.keys(row).some(k => !["item", "authored", "basis", "remove"].includes(k))) throw stale();
    const { item, authored, basis, remove } = row;
    if (typeof item !== "string" || !item.trim() || item.length > 128 ||
        typeof authored !== "string" || !authored.trim()) throw stale();
    checkBody(basis, 500);
    if (remove !== undefined) checkBody(remove, 500);
    return { item, authored, basis, remove };
  });
}

export function checkParts(raw: string, parts: unknown, versions: ReadonlyMap<string, number>, drafts: DraftBoundaries): Part[] {
  if (parts === undefined) return [];
  if (!Array.isArray(parts) || parts.length > 16) throw stale();
  const checked: Part[] = parts.map(p => {
    if (!p || !["message", "instruction", "life"].includes(p.purpose) ||
        Object.keys(p).some(k => !["purpose", "text", "recipients", "source", "conditions", "retireConditions", "resolves", "position", "schedule", "addition", "retain", "apart"].includes(k)) ||
        (p.apart !== undefined && (p.purpose !== "instruction" || !validApart(p.apart))) ||
        ((p.addition !== undefined || p.retain !== undefined) &&
          (p.purpose !== "life" || isSource(p.source) || !isAppointmentChoice(p))) ||
        (p.schedule !== undefined && p.purpose !== "life") ||
        (p.position !== undefined && !isSource(p.source)) ||
        (p.resolves !== undefined && (!p.source || !isResolution(p.resolves))) ||
        (p.source !== undefined && !isSourceChoice(p.source))) throw stale();
    checkBody(p.text, p.purpose === "instruction" ? 2000 : p.purpose === "life" ? 500 : 4000);
    if (p.resolves?.basis !== undefined && !raw.includes(p.resolves.basis)) throw stale();
    if (p.conditions !== undefined) {
      if (!Array.isArray(p.conditions) || p.conditions.length > 12) throw stale();
      for (const text of p.conditions) {
        checkBody(text, 500);
        if (!raw.includes(text)) throw stale();
      }
    }
    // associate() verifies citations against a versioned slot or a pending
    // alternative. Conditions alone cannot authorize a replacement.
    if (!raw.includes(p.text) && !p.source) throw stale();
    if (p.purpose === "life" ? p.recipients !== undefined : !Array.isArray(p.recipients) ||
        !p.recipients.length || new Set(p.recipients).size !== p.recipients.length ||
        p.recipients.some((key: string) => !versions.has(key))) throw stale();
    return { purpose: p.purpose, text: p.text, recipients: p.recipients?.slice(),
      source: p.source, position: p.position, conditions: p.conditions?.slice(), retireConditions: retirements(p),
      resolves: p.resolves, schedule: p.schedule, addition: p.addition, retain: p.retain };
  });
  // A later selection must not revive a clipped phrase first saved by
  // ask_owner or update_work. Only the attributed job text survives.
  drafts.check(checked.map((part, i) =>
    ({ part, saved: !raw.includes(part.text), scope: { apart: parts[i].apart } })));
  return checked;
}

export function checkRepeated(parts: Part[], reserved: Part[]) {
  for (const part of parts) for (const prior of reserved) {
    if (prior.purpose !== part.purpose || prior.text !== part.text) continue;
    if (part.purpose === "life") {
      // Two explicitly selected jobs can share a title. The binding and
      // schedule checks still fence stale references and duplicate slots.
      if (isSource(part.source) && isSource(prior.source) && part.source.id !== prior.source.id) continue;
    } else if (!part.recipients?.some(key => prior.recipients?.includes(key))) continue;
    throw new Error("这一步已有处理记录，请先核对实际结果。");
  }
}

type Span = { start: number; end: number };
// A notification is a private citation. It is never a claimable job,
// message source, recipient selector or external draft instruction.
export type Citation = { purpose: Purpose | "notification"; text: string };
function spans(raw: string, text: string) {
  const rows: Span[] = [];
  for (let i = raw.indexOf(text); i >= 0; i = raw.indexOf(text, i + 1))
    rows.push({ start: i, end: i + text.length });
  return rows;
}
function separate(a: Span, b: Span) { return a.end <= b.start || b.end <= a.start; }

/** Distinct occurrences of the same text are allowed. Bound the search in
 * repetitive input. Canonical ordering makes the budget independent of tools. */
export function validateSpans(raw: string, parts: Citation[]) {
  const groups = { notification: new Set<string>(), work: new Set<string>(), life: new Set<string>() };
  for (const { purpose, text } of parts)
    groups[purpose === "life" || purpose === "notification" ? purpose : "work"].add(text);
  const uses = Object.values(groups).filter(g => g.size);
  if (uses.length < 2) return;
  const rows = uses.flatMap((g, use) => [...g].sort().map(text => ({ use, options: spans(raw, text) }))
    .sort((a,b) => a.options.length - b.options.length));
  let remaining = 50000;
  function visit(i: number, available: typeof rows): boolean {
    const row = available[i]!;
    // Quotations with the same audience may share an occurrence. At the
    // last audience every surviving option is already disjoint from all others.
    if (row.use === uses.length - 1) return true;
    for (const candidate of row.options) {
      if (--remaining < 0) return false;
      const next = available.map(r => r.use <= row.use ? r :
        { ...r, options: r.options.filter(slot => --remaining >= 0 && separate(candidate, slot)) });
      if (next.every(r => r.options.length > 0) && visit(i + 1, next)) return true;
    }
    return false;
  }
  if (!visit(0, rows)) throw new Error(groups.notification.size
    ? "通知条件、工作正文和私人事项请分别摘录，不要混用同一处原文。"
    : "工作与私人事项的原文位置重叠，请分开指定。");
}
