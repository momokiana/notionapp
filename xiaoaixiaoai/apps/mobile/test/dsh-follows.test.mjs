import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

// Match the existing Expo/TypeScript alias, without needing a Metro or native runtime.
const wire = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, next) { return next(specifier === "@xiaoaixiaoai/protocol" ? wire : specifier, context); },
});
const { FOLLOW_LIMIT, followsFor, observedIdle, updateFollow } = await import("../src/lib/dsh-follows.ts");
const { validDirectorySearch, validRuntimeInput, writableDshTarget } = await import("../src/lib/runtime-directory.ts");
const { effectiveAgentStatus } = await import(wire);
hook.deregister();

const HOST = "host-1";
const VIEWER = "viewer-1";
const RELAY = "https://xiaoaixiaoai.example.com";

test("following persists only stable identities and preferences, scoped to a paired phone", () => {
  const items = updateFollow([], HOST, "session-1", "follow");
  assert.deepEqual(items, [{ hostId: HOST, sessionId: "session-1", remind: false }]);
  const saved = { server: RELAY, viewer: VIEWER, items };
  assert.strictEqual(followsFor(saved, RELAY, VIEWER), items);
  assert.deepEqual(followsFor(saved, RELAY, "new-pair"), []);
  assert.deepEqual(followsFor(saved, "mock://demo", VIEWER), []);
  assert.deepEqual(followsFor(saved, null, VIEWER), []);
  assert.strictEqual(updateFollow(items, HOST, "session-1", "follow"), items);
  const next = updateFollow(items, "host-2", "session-1", "follow");
  assert.equal(next.length, 2);
  const alerted = updateFollow(next, HOST, "session-1", "remind");
  assert.deepEqual(alerted.map((x) => x.remind), [true, false]);
  assert.deepEqual(updateFollow(alerted, HOST, "session-1", "unfollow"), [next[1]]);
  assert.equal(updateFollow(items, HOST, "../wrong", "follow"), null);
  const full = Array.from({ length: FOLLOW_LIMIT }, (_, i) => ({ hostId: HOST, sessionId: `session-${i}`, remind: false }));
  assert.equal(updateFollow(full, HOST, "overflow", "follow"), null);
});

test("a manual directory search stays bounded and cannot carry a multiline instruction", () => {
  for (const title of ["", "演示项目", "预览打包", "皮肤预览", "session-1"]) assert.ok(validDirectorySearch(title));
  for (const title of ["嵌入\n指令", "a".repeat(121), "新\u200b标题"]) assert.equal(validDirectorySearch(title), false);
});

test("only an exact manual selection in the chosen project can enable a DSH message", () => {
  const target = { projectId: "project", sessionId: "one" };
  const entry = { project: { id: "project", title: "相同标题" }, session: { id: "one", canSend: true }, archived: false };
  const exact = { view: "exact", entries: [entry] };
  assert.equal(writableDshTarget(exact, target), entry);
  for (const result of [undefined, { ...exact, view: "sessions" }, { ...exact, runtime: "codex" },
    { ...exact, entries: [entry, entry] }]) assert.equal(writableDshTarget(result, target), undefined);
  for (const change of [
    { archived: true }, { runtime: "antigravity" }, { project: { ...entry.project, id: "other" } },
    { session: { ...entry.session, id: "two" } }, { session: { ...entry.session, canSend: false } },
  ]) assert.equal(writableDshTarget({ ...exact, entries: [{ ...entry, ...change }] }, target), undefined);
});

test("explicitly typed runtime drafts preserve the body and reject malformed input", () => {
  for (const text of ["继续检查\n写个小结", "请讨论这句例子，别告诉他。"]) assert.ok(validRuntimeInput(text));
  for (const text of [" ", "abc\0def", "\ud800", "a".repeat(4001)]) assert.equal(validRuntimeInput(text), false);
});

test("foreground reminder is a live idle transition, not an archive, timeout, first view or duplicate", () => {
  const entry = (id, state, archived = false, extra = {}) => ({ project: { id: "p", title: "Project" }, session: { id, title: "Example", state, canSend: false, ...extra }, archived });
  const subscribed = new Set(["a", "b"]);
  const first = observedIdle(new Map(), [entry("a", "running"), entry("b", "idle"), entry("c", "running")], subscribed);
  assert.equal(first.count, 0);
  const subBusy = observedIdle(first.observed, [entry("a", "idle", false, { subagents: 1, subagentsWorking: 1 }), entry("b", "idle", true), entry("c", "idle")], subscribed);
  assert.equal(subBusy.count, 0);
  const next = observedIdle(subBusy.observed, [entry("a", "idle", false, { subagents: 1, subagentsWorking: 0 }), entry("b", "idle", true), entry("c", "idle")], subscribed);
  assert.equal(next.count, 1);
  assert.deepEqual([...next.observed], [["a", "idle"]]);
  assert.equal(observedIdle(next.observed, [entry("a", "idle")], subscribed).count, 0);
  assert.equal(observedIdle(new Map(), [entry("a", "idle")], subscribed).count, 0);
});

test("effectiveAgentStatus promotes paused or done parent with working subagents to working unless blocked", () => {
  assert.equal(effectiveAgentStatus({ status: "idle", subagentsWorking: 1 }), "working");
  assert.equal(effectiveAgentStatus({ status: "done", subagentsWorking: 2 }), "working");
  assert.equal(effectiveAgentStatus({ status: "blocked", subagentsWorking: 2 }), "blocked");
  assert.equal(effectiveAgentStatus({ status: "done", subagentsWorking: 0 }), "done");
  assert.equal(effectiveAgentStatus({ status: "idle" }), "idle");
});
