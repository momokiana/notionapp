import { coversOwnerText, hasOwnerText, uniqueOwnerSpan } from "./authored-text.ts";
import { ChoiceRequired } from "./tool-choice.ts";
import { checkBody } from "./draft-controls.ts";
import type { Citation, Part } from "./work-sources.ts";

/** Only the selected instruction, never the excluded passages, crosses into
 * the writer. A retry has a fresh instruction and a separately scoped source. */
export type DraftScope = { apart?: string[]; resume?: string };
export type DraftInstruction = { instruction: string; previousInstruction?: string };

export function validApart(input: unknown): input is string[] {
  return Array.isArray(input) && input.length > 0 && input.length <= 16 &&
    input.every(s => typeof s === "string" && !!s.trim() && s.length <= 4000);
}

function incomplete(): never {
  throw new ChoiceRequired("还没核对完整的拟稿要求，未拟稿。", {
    code: "draft_instruction_required",
    instruction: "通读本人本轮原话，若没有要求拟稿、已放下或只是引用，不再提案。instruction 逐字选取给该收件人的完整连续要求，保留前后所有限定、否定和改口。续办旧 instruction 时用 resume 选取本轮完整续办要求。其他事项未覆盖的独立私事或附言逐段放入 apart，不得排除相关限制。每段须能唯一定位，无需标点。重试也不能把排除的内容交给收件人。不能安全分开就先核对。",
  });
}

const locate = (raw: string, text: string) => uniqueOwnerSpan(raw, text) ?? incomplete();

type Span = { start: number; end: number };
type Use = { part: Part; scope?: DraftScope; saved?: boolean };
const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

function instructionRange(raw: string, text: string, scope: DraftScope = {}) {
  const { apart = [], resume } = scope;
  if (resume !== undefined) {
    if (raw.includes(text)) incomplete();
    checkBody(resume, 2000);
  }
  const current = resume ?? text;
  if (!hasOwnerText(current)) incomplete();
  const selected = locate(raw, current);
  const covered = [selected];
  const excluded = apart.map(passage => {
    const span = locate(raw, passage);
    if (covered.some(other => overlaps(span, other))) incomplete();
    covered.push(span);
    return span;
  });
  return { current, selected, covered, excluded };
}

function accountForPeers(raw: string, range: ReturnType<typeof instructionRange>, others: readonly Citation[]) {
  const { selected, current, covered } = range;
  const privateRanges: Span[] = [];
  for (const peer of others) {
    const phrase = peer.text;
    if (!phrase || (peer.purpose === "instruction" && current === phrase)) continue;
    const span = uniqueOwnerSpan(raw, phrase);
    if (!span) continue;
    if (overlaps(span, selected)) incomplete();
    // A sibling accounts for its own words only. Never absorb adjoining
    // restrictions or personal context into a short title or condition.
    covered.push(span);
    if (peer.purpose === "life" || peer.purpose === "notification") privateRanges.push(span);
  }
  return privateRanges;
}

/** One owner turn, including replaced plans and retries via ask/update.
 * These offsets can only narrow disclosure. They never grant authority,
 * identify a recipient, become a work source or outlive this session. */
export class DraftBoundaries {
  private readonly raw: string;
  private readonly excluded: Span[] = [];
  private readonly selections: (Span & { complete: boolean })[] = [];

  constructor(raw: string) { this.raw = raw; }

  private admitted(text: string, excluded: Span[], reselect = false) {
    if (!this.selections.length && !excluded.length) return;
    const raw = this.raw;
    // Distinct occurrences may be used independently. A previous turn's
    // quote is checked against its own job and version, not these offsets.
    for (let start = raw.indexOf(text); start >= 0; start = raw.indexOf(text, start + 1)) {
      const span = { start, end: start + text.length };
      if (excluded.some(b => overlaps(span, b))) continue;
      // An incomplete first proposal can be corrected by assigning the
      // remaining aside explicitly, never by handing the writer everything.
      if (this.selections.some(b => overlaps(span, b) && (b.complete || !reselect) &&
          (hasOwnerText(raw.slice(start, b.start)) || hasOwnerText(raw.slice(b.end, span.end))))) continue;
      return;
    }
    incomplete();
  }

  check(uses: readonly Use[], context: readonly Citation[] = []) {
    const raw = this.raw;
    const instructions = uses.flatMap(({ part, scope, saved }) => !saved && part.purpose === "instruction"
      ? [{ ...instructionRange(raw, part.text, scope), recipients: part.recipients! }] : []);
    const current = uses.map(({ part, scope }) => ({ purpose: part.purpose, text: scope?.resume ?? part.text }));
    const peers = [...current, ...context];
    const hidden = instructions.flatMap(r => [...r.excluded, ...accountForPeers(raw, r, peers)]);
    const excluded = [...this.excluded, ...hidden];
    for (const { part, scope } of uses) {
      if (part.purpose === "life") continue;
      const text = scope?.resume ?? part.text;
      if (raw.includes(text)) this.admitted(text, excluded, scope?.apart?.some(hasOwnerText));
      for (const condition of part.conditions ?? [])
        if (raw.includes(condition)) this.admitted(condition, excluded);
    }
    // Keep explicit exclusions private across all subsequent proposals.
    for (const span of hidden)
      if (!this.excluded.some(b => b.start === span.start && b.end === span.end)) this.excluded.push(span);
    const complete = instructions.every(r => coversOwnerText(raw, r.covered));
    for (const { selected } of instructions) {
      const prior = this.selections.find(b => b.start === selected.start && b.end === selected.end);
      if (prior) prior.complete ||= complete;
      else this.selections.push({ ...selected, complete });
    }
    if (!complete) incomplete();

    // Only the working Astra sees this preflight, before commit. Keep the
    // ordered original once, including what the isolated writer won't see.
    if (!instructions.length) return "";
    const segments: { text: string; writers: string[] }[] = [];
    const cuts = [...new Set([0, raw.length, ...instructions.flatMap(r => [r.selected.start, r.selected.end])])].sort((a,b) => a-b);
    for (let i = 1; i < cuts.length; i++) {
      const start = cuts[i - 1]!, end = cuts[i]!;
      const writers = instructions.flatMap(r => overlaps({ start, end }, r.selected) ? r.recipients : []);
      segments.push({ text: raw.slice(start, end), writers });
    }
    if (segments.length === 1) return "";
    return "\n提交前按顺序通读本轮本人原话，writers 只标明这段会交给谁的拟稿器，空数组表示不交给拟稿器。分段不能证明本人要求拟稿。逐项核对略过的前后文里是否有否定、限定、举例或改口。若已放下或只是讨论，不提交这份提案。其余事项可单独重提。\n" +
      JSON.stringify(segments);
  }
}

export function draftInstruction(text: string, resume?: string): DraftInstruction {
  return resume ? { instruction: resume, previousInstruction: text } : { instruction: text };
}
