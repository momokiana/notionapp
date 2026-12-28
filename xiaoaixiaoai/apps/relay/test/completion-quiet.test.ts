import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { commit, finish, plan } from "./commitment-fixture.ts";
import { message, owner, workspace } from "./event-fixture.ts";

const original = "请完成样片核验";
const final = "样片核验完成，十段都通过了。";
const fabricated = "模型自行编造的回信";
const deferred = (f: ReturnType<typeof workspace>) => f.store.getSetting<unknown[]>("assistantDeferred") ?? [];

async function quietFollow(t: TestContext, verdict = "ok", configured = true) {
  const f = workspace(t, configured ? async () => message(fabricated, verdict) : undefined);
  f.a.status = "idle";
  await f.bind();
  f.grant();
  await f.assistant.manage({
    op: "create", kind: "follow", text: original, agent: f.a.key, session: f.a.sessionKey, onCompletion: true,
  });
  const id = f.assistant.state().affairs![0]!.id;
  await f.assistant.manage({ op: "quiet", until: f.now + 5000 });
  await f.advance(1);
  f.reply(verdict === "working" ? "还剩两段" : final);
  f.publish({ updatedAt: f.now });
  await f.advance(1000);
  assert.equal(f.assistant.state().affairs![0]?.observed, "next");
  assert.equal(f.history.length, 0);
  assert.deepEqual(f.notices, []);
  assert.equal(deferred(f).length, configured ? 1 : 0);
  assert.doesNotMatch(JSON.stringify(deferred(f)), /样片|核验|还剩|十段/);
  return { f, id };
}

for (const verdict of ["working", "skip", "ok", "failed", "decide"]) {
  test("quiet completion keeps the original evidence policy on restart · " + verdict, async t => {
    const { f, id } = await quietFollow(t, verdict);
    const before = f.reads.length;
    f.restart();
    await f.advance(5000);
    assert.equal(f.reads.length, before + 1);
    assert.equal(f.history.length, 1);
    assert.match(JSON.stringify(f.history[0]!.messages), /明确表明完成/);
    assert.equal(f.audits.length, 0);
    assert.deepEqual(deferred(f), []);
    const terminal = verdict === "ok" || verdict === "failed";
    const notify = terminal || verdict === "decide";
    assert.equal(f.assistant.state().affairs![0]?.state, terminal ? "done" : "replied");
    assert.equal(f.notices.length, notify ? 1 : 0);
    if (notify) {
      const notice = f.notices[0]!;
      assert.equal(notice.service, "reply");
      assert.equal(notice.affairId, id);
      assert.equal(notice.eventId, "next");
      assert.equal(notice.verdict, verdict);
      assert.ok(notice.body.includes(final));
      assert.ok(!notice.body.includes(fabricated));
    }
    // A failed periodic check and a recovered connection are not a second reply.
    f.agents.shift();
    f.publish();
    await f.advance(61000);
    f.agents.unshift(f.a);
    f.publish();
    await f.advance(3000);
    assert.equal(f.history.length, 1);
    assert.equal(f.notices.length, notify ? 1 : 0);
  });
}

for (const change of [
  "cancel", "pause-resume", "takeover", "read", "grant", "reassign", "lost-model", "disabled",
  "changed-text", "new-partial",
]) {
  test("a withdrawn or superseded quiet completion cannot wake · " + change, async t => {
    const { f, id } = await quietFollow(t);
    const page = f.pages.get(f.a.key)!;
    const reply = page.at(-1)!;
    assert.ok(reply.kind === "assistant_message");
    switch (change) {
      case "cancel": await f.assistant.manage({ op: "cancel", id }); break;
      case "pause-resume":
        await f.assistant.manage({ op: "pause", id });
        await f.assistant.manage({ op: "resume", id });
        break;
      case "takeover":
        page.push({ kind: "user_message", id: "mine", session: f.a.sessionKey!, ts: f.now, turnId: "new", text: "我来" });
        break;
      case "read":
        await f.assistant.manage({ op: "read", agent: f.a.key, session: f.a.sessionKey!, event: "next" });
        break;
      case "grant": f.revoke(); f.grant(); break;
      case "reassign": await f.bind(f.a, "另一个项目"); break;
      case "lost-model": f.hooks.script = undefined; break;
      case "disabled": f.assistant.setModelRuntime(undefined); break;
      case "changed-text": reply.text = "同编号的另一段话"; break;
      case "new-partial": page.push({ ...reply, id: "new", text: "稍等", partial: true }); break;
    }
    f.restart();
    await f.advance(5000);
    f.hooks.script = async () => message(fabricated, "ok");
    f.restart();
    f.publish();
    await f.advance(61000);
    assert.equal(f.history.length, 0);
    assert.deepEqual(f.notices, []);
    assert.deepEqual(deferred(f), []);
    if (change === "takeover") assert.equal(f.assistant.state().affairs![0]?.takeover, true);
  });
}

test("model-free synchronization during quiet time never becomes a later wake", async t => {
  const { f } = await quietFollow(t, "ok", false);
  f.hooks.script = async () => message(fabricated, "ok");
  f.restart();
  await f.advance(5000);
  f.publish();
  await f.advance(61000);
  assert.deepEqual(f.history, []);
  assert.deepEqual(f.notices, []);
});

test("enabling Astra in the middle of an offline synchronization cannot replay it", async t => {
  const f = workspace(t);
  f.a.status = "idle";
  f.grant();
  await f.assistant.manage({
    op: "create", kind: "follow", text: original, agent: f.a.key, session: f.a.sessionKey, onCompletion: true,
  });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.hooks.onRead = async () => pending;
  f.reply(final);
  f.publish({ updatedAt: f.now + 1 });
  let wakes = 0;
  f.assistant.setModelRuntime(async () => { wakes++; return message(fabricated, "ok"); });
  release();
  await f.advance(1000);
  await f.advance(61000);
  assert.equal(f.assistant.state().affairs![0]?.observed, "next");
  assert.equal(wakes, 0);
  assert.deepEqual(f.notices, []);
});

test("offline host leaves only an event reference until a verified live read", async t => {
  const { f } = await quietFollow(t);
  f.agents.shift();
  f.publish();
  await f.advance(65000);
  assert.equal(deferred(f).length, 1);
  assert.deepEqual(f.history, []);
  f.restart();
  f.agents.unshift(f.a);
  f.publish();
  await f.advance(3000);
  assert.deepEqual(deferred(f), []);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0]?.eventId, "next");
  assert.equal(f.assistant.state().affairs![0]?.state, "done");
});

test("an offline grant revoked before release also retires its opaque reference", async t => {
  const { f } = await quietFollow(t);
  f.agents.shift();
  f.publish();
  f.revoke();
  await f.advance(5000);
  assert.deepEqual(deferred(f), []);
  f.agents.unshift(f.a);
  f.grant();
  f.publish();
  await f.advance(3000);
  assert.deepEqual(f.history, []);
  assert.deepEqual(f.notices, []);
});

test("turning off a report and enabling it again does not revive the old quiet event", async t => {
  const { f, id } = await quietFollow(t);
  for (const report of [null, { when: "completion", condition: "以后等核验完成再告诉我" }]) {
    const steps = [plan({ revision: { target: id, report } }), commit(), finish()];
    f.hooks.script = async () => steps.shift() ?? message(fabricated, "ok");
    f.assistant.say(report ? "以后等核验完成再告诉我。" : "不用汇报进度了。", owner);
    await flush();
    assert.equal(steps.length, 0);
    assert.equal(!!f.assistant.state().affairs![0]?.onCompletion, !!report);
    assert.deepEqual(deferred(f), []);
  }
  const calls = f.history.length;
  f.restart();
  await f.advance(61000);
  assert.equal(f.history.length, calls);
  assert.deepEqual(f.notices, []);
});

for (const stage of ["read", "verdict"]) {
  test("cancellation during a delayed " + stage + " wins after quiet time", async t => {
    const { f, id } = await quietFollow(t);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    if (stage === "read") f.hooks.onRead = async () => pending;
    else f.hooks.script = async () => { await pending; return message(fabricated, "ok"); };
    await f.assistant.manage({ op: "quiet", until: 0 });
    await flush();
    assert.equal(f.history.length, stage === "read" ? 0 : 1);
    await f.assistant.manage({ op: "cancel", id });
    release();
    await f.advance(1000);
    assert.equal(f.assistant.state().affairs![0]?.state, "cancelled");
    assert.deepEqual(deferred(f), []);
    assert.deepEqual(f.notices, []);
  });
}

test("fresh reply supersedes a progress reference, while an older page cannot replace it", async t => {
  const { f } = await quietFollow(t, "working");
  const page = f.pages.get(f.a.key)!;
  const progress = page.pop()!;
  const base = { session: f.a.sessionKey!, turnId: "first" };
  page.push({ ...base, id: "earlier", kind: "assistant_message", ts: f.now - 2000, text: "过时的回信" });
  await f.advance(5000);
  assert.equal(f.assistant.state().affairs![0]?.observed, "next");
  assert.deepEqual(f.history, []);
  assert.equal(deferred(f).length, 1);
  f.hooks.script = async () => message(fabricated, "ok");
  page.push(progress, { ...base, id: "final", kind: "assistant_message", ts: f.now, text: final });
  f.publish({ updatedAt: f.now });
  await f.advance(2000);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0]?.eventId, "final");
  assert.ok(f.notices[0]?.body.includes(final));
  assert.deepEqual(deferred(f), []);
});

for (const variant of ["intact", "replace", "replace and append after chat clear"]) {
  test("a deferred send requires the exact original and same-turn reply · " + variant, async t => {
    const script = [plan({ work: { ref: "pc/runtime:sample", message: original, report: { when: "completion", condition: "完成后通知我" } } }),
      commit(), finish()];
    const f = workspace(t, async () => script.shift() ?? message(fabricated, "ok"));
    f.a.status = "idle";
    f.grant();
    f.assistant.say("告诉她「" + original + "」，完成后通知我。", owner);
    await flush();
    const card = f.assistant.state().items.find(i => i.action)?.action;
    assert.ok(card?.onCompletion);
    await f.assistant.decide(card.id, "confirm", owner.id);
    await f.assistant.manage({ op: "quiet", until: f.now + 5000 });
    await f.advance(1);
    const page = f.pages.get(f.a.key)!;
    const base = { session: f.a.sessionKey!, ts: f.now, turnId: "ours" };
    page.push({ ...base, kind: "user_message", id: "original", text: original },
      { ...base, kind: "assistant_message", id: "final", text: final });
    f.publish({ updatedAt: f.now });
    await f.advance(2000);
    assert.equal(deferred(f).length, 1);
    if (variant !== "intact") page.at(-2)!.id = "substitute";
    if (variant === "replace and append after chat clear") {
      f.assistant.clear();
      page.push({ ...base, kind: "assistant_message", id: "later", text: "又一条回信" });
    }
    f.restart();
    await f.assistant.manage({ op: "quiet", until: 0 });
    await f.advance(3000);
    assert.equal(f.submissions.length, 1);
    assert.equal(f.notices.length, variant === "intact" ? 1 : 0);
    assert.deepEqual(deferred(f), []);
    if (variant === "intact") {
      const item = f.assistant.state().items.find(i => i.notice);
      assert.deepEqual(item?.sources?.map(s => s.event), ["original", "final"]);
      assert.equal(f.assistant.state().affairs![0]?.state, "done");
    }
  });
}
