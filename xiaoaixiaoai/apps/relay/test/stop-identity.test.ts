import assert from "node:assert/strict";
import test from "node:test";
import { call, message, text, workspace } from "./event-fixture.ts";

for (const reason of ["no grant", "binding only", "read only", "no notify", "no background", "no model", "expired", "quiet", "changed cwd", "lost connection", "next turn", "grant replacement"] as const) {
  test("a touched terminal cannot wake Astra or fall back to a read with " + reason, async (t) => {
    const f = workspace(t, reason === "no model" ? undefined : async () => message());
    if (reason === "binding only") await f.bind();
    else if (reason !== "no grant") {
      f.grant(f.a, reason === "read only" ? ["read"] : reason === "no notify" ? ["background"]
        : reason === "no background" ? ["notify"] : undefined, reason === "expired" ? f.now + 10 : null);
    }
    if (reason === "quiet") await f.assistant.manage({ op: "quiet", until: f.now + 10_000 });
    f.publish();
    f.assistant.noteUserTouch(f.a.key);
    f.publish({ status: "done" });
    if (reason === "changed cwd") f.a.cwd = "/work/reused";
    if (reason === "next turn") f.a.turn = 2;
    if (reason === "lost connection") { f.assistant.onHostOffline("pc"); f.publish(); }
    if (reason === "grant replacement") { f.revoke(); f.grant(); }
    await f.advance(100);
    assert.equal(f.history.length, 0);
    assert.deepEqual([...f.reads, ...f.submissions, ...f.other, ...f.notices], []);
  });
}

for (const mode of ["skip", "invalid", "throw", "late"] as const) {
  test("blocked wake respects Astra " + mode + " without a fallback or replay", async (t) => {
    let release!: () => void;
    const wait = new Promise<void>((done) => { release = done; });
    const f = workspace(t, async () => {
      if (mode === "throw") throw Error("injected");
      if (mode === "late") { await wait; return message(); }
      return text(mode === "skip" ? '{"verdict":"skip"}' : "要你定\\n旧格式不能作为通知");
    });
    f.grant();
    f.publish();
    f.publish({ status: "blocked" });
    await f.advance(100);
    await f.advance(600);
    release();
    f.publish();
    await f.advance(15_000);
    assert.equal(f.history.length, 1);
    assert.deepEqual([...f.reads, ...f.submissions, ...f.other, ...f.notices], []);
  });
}

test("an unsolicited read cannot escape a wake even when another target has its own background grant", async (t) => {
  let step = 0;
  const f = workspace(t, async () => {
    switch (step++) {
      case 0: return call("read_agent", { agent: "pc/runtime:other" });
      case 1: return call("follow_up_agent", { agent: "pc/runtime:sample", text: "未经确认不得提交" });
      case 2: return call("read_agent", { agent: "pc/runtime:sample" });
      default: return message("这是模型选择的通知。", "partial");
    }
  });
  f.hooks.review = async () => call("audit_reply",{kind:"conversation", speech:"这是模型选择的通知。"});
  f.grant(); f.grant(f.b);
  f.publish();
  f.publish({ status: "done" });
  await f.advance(100);
  assert.deepEqual(f.history[0]!.tools.map((tool) => tool.name).sort(), ["list_agents", "read_agent"]);
  assert.ok(!JSON.stringify(f.history[0]).includes("sample 的原话"));
  assert.ok(!f.history[0]!.system.includes("pc/runtime:other"));
  assert.match(JSON.stringify(f.history.at(-1)), /sample 的原话/);
  assert.doesNotMatch(JSON.stringify(f.history), /other 的原话/);
  assert.deepEqual(f.reads, [f.a.key]);
  assert.deepEqual([...f.submissions, ...f.other], []);
  assert.equal(f.notices.length, 1);
  const n = f.notices[0]!;
  assert.equal(n.body, "这是模型选择的通知。");
  assert.equal(n.verdict, "partial");
  assert.equal(n.eventId, "sample-reply");
  assert.equal(n.agentSessionKey, f.a.sessionKey);
  assert.equal(f.assistant.noticesSince(0).length, 1);
  f.revoke();
  f.grant();
  assert.deepEqual(f.assistant.noticesSince(0), []);
});

for (const action of ["revoke", "turn changes", "switch back", "quiet"] as const) {
  test("late page never enters the next model call or reaches a viewer after " + action, async (t) => {
    const f = workspace(t, async (req) => req.messages.length === 1
      ? call("read_agent", { agent: "pc/runtime:sample" }) : message());
    f.grant();
    f.hooks.onRead = async () => {
      if (action === "revoke") f.revoke();
      if (action === "turn changes") f.a.turn = 2;
      if (action === "switch back") {
        f.publish({ sessionKey: "third" });
        f.publish({ sessionKey: "sample" });
      }
      if (action === "quiet") await f.assistant.manage({ op: "quiet", until: f.now + 1000 });
    };
    f.publish();
    f.publish({ status: "blocked" });
    await f.advance(100);
    assert.deepEqual(f.reads, [f.a.key]);
    assert.equal(f.history.length, 1);
    assert.deepEqual(f.notices, []);
  });
}

test("a batch is discarded as a whole if a member is revoked during interpretation", async (t) => {
  const f = workspace(t, async () => { f.revoke(f.b); return message("两边均已完成"); });
  f.grant(); f.grant(f.b);
  f.publish();
  f.b.status = "done";
  f.publish({ status: "done" });
  await f.advance(100);
  assert.equal(f.history.length, 1);
  assert.match(f.history[0]!.system, /pc\/runtime:other/);
  assert.deepEqual(f.notices, []);
});


test("two idle snapshots with a new turn wake Astra once, a timestamp alone cannot", async (t) => {
  const f = workspace(t, async () => message());
  f.grant();
  f.publish({ status: "idle" });
  f.publish({ updatedAt: f.now + 1 });
  await f.advance(100);
  assert.equal(f.history.length, 0);
  f.publish({ turn: 2 });
  await f.advance(100);
  assert.equal(f.notices.length, 1);
  assert.equal(f.history.length, 1);
  assert.deepEqual(f.reads, []);
});

for (const version of ["legacy", "current", "replaced"] as const) {
  test("a " + version + " exact status reminder does not need a model or confer permission", async (t) => {
    const f = workspace(t);
    const issued = f.grant();
    f.store.putReminder("specific", {
      id: "specific", createdAt: f.now, agent: f.a.key, text: "原定提醒", until: "finished",
      grantVersion: version === "legacy" ? undefined : issued.version,
    });
    if (version === "replaced") { f.revoke(); f.grant(); }
    f.restart();
    f.publish();
    f.publish({ status: "done" });
    await f.advance(100);
    assert.deepEqual(f.notices.map((n) => n.body), version === "current" ? ["原定提醒"] : []);
    assert.deepEqual([...f.reads, ...f.other, ...f.history], []);
  });
}
