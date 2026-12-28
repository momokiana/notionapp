import type { Evidence, Job } from "./work-book.ts";
import type { Alternative, Part } from "./work-sources.ts";

type Span = [number, number];

/** Match occurrences in the original text. A shorter proposed body must
 * not erase part of an old name. Conversely a short title which only
 * occurs inside a new body isn't an independent reference to the old one. */
export function citedOutside(raw: string, term: string, bodies: readonly string[]) {
  if (!term) return false;
  const larger = bodies.filter(body => body.length > term.length && body.includes(term));
  for (let at = raw.indexOf(term); at >= 0; at = raw.indexOf(term, at + 1)) {
    if (!larger.some(body => {
      const start = raw.lastIndexOf(body, at);
      return start >= 0 && start + body.length >= at + term.length;
    })) return true;
  }
  return false;
}

// The indices refer to the original, unnormalised owner message. Merge
// overlapping occurrences, so repeated characters cannot be cut twice.
function positions(raw: string, text: string): Span[] {
  const spans: Span[] = [];
  if (!text) return spans;
  for (let at = raw.indexOf(text); at !== -1; at = raw.indexOf(text, at + 1)) {
    const last = spans.at(-1);
    if (last && at < last[1]) last[1] = at + text.length;
    else spans.push([at, at + text.length]);
  }
  return spans;
}

function relative(spans: Span[], offset: number, length: number): Span[] {
  const clipped: Span[] = [];
  for (const [a, b] of spans) {
    if (a >= offset + length) break;
    if (b > offset) clipped.push([Math.max(a - offset, 0), Math.min(b - offset, length)]);
  }
  return clipped;
}

// Explicit conditions can quote only part of a body. An occurrence outside
// the body independently supports the owner's words even after replacement.
export function subjectSpans(raw: string, body: string, authored: string) {
  if (!authored || !body) return [];
  const full = positions(authored, body);
  if (full.length) return full;
  const ranges = positions(raw, body);
  let matches: Span[] = [];
  for (let at = raw.indexOf(authored); at !== -1; at = raw.indexOf(authored, at + 1)) {
    matches = relative(ranges, at, authored.length);
    if (!matches.length) return [];
  }
  return matches;
}

/** Read-only excerpts for display. Never assign words or conditions to
 * a job here. A cited body stays intact even with internal punctuation. */
export function displayExcerpts(raw: string, anchors: readonly string[] = []) {
  const protectedCuts = new Uint8Array(raw.length + 1);
  for (const text of anchors) for (const [from, to] of positions(raw, text)) {
    protectedCuts.fill(1, from + 1, to);
    if (/[\p{Pe}\p{Pf}]/u.test(raw[to] ?? "")) protectedCuts[to] = 1;
  }
  const clauses = [];
  let start = 0;
  for (const m of raw.matchAll(/[，,。！？!?；;\r\n]+|$/gu)) {
    const end = m.index + m[0].length;
    if (end <= start || protectedCuts[end]) continue;
    clauses.push(raw.slice(start, end));
    start = end;
  }
  return clauses;
}

function remaining(n: Evidence, spans: Span[]): Evidence[] {
  if (!spans.length) return [{ ...n, subjectSpans: [] }];
  const kept: Evidence[] = [];
  let start = 0;
  for (const [a, b] of [...spans, [n.authored.length, n.authored.length] as Span]) {
    const authored = n.authored.slice(start, a);
    if (/[^\p{P}\s]/u.test(authored)) kept.push({ ...n, authored, subjectSpans: [], fragment: true });
    start = b;
  }
  return kept;
}

// Omit the exact span selected by the model. Keep the two original
// citations separate, with their own offsets. Adjacent text must never
// become an invented quotation or lose its link to the subject.
function without(n: Evidence, text: string, body: string): Evidence[] {
  const start = n.authored.indexOf(text);
  const spans = n.subjectSpans ?? positions(n.authored, body);
  const ranges: Span[] = [[0, start], [start + text.length, n.authored.length]];
  return ranges.flatMap(([a, b]) => {
    const authored = n.authored.slice(a, b);
    return /[^\p{P}\s]/u.test(authored)
      ? [{ ...n, authored, subjectSpans: relative(spans, a, b - a) }] : [];
  });
}

export function heldConditions(excerpt?: Alternative): Evidence[] {
  return excerpt?.conditions?.map((authored, i) => ({
    item: excerpt.item, at: excerpt.at, authored, subjectSpans: excerpt.conditionSpans?.[i],
  })) ?? [];
}

// A sentence containing only a title supplies no independent condition.
// Everything else is for Astra to interpret, including older citations
// whose date, deadline, location or other meaning the runtime cannot know.
function independent(n: Evidence, body: string) {
  if (n.scope || n.need === "retry" || !n.authored.trim()) return false;
  const spans = n.subjectSpans ?? positions(n.authored, body);
  return !spans.length || remaining(n, spans).length > 0;
}

export function activeConditions(job: Job) {
  const body = job.body?.text;
  return body ? job.conditions.filter(n => independent(n, body)) : [];
}

/** Check the entire selection before saving anything. The source version
 * has already been resolved by WorkChoices. Only that job's citations and
 * the selected pending excerpt are in scope, never a neighbour or history. */
export function reviewConditions(parts: Part[], selected: ReadonlyMap<Part, { job: Job }>,
  evidence: ReadonlyMap<Part, Alternative>, origin: string, raw: string) {
  const revised = new Map<Part, Evidence[]>();
  const issues = [];
  for (const [index, part] of parts.entries()) {
    const job = selected.get(part)?.job;
    if (!job?.body || part.purpose !== "life") continue;
    const body = job.body.text;
    const held = heldConditions(evidence.get(part));
    const prior = activeConditions(job);
    const previous = held.filter(n => independent(n, part.text));
    const available = [...prior, ...previous];
    const incoming = part.conditions?.some(text =>
      !available.some(n => n.item === origin && n.authored === text));
    // Invalid references are unresolved decisions too. A fully attributed
    // new condition must survive the error, without authorizing the old one.
    const cuts = new Map<Evidence, string | undefined>();
    const conflict = part.retireConditions?.some(({ item, authored, remove, basis }) => {
      const matches = available.filter(n => n.item === item && n.authored === authored);
      if (!raw.includes(basis) || matches.length !== 1 || cuts.has(matches[0]!) ||
        (item === origin && part.conditions?.includes(authored)) ||
        (remove && (authored.indexOf(remove) < 0 || authored.indexOf(remove) !== authored.lastIndexOf(remove)))) return true;
      cuts.set(matches[0]!, remove);
      return false;
    });
    if (conflict || (!part.retireConditions && ((prior.length && held.length) || (available.length && incoming)))) {
      // Do not truncate inside an exact quotation or a serialized tool
      // result. A paged search can still retrieve every complete source.
      let budget = Math.floor(20_000 / parts.length);
      const refs = (rows: Evidence[]) => rows.slice(0, 12).flatMap(({ item, authored }) => {
        const size = JSON.stringify({ item, authored }).length;
        if (size > budget) return [];
        budget -= size;
        return [{ item, authored }];
      });
      const active = refs(prior), pending = refs(previous);
      issues.push({ index, source: job.source, active, pending, ...(conflict && { mismatch: true }),
        more: available.length - active.length - pending.length });
      continue;
    }
    if (!cuts.size) continue;
    const keep = (rows: Evidence[], subject: string) => rows.flatMap(n => {
      if (!cuts.has(n)) return [n];
      const remove = cuts.get(n);
      return remove ? without(n, remove, subject) : [];
    });
    revised.set(part, [...retained(job, part.text, keep(job.conditions, body)),
      ...keep(held, part.text).filter(c => !part.conditions?.includes(c.authored))]);
  }
  return { issues, revised };
}

export function retained(previous?: Job, next?: string, conditions = previous?.conditions ?? []): Evidence[] {
  const old = previous?.body?.text;
  if (!old || old === next) return conditions;
  const result: Evidence[] = [];
  for (let i = 0; i < conditions.length;) {
    const n = conditions[i]!;
    if (n.subjectSpans) {
      result.push(...remaining(n, n.subjectSpans));
      i++;
      continue;
    }
    // Older stores split quoted bodies at internal punctuation. Locate the
    // full old span within adjacent notes from one owner utterance only.
    // Emit slices of individual notes, never a stitched owner quotation.
    let end = i;
    let combined = "";
    while (end < conditions.length) {
      const row = conditions[end]!;
      if (row.subjectSpans || row.item !== n.item || row.at !== n.at) break;
      combined += row.authored;
      end++;
    }
    const spans = positions(combined, old);
    let offset = 0;
    while (i < end) {
      const row = conditions[i++]!;
      result.push(...remaining(row, relative(spans, offset, row.authored.length)));
      offset += row.authored.length;
    }
  }
  return result;
}
