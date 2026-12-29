import assert from "node:assert/strict";
import test from "node:test";
import "./protocol-resolver.mjs";
const { visibleActivity, activityLink, activityRows, authorizedWatches, handoffFor, watchLabel, watchSummary } = await import("../src/lib/activity.ts");

const target = { agent: "peer/work", device: "peer", session: "work", harness: "codex", cwd: "/sample" };
const grant = { target, version: 7, capabilities: ["read", "follow", "background"], expiresAt: 300 };
const agent = { key: target.agent, deviceId: "peer", sessionKey: target.session, cwd: target.cwd, harness: target.harness };
const live = { link: "online", devices: { peer: { online: true } }, agents: { peer: [agent] } };
const watch = { id: "task", agent: target.agent, session: target.session, scope: "校对", goal: "复核样张",
  grantVersion: 7, confirmedAt: 30, expiresAt: 200, endedAt: 200, endReason: "expired", checks: [
    { at: 40, outcome: "read", readAt: 41, reason: "未找到本轮公开内容" },
    { at: 50, outcome: "missed", count: 3 },
    { at: 80, outcome: "failed", reason: "离线" },
    { at: 90, outcome: "reviewed", source: { agent: target.agent, session: "work", event: "line" },
      readAt: 91, excerpt: "正在复核", assessment: "抽样范围符合约定", next: "等复核结果" },
    { at: 100, outcome: "running", assessment: "尚未结束的检查" },
  ] };

test("the combined feed keeps every decision and puts risk and judgement ahead of the quote", () => {
  const decision = { id: "choice", supervisionId: watch.id, notice: { title: "样张", body: "需要补印吗", ts: 205, verdict: "decide" } };
  const earlier = { ...decision, id: "first", notice: { ...decision.notice, ts: 201, body: "需要改尺寸吗" } };
  const rows = activityRows({ watches: [watch], items: [decision, earlier], works: [], sends: [], affairs: [], now: 230 });
  const combined = visibleActivity(rows, "all");
  assert.equal(combined[0].id, watch.id);
  assert.equal(combined[0].waiting, true);
  assert.equal(combined[0].decision, "需要补印吗");
  assert.equal(combined[0].note, "抽样范围符合约定");
  assert.match(combined[0].risk, /失败 1 次.*漏查 3 次/);
  assert.equal(combined[1].note, "需要改尺寸吗");
  assert.equal(visibleActivity(rows, "notice").length, 2);
  const stopped = { ...watch, historyOnly: true, handover: { state: "silent", at: 207, summary: "值守已结束，等样张。" } };
  assert.equal(watchSummary(stopped).summary, stopped.handover.summary);
  assert.match(watchSummary(stopped).risk, /暂离线/);
});

test("a slot, a read, an assessment and missed checks do not share a count", () => {
  const s = watchSummary(watch);
  assert.equal(s.count, "读取 2 次 · 审查 1 次 · 失败 1 次 · 漏查 3 次");
  assert.equal(s.latest.source.event, "line");
  assert.equal(s.review.next, "等复核结果");
  assert.equal(watchLabel(watch, 210), "到期结束");
  const legacy = { ...watch, legacyReceiptOnly: true, checks: undefined, endedAt: undefined, endReason: undefined };
  assert.equal(watchLabel(legacy, 220), "仅有接班回执");
  assert.match(watchSummary(legacy).count, /暂无/);
  assert.equal(watchLabel({ ...legacy, legacyReceiptOnly: false }, 201), "已到期，等待同步");
});

test("a chat, the handoff confirmation, and a supervised notification all open the same exact detail", () => {
  const other = { ...watch, id: "other", endedAt: 220 };
  const watches = [other, watch];
  const notice = { id: "n", supervisionId: "task", notice: { title: "更新", body: "已核对", ts: 200 } };
  const card = { id: "c", action: { kind: "supervise", state: "done", supervisionDraft: watch } };
  const answer = { text: "怎么样了", supervisionId: "task" };
  assert.equal(handoffFor({ text: watch.goal, sources: [watch.checks[3].source] }, watches), undefined);
  assert.equal(handoffFor({ ...answer, dialogue: { excluded: true } }, watches), undefined);
  for (const it of [answer, notice, card]) assert.equal(handoffFor(it, watches), watch);
  const rows = activityRows({ watches, items: [notice, card, answer], sends: [], works: [], affairs: [], now: 221 });
  assert.equal(rows.length, 3);
  assert.deepEqual(activityRows({ watches: [], items: [card, notice], sends: [], works: [], affairs: [], now: 301 }), []);
  assert.deepEqual(activityLink(rows.find(row => row.id === "n")), activityLink({ kind: "watch", id: "task" }));
  assert.deepEqual(activityLink(rows.find(row => row.id === "task")), { pathname: "/progress", params: { kind: "watch", id: "task" } });
});

test("old grants, offline state, reassignment, duplicate agents or another pairing cannot expose history", () => {
  const read = (g = grant, l = live, at = 200) => authorizedWatches([watch], [g], l, at);
  assert.deepEqual(read(), { watches: [watch], deadline: 300 });
  for (const view of [read({ ...grant, version: 8 }), read({ ...grant, capabilities: ["read"] }), read({ ...grant, capabilities: ["read", "follow"] }), read(grant, live, 300),
    read(grant, { ...live, link: "offline" }), read(grant, { ...live, devices: {} }),
    read(grant, { ...live, agents: { peer: [agent, agent] } }),
    read(grant, { ...live, agents: { peer: [{ ...agent, sessionKey: "different" }] } }),
    read(grant, { ...live, agents: { peer: [{ ...agent, cwd: "/another" }] } })])
    assert.deepEqual(view.watches, []);
  const rows = activityRows({ watches: [], sends: [], items: [
    { id: "card", action: { kind: "send", state: "pending", summary: "未授权的草稿" } },
    { id: "n", notice: { title: "原目标" }, supervisionId: "task" },
  ], works: [{ id: "x", state: "completed", title: "旧草稿" }], affairs: [], now: 200 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].history, true);
  assert.doesNotMatch(JSON.stringify(rows), /草稿|原目标/);
});

test("a follow-up supersedes just the decision it updates, preserving other choices and the original notice", () => {
  const one = { id: "print", supervisionId: watch.id, notice: { handover: true, verdict: "decide", body: "加印？", ts: 152 } };
  const other = { id: "trim", supervisionId: watch.id, notice: { verdict: "decide", body: "裁边？", ts: 160 } };
  const feed = (decision, items) => activityRows({
    items, watches: [{ ...watch, handover: { state: "silent", at: 245, decision, replaces: ["print"],
      summary: "复核后更新", next: decision === "open" ? "加印几份？" : undefined } }],
    works: [], sends: [], affairs: [], now: 250,
  });
  const prior = { ...watch, handover: { state: "decide", at: 151, summary: "需补印", next: "加印？" } };
  const before = activityRows({ watches: [prior], items: [one], works: [], sends: [], affairs: [], now: 180 });
  assert.equal(visibleActivity(before, "all")[0].waiting, true);
  const resolved = feed("resolved", [one]);
  assert.equal(visibleActivity(resolved, "all")[0].waiting, false);
  assert.equal(visibleActivity(resolved, "notice")[0].label, "已更新");
  assert.equal(visibleActivity(feed("resolved", [one, other]), "all")[0].decision, "裁边？");
  const open = visibleActivity(feed("open", [one, other]), "all");
  assert.deepEqual(open.map(r => r.decision || r.note), ["加印几份？", "裁边？"]);
  assert.ok(open.every(r => r.waiting));
  assert.match(watchLabel({ ...watch, handover: { state: "pending" } }, 201), /待交班/);
});
