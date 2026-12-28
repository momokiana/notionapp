import assert from "node:assert/strict";
import test from "node:test";
import { pendingSendFingerprint } from "../src/lib/inbox.ts";

const agent = { key: "host/runtime:one", deviceId: "host", sessionKey: "one", harness: "codex", cwd: "/one", where: "one" };
const origin = { device: agent.deviceId, harness: agent.harness, cwd: agent.cwd, where: agent.where };
const text = "继续\n保留原文";
const card = (id, state = "queued", patch = {}) => ({
  id: "item-" + id,
  role: "assistant",
  agentSessionKey: agent.sessionKey,
  action: {
    id, state, kind: "send", agent: agent.key, device: agent.deviceId, origin, text,
    delivery: { requestId: "request-" + id, status: state === "queued" ? "queued" : "unknown" },
    ...patch,
  },
});
const follow = (id, patch = {}) => ({
  id: "follow-" + id, actionId: id, kind: "follow", agent: agent.key, session: agent.sessionKey,
  origin, state: "waiting", text, ...patch,
});
const risk = (items, affairs = [], input = text) => pendingSendFingerprint(agent, items, affairs, input);

test("only an attempted same-message send can interrupt manual takeover", () => {
  for (const state of ["queued", "unknown", "running"]) {
    const item = card("one", state);
    assert.ok(risk([item]));
    assert.ok(risk([item], [], "  继续\r\n保留原文\n"));
    for (const draft of ["继续", "继续\n  保留原文", "继续\n保留原文。", "另一件事", "   "])
      assert.equal(risk([item], [], draft), null);
  }
  for (const state of ["pending", "failed", "cancelled", "expired", "done"])
    assert.equal(risk([card("one", state)]), null);
  assert.equal(risk([card("one", "unknown", { text: "不同原文", said: text })]), null);
  assert.equal(risk([card("one", "running", { kind: "keys" })]), null);
  assert.equal(risk([{ ...card("one"), role: "user" }]), null);
});

test("a cleared chat still warns for an outstanding send, including a paused follow", () => {
  const pending = follow("one");
  assert.ok(risk([], [pending]));
  assert.ok(risk([], [follow("one", { state: "paused" })]));
  for (const changes of [
    { actionId: undefined }, { turnId: "turn" }, { kind: "reminder" }, { state: "done" },
    { state: "cancelled" }, { takeover: true }, { text: "换一件事" },
  ]) assert.equal(risk([], [{ ...pending, ...changes }]), null);
});

test("a newer draft or other send cannot hide an older risk, and every matching identity matters", () => {
  const a = card("a"), b = card("b", "unknown");
  const x = follow("a"), y = follow("b");
  const base = risk([a, b], [x, y]);
  assert.ok(base);
  assert.equal(risk([b, a], [y, x]), base);
  assert.equal(risk([a, b, card("c", "pending"), card("d", "queued", { text: "另一件事" })], [y, x]), base);
  assert.equal(risk([a, b], [{ ...x, nextCheck: 123 }, y]), base);
  for (const next of [
    risk([a], [x, y]), risk([a, b], [y]), risk([a, b], [x, { ...y, id: "changed" }]),
    risk([a, card("b", "unknown", { delivery: { requestId: "different", status: "unknown" } })], [x, y]),
    risk([card("a", "queued", { text: text + " " }), b], [x, y]), risk([a, b], [x, y], " " + text),
  ]) assert.notEqual(next, base);
});

test("a result can settle the card before the follow refresh arrives", () => {
  for (const [state, status] of [["done", "accepted"], ["failed", "rejected"]]) {
    const settled = card("a", state, { delivery: { requestId: "request-a", status, turnId: "turn" } });
    assert.equal(risk([settled], [follow("a")]), null);
    assert.ok(risk([settled], [follow("a"), follow("other")]));
  }
});

test("session, device and workspace boundaries are identical to the original-message link", () => {
  const items = [card("a")], affairs = [follow("a")];
  assert.equal(pendingSendFingerprint(undefined, items, affairs, text), null);
  for (const changes of [
    { key: "host/runtime:two" }, { deviceId: "another" }, { sessionKey: "next" }, { sessionKey: undefined },
    { isShell: true }, { harness: "dsh" }, { cwd: "/two" }, { where: "two" },
  ]) assert.equal(pendingSendFingerprint({ ...agent, ...changes }, items, affairs, text), null);
  assert.equal(risk([{ ...items[0], agentSessionKey: undefined }]), null);
  assert.equal(risk([card("a", "unknown", { device: "another" })]), null);
  assert.equal(risk([card("a", "unknown", { supervisionTarget: { sessionKey: "next" } })]), null);
});
