import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { commit, finish, plan } from "./commitment-fixture.ts";
import { message, owner, workspace } from "./event-fixture.ts";

const objective = "先导出底稿，再录制并交付三段成片。";
const initial = "只导出底稿。";
const privateNote = "明早取体检单";
const prefix = "底稿已导出。" + "第一段正在核对。".repeat(260);
const notDone = "最后两段还没录，不能交付。";
const final = "三段成片都已录好并交付。";

async function submitted(t: TestContext) {
  const steps = [plan({ work: { ref: "pc/runtime:sample", message: initial, report: { when: "completion", condition: "全部完成再告诉我" } } }),
    commit(), finish()];
  const received: { objective?: { text: string; ownerConditions?: string[] }; text: string }[] = [];
  const f = workspace(t, async req => {
    if (steps.length) return steps.shift()!;
    const facts = JSON.parse(String(req.messages[0]!.content).split("\n").at(-1)!).facts;
    received.push(facts);
    // Deliberately optimistic when the relay has hidden either part. The test
    // checks inputs to the decision, not a model's ability to understand them.
    const partial = facts.objective?.text === objective && facts.text.endsWith(notDone);
    return message("不可当作回信的生成文字", partial ? "skip" : "ok");
  });
  f.a.status = "idle";
  f.grant();
  f.assistant.say("告诉她「" + initial + "」，全部完成再告诉我。顺便记着" + privateNote, owner);
  await flush();
  const old = f.assistant.state().items.find(i => i.action)!.action!;
  const card = f.assistant.editDraft(old.id, objective).action!;
  await f.assistant.decide(card.id, "confirm", owner.id);
  await f.advance(1);
  const page = f.pages.get(f.a.key)!;
  const base = { turnId: "ours", session: f.a.sessionKey! };
  page.push({ ...base, id: "original", ts: f.now, kind: "user_message", text: objective });
  async function reply(id: string, text: string, truncated = false) {
    page.push({ ...base, id, ts: f.now, kind: "assistant_message", text, truncated });
    f.publish({ updatedAt: f.now + 1 });
    await f.advance(2500);
  }
  return { f, page, reply, received };
}

test("completion evidence includes the approved revision and the entire response, not unrelated owner context", async t => {
  const { f, reply, received } = await submitted(t);
  await reply("first", prefix + notDone);
  assert.equal(received[0]?.objective?.text, objective);
  assert.deepEqual(received[0]?.objective?.ownerConditions, ["全部完成再告诉我"]);
  assert.equal(received[0]?.text, prefix + notDone);
  assert.doesNotMatch(JSON.stringify(received), /取体检单|只导出底稿|requestId|acceptedRequest/);
  assert.deepEqual(f.notices.map(n => n.body), []);
  assert.equal(f.assistant.state().affairs?.[0]?.state, "replied");
  f.assistant.clear();
  f.restart();
  await reply("complete", prefix + final);
  f.publish({ updatedAt: f.now + 1 });
  await f.advance(2500);
  assert.equal(received.length, 2);
  assert.equal(received[1]?.objective?.text, objective);
  assert.deepEqual(received[1]?.objective?.ownerConditions, ["全部完成再告诉我"]);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.notices.length, 1);
  assert.ok(f.notices[0]!.title.includes("回信称已完成"));
  assert.ok(f.notices[0]!.body.includes(final));
  assert.doesNotMatch(f.notices[0]!.body, /不可当作回信/);
  assert.deepEqual(f.assistant.state().items.find(i => i.notice)?.sources?.map(s => s.event), ["original", "complete"]);
  assert.equal(f.assistant.state().affairs?.[0]?.state, "done");
});

for (const variant of ["truncated", "too long", "sensitive tail"]) {
  test("incomplete or private material cannot produce a completion verdict · " + variant, async t => {
    const { f, reply, received } = await submitted(t);
    const suffix = variant === "too long" ? "段".repeat(40_000) : variant === "sensitive tail" ? "请保管好密码。" : "";
    await reply("first", prefix + suffix, variant === "truncated");
    assert.equal(received.length, 0);
    assert.equal(f.notices.length, 0);
    assert.notEqual(f.assistant.state().affairs?.[0]?.state, "done");
    await reply("complete", final);
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0]?.eventId, "complete");
  });
}

test("a quiet reply with the same identifier, timestamp and first 2,000 characters cannot change its ending", async t => {
  const { f, page, reply, received } = await submitted(t);
  await f.assistant.manage({ op: "quiet", until: f.now + 5000 });
  await reply("deferred", prefix + notDone);
  const deferred = f.store.getSetting<unknown[]>("assistantDeferred");
  assert.equal(deferred?.length, 1);
  assert.doesNotMatch(JSON.stringify(deferred), /成片|底稿|交付/);
  const row = page.at(-1)!;
  assert.ok(row.kind === "assistant_message");
  row.text = prefix + final;
  f.restart();
  await f.advance(5000);
  assert.equal(received.length, 0);
  assert.equal(f.notices.length, 0);
  assert.notEqual(f.assistant.state().affairs?.[0]?.state, "done");
  assert.deepEqual(f.store.getSetting("assistantDeferred"), []);
});
