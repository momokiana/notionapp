import assert from "node:assert/strict";
import type { LlmRequest } from "../src/assistant/llm.ts";
import type { WorkChoiceRequired } from "../src/assistant/work-sources.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";

/** The requested ordinal and title are part of the test's intended reading.
 * Recover the original list ID only from the initial view sent to the model. */
export function atOwnerPosition(req: LlmRequest, title: string, index: number) {
  const visible: WorkSession["visible"] = JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
  const members = visible.flatMap(g => g.parts).filter(p => p.text === title && p.ordinal?.index === index);
  assert.equal(members.length, 1, title);
  const { source, ordinal } = members[0]!;
  return { source, position: { kind: "owner" as const, item: ordinal!.item, index } };
}

export function atQuestionPosition(visible: WorkSession["visible"], title: string, index: number) {
  const offered = visible.flatMap(g => [g.order, ...g.reference?.map(r => r.order) ?? []])
    .filter(order => order?.options[index - 1] === title);
  assert.ok(offered.length && new Set(offered.map(order => order!.item)).size === 1);
  return { kind: "question" as const, item: offered[0]!.item, index };
}

/** Read the actual tool result. The script supplies the intent and the
 * intended original excerpt, never a guessed index or hidden work ID. */
export function choiceFor(req: LlmRequest, text: string) {
  const last = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(last) && last[0]?.type === "tool_result");
  assert.equal(last[0].is_error, true);
  const feedback = JSON.parse(last[0].content) as WorkChoiceRequired["feedback"];
  assert.equal(feedback.code, "work_source_required");
  const row = feedback.choices.find(c => c.text === text);
  assert.ok(row);
  return row;
}

export function replaceIn(req: LlmRequest, original: string, next: string) {
  const matches = choiceFor(req, next).options.filter(option => option.text === original);
  assert.equal(matches.length, 1);
  return matches[0]!.source;
}

export function amendedIn(req: LlmRequest, original: string, next: string) {
  const last = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(last) && last[0]?.type === "tool_result");
  assert.ok(!last[0].is_error, last[0].content);
  const { changes } = JSON.parse(last[0].content) as {
    changes: { previous?: string; text: string; source: { id: string; version: number } }[];
  };
  const updates = changes.filter(c => c.previous === original && c.text === next);
  assert.equal(updates.length, 1);
  return updates[0]!.source;
}
