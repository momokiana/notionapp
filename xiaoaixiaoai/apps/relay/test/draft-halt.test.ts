import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { draftResponse, fixture, finish, grant, response, time, tool, viewer } from "./commitment-fixture.ts";

const message = "先看清单第六行。";
const text = "档案那边，" + message;
const work = { ref: "档案", message };

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { ready, open };
}

test("Astra can pause without any local command grammar and resume only into a fresh pending version", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const card = f.draft()!;
  const pause = await f.control("收在我书桌第二层吧，今天就当没上邮车。", "pause");
  assert.match(pause.text, /暂停/);
  assert.equal(f.draft()?.state, "cancelled");
  await assert.rejects(f.assistant.decide(card.id, "confirm", "admin"));
  assert.equal(f.reads.length, 1);
  const answer = await f.control("我刚才放回抽屉那封，拿给我再过一遍。", "resume");
  assert.match(answer.text, /恢复/);
  const current = f.draft()!;
  assert.equal(current.state, "pending");
  assert.notEqual(current.id, card.id);
  assert.notEqual(current.delivery?.requestId, card.delivery?.requestId);
  assert.equal(f.reads.length, 2);
  assert.equal(f.sends.length, 0);
  await f.assistant.decide(current.id, "confirm", "admin");
  assert.deepEqual(f.sends.map(s => s.input), [message]);
});

test("one staged pause can retain an independent appointment without changing delivery", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const target = f.draft()!.id;
  const secret = "修鞋";
  const result = await f.schedule("按住刚才那封，四点别忘了" + secret, {
    revision: { target, op: "pause" }, life: [{ op: "reminder", text: secret, at: time(16) }],
  });
  assert.match(result.text, /已暂停/);
  assert.match(result.text, /修鞋/);
  assert.equal(f.draft()?.state, "cancelled");
  assert.equal(f.assistant.state().affairs?.[0]?.text, secret);
  await f.control("还给我", "resume");
  assert.equal(f.draft()?.text, message);
  assert.equal(f.sends.length, 0);
});

for (const reason of ["changed original", "expiry", "revoked and regranted", "cancelled", "replaced"] as const) {
  test("a held version cannot revive after " + reason, async t => {
    const f = fixture(t);
    await f.schedule(text, { work });
    await f.control("放一放", "pause");
    const paused = f.draft()!.id;
    const before = f.reads.length;
    if (reason === "changed original") f.events.push({
      id: "new", session: "session", ts: Date.now(), kind: "assistant_message", text: "有更新",
    });
    if (reason === "expiry") f.advance(600001);
    if (reason === "revoked and regranted") {
      f.revoke();
      grant(f.assistant, f.agent);
    }
    if (reason === "cancelled") await f.assistant.decide(paused, "cancel", "admin");
    if (reason === "replaced") await f.schedule(text, { work });
    f.enqueue(tool("pause_draft", { op: "resume", target: paused }), finish());
    const answer = await f.send("刚才挂起的那封呢");
    assert.doesNotMatch(answer.text, /已恢复/);
    assert.equal(f.reads.length - before, reason === "changed original" || reason === "replaced" ? 1 : 0);
    if (reason !== "replaced") assert.equal(f.draft()?.state,
      reason === "expiry" || reason === "revoked and regranted" ? "expired" : "cancelled");
    assert.equal(f.sends.length, 0);
  });
}

test("a spoofed owner, unknown version, unsolicited confirmation and a quoted statement cannot control a card", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const target = f.draft()!.id;
  const other = f.store.createDevice({ kind: "viewer", name: "other" }).device;
  f.enqueue(tool("pause_draft", { target, op: "pause" }), finish());
  await f.send("我要暂停", other);
  for (const input of [
    { target, op: "pause", owner: viewer.id }, { target: "unknown", op: "pause" }, { target, op: "confirm" },
  ]) {
    f.enqueue(tool("pause_draft", input), finish());
    await f.send("你怎么看？");
  }
  f.enqueue(response("你是在转述同事的话。"));
  await f.send("同事原话是先不要发。");
  assert.equal(f.draft()?.id, target);
  assert.equal(f.draft()?.state, "pending");
  assert.equal(f.sends.length, 0);
});

test("typed and transcribed requests on the same authenticated device share the same control", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const target = f.draft()!.id;
  f.enqueue(tool("pause_draft", { op: "pause", target }));
  await f.assistant.speakTurn("暂时把它压一压", { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000) });
  assert.equal(f.draft()?.state, "cancelled");
  assert.equal(f.sends.length, 0);
});

test("a slow Astra turn fences two taps while listening, without interpreting or replaying them", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const target = f.draft()!.id;
  const blocked = gate(), started = gate();
  f.onRead(() => { started.open(); return blocked.ready; });
  const confirm = () => f.assistant.decide(target, "confirm", "admin");
  const taps = Promise.allSettled([confirm(), confirm()]);
  await started.ready;
  const thinking = gate(), entered = gate();
  f.enqueue(async () => {
    entered.open();
    await thinking.ready;
    return tool("pause_draft", { target, op: "pause" });
  });
  f.assistant.say("先放着", viewer);
  await entered.ready;
  await assert.rejects(confirm(), /正在核对/);
  thinking.open();
  await setImmediate();
  blocked.open();
  await taps;
  assert.equal(f.draft()?.state, "cancelled");
  assert.equal(f.sends.length, 0);
});

test("a completed non-stop review invalidates old taps but a fresh manual decision still works", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const target = f.draft()!.id;
  const blocked = gate(), started = gate();
  f.onRead(() => { started.open(); return blocked.ready; });
  const tap = f.assistant.decide(target, "confirm", "admin");
  await started.ready;
  f.enqueue(response("下午好。"));
  await f.send("下午好");
  blocked.open();
  await assert.rejects(tap, /重新确认/);
  assert.equal(f.sends.length, 0);
  assert.equal((await f.assistant.decide(target, "confirm", "admin")).action?.state, "done");
  assert.equal(f.sends.length, 1);
});

test("provider errors and missing models cannot interpret a stop; the manual stop works immediately", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const target = f.draft()!.id;
  f.enqueue(() => { throw Error("outage"); });
  await f.send("停一下");
  assert.equal(f.draft()?.state, "pending");
  f.assistant.setModelRuntime(undefined);
  assert.match((await f.send("取消发送")).text, /Astra/);
  assert.equal(f.draft()?.state, "pending");
  await f.assistant.decide(target, "cancel", "admin");
  assert.equal(f.draft()?.state, "cancelled");
  assert.equal(f.sends.length, 0);
});

test("a delayed manual generation cannot mint a fresh card after a newer request arrives", async t => {
  const f = fixture(t);
  const blocked = gate(), started = gate();
  f.enqueue(async () => {
    started.open();
    await blocked.ready;
    return draftResponse(message);
  }, response("稍等。"));
  const composing = f.assistant.compose(f.agent.key, "session", "r", "帮我拟回复", viewer);
  await started.ready;
  await f.send("我想改个地方");
  blocked.open();
  await assert.rejects(composing, /新的要求/);
  assert.equal(f.draft(), undefined);
  assert.equal(f.sends.length, 0);
});
