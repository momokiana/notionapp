import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { WebSocket } from "ws";
import { LocalVoiceCall } from "../src/assistant/local-call.ts";
import { fixture, viewer, finish, grant, tool } from "./commitment-fixture.ts";

const message = "请收好原件。";
const newer = "等会，先不发。";
const older = "今晚七点提醒我去取围巾。";

function voice(t: TestContext) {
  const f = fixture(t);
  const asr: Array<{ complete: (text: string) => void; fail: () => void }> = [];
  t.mock.method(f.assistant, "findVoiceHost", () => ({ id: "demo" }));
  t.mock.method(f.assistant, "callVoiceHost", async (_: string, method: string) => {
    if (method === "voice.transcribe") return new Promise((resolve, reject) => {
      asr.push({ complete: text => resolve({ text }), fail: () => reject(new Error("ASR offline")) });
    });
    if (method === "voice.synthesize") return { chunksBase64: [], sampleRate: 48000 };
    return {};
  });
  return {
    ...f, asr,
    active: () => f.assistant.state(viewer.id).activeQuestion,
    note: () => f.assistant.sayVoice("AAAA", 16000, viewer),
    draftMessage: async () => {
      await f.schedule(message, { work: { ref: f.agent.key, message } });
      return f.draft()!.id;
    },
    // Exercise real VAD and call teardown without a listening socket.
    call: async () => {
      const phone = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send() {}, close() {} });
      const call = new LocalVoiceCall(phone as unknown as WebSocket, viewer.id,
        { provider: "local", model: "fixture" }, f.assistant, () => {});
      t.after(() => call.stop("test ended"));
      await setImmediate();
      return {
        start: () => phone.emit("message", Buffer.alloc(1280 * 4, 16), true),
        stop: () => phone.emit("message", Buffer.alloc(1280 * 20), true),
        hangup: () => call.stop("hangup"),
      };
    },
  };
}

test("a newer text or recording outlives late ASR without accepting it into history", async t => {
  const f = voice(t);
  const first = f.note();
  const second = f.note();
  const active = f.active();
  assert.ok(active);
  f.asr[0]!.complete(older);
  assert.equal((await first).item, null);
  assert.equal(f.active(), active);
  f.enqueue(finish());
  await f.send(newer);
  f.asr[1]!.complete(older);
  assert.equal((await second).item, null);
  assert.deepEqual(f.assistant.state().items.filter(i => i.role === "user").map(i => i.text), [newer]);
  assert.equal(f.requests.length, 1);
});

test("a pending voice note fences an earlier confirmation before any transcript exists", async t => {
  const f = voice(t);
  const target = await f.draftMessage();
  let release!: () => void;
  f.onRead(() => new Promise<void>(resolve => { release = resolve; }));
  const confirm = () => f.assistant.decide(target, "confirm", viewer.id);
  const earlier = confirm();
  const note = f.note();
  await assert.rejects(confirm(), /正在核对/);
  release();
  await assert.rejects(earlier, /重新确认/);
  f.enqueue(tool("pause_draft", { op: "pause", target }), finish());
  f.asr[0]!.complete(newer);
  assert.equal((await note).item?.text, newer);
  await setImmediate();
  assert.ok(f.draft()?.held);
  assert.deepEqual(f.sends, []);
});

test("an independent phone cannot supersede this phone's recording", async t => {
  const f = voice(t);
  const other = f.store.createDevice({ kind: "viewer", name: "second" }).device;
  const pending = f.note();
  const active = f.active();
  f.enqueue(finish(), finish());
  await f.send("请稍等。", other);
  assert.equal(f.active(), active);
  f.asr[0]!.complete(newer);
  assert.equal((await pending).item?.text, newer);
  await setImmediate();
  assert.equal(f.requests.length, 2);
});

test("speech interrupts a running text request before its model returns", async t => {
  const f = voice(t);
  let finishText!: () => void;
  f.enqueue(async () => {
    await new Promise<void>(resolve => { finishText = resolve; });
    return tool("set_reminder", { text: "取围巾", in_minutes: 5 });
  }, finish());
  f.assistant.say("五分钟后提醒我取围巾", viewer);
  await setImmediate();
  const note = f.note();
  finishText();
  await setImmediate();
  assert.equal(f.assistant.state().reminders.length, 0);
  f.asr[0]!.complete(newer);
  assert.equal((await note).item?.text, newer);
  await setImmediate();
  assert.equal(f.pending(), 0);
  assert.equal(f.requests.length, 2);
});

test("a revoked and regranted project cannot receive a pending transcript under its new grant", async t => {
  const f = voice(t);
  const note = f.note();
  f.revoke();
  grant(f.assistant, f.agent);
  f.asr[0]!.complete(message);
  assert.equal((await note).item, null);
  assert.deepEqual(f.requests, []);
});

test("manual takeover invalidates the earlier request and preserves its outstanding work", async t => {
  const f = voice(t);
  f.enqueue(tool("ask_owner", { mode: "new", need: "defer", parts: [
    { purpose: "life", text: "取围巾", source: "new" },
  ] }));
  await f.send("提醒我取围巾，时间没定。");
  const { id, version } = f.assistant.state(viewer.id).works![0]!;
  const note = f.note();
  f.assistant.controlWork(viewer.id, { id, version, op: "takeover" });
  f.asr[0]!.complete(older);
  assert.equal((await note).item, null);
  assert.equal(f.assistant.state(viewer.id).works![0]!.state, "taken");
  assert.equal(f.requests.length, 1);
});

test("an uninterrupted live transcript hands its review directly to the model", async t => {
  const f = voice(t);
  const target = await f.draftMessage();
  const call = await f.call();
  call.start();
  call.stop();
  await setImmediate();
  let continueReview!: () => void;
  f.enqueue(async () => {
    await new Promise<void>(resolve => { continueReview = resolve; });
    return tool("pause_draft", { op: "pause", target });
  }, finish());
  f.asr[0]!.complete(newer);
  await setImmediate();
  await assert.rejects(f.assistant.decide(target, "confirm", viewer.id), /正在核对/);
  continueReview();
  await setImmediate();
  assert.ok(f.draft()?.held);
  assert.equal(f.active(), undefined);
  assert.equal(f.sends.length, 0);
});

test("ASR failure, silence and interruption release the draft for a fresh manual decision", async t => {
  const f = voice(t);
  const target = await f.draftMessage();
  const failed = f.note();
  f.asr[0]!.fail();
  await assert.rejects(failed, /ASR offline/);
  assert.equal(f.active(), undefined);
  const silence = f.note();
  f.asr[1]!.complete(" ");
  assert.equal((await silence).item, null);
  const interrupted = f.note();
  f.assistant.interrupt(viewer.id, f.active());
  f.asr[2]!.complete(older);
  assert.equal((await interrupted).item, null);
  assert.deepEqual(f.sends, []);
  assert.equal((await f.assistant.decide(target, "confirm", viewer.id)).action?.state, "done");
  assert.equal(f.sends.length, 1);
});

for (const when of ["recording", "recognizing", "hangup"] as const)
  test("a live call fences drafts at speech start and retires on " + when, async t => {
    const f = voice(t);
    const target = await f.draftMessage();
    const call = await f.call();
    const confirm = () => f.assistant.decide(target, "confirm", viewer.id);
    call.start();
    await assert.rejects(confirm(), /正在核对/);
    if (when === "recording") {
      f.enqueue(finish());
      await f.send(newer);
    }
    call.stop();
    await setImmediate();
    if (when === "recording") assert.equal(f.asr.length, 0);
    else {
      await assert.rejects(confirm(), /正在核对/);
      if (when === "hangup") call.hangup();
      else {
        f.enqueue(finish());
        await f.send(newer);
      }
      f.asr[0]!.complete(older);
      await setImmediate();
    }
    assert.equal(f.active(), undefined);
    assert.ok(!f.assistant.state().items.some(i => i.text === older));
    assert.deepEqual(f.sends, []);
    assert.equal((await confirm()).action?.state, "done");
  });
