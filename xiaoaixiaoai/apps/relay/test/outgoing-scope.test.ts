import assert from "node:assert/strict";
import test from "node:test";
import { draftResponse, fixture, finish, grant, plan, response, time, tool, viewer } from "./commitment-fixture.ts";

const message = "再核对一遍。";
const work = { ref: "档案", message };
const text = "档案那边请" + message;

test("a fixed authorized operation is independent of wording, with a real owner and a concrete destination", async t => {
  for (const raw of [text, "我倒想看看它仔细点会怎样，给对方就写「" + message + "」", "就那五个字，" + message]) {
    const f = fixture(t, ["read"]);
    await f.schedule(raw, { work });
    assert.equal(f.draft()?.text, message);
    assert.equal(f.draft()?.state, "pending");
    assert.deepEqual(f.reads, [f.agent.key]);
    assert.deepEqual(f.sends, []);
  }
});

test("same text, structured operation and binding, different grant states", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "bind", agent: f.agent.key, session: f.agent.sessionKey!,
    project: "示例项目", role: "档案", goal: "核对" });
  await f.schedule(text, { work });
  assert.equal(f.reads.length, 0);
  assert.equal(f.draft(), undefined);
  grant(f.assistant, f.agent, ["read"]);
  await f.schedule(text, { work });
  const old = f.draft()!;
  assert.equal(old.state, "pending");
  f.revoke();
  await f.schedule(text, { work });
  assert.equal(f.reads.length, 1);
  grant(f.assistant, f.agent, ["read"]);
  const stale = await f.assistant.decide(old.id, "confirm", "admin");
  assert.equal(stale.action?.state, "expired");
  assert.equal(f.reads.length, 1);
  assert.deepEqual(f.sends, []);
  await f.schedule(text, { work });
  assert.equal(f.reads.length, 2);
  assert.notEqual(f.draft()?.grantVersion, old.grantVersion);
});

test("follow-up scopes require independent permissions, with zero RPCs on denial", async t => {
  const f = fixture(t, ["read"]);
  const follow = { ref: "档案", report: { when: "noReply", at: time(17) } };
  await f.schedule(text, { work: follow });
  grant(f.assistant, f.agent, ["read", "follow"]);
  await f.schedule(text, { work: follow });
  grant(f.assistant, f.agent, ["read", "follow", "background"]);
  await f.schedule(text, { work: follow });
  assert.equal(f.reads.length, 0);
  assert.equal(f.assistant.state().affairs?.length, 0);
  grant(f.assistant, f.agent);
  await f.schedule(text, { work: follow });
  assert.equal(f.reads.length, 1);
  assert.equal(f.assistant.state().affairs?.[0]?.kind, "follow");
  assert.equal(f.sends.length, 0);
});

test("a same-name collision never probes the candidate originals", async t => {
  const f = fixture(t);
  f.agents.push({ ...f.agent, key: "demo/runtime:t", sessionKey: "different" });
  await f.schedule(text, { work });
  assert.equal(f.reads.length, 0);
  assert.equal(f.draft(), undefined);
});

test("revocation in a read blocks both original material and new draft", async t => {
  const f = fixture(t);
  f.onRead(() => f.revoke());
  const result = await f.schedule(text, { work });
  assert.doesNotMatch(JSON.stringify(result), /已核对两个版本/);
  assert.equal(f.draft(), undefined);
  assert.equal(f.reads.length, 1);
  assert.equal(f.sends.length, 0);
});

test("manual AI-assisted replies cannot read without a grant, or survive one revoked mid-generation", async t => {
  const f = fixture(t, []);
  const compose = () => f.assistant.compose(f.agent.key, "session", "r", message, viewer);
  await assert.rejects(compose(), /权限/);
  assert.equal(f.reads.length, 0);
  grant(f.assistant, f.agent);
  f.enqueue(() => {
    f.revoke();
    return draftResponse(message);
  });
  await assert.rejects(compose(), /权限/);
  assert.equal(f.draft(), undefined);
  assert.equal(f.sends.length, 0);
});

test("any edit outside the checked path invalidates the delivery material before a fresh read", async t => {
  const f = fixture(t);
  await f.schedule(text, { work });
  const card = f.draft()!;
  card.text = "被篡改的正文";
  const result = await f.assistant.decide(card.id, "confirm", "admin");
  assert.equal(result.action?.state, "expired");
  assert.equal(f.sends.length, 0);
});

test("failed replacement, direct send, and interrupted Astra turns grant no implicit execution", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work }), plan({ work: { ...work, approve: true } }), finish());
  await f.send(text);
  f.enqueue(tool("send_agent", { text: message, agent: f.agent.key }), finish());
  await f.send(text);
  f.enqueue(plan({ work }), () => { throw Error("provider failure"); });
  await f.send(text);
  assert.equal(f.draft(), undefined);
  assert.equal(f.reads.length, 0);
  assert.equal(f.sends.length, 0);
});

test("unavailable Astra cannot process text or speech, replay, or create a card through an unconfigured composer", async t => {
  const f = fixture(t);
  f.assistant.setModelRuntime(undefined);
  const input = text + "今晚八点提醒我收件。";
  const answer = await f.send(input);
  assert.match(answer.text, /Astra/);
  const spoken = await f.assistant.speakTurn(input, { signal: AbortSignal.timeout(3000), call: { deviceId: viewer.id } });
  assert.match(spoken, /Astra/);
  await assert.rejects(async () => f.assistant.compose(f.agent.key, "session", "r", input, viewer));
  f.assistant.setModelRuntime(async () => response("嗯。"));
  await f.send("最近如何？");
  assert.equal(f.requests.length, 0);
  assert.equal(f.reads.length, 0);
  assert.equal(f.assistant.state().affairs?.length, 0);
  assert.equal(f.draft(), undefined);
});
