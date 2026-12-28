import assert from "node:assert/strict";
import type { LlmRequest } from "../src/assistant/llm.ts";

/** Take only the live selection returned to the model for this proposal. */
export function draftChoice(req: LlmRequest) {
  const blocks = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result" && blocks[0].is_error);
  const choice = JSON.parse(blocks[0].content) as {
    code: string; agent: string; snapshot?: string;
    drafts: { target: string; state: string; priorApprovals?: string }[];
  };
  assert.equal(choice.code, "draft_target_required");
  return choice;
}
