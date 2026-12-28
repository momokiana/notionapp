import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { ConversationContext, isConversationReference } from "../src/assistant/conversation-context.ts";
import { quoteStart } from "../src/assistant/conversation-choices.ts";
import { ChoiceRequired } from "../src/assistant/tool-choice.ts";
import { response, commit, draftResponse, finish, fixture, isDraftWriter, plan, tool, viewer } from "./commitment-fixture.ts";

const phrase = "碧簪渡";
const answer = "如果用碧簪渡，可以和另一个名字对照。\n1. 铃花津\n2. 碧簪渡";
const ask = "请想两个地名，给一行说明。";

test("an ambiguous quote is an observation, then a grounded selection can be used in a draft", async t => {
  const f = fixture(t);
  f.enqueue(response(answer));
  const orig = await f.send(ask);
  const id = orig.id;
  const ref = { id, quote: phrase };
  f.enqueue(tool("search_conversation", { id }), tool("recall_conversation", ref),
    tool("recall_conversation", { ...ref, occurrence: 2 }));
  const selection = await f.send("复述第二项。");
  const last = f.requests.at(-1)!.messages.at(-1)!.content;
  const result = Array.isArray(last) && last.find(block => block.type === "tool_result");
  assert.ok(result && result.is_error);
  const issue = JSON.parse(result.content);
  assert.equal(issue.code, "conversation_occurrence_required");
  assert.deepEqual(issue.candidates, [{ occurrence: 1 }, { occurrence: 2, index: 2 }]);
  assert.ok(!result.content.includes(phrase));
  assert.equal(selection.dialogue?.quotationOf, id);
  const instruction = "照刚才复述的名字给档案拟一稿，让她慢慢念。";
  const next = f.requests.length;
  f.enqueue(plan({ work: { ref: f.agent.key, instruction, reference: { id: selection.id, index: 1 } } }),
    commit(), draftResponse("请慢慢念一下“碧簪渡”。"), finish());
  await f.send(instruction);
  const rows = JSON.parse(String(f.requests[next]!.messages[0]!.content).split("\n")[1]!).rows;
  assert.equal(rows.at(-1).originalIndex, 2);
  assert.equal(rows.at(-1).optionCount, 1);
  const writer = JSON.stringify(f.requests.find(isDraftWriter)?.messages);
  assert.ok(writer.includes(phrase) && !writer.includes("铃花津"));
  const source = f.assistant.state(viewer.id).draftSuggestions?.[0]?.source;
  assert.equal(source?.replyId, id);
  assert.equal(source?.option, 2);
  assert.equal(source?.start, answer.lastIndexOf(phrase));
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
  assert.equal(f.pending(), 0);
});

test("draft preflight can retry the same ambiguous words without ever staging the wrong source", async t => {
  const f = fixture(t);
  f.enqueue(response(answer));
  const { id } = await f.send(ask);
  const instruction = "请按说到的第二项给档案拟一下名字的介绍。";
  const propose = (extra: object) => plan({ work: { ref: f.agent.key, instruction,
    reference: { id, quote: phrase, ...extra } } });
  let ambiguous = false;
  f.enqueue(tool("search_conversation", { id }), propose({}), request => {
    const content = request.messages.at(-1)!.content;
    const observation = Array.isArray(content) && content.find(x => x.type === "tool_result");
    ambiguous = !!observation && !!observation.is_error &&
      JSON.parse(observation.content).code === "conversation_occurrence_required" && !f.draft();
    return propose({ occurrence: 2 });
  }, commit(), draftResponse("那个名字叫碧簪渡。"), finish());
  await f.send(instruction);
  assert.ok(ambiguous);
  assert.equal(f.requests.filter(isDraftWriter).length, 1);
  assert.equal(f.draft()?.state, "pending");
  const source = f.assistant.state(viewer.id).draftSuggestions?.[0]?.source;
  assert.equal(source?.start, answer.lastIndexOf(phrase));
  assert.equal(source?.option, 2);
  assert.deepEqual(f.sends, []);
});

test("only quote may specify occurrence, including overlaps, with no implicit first choice or partial-page inference", () => {
  const ref = { id: "a", quote: "日日" };
  for (const occurrence of [null, false, "1", 1.1, 0, -1, Infinity, 4001])
    assert.ok(!isConversationReference({ ...ref, occurrence }));
  for (const extra of [{ index: 2 }, { originalIndex: 2 }, { start: 1 }])
    assert.ok(!isConversationReference({ ...ref, occurrence: 2, ...extra }));
  assert.ok(!isConversationReference({ id: ref.id, index: 2, occurrence: 2 }));
  assert.ok(isConversationReference({ ...ref, occurrence: 2 }));
  const repeated = "日日日";
  assert.throws(() => quoteStart(repeated, [repeated], ref.quote), ChoiceRequired);
  assert.throws(() => quoteStart(repeated, [repeated], ref.quote, 3), ChoiceRequired);
  assert.throws(() => quoteStart(repeated, [ref.quote], ref.quote, 2), /search_conversation/);
  assert.equal(quoteStart(repeated, [repeated], ref.quote, 2), 1);
});

function archive(t: TestContext, body = answer, restricted = false) {
  const { store } = fixture(t);
  const entries: AssistantItem[] = [];
  const scope = { actor: viewer.id, versions: new Map([["agent", 3]]), memory: true };
  const open = () => new ConversationContext({ store, items: () => entries, scope: () => scope });
  const add = (role: AssistantItem["role"], text: string, extra: Partial<AssistantItem> = {}) => {
    const item = { id: "m" + entries.length, ts: entries.length, role, text, ...extra };
    entries.push(item);
    return item;
  };
  const question = add("user", ask);
  const original = add("assistant", body, {
    replyOrigin: "conversation", dialogue: { deviceId: viewer.id, version: "v", purpose: "creation" },
  });
  open().remember(viewer.id, question, original);
  if (restricted) {
    const key = "assistantConversationIndex";
    store.putSetting(key, store.getSetting<object[]>(key)!.map(row => ({ ...row, onDemand: true })));
  }
  const history = open();
  const select = (ref: Record<string, unknown>, word: string) => {
    const q = add("user", word);
    history.messagesFromThread(viewer.id, q);
    const recalled = history.recall(viewer.id, q, ref);
    const a = add("assistant", recalled.text, { replyOrigin: "quotation", dialogue: recalled.citation });
    history.remember(viewer.id, q, a, recalled);
    return a;
  };
  return { original, add, scope, open, select };
}

test("a newly retrieved quotation points back to an exact earlier original after reopen, never to a sibling or a corrected passage", t => {
  const f = archive(t, "1. " + phrase + "\n2. " + phrase);
  const id = f.original.id;
  const sibling = f.select({ id, index: 1 }, "头一个");
  const second = f.select({ id, quote: phrase, occurrence: 2 }, "另一个");
  const sub = f.select({ id: second.id, quote: "碧簪" }, "刚才那个的开头");
  const current = f.add("user", "从刚才引用的原作中再选一下。");
  const history = f.open();
  const lookup = (input: object) => JSON.parse(history.search(viewer.id, current, { ...input })).rows;
  assert.throws(() => lookup({ id }));
  const rows = lookup({ role: "assistant", limit: 2 });
  assert.deepEqual(rows.map((row: {originalIndex?: number}) => row.originalIndex), [2, undefined]);
  assert.deepEqual(lookup({ id: sub.id }).map((row: AssistantItem) => row.text), ["碧簪"]);
  assert.throws(() => lookup({ id: sibling.id }));
  assert.throws(() => lookup({ id, query: phrase }));
  assert.deepEqual(lookup({ id }).map((row: AssistantItem) => row.text), [f.original.text]);
  const source = (id: string) => history.reference(viewer.id, current, { id, index: 1 }).reference();
  assert.equal(source(second.id)?.option, 2);
  assert.equal(source(sub.id)?.option, undefined);
  assert.equal(source(sub.id)?.start, f.original.text.lastIndexOf(phrase));
  assert.throws(() => history.reference(viewer.id, current, { id: second.id, index: 2 }));
  const selected = history.reference(viewer.id, current, { id, quote: phrase, occurrence: 1 });
  assert.equal(selected.reference()?.option, 1);
  f.original.dialogue!.excluded = true;
  assert.throws(() => lookup({ id }));
  assert.throws(() => lookup({ id: sub.id }));
  assert.equal(selected.reference(), undefined);
});

test("targeted reads respect restricted speech and a new grant cannot revive a pointer", t => {
  const f = archive(t, answer, true);
  const id = f.original.id;
  const selection = f.select({ id, quote: phrase, occurrence: 2 }, "读一下最后一处");
  const history = f.open();
  const current = f.add("user", "再看原文");
  const find = (id: string) => JSON.parse(history.search(viewer.id, current, { id })).rows[0];
  history.messagesFromThread(viewer.id, current);
  for (const key of [id, selection.id]) {
    const row = find(key);
    assert.equal(row.use, "recall");
    assert.ok(row.text.includes(phrase));
    assert.throws(() => history.reference(viewer.id, current, { id: key, index: 1 }));
  }
  const seen = history.messagesFromThread(viewer.id, current);
  assert.ok(JSON.stringify(seen).includes(phrase));
  f.scope.versions.set("agent", 5);
  assert.throws(() => find(id));
  assert.throws(() => history.recall(viewer.id, current, { id, quote: phrase }), /已变化/);
  assert.ok(!JSON.stringify(history.messagesFromThread(viewer.id, current)).includes(phrase));
});
