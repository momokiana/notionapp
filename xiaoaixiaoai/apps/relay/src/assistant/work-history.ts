import { createHash } from "node:crypto";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import type { Evidence, Grants, Group, Job } from "./work-book.ts";
import { authoredText } from "./conversation-context.ts";
import { isCredential } from "./memory.ts";

// A previous name explains a change, but can never be claimed as a work
// source. Retain only a pointer into the owner's existing transcript. Its
// removal, replacement or loss of a grant must make the name unreadable.
export type PreviousName = {
  item: string;
  at: number;
  start: number;
  length: number;
  fingerprint: string;
  version: number;
  grants: Grants;
  /** Fingerprint of the next title's exact source span, when recorded. */
  following?: string;
};

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export function titleOf(ref: PreviousName, items: readonly AssistantItem[]) {
  const item = items.find(i => i.id === ref.item && i.ts === ref.at && i.role === "user");
  if (!item || digest(item.text) !== ref.fingerprint ||
      !Number.isSafeInteger(ref.start) || ref.start < item.text.length - authoredText(item.text).length ||
      !Number.isSafeInteger(ref.length) || ref.length < 1 || ref.start + ref.length > item.text.length) return;
  return item.text.slice(ref.start, ref.start + ref.length);
}

export function spanOf({ item, at, start, length, fingerprint }: PreviousName) {
  return digest(JSON.stringify([item, at, start, length, fingerprint]));
}

export function workTitle(job: Job, items: readonly AssistantItem[]) {
  if (!job.body) return;
  const item = items.find(i => i.id === job.from.item && i.ts === job.from.at);
  return nameAt(item, job.body.text, job.source.version, job.grants, job.from.offset);
}

// Versions advance for pauses, reservations and other non-title changes.
// Walk back to the first gap. Older pointers predate the adjacent span
// witness and still require every retained source and its exact version.
export function titleChain(history: PreviousName[], version: number, items: readonly AssistantItem[],
  allowed: (grants: Grants) => boolean, next?: PreviousName) {
  const rows: { ref: PreviousName; text: string }[] = [];
  if (!Number.isSafeInteger(version) || version < 1) return rows;
  for (let i = history.length - 1; i >= 0; i--) {
    const ref = history[i]!;
    if (!allowed(ref.grants) || !Number.isSafeInteger(ref.version) || ref.version < 1 ||
        ref.version > version || (ref.following && (!next || ref.following !== spanOf(next)))) break;
    const text = titleOf(ref, items);
    if (!text || isCredential(text)) break;
    rows.push({ ref, text });
    next = ref;
    version = ref.version - 1;
  }
  return rows;
}

export function previousNames(job: Job, items: readonly AssistantItem[], allowed: (grants: Grants) => boolean) {
  if (!job.names?.length) return [];
  const title = workTitle(job, items);
  return title ? titleChain(job.names, title.version - 1, items, allowed, title) : [];
}

/** Index only completed, independent life receipts from this owner's book.
 * A duplicate create can have a receipt for an existing row. Never use the
 * title as a join key, or assume one row per job or one job per row. */
export function lifeReceipts(owned: Group[]) {
  const jobs = new Map<string, Job[]>();
  for (const group of owned) for (const job of group.jobs) {
    if (job.state !== "completed" || job.processing || job.verify || job.body?.purpose !== "life" ||
        job.grants.length || job.body.recipients?.length) continue;
    for (const receipt of job.receipts ?? []) {
      if (!receipt.id || receipt.grants.length) continue;
      const list = jobs.get(receipt.id) ?? [];
      list.push(job);
      jobs.set(receipt.id, list);
    }
  }
  return jobs;
}

export function nameAt(original: AssistantItem | undefined, text: string, version: number, grants: Grants,
  offset?: number): PreviousName | undefined {
  if (!original || original.role !== "user" || !text) return;
  const raw = authoredText(original.text);
  const index = offset ?? raw.indexOf(text);
  if (!Number.isSafeInteger(index) || index < 0 || !raw.startsWith(text, index)) return;
  return { item: original.id, at: original.ts, start: original.text.length - raw.length + index,
    length: text.length, fingerprint: digest(original.text), version, grants };
}

// The owner explicitly attributed this excerpt to this job. Never go back
// to a whole turn or a neighbouring clause to fill in missing context.
function conditionSpan(n: Evidence, job: Job, items: readonly AssistantItem[]) {
  if (!job.body || n.scope || n.directory || n.fragment || n.subjectSpans?.length || n.need === "retry" ||
      !n.authored.trim() || n.authored.length > 500 || n.authored.includes(job.body.text) || isCredential(n.authored)) return;
  const item = items.find(i => i.id === n.item && i.ts === n.at);
  const ref = nameAt(item, n.authored, job.source.version, []);
  if (n.originalFingerprint && ref?.fingerprint !== n.originalFingerprint) return;
  return ref && spanOf(ref);
}

/** Handoff seals the surviving individual conditions. The independent
 * retirement index never participates in this projection. On older jobs
 * the stored excerpt still needs the exact author, item and time. */
export function completedConditions(job: Job, title: PreviousName, items: readonly AssistantItem[], dueAt?: number) {
  const { citations, schedule } = job;
  if (citations && citations.title !== spanOf(title)) return [];
  const retained = new Set(citations?.conditions);
  const obsolete = schedule && schedule !== "review" && schedule.dueAt !== (dueAt ?? null) ? schedule.basis : [];
  return job.conditions.filter(n => {
    if (obsolete.some(c => c.item === n.item && c.authored === n.authored)) return false;
    const span = conditionSpan(n, job, items);
    return !!span && (!citations || retained.has(span));
  });
}

/** A later lookup may cross the handoff only through the exact receipt
 * this job completed with. Another row with the same title is unrelated. */
export function retiredHandoff(job: Job, title: PreviousName) {
  return digest(JSON.stringify([job.source, spanOf(title), job.receipts, job.retired?.map(r => r.binding)]));
}

/** Capture replacements and handoff in the same optimistic writes as
 * their new versions. Pauses and retries add no history. */
export function recordWorkHistory(before: Group | undefined, after: Group, items: readonly AssistantItem[]) {
  for (const next of after.jobs) {
    const prior = before?.jobs.find(j => j.source.id === next.source.id);
    // Seal at first attribution. An edit to the transcript between that
    // point and withdrawal must not become the original by retaining a
    // common substring. Slices carry their original fingerprint forward.
    if (next.body?.purpose === "life" && !next.grants.length && next.state === "open" &&
        next.conditions.length && prior?.conditions !== next.conditions) {
      const known = new Set(prior?.conditions.map(n => n.item));
      next.conditions = next.conditions.map(n => {
        if (known.has(n.item) || n.scope || n.directory || n.fragment || n.need === "retry") return n;
        const item = items.find(i => i.id === n.item && i.ts === n.at && i.role === "user");
        return item && authoredText(item.text).includes(n.authored)
          ? { ...n, originalFingerprint: digest(item.text) } : n;
      });
    }
    if (prior && prior.state !== "completed" && next.state === "completed" &&
        next.body?.purpose === "life" && (next.conditions.length || next.retired?.length)) {
      const title = workTitle(next, items);
      next.citations = { title: title ? spanOf(title) : "", conditions: next.conditions.flatMap(n => {
        const span = conditionSpan(n, next, items);
        return span ? [span] : [];
      }), ...(title && next.retired?.length && { retired: retiredHandoff(next, title) }) };
    }
    if (!prior?.body || !next.body || prior.body.text === next.body.text ||
        prior.source.version >= next.source.version) continue;
    const ref = workTitle(prior, items);
    const replacement = workTitle(next, items);
    if (!ref || !replacement) {
      delete next.names;
      continue;
    }
    const names = previousNames(prior, items, () => true).map(n => n.ref).reverse();
    next.names = [...names, { ...ref, following: spanOf(replacement) }];
  }
}

export function authorizedNames(job: Job, valid: (grants: Grants) => boolean) {
  const names = job.names;
  if (!names) return;
  // No shortcut across a private intermediate revision.
  for (let i = names.length - 1; i >= 0; i--)
    if (!valid(names[i]!.grants)) return names.slice(i + 1);
  return names;
}
