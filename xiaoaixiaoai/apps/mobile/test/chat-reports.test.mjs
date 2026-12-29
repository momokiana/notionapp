import assert from "node:assert/strict";
import test from "node:test";
import { chatFeed, chatNotice, currentReplyQuote, toggleHistory } from "../src/lib/chat-presentation.ts";
import { formatQuotedMessage } from "../src/lib/quote.ts";
import { reportAlerts } from "../../web/src/lib/report-alerts.ts";

const report = (id, options = {}) => {
  const notice = { id, agent: "host/one", agentSessionKey: "session", kind: "progress",
    title: "小镇 · Android · 青梅", body: "构建完成，验收还没开始。", ts: 10, ...options };
  return { id: "item-" + id, role: "notice", notice, agentSessionKey: notice.agentSessionKey,
    supervisionId: notice.supervisionId, ts: notice.ts, text: notice.body };
};
const entries = rows => rows.flatMap(row => row.kind === "item" ? [row.item] : []);

test("published judgements, requests, replies, daily recaps and reminders stay in conversational order", () => {
  const progress = report("progress");
  const expected = [
    { id: "question", role: "user", text: "那边怎么样了" }, progress,
    ...["ok", "partial", "review", "decide", "failed", "quota", "stopped", "working"]
      .map(verdict => report(verdict, { kind: "done", verdict })),
    report("blocked", { kind: "blocked" }),
    ...["reply", "daily", "digest"].map(service => report(service, { kind: "done", service })),
    report("reminder", { kind: "reminder", agent: undefined, agentSessionKey: undefined, affairId: "tea" }),
    { id: "answer", role: "assistant", text: "要聊聊哪一个？" },
  ];
  assert.deepEqual(entries(chatFeed([...expected, { ...progress, id: "duplicate" }], [])), expected);
  assert.equal(chatNotice(progress).subject, "小镇 · Android · 青梅");
  assert.equal(chatNotice(report("risk", { kind: "blocked" })).important, true);
});

test("legacy round ends fold per exact session and expand in place without swallowing newer conversation", () => {
  const signals = Array.from({ length: 100 }, (_, i) => report(String(i), {
    kind: "done", agentSessionKey: i % 2 ? "session" : "another",
  }));
  const third = report("other", { kind: "done", agent: "host/two" });
  const latest = report("latest", { kind: "done" });
  for (const boundary of [
    { id: "person", role: "user", text: "今天怎么样？" },
    report("result", { kind: "done", verdict: "ok" }),
    report("reviewed", { kind: "done", eventId: "turn" }),
    { ...report("source", { kind: "done" }), sources: [{ event: "reply" }] },
    report("reply", { kind: "done", service: "reply" }),
    report("step"), report("review", { verdict: "decide" }),
  ]) {
    const all = [...signals, third, boundary, latest];
    const compact = chatFeed(all, []);
    assert.deepEqual(entries(compact), [...signals.slice(-2), third, boundary, latest]);
    assert.equal(compact[0].label, "展开先前 98 条进展");
    const open = toggleHistory(new Set(), compact[0].id);
    assert.deepEqual(entries(chatFeed(all, [], open)), all);
    assert.deepEqual(chatFeed(all, [], toggleHistory(open, compact[0].id)), compact);
  }
});

test("only an unambiguous visible handoff can mark its own replaced decision and expose history", () => {
  const decision = report("old", { verdict: "decide", supervisionId: "watch" });
  const open = report("open", { verdict: "decide", supervisionId: "watch" });
  const final = report("morning", { supervisionId: "watch", handover: true });
  const watch = { id: "watch", session: "session", agent: "host/one",
    handover: { at: 20, decision: "open", replaces: [decision.id] } };
  const all = [decision, open, final];
  assert.deepEqual(entries(chatFeed(all, [watch])), all);
  assert.equal(chatNotice(decision, watch).updated, true);
  assert.equal(chatNotice(open, watch).updated, false);
  assert.equal(chatNotice(final, watch).important, true);
  assert.deepEqual(entries(chatFeed(all, [{ ...watch, historyOnly: true }])), [final]);
  for (const watches of [[], [watch, watch], [{ ...watch, id: "other" }],
    [{ ...watch, session: "other" }], [{ ...watch, agent: "other" }]])
    assert.deepEqual(chatFeed(all, watches), []);
  assert.deepEqual(chatFeed([
    { ...final, supervisionId: "different" }, { ...final, supervisionId: undefined },
    report("private", { runtimeTask: { id: "task" } }), { ...report("mismatch"), agentSessionKey: "another" },
    { id: "broken", role: "notice", text: "missing data" },
  ], [watch]), []);
});

test("a quoted report keeps its full title and becomes invalid if removed or replaced", () => {
  const item = report("original", { details: "还差真机检查。" });
  const { quote } = chatNotice(item);
  assert.equal(currentReplyQuote(quote, [item]), true);
  assert.equal(currentReplyQuote(quote, []), false);
  assert.equal(currentReplyQuote(quote, [report("original")]), false);
  assert.equal(currentReplyQuote(quote, [{ ...item, id: "different" }]), false);
  assert.equal(currentReplyQuote(quote, [{ ...item, notice: { ...item.notice, id: "other" } }]), false);
  const text = formatQuotedMessage(quote, "继续看看");
  assert.ok(text.includes(item.notice.title) && text.includes(item.notice.details));
  assert.ok(!text.includes(item.id) && !text.includes(item.notice.id));
});

test("desktop alerts wait for the next authorized read, skip history and close when revoked", () => {
  const shown = [], closed = [];
  const alerts = reportAlerts(item => {
    shown.push(item);
    return () => closed.push(item.id);
  });
  const published = report("published");
  const hidden = report("hidden", { supervisionId: "removed" });
  const privateTask = report("private", { runtimeTask: { id: "private" } });
  const state = { items: [report("history"), published, hidden, privateTask] };
  const older = alerts.begin();
  for (const id of [published.id, hidden.id, privateTask.id, "unknown"]) alerts.queue(id);
  older(state);
  assert.deepEqual(shown, []);
  alerts.begin()(state);
  alerts.queue(published.id);
  alerts.begin()(state);
  assert.deepEqual(shown, [published]);
  alerts.begin()({ items: [] });
  assert.deepEqual(closed, [published.id]);
  alerts.queue(published.id);
  alerts.clear();
  alerts.begin()(state);
  assert.deepEqual(shown, [published]);
});

test("legacy completed events can carry excerpts, new reports and actionable signals remain individual", () => {
  const identity = { agent: "host/one", session: "session" };
  const completed = (id, opts = {}) => ({
    ...report(id, { kind: "done", eventId: id, details: "公开摘录",
      observations: [{ ...identity, observation: { phase: "completed" } }],
      grantVersions: [{ ...identity, version: 1 }], ...opts }),
    sources: [{ ...identity, event: id }],
  });
  const old = Array.from({ length: 88 }, (_, i) => completed("old" + i));
  const next = [completed("decision", { verdict: "decide" }), completed("report", { projectReport: true }),
    completed("update", { projectReport: true }), completed("last")];
  const rows = chatFeed([...old, ...next], []);
  assert.deepEqual(entries(rows), [old.at(-1), ...next]);
  assert.deepEqual(entries(chatFeed([...old, ...next], [], new Set([rows[0].id]))), [...old, ...next]);
});
