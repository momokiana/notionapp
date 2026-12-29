import assert from "node:assert/strict";
import test from "node:test";
import { assistantReplyParts, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import { response, commit, finish, fixture, grant, plan, draftResponse, isDraftWriter, tool, viewer } from "./commitment-fixture.ts";

const first = "分两批导入";
const second = "先拆开读写，再对照两条路径";
const suggestions = "1. " + first + "\n2. " + second + "\n私下再聊预算。";
const instruction = "按你说的第二种给档案拟一稿";
const outgoing = "麻烦分别验证两条路径。";
type Fixture = ReturnType<typeof fixture>;

async function suggest(f: Fixture) {
  f.enqueue(response(suggestions));
  const reply = await f.send("提两个改造方案。");
  assert.equal(reply.text, suggestions);
  return reply;
}

async function draft(f: Fixture, id: string, selection: { index: number } | { quote: string } = { index: 2 }) {
  f.enqueue(plan({ work: { ref: f.agent.key, instruction, reference: { id, ...selection } } }),
    commit(), draftResponse(outgoing), finish());
  const result = await f.send(instruction);
  assert.equal(f.draft()?.state, "pending", result.text);
  return f.assistant.state().items.find(i => i.action?.id === f.draft()!.id)!;
}

const preview = (f: Fixture) => f.assistant.state(viewer.id).draftSuggestions?.[0];
const identity = (it: AssistantItem) => ({ itemId: it.id, actionId: it.action!.id, requestId: it.action!.delivery!.requestId });

test("only the originating viewer gets the selected passage; no shared card, stored index or delivery contains it", async t => {
  const f = fixture(t);
  const other = f.store.createDevice({ kind: "viewer", name: "tablet" }).device;
  const reply = await suggest(f);
  const card = await draft(f, reply.id);
  const source = {
    deviceId: viewer.id, replyId: reply.id, version: reply.dialogue!.version,
    text: second, option: 2, start: reply.text.indexOf(second),
    grantVersions: [{ agent: f.agent.key, version: card.action!.grantVersion }],
    expiresAt: card.action!.createdAt + ACTION_TTL_MS,
  };
  assert.deepEqual(preview(f), { ...identity(card), source });
  assert.deepEqual(f.assistant.state(other.id).draftSuggestions, [identity(card)]);
  assert.equal(f.assistant.state().draftSuggestions, undefined);
  assert.equal(f.assistant.state("unknown").draftSuggestions, undefined);
  const saved = f.store.listAssistantItems<AssistantItem>(400).find(i => i.id === card.id);
  assert.deepEqual(saved, JSON.parse(JSON.stringify(card)));
  const metadata = JSON.stringify([saved, f.store.getSetting("assistantCardOrigins"),
    f.store.getSetting("assistantConversationIndex")]);
  assert.ok(!metadata.includes(second) && !metadata.includes("draftSuggestions"));
  assert.equal(f.sends.length, 0);
  // A source preview cannot alter the shared-card confirmation policy.
  await f.assistant.decide(card.action!.id, "confirm", other.id);
  assert.deepEqual(f.sends.map(s => s.input), [outgoing]);
  assert.deepEqual(f.assistant.state(viewer.id).draftSuggestions, []);
});

test("selecting a nested quotation resolves its original, not the wrapper or another choice", async t => {
  const f = fixture(t);
  const root = await suggest(f);
  f.enqueue(tool("recall_conversation", { id: root.id, index: 2 }));
  const repeat = await f.send("刚刚的第二个是哪个？");
  assert.equal(repeat.dialogue?.quotationOf, root.id);
  await draft(f, repeat.id, { index: 1 });
  assert.equal(JSON.parse(String(f.requests.find(isDraftWriter)!.messages[0]!.content)).suggestionIndex, 2);
  const row = preview(f)!.source!;
  assert.equal(row.replyId, root.id);
  assert.equal(row.option, 2);
  assert.equal(row.text, second);
  f.assistant.excludeReply(viewer.id, { id: repeat.id, version: repeat.dialogue!.version });
  assert.equal(f.draft()?.state, "expired");
  assert.deepEqual(f.assistant.state(viewer.id).draftSuggestions, []);
  assert.deepEqual(f.sends, []);
});

test("a precise lookup beyond the viewer's page discloses just the selected subspan", async t => {
  const f = fixture(t);
  const root = await suggest(f);
  for (let i = 0; i < 61; i++) {
    f.enqueue(response("聊聊新话题 " + i));
    await f.send("闲聊 " + i);
  }
  assert.ok(!f.assistant.state(viewer.id).items.some(i => i.id === root.id));
  f.enqueue(tool("search_conversation", { query: "改造方案" }));
  const quote = "拆开读写";
  await draft(f, root.id, { quote });
  assert.equal(JSON.parse(String(f.requests.find(isDraftWriter)!.messages[0]!.content)).suggestionIndex, undefined);
  assert.equal(preview(f)?.source?.text, quote);
  assert.equal(preview(f)?.source?.start, root.text.indexOf(quote));
  assert.equal(preview(f)?.source?.option, undefined);
  assert.doesNotMatch(JSON.stringify(f.assistant.state(viewer.id).draftSuggestions), /分两批|预算|再对照/);
});

test("a mixed control receipt can contribute a separately presented choice, never the control or surrounding prose", async t => {
  const f = fixture(t);
  const work = { ref: f.agent.key, message: "请保留样本。" };
  await f.schedule(work.message, { work });
  f.enqueue(tool("pause_draft", { target: f.draft()!.id, op: "pause" }), response("两种思路。\n1. " + first + "\n2. " + second));
  const reply = await f.send("先暂停，顺便提两个改造方案。");
  assert.match(reply.dialogue!.records!, /发送已暂停/);
  assert.doesNotMatch(reply.text, /发送已暂停/);
  const edit = "用第二种改写刚才的草稿。";
  f.enqueue(plan({ revision: { target: f.draft()!.id, instruction: edit, reference: { id: reply.id, index: 2 } } }),
    commit(), draftResponse(outgoing), finish());
  const turn = await f.send(edit);
  assert.equal(f.draft()?.state, "pending", turn.text);
  const excerpt = preview(f)!.source!;
  assert.equal(excerpt.text, second);
  assert.ok(assistantReplyParts(reply)!.passage.includes(second));
  assert.equal(excerpt.section, undefined);
  assert.equal(excerpt.start, reply.text.indexOf(second));
  assert.equal(excerpt.option, 2);
  assert.doesNotMatch(JSON.stringify(excerpt), /两种思路|暂停|保留样本/);
  assert.deepEqual(f.sends, []);
});

test("revisions switch the selected option, preserve its provenance through pause, and drop it on literal replacement", async t => {
  const f = fixture(t);
  const root = await suggest(f);
  const before = await draft(f, root.id);
  const edit = "改用第一种给档案拟一稿";
  f.enqueue(plan({ revision: { target: before.action!.id, instruction: edit, reference: { id: root.id, index: 1 } } }),
    commit(), draftResponse("请分批处理。"), finish());
  await f.send(edit);
  assert.notEqual(preview(f)?.actionId, before.action!.id);
  assert.equal(preview(f)?.source?.text, first);
  assert.equal(preview(f)?.source?.option, 1);
  const edited = f.assistant.editDraft(f.draft()!.id, "请分批处理，谢谢。");
  assert.equal(preview(f)?.actionId, edited.action!.id);
  assert.equal(preview(f)?.source?.text, first);
  await f.control("先别发。", "pause");
  assert.deepEqual(f.assistant.state(viewer.id).draftSuggestions, []);
  await f.control("恢复刚才的草稿。", "resume");
  assert.equal(preview(f)?.source?.text, first);
  const message = "先看看库存。";
  await f.schedule(message, { revision: { target: f.draft()!.id, message } });
  assert.equal(f.draft()?.text, message);
  assert.deepEqual(f.assistant.state(viewer.id).draftSuggestions, []);
  assert.deepEqual(f.sends, []);
});

for (const change of ["source", "recipient", "expiry", "tamper", "grant", "regrant", "clear"] as const) {
  test("the current suggestion is withdrawn on " + change, async t => {
    const f = fixture(t);
    const other = { ...f.agent, key: "demo/runtime:print", sessionKey: "print", title: "印刷" };
    f.agents.push(other);
    const dep = grant(f.assistant, other);
    const root = await suggest(f);
    await draft(f, root.id);
    assert.equal(preview(f)?.source?.grantVersions.length, 2);
    if (change === "source") root.text = "不同的建议";
    if (change === "tamper") f.draft()!.text = "不同的草稿";
    if (change === "recipient") f.agent.sessionKey = "another";
    if (change === "expiry") f.advance(ACTION_TTL_MS);
    if (change === "clear") f.assistant.clear();
    if (change === "grant" || change === "regrant") {
      f.assistant.permissions.change(viewer.id, {
        op: "revoke", agent: other.key, session: other.sessionKey, previous: dep.version, confirmed: true,
      });
      if (change === "regrant") grant(f.assistant, other);
    }
    assert.equal(preview(f)?.source, undefined);
    assert.deepEqual(f.sends, []);
  });
}
