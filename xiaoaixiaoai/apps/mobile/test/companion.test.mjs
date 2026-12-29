import test from "node:test";
import assert from "node:assert/strict";
import { presence, greeting, hasPortraitRoom } from "../src/lib/companion.ts";

test("reading wins over the portrait with the Android IME or a constrained chat viewport", () => {
  // 320 x 640 dp, 125% type, 128 dp portrait. The full window may not resize.
  const room = (list, near, keyboard) => hasPortraitRoom(list, 1.25, 128, near, keyboard);
  assert.equal(room(348, false, false), true);
  assert.equal(room(210, true, false), true);
  assert.equal(room(210, true, true), false);
  assert.equal(room(348, false, true), false);
  assert.equal(room(36, true, false), false);
  assert.equal(room(174, false, false), false);
  assert.equal(room(175, true, false), true);
  assert.equal(room(174, true, false), false);
});

const follow = { id: "f", actionId: "a", state: "waiting", text: "private" };
const latest = { action: { id: "a", kind: "send", state: "done", delivery: { requestId: "request", status: "accepted", turnId: "t" } } };
const view = { ready: true, online: true, loaded: true, latest, follows: [follow] };

test("the companion does not expose private text or treat a voice connection as playback", () => {
  assert.equal(presence(view).phase, "waiting");
  assert.equal(presence({ ...view, ready: false }).line, "我在等这次的回信");
  assert.match(presence({ ...view, ready: false, follows: [] }).line, /模型离线/);
  assert.equal(presence({ ...view, inCall: true }).phase, "idle");
  assert.equal(presence({ ...view, speaking: true }).phase, "speaking");
  assert.equal(presence({ ...view, speaking: true, recording: true }).phase, "listening");
  assert.equal(presence({ ...view, quiet: true }).phase, "quiet");
  assert.equal(presence({ ...view, follows: [{ ...follow, takeover: true }] }).phase, "idle");
  assert.equal(presence({ ...view, follows: [{ ...follow, replyReceivedAt: 100 }] }).phase, "idle");
  assert.equal(presence({ ...view, latest: { action: { ...latest.action, delivery: { status: "accepted" } } } }).phase, "idle");
  assert.equal(presence({ ...view, latest: { action: { ...latest.action, state: "cancelled", held: true } } }).phase, "idle");
  assert.doesNotMatch(presence(view).line, /private/);
  assert.notDeepEqual(greeting(9, false), greeting(22, false));
  assert.deepEqual(greeting(9, true), greeting(22, true));
});

test("only a matching notice can announce fresh progress, and quiet time takes precedence", () => {
  const notice = { role: "notice", notice: { affairId: "f", eventId: "reply" } };
  const update = { ...view, latest: notice, follows: [{ ...follow, observed: "reply", latest: "还在查" }] };
  assert.equal(presence(update).phase, "news");
  assert.equal(presence({ ...update, ready: false }).phase, "news");
  assert.equal(presence({ ...update, quiet: true }).phase, "quiet");
  assert.equal(presence({ ...update, follows: [follow] }).phase, "idle");
});

test("a takeover may retain the last observed reply id but cannot announce a second reply", () => {
  const latest = { role: "notice", notice: { kind: "reminder", affairId: "f", eventId: "reply" } };
  const paused = { ...follow, observed: "reply", latest: "已修复", state: "paused", takeover: true };
  const state = { ...view, latest, follows: [paused] };
  assert.match(presence(state).line, /接手.*暂停/);
  assert.doesNotMatch(presence({ ...state, quiet: true }).line, /接手|工作|回信/);
  for (const status of ["waiting", "paused", "cancelled"])
    assert.notEqual(presence({ ...state, follows: [{ ...paused, state: status, takeover: false }] }).phase, "news");
});

test("a live welcome uses a finite vocabulary and never repeats private source strings", () => {
  const unknown = "明天九点去医院";
  const now = 900;
  const fallback = greeting(11, false);
  for (const [topic, clue] of [["walk", /路/], ["music", /耳机/], ["book", /页/], ["game", /游戏/]]) {
    const cue = { topic, expiresAt: now + 1, rawText: unknown };
    const message = greeting(11, false, cue, now);
    assert.match(message[1], clue);
    assert.ok(!message.join("").includes(unknown));
    assert.deepEqual(greeting(11, true, cue, now), greeting(11, true));
    assert.deepEqual(greeting(11, false, cue, now + 1), fallback);
    assert.deepEqual(greeting(11, false, cue, now + 2), fallback);
    assert.deepEqual(greeting(11, false, cue), fallback);
    for (const expiresAt of [undefined, "901", null, Infinity, NaN, -1])
      assert.deepEqual(greeting(11, false, { ...cue, expiresAt }, now), fallback);
  }
  for (const topic of [unknown, "__proto__", "constructor"])
    assert.deepEqual(greeting(11, false, { topic, tone: unknown, expiresAt: 901 }, now), fallback);
});

test("listening and concise preferences override the invitation to discuss a hobby", () => {
  const cue = { topic: "book", expiresAt: 10 };
  const listen = greeting(8, false, { ...cue, tone: "listen" }, 9);
  assert.match(listen[1], /听众/);
  assert.doesNotMatch(listen.join(""), /页|？/);
  assert.ok(greeting(8, false, { ...cue, tone: "brief" }, 9).join("").length < 10);
  assert.deepEqual(greeting(8, true, { ...cue, tone: "brief" }, 9), greeting(8, true));
});
