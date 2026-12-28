import { readingPosition, canAdvanceReading } from "../src/lib/reading.ts";
import test from "node:test";
import assert from "node:assert/strict";
import * as inbox from "../src/lib/inbox.ts";

const agent = { key: "host/chat", deviceId: "host", sessionKey: "chat", status: "idle", updatedAt: 2 };
const old = { kind: "assistant_message", id: "z", session: "chat", ts: 50, text: "请确认继续吗？" };
const mine = { kind: "user_message", id: "a", session: "chat", ts: 50, text: "继续" };
const reply = { ...old, id: "b", ts: 49, text: "已完成。" };
const rows = [old, mine, reply];
const snapshot = (events, revision = agent.updatedAt) => ({ sessionKey: "chat", revision, events });
const entry = (page, reading, hint) =>
  inbox.inboxEntry(agent, undefined, undefined, undefined, page, reading, false, hint);

test("reading an old notification does not reopen a newer reply, even with tied or skewed clocks", () => {
  const cells = new Map([
    [old.id, { y: 0, height: 120 }],
    [mine.id, { y: 140, height: 90 }],
    [reply.id, { y: 250, height: 110 }],
  ]);
  let reading;
  for (const offset of [0, 130, 245, 0, 130]) {
    const visible = readingPosition(rows, cells, offset, 125);
    if (canAdvanceReading(rows, reading, visible)) reading = visible;
  }
  assert.equal(reading, reply.id);
  assert.equal(entry(snapshot(rows), reading).unread, false);
  assert.equal(canAdvanceReading(rows, reply.id, reply.id), false);
});

test("a new measured row can advance the receipt after layout or a paged-out read marker", () => {
  const cells = new Map([[mine.id, { y: 0, height: 90 }]]);
  const current = [mine, reply];
  const visible = () => readingPosition(current, cells, 0, 255);
  assert.equal(visible(), mine.id);
  assert.equal(canAdvanceReading(current, mine.id, visible()), false);
  cells.set(reply.id, { y: 100, height: 120 });
  assert.equal(visible(), reply.id);
  assert.equal(canAdvanceReading(current, mine.id, visible()), true);
  assert.equal(canAdvanceReading(current, old.id, visible()), true);
  assert.equal(canAdvanceReading(current, mine.id, undefined), false);
  assert.equal(canAdvanceReading(current, mine.id, "unmounted"), false);
  for (const flag of ["partial", "truncated"]) {
    assert.equal(canAdvanceReading([mine, { ...reply, [flag]: true }], mine.id, visible()), false);
  }
});

test("a stale preview cannot restore a question, unread badge or old anchor after an answer", () => {
  const stale = snapshot([old], 1);
  const current = snapshot([old, mine]);
  const hint = inbox.decisionFor(agent, undefined, undefined, current);
  assert.equal(hint, undefined);
  for (const page of [stale, { ...stale, pendingQuestions: [{ questions: [{ question: "旧审批" }] }] }]) {
    const row = entry(page, mine.id, hint);
    assert.equal(row.decision, false);
    assert.equal(row.unread, false);
    assert.equal(row.anchor, undefined);
    assert.equal(row.preview, "");
  }
  const newHint = { event: "current", quote: "现在要导出吗？" };
  assert.equal(entry(stale, mine.id, newHint).anchor, newHint.event);
  assert.equal(entry(stale, mine.id, newHint).preview, newHint.quote);
  assert.equal(entry(snapshot([old]), old.id).decision, false);
  assert.equal(entry(snapshot(rows), mine.id).unread, true);
});

const host = { ...agent, key: "host/runtime:slot", harness: "codex", cwd: "/tmp/first", where: "first" };
const origin = { device: host.deviceId, harness: host.harness, cwd: host.cwd, where: host.where };
const params = { agent: host.key, session: host.sessionKey, event: old.id };
const notice = { id: "result", kind: "done", agent: host.key, agentSessionKey: host.sessionKey, eventId: old.id };
const banner = { role: "notice", agentSessionKey: host.sessionKey, notice };

test("a call notice opens its own message, never the latest occupant of a terminal", () => {
  assert.deepEqual(inbox.noticeOriginal(banner, host), params);
  assert.deepEqual(inbox.noticeOriginal({ ...banner, agentSessionKey: undefined }, host), params);
  assert.deepEqual(inbox.noticeOriginal({ ...banner, notice: { ...notice, agentSessionKey: undefined } }, host), params);
  assert.equal(inbox.noticeOriginal(banner, undefined), undefined);
  for (const change of [{ sessionKey: "next" }, { deviceId: "elsewhere" }, { key: "host/runtime:new" }, { isShell: true }])
    assert.equal(inbox.noticeOriginal(banner, { ...host, ...change }), undefined);
  for (const change of [
    { role: "assistant" },
    { agentSessionKey: "older" },
    { agentSessionKey: undefined, notice: { ...notice, agentSessionKey: undefined } },
  ])
    assert.equal(inbox.noticeOriginal({ ...banner, ...change }, host), undefined);
  for (const change of [
    { agentSessionKey: "older" },
    { eventId: undefined },
    { eventId: " " },
    { eventId: "x".repeat(257) },
    { kind: "reminder", agent: undefined },
    { runtimeTask: {} },
    { service: "daily" },
    { service: "digest" },
  ])
    assert.equal(inbox.noticeOriginal({ ...banner, notice: { ...notice, ...change } }, host), undefined);
});

test("a later follow-up does not replace the exact event and a changed origin disables the link", () => {
  const follow = { id: "f", kind: "follow", state: "done", agent: host.key, session: host.sessionKey, observed: reply.id, origin };
  const followNotice = { ...banner, notice: { ...notice, service: "reply", kind: "progress", affairId: follow.id } };
  const reviewed = { ...banner, sources: [{ ...params, review: { origin, updatedAt: 1 } }] };
  assert.deepEqual(inbox.noticeOriginal(followNotice, host, [follow]), params);
  assert.deepEqual(inbox.noticeOriginal(reviewed, host), params);
  assert.equal(inbox.noticeOriginal(followNotice, host, []), undefined);
  for (const change of [{ agent: "other" }, { session: "reused" }, { id: "different" }])
    assert.equal(inbox.noticeOriginal(followNotice, host, [{ ...follow, ...change }]), undefined);
  for (const change of [{ cwd: "/tmp/other" }, { where: "elsewhere" }, { harness: "dsh" }]) {
    const moved = { ...host, ...change };
    assert.equal(inbox.noticeOriginal(followNotice, moved, [follow]), undefined);
    assert.equal(inbox.noticeOriginal(reviewed, moved), undefined);
  }
});

test("an exact blocked session opens the current question without pretending a read marker is its original", () => {
  const blocked = { ...host, status: "blocked" };
  const status = { ...banner, notice: { ...notice, kind: "blocked", eventId: undefined } };
  const sessionOnly = { ...params, event: "" };
  assert.deepEqual(inbox.noticeLink(banner, host), { label: "看原话", params });
  assert.deepEqual(inbox.noticeLink(status, blocked), { label: "查看问题", params: sessionOnly });
  assert.deepEqual(inbox.noticeLink(status, host), { label: "打开会话", params: sessionOnly });
  assert.equal(inbox.noticeOriginal(status, blocked), undefined);
  assert.equal(inbox.noticeLink(status, { ...blocked, sessionKey: "next" }), undefined);
  assert.equal(inbox.noticeLink({ ...status, agentSessionKey: "different" }, blocked), undefined);
  for (const change of [
    { agent: undefined, kind: "reminder" },
    { runtimeTask: {} },
    { service: "daily" },
    { service: "digest" },
    { eventId: " " },
    { eventId: 3 },
    { eventId: "x".repeat(257) },
  ])
    assert.equal(inbox.noticeLink({ ...status, notice: { ...status.notice, ...change } }, blocked), undefined);
});
