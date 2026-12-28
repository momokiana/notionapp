import { projectFor, projectName, type ProjectView } from "./project-bindings.ts";
import { noEmoji } from "./speech.ts";
import { change, withQuestion, type Group, type Job, type QuestionOrder } from "./work-book.ts";
import { displayed } from "./work-positions.ts";
import { isSource, stale, type Part } from "./work-sources.ts";
import { scheduleView } from "./work-schedule.ts";
import { materialQuote } from "./tool-material.ts";

export const questionNeeds = [
  "recipient", "time", "times", "time_and_recipient", "selection", "details", "date", "period", "intent", "session", "defer",
] as const;
export type Need = typeof questionNeeds[number];
export type Question = {
  text: string;
  /** The cited words are what the owner is being asked to allocate to
   * the displayed subjects, not evidence that any subject adopted them. */
  assignment?: string;
  order?: { options: string[]; focus?: string; keys: string[]; targets: Part[] };
};
export type QuestionTerms = ReadonlyMap<Part, readonly string[]>;

/** Resolve time questions against the versions about to be saved. A
 * bound time is a condition, never evidence that a reminder was set.
 * Retain the exact display order for subsequent ordinal references. */
function timeQuestion(need: Need | undefined, question: Question, rows: Job[], now: number) {
  if (need !== "time" && need !== "times" && need !== "date" && need !== "period") return;
  const { order } = question;
  if (order ? need !== "times" : rows.length !== 1) return;
  if (rows.some(job => job.body?.purpose !== "life" || job.unresolved?.length || job.processing || job.verify)) return;
  const times = rows.map(job => {
    const value = scheduleView(job);
    if (!value || value === "review" || !value.at) return;
    if (typeof value.at !== "string")
      return need === "time" || need === "times" ? value.at.in_minutes + " 分钟后" : undefined;
    const bound = job.schedule;
    if (bound && bound !== "review" && bound.dueAt && bound.dueAt > now) return value.at.replace("T", " ");
  });
  if (!times.some(Boolean)) return;
  if (!order) return materialQuote(rows[0]!.body!.text, 60) + "的时间已记下，暂定 " + times[0] + "，尚未安排。";
  const missing = times.filter(t => !t).length;
  const summary = rows.map((_, i) => quote(order.options[i]!) + (times[i] ? "暂定 " + times[i] : "时间待定"));
  return summary.join("，") + "。" + (missing ? (missing === 1 ? "还没定的那件想定在几点？" : "待定的几件分别想定在几点？") : "还没有安排。");
}

/** Save the question and any unanswered term together. Only the full
 * display depends on all participants. A single job holds its own place
 * and the cited condition, never siblings, their names or the whole turn. */
export function attachQuestion(question: Question, need: Need | undefined, subjects: Part[],
  origin: { id: string; ts: number }, groups: Group[], ready: (group: Group) => Job[],
  touched: ReadonlyMap<Part, string>, versions: ReadonlyMap<string, number>, field?: unknown) {
  const targets = question.order?.targets;
  const involved = targets?.length ? targets : subjects;
  const ids = new Set(involved.map(p => touched.get(p) ?? (isSource(p.source) ? p.source.id : undefined)));
  const members = groups.flatMap(g => ready(g).filter(j => ids.size ? ids.has(j.source.id) : !j.body));
  if (!question.order) {
    const asked = members.filter(j => j.body?.purpose === "life" &&
      (!field || typeof field === "string" && j.body.text.includes(field)));
    question.text = timeQuestion(need, question, asked, origin.ts) ?? question.text;
    return;
  }
  const { focus, options, keys } = question.order;
  const anchor = groups.find(g => g.jobs.some(j => members.includes(j)));
  if (!anchor) throw stale();
  const order: QuestionOrder = { item: origin.id, at: origin.ts, need, focus, options: [...options],
    scope: members.map(j => j.source), grants: keys.map(key => [key, versions.get(key)!]) };
  const rows = displayed(order, new Map(members.map(j => [j.source.id, j])));
  if (question.assignment && !rows) throw stale();
  order.grants = [...new Map([...order.grants, ...members.flatMap(j => j.grants)])];
  if (rows) {
    question.text = timeQuestion(need, question, rows, origin.ts) ?? question.text;
    order.addressed = true;
    const replacements = new Map(rows.map((job, index) => {
      const pending = question.assignment ? holdCondition(job, order, question.assignment) : job;
      return [job, withQuestion(pending, order, index + 1)];
    }));
    order.scope = members.map(job => replacements.get(job)!.source);
    for (const group of groups) group.jobs = group.jobs.map(job => replacements.get(job) ?? job);
  }
  anchor.order = order;
}

function holdCondition(job: Job, order: QuestionOrder, text: string): Job {
  if (job.body?.purpose !== "life") throw stale();
  return change(job, order.at, { unresolved: [...job.unresolved ?? [], {
    purpose: "life", text: job.body.text, item: order.item, at: order.at,
    boundTo: job.source.id, conditionOnly: true, unassigned: true,
    conditions: [text], conditionSpans: [[]],
  }] });
}

const invalid = () => new Error("请指定缺少的字段，焦点和选项只能引用本人原话、待补片段或获准的会话。");

export function requestedField(field: unknown): Need | undefined {
  if (field === undefined) return;
  if (!questionNeeds.some(value => value === field)) throw invalid();
  return field as Need;
}

function quote(value: string) {
  if (!value.trim() || value.length > 60 || /[「」\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || noEmoji(value) !== value)
    throw invalid();
  return "「" + value + "」";
}

function alternatives(options: string[]) {
  if (new Set(options).size !== options.length || options.join("").length > 104) throw invalid();
  return options.slice(0, -1).join("、") + "，还是" + options.at(-1);
}

/** The model chooses the information it needs and the scope of the
 * question. Only owner citations and current directory labels fill its
 * variable slots. None of these are an assertion about business state. */
export function ownerQuestion(
  input: Record<string, unknown>, raw: string,
  view: Pick<ProjectView, "agents" | "links">, versions: ReadonlyMap<string, number>,
) {
  const need = requestedField(input.need);
  const { focus, options } = input;
  if (focus !== undefined && typeof focus !== "string") throw invalid();
  if (options !== undefined && (!Array.isArray(options) || options.length < 2 || options.length > 4 ||
    options.some(v => typeof v !== "string" || !v.trim()) || new Set(options).size !== options.length)) throw invalid();

  return (parts: Part[], terms?: QuestionTerms): Question => {
    if (!need && !parts.length && !focus && !options) throw invalid();
    const citation = (value: string) => {
      if (!raw.includes(value) && !parts.some(part => part.text.includes(value))) throw invalid();
      return quote(value);
    };
    const subject = focus === undefined ? "" : citation(focus);
    const prefix = subject ? subject + "，" : "";
    const focused = parts.filter(p => focus && p.text.includes(focus));
    const formatted = (text: string, targets: Part[] = [], keys: string[] = []): Question => {
      if (!options) return { text };
      return { text, order: { options: [...options], focus, keys, targets: [...new Set([...focused, ...targets])] } };
    };
    if (need === "recipient" || need === "time_and_recipient" || need === "session") {
      const audience = parts.filter(p => p.recipients);
      const selected = focused.filter(p => p.recipients);
      const recipients = selected.length ? selected : audience;
      const groups = recipients.map(p => p.recipients!);
      const shared = groups.length && groups.every(g => g.join("\n") === groups[0]!.join("\n")) ? groups[0] : undefined;
      const keys: string[] = options ?? (shared && shared.length <= 4 ? shared : []);
      const labels = keys.map(key => {
        if (!versions.has(key) || (groups.length && !groups.every(g => g.includes(key)))) throw invalid();
        const agents = view.agents().filter(a => a.key === key && !a.isShell);
        if (agents.length !== 1) throw invalid();
        const agent = agents[0]!;
        const link = projectFor(view.links(), agent);
        return quote(link ? projectName(link) : agent.title ?? "");
      });
      if (!options && new Set(labels).size !== labels.length) {
        if (need === "session") return formatted(prefix + "想看哪个项目的哪个会话？");
        return formatted(prefix + (need === "time_and_recipient" ? "想几点收到提醒，话想捎给" : "这句话想捎给") +
          "哪个项目的哪位？");
      }
      const choices = labels.length > 1 ? alternatives(labels) : labels[0];
      const end = labels.length === 1 ? "吗？" : "？";
      if (need === "session") return formatted(prefix + "想看" + (choices ?? "哪个会话") + end, recipients, keys);
      const start = need === "time_and_recipient" ? "想几点收到提醒，话想捎给" : "这句话想捎给";
      return formatted(prefix + start + (choices ?? "谁") + end, recipients, keys);
    }
    if (options) {
      if (need === "defer") throw invalid();
      // With a single named subject, offer only its own known alternatives.
      // The option is a quote, not a new or amended condition.
      const known = focused.length === 1 && need === "selection" ? terms?.get(focused[0]!) : undefined;
      const labels = options.map(v => known?.some(s => s.includes(v)) ? quote(v) : citation(v));
      const choices = alternatives(labels);
      const list = labels.slice(0, -1).join("、") + "和" + labels.at(-1);
      const targets = parts.filter(p => options.some(v => p.text.includes(v)));
      if (need === "selection") {
        if (known && options.every(v => known.some(s => s.includes(v))))
          return formatted(prefix + "你想用" + choices + "？");
        const question = formatted(prefix + list + "，你想选哪些？也可以都选。", targets);
        if (focus && !focused.length && raw.includes(focus) && targets.length > 1 &&
            targets.every(p => p.purpose === "life")) {
          if (targets.some(p => p.conditions?.some(text => text.includes(focus)))) throw invalid();
          question.assignment = focus;
        }
        return question;
      }
      if (need === "times") return formatted(prefix + list + "，分别想定在几点？", targets);
      return formatted(prefix + "你想选" + choices + "？", targets);
    }
    switch (need) {
      case "time": return formatted(subject ? subject + "想定在几点？" : "希望几点提醒你？");
      case "times": return formatted(prefix + "这几件事分别想定在几点？");
      case "defer": return formatted(subject ? subject + "这件事，等你想好了再告诉我就好。" : "等你想好了再告诉我就好。");
      case "period": return formatted(prefix + "你说的是上午，还是下午？");
      case "date": return formatted(prefix + "是哪天？");
      case "intent": return formatted(prefix + "你想先看看进展，还是让我拟一份回复？");
      case "selection": return formatted(prefix + "你想先处理哪一件？");
      case "details":
      case undefined: return formatted(prefix + "你想怎么安排？");
    }
  };
}
