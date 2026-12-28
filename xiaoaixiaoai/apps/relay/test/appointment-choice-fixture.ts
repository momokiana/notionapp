import assert from "node:assert/strict";
import type { LlmRequest } from "../src/assistant/llm.ts";

/** Tests choose an independent addition from the same initial projection
 * as the model. Never look up an agenda row via the fixture's store. */
export function additionFor(req: LlmRequest, kind: "reminder" | "todo" | "pending", request: string) {
  const line = req.system.split("\n").find(text => text.startsWith("{") && text.includes('"additions":'));
  assert.ok(line, "missing agenda projection");
  const { snapshot } = JSON.parse(line).additions[kind];
  assert.ok(typeof snapshot === "string" && snapshot);
  return { snapshot, request };
}
