import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { catalogFor } from "../src/assistant/capability-catalog.ts";

const root = new URL("../src/assistant/", import.meta.url);
const modules = new Map(
  readdirSync(root)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => [name, stripTypeScriptTypes(readFileSync(new URL(name, root), "utf8"))]),
);
// Ignore erased type imports. A port can use another component's contract
// without loading that component or acquiring a reference to its state.
const edges = new Map(
  [...modules].map(([name, js]) => [
    name,
    Array.from(js.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']\.\/([^"']+\.ts)["']/g), (m) => m[1]!),
  ]),
);

test("assistant runtime dependencies never cycle back to the conversation owner", () => {
  const done = new Set<string>();
  function visit(name: string, path: string[]) {
    assert.ok(!path.includes(name), [...path, name].join(" -> "));
    if (done.has(name)) return;
    for (const next of edges.get(name) ?? []) {
      assert.notEqual(next, "assistant.ts", name);
      visit(next, [...path, name]);
    }
    done.add(name);
  }
  for (const name of modules.keys()) visit(name, []);
});
test("outbound requests and durable state each have a single writer", () => {
  function writer(pattern: RegExp, owner: string) {
    const found = [...modules].filter(([, js]) => pattern.test(js)).map(([name]) => name);
    assert.deepEqual(found, [owner], pattern.source + " has writers " + found.join(", "));
  }
  writer(/["']runtimeSessions\.(?:submit|receipt)["']/, "original-delivery.ts");
  writer(/\.putSetting\(\s*["']affairs["']/, "agenda.ts");
  writer(/\.putSetting\(\s*["']assistantBriefing["']/, "daily-briefing.ts");
  writer(/\.putSetting\(\s*["']assistantProjects["']/, "project-desk.ts");
  writer(/\.put(?:Supervision)\(/, "supervisions.ts");
  writer(/\.putReminder\(/, "reminder-book.ts");
  writer(/\.putNotice\(/, "notice-publisher.ts");
  writer(/\.putAssistantItem\(/, "assistant-thread.ts");
  writer(/\.replaceAssistantItems\(/, "assistant-thread.ts");
  writer(/\.writeAssistantWork\(/, "work-book.ts");
});

test("the catalog binds each tool to an explicit service and narrows event access before dispatch", () => {
  const options = {active:false, supervision:false, voice:true, memory:true, ledger:true};
  const owner = catalogFor(options);
  const allow = new Set([...owner.keys(), "follow_up_agent", "confirm_action", "not_registered"]);
  assert.ok(!owner.has("follow_up_agent") && !owner.has("confirm_action"));
  const wake = catalogFor({...options, active:true, allow});
  assert.deepEqual([...wake.keys()].sort(), ["list_agents","read_agent"]);
  const delegated = catalogFor({...options, active:true, supervision:true, allow});
  assert.deepEqual([...delegated.keys()].sort(), ["follow_up_agent","list_agents","read_agent","stop_supervision"]);
  assert.ok([...catalogFor({...options, memory:false, ledger:false, voice:false}).values()]
    .every(e => !["memory","ledger","voice"].includes(e.service)));
  assert.equal(owner.get("commit_plan")?.effect, "control");
  assert.equal(owner.get("finish_turn")?.effect, "reply");
  for (const [name, entry] of owner) {
    assert.equal(entry.definition.name, name);
    assert.equal(entry.definition.input_schema.additionalProperties, false, name);
    if (entry.history) assert.ok(entry.effect === "read" || ["load_tools","recall_conversation","finish_turn"].includes(name));
    if (entry.effect === "read") assert.ok(entry.label, name);
  }
  assert.doesNotMatch(modules.get("model-turn.ts")!, /\.apply\(|\.resolve\(|\.decide\(|\.putSetting\(/);
});
test("the tool loop has no text router, local planner or model fallback", () => {
  for (const file of ["intent","offline-requests","project-grant","project-question","owner-evidence","dialogue",
    "desktop-access","memory-dialogue","request-clauses","spoken-time","companion","draft-interruption","conversation-reply","expression-source"]) {
    assert.ok(!modules.has(file + ".ts"), file);
  }
  for (const file of ["permissions.ts", "capabilities.ts"]) {
    assert.doesNotMatch(modules.get(file)!, /userText|authoredText|\.text\b|ownerQuestion|new RegExp|\.test\(/);
  }
  for (const file of ["model-turn.ts", "owner-turn.ts", "owner-planning.ts", "voice-turns.ts", "wake-engine.ts"]) {
    assert.doesNotMatch(modules.get(file)!, /\b(?:planRequest|extractWork|kindOf|makeLlm|localCompanion|parseWake|offline)\b/);
  }
  assert.match(modules.get("model-turn.ts")!, /access\.authorize/);
  assert.doesNotMatch(modules.get("tool-definitions.ts")!, /confirm_action|send_to_agent|set_ask_first/);
});
