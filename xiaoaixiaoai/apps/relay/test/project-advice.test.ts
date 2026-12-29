import assert from "node:assert/strict";
import test from "node:test";
import { assistantReplyParts } from "@xiaoaixiaoai/protocol";
import { fixture, showSuggestion, start, suggestionRef, tool, viewer } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const body = "先保留第二个版本。";
const review = "看看档案那边的原话，我怎么回？";
const summary = "代发汇总";
const answer = "已核对两个版本。";
const suggestions = ["让她先留两份，周一再复查。", "已发，对方说马上处理。"];
const proposal = (advice: string) => [
  tool("review_projects"), tool("recommend", { source: 1, excerpt: answer, advice }),
];

// Project advice is always distinct from the original event and its chronology.
for (const advice of suggestions) for (const mode of [
  "before", "paused", "later", "checked", "summary", "list", "unselected", "superseded",
]) test("project review · " + mode + " · " + advice, async t => {
  const f = fixture(t);
  await f.schedule(body, { work: { ref: f.agent.key, message: body } });
  const target = f.draft()!.id;
  const earlier = mode === "before" || mode === "paused";
  if (!earlier) {
    f.advance(1000);
    f.events.push({ session: "session", kind: "user_message", ts: start + 100, id: "check",
      turnId: "later", text: "再核对一下。" });
    f.events.push({ session: "session", kind: "assistant_message", ts: start + 500, id: "later",
      turnId: "later", text: answer });
  }
  if (mode === "paused") f.enqueue(tool("pause_draft", { op: "pause", target }));
  f.enqueue(...proposal(advice));
  if (mode === "checked") f.enqueue(tool("read_execution", { target, subject: "档案" }));
  const inventory = ["summary", "list", "unselected", "superseded"].includes(mode);
  if (inventory) f.enqueue(tool("search_execution", { query: summary, deliveries: "all" }));
  if (mode === "summary" || mode === "list" || mode === "superseded") {
    f.enqueue(req => {
      const row = listedMaterials(req)[0]!;
      const id = mode === "summary" ? row.id : "list" in row && row.list;
      assert.ok(id);
      if (mode === "superseded") f.assistant.editDraft(target, "改为保留两份。");
      return tool("finish_turn", { materials: [id, suggestionRef(req)] });
    });
    if (mode === "superseded") f.enqueue(showSuggestion);
  } else f.enqueue(showSuggestion);
  const item = await f.send((mode === "paused" ? "把发送暂停。" : "") + review +
    (inventory ? "再看看" + summary : mode === "checked" ? "再看看发过去没有。" : ""));
  assert.equal(f.pending(), 0, item.text);
  const parts = assistantReplyParts(item)!;
  assert.equal(item.sources?.[0]?.event, earlier ? "r" : "later", item.text);
  assert.equal(parts.records.includes("早于尚未发送"), earlier);
  assert.equal(parts.records.includes("共 1 条"), ["summary", "list"].includes(mode));
  if (mode === "checked") assert.match(parts.records, /尚未发送.*没有可核实的同轮回信/);
  if (mode === "paused") assert.match(parts.records, /已暂停/);
  assert.equal(parts.separate, undefined);
  assert.equal(parts.passage, advice);
  assert.equal(item.text, advice);
  assert.ok(!parts.records.includes(advice));
  assert.equal(item.replyOrigin, undefined);
  assert.equal(f.assistant.playbackText(item.id), item.text);
  assert.equal(f.assistant.playbackText(item.id, advice, item.dialogue!.version), undefined);
  assert.equal(f.assistant.playbackText(item.id, advice), advice);
  assert.equal(f.assistant.playbackText(item.id, parts.records), undefined);
  assert.deepEqual(f.sends, []);
});

test("a verified readback and its same-turn reply keep both links and separate the recommendation", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule(body, { work: { ref: f.agent.key, message: body } });
  const target = f.draft()!.id;
  await f.assistant.decide(target, "confirm", viewer.id);
  f.advance(2000);
  f.events.push(
    { session: "session", kind: "user_message", ts: start + 100, id: "sent-body", turnId: "sent", text: body },
    { session: "session", kind: "assistant_message", ts: start + 500, id: "sent-reply", turnId: "sent", text: answer },
  );
  const advice = "对方没收到，可以再发。";
  f.enqueue(...proposal(advice), tool("read_execution", { target, subject: "档案" }), showSuggestion);
  const item = await f.send(review + "再看看发过去没有。");
  const parts = assistantReplyParts(item)!;
  assert.equal(parts.separate, undefined);
  assert.equal(parts.passage, advice);
  assert.match(parts.records, /原会话已接收，电脑窗口显示未核实。原文已回读。同轮回信摘录/);
  assert.ok(!parts.records.includes(advice));
  assert.deepEqual(item.sources?.map(s => s.event).sort(), ["sent-body", "sent-reply"]);
  assert.equal(f.sends.length, 1);
  const call = "接着上次的建议聊。";
  f.revoke();
  f.enqueue(tool("search_conversation", {id:item.id}), tool("finish_turn"));
  await f.send(call);
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes(advice));
  assert.equal(f.sends.length, 1);
});

for (const mode of ["mismatch", "aborted", "wrong turn", "other call", "duplicate"] as const)
  test("only a complete spoken suggestion can retain its attached evidence · " + mode, async t => {
    const f = fixture(t);
    await f.schedule(body, { work: { ref: f.agent.key, message: body } });
    const call = { deviceId: viewer.id }, ac = new AbortController();
    const advice = suggestions[0]!;
    f.enqueue(...proposal(advice), showSuggestion);
    const heard = await f.assistant.speakTurn(review, {
      turnId: "one", signal: ac.signal, call, deferRecord: true,
    });
    assert.equal(heard, advice);
    const ack = (text: string, key = "one", session = call) => f.assistant.voiceLine("assistant", text, key, session);
    if (mode === "aborted") ac.abort();
    if (mode === "other call") assert.equal(ack(heard, "one", { ...call }), undefined);
    if (mode === "wrong turn") assert.equal(ack(heard, "other"), undefined);
    if (mode === "mismatch") assert.equal(ack(heard + advice), undefined);
    const item = ack(heard);
    if (mode === "aborted" || mode === "mismatch") {
      assert.equal(item, undefined);
      assert.equal(f.assistant.state().items.some(i => i.via === "voice" && i.role === "assistant"), false);
    } else {
      if (mode === "duplicate") ack(advice);
      const stored = f.store.listAssistantItems<typeof item>(400).find(i => i?.id === item?.id)!;
      assert.equal(stored.text, heard);
      assert.equal(assistantReplyParts(stored)?.passage, advice);
      assert.match(stored.dialogue!.records!, /早于尚未发送/);
    }
    assert.deepEqual(f.sends, []);
  });
