import { createHash } from "node:crypto";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { isCredential } from "./memory.ts";

// The mobile composer attaches a quote. It can explain the request but it
// cannot supply any of the owner's source spans.
export function authoredText(raw: string) {
  return /^> [^\r\n]+\r?\n\r?\n([\s\S]+)$/.exec(raw)?.[1] ?? raw;
}

// This proves only where the owner's words occur. Astra chooses what they mean.
export function uniqueOwnerSpan(raw: string, text: string) {
  if (typeof text !== "string" || !text.trim()) return;
  const start = raw.indexOf(text);
  if (start < 0 || start !== raw.lastIndexOf(text)) return;
  return { start, end: start + text.length };
}

export const hasOwnerText = (text: string) => /[\p{L}\p{N}\p{S}]/u.test(text);

// Coverage is independent of the order Astra used to cite the excerpts.
// Each caller decides which selections may overlap.
export function coversOwnerText(raw: string, spans: readonly { start: number; end: number }[]) {
  let cursor = 0;
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    if (start > cursor && hasOwnerText(raw.slice(cursor, start))) return false;
    cursor = Math.max(cursor, end);
  }
  return !hasOwnerText(raw.slice(cursor));
}

export type AuthoredOverlap = {
  item: string;
  at: number;
  fingerprint: string;
  spans: [number, number][];
};
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

/** Keep only positions in the speaker's existing request which also
 * occur verbatim in the issued body. Moving both ends forward preserves
 * overlaps without joining adjacent but unrelated pieces of the request. */
export function authoredOverlap(question: AssistantItem, body: string): AuthoredOverlap | undefined {
  if (question.role !== "user" || isCredential(question.text) || isCredential(body)) return;
  const raw = authoredText(question.text);
  const spans: [number, number][] = [];
  let end = 0;
  for (let start = 0; start < raw.length; start++) {
    end = Math.max(end, start);
    const prior = end;
    while (end < raw.length && body.includes(raw.slice(start, end + 1))) end++;
    if (end > prior) spans.push([start, end]);
    if (end === raw.length) break;
  }
  if (spans.length) return { item: question.id, at: question.ts, fingerprint: fingerprint(question.text), spans };
}

export function matchesOverlap(ref: AuthoredOverlap, items: readonly AssistantItem[], term: string) {
  const question = items.find(i => i.id === ref.item && i.ts === ref.at && i.role === "user");
  if (!question || fingerprint(question.text) !== ref.fingerprint || isCredential(question.text)) return false;
  const raw = authoredText(question.text);
  return ref.spans.some(([start, end]) => raw.slice(start, end).includes(term));
}
