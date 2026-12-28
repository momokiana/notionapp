import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedInQuiet } from "../src/assistant/voice-context.ts";

test("only structured notice metadata participates in quiet exceptions", () => {
  assert.equal(allowedInQuiet({kind:"progress"}),false);
  assert.equal(allowedInQuiet({kind:"reminder"}),true);
  assert.equal(allowedInQuiet({kind:"progress",verdict:"decide"}),true);
  assert.equal(allowedInQuiet({kind:"progress",verdict:"failed"}),true);
});
