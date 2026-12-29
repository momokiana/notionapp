import test from "node:test";
import assert from "node:assert/strict";
import { automaticPages, conversationTarget } from "../src/lib/conversation-target.ts";
import { canAdvanceReading, readingPosition } from "../src/lib/reading.ts";

const rows = [{ id: "old" }, { id: "latest" }];
const target = (change) => conversationTarget({
  event: "gone",
  initialReading: "old",
  rows,
  ready: true,
  hasQuestion: true,
  before: "cursor",
  seekPages: automaticPages,
  loadingEarlier: false,
  canSeek: true,
  ...change,
});

test("an expired event keeps its own notice and releases scrolling to the current question", () => {
  for (const before of ["cursor", null]) {
    const next = target({ before });
    assert.equal(next.seeking, false);
    assert.equal(next.question, true);
    assert.equal(next.focus, undefined);
    assert.match(next.hint, before ? /没找到.*向前翻/ : /没有找到对应原话/);
    assert.equal(target({ before, hasQuestion: false }).hint, next.hint);
    assert.equal(target({ before, hasQuestion: false }).focus, "latest");
    assert.equal(target({ before, rows: [] }).question, true);
  }
});

test("the third page can still deliver the exact event after the question has layout", () => {
  for (let seekPages = 0; seekPages <= automaticPages; seekPages++) {
    const next = target({ seekPages, loadingEarlier: seekPages === automaticPages });
    assert.equal(next.seeking, seekPages < automaticPages);
    assert.equal(next.question, false);
    assert.equal(next.focus, undefined);
    assert.match(next.hint, /查找/);
  }
  for (const event of ["gone", "latest"]) {
    const next = target({ event, rows: [{ id: "gone" }, ...rows] });
    assert.equal(next.focus, event);
    assert.equal(next.hint, undefined);
    assert.equal(next.question, false);
    assert.equal(next.seeking, false);
  }
});

test("a question never substitutes the saved read marker or a synthetic event", () => {
  const question = target({ event: "" });
  assert.equal(question.question, true);
  assert.equal(question.focus, undefined);
  assert.equal(question.hint, undefined);
  assert.equal(target({ event: "", hasQuestion: false }).focus, "old");
  const missing = target({});
  const measured = new Map([["old", { y: 0, height: 90 }], ["latest", { y: 110, height: 80 }]]);
  assert.equal(canAdvanceReading(rows, "old", missing.focus), false);
  const atQuestion = readingPosition(rows, measured, 199, 150);
  assert.equal(atQuestion, undefined);
  assert.equal(canAdvanceReading(rows, "old", atQuestion), false);
  const scrolled = readingPosition(rows, measured, 110, 150);
  assert.equal(scrolled, "latest");
  assert.equal(canAdvanceReading(rows, "old", scrolled), true);
});

test("wait for a verified page, and never spin on a missing offline target", () => {
  const waiting = target({ ready: false, seekPages: 0 });
  assert.equal(waiting.seeking, false);
  assert.equal(waiting.question, false);
  assert.equal(waiting.focus, undefined);
  assert.equal(waiting.hint, undefined);
  const offline = target({ canSeek: false, seekPages: 0 });
  assert.equal(offline.seeking, false);
  assert.equal(offline.question, true);
  assert.match(offline.hint, /没找到/);
});

test("the latest view skips a historical read marker without replacing explicit original evidence", () => {
  const active = target({ preferLatest: true, event: undefined, hasQuestion: false, seekPages: 0 });
  assert.equal(active.focus, "latest");
  assert.equal(active.seeking, false);
  const linked = target({ preferLatest: true, event: "old" });
  assert.equal(linked.focus, "old");
  assert.equal(linked.question, false);
  assert.ok(target({ preferLatest: true, event: undefined }).question);
});
