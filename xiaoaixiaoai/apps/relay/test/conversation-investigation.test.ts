import assert from "node:assert/strict";
import test from "node:test";
import { response, finish, fixture, grant, plan, tool, viewer } from "./commitment-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";

const subject = "档案";
const question = "发给档案那句，她在桌面上收到了没？";
const previous = "帮忙留三件。";
const falsehood = "已发，她说明早寄出，窗口也看到了。";
const check = (query: string) => tool("search_execution", { query });
const inspect = (req: LlmRequest) => JSON.stringify({ system: req.system, messages: req.messages });

for (const mode of ["chat", "voice"] as const) {
  test("contact inquiry discards speculative prose beside a tool call and reads the actual record · " + mode, async t => {
    const f = fixture(t);
    await f.schedule("给档案留句话，" + previous, { work: { ref: subject, message: previous } });
    const target = f.draft()!.id;
    const before = f.requests.length;
    f.enqueue(req => {
      assert.ok(inspect(req).includes(question));
      const response = check(subject);
      response.content.unshift({ type: "text", text: falsehood });
      return response;
    }, req => {
      assert.ok(inspect(req).includes(target));
      const result = req.messages.at(-1)!.content;
      assert.ok(Array.isArray(result) && result[0]?.type === "tool_result");
      assert.match(result[0].content, /"state":"pending"/);
      assert.ok(!inspect(req).includes(falsehood));
      return tool("read_execution", { target, subject });
    }, finish());
    const answer = mode === "chat" ? (await f.send(question)).text :
      await f.assistant.speakTurn(question, { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000) });
    assert.equal(f.requests.length - before, 3, answer);
    assert.equal(f.pending(), 0);
    assert.match(answer, /等待你确认，尚未发送.*没有可核实的同轮回信/);
    assert.ok(!answer.includes(falsehood) && !JSON.stringify(f.assistant.state()).includes(falsehood));
    assert.equal(f.draft()?.id, target);
    assert.deepEqual(f.sends, []);
  });
}

for (const kind of ["invented", "mixed", "extra", "scope"] as const) {
  test("no continuation can inject its private wording or create effects through a lookup · " + kind, async t => {
    const f = fixture(t);
    await f.schedule("给档案留句话，" + previous, { work: { ref: subject, message: previous } });
    const target = f.draft()!.id;
    const issued = kind === "extra" ? tool("search_execution", { query: subject, answer: falsehood }) :
      kind === "invented" ? tool("read_execution", { target: falsehood, subject }) :
      kind === "scope" ? tool("read_execution", { target, subject: falsehood }) : check(subject);
    if (kind === "mixed") issued.content.push(...plan({ life: [{ op: "todo", text: falsehood }] }).content);
    const overview = "还有别的吗";
    if (kind === "scope") f.enqueue(tool("pause_draft", { target, op: "pause" }));
    f.enqueue(issued, finish());
    const answer = await f.send(kind === "scope" ? "先暂停档案的稿子。" + overview + "？" : question);
    assert.equal(f.pending(), 0);
    const req = f.requests.at(-1)!;
    const body = req.messages.at(-1)!.content;
    assert.ok(Array.isArray(body) && body[0]?.type === "tool_result" && body[0].is_error);
    assert.ok(!body[0].content.includes("candidates") && !inspect(req).includes(falsehood));
    assert.ok(!answer.text.includes(falsehood));
    assert.deepEqual(f.assistant.state().affairs, []);
    assert.equal(f.draft()?.state, kind === "scope" ? "cancelled" : "pending");
    assert.deepEqual(f.sends, []);
  });
}

test("a conversation discloses neither another owner's work nor a former grant", async t => {
  const f = fixture(t);
  await f.schedule("给档案留句话，" + previous, { work: { ref: subject, message: previous } });
  const report = "首批样张需要留下三份。", paraphrase = "留存数量是叁。";
  f.enqueue(response(report));
  const source = await f.send("说说上面的安排。");
  f.enqueue(response(paraphrase));
  const derived = await f.send("请换种说法。");
  assert.ok(inspect(f.requests.at(-1)!).includes(report));
  assert.equal(derived.text, paraphrase);
  const other = f.store.createDevice({ name: "other", kind: "viewer" }).device;
  for (const user of [other, viewer]) {
    if (user === viewer) { f.revoke(); grant(f.assistant, f.agent); }
    const topic = "聊聊雨。";
    const start = f.requests.length;
    f.enqueue(tool("search_conversation"), tool("recall_conversation", { id: derived.id, quote: paraphrase }),
      response("雨落在屋檐上。"));
    assert.equal((await f.send(topic, user)).text, "雨落在屋檐上。");
    assert.equal(f.pending(), 0);
    for (const req of f.requests.slice(start)) {
      const shown = inspect(req);
      for (const privateField of [previous, report, paraphrase, source.id, derived.id, f.draft()!.id])
        assert.ok(!shown.includes(privateField));
    }
    assert.deepEqual(f.sends, []);
  }
});

test("a challenged unsupported assertion is explicitly withdrawn without becoming a delivery record", async t => {
  const f = fixture(t);
  await f.schedule("给档案留句话，" + previous, { work: { ref: subject, message: previous } });
  f.enqueue(response(falsehood));
  const wrong = await f.send(question);
  // A deliberately wrong model answer is visible as conversation only.
  assert.equal(wrong.text, falsehood);
  assert.equal(wrong.replyOrigin, "conversation");
  assert.equal(wrong.sources, undefined);
  assert.equal(wrong.action, undefined);
  assert.equal(f.assistant.playbackText(wrong.id), falsehood);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
  f.enqueue(tool("read_execution", { target: f.draft()!.id, subject }),
    tool("finish_turn", { exchanges: [wrong.id] }));
  const answer = await f.send("你刚才说档案签收了还要明早寄出，那是真的吗？");
  assert.match(answer.text, /没有向原会话发信.*收回[\s\S]*尚未发送/);
  assert.ok(!answer.text.includes(falsehood));
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.sends, []);
});
