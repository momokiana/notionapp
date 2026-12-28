import assert from "node:assert/strict";
import test from "node:test";
import { holdPosition, showVoiceHold, voiceNotes } from "../src/lib/voice-note.ts";

const hold = { identifier: 2, pageY: 400 };
const touch = (pageY, count, identifier = 2) => ({
  pageY, identifier, touches: Array(count), changedTouches: [{}],
});

test("moving beyond a button edge is not a release, and the last touch must still be safe", () => {
  assert.equal(holdPosition(hold, touch(355, 1)), "keep");
  assert.equal(holdPosition(hold, touch(355, 1), true), "abort");
  assert.equal(holdPosition(hold, touch(345, 1)), "cancel");
  assert.equal(holdPosition(hold, touch(340, 0), true), "cancel");
  assert.equal(holdPosition(hold, touch(380, 0), true), "keep");
  assert.equal(holdPosition(hold, touch(380, 2)), "abort");
  assert.equal(holdPosition(hold, touch(380, 0, 3), true), "abort");
  assert.equal(holdPosition(hold, { ...touch(380, 0), changedTouches: [{}, {}] }, true), "abort");
  assert.equal(holdPosition(hold, touch(NaN, 0), true), "abort");
});

test("minimizing a call always restores typing and sending, even when the call started in hold mode", () => {
  assert.equal(showVoiceHold(true, true, false), true);
  assert.equal(showVoiceHold(true, true, true), false);
  assert.equal(showVoiceHold(false, true, false), false);
  assert.equal(showVoiceHold(true, false, false), false);
});

function setup(overrides = {}) {
  const log = [];
  const notes = voiceNotes({
    available: () => true,
    checkPermission: async () => true,
    requestPermission: async () => { log.push("permission"); return "press again"; },
    start: async () => { log.push("start"); return true; },
    stop: async () => ({ durationMs: 450, sampleRate: 16000, audioBase64: "sample" }),
    cancel: () => log.push("cancel"),
    send: async (audio, rate) => { log.push([audio, rate]); return "ok"; },
    state: (state) => log.push(state),
    ...overrides,
  });
  return { notes, log };
}

test("releasing during permission check cannot start the mic or cancel a later hold using the same pointer", async () => {
  const permission = Promise.withResolvers();
  let checks = 0;
  const { notes, log } = setup({ checkPermission: () => checks++ ? Promise.resolve(true) : permission.promise });
  const pending = notes.begin(hold);
  assert.equal(await notes.finish(hold), null);
  const next = { ...hold };
  await notes.begin(next);
  permission.resolve(true);
  await pending;
  notes.abort(hold);
  await notes.finish(hold);
  assert.deepEqual(log, ["idle", "start", "recording"]);
  await Promise.all([notes.finish(next), notes.finish(next)]);
  assert.deepEqual(log, ["idle", "start", "recording", "transcribing", ["sample", 16000], "idle"]);
});

test("the permission dialog requires a fresh press", async () => {
  const { notes, log } = setup({ checkPermission: async () => false });
  assert.equal(await notes.begin(hold), "press again");
  await notes.finish(hold);
  assert.deepEqual(log, ["idle", "permission"]);
});

test("an interrupted native start is cleaned up before another press can take the microphone", async () => {
  const start = Promise.withResolvers();
  const { notes, log } = setup({ start: () => start.promise });
  const pending = notes.begin(hold);
  await Promise.resolve();
  assert.match(await notes.finish(hold), /太短/);
  assert.match(await notes.begin({ ...hold }), /稍后/);
  start.resolve(true);
  await pending;
  assert.deepEqual(log, ["cancel", "idle"]);
});

test("terminating, leaving, or disconnecting while recording cancels exactly once", async () => {
  for (const owner of [hold, undefined]) {
    const { notes, log } = setup();
    await notes.begin(hold);
    notes.abort(owner);
    notes.abort();
    await notes.finish(hold);
    assert.deepEqual(log, ["start", "recording", "cancel", "idle"]);
  }
});

test("abort or disconnect while stop is pending invalidates audio before upload", async () => {
  for (const reason of ["blur", "disconnect", "reconnect"]) {
    let online = true;
    const stop = Promise.withResolvers();
    const { notes, log } = setup({ stop: () => stop.promise, available: () => online });
    await notes.begin(hold);
    const pending = notes.finish(hold);
    if (reason === "blur") notes.abort(hold);
    if (reason === "reconnect") notes.abort();
    if (reason === "disconnect") online = false;
    stop.resolve({ audioBase64: "discard", sampleRate: 16000, durationMs: 1200 });
    await pending;
    assert.deepEqual(log, ["start", "recording", "transcribing", "idle"]);
  }
});

test("short or failed recordings do not send and leave the button available", async () => {
  for (const stop of [
    async () => ({ audioBase64: "sample", durationMs: 349, sampleRate: 16000 }),
    async () => { throw new Error("failed"); },
  ]) {
    const { notes, log } = setup({ stop });
    await notes.begin(hold);
    assert.ok(await notes.finish(hold));
    assert.equal(log.at(-1), "idle");
    assert.ok(!log.some(Array.isArray));
    assert.equal(await notes.begin({ ...hold }), null);
    notes.abort();
  }
});

test("demo cancellation never touches native audio and release after cancellation does nothing", async () => {
  const { notes, log } = setup();
  await notes.begin(hold, true);
  notes.abort();
  await notes.finish(hold);
  assert.deepEqual(log, ["recording", "idle"]);
});
