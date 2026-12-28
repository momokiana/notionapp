import test from "node:test";
import assert from "node:assert/strict";
import { call, message, text, workspace } from "./event-fixture.ts";

for (const action of ["restart", "read", "cancel", "reassign", "revoke and grant", "lost model"] as const) {
  test("quiet synchronization stores only a reference and rechecks on " + action, async (t) => {
    const f = workspace(t, async () => message("安静结束后的评估。"));
    f.hooks.review = async () => call("audit_reply", { kind: "conversation", speech: "安静结束后的评估。" });
    await f.bind();
    f.grant();
    const { id } = await f.follow();
    await f.assistant.manage({ op: "quiet", until: f.now + 5000 });
    await f.advance(1);
    f.reply("只在获准原会话和跟进中出现的正文");
    f.publish({ updatedAt: f.now });
    await f.advance(1000);
    assert.equal(f.assistant.state().affairs?.[0]?.observed, "next");
    assert.equal(f.history.length, 0);
    assert.equal(f.notices.length, 0);
    const deferred = JSON.stringify(f.store.getSetting("assistantDeferred"));
    assert.match(deferred, /next/);
    assert.doesNotMatch(deferred, /只在获准|跟进此轮/);
    if (action === "read") {
      const target = { agent: f.a.key, session: f.a.sessionKey! };
      await f.assistant.manage({ op: "read", ...target, event: "next", previous: null });
      await f.assistant.manage({ op: "read", ...target, event: "new", previous: "next" });
      await f.assistant.manage({ op: "read", ...target, event: "stale", previous: "next" });
      assert.equal(f.assistant.state().reading?.[JSON.stringify([f.a.key, f.a.sessionKey])], "new");
    }
    if (action === "cancel") await f.assistant.manage({ op: "cancel", id });
    if (action === "reassign") await f.bind(f.a, "另一个项目");
    if (action === "revoke and grant") { f.revoke(); f.grant(); }
    if (action === "lost model") f.hooks.script = undefined;
    f.restart();
    await f.advance(5000);
    f.hooks.script = async () => message("旧事件不重放");
    f.restart();
    await f.advance(1000);
    assert.equal(f.notices.length, action === "restart" ? 1 : 0);
    assert.equal(f.history.length, action === "restart" ? 1 : 0);
    if (action === "restart") {
      assert.equal(f.notices[0]!.service, "digest");
      assert.equal(f.notices[0]!.body, "安静结束后的评估。");
    }
  });
}

test("unavailable Astra leaves authorized message sync, acknowledgements and timed reminders intact", async (t) => {
  const f = workspace(t);
  f.grant();
  await f.follow(f.now + 3000);
  await f.assistant.manage({ op: "create", kind: "reminder", dueAt: f.now + 2000, text: "拿取样品" });
  f.reply("还在查，稍后再给你结论。");
  f.publish();
  await f.advance(1000);
  assert.equal(f.assistant.state().affairs?.find((a) => a.agent)?.latest, "还在查，稍后再给你结论。");
  assert.equal(f.notices.length, 0);
  f.hooks.script = async () => message("不能自动补办");
  f.restart();
  await f.advance(2000);
  assert.equal(f.history.length, 0);
  assert.equal(f.notices.length, 2);
  assert.ok(f.notices.some((n) => n.body === "拿取样品"));
  assert.ok(f.notices.some((n) => n.body.includes("尚未核实结论")));
  assert.equal(f.submissions.length, 0);
});

test("sync with background and follow but no notification grant cannot wake or publish", async (t) => {
  const f = workspace(t, async () => message());
  f.grant(f.a, ["read", "background", "follow"]);
  await assert.rejects(f.follow(f.now + 1000), /权限/);
  await f.follow();
  f.reply();
  f.publish();
  await f.advance(1000);
  assert.equal(f.assistant.state().affairs?.[0]?.observed, "next");
  assert.equal(f.history.length, 0);
  assert.deepEqual(f.notices, []);
});

for (const verdict of ["skip", "ok", "working"] as const) {
  test("the same original goes to Astra and the notification depends on verdict " + verdict, async (t) => {
    const f = workspace(t, async () => verdict === "skip" ? text('{"verdict":"skip"}') : message("模型答复", verdict));
    f.grant();
    await f.follow();
    f.reply("暂时放一放吧");
    f.publish();
    await f.advance(1000);
    assert.equal(f.history.length, 1);
    assert.match(JSON.stringify(f.history), /暂时放一放吧/);
    assert.deepEqual(f.notices.map((n) => n.verdict), verdict === "skip" ? [] : [verdict]);
    assert.equal(f.submissions.length, 0);
  });
}


test("old rejected requests cannot acquire notification rights from a later grant", async (t) => {
  const f = workspace(t);
  f.grant();
  f.store.putSetting("affairs", [{
    id: "old", agent: f.a.key, session: f.a.sessionKey, state: "paused",
    kind: "follow", text: "旧委托", createdAt: f.now - 60_000, actionId: "old-action",
    receipt: { requestId: "old", after: "previous", rejection: "过去的拒绝消息" },
  }]);
  f.store.putNotice("legacy", f.now, {
    id: "legacy", ts: f.now, kind: "reminder", agent: f.a.key, agentSessionKey: f.a.sessionKey,
    title: "过往回执", body: "无权限版本的历史通知",
  });
  f.restart();
  await f.assistant.manage({ op: "resume", id: "old" });
  assert.deepEqual(f.assistant.noticesSince(0), []);
  assert.deepEqual(f.notices, []);
});

test("a late model verdict cannot delay or duplicate an existing timed commitment", async (t) => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const f = workspace(t, async () => { await wait; return message("迟到的判断", "ok"); });
  f.grant();
  await f.follow(f.now + 1000);
  f.reply();
  f.publish();
  await f.advance(10);
  assert.equal(f.history.length, 1);
  await f.advance(1000);
  assert.equal(f.notices[0]?.kind, "reminder");
  release();
  await f.advance(1000);
  assert.equal(f.notices.length, 1);
  assert.doesNotMatch(f.notices[0]!.body, /迟到的判断/);
});


for (const state of ["active", "expired", "revoked", "unbound", "switched"] as const) {
  test("offline deadline with " + state + " grant discloses no work content", async (t) => {
    const f = workspace(t);
    await f.bind();
    f.grant(f.a, undefined, state === "expired" ? f.now + 500 : null);
    await f.follow(f.now + 1000);
    const link = f.assistant.state().projects![0]!;
    if (state === "switched") f.a.sessionKey = "different";
    else f.agents.shift();
    if (state === "revoked") f.revoke();
    if (state === "unbound") await f.assistant.manage({
      op: "unbind", agent: link.agent, session: link.session, previous: link.updatedAt,
    });
    await f.advance(1000);
    await f.advance(1000);
    assert.equal(f.reads.length, 1);
    assert.equal(f.notices.length, state === "active" ? 1 : 0);
    if (state !== "active") return;
    const notice = f.notices[0]!;
    assert.match(notice.body, /离线/);
    assert.doesNotMatch(notice.title + notice.body, /浮岛|sample|跟进此轮/);
    assert.equal(notice.agent, undefined);
    assert.equal(f.assistant.noticesSince(0).length, 1);
    f.revoke();
    assert.equal(f.assistant.noticesSince(0).length, 0);
  });
}
