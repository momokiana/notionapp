import assert from "node:assert/strict";
import test from "node:test";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import { fixture, grant, viewer } from "./commitment-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
async function prepare(f: Fixture) {
  const message = "请再看一下封底。";
  await f.schedule("给档案捎一句" + message, { work: { ref: f.agent.key, message } });
  const target = f.draft()!.id;
  assert.deepEqual(f.assistant.state(viewer.id).visibleSends, [target]);
  return target;
}

test("delivery summaries belong to the initiating viewer and refer to the exact displayed version", async t => {
  const f = fixture(t);
  const other = f.store.createDevice({ name: "tablet", kind: "viewer" }).device;
  const target = await prepare(f);
  assert.equal(f.assistant.state().visibleSends, undefined);
  assert.equal(f.assistant.state("not-a-device").visibleSends, undefined);
  assert.deepEqual(f.assistant.state(other.id).visibleSends, []);
  await f.control("先别发。", "pause");
  const paused = f.draft()!.id;
  assert.notEqual(paused, target);
  assert.deepEqual(f.assistant.state(viewer.id).visibleSends, [paused]);
  await f.control("好，拿回来给我确认。", "resume");
  const next = f.draft()!.id;
  assert.notEqual(next, target);
  assert.notEqual(next, paused);
  assert.deepEqual(f.assistant.state(viewer.id).visibleSends, [next]);
  await f.assistant.decide(next, "confirm", viewer.id);
  assert.deepEqual(f.assistant.state(viewer.id).visibleSends, [next]);
  assert.deepEqual(f.assistant.state(other.id).visibleSends, []);
  assert.equal(f.sends.length, 1);
});

test("an offline host, a missing grant or a different live session cannot substantiate the old summary", async t => {
  const f = fixture(t);
  const target = await prepare(f);
  await f.assistant.decide(target, "confirm", viewer.id);
  const { agent, agents, assistant } = f;
  const inventory = () => assistant.state(viewer.id).visibleSends;
  const before = [f.reads.length, f.sends.length];
  agents.length = 0;
  assert.deepEqual(inventory(), []);
  for (const patch of [{ sessionKey: "other" }, { deviceId: "new-device" }, { where: "other" }, { cwd: "/other" }]) {
    agents[0] = { ...agent, ...patch };
    assert.deepEqual(inventory(), [], JSON.stringify(patch));
  }
  agents[0] = agent;
  agents.push({ ...agent });
  assert.deepEqual(inventory(), []);
  agents[1] = { ...agent, key: "another/runtime:s", deviceId: "another" };
  assert.deepEqual(inventory(), [target]); // same display name, separate identities
  f.revoke();
  assert.deepEqual(inventory(), []);
  grant(assistant, agent);
  assert.deepEqual(inventory(), []);
  assert.deepEqual([f.reads.length, f.sends.length], before);
});

test("an expired draft remains inspectable only while its admission is current", async t => {
  const f = fixture(t);
  const target = await prepare(f);
  f.advance(ACTION_TTL_MS + 1);
  await f.assistant.decide(target, "confirm", viewer.id);
  const snapshot = f.assistant.state(viewer.id);
  assert.deepEqual(snapshot.visibleSends, [target]);
  assert.deepEqual(snapshot.discardableDrafts, [target]);
  f.revoke();
  grant(f.assistant, f.agent);
  const after = f.assistant.state(viewer.id);
  assert.deepEqual(after.visibleSends, []);
  assert.deepEqual(after.discardableDrafts, []);
  assert.deepEqual(f.sends, []);
});
