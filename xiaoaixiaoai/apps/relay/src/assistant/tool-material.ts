import { randomUUID } from "node:crypto";
import type { BriefSource } from "@xiaoaixiaoai/protocol";
import { isCredential } from "./memory.ts";
import { clip, noEmoji, oneLine } from "./speech.ts";
import type { ProjectSuggestion } from "./project-consultation.ts";

type Appointment = { target: string; title: string; version?: number; date?: string };
export type MaterialTopic = { topic: string; via?: "context"; timeline?: string[] };

function selection(value: unknown): { id: string; binding?: MaterialTopic } {
  if (typeof value === "string") return { id: value };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const { id, topic, via } = value as Record<string, unknown>;
    if (Object.keys(value).every(k => ["id", "topic", "via"].includes(k)) &&
        typeof id === "string" && typeof topic === "string" && topic.trim() && topic.length <= 500 &&
        (via === undefined || via === "context")) return { id, binding: { topic, via } };
  }
  throw new Error("请使用本轮资料编号。引用候选时用 {id, topic}，topic 逐字摘录本人本轮所问对象。");
}

/** A provider projects a public observation separately from its model-only
 * result. Keep the live check with the data owner, never in the prompt. */
type Row = {
  text: string;
  current: () => boolean;
  /** A provider-scoped public fact can recur on multiple pages. Only
   * coalesce it after every selected version has been revalidated. */
  key?: string;
  /** Optional elaboration in a specifically selected detailed list,
   * never on its count or ordinary list. */
  detail?: string;
  source?: BriefSource;
  /** A candidate selected for publication goes back to its issuing
   * service so the record, current version and links travel together. */
  execution?: string;
  /** The provider already checked this exact owner phrase against the
   * same version. Only it can supply historical text, never selection(). */
  timeline?: { topic: string; detail: string };
  /** A count has no subject. Only rows actually rendered in a selected
   * list can be inspected later by their exact published version. */
  deliveryCard?: string;
  /** Original handoff behind this particular verified selection. */
  supervisionId?: string;
  appointment?: Appointment;
  /** The owner's earlier words may be cited independently of a read.
   * A lookup hint never sets appointment focus or authorizes a mutation. */
  condition?: Appointment & { version: number; status: string };
  /** A historical quotation has a topic but cannot resolve a search for
   * current work, designate an appointment or establish an action. */
  retired?: { query: string; title: string };
  /** A correction can supplement a separately selected current row.
   * It never authorizes a future request using the retired name. */
  revision?: { target: string; version: number; former: string; summarize: (selected: string[], includeCurrent: boolean) => string };
  /** A work observation can explain this exact search, never a delivery. */
  work?: string;
  /** The menu shows only the origin. The wording belongs exclusively
   * to the separate conversation portion of the owner's answer. */
  suggestion?: ProjectSuggestion;
};

// A former title is already identified when the owner's literal search
// was for that entire title. A partial hit still needs an independent topic.
const requiresTopic = (row: Row) => !!(row.execution && !row.timeline || row.appointment || row.retired && row.retired.query !== row.retired.title ||
  row.condition && row.work !== row.condition.title ||
  row.revision && row.work !== row.revision.former);

export type ToolMaterial = {
  /** A literal hit can be ineligible to answer this person's question.
   * Absence of a publishable row is then not evidence of an empty search. */
  matched?: boolean;
  /** The summary and its complete list are separate choices. List members
   * are ordinary public rows and can also be offered individually. */
  rows: readonly (Row & { list?: readonly Row[]; all?: readonly Row[] })[];
  /** A newer reading can invalidate the previous one, including when
   * the latest response is incomplete and has no quotable rows. */
  replaces?: string;
};

/** Prevent a quoted value from closing its attribution or adding a new line. */
export function materialQuote(value: string, limit = 500) {
  if (isCredential(value)) return "「含敏感内容，已隐藏」";
  const clean = noEmoji(oneLine(value)).replace(/[\p{Cc}\p{Cf}]/gu, "").replaceAll("「", "『").replaceAll("」", "』");
  return "「" + clip(clean, limit) + "」";
}

/** One instance per model turn. Identifiers are references, never grants.
 * Nothing is published just because the model inspected a result. */
export class ToolMaterials {
  private readonly choices = new Map<string, { group?: string; rows: readonly Row[] }>();
  private readonly sources: BriefSource[];

  constructor(sources: BriefSource[] = []) { this.sources = sources; }

  /** A calendar reference can identify a reminder without repeating its
   * title. Only use an individually returned row from that day's page,
   * never the membership of a list, the focus, or a guessed object id. */
  listedOnDay(target: string, version: number) {
    for (const { rows } of this.choices.values()) {
      const row = rows.length === 1 && rows[0];
      if (row && row.appointment?.target === target && row.appointment.version === version &&
          row.appointment.date && row.current()) return row.current;
    }
  }

  offer(...materials: (ToolMaterial | undefined)[]) {
    const menu = [];
    for (const material of materials) {
      if (!material) continue;
      const { rows, replaces } = material;
      if (replaces) for (const [id, choice] of this.choices)
        if (choice.group === replaces) this.choices.delete(id);
      const issue = (rows: readonly Row[]) => {
        const id = randomUUID().slice(0, 13);
        this.choices.set(id, { rows: rows.map(row => ({ ...row })), group: replaces });
        return id;
      };
      const quotable = (row: Row) => !!row.text.trim() && !isCredential(row.text);
      for (const row of rows) {
        if (!quotable(row) || ("appointment" in row && !row.appointment)) continue;
        const list = row.list?.length && row.list.every(quotable) ? issue([row, ...row.list]) : undefined;
        const expanded = list && row.list?.some(r => r.detail) ? row.list.map(r =>
          r.detail ? { ...r, text: r.text + r.detail } : r) : undefined;
        const details = expanded?.every(quotable) ? issue([row, ...expanded]) : undefined;
        const all = row.all?.length && row.all.every(quotable) ? issue(row.all) : undefined;
        const hint = row.revision ?? row.condition ?? (row.appointment?.version ? row.appointment : undefined);
        menu.push({ id: issue([row]), text: row.text + (row.condition?.status ?? ""), ...(list && { list }), ...(all && { all }),
          ...(details && { details }), ...(requiresTopic(row) && { requires: "topic" }),
          ...(hint && { target: hint.target, version: hint.version }) });
      }
    }
    return menu;
  }

  add(...materials: (ToolMaterial | undefined)[]): string {
    const menu = this.offer(...materials);
    if (!menu.length) return "";
    const note = menu.some(row => row.requires) ?
      "\n标有 requires=topic 的单条请用 {id, topic}，topic 须逐字摘录本人本轮所问对象，保留人名等限定。" : "";
    return note + "\n可引用资料（按需将 id 放入 finish_turn.materials）" + JSON.stringify(menu);
  }

  render(selected: unknown, withRecords: {
    onAppointment?: (value: Appointment) => void;
    appointmentPrefix?: (title: string, binding?: MaterialTopic) => string;
    onExecution?: (target: string, binding?: MaterialTopic) => void;
    onDeliveryCard?: (card: string) => void;
    onSupervision?: (id: string) => void;
    onSuggestion?: (value: ProjectSuggestion) => void;
    onWork?: (term: string) => void;
    shown?: (target: string) => boolean;
  } = {}): string[] {
    if (selected === undefined) return [];
    if (!Array.isArray(selected) || selected.length > 12)
      throw new Error("请使用本轮资料编号，最多 12 项，不要重复。");
    // A list may overlap an individually selected row. Never merge
    // different identities on the basis of equal wording.
    const ids = new Set<string>();
    const complete = new Set<string>();
    const picked = Array.from(selected, value => {
      const { id, binding } = selection(value);
      if (ids.has(id)) throw new Error("同一资料不能重复选择。");
      ids.add(id);
      const choice = this.choices.get(id);
      if (!choice) throw new Error("没有这个资料编号，请从本轮可引用资料中选择。");
      const row = choice.rows[0]!;
      if (binding && (choice.rows.length !== 1 || !(row.execution || row.appointment || row.revision || row.condition || row.retired)))
        throw new Error("只有单条执行候选、提醒、原话条件或改名资料需要填写 topic。");
      const grouped = choice.rows.length > 1;
      if (grouped) for (const item of choice.rows) if (item.key) complete.add(item.key);
      return choice.rows.map(row => ({ row, binding, grouped }));
    }).flat();
    for (const current of new Set(picked.map(({ row }) => row.current))) {
      if (!current()) throw new Error("所选资料已变化，请重新查询后再引用。");
    }
    // Prefer the scoped list (including its heading) over any duplicate
    // individual choice, even if that id came first in the model response.
    const choices = new Map<string | Row, { row: Row; binding?: MaterialTopic }>();
    const qualified = new Set<string>();
    const histories = new Map<string, MaterialTopic>();
    for (const { row, binding, grouped } of picked) {
      if (!grouped && row.key && complete.has(row.key)) continue;
      if (row.execution && row.timeline) {
        const { topic } = row.timeline;
        const prior = histories.get(row.execution);
        if (prior && prior.topic !== topic) throw new Error("同一条日程的历史请按同一处指代核对。");
        histories.set(row.execution, { topic, via: "context", timeline: [] });
      }
      const title = row.appointment?.title ?? row.revision?.former ?? row.condition?.title ?? row.retired?.title;
      const prefix = !grouped && title && (binding || requiresTopic(row)) ?
        withRecords.appointmentPrefix?.(title, binding) : undefined;
      if (prefix && row.revision) qualified.add(row.revision.target);
      choices.set(row.key ?? row, { row: prefix && !row.revision ? { ...row, text: prefix + row.text } : row, binding });
    }
    // Present one conditional statement per target, even when the
    // current reading and a history page were both selected.
    for (const { row, binding } of choices.values()) {
      const history = row.execution && histories.get(row.execution);
      if (!history) continue;
      if (binding && (binding.topic !== history.topic || binding.via !== history.via))
        throw new Error("查到的日程历史和本次引用的指代不一致。");
      if (row.timeline) history.timeline!.push(row.timeline.detail);
    }
    // Validate the entire selection before resolving a search or adding
    // even the first deep link. The model only sees the public text.
    const shown = new Set<string>();
    const previous = new Map<string, Set<string>>();
    for (const { row, binding } of choices.values()) {
      const { appointment, work, revision, execution, suggestion } = row;
      if (suggestion) withRecords.onSuggestion?.(suggestion);
      if (row.deliveryCard) withRecords.onDeliveryCard?.(row.deliveryCard);
      if (row.supervisionId) withRecords.onSupervision?.(row.supervisionId);
      if (execution) {
        shown.add(execution);
        withRecords.onExecution?.(execution, histories.get(execution) ?? binding);
      }
      if (appointment) {
        shown.add(appointment.target);
        withRecords.onAppointment?.(appointment);
      }
      if (revision) {
        const names = previous.get(revision.target) ?? new Set<string>();
        names.add(revision.former);
        previous.set(revision.target, names);
      }
      if (work) withRecords.onWork?.(work);
    }
    const rows = [...choices.values()].map(({ row }) => row);
    for (const { source } of rows) if (source && !this.sources.some(s =>
      s.agent === source.agent && s.session === source.session && s.event === source.event))
      this.sources.push(source);
    const covered = new Set([...shown, ...previous.keys()]);
    return rows.flatMap(({ revision, condition, text, execution, suggestion }) => {
      if (execution || suggestion) return [];
      if (condition && !covered.has(condition.target) && !withRecords.shown?.(condition.target)) {
        covered.add(condition.target);
        return [text + condition.status];
      }
      if (!revision) return [text];
      const names = previous.get(revision.target);
      if (!names) return [];
      previous.delete(revision.target);
      const includeCurrent = !shown.has(revision.target) && !withRecords.shown?.(revision.target);
      const summary = revision.summarize([...names], includeCurrent);
      const prefix = qualified.has(revision.target) ? "如果你指的是这一项，" : "";
      return [prefix + (isCredential(summary) ? text : summary)];
    });
  }
}
