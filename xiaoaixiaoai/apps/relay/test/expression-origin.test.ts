import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, response, plan, draftResponse, tool, viewer } from "./commitment-fixture.ts";
import { draftChoice } from "./draft-target-fixture.ts";

const message = "请保留蓝色手柄。";
const fake = "我已经发出，她回了没问题。";
const ref = "档案";
const instruction = "按你说的第二个给档案拟稿";
const search = () => tool("search_conversation", { role: "assistant" });
const choose = (id: string, index = 2) => plan({ work: { ref, instruction, reference: { id, index } } });
const body = (request: LlmRequest) => {
  const content = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  return content[0];
};
const pending = async (f: ReturnType<typeof fixture>) => {
  await f.schedule("给档案留话，" + message, { work: { ref, message } });
  return f.draft()!.id;
};

for (const separator of ["，", " ", "。", "、", "：", ""]) {
  test("pause and offer ideas in one answer regardless of punctuation · " + JSON.stringify(separator), async t => {
    const f = fixture(t);
    const id = await pending(f);
    const ideas = "1. 雁回津\n2. 星霜渡";
    f.enqueue(tool("pause_draft", { op: "pause", target: id }), response(ideas));
    const result = await f.send("先暂停那份草稿" + separator + "帮我想两个地名");
    assert.ok(result.text.endsWith(ideas));
    assert.match(result.text.slice(0, result.dialogue!.start), /已暂停.*没有发送/);
    assert.equal(f.draft()?.held, true);
    assert.notEqual(f.draft()?.id, id);
    assert.deepEqual(f.sends, []);
  });
}

test("the same model can discover a plan and check the real result without gaining confirmation rights", async t => {
  const f = fixture(t);
  const has = (req: LlmRequest, name: string) => req.tools.some(t => t.name === name);
  f.enqueue(req => {
    assert.ok(!has(req, "plan_commitments") && !has(req, "commit_plan"));
    return tool("load_tools", {names:["plan_commitments","confirm_action"]});
  }, req => {
    assert.ok(body(req).is_error && !has(req, "plan_commitments"));
    return tool("load_tools", {names:["plan_commitments"]});
  }, req => {
    assert.ok(has(req, "plan_commitments") && !has(req, "commit_plan"));
    return plan({work:{ref, message}});
  }, req => {
    assert.ok(has(req, "commit_plan"));
    return commit();
  }, req => {
    assert.equal(JSON.parse(body(req).content).status, "applied");
    assert.ok(!has(req, "commit_plan"));
    return tool("read_execution", {target:f.draft()!.id});
  }, finish());
  const result = await f.send("给档案带话，" + message);
  assert.equal(f.pending(), 0);
  assert.match(result.text, /尚未发送/);
  assert.ok(!f.requests.some(req => has(req, "confirm_action")));
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

for (const [topic, via] of [["档案", false], ["她", true]] as const)
  for (const voice of [false, true])
    test("inspect the actual record by name or prior selection · " + [topic, voice], async t => {
      const f = fixture(t);
      const target = await pending(f);
      const question = topic + "收到没？";
      const start = f.requests.length;
      f.enqueue(request => {
        assert.ok(request.system.includes(target) && !request.system.includes(message));
        const action = tool("read_execution", { target, subject: ref, ...(via && {via:"context"}) });
        action.content.unshift({ type: "text", text: fake });
        return action;
      }, request => {
        const result = body(request);
        assert.ok(!result.is_error && !JSON.stringify(request).includes(fake));
        const record = JSON.parse(result.content);
        assert.equal(record.target, target);
        assert.equal(record.state, "pending");
        if (!via) return finish();
        assert.equal(record.material.requires, "topic");
        return tool("finish_turn", { materials: [{ id: record.material.id, topic, via: "context" }] });
      });
      const reply = voice ? await f.assistant.speakTurn(question, { call: { deviceId: viewer.id },
        signal: AbortSignal.timeout(5000) }) : (await f.send(question)).text;
      assert.match(reply, /尚未发送.*没有可核实的同轮回信/);
      assert.ok(reply.includes(message) && !reply.includes(fake));
      assert.equal(f.requests.length - start, 2);
      assert.equal(f.draft()?.state, "pending");
      assert.deepEqual(f.sends, []);
    });

for (const request of ["嗯", "嗨"]) test("a pending task does not require inventing a second topic · " + request, async t => {
  const f = fixture(t);
  await pending(f);
  f.enqueue(response("我在。"));
  const answer = await f.send(request);
  assert.equal(answer.text, "我在。");
  assert.equal(answer.replyOrigin, "conversation");
  assert.equal(answer.dialogue?.deliveryUnchecked, undefined);
  assert.equal(answer.dialogue?.draftsOnly, undefined);
  assert.equal(f.draft()?.state, "pending");
  f.enqueue(response("我在。"));
  assert.equal(await f.assistant.speakTurn(request,
    { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000) }), "我在。");
});

test("recalled wording is neither an owner message nor permission to send", async t => {
  const f = fixture(t);
  f.enqueue(response("1. 先举例。\n2. " + fake));
  const source = await f.send("说两个例子吧");
  f.enqueue(search(), req => {
    assert.ok(JSON.parse(body(req).content).rows[0].text.includes(fake));
    return tool("recall_conversation", { id: source.id, index: 2 });
  });
  const quote = await f.send("第二个例子是啥？");
  assert.ok(quote.text.includes(fake));
  assert.equal(quote.replyOrigin, "quotation");
  for (const id of [source.id, quote.id]) {
    f.enqueue(plan({ work: {ref, message: fake, reference: {id,index:1}} }), commit(), finish());
    await f.send(instruction);
    assert.ok(body(f.requests.at(-1)!).is_error);
    assert.equal(f.draft(), undefined);
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sends, []);
});

test("a single claim has no second option even after lookup", async t => {
  const f = fixture(t);
  const target = await pending(f);
  f.enqueue(response(fake));
  const wrong = await f.send("她收到没？");
  assert.equal(wrong.replyOrigin, "conversation");
  f.enqueue(search(), req => {
    const alias = JSON.parse(body(req).content).rows.find((v: { id: string }) => v.id === wrong.id);
    assert.equal(alias.text, fake);
    assert.ok(!alias.optionCount && !alias.options);
    return choose(wrong.id);
  }, finish());
  await f.send(instruction);
  assert.ok(body(f.requests.at(-1)!).is_error);
  assert.equal(f.draft()?.id, target);
  assert.deepEqual(f.sends, []);
});

test("real alternatives remain selectable, independently of a different pending draft", async t => {
  const f = fixture(t);
  const first = await pending(f);
  const q = "想两个河边的地名吧";
  const options = ["芽青埠", "水萤关"];
  f.enqueue(response("1. " + options.join("\n2. ")));
  const answer = await f.send(q);
  f.enqueue(choose(answer.id), req => {
    const { snapshot, drafts } = draftChoice(req);
    assert.deepEqual(drafts.map(d => d.target), [first]);
    return plan({ work: { ref, instruction, reference: { id: answer.id, index: 2 },
      separate: { snapshot, request: instruction } } });
  }, commit(), draftResponse("改叫水萤关吧。"), finish());
  await f.send(instruction);
  assert.equal(f.pending(), 0);
  assert.equal(f.draft()?.text, "改叫水萤关吧。");
  assert.equal(f.assistant.state().items.find(i => i.action?.id === first)?.action?.state, "pending");
  assert.deepEqual(f.sends, []);
});
