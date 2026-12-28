import assert from "node:assert/strict";
import test from "node:test";
import { agentCardLink, currentAgentCardLink } from "../src/lib/inbox.ts";

const agent = { key: "host/runtime:chat", deviceId: "host", sessionKey: "thread", harness: "codex", cwd: "/one", where: "one" };
const origin = { device: "host", harness: "codex", cwd: "/one", where: "one" };
const sent = { requestId: "req", status: "accepted", turnId: "turn", originalId: "mine", replyId: "reply" };
const card = (state, delivery, extra) => ({
  role: "assistant", id: "card", agentSessionKey: "thread",
  action: { id: "op", kind: "send", agent: agent.key, device: "host", origin, text: "继续", after: "before", state, delivery, ...extra },
});
const follow = { kind: "follow", id: "watch", actionId: "op", state: "waiting", agent: agent.key, session: "thread", origin };
const notice = {
  role: "notice", id: "banner", agentSessionKey: "thread",
  notice: { kind: "reminder", id: "due", agent: agent.key, affairId: "watch" },
};
const params = (event = "") => ({ agent: agent.key, session: "thread", event });
const open = { label: "打开会话", params: params(), canDraft: false };

test("only a pending draft labels its own previous context as the previous message", () => {
  for (const delivery of [undefined, { requestId: "req", status: "unknown" }]) {
    for (const replyToEventId of [undefined, "quoted"]) {
      assert.deepEqual(agentCardLink(card("pending", delivery, { replyToEventId }), agent), {
        ...open, label: "看上次原话", params: params(replyToEventId ?? "before"),
      });
    }
  }
  assert.deepEqual(agentCardLink(card("pending", undefined, { after: null }), agent), open);
});

test("unsettled, failed and legacy send cards never label an earlier reply as the new turn", () => {
  for (const state of ["queued", "unknown", "running", "cancelled", "failed", "expired"]) {
    for (const delivery of [{ status: "queued" }, { status: "unknown" }, sent]) {
      assert.deepEqual(agentCardLink(card(state, delivery, { replyToEventId: "older" }), agent), open);
    }
  }
  for (const delivery of [
    undefined, { ...sent, status: "unknown" }, { ...sent, turnId: undefined }, { ...sent, turnId: " " },
    { ...sent, originalId: undefined, replyId: undefined }, { ...sent, originalId: "before", replyId: "older" },
    { ...sent, originalId: undefined }, { ...sent, originalId: "before" }, { ...sent, requestId: "" },
    { ...sent, originalId: " ", replyId: "x".repeat(257) },
  ]) assert.deepEqual(agentCardLink(card("done", delivery, { replyToEventId: "older" }), agent), open);
});

test("an accepted turn opens its reply or its own exact input, and only a reply enables drafting", () => {
  assert.deepEqual(agentCardLink(card("done", sent), agent), { label: "看原话", params: params("reply"), canDraft: true });
  for (const replyId of [undefined, "before", "mine"]) {
    assert.deepEqual(agentCardLink(card("done", { ...sent, replyId }), agent), { label: "看原话", params: params("mine"), canDraft: false });
  }
});

test("a queued follow must belong to the same action, device, session and workspace", () => {
  const queued = card("queued", { requestId: "req", status: "queued" });
  assert.deepEqual(agentCardLink(queued, agent, [{ ...follow, observed: "older" }]), { ...open, followId: follow.id });
  for (const changes of [
    { actionId: undefined }, { actionId: "other" }, { session: "later" }, { state: "cancelled" }, { kind: "todo" },
    { takeover: true }, { agent: "other" }, { origin: { ...origin, cwd: "/two" } }, { turnId: "earlier-turn" },
  ]) assert.deepEqual(agentCardLink(queued, agent, [{ ...follow, ...changes }]), open);
});

test("a deadline cannot offer a reply to a prior turn, but a real reply and a blocking question remain reachable", () => {
  const deadline = { ...open, followId: follow.id };
  assert.deepEqual(agentCardLink(notice, agent, [follow]), deadline);
  assert.deepEqual(agentCardLink(notice, agent, [{ ...follow, turnId: "turn" }]), deadline);
  const explicit = { ...notice, notice: { ...notice.notice, eventId: "reply" } };
  assert.deepEqual(agentCardLink(explicit, agent, [follow]), deadline);
  assert.deepEqual(agentCardLink(explicit, agent, [{ ...follow, turnId: "turn", observed: "later" }]), {
    ...deadline, label: "看原话", params: params("reply"), canDraft: true,
  });
  const question = { ...notice, notice: { ...notice.notice, kind: "blocked" } };
  assert.deepEqual(agentCardLink(question, { ...agent, status: "blocked" }, [{ ...follow, actionId: undefined }]), {
    ...deadline, label: "查看问题",
  });
});

test("the rendered card and its destination are checked again at tap time", () => {
  const item = card("queued", { status: "queued" });
  const target = agentCardLink(item, agent, [follow]);
  const tap = (a, items = [item], affairs = [follow]) => currentAgentCardLink(item, agent, target, a, items, affairs);
  assert.equal(tap({ ...agent, updatedAt: 2 }), true);
  assert.equal(tap(agent, []), false);
  assert.equal(tap(agent, [card("done", sent)]), false);
  assert.equal(tap(agent, [item], []), false);
  assert.equal(tap(agent, [item], [{ ...follow, id: "replacement" }]), false);
  for (const patch of [
    { key: "host/runtime:other" }, { deviceId: "other" }, { isShell: true }, { sessionKey: "new" },
    { cwd: "/two" }, { where: "two" }, { harness: "dsh" },
  ]) {
    const changed = { ...agent, ...patch };
    assert.equal(agentCardLink(item, changed), undefined);
    assert.equal(tap(changed), false);
  }
  assert.equal(agentCardLink(card("done", sent, { device: "another" }), agent), undefined);
  const due = agentCardLink(notice, agent, [follow]);
  assert.equal(currentAgentCardLink(notice, agent, due, agent, [notice], [follow]), true);
  assert.equal(currentAgentCardLink(notice, agent, due, agent, [], [follow]), false);
});

test("a desktop takeover revokes old drafting affordances but keeps the original reply reachable", () => {
  const paused = { ...follow, turnId: "turn", observed: "reply", state: "paused", takeover: true };
  const reply = { ...notice, notice: { ...notice.notice, eventId: "reply", kind: "progress", service: "reply" } };
  const prior = agentCardLink(reply, agent, [{ ...paused, state: "replied", takeover: false }]);
  assert.equal(prior.canDraft, true);
  assert.equal(currentAgentCardLink(reply, agent, prior, agent, [reply], [paused]), false);
  for (const item of [reply, card("done", sent)]) {
    const target = agentCardLink(item, agent, [paused]);
    assert.equal(target.canDraft, false);
    assert.deepEqual(target.params, params("reply"));
  }
  const alert = { ...notice, notice: { ...notice.notice, eventId: "reply" } };
  assert.deepEqual(agentCardLink(alert, agent, [paused]), { ...open, followId: "watch" });
});

test("terminal-only and legacy cards retain the terminal entry, never an invented original", () => {
  for (const kind of ["keys", "send", "supervise"]) {
    const item = { ...card("done", undefined, { kind }), agentSessionKey: undefined };
    assert.deepEqual(agentCardLink(item, agent), { label: "终端与上下文", canDraft: false });
  }
  assert.equal(agentCardLink({ ...card("done", sent), agentSessionKey: undefined }, agent), undefined);
});
