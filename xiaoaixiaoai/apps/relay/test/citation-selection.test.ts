import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { assistantReplyParts, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { AssistantThread } from "../src/assistant/assistant-thread.ts";
import { ConversationContext } from "../src/assistant/conversation-context.ts";
import { response, commit, finish, fixture, plan, draftResponse, isDraftWriter, time, tool, viewer, showSuggestion } from "./commitment-fixture.ts";

const request = "给我虚构两个有江南味道的地名。";
const first = "栖霞桥畔", chosen = "青芦渡口";
const which = "你刚才起的第二个地名叫什么？";
const instruction = "照那个名字替我给档案拟句话，请她慢慢念两遍，等我点头再发。";
const result = "请把“青芦渡口”慢慢念两遍。";

async function select(f: ReturnType<typeof fixture>) {
  // The original exchange deliberately has no structured options.
  f.enqueue(response("我想到两个，" + first + "、" + chosen + "。"));
  const origin = await f.send(request);
  f.enqueue(tool("recall_conversation", { id: origin.id, quote: chosen }));
  const selection = await f.send(which);
  assert.equal(selection.dialogue?.quotationOf, origin.id);
  assert.equal(selection.text, "我当时说的是「" + chosen + "」。");
  return { origin, selection };
}

test("a spoken selection has its own reference, exact draft material and one shared correction", async t => {
  const f = fixture(t);
  const { origin, selection } = await select(f);
  const next = f.requests.length;
  f.enqueue(plan({ work: { ref: f.agent.key, instruction, reference: { id: selection.id, index: 1 } } }),
    commit(), draftResponse(result), finish());
  const answer = await f.send(instruction);
  const recent = String(f.requests[next]!.messages[0]!.content);
  assert.ok(recent.includes(which) && recent.includes(selection.id));
  assert.ok(recent.includes(first) && recent.includes(chosen));
  const rows = JSON.parse(recent.split("\n")[1]!).rows;
  assert.deepEqual(rows.at(-1), { id: selection.id, ts: selection.ts, role: "assistant", text: chosen,
    purpose: "company", quotationOf: origin.id, optionCount: 1 });
  const writer = f.requests.slice(next).find(isDraftWriter);
  const input = JSON.stringify(writer?.messages ?? []);
  assert.ok(input.includes(chosen) && !input.includes(first) && !input.includes(selection.text), answer.text);
  assert.equal(f.draft()?.state, "pending");
  assert.equal(f.draft()?.text, result);
  const card = f.draft()!.id;

  f.enqueue(tool("search_conversation", { query: which }), tool("recall_conversation", { id: selection.id, quote: "青芦" }));
  const sub = await f.send("你刚才复述的头两个字呢？");
  assert.equal(sub.text, "我当时说的是「青芦」。");
  assert.equal(sub.dialogue?.quotationOf, origin.id);
  assert.equal(sub.dialogue?.version, origin.dialogue?.version);
  f.enqueue(tool("recall_conversation", { id: sub.id, index: 1 }));
  const again = await f.send("再重复一遍这两个字。");
  assert.equal(again.text, sub.text);
  assert.equal(again.dialogue?.quotationOf, origin.id);
  f.assistant.excludeReply(viewer.id, { id: again.id, version: again.dialogue!.version });
  for (const item of [origin, selection, sub, again])
    assert.equal(f.assistant.state().items.find(row => row.id === item.id)?.dialogue?.excluded, true);
  assert.equal(f.draft()?.state, "expired");
  await f.assistant.decide(card, "confirm", viewer.id);
  assert.deepEqual(f.sends, []);
  assert.equal(f.pending(), 0);
});

test("correcting the original interrupts a read of just the selection", async t => {
  const f = fixture(t);
  const { origin, selection } = await select(f);
  let complete!: (response: ReturnType<typeof tool>) => void;
  const pending = new Promise<ReturnType<typeof tool>>(resolve => { complete = resolve; });
  f.enqueue(tool("search_conversation", { role: "assistant", limit: 1 }), () => pending);
  const active = f.assistant.say("拿那个名字设个一分钟后的提醒。", viewer);
  await setImmediate();
  const read = JSON.stringify(f.requests.at(-1)!.messages.at(-1));
  assert.ok(read.includes(selection.id) && read.includes(chosen) && !read.includes(first));
  f.assistant.excludeReply(viewer.id, { id: origin.id, version: origin.dialogue!.version });
  assert.equal(f.assistant.state(viewer.id).activeQuestion, undefined, active.id);
  complete(tool("set_reminder", { text: "那个名字", in_minutes: 1 }));
  await setImmediate();
  assert.deepEqual(f.assistant.state().reminders, []);
  assert.deepEqual(f.sends, []);
});

test("only the selected span survives mixed voice receipts, including when it is selected again", async t => {
  const f = fixture(t, []);
  const { origin, selection } = await select(f);
  const title = "取装订好的账册";
  f.enqueue(plan({ life: [{ op: "reminder", text: title, at: time(17) }] }), commit(),
    tool("recall_conversation", { id: selection.id, index: 1 }));
  const spoken = await f.assistant.speakTurn("下午五点提醒我" + title + "，再重复那个地名。", {
    turnId: "mixed", call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000),
  });
  const mixed = f.assistant.state().items.at(-1)!;
  assert.equal(spoken, selection.text);
  assert.ok(mixed.dialogue?.records?.includes(title));
  assert.equal(mixed.dialogue?.quotationOf, origin.id);
  f.enqueue(tool("search_conversation", { limit: 1 }), tool("recall_conversation", { id: mixed.id, quote: chosen }));
  const answer = await f.send("刚刚那句话里提到哪里？");
  const read = JSON.stringify(f.requests.at(-1)!.messages.at(-1));
  assert.ok(read.includes(mixed.id) && read.includes(chosen));
  assert.ok(!read.includes(first) && !read.includes(title) && !read.includes("17:00") && !read.includes(selection.text));
  assert.equal(answer.text, selection.text);
  assert.equal(answer.dialogue?.quotationOf, origin.id);
  assert.equal(f.assistant.state().affairs?.length, 1);
});

test("the project reply and outgoing text in a mixed receipt never become searchable quotations", async t => {
  const f = fixture(t);
  const { selection } = await select(f);
  const message = "请保管纸本。";
  const event = f.events.at(-1)!;
  assert.equal(event.kind, "assistant_message");
  const instruction = "给档案按回信拟一稿，请她保管纸本。";
  f.enqueue(plan({ work: { ref: f.agent.key, instruction, apart: ["再重复那个名字。"] } }), commit(), draftResponse(message),
    tool("recall_conversation", { id: selection.id, index: 1 }));
  const mixed = await f.send(instruction + "再重复那个名字。");
  assert.equal(mixed.text, selection.text);
  assert.ok(mixed.dialogue?.records?.includes("确认后才发"));
  assert.equal(assistantReplyParts(mixed)?.passage, selection.text);
  assert.equal(f.assistant.playbackText(mixed.id), mixed.text);
  assert.equal(f.assistant.playbackText(mixed.id, selection.text, mixed.dialogue!.version), undefined);
  assert.ok(!mixed.text.includes(event.text) && !mixed.text.includes(message), mixed.text);
  assert.equal(mixed.sources, undefined);
  f.enqueue(tool("search_conversation", { limit: 1 }),
    tool("recall_conversation", { id: mixed.id, quote: event.text }),
    tool("recall_conversation", { id: mixed.id, quote: chosen }));
  const answer = await f.send("刚才说到哪里？");
  const observed = JSON.stringify(f.requests.at(-1)!.messages);
  assert.ok(observed.includes(chosen) && !observed.includes(event.text) && !observed.includes(message) && !observed.includes(instruction));
  assert.equal(answer.text, selection.text);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("a citation cannot supply an instruction, an outbound literal or a delivery receipt", async t => {
  const f = fixture(t);
  const { selection } = await select(f);
  const ref = f.agent.key;
  for (const work of [{ ref, message: chosen }, { ref, instruction: chosen },
    { ref, instruction, reference: { id: selection.id, quote: first } },
    { ref, instruction, reference: { id: selection.id, index: 2 } }]) {
    f.enqueue(tool("search_conversation"), plan({ work }), commit(), finish());
    await f.send(instruction);
    assert.equal(f.pending(), 0);
    assert.equal(f.draft(), undefined);
  }
  f.enqueue(tool("finish_turn", { exchanges: [selection.id] }));
  const answer = await f.send("你重复过就代表发出去了？");
  assert.match(answer.text, /复述.*不能证明/);
  assert.ok(!answer.text.includes(chosen));
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sends, []);
});

function transcript(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "citation-"));
  const scope = { actor: viewer.id, versions: new Map([["source", 4]]), memory: true, ledger: "active" };
  const open = () => {
    const store = new Store(join(dir, "relay.db"));
    const thread = new AssistantThread({ store, host: { toViewers() {} } });
    const history = new ConversationContext({ store, items: () => thread.entries, scope: () => scope });
    return { store, thread, history };
  };
  let db = open(), time = 0;
  t.after(() => {
    db.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const line = (role: AssistantItem["role"], text: string, extra: Partial<AssistantItem> = {}) =>
    db.thread.put({ id: "line" + ++time, ts: time, role, text, ...extra });
  const ask = (text: string) => line("user", text);
  const source = ask(request);
  const origin = line("assistant", "1. " + chosen + "\n2. " + first, {
    replyOrigin: "conversation", dialogue: { version: "one", deviceId: viewer.id, purpose: "creation" },
  });
  db.history.remember(viewer.id, source, origin);
  const current = ask("第一个是什么？");
  db.history.messagesFromThread(viewer.id, current);
  const recalled = db.history.recall(viewer.id, current, { id: origin.id, index: 1 });
  const selection = line("assistant", recalled.text, { replyOrigin: "quotation", dialogue: recalled.citation });
  db.history.remember(viewer.id, current, selection, recalled);
  const page = (item: AssistantItem, query = "") =>
    JSON.parse(db.history.search(viewer.id, item, { query })).rows as AssistantItem[];
  return {
    get db() { return db; }, ask, line, page, scope, origin, current, selection, recalled,
    reopen() { db.store.close(); db = open(); },
  };
}

test("SQLite reopens only exact references for the same speaker and current disclosure", t => {
  const f = transcript(t);
  const id = f.selection.id;
  const index = JSON.stringify(f.db.store.getSetting("assistantConversationIndex"));
  assert.ok(!index.includes(first) && !index.includes(chosen));
  f.reopen();
  const active = f.ask(instruction);
  const { history } = f.db;
  const byText = () => history.reference(viewer.id, active, { id, quote: chosen });
  const byNumber = () => history.reference(viewer.id, active, { id, index: 1 });
  assert.throws(byNumber, /原文/);
  const recent = JSON.stringify(history.messagesFromThread(viewer.id, active));
  assert.ok(recent.includes(id) && recent.includes(chosen));
  assert.equal(byNumber().quote, chosen);
  assert.equal(byText().quote, chosen);
  const found = f.page(active, f.current.text);
  assert.deepEqual(found.map(r => r.text), [f.current.text, chosen]);
  assert.equal(byText().quote, chosen);
  const live = byNumber();
  f.scope.versions.set("new", 3);
  assert.equal(live.current(), true);
  f.scope.actor = "other";
  assert.equal(live.current(), false);
  assert.deepEqual(f.page(active), []);
  f.scope.actor = viewer.id;
  const correction = { id, version: f.selection.dialogue!.version };
  f.db.thread.exclude(history.exclude(viewer.id, correction).passages);
  assert.equal(live.current(), false);
  f.reopen();
  assert.deepEqual(f.page(f.ask("继续。")).map(r => r.text), [request, f.current.text]);
});

test("a new grant cannot revive a selected passage or a previous check", t => {
  const f = transcript(t);
  const active = f.ask(instruction);
  const ref = { id: f.selection.id, index: 1 };
  f.db.history.messagesFromThread(viewer.id, active);
  const live = f.db.history.reference(viewer.id, active, ref);
  f.scope.versions.clear();
  f.db.history.prune(f.scope.versions);
  f.scope.versions.set("source", 5);
  assert.equal(live.current(), false);
  assert.equal(f.recalled.citationCurrent(), false);
  f.reopen();
  const next = f.ask("继续。");
  assert.deepEqual(f.page(next), []);
  assert.throws(() => f.db.history.reference(viewer.id, next, ref));
});

test("neither copied metadata nor an altered original creates a new selection", t => {
  const f = transcript(t);
  const active = f.ask("再说一遍。");
  const copy = f.line("assistant", f.recalled.text, { replyOrigin: "quotation", dialogue: f.recalled.citation });
  f.db.history.remember(viewer.id, active, copy, { citationCurrent: () => true });
  f.db.history.remember(viewer.id, active, copy, f.recalled);
  const next = f.ask("用刚才的名字。");
  assert.ok(!f.page(next).some(row => row.id === copy.id));
  const live = f.db.history.reference(viewer.id, next, { id: f.selection.id, index: 1 });
  // The chosen text is still present, but the original publication changed.
  f.db.thread.put({ ...f.origin, text: chosen + "和另一个名字" });
  assert.equal(live.current(), false);
  f.reopen();
  assert.deepEqual(f.page(f.ask("刚才呢？")), []);
});

test("a correction can be explained together with a live draft without repeating the retracted claim", async t => {
  const f = fixture(t);
  const message = "留一份改版前的目录。";
  await f.schedule("给档案捎句话，" + message, { work: { ref: f.agent.key, message } });
  const actual = f.draft()!.id;
  const earlier = "她收到没有？";
  const wrong = "已经发了，她说今晚就改，原窗口也显示了。";
  f.enqueue(response(wrong));
  const original = await f.send(earlier);
  f.assistant.excludeReply(viewer.id, { id: original.id, version: original.dialogue!.version });
  const firstRequest = f.requests.length;
  const query = "今晚就改";
  let exchange = "";
  f.enqueue(tool("search_conversation", { query }), request => {
    const last = request.messages.at(-1)!.content;
    const observation = Array.isArray(last) && last.find(block => block.type === "tool_result");
    assert.ok(observation && !observation.is_error);
    const data = JSON.parse(observation.content);
    assert.deepEqual(data.rows, []);
    exchange = data.excluded[0].exchange;
    assert.deepEqual(data.excluded, [{ exchange, ts: original.ts }]);
    return tool("search_execution", { query: "档案" });
  }, tool("read_execution", { target: actual, subject: "档案" }), () => tool("finish_turn", { exchanges: [exchange] }));
  const answer = await f.send("你刚才说今晚就改的原话还找得到吗？我给档案的那份还在吗？");
  assert.match(answer.text, /已标错.*不再引用.*聊天/);
  assert.match(answer.text, /尚未发送/);
  assert.ok(exchange && exchange !== original.id);
  assert.equal(f.assistant.playbackText(original.id), undefined);
  assert.ok(!JSON.stringify(f.requests.slice(firstRequest)).includes(wrong));
  assert.ok(!answer.text.includes(query));
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("only an exact, authored query can find a correction after reopen and the handle is report-only", t => {
  const f = transcript(t);
  f.db.thread.exclude(f.db.history.exclude(viewer.id, { id: f.selection.id, version: f.selection.dialogue!.version }).passages);
  f.reopen();
  const { history } = f.db;
  const active = f.ask("> 引用 " + first + "\n\n刚才提到的" + chosen + "还找得到吗？");
  const search = (input: Record<string, unknown>) => JSON.parse(history.search(viewer.id, active, input));
  for (const input of [{}, { query: "" }, { query: first }, { query: chosen, role: "user" }, { query: "刚才" }])
    assert.equal(search(input).excluded, undefined);
  const hit = search({ role: "assistant", query: chosen });
  assert.deepEqual(hit.rows, []);
  const exchange = hit.excluded[0].exchange as string;
  assert.deepEqual(hit.excluded, [{ exchange, ts: f.origin.ts }]);
  assert.ok(!JSON.stringify(hit).includes(chosen));
  assert.match(history.describe(viewer.id, active, [exchange])[0]!, /已标错/);
  for (const id of [exchange, f.selection.id, f.origin.id]) {
    assert.throws(() => history.recall(viewer.id, active, { id, quote: chosen }));
    assert.throws(() => history.reference(viewer.id, active, { id, index: 1 }));
    assert.throws(() => history.search(viewer.id, active, { id }));
  }
  assert.throws(() => history.describe(viewer.id, f.ask(chosen), [exchange]));
  assert.throws(() => history.describe(viewer.id, active, [f.origin.id]));
  f.scope.actor = "other";
  assert.equal(search({ query: chosen }).excluded, undefined);
  assert.throws(() => history.describe(viewer.id, active, [exchange]));
  f.scope.actor = viewer.id;
  f.scope.versions.set("source", 7);
  assert.equal(search({ query: chosen }).excluded, undefined);
  assert.throws(() => history.describe(viewer.id, active, [exchange]));
});

test("a corrected recommendation can match its own passage, never the project reply beside it", async t => {
  const f = fixture(t);
  const review = "看看她的回复，一起讨论要不要再等等。";
  const advice = "再等一份纸样。";
  const event = f.events.at(-1)!;
  assert.equal(event.kind, "assistant_message");
  f.enqueue(tool("review_projects", { ref: f.agent.key }), tool("recommend", { source: 1, advice, excerpt: event.text }), showSuggestion);
  const mixed = await f.send(review);
  assert.equal(mixed.text, advice);
  assert.ok(mixed.dialogue?.records?.includes(event.text));
  f.assistant.excludeReply(viewer.id, { id: mixed.id, version: mixed.dialogue!.version });
  assert.ok(f.assistant.playbackText(mixed.id)?.includes(event.text));
  assert.ok(!f.assistant.playbackText(mixed.id)?.includes(advice));
  const start = f.requests.length;
  f.enqueue(tool("search_conversation", { query: event.text }), tool("search_conversation", { query: "纸样" }), finish());
  await f.send("我标错的是“" + event.text + "”还是关于纸样的那句？");
  const read = (i: number) => JSON.stringify(f.requests[start + i]!.messages.at(-1));
  assert.ok(!read(1).includes("excluded"));
  assert.ok(read(2).includes("excluded") && !read(2).includes(advice) && !read(2).includes(event.text));
});
