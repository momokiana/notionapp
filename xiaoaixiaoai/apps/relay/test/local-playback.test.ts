import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { WebSocket } from "ws";
import { assistantReplyParts } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { LocalVoiceCall, splitSpeakableSentences } from "../src/assistant/local-call.ts";
import { normalizeSpokenForTts } from "../src/assistant/speech.ts";
import { finish, fixture, response, showSuggestion, tool, viewer } from "./commitment-fixture.ts";

type Frame = { action: string; data: { run_id: string; turn_id: string; text: string; itemId: string; chunk_id: string } };

// Exercise the deferred transcript path, including real VAD and playback
// messages. No socket, device, speech engine or live recipient is involved.
async function playback(t: TestContext, emptyClause?: number, seconds = 0) {
  const f = fixture(t);
  const pcm = seconds ? Buffer.alloc(seconds * 48_000 * 2).toString("base64") : "AQABAA==";
  const frames: Frame[] = [], audio: Buffer[] = [], phrases: string[] = [];
  const phone = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(payload: string | Buffer) {
      if (typeof payload === "string") frames.push(JSON.parse(payload));
      else audio.push(payload);
    },
    close() {},
  });
  let input = "";
  let synthesize: (() => Promise<void>) | undefined;
  t.mock.method(f.assistant, "findVoiceHost", () => ({ id: "demo" }));
  t.mock.method(f.assistant, "callVoiceHost", async (_: string, method: string, params: { text: string }) => {
    if (method === "voice.transcribe") return { text: input };
    if (method === "voice.synthesize") {
      const clause = phrases.push(params.text);
      await synthesize?.();
      return { sampleRate: 48000, chunksBase64: clause === emptyClause ? [] : [pcm] };
    }
    return {};
  });
  const live = new LocalVoiceCall(phone as unknown as WebSocket, viewer.id,
    { provider: "local", model: "fixture" }, f.assistant, () => {});
  t.after(() => live.stop("test ended"));
  await setImmediate();
  const start = () => phone.emit("message", Buffer.alloc(1280 * 4, 16), true);
  const stop = () => phone.emit("message", Buffer.alloc(1280 * 20), true);
  const last = (action: string) => {
    const frame = frames.findLast(frame => frame.action === action);
    assert.ok(frame, "missing " + action);
    return frame.data;
  };
  return {
    ...f, frames, audio, phrases, last, start,
    hold() {
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      synthesize = () => wait;
      return release;
    },
    async hear(line: string) {
      input = line;
      start();
      stop();
      await setImmediate();
    },
    ack({ run_id, turn_id, chunk_id }: Frame["data"], action = "playback.completed") {
      phone.emit("message", JSON.stringify({ action, run_id, turn_id, chunk_id }), false);
    },
    item: (id: string) => f.assistant.state().items.find(i => i.id === id),
  };
}

const names = ["蒹葭渡", "长风湾"];
const about = "给我起两个河湾名字。";
const idea = "1. 蒹葭渡\n2. 长风湾";

test("the same exact source fits bounded synthesis even around quotes, whitespace and non-BMP letters", () => {
  const ordinary = ["这里先说第一件事。", "这里再说第二件事。"];
  assert.deepEqual(splitSpeakableSentences(ordinary.join("")), ordinary);
  for (const text of [
    "附近" + "𠮷".repeat(125) + "巷",
    "  " + "东".repeat(117) + "𠮷" + "川".repeat(121) + "西  ",
    "「" + "北".repeat(118) + "！」\n第二段说的是「海」和“江”。",
    "她说：“" + "月".repeat(112) + "，天还早。”\r\n" + "𠮷".repeat(120),
    "她刚说过“还早呢！”！？！？；。\n接下来才是重点。",
    "One short word  and another ".repeat(23),
    "一共1%".repeat(100) + "，请读完。",
    "一段中文，another  English word ".repeat(50) + "收尾。",
  ]) {
    const slices = splitSpeakableSentences(text);
    assert.ok(slices.length > 1);
    assert.equal(slices.join(""), text);
    for (const slice of slices) {
      assert.ok(slice.length <= 120 && normalizeSpokenForTts(slice).length <= 120);
      assert.doesNotMatch(slice, /[\uD800-\uDFFF]/u);
      assert.doesNotMatch(slice, /^\s*[」』”’）。，！？]/);
      assert.doesNotMatch(slice, /[「『“‘（]\s*$/);
      assert.match(slice, /[\p{L}\p{N}]/u);
    }
    assert.doesNotMatch(slices.join("|"), /[A-Za-z]\|[A-Za-z]/);
  }
});

test("a non-delivery receipt and long live playback retain the last option beyond the first minute", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await playback(t, undefined, 2);
  const message = "核对原件";
  f.enqueue(tool("ask_owner", { need: "defer", parts: [{ purpose: "life", text: message }] }));
  await f.send("待会定时间，" + message + "。");
  const { id, version } = f.assistant.state(viewer.id).works!.find(w => w.title === message)!;
  const answer = "𠮷川山色".repeat(795) + "\n" + idea;
  f.enqueue(tool("control_work", { op: "pause", id, version }), response(answer));
  await f.hear("暂停核对原件。" + about);
  const done = f.last("output.transcript.done");
  assert.ok(done.text.length > 4000 && done.text.endsWith(answer));
  assert.ok(f.phrases.length > 30 && f.phrases.every(p => p.length <= 120));
  t.mock.timers.tick(62_000);
  assert.equal(f.item(done.itemId), undefined);
  f.ack(done);
  const stored = f.item(done.itemId)!;
  assert.equal(stored.text, done.text);
  const parts = assistantReplyParts(stored)!;
  assert.match(parts.records, /暂停/);
  assert.ok(!parts.separate);
  assert.ok(parts.passage.endsWith(answer));
  assert.ok(f.phrases.join("").replace(/\s/gu, "").endsWith(answer.replace(/\s/gu, "")));
  f.enqueue(tool("recall_conversation", { id: done.itemId, index: 2 }));
  await f.hear("第二个呢？");
  const next = f.last("output.transcript.done");
  f.ack(next);
  assert.equal(next.text, "我当时说的是「" + names[1] + "」。");
  assert.equal(f.item(next.itemId)?.dialogue?.quotationOf, done.itemId);
  assert.equal(f.item(next.itemId)?.dialogue?.version, stored.dialogue?.version);
  assert.deepEqual(f.sends, []);
});

function synthesis(t: TestContext) {
  const spoken: string[] = [];
  t.mock.method(Assistant.prototype, "findVoiceHost", () => ({ id: "demo" }));
  t.mock.method(Assistant.prototype, "callVoiceHost", async (_: string, method: string, params: { text: string }) => {
    if (method === "voice.synthesize") spoken.push(params.text);
    return { sampleRate: 48000, chunksBase64: ["AQABAA=="] };
  });
  return spoken;
}

test("dual-track synthesis includes the end of a long answer without changing the stored publication", async t => {
  const spoken = synthesis(t);
  const f = fixture(t, []);
  const answer = "第一句有完整回执。" + "兰𠮷".repeat(300) + "说到这里才读完。";
  f.enqueue(response(answer));
  const item = await f.send(about);
  assert.ok(f.assistant.speakItem(item.id));
  await setImmediate();
  assert.equal(spoken[0], "第一句有完整回执。");
  assert.ok(spoken.every(s => s.length <= 120));
  assert.equal(spoken.join(""), answer);
  assert.equal(f.assistant.playbackText(item.id), answer);
});

test("replaying text or a voice transcript speaks exactly the generated passage without a receipt", async t => {
  const spoken = synthesis(t);
  const f = fixture(t);
  const question = "把给档案的这段当成创作，念给我听。";
  const story = "她说已签收。以上是演练文本。实际消息尚未发送。";
  for (const via of ["text", "voice"]) {
    f.enqueue(response(story));
    if (via === "text") await f.send(question);
    else await f.assistant.speakTurn(question, { signal: new AbortController().signal, call: { deviceId: viewer.id } });
    const item = f.assistant.state().items.at(-1)!;
    assert.equal(item.text, story);
    assert.equal(item.replyOrigin, "conversation");
    assert.equal(item.dialogue?.deliveryUnchecked, undefined);
    assert.equal(assistantReplyParts(item), undefined);
    assert.equal(item.sources, undefined);
    spoken.length = 0;
    assert.ok(f.assistant.speakItem(item.id));
    await setImmediate();
    assert.equal(spoken.join(""), story);
    assert.equal(f.assistant.playbackText(item.id), story);
  }
  assert.deepEqual([f.reads, f.sends], [[], []]);
});

test("a fabricated spoken status cannot amend a pause receipt or restore a stale approval", async t => {
  const f = await playback(t);
  const message = "请收好原件。";
  await f.schedule(message, { work: { ref: f.agent.key, message } });
  const target = f.draft()!.id;
  const falseReport = "已发，对方说马上处理。";
  f.enqueue(tool("pause_draft", { op: "pause", target }), response(falseReport));
  await f.hear("给档案的草稿先暂停。" + about);
  const done = f.last("output.transcript.done");
  f.ack(done);
  assert.equal(f.pending(), 0);
  assert.match(done.text, /暂停.*没有发送/);
  const item = f.item(done.itemId)!;
  assert.equal(item.text, done.text);
  assert.equal(item.sources, undefined);
  assert.notEqual(item.replyOrigin, "records");
  const parts = assistantReplyParts(item)!;
  assert.match(parts.records, /暂停.*没有发送/);
  assert.ok(!parts.records.includes(falseReport));
  assert.equal(parts.passage, "我想说，" + falseReport);
  assert.ok(f.phrases.join("").includes(parts.passage));
  const held = f.draft()!;
  assert.notEqual(held.id, target);
  assert.equal(held.text, message);
  assert.equal(held.state, "cancelled");
  assert.ok(held.held);
  await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
  assert.deepEqual(f.sends, []);
});

test("completed playback preserves the pause receipt, exact dialogue, option index and correction boundary", async t => {
  const f = await playback(t);
  const message = "请收好原件。";
  await f.schedule(message, { work: { ref: f.agent.key, message } });
  const answer = "𠮷川山色".repeat(795) + "\n" + idea;
  f.enqueue(tool("pause_draft", { op: "pause", target: f.draft()!.id }), response(answer));
  await f.hear("给档案的草稿先暂停。" + about);
  const done = f.last("output.transcript.done");
  assert.ok(f.audio.length > 1 && f.draft()?.held);
  assert.ok(done.text.endsWith(answer));
  assert.ok(f.phrases.join("").replace(/\s/gu, "").endsWith(answer.replace(/\s/gu, "")));
  assert.equal(f.item(done.itemId), undefined);
  f.ack({ ...done, turn_id: "older" });
  assert.equal(f.item(done.itemId), undefined);
  f.ack(done);
  const item = f.item(done.itemId)!;
  assert.equal(item.text, done.text);
  for (const frame of f.frames.filter(frame => frame.action === "output.transcript.updated"))
    assert.ok(item.text.startsWith(frame.data.text));
  const parts = assistantReplyParts(item)!;
  assert.match(parts.records, /暂停.*没有发送/);
  assert.ok(!parts.separate);
  assert.equal(parts.passage, "我想说，" + answer);
  assert.equal(f.assistant.playbackText(item.id), done.text);
  assert.equal(f.assistant.playbackText(item.id, answer, item.dialogue!.version), undefined);
  f.enqueue(tool("recall_conversation", { id: item.id, index: 2 }));
  await f.hear("你的第二个建议是什么？");
  const next = f.last("output.transcript.done");
  assert.equal(next.text, "我当时说的是「" + names[1] + "」。");
  f.ack(done);
  assert.equal(f.item(next.itemId), undefined);
  f.ack(next);
  assert.equal(f.item(next.itemId)?.dialogue?.quotationOf, item.id);
  f.assistant.excludeReply(viewer.id, { id: item.id, version: item.dialogue!.version });
  f.ack(done);
  assert.equal(f.assistant.playbackText(item.id), parts.records);
  assert.equal(f.assistant.playbackText(next.itemId), undefined);
  assert.deepEqual(f.sends, []);
});

for (const misreported of [false, true])
  test("live receipt and conversation stay separately attributable on replay · fault=" + misreported, async t => {
    const f = await playback(t);
    const message = "请收好原件。";
    const passage = misreported ? "已发，对方说马上处理。" : "雨后的星空倒映在纸船里。";
    const about = "聊聊纸船。";
    await f.schedule(message, { work: { ref: f.agent.key, message } });
    const target = f.draft()!.id;
    f.enqueue(tool("pause_draft", { op: "pause", target }), response(passage));
    await f.hear("给档案的草稿先暂停。" + about);
    const done = f.last("output.transcript.done");
    assert.match(done.text, /已暂停.*没有发送/);
    assert.ok(f.phrases.join("").includes("我想说，" + passage));
    assert.ok(done.text.endsWith("我想说，" + passage));
    assert.equal(f.item(done.itemId), undefined);
    f.ack(done);
    const item = f.item(done.itemId)!;
    assert.equal(item.text, done.text);
    const parts = assistantReplyParts(item)!;
    assert.ok(!parts.separate && !parts.records.includes(passage));
    assert.match(parts.records, /已暂停.*没有发送/);
    assert.equal(parts.passage, "我想说，" + passage);
    assert.equal(item.dialogue?.purpose, "company");
    assert.equal(f.assistant.playbackText(item.id), done.text);
    assert.equal(f.assistant.playbackText(item.id, passage), undefined);
    assert.equal(f.assistant.playbackText(item.id, passage, item.dialogue!.version), undefined);
    const count = f.phrases.length;
    const next = "请单独念刚才那段。";
    f.enqueue(tool("recall_conversation", { id: item.id, quote: passage }));
    await f.hear(next);
    const replay = f.last("output.transcript.done");
    f.ack(replay);
    assert.equal(replay.text, "我当时说的是「" + passage + "」。");
    assert.ok(f.phrases.slice(count).join("").includes(passage));
    assert.equal(f.item(replay.itemId)?.dialogue?.quotationOf, item.id);
    assert.ok(f.draft()?.held);
    await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
    assert.deepEqual(f.sends, []);
  });

for (const outcome of ["heard", "interrupted", "source only"] as const)
  test("live advice follows the verified source and is retractable independently · " + outcome, async t => {
    const f = await playback(t);
    const message = "先保留第一版。";
    const advice = "已发，对方说马上处理。";
    const question = "看看档案的最新原话，建议我怎么回？";
    if (outcome !== "source only") await f.schedule(message, { work: { ref: f.agent.key, message } });
    f.enqueue(tool("review_projects", { ref: f.agent.key }),
      tool("recommend", { source: 1, excerpt: "已核对两个版本", advice }));
    if (outcome !== "source only")
      f.enqueue(tool("read_execution", { target: f.draft()!.id, subject: "档案" }));
    f.enqueue(showSuggestion);
    await f.hear(question + (outcome === "source only" ? "" : "再核对发了没有。"));
    const done = f.last("output.transcript.done");
    assert.equal(f.item(done.itemId), undefined);
    assert.ok(f.phrases.length > 1);
    assert.ok(done.text.endsWith("我的建议是，" + advice));
    assert.ok(f.phrases.join("").includes("我的建议是，" + advice));
    if (outcome !== "source only") {
      assert.match(done.text, /尚未发送.*没有可核实的同轮回信/);
      assert.ok(f.phrases.join("").includes("尚未发送"));
    }
    f.ack({ ...done, run_id: "stale" });
    assert.equal(f.item(done.itemId), undefined);
    if (outcome === "interrupted") {
      f.ack(f.frames.find(frame => frame.action === "response.audio.context")!.data, "playback.chunk.completed");
      f.start();
    }
    f.ack(done);
    const item = f.item(done.itemId)!;
    assert.deepEqual(f.sends, []);
    if (outcome === "interrupted") {
      assert.ok(item.text.endsWith("…"));
      assert.ok(!item.dialogue && !item.sources && !JSON.stringify(item).includes(advice));
      return;
    }
    assert.equal(item.text, done.text);
    assert.equal(item.sources?.[0]?.event, "r");
    const parts = assistantReplyParts(item)!;
    assert.ok(!parts.separate && !parts.records.includes(advice));
    assert.equal(parts.passage, "我的建议是，" + advice);
    if (outcome === "heard") assert.match(parts.records, /尚未发送.*没有可核实的同轮回信/);
    assert.equal(f.assistant.playbackText(item.id), done.text);
    if (outcome === "source only") return;
    const follow = "单独念一下刚才的建议。";
    const first = f.requests.length;
    f.enqueue(tool("recall_conversation", { id: item.id, quote: advice }));
    const spoken = f.phrases.length;
    await f.hear(follow);
    assert.equal(f.requests.length, first + 1);
    assert.ok(JSON.stringify(f.requests[first]!.messages).includes(advice));
    const next = f.last("output.transcript.done");
    f.ack(next);
    assert.equal(next.text, "我当时写的建议是「" + advice + "」。");
    assert.ok(f.phrases.slice(spoken).join("").includes(advice));
    assert.equal(f.item(next.itemId)?.dialogue?.quotationOf, item.id);
    f.assistant.excludeReply(viewer.id, { id: next.itemId, version: item.dialogue!.version });
    assert.equal(f.assistant.playbackText(item.id), parts.records);
    assert.equal(f.assistant.playbackText(item.id, advice, item.dialogue!.version), undefined);
    assert.equal(f.assistant.playbackText(next.itemId), undefined);
    assert.deepEqual(f.sends, []);
  });

test("the voice adapter does not reinterpret mood or spacing inside an attributed original reply", async t => {
  const f = await playback(t);
  const source = f.events.at(-1)!;
  assert.equal(source.kind, "assistant_message");
  source.text = "请保留  [mood:tease]  这段原文。\n这里是下一段。";
  f.enqueue(tool("review_projects", { ref: f.agent.key }), finish());
  await f.hear("她刚才回了什么？");
  const done = f.last("output.transcript.done");
  f.ack(done);
  assert.ok(done.text.includes(source.text), done.text);
  assert.ok(f.phrases.some(s => s.includes("[mood:tease]")));
  const item = f.item(done.itemId)!;
  assert.equal(item.text, done.text);
  assert.equal(item.sources?.[0]?.event, source.id);
  assert.equal(item.replyOrigin, "records");
  assert.deepEqual(f.sends, []);
});

test("barge-in keeps only an interrupted prefix despite stale or duplicate chunk receipts", async t => {
  const f = await playback(t);
  f.enqueue(response(idea));
  await f.hear(about);
  const done = f.last("output.transcript.done");
  const chunk = f.frames.find(frame => frame.action === "response.audio.context")!.data;
  assert.ok(f.audio.length >= 2);
  for (const ack of [chunk, chunk, { ...chunk, chunk_id: "older-0" }]) f.ack(ack, "playback.chunk.completed");
  f.start();
  f.ack(done);
  const item = f.item(done.itemId)!;
  assert.ok(item.text.endsWith("…") && !item.text.includes(names[1]!), item.text);
  assert.ok(done.text.startsWith(item.text.slice(0, -1)));
  assert.equal(item.dialogue, undefined);
  assert.equal(item.replyOrigin, undefined);
});

test("a partial transcript that happens to equal the whole line cannot become an original", async t => {
  const f = await playback(t);
  const question = "叹口气吧。";
  f.enqueue(response("嗯…"));
  await f.hear(question);
  const done = f.last("output.transcript.done");
  f.start();
  f.ack(done);
  const item = f.item(done.itemId)!;
  assert.equal(item.text, "嗯…");
  assert.equal(item.dialogue, undefined);
  assert.equal(item.replyOrigin, undefined);
});

test("an expired playback without a phone receipt cannot be acknowledged later", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await playback(t);
  f.enqueue(response(idea));
  await f.hear(about);
  const done = f.last("output.transcript.done");
  t.mock.timers.tick(2000);
  f.ack(done);
  assert.equal(f.item(done.itemId), undefined);
  assert.deepEqual(f.sends, []);
});

for (const missing of [1, 2])
  test("empty synthesis for clause " + missing + " cannot publish a complete transcript", async t => {
    const f = await playback(t, missing);
    f.enqueue(response(idea));
    await f.hear(about);
    assert.equal(f.audio.length, missing - 1);
    assert.ok(f.frames.some(frame => frame.action === "error"));
    assert.ok(!f.frames.some(frame => ["response.ended", "output.transcript.done"].includes(frame.action)));
    const items = f.assistant.state().items.filter(i => i.role === "assistant" && i.via === "voice");
    assert.ok(items.every(item => !item.dialogue && item.text.endsWith("…")));
    assert.deepEqual(f.sends, []);
  });

for (const when of ["synthesizing", "playing"])
  test("withdrawing the original stops the outstanding quote while " + when, async t => {
    const f = await playback(t);
    f.enqueue(response(idea));
    const original = await f.send(about);
    const release = when === "synthesizing" ? f.hold() : undefined;
    f.enqueue(tool("recall_conversation", { id: original.id, index: 2 }));
    await f.hear("你刚才说的第二个呢？");
    assert.ok(f.phrases.join("").includes(names[1]!));
    const sent = f.audio.length;
    f.assistant.excludeReply(viewer.id, { id: original.id, version: original.dialogue!.version });
    release?.();
    await setImmediate();
    const stopped = f.last("response.audio.stop");
    f.ack(stopped);
    assert.equal(f.audio.length, sent);
    assert.ok(!f.assistant.state().items.some(i => i.role === "assistant" && i.via === "voice"));
    assert.equal(f.assistant.playbackText(original.id), undefined);
    assert.deepEqual(f.sends, []);
  });
