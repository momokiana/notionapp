import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { ConversationContext } from "../src/assistant/conversation-context.ts";
import { presentationRanges } from "../src/assistant/conversation-choices.ts";
import { fixture, viewer, tool, response, plan, commit, draftResponse, isDraftWriter, finish } from "./commitment-fixture.ts";

const intro = "给我想三个江南地名";
const numbered = "1. 白鹭洲\n2. 竹影滩\n3. 青芦渡口";
const instruction = "用你想的第二个地名给档案拟一稿，等我点头。";
const pulse = "这个地方改名为竹影滩怎么样？";
const utterances = [
  ["numbered", numbered],
  ["bullets", "- 白鹭洲\n- 竹影滩\n- 青芦渡口"],
  ["full-width", "1、白鹭洲\n2、竹影滩\n3、青芦渡口"],
  ["with preface", "我会选这三个。\n" + numbered],
  ["indented", " 1. 白鹭洲\n  2. 竹影滩\n  3. 青芦渡口".trim()],
] as const;

for (const [title, expected] of utterances) for (const via of ["text", "voice"]) {
  test("the presented second choice survives quotation, writing and correction · " + via + " · " + title, async t => {
    const f = fixture(t);
    f.enqueue(response(expected));
    if (via === "voice") {
      const said = await f.assistant.speakTurn(intro, { turnId: "intro", signal: new AbortController().signal,
        call: { deviceId: viewer.id } });
      assert.equal(said, expected);
    } else await f.send(intro);
    const reply = f.assistant.state().items.at(-1)!;
    assert.equal(reply.text, expected);
    const which = "第二个是什么？";
    f.enqueue(tool("recall_conversation", { id: reply.id, index: 2 }));
    const selection = await f.send(which);
    assert.equal(selection.text, "我当时说的是「竹影滩」。");
    f.enqueue(plan({ work: { ref: f.agent.key, instruction, reference: { id: selection.id, index: 1 } } }),
      commit(), draftResponse(pulse), finish());
    await f.send(instruction);
    const writer = String(f.requests.find(isDraftWriter)?.messages[0]?.content);
    assert.ok(writer.includes("竹影滩") && !writer.includes("青芦渡口") && !writer.includes("白鹭洲"));
    const source = f.assistant.state(viewer.id).draftSuggestions?.[0]?.source;
    assert.equal(source?.option, 2);
    assert.equal(source?.replyId, reply.id);
    assert.equal(source?.start, expected.indexOf("竹影滩"));
    assert.equal(source?.text, "竹影滩");
    const before = f.draft()!;
    assert.equal(before.state, "pending");
    f.assistant.excludeReply(viewer.id, { id: reply.id, version: reply.dialogue!.version });
    assert.notEqual(f.draft()?.state, "pending");
    assert.equal(f.sends.length, 0);
  });
}

test("old private offsets are ignored on startup; an untrusted set cannot expand proposal authority", t => {
  const { store } = fixture(t);
  const entries: AssistantItem[] = [
    { role: "user", id: "q", ts: 1, text: intro },
    { role: "assistant", id: "a", ts: 2, text: numbered, replyOrigin: "conversation",
      dialogue: { deviceId: viewer.id, purpose: "creation", version: "before" } },
    { role: "user", id: "next", ts: 3, text: instruction },
  ];
  const open = () => new ConversationContext({ store, items: () => entries,
    scope: () => ({ actor: viewer.id, versions: new Map(), memory: false }) });
  const next = entries[2]!, ref = { id: "a", index: 2 };
  open().remember(viewer.id, entries[0]!, entries[1]!);
  const key = "assistantConversationIndex";
  const original = store.getSetting<{options: number[][]}[]>(key)![0]!;
  const options = [original.options[0], original.options[2]];
  store.putSetting(key, [{ ...original, options }]);
  const reopened = open();
  reopened.messagesFromThread(viewer.id, next);
  assert.equal(reopened.reference(viewer.id, next, ref).quote, "竹影滩");
  assert.equal(reopened.reference(viewer.id, next, ref).reference()?.option, 2);
  store.putSetting(key, [{ ...original, options, proposals: true, onDemand: true }]);
  const restricted = open();
  restricted.messagesFromThread(viewer.id, next);
  assert.throws(() => restricted.reference(viewer.id, next, ref), /复述/);
});

test("ordinary prose has no hidden order; an exact quotation still works", async t => {
  const f = fixture(t);
  const text = "白鹭洲、竹影滩和青芦渡口都不错。";
  f.enqueue(response(text));
  const reply = await f.send(intro);
  f.enqueue(tool("recall_conversation", { id: reply.id, index: 2 }),
    tool("search_conversation", { query: intro }), tool("recall_conversation", { id: reply.id, quote: "竹影滩" }));
  assert.equal((await f.send("第二个是什么？")).text, "我当时说的是「竹影滩」。");
  assert.equal(f.pending(), 0);
});

test("line offsets cover the whole displayed choice or none; never infer missing numbers", () => {
  for (const text of ["1. 甲\n3. 乙", "1. 甲\n1. 乙", "- 甲\n中途的说明\n- 丙", "- 甲\n• 乙", "1.2\n2.5",
    "1. 甲\n2. 乙\n4. 丙", "1. 甲\n2. 乙\n1. 丁\n2. 戊", "甲\n乙", "1. 甲\n2.   "])
    assert.equal(presentationRanges(text), undefined, text);
  const list = "说明\r\n  1、海风  甲 \r\n\r\n2、竹影滩  \r\n另有附注";
  assert.deepEqual(presentationRanges(list)?.map(r => list.slice(...r)), ["海风  甲", "竹影滩"]);
  const repeated = "1. 1.5倍\n2. 1.5倍\n3. 2倍";
  assert.equal(presentationRanges(repeated)?.[1]?.[0], repeated.lastIndexOf("1.5倍"));
});
