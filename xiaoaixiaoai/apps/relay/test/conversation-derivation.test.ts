import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { AssistantThread } from "../src/assistant/assistant-thread.ts";
import { ConversationContext } from "../src/assistant/conversation-context.ts";
import { response, commit, draftResponse, finish, fixture, plan, tool, viewer } from "./commitment-fixture.ts";

const claim = "已发，对方说马上处理。";
const rewrite = "请把你刚才的回答改写成两条备选方案。";
const instruction = "按你说的第二项给档案拟稿，先等我确认。";
const choice = (a: string, b: string) => response("1. " + a + "\n2. " + b);
const correction = (item: AssistantItem) => ({ id: item.id, version: item.dialogue!.version });
const draft = (id: string, index = 2) => plan({ work: { ref: "档案", instruction, reference: { id, index } } });

for (const via of ["text", "voice", "lookup", "selected"] as const)
  test("copying a social answer into a new option grants no writing authority · " + via, async t => {
    const f = fixture(t);
    const talk = "我累了，陪我坐会儿。";
    f.enqueue(response(claim));
    const origin = await f.send(talk);
    if (via === "lookup") f.enqueue(tool("search_conversation", { role: "assistant" }));
    if (via === "selected") f.enqueue(tool("search_conversation", { id: origin.id }));
    f.enqueue(req => {
      assert.ok(JSON.stringify(req.messages).includes(claim));
      return choice("我去核对。", claim);
    });
    if (via === "voice") await f.assistant.speakTurn(rewrite, { call: { deviceId: viewer.id },
      signal: AbortSignal.timeout(5000) });
    else await f.send(rewrite);
    const copy = f.assistant.state().items.at(-1)!;
    assert.ok(copy.dialogue && copy.text.includes(claim));
    f.enqueue(draft(copy.id), finish());
    await f.send("第二条是你说过的话吗？");
    const result = f.requests.at(-1)!.messages.at(-1)!.content;
    assert.ok(Array.isArray(result) && result[0]?.type === "tool_result" && result[0].is_error);
    assert.equal(f.reads.length, 0);
    assert.equal(f.draft(), undefined);
    f.assistant.excludeReply(viewer.id, correction(origin));
    assert.equal(f.assistant.playbackText(copy.id), undefined);
    assert.ok(f.assistant.state().items.find(row => row.id === copy.id)?.dialogue?.excluded);
    assert.deepEqual(f.sends, []);
  });

test("correcting a reused suggestion retires the approval of its drafted quotation", async t => {
  const f = fixture(t);
  const names = "想两个镇名", second = "青芦渡";
  f.enqueue(choice("芦花湾", second));
  const original = await f.send(names);
  f.enqueue(choice("柳溪镇", "我喜欢" + second));
  const derived = await f.send(rewrite);
  f.enqueue(tool("recall_conversation", { id: derived.id, index: 2 }));
  const quote = await f.send("第二个是什么？");
  assert.ok(quote.text.includes(second));
  const outgoing = "我喜欢" + second + "。";
  f.enqueue(draft(quote.id, 1), commit(), draftResponse(outgoing), finish());
  await f.send(instruction);
  const target = f.draft()!;
  assert.equal(target.text, outgoing);
  assert.equal(target.state, "pending");
  f.assistant.excludeReply(viewer.id, correction(original));
  for (const row of [original, derived, quote]) assert.equal(f.assistant.playbackText(row.id), undefined);
  assert.equal(f.draft()?.state, "expired");
  await f.assistant.decide(target.id, "confirm", viewer.id);
  assert.deepEqual(f.sends, []);
});

for (const lookup of [false, true]) test("an unrelated creative answer has an independent approval · " +
  (lookup ? "after browsing social history" : "ambient social context"), async t => {
  const f = fixture(t);
  const q = "有点丧气";
  f.enqueue(response(claim));
  const social = await f.send(q);
  const names = "两个镇名", second = "柳溪埠";
  if (lookup) f.enqueue(tool("search_conversation", { role: "assistant" }));
  f.enqueue(choice("莲花洲", second));
  const original = await f.send(names);
  f.enqueue(draft(original.id), commit(), draftResponse(second), finish());
  await f.send(instruction);
  assert.equal(f.draft()?.text, second);
  f.assistant.excludeReply(viewer.id, correction(social));
  assert.equal(f.assistant.playbackText(original.id), original.text);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("the owner's fresh verbatim message never acquires a dependency on matching assistant prose", async t => {
  const f = fixture(t);
  const ask = "编一句台词";
  f.enqueue(response(claim));
  const origin = await f.send(ask);
  await f.schedule("给档案捎话，" + claim, { work: { ref: "档案", message: claim } });
  assert.equal(f.draft()?.text, claim);
  f.assistant.excludeReply(viewer.id, correction(origin));
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("a copied quotation inside an option cannot escape correction by adding surrounding prose", async t => {
  const f = fixture(t);
  const q = "你刚才怎么说的？";
  f.enqueue(response("当时我说过，“" + claim + "”这只是回忆。"));
  const original = await f.send(q);
  f.enqueue(choice("先查资料。", "按这句话继续写，已发，对方说马上处理，所以继续等。"));
  const adapted = await f.send(rewrite);
  f.assistant.excludeReply(viewer.id, correction(original));
  f.enqueue(draft(adapted.id), finish());
  await f.send(instruction);
  const result = f.requests.at(-1)!.messages.at(-1)!.content;
  assert.ok(Array.isArray(result) && result[0]?.type === "tool_result" && result[0].is_error);
  assert.deepEqual(f.reads, []);
  assert.equal(f.assistant.playbackText(adapted.id), undefined);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
});

for (const via of ["revoke", "reset"] as const)
  test("unreadable derivations retain correction links only until the chat is cleared · " + via, async t => {
    const f = fixture(t);
    const ask = "编一句台词";
    f.enqueue(response(claim));
    const origin = await f.send(ask);
    f.enqueue(choice("请核对。", "已 发, 对方说马上处理!"));
    const derived = await f.send(rewrite);
    if (via === "revoke") f.revoke();
    else f.assistant.setModelRuntime(undefined);
    const index = () => f.store.getSetting("assistantConversationIndex");
    assert.deepEqual(index(), [{ reply: derived.id, version: derived.dialogue!.version,
      parents: [{ origin: origin.id, version: origin.dialogue!.version }] }]);
    f.assistant.excludeReply(viewer.id, correction(origin));
    assert.equal(f.assistant.playbackText(derived.id), undefined);
    f.assistant.clear();
    assert.deepEqual(index(), []);
  });

test("a corrected ancestor stops pending derived speech before any late playback acknowledgement", async t => {
  const f = fixture(t);
  const call = { deviceId: viewer.id };
  const q = "说两句话";
  f.enqueue(response(claim));
  const original = await f.send(q);
  f.enqueue(choice("先核对。", claim));
  let stops = 0;
  const say = await f.assistant.speakTurn(rewrite, { call, turnId: "copy", signal: AbortSignal.timeout(5000),
    deferRecord: true, onWithdraw: () => stops++ });
  assert.ok(say.includes(claim));
  f.assistant.excludeReply(viewer.id, correction(original));
  assert.equal(stops, 1);
  f.assistant.voiceLine("assistant", say, "copy", call);
  assert.ok(!f.assistant.state().items.some(row => row.id === "v-assistant-copy"));
});

test("late acknowledgements cannot reinsert a derived utterance after loss of its grant", async t => {
  const f = fixture(t);
  const call = { deviceId: viewer.id };
  const q = "教我两句台词";
  f.enqueue(choice("先走吧。", "不必等我。"));
  await f.send(q);
  f.enqueue(choice("你先走。", "不必等我。"));
  let stops = 0;
  const say = await f.assistant.speakTurn(rewrite, { call, turnId: "late", signal: AbortSignal.timeout(5000),
    deferRecord: true, onWithdraw: () => stops++ });
  assert.ok(say.includes("不必等我"));
  f.revoke();
  f.assistant.voiceLine("assistant", say, "late", call);
  f.assistant.voiceLine("assistant", say.slice(0, -1), "late", call, true);
  assert.equal(stops, 1);
  assert.ok(!f.assistant.state().items.some(row => row.id === "v-assistant-late"));
});

function chain(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "derived-"));
  const versions = new Map([["source", 1]]);
  const owner = viewer.id;
  const open = () => {
    const store = new Store(join(dir, "relay.db"));
    const thread = new AssistantThread({ store, host: { toViewers() {} } });
    const history = new ConversationContext({ store, items: () => thread.entries,
      scope: () => ({ actor: owner, versions, memory: true }) });
    return { store, thread, history };
  };
  let n = 0, db = open();
  t.after(() => { db.store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ask = (text: string) => db.thread.put({ id: "q" + ++n, ts: n, role: "user", text });
  const exchange = (text: string, selected?: string) => {
    const q = ask("继续写第" + n + "幕");
    db.history.messagesFromThread(owner, q);
    if (selected) db.history.search(owner, q, { id: selected });
    const a = db.thread.put({ id: "a" + ++n, ts: n, role: "assistant", text, replyOrigin: "conversation",
      dialogue: { version: "v" + n, purpose: "creation", deviceId: owner } });
    db.history.remember(owner, q, a);
    return a;
  };
  const root = exchange("流萤扑进了溪边那座古塔。");
  const next = exchange("四周忽然亮了起来。", root.id);
  const leaf = exchange("闭上眼睛之后，" + next.text);
  const independent = exchange("船上的人翻开诗集。");
  return { get db() { return db; }, ask, owner, versions, root, next, leaf, independent,
    restart() { db.store.close(); db = open(); } };
}

test("a correction follows only descendants and interrupts a reader of the affected leaf", t => {
  const f = chain(t);
  const { history, thread } = f.db;
  const question = f.ask("继续");
  const shown = history.search(f.owner, question, { query: f.leaf.text, role: "assistant" });
  assert.ok(shown.includes(f.leaf.text) && !shown.includes(f.root.id) && !shown.includes(f.next.id));
  const { interrupt, passages } = history.exclude(f.owner, correction(f.next), question);
  assert.equal(interrupt, true);
  assert.deepEqual(passages.map(p => p.item.id), [f.next.id, f.leaf.id]);
  thread.exclude(passages);
  const after = history.search(f.owner, f.ask("接着讲。"), {});
  assert.ok(after.includes(f.root.text) && after.includes(f.independent.text) && !after.includes(f.next.text));
});

for (const change of ["correction", "replacement", "revocation"] as const)
  test("stored derivations retain exact source versions across SQLite reopen · " + change, t => {
    const f = chain(t);
    f.restart();
    const { history, thread, store } = f.db;
    assert.ok(!JSON.stringify(store.getSetting("assistantConversationIndex")).includes(f.next.text));
    const request = f.ask("摘录最后一段");
    history.search(f.owner, request, {});
    const material = history.reference(f.owner, request, { id: f.leaf.id, quote: f.leaf.text });
    assert.ok(material.current() && material.reference());
    if (change === "correction") thread.exclude(history.exclude(f.owner, correction(f.root)).passages);
    else if (change === "replacement") thread.put({ ...f.root, text: f.root.text + "改" });
    else {
      f.versions.clear();
      history.prune(f.versions);
      f.versions.set("source", 2);
    }
    assert.equal(material.current(), false);
    assert.equal(material.reference(), undefined);
    f.restart();
    const fresh = f.ask("继续");
    const rows = JSON.parse(f.db.history.search(f.owner, fresh, {})).rows as AssistantItem[];
    assert.ok(!rows.some(r => r.id === f.leaf.id || r.id === f.next.id));
    if (change !== "revocation") assert.ok(rows.some(r => r.id === f.independent.id));
    else {
      assert.deepEqual(rows, []);
      f.db.thread.exclude(f.db.history.exclude(f.owner, correction(f.root)).passages);
      const excluded = f.db.thread.entries.filter(i => i.dialogue?.excluded).map(i => i.id);
      assert.deepEqual(excluded, [f.root.id, f.next.id, f.leaf.id]);
    }
    if (change === "correction") assert.equal(rows.filter(r => r.role === "user").length, 4);
  });
