import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeObservation } from "@xiaoaixiaoai/protocol";
import { call, message, start, workspace } from "./event-fixture.ts";

// Deliberately leave the display counter unchanged throughout. It can be
// reset on reconnect, and cannot identify the original desktop turn.
const first = start - 10_000;
function observed(phase: RuntimeObservation["phase"], turnId = "first", startedAt = first): RuntimeObservation {
  return { source: "codexDesktop", phase, turnId, startedAt, at: startedAt + (phase === "running" ? 0 : 1000) };
}

test("a gap, a missing observation or a read-only window cannot produce a terminal wake", async t => {
  const f = workspace(t, async () => message());
  f.grant();
  f.publish({ observation: observed("running") });
  for (const observation of [
    { source: "codexDesktop", phase: "unknown" } as const,
    undefined,
    { ...observed("completed"), turnId: undefined },
    { ...observed("completed"), startedAt: undefined },
    observed("running"),
  ]) {
    f.publish({ observation, status: "idle", canSend: false, turn: f.a.turn! + 1 });
    await f.advance(100);
    assert.deepEqual([...f.history, ...f.notices, ...f.reads], []);
  }
  f.publish({ observation: observed("completed"), status: "idle" });
  await f.advance(100);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0]?.eventId, undefined);
  assert.equal(f.notices[0]?.agentSessionKey, f.a.sessionKey);
  assert.deepEqual(f.reads, [f.a.key]);
  const event = String(f.history[0]?.messages[0]?.content);
  assert.match(event, /"event":"turn_ended"/);
  assert.match(event, /"phase":"completed"/);
  assert.match(event, /"turnId":"first"/);
  assert.doesNotMatch(event, /"event":"stopped"|sample 的原话/);
  assert.deepEqual(f.submissions, []);
});

for (const gap of ["unknown", "offline"] as const) {
  test("one matched interruption across " + gap + " is recoverable exactly once", async t => {
    const f = workspace(t, async () => message("这一轮已中断。", "stopped"));
    f.grant();
    f.publish({ observation: observed("running") });
    const lose = () => gap === "unknown"
      ? f.publish({ observation: { source: "codexDesktop", phase: "unknown" }, status: "unknown" })
      : f.assistant.onHostOffline("pc");
    lose();
    await f.advance(150);
    assert.deepEqual([...f.history, ...f.notices, ...f.reads], []);
    f.publish({ observation: observed("interrupted"), status: "done" });
    await f.advance(100);
    assert.equal(f.notices[0]?.verdict, "stopped");
    assert.match(JSON.stringify(f.history[0]?.messages), /interrupted/);
    lose();
    f.publish({ observation: observed("running"), status: "working" });
    f.publish({ observation: observed("interrupted"), status: "done" });
    f.publish({ status: "idle", turn: 9 });
    await f.advance(100);
    assert.equal(f.history.length, 1);
    assert.equal(f.notices.length, 1);
  });
}

test("a newer start retires pending notices, even if an earlier turn ends late", async t => {
  const f = workspace(t, async () => message());
  f.grant();
  f.publish({ observation: observed("running") });
  f.publish({ status: "done", observation: observed("completed") });
  f.publish({ status: "working", observation: observed("running", "second", first + 3000) });
  f.publish({ status: "done", observation: { ...observed("completed"), at: first + 4000 } });
  await f.advance(100);
  assert.deepEqual([...f.history, ...f.notices, ...f.reads], []);
  f.publish({ status: "done", observation: observed("completed", "second", first + 3000) });
  await f.advance(100);
  f.publish({ status: "idle", observation: observed("completed", "third", first + 5000) });
  await f.advance(100);
  assert.equal(f.notices.length, 2);
  assert.match(JSON.stringify(f.history[0]?.messages), /second/);
  assert.match(JSON.stringify(f.history[1]?.messages), /third/);
});

for (const change of ["new turn", "gap", "missing", "wrong session", "permission", "disconnected", "unavailable"] as const) {
  test("the final read discards a stale report after " + change, async t => {
    const f = workspace(t, async () => message());
    f.grant();
    f.publish({ observation: observed("running") });
    f.hooks.onRead = async page => {
      if (change === "new turn") page.observation = observed("running", "next", first + 3000);
      if (change === "gap") page.observation = { source: "codexDesktop", phase: "unknown" };
      if (change === "missing") delete page.observation;
      if (change === "wrong session") page.sessionKey = "other";
      if (change === "permission") { f.revoke(); f.grant(); }
      if (change === "disconnected") f.assistant.onHostOffline("pc");
      if (change === "unavailable") throw Error("host unavailable");
    };
    f.publish({ observation: observed("completed"), status: "done" });
    await f.advance(100);
    assert.equal(f.history.length, 1);
    assert.deepEqual(f.reads, [f.a.key]);
    assert.deepEqual([...f.notices, ...f.submissions], []);
  });
}

test("a verified wait can resume, and a later result in the same turn still wakes", async t => {
  const f = workspace(t, async () => message());
  f.grant();
  f.publish({ observation: observed("running") });
  f.publish({ observation: observed("waiting"), status: "blocked" });
  await f.advance(100);
  f.publish({ observation: { ...observed("running"), at: first + 2000 }, status: "working" });
  f.publish({ observation: { ...observed("completed"), at: first + 3000 }, status: "idle" });
  await f.advance(100);
  assert.deepEqual(f.notices.map(n => n.kind), ["blocked", "done"]);
});

test("a failed recheck cannot consume an exact reminder or grant a future read", async t => {
  const f = workspace(t);
  const grantVersion = f.grant().version;
  f.store.putReminder("specific", {
    id: "specific", createdAt: f.now, agent: f.a.key, text: "核实新一轮", until: "finished", grantVersion,
  });
  f.restart();
  f.publish({ observation: observed("running") });
  f.hooks.onRead = async page => { delete page.observation; };
  f.publish({ observation: observed("completed"), status: "done" });
  await f.advance(100);
  assert.equal(f.notices.length, 0);
  f.hooks.onRead = async () => {};
  f.publish({ observation: observed("running", "next", first + 2000), status: "working" });
  f.publish({ observation: observed("completed", "next", first + 2000), status: "done" });
  await f.advance(100);
  assert.deepEqual(f.notices.map(n => n.body), ["核实新一轮"]);
  assert.deepEqual([...f.history, ...f.submissions], []);
});

test("a desktop turn can end while a child is still running", async t => {
  const f = workspace(t, async () => message());
  f.grant();
  f.publish({ observation: observed("running") });
  f.publish({ observation: observed("completed"), status: "done", subagentsWorking: 1 });
  await f.advance(100);
  assert.equal(f.history.length, 0);
  f.publish({ subagentsWorking: 0 });
  await f.advance(100);
  assert.equal(f.notices.length, 1);
  assert.deepEqual(f.notices[0]?.observations?.[0]?.observation, f.a.observation);
});

for (const gap of ["missing page", "offline", "read failed"] as const) {
  test("a terminal lost during final verification can recover once after " + gap, async t => {
    const f = workspace(t, async () => message());
    f.grant();
    f.publish({ observation: observed("running") });
    f.hooks.onRead = async page => {
      if (gap === "missing page") delete page.observation;
      if (gap === "offline") f.assistant.onHostOffline("pc");
      if (gap === "read failed") throw Error("read unavailable");
    };
    f.publish({ status: "done", observation: observed("completed") });
    await f.advance(100);
    assert.equal(f.notices.length, 0);
    if (gap !== "offline") {
      for (let i = 0; i < 3; i++) {
        f.publish({ updatedAt: f.now });
        await f.advance(100);
      }
      assert.equal(f.history.length, 1);
    }
    f.hooks.onRead = async () => {};
    for (let i = 0; i < 3; i++) {
      f.publish({ updatedAt: f.now });
      await f.advance(100);
    }
    assert.equal(f.notices.length, 1);
    assert.equal(f.history.length, 2);
    assert.deepEqual(f.submissions, []);
  });
}

for (const missing of ["earlier turn", "page ahead", "unknown"] as const) {
  test("a follow cannot adopt an unverified reply from " + missing, async t => {
    const f = workspace(t, async () => message("已核对。", "ok"));
    f.grant();
    f.a.observation = observed("running");
    await f.follow();
    f.reply("旧的核对结果。");
    if (missing === "page ahead") f.hooks.onRead = async page => {
      page.observation = observed("running", "later", first + 3000);
    };
    f.publish({ observation: missing === "earlier turn" ? observed("running", "later", first + 3000)
      : missing === "unknown" ? { source: "codexDesktop", phase: "unknown" } : observed("running") });
    await f.advance(100);
    assert.deepEqual([...f.history, ...f.notices], []);
    assert.notEqual(f.assistant.state().affairs?.[0]?.observed, "next");
  });
}

for (const same of [false, true]) {
  test("quiet digest requires the original turn after a restart · same=" + same, async t => {
    const f = workspace(t, async () => message());
    f.grant();
    f.a.observation = observed("running");
    await f.follow();
    await f.assistant.manage({ op: "quiet", until: f.now + 5000 });
    f.reply("待查的记录");
    f.publish({ status: "done", observation: observed("completed") });
    await f.advance(100);
    assert.equal(f.store.getSetting<unknown[]>("assistantDeferred")?.length, 1);
    f.restart();
    if (!same) { f.a.observation = observed("running", "later", first + 3000); f.a.status = "working"; }
    await f.advance(6000);
    assert.equal(f.notices.length, Number(same));
    assert.equal(f.history.length, Number(same));
  });
}

test("a missing member invalidates the batch, then each original can recover independently", async t => {
  const f = workspace(t, async () => message());
  f.grant();
  f.grant(f.b);
  f.b.observation = observed("running", "other-turn");
  f.publish({ observation: observed("running") });
  f.hooks.onRead = async page => {
    if (page.sessionKey === f.b.sessionKey) delete page.observation;
  };
  f.b.status = "done";
  f.b.observation = observed("completed", "other-turn");
  f.publish({ status: "done", observation: observed("completed") });
  await f.advance(100);
  assert.equal(f.history.length, 1);
  assert.equal(f.notices.length, 0);
  f.publish();
  await f.advance(100);
  assert.deepEqual(f.notices.map(n => n.agent), [f.a.key]);
  f.hooks.onRead = async () => {};
  f.publish();
  await f.advance(100);
  assert.deepEqual(f.notices.map(n => n.agent), [f.a.key, f.b.key]);
  assert.deepEqual(f.notices.map(n => n.observations?.map(o => o.observation?.turnId)), [["first"], ["other-turn"]]);
});

test("a cited desktop reply must still be the verified head before publication", async t => {
  const f = workspace(t, async req => req.messages.length === 1
    ? call("read_agent", { agent: "pc/runtime:sample" }) : message());
  f.grant();
  f.publish({ observation: observed("running") });
  f.hooks.onRead = async page => {
    if (f.reads.length === 2) page.events[0]!.id = "superseding-message";
  };
  f.publish({ observation: observed("completed"), status: "done" });
  await f.advance(100);
  assert.equal(f.history.length, 2);
  assert.deepEqual(f.reads, [f.a.key, f.a.key]);
  assert.deepEqual([...f.notices, ...f.submissions], []);
});
