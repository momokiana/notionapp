import assert from "node:assert/strict";
import test from "node:test";
import { decode, model } from "./acceptance/astra-cli.ts";

// No CLI or network. Only verify the adapter boundary used for live runs.
const header = ["model:  " + model, "provider: openai", "reasoning effort: xhigh"].join("\n");
const tools = [{ name: "inspect", description: "", input_schema: {} }];
const request = { system: "", messages: [], tools };
const call = { name: "inspect", arguments: '{"field":"sample"}' };
const encode = (calls: unknown[], text = "") => JSON.stringify({ calls, text });

test("the live acceptance transport rejects a different model, provider, effort or invalid response", () => {
  for (const invalid of ["", header.replace(model, "another"), header.replace("xhigh", "low"),
    header.replace("openai", "other")]) {
    assert.throws(() => decode(request, invalid, encode([], "hello")), /did not validate/);
  }
  for (const invalid of ["not-json", encode([]), encode([{ ...call, arguments: "[]" }]),
    encode([{ ...call, arguments: "do-not-print" }])]) {
    assert.throws(() => decode(request, header, invalid), { message: "Astra CLI model header or response did not validate" });
  }
  assert.throws(() => decode({ ...request, tools: [] }, header, encode([call])), /did not validate/);
});

test("the live acceptance transport preserves text and function arguments for product authorization", () => {
  const text = '{"verdict":"skip"}';
  const result = decode(request, header, encode([], text));
  assert.deepEqual(result, { content: [{ type: "text", text }], model, stopReason: "end_turn" });
  const calls = decode(request, header, encode([call, { ...call, name: "undeclared" }]));
  assert.equal(calls.stopReason, "tool_use");
  const [a, b] = calls.content;
  assert.ok(a?.type === "tool_use" && b?.type === "tool_use");
  assert.deepEqual(a.input, { field: "sample" });
  assert.notEqual(a.id, b.id);
  assert.equal(b.name, "undeclared");
});
