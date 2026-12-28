import type { Affair, BriefSource } from "@xiaoaixiaoai/protocol";
import type { WorkSession } from "./work-context.ts";
import type { ExecutionFacts } from "./execution-facts.ts";
import { renderExecution } from "./execution-facts.ts";
import { projectFor, type ProjectView } from "./project-bindings.ts";
import { materialQuote, type MaterialTopic, type ToolMaterials } from "./tool-material.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { citedOutside } from "./work-citations.ts";
import { conflictingTitle, SearchCoverage } from "./search-coverage.ts";

type Input = {
  raw: string;
  view: ProjectView;
  versions: ReadonlyMap<string,number>;
  facts: ReturnType<ExecutionFacts["open"]>;
  session: WorkSession;
};
type Basis = "direct" | "candidate" | "previous";
type History = NonNullable<ReturnType<Input["facts"]["historical"]>>;
type Evidence = {
  line: string; links: BriefSource[]; subjects: Set<string>; titles: string[]; basis: Basis;
  card?: string; change?: string; appointmentVersion?: number; current: () => boolean;
};
type Replacement = { after: Affair | string; current: () => boolean; subjects: Set<string> };
const normalized = (value: string) => value.normalize("NFKC").toLowerCase().trim();
const includes = (text: string, value: string) => !!value.trim() && normalized(text).includes(normalized(value));
const authored = (raw: string, value: unknown, limit: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= limit && raw.includes(value);
const noBasis = "没有核实到对应事项。请按本人所问的目标查证，或结束并标明未核实。";

function requireTopic(): never {
  throw new ChoiceRequired(noBasis, {
    code: "answer_topic_required",
    instruction: "这项候选与本次问题还没有对应上。选入 finish_turn.materials 请用 {id, topic}，topic 逐字摘录本人这次所问的完整对象，包括人名等限定，不可只填检索词。明确用代词承接上次那条时，先用 via=context 读取，再用 {id, topic:本轮指代原话, via:'context'}。查整份提醒用汇总的 list 或 all。对象不同就另查，或不选该项并用 unverified 报告本次所问对象。",
  });
}

function quotedList(phrases: Set<string>) {
  const names = [...phrases].map(phrase => materialQuote(phrase));
  return names.length > 1 ? names.slice(0, -1).join("、") + "和" + names.at(-1) : names.join("");
}

function historyPrefix(history: Map<string, History>) {
  const names = (type: History) => quotedList(new Set([...history].filter(([, found]) => found === type).map(([s]) => s)));
  const replaced = names("replaced"), cancelled = names("cancelled");
  return (replaced ? "这张卡上含" + replaced + "的旧稿未发送。" : "") +
    (cancelled ? "按" + cancelled + "查到的记录中，" : "");
}

/** Inputs to publication. A tool may inspect several candidates without any
 * of them becoming the answer. No generated text is an execution source. */
export class AnswerSources {
  readonly coverage: SearchCoverage;
  private readonly input: Input;
  private readonly names = new Map<string, string[]>();
  private readonly queried = new Set<string>();
  private readonly pages = new Map<string, Map<string, History | undefined>>();
  private readonly unavailable = new Set<string>();
  private readonly evidence = new Map<string, Evidence>();
  private readonly selected = new Set<string>();
  private readonly replacements = new Map<string, Replacement>();

  constructor(input: Input) {
    this.input = input;
    this.coverage = new SearchCoverage(input.raw);
    const links = input.view.links();
    for (const a of input.view.agents()) if (input.versions.has(a.key)) {
      const link = projectFor(links, a);
      this.names.set(a.key, [...new Set([a.key, a.title, link?.role, link?.project]
        .filter((s): s is string => !!s?.trim()))]);
    }
  }

  get inspected() { return this.selected.size > 0; }
  get focused() {
    const cards: string[] = [], appointments: string[] = [];
    const appointmentVersions = new Map<string, number>();
    for (const target of this.selected) {
      const row = this.evidence.get(target);
      if (!row?.current()) continue;
      if (row.card) cards.push(row.card);
      else appointments.push(target);
      if (row.appointmentVersion) appointmentVersions.set(target, row.appointmentVersion);
    }
    return { cards, appointments, appointmentVersions };
  }
  has(target: string) {
    const row = this.evidence.get(target);
    return !!row && (row.basis === "direct" || this.selected.has(target)) && row.current();
  }
  retire(target: string) {
    this.input.facts.forget(target);
    this.selected.delete(target);
    this.evidence.delete(target);
  }

  // A new title can no longer match the search that led to the edit.
  // Carry the relationship (never the old wording as a live fact) along
  // the actual chain of writes, until its last receipt becomes stale.
  replaced(prior: Affair, item: Affair, current: () => boolean) {
    if (prior.id === item.id) this.transition("life/" + item.id, prior, item, current);
  }

  changedDraft(card: string, prior: string, after: string, current: () => boolean) {
    this.transition("draft/" + card, prior, after, current);
    this.retire(prior);
  }

  private transition(key: string, prior: Affair | string, after: Affair | string, current: () => boolean) {
    const previous = this.replacements.get(key);
    const subjects = previous?.after === prior ? previous.subjects : new Set<string>();
    const target = typeof prior === "string" ? prior : prior.id;
    // Draft targets identify a version. A life target persists across edits,
    // so the search must also match the title of the version being edited.
    for (const term of this.queried) {
      if (typeof prior === "string" ? this.pages.get(term)?.has(prior) : this.matches(target, prior.text, term))
        subjects.add(term);
    }
    for (const term of this.evidence.get(target)?.subjects ?? []) subjects.add(term);
    this.replacements.set(key, { after, current, subjects });
  }

  // An empty result or a mismatched read leaves a question open. Only
  // targets on a returned execution page can be selected by that search.
  search(query: unknown, page: readonly { target: string; history?: History }[] = []) {
    if (typeof query !== "string" || !query.trim() || query.length > 120) return;
    if (authored(this.input.raw, query, 120)) this.queried.add(query);
    if (!page.length) return;
    const targets = this.pages.get(query) ?? new Map<string, History | undefined>();
    for (const { target, history } of page) targets.set(target, history);
    this.pages.set(query, targets);
  }

  // A hit points to the current version on the exact page returned to
  // this turn. A search can happen on either side of the read.
  private historyFor(target: string) {
    const history = new Map<string, History>();
    for (const term of this.queried) {
      const kind = this.pages.get(term)?.get(target);
      if (kind && this.input.facts.historical(target, term) === kind) history.set(term, kind);
    }
    return history;
  }

  private identities(text: string) {
    return [...this.names].filter(([, names]) => names.some(name => includes(text, name))).map(([key]) => key);
  }

  // A short label never selects a record. It can describe an independently
  // selected, current title only when that exact search returned the target.
  private matches(target: string, title: string, term: string) {
    return this.pages.get(term)?.has(target) === true && includes(title, term);
  }

  async read({ target, subject, via, title, version, lastEdit }: Record<string, unknown>, materials: ToolMaterials, onDraft?: (target: string) => void) {
    const { raw, facts, session } = this.input;
    if (subject !== undefined && (typeof subject !== "string" || !subject.trim() || subject.length > 500 ||
        (via === undefined && !raw.includes(subject)))) throw new Error("核对目标须逐字摘自本人本轮原话。");
    if (via !== undefined && via !== "context") throw new Error(noBasis);
    if (lastEdit !== undefined && (typeof lastEdit !== "boolean" || (lastEdit && (via !== "context" || !subject))))
      throw new Error("核对上次改名时请用 via=context 和当前事项的完整原名。");
    if (title !== undefined && (via || !subject || typeof title !== "string" || !title.trim() || title.length > 500))
      throw new Error("简称需要和本轮原话、已查到的完整名称一并核对。上次的事项请单独核实。");
    const links: BriefSource[] = [];
    const reading = await facts.read(target, links, version).catch(error => {
      // Nothing about an inaccessible target, including its former title,
      // can be recovered from history. Keep only the open question.
      if (!via && typeof subject === "string") this.unavailable.add(subject);
      throw error;
    });
    const { row } = reading;
    const isSend = row.kind === "send";
    const history = this.historyFor(row.target);
    const titles = [...(row.body ? [row.body] : []), ...(isSend ? [row.recipient] : [])];
    const labels = isSend ? [...titles, ...this.names.get(row.agent) ?? []] : titles;
    const equal = (term: string) => labels.some(v => normalized(v) === normalized(term));
    const subjects = new Set<string>();
    if (!via) for (const term of this.queried) {
      if (this.pages.get(term)?.has(row.target) && equal(term)) subjects.add(term);
    }
    // After intervening conversation the previous version alone is
    // insufficient. A search must also have found that same version by
    // its current body or a verified earlier name of that same card.
    const appointmentVersion = isSend ? undefined : row.version;
    // A current status read can report a new pause on the same object.
    // Reaching back to its history requires the *shown* version as well.
    const reference = via && session.referenced(row.target);
    const matchedBody = reference === "earlier" && !!row.body &&
      [...this.pages.keys()].some(term => this.matches(row.target, row.body!, term) &&
        (!isSend || normalized(term) !== normalized(row.recipient)));
    const confirmed = reference === "previous" || (reference === "earlier" && (matchedBody || history.size > 0));
    const thisTurn = isSend ? session.effects.cards.includes(row.card) : session.effects.appointments.includes(row.target);
    const cited = typeof subject === "string" && (title !== undefined
      ? titles.includes(title) && this.matches(row.target, title, subject)
      : equal(subject) && (!via || confirmed));
    // A partial name is enough to inspect a possible match without asking
    // the model to retype its title. It is not a decision to show it.
    const alias = !via && title === undefined && (typeof subject === "string" ? [subject] : [...this.queried])
      .some(term => history.has(term) || titles.some(name => this.matches(row.target, name, term)));
    const bound = cited || alias || (subject === undefined && via === undefined && (thisTurn || subjects.size > 0));
    const identities = this.identities(raw);
    const related = isSend && bound ? facts.related(row) : [];
    const specific = related.filter(item => item.body && includes(raw, item.body));
    const inScope = !isSend || ((!identities.length || identities.includes(row.agent)) &&
      (!specific.length || specific.some(item => item.target === row.target)));
    if (!bound || !inScope) {
      if (subject) this.search(subject);
      return JSON.stringify({ ...row, publishable: false,
        instruction: "仅供查证。subject 可填本人本轮提及的完整事项或收件人。只说简称时用该简称 search_execution，再读候选。承接上次办过或查过的事项用 via=context，subject 填上次完整名称。中途聊过别的，先按该条正文片段重新搜索。无法核实用 finish_turn.unverified。" });
    }
    if (isSend && row.state === "pending" && row.body) onDraft?.(row.target);
    if (!via && typeof subject === "string") subjects.add(subject);
    for (const prior of this.evidence.get(row.target)?.subjects ?? []) if (equal(prior)) subjects.add(prior);
    // A real record and its relationship to the current question are
    // different claims. A complete title supplied by the model identifies
    // the record, but cannot complete the user's shorter words for them.
    const explicit = row.body && includes(raw, row.body);
    const exact = typeof subject === "string" ? equal(subject) : subjects.size > 0;
    const candidate = history.size > 0 || (!thisTurn && !explicit && !exact);
    const basis: Basis = via ? "previous" : candidate ? "candidate" : "direct";
    const edit = lastEdit && !isSend && reference === "previous"
      ? facts.lastEdit(row.target, origin => session.referenced(row.target, origin) === "previous") : undefined;
    const line = renderExecution(row);
    const current = () => reading.current() && (!edit || edit.current()) &&
      [...history].every(([term, kind]) => facts.historical(row.target, term) === kind);
    const evidence = { line, change: edit?.text, links, subjects, titles,
      basis, card: isSend ? row.card : undefined, appointmentVersion, current };
    this.evidence.set(row.target, evidence);
    const [material] = materials.offer({ replaces: "execution:" + row.target, rows: basis === "direct" ? [] : [{
      execution: row.target, text: historyPrefix(history) + (edit?.text ?? "") + line, current,
    }] });
    if (basis === "direct") return JSON.stringify(row);
    return JSON.stringify({ ...row, basis, publishable: false, material, ...(lastEdit && { lastEdit: !!edit }),
      instruction: "上次指代或相同片段只能定位候选。放入 finish_turn.materials 时用 {id:material.id, topic:本人本轮所问的完整对象原话}。本次用代词承接上次对象时填指代原话并加 via=context。问的是别人或证据不足，另查或用 unverified。" +
        (basis === "previous" && appointmentVersion && session.referenced(row.target, undefined, appointmentVersion) ?
          "继续查这个指代的旧安排，用 read_appointment_history，复制 target、version，另填 via=context、topic=本人本轮指代原话。" : "") });
  }

  /** A contextual history page needs two independent witnesses. The
   * owner supplied this turn's reference and Astra re-read the exact
   * version previously shown. Neither a search nor a bare id suffices. */
  revisions(input: Record<string, unknown>, materials: ToolMaterials) {
    const { facts, session, raw } = this.input;
    const { via, topic, target, version, subject } = input;
    if (via === undefined && topic === undefined) return facts.revisions(input, raw, materials, session.savedLife);
    const row = typeof target === "string" ? this.evidence.get(target) : undefined;
    if (via !== "context" || subject !== undefined || typeof target !== "string" ||
        !authored(raw, topic, 500) || !row?.appointmentVersion || row.appointmentVersion !== version ||
        row.basis !== "previous" || row.titles.some(title => conflictingTitle(raw, title, topic)))
      throw new ChoiceRequired("之前的安排还没有核实。", {
        code: "appointment_history_reference_required",
        instruction: "用 read_execution 配合 via=context、subject=上次日程完整现名核实同一版本。只有 basis=previous 才能按指代查历史，复制 target、version，填 via=context 和 topic=本轮本人指代原话，不填 subject。无法核实用 unverified。",
      });
    const current = () => this.evidence.get(target) === row && row.current() &&
      !!session.referenced(target, undefined, version);
    if (!current()) throw new Error("上次的日程记录已变化，请重新核实。");
    return facts.revisions(input, raw, materials, session.savedLife, { topic, current });
  }

  // A menu row has a live identity, but no evidence of a previous
  // reference. A contextual selection must go through read_execution.
  appointmentPrefix(title: string, choice?: MaterialTopic) {
    const { raw } = this.input;
    if (!choice || choice.via || !authored(raw, choice.topic, 500) || !includes(title, choice.topic) ||
        conflictingTitle(raw, title, choice.topic)) requireTopic();
    return normalized(title) === normalized(choice.topic) ? "" :
      "如果你说的" + materialQuote(choice.topic) + "指的是这一项，";
  }

  // A search licenses inspection of the page. The independently cited
  // topic must fit the record, even when the search itself was narrower.
  private candidatePrefix(row: Evidence, choice: MaterialTopic | undefined,
    history: Map<string, History>, aliases: string[]) {
    if (!choice || !authored(this.input.raw, choice.topic, 500)) requireTopic();
    const { topic, via } = choice;
    if (!history.has(topic) && row.titles.some(title => conflictingTitle(this.input.raw, title, topic))) requireTopic();
    if (via) {
      if (row.basis !== "previous") requireTopic();
      return "如果你说的" + materialQuote(topic) + "指的是上次那一项，" + historyPrefix(history);
    }
    if (!history.has(topic) && !row.titles.some(title => includes(title, topic))) requireTopic();
    if (history.size) return "如果你指的是这张卡，" + historyPrefix(history);
    const lookup = aliases.length ? "按" + aliases.join("、") + "查到的候选记录中，" : "";
    return lookup + (aliases.includes(materialQuote(topic)) ? "如果你指的是这一条，" :
      "如果你说的" + materialQuote(topic) + "指的是这一条，");
  }

  render(sources: BriefSource[], unverified: unknown, appointments: { target: string; title: string }[],
    resolvedWork: ReadonlySet<string>, selected: ReadonlyMap<string, MaterialTopic | undefined>) {
    const { raw } = this.input;
    if (unverified !== undefined && (!Array.isArray(unverified) || unverified.length > 8 ||
        unverified.some(v => !authored(raw, v, 80) || /[\r\n「」]/.test(v))))
      throw new Error("未核实的目标只能逐项摘录本轮本人原话。");
    const pending = new Set(this.queried);
    const resolved = new Set(resolvedWork);
    const records: string[] = [];
    const material = new Map(appointments.map(({ target, title }) => [target, title]));
    const resolve = (target: string, titles: string[]) => {
      const aliases: string[] = [];
      for (const term of this.queried) if (titles.some(title => this.matches(target, title, term))) {
        resolved.add(term);
        if (!titles.some(title => normalized(title) === normalized(term))) aliases.push(materialQuote(term));
      }
      return aliases;
    };
    for (const [target, title] of material) resolve(target, [title]);
    let changed = false, indirect = false;
    const admitted = new Map<string, BriefSource[]>();
    for (const [target, row] of this.evidence) {
      const { subjects, links, line, titles, basis, current } = row;
      if (basis !== "direct" && !selected.has(target)) continue;
      if (!current()) {
        this.retire(target);
        if (!material.has(target)) {
          changed = true;
          for (const term of subjects) if (authored(raw, term, 80)) pending.add(term);
        }
        continue;
      }
      const aliases = resolve(target, titles);
      const history = selected.has(target) ? this.historyFor(target) : new Map<string, History>();
      const prefix = basis === "direct" ? "" :
        this.candidatePrefix(row, selected.get(target), history, aliases);
      admitted.set(target, links);
      const timeline = selected.get(target)?.timeline?.join("");
      if (!material.has(target) || row.change || timeline) {
        indirect ||= basis !== "direct";
        for (const term of history.keys()) resolved.add(term);
        records.push(prefix + (row.change ?? "") + (material.has(target) ? "" : line) + (timeline ?? ""));
      }
      for (const s of subjects) resolved.add(s);
    }
    // A later invalid choice must not make earlier candidates a reference
    // or attach their deep links on a retry.
    this.selected.clear();
    for (const [target, links] of admitted) {
      this.selected.add(target);
      sources.push(...links);
    }
    if (changed) records.push("记录已变化，请重新核对。");
    // An in-flight restoration is not a receipt until publication accepts
    // it. Validate all selections now, resolve their coverage afterwards.
    return { records, missing: () => this.missing(unverified ?? [], pending, resolved, indirect, records.length, material.size) };
  }

  private missing(unverified: string[], queries: Set<string>, resolvedWork: Set<string>, indirect: boolean,
    records: number, material: number) {
    const { raw } = this.input;
    const pending = new Set(queries), resolved = new Set(resolvedWork);
    for (const { current, subjects } of this.replacements.values())
      if (current()) for (const subject of subjects) resolved.add(subject);
    // Keep the model's exact unresolved phrases, including distinct words
    // embedded in one another. Only implicit search fallbacks can collapse.
    const report = new Set<string>(), uncertain = new Set<string>();
    for (const subject of unverified) {
      if (resolved.has(subject)) continue;
      if (indirect && !this.queried.has(subject)) uncertain.add(subject);
      else report.add(subject);
    }
    for (const term of resolved) pending.delete(term);
    const phrases = [...report, ...uncertain, ...pending];
    for (const term of pending) if (!uncertain.has(term) && citedOutside(raw, term, phrases)) report.add(term);
    const missing = this.coverage.explain(report);
    if (uncertain.size) missing.push("关于" + quotedList(uncertain) +
      "，仅凭" + (records === 1 ? "这条" : "这些") + "记录还不能确定。");
    const unknown = [...this.unavailable].filter(s => !resolved.has(s) && !phrases.includes(s) && citedOutside(raw, s, phrases));
    if ((records || material) && unknown.length) missing.push("另有 " + unknown.length + " 项未核实到当前记录。");
    return missing.join("\n");
  }
}
