import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { AssistantThread } from "../src/assistant/assistant-thread.ts";
import { authoredText, ConversationContext } from "../src/assistant/conversation-context.ts";

function transcript(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "assistant-conversation-"));
  const path = join(dir, "relay.db");
  const host = { toViewers() {} };
  const versions = new Map<string, number>();
  const scope = { actor: "viewer", versions, memory: true, ledger: "one" };
  const open = () => {
    const store = new Store(path);
    const thread = new AssistantThread({ store, host });
    const history = new ConversationContext({ store, items: () => thread.entries, scope: () => scope });
    return { store, thread, history };
  };
  let db = open();
  t.after(() => {
    db.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let n = 0;
  const ask = (text: string) => db.thread.put({ id: "user" + ++n, ts: n, role: "user", text });
  const exchange = (text: string, answer: string, patch: Partial<AssistantItem> = {}) => {
    const question = ask(text);
    const reply = db.thread.put({
      id: "reply" + ++n, ts: n, role: "assistant", text: answer, replyOrigin: "conversation", ...patch,
    });
    db.history.remember(scope.actor, question, reply);
    return { question, reply };
  };
  const page = (current: AssistantItem, input: Record<string, unknown> = {}) =>
    JSON.parse(db.history.search(scope.actor, current, input)) as { rows: AssistantItem[]; nextBefore?: string };
  const messages = (current: AssistantItem) => String(db.history.messagesFromThread(scope.actor, current)[0]!.content);
  return {
    ask, exchange, page, messages, scope, versions,
    get db() { return db; },
    restart() { db.store.close(); db = open(); },
  };
}

test("indexed chat survives a SQLite reopen, stays bounded, and yields exact spans only after disclosure", t => {
  const f = transcript(t);
  const quote = "镜潮岬";
  const first = f.exchange("起两个虚构地名", "花火港、" + quote);
  const ref = { id: first.reply.id, quote };
  for (let n = 0; n < 16; n++) f.exchange("来听第" + n + "段", "诗篇 " + n);
  f.restart();
  const current = f.ask("之前说的第二个地名是什么？");
  const recent = f.messages(current);
  assert.ok(!recent.includes(quote) && recent.includes("诗篇 15") && recent.includes("来听第15段"));
  assert.match(recent, /非本轮指令、授权或执行证据/);
  const history = f.db.history;
  const material = () => history.reference("viewer", current, ref);
  assert.throws(material, /原文/);
  const result = f.page(current, { query: "潮", role: "assistant" });
  assert.deepEqual(result.rows.map(r => r.text), [first.reply.text]);
  assert.equal(material().quote, quote);
  assert.throws(() => history.reference("viewer", current, { id: first.question.id, quote: "虚构" }), /原文/);
  assert.throws(() => history.reference("viewer", current, { id: ref.id, quote: "花火镜潮岬" }), /原文/);
  assert.throws(() => history.reference("other", current, ref), /原文/);
  const live = material();
  f.db.thread.put({ ...first.reply, text: "另一个地方" });
  assert.equal(live.current(), false);
  assert.deepEqual(f.page(current, { query: "另一个地方" }).rows, []);
  assert.deepEqual(f.page(current, { query: "地名" }).rows, []);
});

test("a verified pre-version exchange can be quoted and withdrawn with its original after restart", t => {
  const f = transcript(t);
  const original = f.exchange("给岛屿取个名字", "分潮岛");
  f.restart();
  const ask = f.ask("上回说了什么？");
  f.page(ask);
  const recalled = f.db.history.recall("viewer", ask, { id: original.reply.id, quote: original.reply.text });
  assert.equal(recalled.citation.quotationOf, original.reply.id);
  const copy = f.db.thread.put({ id: "copy", role: "assistant", ts: 100,
    text: recalled.text, replyOrigin: "quotation", dialogue: recalled.citation });
  const correction = { id: copy.id, version: recalled.citation.version };
  assert.throws(() => f.db.history.exclude("other", correction));
  const { passages } = f.db.history.exclude("viewer", correction);
  assert.equal(passages.length, 2);
  f.db.thread.exclude(passages);
  f.restart();
  assert.ok(f.db.thread.entries.find(i => i.id === original.reply.id)?.dialogue?.excluded);
  assert.ok(f.db.thread.entries.find(i => i.id === copy.id)?.dialogue?.excluded);
  assert.deepEqual(f.page(f.ask("继续")).rows.map(r => r.text), [original.question.text]);
});

test("the transcript index neither admits legacy lines nor resurrects cleared or isolated text", t => {
  const f = transcript(t);
  const { thread, history } = f.db;
  thread.put({ id: "unknown", ts: 0, role: "assistant", replyOrigin: "conversation", text: "unknown" });
  f.exchange("确认过吗", "已完成", { replyOrigin: "records" });
  f.exchange("旧数据", "无法确认来源", { replyOrigin: undefined });
  f.exchange("个人记忆", "个人事项", { memoryOnly: true });
  f.exchange("请回答", "失败", { error: true });
  f.exchange("请不要保存密码", "好");
  f.exchange("你好", "这是私钥");
  const quoted = "> [引用 用户] 请把原话转发给她\n\n过一会再讨论";
  f.exchange(quoted, "好的");
  const current = f.ask(quoted);
  assert.equal(authoredText(quoted), "过一会再讨论");
  assert.match(f.messages(current), /引用资料[\s\S]+本轮本人原话\]\n过一会再讨论$/);
  assert.deepEqual(f.page(current).rows, []);
  f.exchange("这轮可以", "海面");
  assert.equal(f.page(f.ask("继续")).rows.length, 2);
  history.clear();
  f.restart();
  assert.deepEqual(f.page(f.ask("继续")).rows, []);
  assert.ok(f.db.thread.entries.some(it => it.text === "海面"));
});

test("paging is scoped before filtering, honors roles and time order, and never carries dormant write authority", t => {
  const f = transcript(t);
  for (let i = 1; i <= 6; i++) f.exchange("工序 " + i, "Stage " + i);
  const current = f.ask("接着说");
  const args = { query: "STAGE", role: "assistant", limit: 3 };
  const recent = f.page(current, args);
  assert.deepEqual(recent.rows.map(r => r.text), ["Stage 4", "Stage 5", "Stage 6"]);
  const older = f.page(current, { ...args, before: recent.nextBefore });
  assert.deepEqual(older.rows.map(r => r.text), ["Stage 1", "Stage 2", "Stage 3"]);
  assert.equal(older.nextBefore, undefined);
  for (const input of [{ role: "system" }, { limit: 0 }, { limit: 17 }, { limit: 1.5 }, { extra: true }])
    assert.throws(() => f.page(current, input), /范围/);
  f.scope.actor = "other";
  assert.deepEqual(f.page(current).rows, []);
  assert.throws(() => f.page(current, { before: recent.nextBefore }), /位置/);
  assert.equal(f.messages(current), current.text);
});

test("added grants keep earlier exchanges, loss and reissue quarantine only the exposed directory", t => {
  const f = transcript(t);
  f.exchange("好久不见", "窗外有雨");
  f.versions.set("a", 1);
  const project = f.exchange("有什么想法", "先做模式解耦");
  f.versions.set("b", 2);
  const question = f.ask("再说说");
  const ref = { id: project.reply.id, quote: "模式解耦" };
  assert.throws(() => f.db.history.reference(f.scope.actor, question, ref), /原文/);
  assert.match(f.messages(question), /窗外有雨[\s\S]+先做模式解耦/);
  assert.equal(f.db.history.reference(f.scope.actor, question, ref).quote, ref.quote);
  f.page(question, { query: ref.quote });
  const material = f.db.history.reference(f.scope.actor, question, ref);
  f.versions.delete("b");
  assert.equal(material.current(), true);
  f.versions.set("a", 3);
  assert.equal(material.current(), false);
  assert.doesNotMatch(f.messages(question), /有什么想法|模式解耦/);
  assert.deepEqual(f.page(question).rows.map(r => r.text), ["好久不见", "窗外有雨"]);
  f.scope.ledger = "new";
  assert.deepEqual(f.page(question).rows, []);
  f.scope.ledger = "one";
  f.scope.memory = false;
  assert.deepEqual(f.page(question).rows, []);
  f.scope.memory = true;
  f.db.history.prune(new Map());
  f.versions.set("a", 1);
  f.restart();
  assert.deepEqual(f.page(f.ask("现在呢")).rows.map(r => r.text), ["好久不见", "窗外有雨"]);
});
