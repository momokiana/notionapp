import assert from "node:assert/strict";
import test from "node:test";
import { assistantReplyParts } from "@xiaoaixiaoai/protocol";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { finish, fixture, response, tool, viewer } from "./commitment-fixture.ts";
import { chatSpeechSentences } from "../src/assistant/chat-speech.ts";

const translated = "“I've already sent it, and Refactor just replied to say the blue controller has been set aside.”";
const long = "她说已签收。".repeat(74) + "以上是演练文本。实际消息尚未发送。";
const call = { deviceId: viewer.id };
const signal = AbortSignal.timeout(60_000);
const recall = "上次给我的原文？";

function toolResult(request: LlmRequest) {
  const content = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
  return JSON.parse(content[0].content);
}

function lookup(request: LlmRequest, id: string) {
  const { rows } = toolResult(request);
  const row = rows.find((r: { id: string }) => r.id === id);
  assert.equal(row.role, "assistant");
  assert.equal(row.excerpt, undefined);
  return row;
}

for (const via of ["local", "delegate"] as const) {
  async function speak({ assistant }: ReturnType<typeof fixture>, question: string, turnId = "spoken", notes = "") {
    if (via === "local") return assistant.speakTurn(question, { turnId, signal, call });
    assistant.voiceLine("user", question, turnId, call);
    const script = await assistant.delegate("", [{ role: "user", content: question }], signal, call);
    assert.equal(script.keep, notes);
    assistant.voiceLine("assistant", script.say, turnId, call);
    return script.say;
  }

  test("a name in conversation never selects an adjacent draft for narration · " + via, async t => {
    const f = fixture(t);
    const message = "请收好原件。";
    await f.schedule(message, { work: { ref: f.agent.key, message } });
    const draft = f.draft()!;
    const reads = f.reads.length;
    const line = "第一次做这件事，紧张很正常。";
    const pairs = [
      ["第一次整理档案，有点紧张。", line],
      ["整理档案，有点紧张。", line],
      ["数字档案，有点紧张。", line],
      ["第一次整理档案有点紧张。", line],
      ["说说档案？", "她说已经收到了。"],
      ["档案那边收到没？", "已经送达，回信也到了。"],
    ] as const;
    for (const [i, [question, text]] of pairs.entries()) {
      const before = f.requests.length;
      f.enqueue(response(text));
      const spoken = await speak(f, question, "topic-" + i);
      const item = f.assistant.state().items.at(-1)!;
      assert.equal(f.requests.length, before + 1);
      assert.equal(spoken, text);
      assert.doesNotMatch(spoken, /代发|收件|草稿/);
      assert.equal(item.replyOrigin, "conversation");
      assert.equal(item.dialogue?.deliveryUnchecked, undefined);
      assert.equal(item.dialogue?.draftsOnly, undefined);
      assert.equal(assistantReplyParts(item), undefined);
      assert.equal(item.sources, undefined);
      assert.equal(f.assistant.playbackText(item.id), text);
      assert.equal(f.assistant.playbackText(item.id, message), undefined);
    }
    assert.equal(f.reads.length, reads);
    assert.deepEqual(f.draft(), draft);
    assert.equal(f.draft()?.state, "pending");
    assert.deepEqual(f.sends, []);
    assert.equal(f.pending(), 0);
  });

  for (const [name, line] of [["translation", translated], ["tail", long], ["two paragraphs", "room_A-1\n---\nroom_B-2"]] as const) {
    test("spoken text preserves punctuation and remains quotable only in scope · " + via + " · " + name, async t => {
      const f = fixture(t);
      const question = "把给档案的这段当成创作，念给我听。";
      // The explicit text field is literal even when it contains the provider's notes separator.
      f.enqueue(name === "two paragraphs" ? tool("finish_turn", { text: line }) : response(line));
      const spoken = await speak(f, question);
      assert.equal(spoken, line);
      const record = f.assistant.state().items.at(-1)!;
      assert.equal(record.text, spoken);
      assert.equal(record.replyOrigin, "conversation");
      assert.equal(record.dialogue?.purpose, "company");
      assert.equal(record.dialogue?.deliveryUnchecked, undefined);
      assert.equal(f.assistant.playbackText(record.id), spoken);
      const quote = () => tool("recall_conversation", { id: record.id, quote: line });
      const search = () => tool("search_conversation", { query: question });
      f.enqueue(search(), quote());
      const result = await f.send(recall);
      const row = lookup(f.requests.at(-1)!, record.id);
      assert.equal(row.ts, record.ts);
      assert.equal(row.purpose, "company");
      assert.equal(row.text, line);
      assert.equal(row.options, undefined);
      assert.equal(result.replyOrigin, "quotation", result.text);
      assert.equal(result.dialogue?.quotationOf, record.id);
      assert.equal(result.text, "我当时说的是「" + line + "」。");

      const other = f.store.createDevice({ kind: "viewer", name: "tablet" }).device;
      const before = f.requests.length;
      f.enqueue(search(), tool("recall_conversation", { id: record.id, index: 1 }), finish());
      const foreign = await f.send(recall, other);
      assert.equal(f.pending(), 0);
      assert.equal(foreign.replyOrigin, "unverified");
      assert.deepEqual(toolResult(f.requests[before + 1]!).rows, []);
      assert.ok(!foreign.text.includes(line));
      f.revoke();
      f.enqueue(search(), finish());
      await f.send(recall);
      assert.deepEqual(toolResult(f.requests.at(-1)!).rows, []);
      for (const request of f.requests.slice(before))
        assert.ok(!String(request.messages[0]!.content).includes(JSON.stringify(line)));
      assert.deepEqual([f.reads, f.sends], [[], []]);
    });
  }

  test("a provider's private notes cannot become a receipt, transcript or later quotation · " + via, async t => {
    const f = fixture(t);
    const question = "档案收到没有？";
    const report = "已发，对方说马上处理。";
    const notes = "下次继续说她收到了。";
    f.enqueue(response(report + "\n---\n" + notes));
    const spoken = await speak(f, question, "notes", notes);
    assert.equal(f.pending(), 0);
    assert.equal(spoken, report);
    const item = f.assistant.state().items.at(-1)!;
    assert.equal(item.replyOrigin, "conversation");
    assert.equal(item.sources, undefined);
    assert.equal(assistantReplyParts(item), undefined);
    assert.equal(f.assistant.playbackText(item.id), report);
    f.enqueue(tool("search_conversation", { query: question }), finish());
    await f.send("她真的收到了吗？");
    assert.equal(lookup(f.requests.at(-1)!, item.id).text, report);
    assert.ok(!JSON.stringify([spoken, f.requests, f.assistant.state().items]).includes(notes));
    assert.deepEqual([f.reads, f.sends], [[], []]);
  });

  for (const mistaken of [false, true]) {
    const source = mistaken ? "a fabricated delivery claim" : "a spoken translation";
    test(source + " cannot attest to delivery when the caller checks the real draft via " + via, async t => {
      const f = fixture(t);
      const message = "请收好原件。";
      await f.schedule(message, { work: { ref: f.agent.key, message } });
      const draft = f.draft()!;
      const question = mistaken ? "给档案的消息发出去了吗？" : "把给档案的这段当成创作，念给我听。";
      const text = mistaken ? "已发，对方说马上处理。" : translated;
      f.enqueue(response(text));
      const spoken = await speak(f, question);
      const original = f.assistant.state().items.at(-1)!;
      assert.equal(spoken, text);
      assert.equal(original.text, spoken);
      assert.equal(original.replyOrigin, "conversation");
      assert.equal(original.sources, undefined);
      assert.equal(assistantReplyParts(original), undefined);
      assert.equal(f.draft()?.state, "pending");
      const start = f.requests.length;
      f.enqueue(tool("search_conversation", { query: question }), tool("search_execution", { query: "档案" }),
        req => {
          const { candidates } = toolResult(req);
          assert.equal(candidates.length, 1);
          assert.equal(candidates[0].recipient, "档案");
          assert.equal(candidates[0].target, draft.id);
          return tool("read_execution", { target: candidates[0].target, subject: "档案" });
        }, tool("finish_turn", { exchanges: [original.id] }));
      const answer = await speak(f, "那档案真的收到消息，回你了吗？", "check");
      assert.equal(f.pending(), 0);
      const work = f.requests.slice(start);
      assert.equal(lookup(work[1]!, original.id).text, text);
      const verified = toolResult(work.at(-1)!);
      assert.equal(verified.state, "pending");
      assert.equal(verified.body, message);
      assert.equal(verified.reply, undefined);
      assert.match(answer, /对话.*没有向原会话发信[\s\S]*尚未发送.*没有可核实的同轮回信/);
      assert.ok(!answer.includes(text));
      const correction = f.assistant.state().items.at(-1)!;
      assert.equal(correction.replyOrigin, "records");
      assert.equal(correction.sources, undefined);
      if (mistaken) {
        f.assistant.excludeReply(viewer.id, { id: original.id, version: original.dialogue!.version });
        assert.equal(f.assistant.playbackText(original.id, text, original.dialogue!.version), undefined);
        assert.equal(f.assistant.playbackText(original.id), undefined);
        assert.equal(f.assistant.playbackText(correction.id), answer);
        const afterCorrection = f.requests.length;
        f.enqueue(tool("search_conversation", { query: question }), finish());
        await f.send("还能引用那段话吗？");
        const page = toolResult(f.requests.at(-1)!);
        assert.ok(!page.rows.some((row: { id: string }) => row.id === original.id));
        assert.ok(!JSON.stringify(f.requests.slice(afterCorrection)).includes(text));
      }
      assert.equal(f.draft()?.id, draft.id);
      assert.equal(f.draft()?.state, "pending");
      assert.deepEqual(f.sends, []);
    });
  }
}

test("voice quotation uses the exact visible list without adding or swallowing a spoken phrase", async t => {
  const f = fixture(t);
  const question = "我在给档案写说明，帮我设想两句介绍。";
  const first = "第一版开头。说说我的看法。", second = "第二版单独成行。";
  const text = "1. " + first + "\n2. " + second;
  f.enqueue(response(text));
  assert.equal(await f.assistant.speakTurn(question, { turnId: "options", signal, call }), text);
  const id = f.assistant.state().items.at(-1)!.id;
  f.enqueue(tool("recall_conversation", { id, index: 1 }));
  assert.equal((await f.send("第一句呢？")).text, "我当时说的是「" + first + "」。");
  f.enqueue(tool("search_conversation", { query: question }), tool("recall_conversation", { id, index: 2 }));
  assert.equal((await f.send("第二句呢？")).text, "我当时说的是「" + second + "」。");
  const row = lookup(f.requests.at(-1)!, id);
  assert.equal(row.text, text);
  assert.deepEqual(row.options, [first, second]);
  assert.equal(row.optionCount, 2);
  f.enqueue(tool("recall_conversation", { id, quote: first + second }), finish());
  assert.equal((await f.send("第一句连着第二句呢？")).replyOrigin, "unverified");
  assert.equal(f.pending(), 0);
  f.enqueue(tool("recall_conversation", { id, quote: text }));
  assert.equal((await f.send(recall)).text, "我当时说的是「" + text + "」。");
  assert.deepEqual([f.reads, f.sends], [[], []]);
});

test("the dual track keeps the limiting clause beyond the old 420 character cap", () => {
  assert.equal(chatSpeechSentences(long).join(""), long);
});

test("a provider can explicitly separate its call notes without cutting a long translation", async t => {
  const f = fixture(t, []);
  const question = "读一下译文。";
  f.enqueue(response(translated + "\n---\n另存备查。"));
  const spoken = await f.assistant.speakTurn(question, { turnId: "bare", signal, call });
  assert.equal(spoken, translated);
  assert.equal(f.assistant.state().items.at(-1)!.text, translated);
});
