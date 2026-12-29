import { confirmedOriginal, originalAuthor } from "../src/lib/original-author.ts";
import { agenda, futureLocalTime, localTime } from "../src/lib/agenda.ts";
import "./protocol-resolver.mjs";
const { chatPresentation, replyOwnsLinks } = await import("../src/lib/chat-presentation.ts");
import { readingPosition } from "../src/lib/reading.ts";
import { checkedPairing, relayBody, restDeadline, networkMessage, exchange } from "../src/lib/response.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { sameProjectTarget } from "../../../packages/protocol/src/index.ts";
import {
  awaitingReceipt,
  followLink,
  decisionFor,
  conversationId,
  inboxEntry,
  inboxSearch,
  inboxSections,
  messageTime,
  linkedFollow,
  openedBrief,
  previewPool,
  sortInbox,
} from "../src/lib/inbox.ts";

const agent = {
  key: "pc/t",
  title: "重构",
  deviceId: "pc",
  harness: "codex",
  sessionKey: "one",
  cwd: "/tmp/北岸",
  status: "idle",
};
const link = {
  agent: "pc/t",
  device: "pc",
  harness: "codex",
  session: "one",
  cwd: agent.cwd,
  project: "北岸",
  role: "引擎",
  goal: "复核存档",
};
const follow = {
  agent: "pc/t",
  session: "one",
  state: "decision",
  origin: { device: "pc", harness: "codex", cwd: agent.cwd },
  latest: "需要复核",
  observed: "a",
};
const reply = { id: "a", kind: "assistant_message", session: "one", turnId: "t", text: "存档已修好", ts: 42 };
const page = (events) => ({ sessionKey: "one", events });
const item = (message = reply, read, props = {}) =>
  inboxEntry({ ...agent, ...props }, undefined, link, undefined, page([message]), read, false);

test("the session list groups each identity once, preserving decisions, unread replies and a running update", () => {
  const decision = item(reply, reply.id, { status: "blocked" });
  const busy = item({ ...reply, phase: "commentary", text: "已核对高度。" }, undefined,
    { key: "pc/assembly", observation: { phase: "running" } });
  const offline = { ...busy, a: { ...busy.a, key: "pc/offline" }, offline: true };
  const recent = item(reply, undefined, { key: "pc/check" });
  const gap = item(undefined, undefined, { key: "pc/gap", status: "working", observation: { phase: "unknown" } });
  assert.match(busy.preview, /公开进度/);
  assert.equal(busy.unread, false);
  assert.equal(busy.anchor, undefined);
  assert.equal(recent.unread, true);
  assert.equal(decision.decision, true);
  assert.deepEqual(inboxSections([recent, offline, busy, gap, decision]), [
    { title: "要我决定", data: [decision] },
    { title: "正在忙", data: [busy] },
    { title: "最近消息", data: [recent, offline, gap] },
  ]);
  assert.deepEqual(inboxSections([]), []);
});

test("local message clocks keep yesterday and today's events distinct across midnight", () => {
  const today = new Date(2026, 0, 1, 0, 1);
  assert.equal(messageTime(today.getTime(), today), "00:01");
  assert.equal(messageTime(new Date(2025, 11, 31, 23, 59).getTime(), today), "昨天 23:59");
  assert.equal(messageTime(new Date(2025, 11, 30, 8, 0).getTime(), today), "2025/12/30 08:00");
  assert.equal(messageTime(0, today), "");
});

test("identical titles cannot re-use another device, directory or session's project and read state", () => {
  assert.ok(sameProjectTarget(link, agent));
  assert.equal(linkedFollow(agent, [follow]), follow);
  for (const alt of [{ deviceId: "pc2" }, { cwd: "/tmp/other" }, { sessionKey: "two" }, { harness: "dsh" }]) {
    const next = { ...agent, ...alt };
    assert.equal(sameProjectTarget(link, next), false);
    assert.equal(linkedFollow(next, [follow]), undefined);
  }
  assert.notEqual(conversationId("a:b", "c"), conversationId("a", "b:c"));
  assert.equal(inboxSearch(agent, "书房", link, "书房 ＣＯＤＥＸ 存档 引擎"), true);
  assert.equal(inboxSearch(agent, "书房", link, "宿舍 引擎"), false);
  assert.equal(item(reply, undefined, { sessionKey: "two" }).preview, "");
  assert.equal(item({ ...reply, session: "two" }).unread, false);
});

test("a pending receipt cannot claim prior text as an answer or follow a moved workspace", () => {
  const pending = { ...follow, kind: "follow", actionId: "act", state: "waiting" };
  assert.ok(awaitingReceipt(pending));
  assert.ok(!awaitingReceipt({ ...pending, turnId: "new" }));
  assert.deepEqual(followLink(pending, agent), {
    label: "打开会话", params: { agent: agent.key, session: "one", event: "" },
  });
  const verified = { ...pending, turnId: "new", observed: "report" };
  assert.equal(followLink(verified, agent).params.event, "report");
  assert.equal(followLink({ ...verified, awaitingInput: true }, agent).label, "查看问题");
  for (const other of [{ cwd: "/tmp/other" }, { deviceId: "pc2" }, { sessionKey: "two" }, { harness: "dsh" }])
    assert.equal(followLink(verified, { ...agent, ...other }), undefined);
  const row = (input) => inboxEntry(agent, pending, link, undefined, input, undefined, false);
  assert.equal(row(page([reply])).label, "待核对接收");
  assert.doesNotMatch(row(page([reply])).preview, /已修好/);
  assert.equal(row(page([{ ...reply, text: "要继续吗？" }])).label, "待核对接收");
});

test("reading an original cannot resolve a decision; partial text, URL and errors are separate", () => {
  const decided = item({ ...reply, text: "请你选择方案。" }, "a", { status: "blocked" });
  assert.equal(decided.unread, false);
  assert.equal(decided.decision, true);
  assert.equal(item({ ...reply, text: "要继续吗？", partial: true }).decision, false);
  assert.equal(item({ ...reply, text: "可以改吗？", truncated: true }).decision, false);
  assert.equal(item({ ...reply, text: "结果 https://example.invalid/x? `请确认`" }).decision, false);
  assert.equal(item({ ...reply, text: "请你选择" }, undefined, { status: "blocked", errored: true }).decision, false);
  const report = `内容经过核对，已生成记录。\n\n` + "```\n是否允许修改？\n```\n\n要删掉旧记录吗？删除后不能自动恢复。";
  const needsDecision = inboxEntry(
    agent,
    undefined,
    link,
    undefined,
    page([{ ...reply, text: report }]),
    "a",
    false,
  );
  assert.equal(needsDecision.decision, false);
  assert.equal(needsDecision.preview, report.replace(/\s+/g, " "));
  const busy = item({ ...reply, ts: 999, partial: true });
  const waiting = item(reply);
  assert.deepEqual([busy, waiting, decided].sort(sortInbox), [decided, waiting, busy]);
  const pending = inboxEntry(
    agent,
    follow,
    link,
    undefined,
    { ...page([reply]), pendingQuestions: [{ questions: [{ question: "现在可以改文件吗？" }] }] },
    "a",
    false,
  );
  assert.equal(pending.preview, "现在可以改文件吗？");
  assert.equal(pending.anchor, undefined);
});

test("only a complete, identical original from the acknowledged turn earns the forwarded label", () => {
  const original = { ...reply, kind: "user_message", text: "  一行\n下一行  " };
  const sent = { agentSessionKey: agent.sessionKey, action: { kind: "send", state: "done", agent: agent.key,
    text: original.text, delivery: { requestId: "request", status: "accepted", turnId: "t" } } };
  const show = (msg) => inboxEntry(agent, undefined, link, sent, page([msg]), undefined, false);
  assert.equal(show(original).preview, "爱弥斯代发 · " + original.text);
  for (const alt of [{ text: original.text.trim() }, { turnId: "other" }, { truncated: true }])
    assert.match(show({ ...original, ...alt }).preview, /^用户原文/);
  assert.equal(show({ ...original, synthetic: true }).preview, "");
  assert.equal(confirmedOriginal([original], original.id, "one", "t", original.text), true);
  const repeated = [{ ...original, id: "other" }, original];
  assert.equal(confirmedOriginal(repeated, original.id, "one", "t"), false);
  assert.equal(confirmedOriginal([original, { ...original, turnId: "different" }], original.id, "one", "t"), false);
  assert.equal(confirmedOriginal([original], original.id, "one", "wrong"), false);
  assert.equal(confirmedOriginal([original], original.id, "two", "t"), false);
  assert.match(
    inboxEntry(agent, undefined, link, sent, page(repeated), undefined, false).preview,
    /^用户原文/,
  );
  sent.action.delivery.status = "queued";
  assert.match(show(original).preview, /^用户原文/);
});

test("paging keeps at most three reads in flight and never starts an aborted queued read", async () => {
  const pool = previewPool(3);
  const stop = new AbortController();
  const ok = new AbortController();
  let active = 0,
    max = 0;
  const seen = [];
  const results = Array.from({ length: 12 }, (_, i) =>
    pool(i === 7 ? stop.signal : ok.signal, async () => {
      seen.push(i);
      max = Math.max(++active, max);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (i === 2) throw new Error("offline");
      return i;
    }),
  );
  stop.abort();
  const settled = await Promise.allSettled(results);
  assert.equal(max, 3);
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11]);
  assert.equal(settled.filter((s) => s.status === "rejected").length, 2);
});

test("agenda groups local dates and rejects invalid, past, missing and ambiguous wall times", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const now = Date.parse("2026-03-08T06:00Z");
    assert.equal(localTime(now), "2026-03-08 01:00");
    assert.equal(futureLocalTime("2026-03-08 03：10", now), Date.parse("2026-03-08T07:10Z"));
    for (const text of ["2026-03-08 01:00", "2026-03-08 02:30", "2026-11-01 01:30", "2026-04-31 13:00"])
      assert.equal(futureLocalTime(text, now), undefined);
    const groups = agenda(
      [
        { state: "done" },
        { state: "decision" },
        { state: "waiting", dueAt: now - 7200000 },
        { state: "paused" },
        { state: "waiting", dueAt: now + 22 * 3600000 },
        { state: "waiting", dueAt: now + 600000 },
      ],
      now,
    );
    assert.deepEqual(
      groups.map((g) => g.title),
      ["等你决定", "已到期", "今天", "之后", "已暂停", "已结束"],
    );
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("a notification and an immediate follow-up keep relay order across a slow refresh and clock skew", async () => {
  const { reconcileAssistantRead } = await import("../src/lib/assistant-sync.ts");
  const notice = { id: "notice", ts: 5, role: "notice" };
  const follow = { id: "question", ts: 4, order: 6, role: "user" };
  const before = { items: [], busy: false };
  const result = reconcileAssistantRead(before, { ...before, items: [follow] }, { items: [notice] });
  assert.deepEqual(result.items, [notice, follow]);
});

test("a slow REST refresh keeps new socket replies and never resurrects untouched cleared history", async () => {
  const { reconcileAssistantRead } = await import("../src/lib/assistant-sync.ts");
  const old = { id: "old", ts: 1 };
  const initial = { id: "first", ts: 2, text: "等待" };
  const before = { items: [old, initial], busy: true, busyLabel: "在想" };
  const final = { ...initial, text: "已收到回信" };
  const fresh = { id: "socket", ts: 4, text: "新提醒" };
  const current = { items: [old, final, fresh], busy: false, busyLabel: null };
  const rest = { items: [initial, { id: "from-server", ts: 3 }], busy: true };
  const result = reconcileAssistantRead(before, current, rest);
  assert.deepEqual(
    result.items.map((i) => i.id),
    ["first", "from-server", "socket"],
  );
  assert.equal(result.items[0].text, "已收到回信");
  assert.equal(result.busy, false);
  assert.equal(rest.items[0].text, "等待");
});

test("invalid relay responses and partial pairing cannot become successful operations or leak response data", async () => {
  const respond = (text, ok = true, status = 200) => ({ text: async () => text, ok, status });
  const pair = { device: { kind: "viewer", id: "synthetic", name: "模拟器" }, token: "test" };
  assert.deepEqual(checkedPairing(await relayBody(respond("\ufeff" + JSON.stringify(pair)))), pair);
  for (const payload of ["not-json", "", "null", '{"token":"test"', "<html>test</html>"]) {
    await assert.rejects(
      () => relayBody(respond(payload)),
      (e) => /回信不完整/.test(e.message) && !e.message.includes("test"),
    );
  }
  for (const p of [
    null,
    {},
    { device: pair.device },
    { ...pair, token: " " },
    { ...pair, device: { ...pair.device, kind: "host" } },
  ])
    assert.throws(() => checkedPairing(p), /配对信息/);
  assert.deepEqual(await relayBody(respond("invalid", false, 401)), {});
  assert.deepEqual(await relayBody(respond('{"error":{"message":"已过期"}}', false, 401)), {
    error: { message: "已过期" },
  });
});

test("the draft stays below its source context and a stale confirmation never appears below a receipt", () => {
  const card = {
    id: "card",
    ts: 90,
    agentSessionKey: "one",
    role: "assistant",
    action: { agent: agent.key, kind: "send", text: "保存了吗？", state: "pending", after: "reply" },
  };
  const note = {
    id: "note",
    draftNote: { card: "card", promptLength: "拟好了，确认后才发。".length },
    ts: 100,
    role: "assistant",
    via: "text",
    text: "存档的原话：正在核对\n拟好了，确认后才发。",
    sources: [{ agent: agent.key, session: "one", event: "reply" }],
  };
  for (const state of ["pending", "cancelled", "done", "expired"]) {
    const a = { ...card, action: { ...card.action, state } };
    const list = chatPresentation([a, note]);
    assert.equal(list.at(-1), a);
    assert.equal(list[0].text, "存档的原话：正在核对");
  }
  const other = {
    ...note,
    draftNote: { ...note.draftNote, card: "different" },
    sources: [{ agent: "another", session: "one", event: "reply" }],
  };
  assert.deepEqual(chatPresentation([card, other]), [card, other]);
  assert.match(note.text, /确认后/);
});

test("a delayed daily or quiet-time notification only opens the exact retained report", () => {
  const report = (id, service) => ({ role: "notice", notice: { id, service, kind: "progress" } });
  const morning = report("n_morning", "daily");
  const later = report("n_later", "digest");
  const entries = [morning, report("n_follow", "reply"), later];
  assert.equal(openedBrief(entries, "n_morning"), morning);
  assert.equal(openedBrief(entries, "n_later"), later);
  assert.equal(openedBrief(entries.slice(1), "n_morning"), undefined);
  assert.equal(openedBrief(entries, "n_follow"), undefined);
  assert.equal(openedBrief(entries, ""), undefined);
  assert.equal(openedBrief([{ ...morning, role: "user" }], "n_morning"), undefined);
  assert.equal(openedBrief([{ ...morning, notice: { ...morning.notice, runtimeTask: {} } }], "n_morning"), undefined);
});

test("opening an alert does not mark a reply past the edge of the phone screen as read", () => {
  const rows = ["old", "long", "reply", "unmounted"].map((id) => ({ id }));
  const cells = new Map([
    ["old", { y: 10, height: 44 }],
    ["long", { y: 75, height: 700 }],
    ["reply", { y: 790, height: 125 }],
  ]);
  assert.equal(readingPosition(rows, cells, 0, 0), undefined);
  assert.equal(readingPosition(rows, cells, 0, 80), "old");
  assert.equal(readingPosition(rows, cells, 200, 300), "long");
  assert.equal(readingPosition(rows, cells, 520, 300), "long");
  assert.equal(readingPosition(rows, cells, 610, 300), "reply");
  assert.equal(readingPosition(rows, cells, 990, 300), undefined);
});

test("the tab badge and chat follow current original questions without trusting old briefs", () => {
  const now = { ...agent, updatedAt: 10 };
  const source = {
    agent: agent.key,
    session: agent.sessionKey,
    event: "a",
    review: { origin: follow.origin, updatedAt: 10, question: "暖色吗？" },
  };
  const hint = decisionFor(now, undefined, source, undefined);
  assert.deepEqual(hint, { event: "a", quote: "暖色吗？" });
  assert.equal(inboxEntry(now, undefined, link, undefined, undefined, "a", false, hint).anchor, "a");
  for (const change of [
    { updatedAt: 11 },
    { sessionKey: "two" },
    { deviceId: "other" },
    { harness: "dsh" },
    { cwd: "/old" },
    { where: "moved" },
    { errored: true },
  ]) {
    assert.equal(decisionFor({ ...now, ...change }, undefined, source, undefined), undefined);
  }
  const current = { ...page([{ ...reply, text: "请确认暖色？" }]), revision: 10 };
  assert.equal(decisionFor(now, undefined, undefined, current), undefined);
  assert.equal(decisionFor(now, follow, undefined, current).event, "a");
  const handled = { ...page([{ ...reply, id: "b", kind: "user_message", text: "好的" }]), revision: 10 };
  assert.equal(decisionFor(now, undefined, source, handled), undefined);
  assert.equal(decisionFor(now, follow, source, handled), undefined);
  assert.equal(decisionFor(now, undefined, undefined, { ...current, revision: 9 }), undefined);
  assert.equal(
    decisionFor(
      now,
      undefined,
      undefined,
      { ...current, events: [{ ...current.events[0], partial: true }] },
    ),
    undefined,
  );
  assert.equal(decisionFor(now, undefined, undefined, { ...current, sessionKey: "old" }), undefined);
});
test("only an adjacent receipt with the same agent, session and reply shares its links", () => {
  const action = {
    agentSessionKey: "one",
    action: { agent: agent.key, kind: "send", state: "done",
      delivery: { requestId: "req", status: "accepted", turnId: "turn", originalId: "input", replyId: "abc" } },
  };
  const notice = { agentSessionKey: "one", notice: { agent: agent.key, eventId: "abc" } };
  assert.equal(replyOwnsLinks(action, notice), true);
  assert.equal(replyOwnsLinks({ ...action, action: { ...action.action, state: "pending" } }, notice), false);
  assert.equal(replyOwnsLinks({ ...action, action: { ...action.action, after: "abc" } }, notice), false);
  assert.equal(replyOwnsLinks(action), false);
  assert.equal(replyOwnsLinks(action, { ...notice, agentSessionKey: "two" }), false);
  assert.equal(replyOwnsLinks(action, { ...notice, notice: { ...notice.notice, agent: "other" } }), false);
  assert.equal(replyOwnsLinks(action, { ...notice, notice: { ...notice.notice, eventId: "abd" } }), false);
});

test("cold pairing waits longer than reads and unknown writes are not offered a blind retry", () => {
  assert.equal(restDeadline("/v1/pair"), 30000);
  assert.equal(restDeadline("/v1/assistant"), 12000);
  assert.match(networkMessage("/v1/pair", "POST", true), /设备列表.*新/);
  assert.match(networkMessage("/v1/pair", "POST", false), /网络/);
  assert.match(networkMessage("/v1/assistant/messages", "POST", false), /先刷新核对/);
  assert.match(networkMessage("/v1/assistant", undefined, true), /稍后刷新/);
});

test("a slow body and a lost first response never retry a write or echo a private URL", async () => {
  for (const stalled of [true, false]) {
    let calls = 0;
    const request = async (url, { signal }) => {
      calls++;
      if (!stalled) throw new Error(url);
      return {
        ok: true,
        status: 200,
        text: () =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error(url)), { once: true });
          }),
      };
    };
    await assert.rejects(
      exchange("https://example.invalid", "/v1/assistant?private=redacted", { method: "POST" }, 20, request),
      (e) => {
        assert.equal(e.timedOut, stalled);
        assert.match(e.message, /刷新核对/);
        assert.doesNotMatch(e.message, /example|private|redacted/);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});

test("editing a draft only saves, then confirmation targets the saved version", async () => {
  const { draftButton, pendingActionIsCurrent } = await import("../src/lib/assistant-sync.ts");
  const a = { id: "first", state: "pending", kind: "send", text: "原文" };
  const next = { ...a, text: "  新稿\n", id: "second" };
  assert.deepEqual(draftButton(a, next.text, true), { op: "save", disabled: false });
  assert.deepEqual(draftButton(a, next.text, false), { op: "save", disabled: false });
  assert.deepEqual(draftButton(next, next.text, true), { op: "confirm", disabled: false });
  assert.equal(draftButton(next, next.text, false).disabled, true);
  assert.equal(draftButton(next, "  ", true).disabled, true);
  const rows = [{ id: "card", action: next }];
  assert.ok(pendingActionIsCurrent(rows, "second", "card"));
  assert.ok(!pendingActionIsCurrent(rows, "first", "card"));
  assert.ok(!pendingActionIsCurrent([], "second", "card"));
  assert.ok(!pendingActionIsCurrent(rows, "second", "another"));
  for (const state of ["running", "cancelled", "queued", "done", "failed", "expired", "unknown"]) {
    const live = [{ id: "card", action: { ...next, state } }];
    assert.equal(pendingActionIsCurrent(live, "second", "card"), false);
    assert.equal(pendingActionIsCurrent(live, "second", "card", { allowRunning: true }), state === "running");
  }
});

test("an acknowledged user turn cannot inherit sender labels from a different workspace or conflicting receipt", () => {
  const event = { ...reply, kind: "user_message", text: "原文" };
  const delivery = { requestId: "r", status: "accepted", turnId: "t", originalId: event.id };
  const request = { requestId: "r", agent: agent.key, session: event.session, input: event.text };
  const pending = { request, result: delivery };
  const action = { kind: "send", state: "done", origin: follow.origin, text: event.text, agent: agent.key, delivery };
  const sent = { agentSessionKey: "one", action };
  const who = (a, items = [sent], row) => originalAuthor(a, event, [event], items, [], row, delivery);
  assert.equal(who(agent), "爱弥斯代发");
  assert.equal(who(agent, [{ ...sent, action: { ...action, state: "cancelled" } }]), "用户原文");
  assert.equal(who({ ...agent, cwd: "/other" }), "用户原文");
  assert.equal(who(agent, [{ ...sent, action: { ...action, delivery: { ...delivery, originalId: "other" } } }]), "用户原文");
  assert.equal(who(agent, [], pending), "我 · 手机");
  assert.equal(who(agent, [sent], pending), "用户原文");
});
