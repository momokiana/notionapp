import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, draftResponse, isDraftWriter, time, tool } from "./commitment-fixture.ts";
import { event, grant as allow, offScope, setup } from "./owner-fixture.ts";

function result(request: LlmRequest) {
  const parts = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(parts) && parts[0]?.type === "tool_result");
  return parts[0];
}

const review = (ref?: string) => tool("review_projects", ref === undefined ? {} : { ref });
const expand = () => tool("read_project_reply", { source: 1 });
const draft = "背景用第一种。";
const instruction = "改用她说的第二个，别漏掉版权标注";
const options = "一是暖白，二是暗蓝。";
const rewritten = "背景用暗蓝，记得核对版权标注。";

test("a failed review gives Astra an authorized retry and only a live same-version reply reaches a held rewrite", async t => {
  const f = fixture(t);
  const answer = f.events[1]!;
  assert.ok(answer.kind === "assistant_message");
  answer.text = options;
  const key = f.agent.key;
  await f.schedule(draft, { work: { ref: key, message: draft } });
  await f.control("等一等，先不要发", "pause");
  const target = f.draft()!.id;
  const before = f.reads.length;
  f.onRead(() => { if (f.reads.length === before + 1) throw Error("transient"); });
  f.enqueue(review(key), req => {
    assert.equal(result(req).is_error, true);
    const failure = JSON.parse(result(req).content);
    assert.deepEqual(failure.retry, [key]);
    assert.match(failure.instruction, /review_projects/);
    assert.equal(f.reads.length, before + 1);
    return review(failure.retry[0]);
  }, req => {
    const page = JSON.parse(result(req).content);
    assert.equal(page.unverified, 0);
    assert.equal(page.sources[0].source, 1);
    assert.ok(page.sources[0].line.includes(options));
    return plan({ revision: { target, instruction, apart: ["再帮我把今天十六点", "这事提醒上"] },
      life: [{ op: "reminder", text: "取镜框", at: time(16) }] });
  }, commit(), req => {
    assert.deepEqual(JSON.parse(String(req.messages[0]!.content)), { draft, instruction, reply: options });
    return draftResponse(rewritten);
  }, req => {
    const outcome = JSON.parse(result(req).content);
    assert.equal(outcome.status, "applied");
    assert.equal(outcome.completed.length, 2);
    return finish();
  });
  const item = await f.send(instruction + "。再帮我把今天十六点取镜框这事提醒上。");
  assert.equal(f.pending(), 0, item.text);
  assert.equal(f.draft()?.state, "pending");
  assert.equal(f.draft()?.text, rewritten);
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), ["取镜框"]);
  assert.doesNotMatch(item.text, /未核实|未能核对|读取失败|没有读取/);
  assert.deepEqual(f.sends, []);
});

test("a partial review exposes the successful sibling immediately, then recovers only its missing target", async t => {
  const steps = [review("游戏"), review(), expand(), finish()];
  const f = await setup(t, () => steps.shift()!);
  const [a, b] = f.agents;
  allow(f.a, a!);
  allow(f.a, b!);
  f.hooks.onRead = () => { if (f.reads.length === 1) throw Error("transient"); };
  const item = await f.text("看看游戏的两边都说了什么。");
  assert.deepEqual(f.reads, ["s0", "s1", "s0", "s1"]);
  const first = result(f.requests[1]!);
  assert.ok(!first.is_error);
  const partial = JSON.parse(first.content);
  assert.deepEqual(partial.retry, [a!.key]);
  assert.equal(partial.unverified, 1);
  assert.equal(partial.sources.length, 1);
  assert.equal(partial.sources[0].source, 1);
  assert.match(partial.sources[0].line, /配音已归档/);
  const recovered = JSON.parse(result(f.requests[2]!).content);
  assert.equal(recovered.unverified, 0);
  assert.deepEqual(recovered.sources.map((s: { source: number }) => s.source), [2]);
  assert.ok(recovered.sources[0].line.includes(event));
  assert.match(result(f.requests[3]!).content, /配音已归档/);
  assert.deepEqual(item.sources?.map(s => s.event).sort(), ["as0", "as1"]);
  assert.doesNotMatch(item.text, /未核实|未能核对|读取失败|没有读取/);
  assert.doesNotMatch(JSON.stringify(f.requests), offScope);
  assert.deepEqual(f.writes, []);
});

test("read failure is bounded across aliases, does not replay a prior turn and never retries implicitly", async t => {
  const steps = [review("重构"), finish(), review("游戏"), review("重构"), review(), finish()];
  const f = await setup(t, () => steps.shift()!);
  allow(f.a, f.agents[0]!);
  assert.ok((await f.text("上回的消息呢？")).text.includes(event));
  f.hooks.onRead = () => { throw Error("transient"); };
  const item = await f.text("重新核对一次。");
  assert.deepEqual(f.reads, ["s0", "s0", "s0"]);
  assert.equal(f.requests.length, 6);
  assert.equal(JSON.parse(result(f.requests[4]!).content).retry.length, 0);
  assert.ok(!JSON.stringify(f.requests.slice(2)).includes(event));
  assert.ok(!item.text.includes(event));
  assert.ok(!item.sources?.length);
  assert.match(item.text, /读取失败|未能核对/);
  assert.deepEqual(f.writes, []);
});

for (const variant of ["empty", "partial", "truncated"] as const) {
  test("a live page with no complete reply is not a transport failure · " + variant, async t => {
    const f = fixture(t);
    if (variant === "empty") f.events.length = 0;
    else f.events[1]![variant] = true;
    f.enqueue(review(), review(f.agent.key), finish());
    const answer = await f.send("她回复了吗？");
    const page = JSON.parse(result(f.requests[1]!).content);
    assert.deepEqual(page.sources, []);
    assert.equal(page.unverified, 1);
    assert.deepEqual(page[variant === "empty" ? "empty" : "incomplete"], [f.agent.key]);
    assert.ok(!page.retry?.length);
    assert.deepEqual(f.reads, [f.agent.key]);
    assert.ok(!answer.sources?.length);
    assert.doesNotMatch(answer.text, /读取失败|已核对两个版本/);
  });
}

for (const variant of ["same", "edited", "offline"] as const) {
  test("a failed expansion quarantines only that source until an exact fresh read · " + variant, async t => {
    const f = fixture(t);
    f.onRead(() => {
      if (f.reads.length === 2 || (variant === "offline" && f.reads.length === 3)) throw Error("transient");
      if (variant === "edited" && f.reads.length === 3) {
        const reply = f.events[1]!;
        assert.ok(reply.kind === "assistant_message");
        reply.text = "同号新原话";
      }
    });
    f.enqueue(review(), expand(), expand(), finish());
    const item = await f.send("看看她到底说了什么。");
    assert.equal(f.reads.length, 3);
    assert.equal(result(f.requests[2]!).is_error, true);
    if (variant === "same") {
      assert.match(result(f.requests[3]!).content, /核对草案/);
      assert.deepEqual(item.sources?.map(s => s.event), ["r"]);
      assert.doesNotMatch(item.text, /未核实|读取失败/);
    } else {
      assert.equal(result(f.requests[3]!).is_error, true);
      assert.ok(!item.sources?.length);
      assert.doesNotMatch(item.text, /已核对两个版本|同号新原话/);
    }
    assert.deepEqual(f.sends, []);
  });
}

for (const literal of [false, true]) {
  test("a failed consultation cannot silently supply an ungrounded rewrite · literal=" + literal, async t => {
    const f = fixture(t);
    await f.schedule(draft, { work: { ref: f.agent.key, message: draft } });
    const target = f.draft()!.id;
    const before = f.reads.length;
    f.onRead(() => { if (f.reads.length === before + 1) throw Error("transient"); });
    f.enqueue(review(), plan({ revision: { target, ...(literal ? { message: rewritten } : { instruction }) } }),
      commit(), finish());
    const item = await f.send(literal ? rewritten : instruction);
    assert.ok(!f.requests.some(isDraftWriter));
    assert.equal(f.draft()?.text, literal ? rewritten : draft);
    if (!literal) assert.match(item.text, /未能核对|未核实|读取失败/);
    assert.deepEqual(f.sends, []);
  });
}

test("reissuing a grant during the retry stops the turn before another model request", async t => {
  const f = fixture(t);
  f.onRead(() => {
    if (f.reads.length === 1) throw Error("transient");
    f.revoke();
    grant(f.assistant, f.agent);
  });
  f.enqueue(review(), review(), finish());
  const item = await f.send("核对最新的原话。");
  assert.equal(f.reads.length, 2);
  assert.equal(f.requests.length, 2);
  assert.ok(!item.sources?.length);
  assert.doesNotMatch(JSON.stringify(item), /已核对两个版本/);
  assert.deepEqual(f.sends, []);
});

for (const variant of ["arrived", "future", "invalid", "wrong-session"] as const) {
  test("retry validates the actual returned page at read time · " + variant, async t => {
    const f = fixture(t);
    const reply = f.events[1]!;
    assert.ok(reply.kind === "assistant_message");
    f.onRead(() => {
      if (f.reads.length === 1) throw Error("transient");
      f.advance(1000);
      reply.text = "重连期间的新回信";
      reply.ts += variant === "future" ? 1001 : variant === "invalid" ? NaN : 1000;
      if (variant === "wrong-session") reply.session = "another";
    });
    f.enqueue(review(), review(f.agent.key), finish());
    const item = await f.send("重新核对对方的原话。");
    assert.equal(f.reads.length, 2);
    assert.equal(f.requests.length, 3);
    assert.equal(result(f.requests[2]!).content.includes(reply.text), variant === "arrived");
    assert.equal(item.text.includes(reply.text), variant === "arrived");
    assert.equal(!!item.sources?.length, variant === "arrived");
    assert.deepEqual(f.sends, []);
  });
}

test("a batch keeps its twelve-read budget across failures, exact-key retries and later pages", async t => {
  const f = fixture(t);
  for (let i = 1; i <= 12; i++) {
    const deviceId = "demo" + i;
    const agent = { ...f.agent, key: deviceId + "/runtime:s", deviceId };
    f.agents.push(agent);
    grant(f.assistant, agent);
  }
  f.onRead(() => { if (f.reads.length === 1) throw Error("transient"); });
  f.enqueue(review(), review(f.agent.key), review(), finish());
  const item = await f.send("看看各自的原话。");
  const [first, second, third] = f.requests.slice(1).map(req => JSON.parse(result(req).content));
  assert.deepEqual([first.omitted, first.sources.length, first.retry], [1, 11, [f.agent.key]]);
  assert.deepEqual([second.omitted, second.sources.length, second.sources[0].agent], [0, 1, f.agent.key]);
  assert.deepEqual([third.omitted, third.sources.length, third.sources[0].source], [0, 1, 13]);
  const keys = f.agents.map(a => a.key);
  assert.deepEqual(f.reads, [...keys.slice(0,12), f.agent.key, keys[12]]);
  assert.equal(item.sources?.length, 13);
  assert.doesNotMatch(item.text, /未核实|读取失败|没有读取/);
});

test("a failed expansion does not remove a sibling or let the original number silently change owner", async t => {
  const steps = [review("游戏"), expand(), tool("finish_turn", { sources: [1] }), tool("finish_turn", { sources: [2] })];
  const f = await setup(t, () => steps.shift()!);
  allow(f.a, f.agents[0]!);
  allow(f.a, f.agents[1]!);
  f.hooks.onRead = () => { if (f.reads.length === 3) throw Error("transient"); };
  const item = await f.text("看看游戏的两边都说了什么。");
  assert.deepEqual(f.reads, ["s0", "s1", "s0"]);
  assert.equal(result(f.requests[3]!).is_error, true);
  assert.deepEqual(item.sources?.map(s => s.event), ["as1"]);
  assert.ok(!item.text.includes(event));
  assert.match(item.text, /配音已归档/);
  assert.match(item.text, /1 个会话读取失败/);
});

for (const change of ["clock", "grant"] as const) {
  test("the recovered observation must still be valid when published · " + change, async t => {
    const f = fixture(t);
    f.onRead(() => { if (f.reads.length === 1) throw Error("transient"); });
    f.enqueue(review(), review(f.agent.key), req => {
      assert.match(result(req).content, /已核对两个版本/);
      if (change === "clock") f.advance(-1);
      else grant(f.assistant, f.agent);
      return finish();
    });
    const item = await f.send("看看原话。");
    assert.equal(f.pending(), 0);
    assert.equal(f.reads.length, 2);
    assert.ok(!item.sources?.length);
    assert.doesNotMatch(item.text, /已核对两个版本/);
    assert.deepEqual(f.sends, []);
  });
}
