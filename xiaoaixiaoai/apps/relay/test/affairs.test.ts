import test from "node:test";
import assert from "node:assert/strict";
import type { Affair, Agent, ConvEvent } from "@xiaoaixiaoai/protocol";
import { changeAffair, deadline, observe, followHistory } from "../src/assistant/affairs.ts";

const start = Date.parse("2026-01-05T01:00:00Z");
const agent: Agent = {
  key: "d/runtime:test",
  deviceId: "d",
  source: "runtime",
  harness: "codex",
  localId: "test",
  sessionKey: "one",
  title: "重构",
  where: "示例",
  isShell: false,
  status: "idle",
  originalWindow: true,
  updatedAt: start,
};
const base: Affair = {
  id: "f",
  kind: "follow",
  agent: agent.key,
  session: "one",
  turnId: "new",
  state: "waiting",
  text: "存档",
  createdAt: start,
};
const msg = (id: string, text: string, turnId = "new"): ConvEvent => ({
  id,
  text,
  turnId,
  session: "one",
  ts: start,
  kind: "assistant_message",
});
const page = (events: ConvEvent[]) => ({ sessionKey: "one", events, more: false, nextBefore: null });

test("deadlines are absolute, independent of work progress and notified once", () => {
  const dueAt = start + 8 * 3600000;
  const a = changeAffair(base, { op: "reschedule", id: "f", dueAt }, start);
  assert.equal(deadline(a, dueAt - 1), undefined);
  const fired = deadline(a, dueAt)!;
  assert.equal(fired.state, "waiting");
  assert.equal(deadline(fired, dueAt + 1), undefined);
  for (const op of ["pause", "cancel", "done"] as const)
    assert.equal(deadline(changeAffair(a, { id: "f", op }, start), dueAt), undefined);
  for (const bad of [start, NaN, Infinity, dueAt + 0.5])
    assert.throws(() => changeAffair(a, { op: "reschedule", id: "f", dueAt: bad }, start));
});

test("a complete message records receipt irrespective of wording; a prompt comes from the host", () => {
  const old = msg("a", "修好了", "old");
  for (const text of ["收到", "还在查", "两种方式，请你选择", "是否允许我修改文件？", "完成！", "hold on"]) {
    const result = observe(base, agent, page([msg("reply", text), old]), start);
    assert.equal(result.state, "replied");
    assert.equal(result.latest, text);
    assert.equal(observe(result, agent, page([msg("reply", text)]), start + 60000).latestAt, result.latestAt);
  }
  assert.equal(observe(base, agent, page([old]), start).latest, undefined);
  const seen = observe(base, { ...agent, status: "blocked" }, page([]), start);
  assert.equal(seen.state, "decision");
  assert.equal(observe(seen, agent, page([]), start + 60000).state, "waiting");
  assert.equal(observe(base, agent, { ...page([]), sessionKey: "other" }, start).state, "paused");
});

test("a receipt alone or a mismatched original cannot turn a status update into a verified result", () => {
  const f = { ...base, actionId: "confirmed" };
  const input: ConvEvent = {
    kind: "user_message",
    id: "input",
    session: "one",
    turnId: "new",
    ts: start,
    text: base.text,
  };
  const result = msg("final", "存档已修复。");
  for (const events of [
    [result],
    [result, input],
    [{ ...input, text: "别的事" }, result],
    [{ ...input, partial: true }, result],
    [input, { ...input, id: "again" }, result],
  ]) {
    const observation = observe(f, agent, page(events), start);
    assert.equal(observation.latest, undefined);
    assert.equal(observation.state, "waiting");
    assert.ok(observation.problem);
  }
  assert.equal(observe(f, agent, page([input, result]), start).state, "replied");
});
test("long turns recover their input through bounded paging and reject foreign pages", async () => {
  const f = { ...base, actionId: "confirmed" };
  const input: ConvEvent = {
    kind: "user_message",
    id: "question",
    session: "one",
    turnId: "new",
    ts: start,
    text: base.text,
  };
  const result = msg("final", "存档已修复。");
  const head = { ...page([result]), more: true, nextBefore: "old" };
  const calls: string[] = [];
  const merged = await followHistory(f, head, async (before) => {
    calls.push(before);
    return { ...page([input, msg("final", "不应覆盖最新记录")]), more: true, nextBefore: "earlier" };
  });
  assert.deepEqual(calls, ["old"]);
  assert.equal(merged.events.length, 2);
  assert.equal(observe(f, agent, merged, start).latest, "存档已修复。");
  await assert.rejects(() => followHistory(f, head, async () => ({ ...page([input]), sessionKey: "other" })));
  let n = 0;
  await followHistory(f, head, async () => ({ ...head, nextBefore: String(++n) }));
  assert.equal(n, 3);
});

test("another human input takes over even if the client omits or reuses a turn id", () => {
  const f = { ...base, actionId: "confirmed", onlyIfNoReply: true };
  const input: ConvEvent = {
    kind: "user_message", id: "first", session: "one", turnId: "new", ts: start, text: base.text,
  };
  for (const turnId of [undefined, "new", "another"]) {
    const events = [input, { ...input, id: "next", turnId, text: "先停下，我来处理。" }, msg("late", "已经完成。")];
    const observed = observe(f, agent, page(events), start);
    assert.equal(observed.state, "paused");
    assert.equal(observed.takeover, true);
    assert.equal(observed.replyReceivedAt, undefined);
    assert.equal(observed.latest, undefined);
  }
});
