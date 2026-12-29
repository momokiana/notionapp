import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Supervision } from "@xiaoaixiaoai/protocol";
import { workspace, call, message, text, owner } from "./event-fixture.ts";

const body = "请附上实测尺寸。";
async function handoff(t: TestContext) {
  let stage = 0;
  const f = workspace(t, async () => {
    switch (stage++) {
      case 0: return call("start_supervision", {
        agent: "pc/runtime:sample", goal: "核对尺寸", acceptance: "已取得实测尺寸", check_minutes: 1, hours: 1,
      });
      case 1: return call("finish_turn", {});
      case 2: return call("read_agent", { agent: "pc/runtime:sample" });
      case 3: return call("follow_up_agent", { agent: "pc/runtime:sample", text: body });
      default: return text('{"verdict":"skip"}');
    }
  });
  f.a.status = "done";
  await f.bind();
  const { version } = f.grant();
  f.assistant.say("帮我守着浮岛的实测尺寸，拿到数字再说。", owner);
  await flush();
  const card = f.assistant.state().items.find((it) => it.action?.kind === "supervise")?.action;
  assert.equal(card?.state, "pending");
  assert.equal(card?.supervisionDraft?.grantVersion, version);
  assert.equal(card?.supervisionDraft?.assignment?.project, "浮岛");
  assert.equal((await f.assistant.decide(card!.id, "confirm", "admin")).action?.state, "done");
  assert.equal(f.history.length, 2);
  assert.match(JSON.stringify(f.history[1]!.messages), /已准备托管交接卡/);
  return f;
}

async function proposal(t: TestContext) {
  const f = await handoff(t);
  await f.advance(60_000);
  const card = f.assistant.state().items.find((it) => it.action?.kind === "send")?.action;
  assert.equal(card?.state, "pending");
  assert.equal(card?.text, body);
  assert.equal(f.submissions.length, 0);
  assert.equal(f.notices[0]?.stage, "待确认");
  const id = f.assistant.state().supervisions![0]!.id;
  assert.equal(card?.supervisionId, id);
  return { f, card: card!, id };
}

for (const event of ["revoke", "stop", "restart", "reassign", "turn", "head"] as const) {
  test("a supervision proposal cannot be confirmed after " + event, async (t) => {
    const { f, card, id } = await proposal(t);
    if (event === "revoke") { f.revoke(); f.grant(); }
    if (event === "stop") f.assistant.stopSupervision(id);
    if (event === "restart") f.restart();
    if (event === "reassign") await f.bind(f.a, "新分工");
    if (event === "turn") f.a.turn = 7;
    if (event === "head") f.reply();
    const result = await f.assistant.decide(card.id, "confirm", "admin");
    assert.notEqual(result.action?.state, "done");
    assert.deepEqual(f.submissions, []);
  });
}

for (const mode of ["queued", "unknown", "accepted"] as const) {
  test("one confirmed original and its reply are checked across restart for " + mode, async (t) => {
    const { f, card } = await proposal(t);
    f.hooks.receipt = async ({ requestId }, lookup) =>
      lookup || mode === "accepted" ? { status: "accepted", turnId: "ours", requestId } : { status: mode, requestId };
    const receipt = (await f.assistant.decide(card.id, "confirm", "admin")).action;
    assert.equal(receipt?.state, mode === "accepted" ? "done" : mode);
    assert.equal(f.submissions.length, 1);
    const original = f.submissions[0]!;
    assert.equal(original.after, "sample-reply");
    assert.equal(original.input, body);
    assert.equal(original.agent, f.a.key);
    f.restart();
    await f.advance(1000);
    assert.deepEqual(f.receipts, mode === "accepted" ? [] : [original]);
    const visible = f.assistant.state().supervisions![0]!;
    assert.ok(!("pendingReceipt" in visible));
    assert.ok(!JSON.stringify(visible).includes(original.requestId));
    assert.ok(!JSON.stringify(visible).includes(original.input));
    assert.equal(visible.checks?.[0]?.outcome, "proposed");
    assert.equal(visible.checks?.[0]?.actionId, card.id);
    assert.equal(visible.checks?.[0]?.delivery, "accepted");
    const events = f.pages.get(f.a.key)!;
    const input = { kind: "user_message" as const, session: "sample", turnId: "ours", ts: f.now, id: "out", text: body };
    const reply = { ...input, kind: "assistant_message" as const, id: "answer", text: "尺寸是三十厘米。" };
    const delivery = () => f.assistant.state().items.find((i) => i.action?.id === card.id)?.action?.delivery;
    events.push({ ...input, text: "不同委托" }, reply);
    await f.advance(60_000);
    assert.equal(delivery()?.replyId, undefined);
    events.splice(1, 2, input, { ...reply, id: "progress", phase: "commentary", partial: true });
    await f.advance(1000);
    assert.equal(delivery()?.replyId, undefined);
    assert.equal(f.assistant.state().supervisions?.[0]?.checks?.[0]?.delivery, "accepted");
    events.splice(1, 2, input, reply);
    f.hooks.script = async () => message("已取得实测值。", "ok");
    await f.advance(1000);
    assert.equal(delivery()?.originalId, input.id);
    assert.equal(delivery()?.replyId, reply.id);
    assert.equal(f.assistant.state().supervisions?.[0]?.checks?.[0]?.delivery, "replied");
    assert.match(JSON.stringify(f.history.at(-1)), /三十厘米/);
    assert.deepEqual(f.notices.filter((n) => n.service === "reply").map((n) => n.eventId), ["answer"]);
    f.restart();
    await f.advance(1000);
    assert.equal(f.submissions.length, 1);
    assert.deepEqual(f.other, []);
  });
}

test("a newer desktop input stops supervision without attributing the user's next reply to the confirmed send", async (t) => {
  const { f, card } = await proposal(t);
  await f.assistant.decide(card.id, "confirm", "admin");
  f.pages.get(f.a.key)!.push(
    { kind: "user_message", session: "sample", turnId: "ours", ts: f.now, id: "out", text: body },
    { kind: "user_message", session: "sample", turnId: "second", ts: f.now + 2, id: "second", text: "先暂停" },
    { kind: "assistant_message", session: "sample", turnId: "second", ts: f.now + 3, id: "second-reply", text: "可以" },
  );
  await f.advance(1000);
  assert.equal(f.assistant.state().supervisions?.length, 0);
  assert.equal(f.notices.some((n) => n.eventId === "second-reply"), false);
  assert.equal(f.submissions.length, 1);
});

test("revoke during the background read cannot reach the second model round", async (t) => {
  const f = await handoff(t);
  f.hooks.onRead = async () => { f.revoke(); };
  await f.advance(60_000);
  assert.equal(f.history.length, 3);
  assert.deepEqual(f.reads, [f.a.key]);
  assert.doesNotMatch(JSON.stringify(f.history), /sample 的原话/);
  assert.deepEqual(f.submissions, []);
  assert.ok(!f.assistant.state().items.some((i) => i.action?.kind === "send"));
});

test("quiet and unconfigured checks consume their slot and never propose a deferred draft", async (t) => {
  const f = await handoff(t);
  await f.assistant.manage({ op: "quiet", until: f.now + 61_000 });
  await f.advance(60_000);
  await f.advance(2000);
  const script = f.hooks.script;
  f.hooks.script = undefined;
  f.restart();
  await f.advance(60_000);
  assert.match(f.assistant.state().supervisions![0]!.lastSummary!, /暂不可用/);
  f.hooks.script = script;
  f.restart();
  await f.advance(1000);
  assert.equal(f.history.length, 2);
  assert.deepEqual([...f.reads, ...f.submissions, ...f.notices], []);
});

test("legacy scope and historical release text cannot create an active authorization", async (t) => {
  const f = workspace(t, async () => message());
  f.grant();
  const seed: Supervision = {
    id: "old", agent: undefined, scope: "全部", goal: "继续跟进", createdAt: f.now, expiresAt: f.now + 180_000,
    turns: 0, maxTurns: 5, checkEveryMs: 1000,
  };
  f.store.putSupervision(seed.id, seed);
  f.store.putSupervision("old-agent", { ...seed, id: "old-agent", agent: f.a.key });
  f.restart();
  await f.advance(30_000);
  assert.equal(f.history.length, 0);
  assert.deepEqual([...f.reads, ...f.submissions], []);
});


for (const outcome of ["accepted", "rejected"] as const) {
  test("revocation permits only a pinned " + outcome + " receipt, never the reply or a new notice", async (t) => {
    const { f, card } = await proposal(t);
    f.hooks.receipt = async ({ requestId }, lookup) => !lookup ? { requestId, status: "queued" }
      : outcome === "accepted" ? { requestId, status: "accepted", turnId: "ours" }
      : { requestId, status: "rejected", reason: "模拟拒绝" };
    await f.assistant.decide(card.id, "confirm", "admin");
    const reads = f.reads.length;
    const notices = f.notices.length;
    const modelCalls = f.history.length;
    f.revoke();
    f.grant();
    f.restart();
    await f.advance(1000);
    await f.advance(1000);
    assert.equal(f.submissions.length, 1);
    assert.deepEqual(f.receipts, f.submissions);
    assert.equal(f.reads.length, reads);
    assert.equal(f.notices.length, notices);
    assert.equal(f.history.length, modelCalls);
    assert.deepEqual(f.assistant.noticesSince(0), []);
    assert.equal(f.assistant.state().items.find((i) => i.action?.id === card.id)?.action?.delivery?.status, outcome);
  });
}

test("lost confirmation transport cannot leak the reply after a manual stop or revive the task", async (t) => {
  const { f, card, id } = await proposal(t);
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  f.hooks.receipt = async ({ requestId }, lookup) => {
    if (!lookup) return { requestId, status: "queued" };
    await held;
    return { requestId, status: "accepted", turnId: "ours" };
  };
  await f.assistant.decide(card.id, "confirm", "admin");
  await f.advance(1000);
  assert.deepEqual(f.receipts, f.submissions);
  const reads = f.reads.length;
  f.assistant.stopSupervision(id);
  f.assistant.clear();
  release();
  await flush();
  f.restart();
  await f.advance(60_000);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.reads.length, reads);
  assert.deepEqual(f.assistant.state().items, []);
  assert.deepEqual(f.assistant.state().supervisions, []);
});
