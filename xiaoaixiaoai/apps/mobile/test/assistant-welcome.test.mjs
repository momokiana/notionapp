import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { setImmediate as settle } from "node:timers/promises";
import { create } from "./helpers/imperative-store.mjs";

// Exercise the real assistant REST/socket coordinator with a paired phone
// and controlled responses. The network and native APIs are not involved.
let phone = { server: "https://example.invalid", deviceId: "a" };
let onPair;
const calls = [];
const ports = {
  create,
  useSettings: { getState: () => phone, subscribe: cb => { onPair = cb; } },
  loadToken: async () => null,
  mockAssistant: { bind() {} },
  isMockServer: () => false,
  exchange: (_server, path) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ path, answer: body => resolve({ res: { ok: true }, body }) });
    return promise;
  },
};
globalThis.welcomePorts = ports;
const stub = "data:text/javascript," + encodeURIComponent(
  "export const { " + Object.keys(ports).join(", ") + " } = globalThis.welcomePorts;",
);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "@xiaoaixiaoai/protocol") return next(new URL("../../../packages/protocol/src/index.ts", import.meta.url).href, context);
    if (name === "./assistant-sync") return next("./assistant-sync.ts", context);
    return ["zustand", "./store", "./auth", "./response", "./mock"].includes(name)
      ? { shortCircuit: true, url: stub }
      : next(name, context);
  },
});
const { setMemoryEditorOpen, loadMemories, onAssistantFrame, loadAssistant, useAssistant, applyAssistantState } =
  await import("../src/lib/assistant.ts");
hooks.deregister();
delete globalThis.welcomePorts;

const current = useAssistant.getState;
const base = { items: [], reminders: [], ready: true };
const withCue = { ...base, welcome: { topic: "game", expiresAt: 200 } };

test("memory change clears the welcome before I/O and a stale read cannot restore it", async () => {
  applyAssistantState(withCue);
  const old = loadAssistant();
  await settle();
  const previous = calls.shift();
  onAssistantFrame({ type: "assistant_memories" });
  assert.equal(current().welcome, undefined);
  await settle();
  assert.deepEqual(calls.map(c => c.path), ["/v1/assistant"]);
  calls.shift().answer(base);
  await settle();
  previous.answer(withCue);
  await old;
  assert.equal(current().welcome, undefined);
  assert.deepEqual(current().memories, []);
});

test("profile changes and pairing changes cannot retain the old topic", async () => {
  applyAssistantState(withCue);
  onAssistantFrame({ type: "assistant_profile", profile: { name: "测试", autoMemory: false } });
  assert.equal(current().welcome, undefined);
  await settle();
  const previous = phone;
  phone = { ...phone, deviceId: "b" };
  onPair(phone, previous);
  calls.shift().answer(withCue);
  await settle();
  assert.equal(current().welcome, undefined);
  assert.equal(current().profile, null);
});

test("memory editor releases the prior search and rejects its late response", async () => {
  setMemoryEditorOpen(true);
  const result = loadMemories({ q: "私密" });
  await settle();
  const search = calls.shift();
  assert.ok(search.path.includes(encodeURIComponent("私密")));
  setMemoryEditorOpen(false);
  search.answer({ memories: [{ content: "private" }], total: 1 });
  await result;
  assert.deepEqual(current().memories, []);
  assert.equal(current().memoriesTotal, 0);
  setMemoryEditorOpen(true);
  onAssistantFrame({ type: "assistant_memories" });
  await settle();
  assert.deepEqual(calls.map(c => c.path), ["/v1/assistant", "/v1/assistant/memories?limit=500"]);
  calls.shift().answer(base);
  calls.shift().answer({ memories: [], total: 0 });
  await settle();
  setMemoryEditorOpen(false);
});
