import assert from "node:assert/strict";
import test from "node:test";
import { retiredDraft, workOperations, workOverview, workRows } from "../src/lib/assistant-work.ts";
import { canDiscardDraft, heldDraft, historyGrant, pendingActionIsCurrent } from "../src/lib/assistant-sync.ts";
import { actionDelivery } from "../src/lib/delivery-evidence.ts";

const old = "麻烦把定稿放在北窗";
const draft = (id, state, patch = {}) => ({
  id: "card-" + id, role: "assistant", ts: 1,
  action: {
    kind: "send", id, state, agentTitle: "插画师", text: old, summary: "拟发给插画师：" + old,
    delivery: { requestId: "req-" + id, status: "unknown" }, ...patch,
  },
});
const finished = { id: "note", version: 4, title: old, state: "completed", details: [old], updatedAt: 9 };
const waiting = { id: "other", version: 1, title: "取雨伞", state: "open", details: ["明天"], updatedAt: 2 };

test("a discarded draft is status-only even if old summary and result fields repeat the body", () => {
  for (const state of ["cancelled", "expired"]) {
    for (const agentTitle of ["插画师", undefined]) {
      const item = draft("old", state, { result: old, said: old, agentTitle });
      const before = structuredClone(item);
      const record = retiredDraft(item.action);
      assert.match(record.title, state === "cancelled" ? /已取消/ : /已失效/);
      assert.match(record.title, /未发送/);
      assert.match(record.note, state === "cancelled" ? /不能再发送.*聊天记录仍保留/ : /旧确认已过期.*重新核对和确认/);
      assert.ok(!record.title.includes("插画师"));
      if (agentTitle) assert.match(retiredDraft(item.action, true).title, /插画师/);
      assert.ok(!JSON.stringify(record).includes(old));
      const view = workOverview([], [item]);
      assert.deepEqual(view.retired, [item]);
      assert.deepEqual([view.drafts, view.deliveries, view.label], [[], [], ""]);
      assert.equal(actionDelivery(item.action), undefined);
      assert.equal(pendingActionIsCurrent([item], item.action.id, item.id, { cancel: true }), false);
      assert.deepEqual(item, before);
    }
  }
  assert.equal(retiredDraft({ kind: "supervise", state: "cancelled" }), undefined);
});

test("an expired personal draft needs its own viewer projection, grant, source and exact card", () => {
  const origin = { device: "host", harness: "codex", cwd: "/example" };
  const target = { ...origin, agent: "host/runtime:example", session: "session", binding: null };
  const grant = { version: 2, target, capabilities: ["read"], expiresAt: 500 };
  const item = { ...draft("allowed", "expired", {
    agent: target.agent, origin, device: target.device, grantVersion: grant.version, after: null,
  }), agentSessionKey: target.session };
  const state = { items: [item], grants: [grant], discardableDrafts: [item.action.id] };
  const allowed = (s, row = s.items[0]) => canDiscardDraft(s, row, 499);
  assert.equal(allowed(state), true);
  assert.equal(canDiscardDraft(state, item, 500), false);
  assert.equal(allowed(state, structuredClone(item)), false);
  assert.equal(allowed({ ...state, discardableDrafts: ["another"] }), false);
  assert.equal(allowed({ ...state, discardableDrafts: [] }), false);
  for (const s of [
    { ...state, grants: undefined }, { ...state, discardableDrafts: undefined },
    { ...state, grants: [{ ...grant, capabilities: [] }] }, { ...state, grants: [{ ...grant, version: 3 }] },
    { ...state, grants: [{ ...grant, target: { ...target, session: "different" } }] },
    { ...state, grants: [{ ...grant, target: { ...target, cwd: "/different" } }] },
  ]) {
    assert.equal(allowed(s), false);
    assert.equal(historyGrant(s, item), undefined);
  }
  for (const patch of [
    ...["cancelled", "pending", "running", "done", "failed", "unknown", "queued"].map(state => ({ state })),
    { held: true }, { supervisionId: "job" }, { doneAt: 1 }, { origin: undefined }, { after: undefined },
    { kind: "keys" }, { id: "next" }, { agent: undefined }, { delivery: undefined },
    { delivery: { ...item.action.delivery, status: "accepted" } }, { delivery: { ...item.action.delivery, turnId: "sent" } },
  ]) assert.equal(allowed({ ...state, items: [{ ...item, action: { ...item.action, ...patch } }] }), false);
  for (const patch of [{ role: "user" }, { role: "notice" }, { agentSessionKey: undefined }])
    assert.equal(allowed({ ...state, items: [{ ...item, ...patch }] }), false);
});

test("a paused draft is still reviewable, with only cancellation allowed on that version", () => {
  const held = draft("held", "cancelled", { held: true });
  const discarded = draft("discarded", "cancelled");
  const pending = draft("new", "pending", { text: "改放在南窗" });
  const view = workOverview([], [held, discarded, pending]);
  assert.equal(heldDraft(held.action), true);
  assert.equal(retiredDraft(held.action), undefined);
  assert.deepEqual(view.drafts, [pending, held]);
  assert.deepEqual(view.retired, [discarded]);
  assert.equal(view.label, "草稿待确认 1 · 草稿暂停 1");
  assert.equal(pendingActionIsCurrent([held], held.action.id, held.id), false);
  assert.equal(pendingActionIsCurrent([held], held.action.id, held.id, { cancel: true }), true);
});

test("closed work is opt-in history, including after an in-place revision or a pruned chat", () => {
  const previous = draft("previous", "pending");
  const next = { ...draft("revision", "pending", { text: "改放在南窗", summary: "新版本" }), id: previous.id };
  const abandoned = { ...finished, id: "cancelled", state: "cancelled", updatedAt: 1 };
  const works = [abandoned, waiting, finished];
  for (const items of [[next], []]) {
    const rows = workRows(works, items);
    assert.ok(!JSON.stringify(rows).includes(old));
    assert.deepEqual(rows.filter(r => r.kind === "work").map(r => r.work), [waiting]);
    assert.equal(rows.at(-1).kind, "history");
    assert.equal(rows.at(-1).count, 2);
    const expanded = workRows(works, items, true).filter(r => r.kind === "work").map(r => r.work);
    assert.deepEqual(expanded, [waiting, finished, abandoned]);
    assert.deepEqual(expanded.slice(1).flatMap(w => workOperations(w.state)), []);
    assert.equal(pendingActionIsCurrent(items, previous.action.id, previous.id), false);
    assert.equal(pendingActionIsCurrent(items, next.action.id, next.id), items.length > 0);
  }
  assert.deepEqual(workRows([], [], true), []);
});

test("identical text cannot hide another open job or reclassify a real attempt or receipt", () => {
  const separate = { ...waiting, title: old };
  const cancelled = draft("discarded", "cancelled");
  const receipt = { requestId: "sent", status: "accepted", turnId: "turn", originalId: "original", replyId: "reply" };
  const sent = draft("sent", "done", { delivery: receipt });
  const attempts = ["running", "queued", "unknown", "failed"].map(state => draft(state, state));
  const view = workOverview([finished, separate], [cancelled, ...attempts, sent]);
  assert.deepEqual(view.active, [separate]);
  assert.deepEqual(view.retired, [cancelled]);
  assert.deepEqual(view.deliveries, [sent, ...attempts.reverse()]);
  assert.equal(view.label, "待核对 3 · 1 件委托");
  assert.deepEqual(view.checking.map(i => i.action.state), ["unknown", "queued", "running"]);
  assert.deepEqual(view.received, [sent]);
  assert.deepEqual(view.failed.map(i => i.action.state), ["failed"]);
  assert.equal(workOverview([], [sent]).label, "近期代发 1");
  for (const item of view.deliveries) assert.equal(retiredDraft(item.action), undefined);
  assert.deepEqual(actionDelivery(sent.action), receipt);
});
