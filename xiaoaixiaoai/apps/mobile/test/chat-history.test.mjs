import assert from "node:assert/strict";
import test from "node:test";
import { checkedPage, initialHistory, nextCursor, reduceHistory, visibleHistory } from "../src/lib/chat-history.ts";
import { foldEvents, timelineRows } from "../src/lib/chat-timeline.ts";

const event = (n, props = {}) => ({
  session: "original", id: "e" + n, pos: String(n), ts: 1000 + n,
  kind: "assistant_message", text: "message " + n, ...props,
});
const page = (...events) => ({ sessionKey: "original", events, more: true });
const recover = (state, ...events) => reduceHistory(state, { kind: "snapshot", events });
const stream = (state, e) => reduceHistory(state, { kind: "stream", event: e });
const older = (state, revision, ...events) => reduceHistory(state, { kind: "earlier", revision, before: "1", events });

test("the stream and recovery page keep one row per id and retain the complete reply", () => {
  const answer = event(12);
  const partial = event(12, { partial: true, text: "m" });
  for (const first of [partial, answer]) {
    let state = stream(initialHistory, first);
    state = recover(state, event(9), event(10), partial);
    state = stream(state, answer);
    state = older(state, 0, event(2), event(9), partial);
    state = recover(state, event(10), partial);
    assert.deepEqual(visibleHistory(state), [event(2), event(9), event(10), answer]);
  }
});

test("opaque large numeric positions do not lose precision when stream packets arrive out of order", () => {
  const rows = [1, 2, 3, 4, 5].map(n => event(n, { pos: (2n ** 64n + BigInt(n)).toString() }));
  let held = initialHistory;
  for (const index of [4, 1, 0, 3, 4, 2]) held = stream(held, rows[index]);
  assert.deepEqual(visibleHistory(held), rows);
});

test("a long burst keeps the latest 4,000 live events without hiding manually retrieved history", () => {
  const rows = Array.from({ length: 4001 }, (_, i) => event(i + 1));
  const history = recover(initialHistory, ...rows);
  assert.deepEqual(visibleHistory(history), rows.slice(1));
  assert.deepEqual(visibleHistory(older(history, 0, rows[0])), rows);
});

test("a gap invalidates both the old cursor and a late page, even after a new append", () => {
  const first = older(recover(initialHistory, event(2), event(3)), 0, event(1));
  const fresh = stream(recover(first, event(8)), event(9));
  assert.deepEqual(visibleHistory(fresh), [event(8), event(9)]);
  assert.equal(fresh.before, undefined);
  assert.equal(older(fresh, first.revision, event(1)), fresh);
  assert.deepEqual(visibleHistory(older(fresh, fresh.revision, event(7))), [event(7), event(8), event(9)]);
});

test("mixed and switched pages fail closed and cursors must make progress", () => {
  const first = page(event(1));
  assert.equal(checkedPage("original", first), first);
  assert.throws(() => checkedPage("elsewhere", first), /切换/);
  assert.throws(() => checkedPage("original", page(event(1), event(2, { session: "other" }))), /切换/);
  assert.equal(nextCursor("2", first), "1");
  assert.equal(nextCursor("2", { ...first, nextBefore: "opaque" }), "opaque");
  assert.equal(nextCursor("2", { ...first, more: false }), null);
  assert.throws(() => nextCursor("1", first), /读取/);
  assert.throws(() => nextCursor("2", page()), /读取/);
});

test("tool results bind by call id across pages, synthetic users do not become personal messages", () => {
  const tools = ["a", "b"].map((id, i) => event(2 + i, { kind: "tool_call", call_id: id, name: "read" }));
  const results = ["b", "a"].map((id, i) => event(4 + i, { kind: "tool_result", call_id: id, output: id }));
  const history = older(recover(initialHistory, ...results, event(6)), 0,
    event(1, { kind: "user_message", synthetic: true }), ...tools);
  const rows = foldEvents(visibleHistory(history));
  assert.deepEqual(rows.map(r => r.type), ["system", "tools", "assistant"]);
  assert.deepEqual(rows[1].items.map(item => item.result.output), ["a", "b"]);
});

test("echoed messages retain picture and key, pending messages and time dividers use display order", () => {
  const echoed = { id: "sent", pictures: ["one"] };
  const pending = { id: "pending", ts: 2_000_000, text: "later" };
  const rows = timelineRows(foldEvents([event(1, { kind: "user_message" }), event(2)]),
    { echoes: new Map([["e1", echoed]]), shown: [pending] }, "target");
  assert.deepEqual(rows.map(r => r.id), ["pending", "td-pending", "e2", "sent", "td-sent"]);
  assert.equal(rows[0].agentKey, "target");
  assert.equal(rows[3].pictures, echoed.pictures);
});
