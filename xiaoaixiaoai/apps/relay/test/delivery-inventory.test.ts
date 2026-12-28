import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { Agent, AssistantAction, AssistantItem, Delivery } from "@xiaoaixiaoai/protocol";
import { ExecutionFacts } from "../src/assistant/execution-facts.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { ToolMaterials } from "../src/assistant/tool-material.ts";
import { finish, fixture, grant, showExecution, start, tool, viewer } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const query = "谁已经收到了";
const question = query + "？哪些还不确定？";
const body = "请保留第二卷的扉页。";
const all = { query, deliveries: "all" };
const same = (target: string) => ({ query, deliveries: "same_body", target });
const search = (input: Record<string, unknown> = all) => tool("search_execution", input);
const show = (...materials: string[]) => tool("finish_turn", { materials });
const first = (request: LlmRequest) => listedMaterials(request)[0]!;
function list(request: LlmRequest) {
  const summary = first(request);
  assert.ok("list" in summary && typeof summary.list === "string");
  return show(summary.list);
}
function page(request: LlmRequest) {
  const content = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
  return JSON.parse(content[0].content.split("\n").find(line => line.startsWith("{"))!);
}

test("a dialogue yields to a scoped receipt inventory, without reading, repeating or authenticating a nearby reply", async t => {
  const f = fixture(t, ["read"]);
  const other = { ...f.agent, title: "配音", key: "demo/runtime:voice", localId: "voice" };
  f.agents.push(other);
  grant(f.assistant, other, ["read"]);
  await f.schedule("给档案捎话，" + body, { work: { ref: "档案", message: body } });
  const target = f.draft()!.id;
  await f.assistant.decide(target, "confirm", viewer.id);
  await f.assistant.decide(target, "confirm", viewer.id);
  await f.schedule("给配音捎话，" + body, { work: { ref: "配音", message: body } });
  assert.equal(f.draft()?.agent, other.key);
  const before = f.reads.length;
  f.enqueue(search(same(target)), list);
  const result = await f.send(question);
  assert.match(result.text, /正文完全相同.*共 2 条.*原会话已接收 1 条.*未发送 1 条.*窗口显示未核实/);
  assert.match(result.text, /「档案」.*已接收.*原文和同轮回信未核实/);
  assert.match(result.text, /「配音」.*草稿待你确认，未发送/);
  assert.equal(result.replyOrigin, "records");
  assert.equal(result.sources, undefined);
  assert.deepEqual(page(f.requests.at(-1)!).counts, { total: 2, accepted: 1, uncertain: 0, unsent: 1 });
  assert.ok(!JSON.stringify(page(f.requests.at(-1)!)).includes(body));
  assert.equal(f.reads.length, before);
  assert.equal(f.sends.length, 1);

  f.events.push({ kind: "user_message", id: "msg", ts: start, session: "session", turnId: "sent", text: body },
    { kind: "assistant_message", id: "reply", ts: start, session: "session", turnId: "sent", text: "我来保留。" });
  f.enqueue(tool("read_execution", { target, subject: "档案" }), finish());
  const read = await f.send("档案的原文和回信呢？");
  assert.deepEqual(read.sources?.map(s => s.event), ["msg", "reply"]);
  f.enqueue(search(), list);
  const spoken = await f.assistant.speakTurn(question, { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000) });
  assert.match(spoken, /「档案」.*曾核实原文和同轮回信/);
  assert.match(spoken, /「配音」.*未发送/);
  assert.doesNotMatch(spoken, /我来保留|扉页/);
  assert.equal(f.reads.length, before + 1);
  assert.equal(f.sends.length, 1);
});

test("an invented, stale or malformed scope cannot disclose the owner inventory", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule("给档案捎话，" + body, { work: { ref: "档案", message: body } });
  const target = f.draft()!.id;
  await f.control("先不发", "pause");
  for (const invalid of [same(target), same("guessed"), { ...all, offset: -1 }]) {
    f.enqueue(search(invalid), req => {
      assert.equal(listedMaterials(req).length, 0);
      const response = req.messages.at(-1)?.content;
      assert.ok(Array.isArray(response) && response[0]?.type === "tool_result" && response[0].is_error);
      assert.ok(!JSON.stringify(response).includes(body));
      return finish();
    });
    const reply = await f.send(question);
    assert.equal(f.pending(), 0);
    assert.notEqual(reply.replyOrigin, "records");
    assert.ok(!reply.text.includes(body));
  }
  assert.equal(f.sends.length, 0);
});

test("ordinary lookups and unselected reads cannot publish or clear unrelated questions", async t => {
  const f = fixture(t);
  await f.schedule("转交档案，" + body, { work: { ref: "档案", message: body } });
  f.enqueue(search({ query: "配音" }), search(), finish());
  const result = await f.send("配音呢？" + question);
  assert.equal(listedMaterials(f.requests.at(-2)!).length, 0);
  assert.equal(listedMaterials(f.requests.at(-1)!).length, 1);
  assert.match(result.text, /配音.*未核实/);
  assert.doesNotMatch(result.text, /代发记录.*共|档案|待你确认/);
  f.enqueue(search({ query: "配音" }), search(), req => show(first(req).id));
  const count = await f.send("配音呢？" + question);
  assert.match(count.text, /共 1 条，未发送 1 条/);
  assert.match(count.text, /配音.*未核实/);
  assert.doesNotMatch(count.text, /档案|扉页/);
  assert.deepEqual(f.sends, []);
});

for (const via of ["text", "voice", "count", "changed", "offered"] as const) {
  test("only an actually displayed version supports a follow-up about its former approval · " + via, async t => {
    const f = fixture(t);
    await f.schedule("给档案带句话，" + body, { work: { ref: "档案", message: body } });
    const amended = "给我留一份七页的试印样。";
    const original = f.draft()!.id;
    f.assistant.editDraft(original, amended);
    const target = f.draft()!.id;
    assert.notEqual(target, original);
    const say = async (text: string) => via === "voice"
      ? f.assistant.speakTurn(text, { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000) })
      : (await f.send(text)).text;
    f.enqueue(search(), via === "count" ? req => show(first(req).id) : via === "offered" ? finish() : list);
    const summary = await say(question);
    assert.ok(!summary.includes(amended));
    if (via === "changed") f.assistant.editDraft(target, amended);
    const version = f.draft()!.id;
    const follow = "改稿前那条还能发出去吗";
    const quoted = via === "text" || via === "voice";
    f.enqueue(tool("read_execution", { target: version, subject: amended, via: "context" }), req => {
      const row = page(req);
      assert.equal(row.priorApprovals, "invalidated");
      assert.equal(row.publishable, false);
      assert.equal(!!row.material, quoted);
      return quoted ? showExecution(version, { context: follow })(req) : tool("finish_turn", { unverified: [follow] });
    });
    const answer = await say(follow + "？");
    if (quoted) assert.match(answer, /如果你说的.*旧确认已失效.*只有这版草稿等待你确认，尚未发送/);
    else assert.doesNotMatch(answer, /旧确认已失效|七页|待你确认/);
    assert.equal(f.pending(), 0);
    assert.deepEqual(f.sends, []);
  });
}

test("only members of a selected page are disclosed even if all pages were read", () => {
  const { add, inspect, materials } = records();
  for (let i = 0; i < 23; i++) add("pending");
  const one = inspect();
  const two = inspect({ ...all, offset: one.page.nextOffset });
  const disclosed: string[] = [];
  const observer = { onDeliveryCard(card: string) { disclosed.push(card); } };
  materials.render([one.choice.id], observer);
  assert.deepEqual(disclosed, []);
  materials.render([two.choice.list], observer);
  assert.deepEqual(disclosed, two.page.candidates.map(c => c.target.replace("version", "card")));
});

test("a revised card invalidates the same-body material even if counts and wording stay identical", async t => {
  const f = fixture(t);
  await f.schedule("转交档案，" + body, { work: { ref: "档案", message: body } });
  const target = f.draft()!.id;
  f.enqueue(search(same(target)), req => {
    f.assistant.editDraft(target, body);
    return list(req);
  }, req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
    return search(same(target));
  }, req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /无法查同文/);
    return search(same(f.draft()!.id));
  }, list);
  const result = await f.send(question);
  assert.equal(f.pending(), 0);
  assert.notEqual(f.draft()!.id, target);
  assert.match(result.text, /同文|正文完全相同/);
  assert.equal(result.text.match(/待你确认/g)?.length, 1);
  assert.deepEqual(f.sends, []);
});

test("fresh readback invalidates an older count and the rechecked list keeps the individual jump links", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule("转交档案，" + body, { work: { ref: "档案", message: body } });
  const target = f.draft()!.id;
  await f.assistant.decide(target, "confirm", viewer.id);
  f.events.push({ kind: "user_message", id: "msg", ts: start, session: "session", turnId: "sent", text: body },
    { kind: "assistant_message", id: "reply", ts: start, session: "session", turnId: "sent", text: "我来保留。" });
  let previous = "";
  f.enqueue(search(), req => {
    previous = first(req).id;
    return tool("read_execution", { target, subject: "档案" });
  }, () => show(previous), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
    return search();
  }, list);
  const result = await f.send(question + "帮我看看档案的回信。");
  assert.equal(f.pending(), 0);
  assert.match(result.text, /同轮回信摘录为「我来保留。」/);
  assert.match(result.text, /曾核实原文和同轮回信/);
  assert.doesNotMatch(result.text, /同轮回信未核实/);
  assert.deepEqual(result.sources?.map(s => s.event), ["msg", "reply"]);
  assert.equal(f.sends.length, 1);
});

test("another viewer, a reassigned original or an identical regrant cannot adopt a receipt", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule("转交档案，" + body, { work: { ref: "档案", message: body } });
  const target = f.draft()!.id;
  await f.assistant.decide(target, "confirm", viewer.id);
  const other = f.store.createDevice({ kind: "viewer", name: "other" }).device;
  const empty = async (actor = viewer) => {
    f.enqueue(search(), req => show(first(req).id));
    const result = await f.send(question, actor);
    assert.match(result.text, /共 0 条，不能据此断定/);
    assert.doesNotMatch(result.text, /已接收|档案/);
    assert.ok(!JSON.stringify(page(f.requests.at(-1)!)).includes(target));
  };
  await empty(other);
  f.agents[0] = { ...f.agent, sessionKey: "another" };
  await empty();
  f.agents[0] = f.agent;
  f.enqueue(search(), req => {
    f.revoke();
    grant(f.assistant, f.agent, ["read"]);
    return list(req);
  });
  const revoked = await f.send(question);
  assert.doesNotMatch(revoked.text, /已接收|档案/);
  await empty();
  assert.equal(f.sends.length, 1);
});

// Exercise every state and more than one page without simulating a host
// submission. The production lookup still owns eligibility and evidence.
function records() {
  const items: AssistantItem[] = [];
  const agents: Agent[] = [];
  const grants = new Map<string, number>();
  function add(state: AssistantAction["state"], receipt?: Partial<Delivery>, text = body, title = "档案") {
    const i = items.length;
    const agent: Agent = {
      title, key: "demo/runtime:" + i, localId: String(i), deviceId: "demo", harness: "codex",
      sessionKey: "thread" + i, status: "idle", source: "runtime", isShell: false, updatedAt: start,
    };
    agents.push(agent);
    grants.set(agent.key, 1);
    const item: AssistantItem = {
      id: "card" + i, agentSessionKey: agent.sessionKey, text: "", role: "assistant", ts: start,
      action: {
        id: "version" + i, state, kind: "send", agent: agent.key, device: agent.deviceId,
        grantVersion: 1, summary: "", createdAt: start, text, after: "prior",
        origin: { device: agent.deviceId, harness: agent.harness },
        delivery: { requestId: randomUUID(), status: "unknown", ...receipt },
      },
    };
    items.push(item);
    return item;
  }
  const service = new ExecutionFacts({
    items: () => items, now: () => start, affairs: () => [], reminders: () => [],
    permissions: { owner: id => id === viewer.id, check: (a, _, version) => grants.get(a.key) === version ? version : undefined },
    drafts: { belongsTo: (_, it) => it.action?.kind === "send", priorApprovals: () => undefined,
      rejectedApprovalAt: () => undefined, historicalMatch: () => undefined },
    cards: { findAction: id => items.find(it => it.action?.id === id)!, paused: it => !!it.action?.held, forViewer: it => it,
      archived: () => false, readback() { throw new Error("no readback"); } },
    view: { agents: () => agents, devices: () => [], links: () => [], affairs: () => [],
      async read() { throw new Error("no host read"); } },
  });
  const materials = new ToolMaterials();
  function inspect(input: Record<string, unknown> = all) {
    const { inventory } = service.open(viewer.id, new Map(grants), () => {});
    const { page, material } = inventory(input, question);
    return { page, choice: materials.offer(material)[0]! };
  }
  return { add, items, grants, inspect, materials, resolve: (...ids: string[]) => materials.render(ids).join("\n") };
}

test("a submission, original acceptance, prior readback and same-turn reply have separate evidence", () => {
  const { add, inspect, resolve } = records();
  add("pending");
  add("cancelled").action!.held = true;
  add("cancelled");
  add("expired");
  add("failed", { status: "rejected" });
  add("running");
  add("queued", { status: "queued" });
  add("unknown");
  add("failed");
  add("done", { status: "accepted" });
  add("done", { status: "accepted", turnId: "turn", requestId: "invalid" });
  add("done", { status: "accepted", turnId: "turn", originalId: "prior", replyId: "reply" });
  add("done", { status: "accepted", turnId: "turn", originalId: "msg", replyId: "msg" });
  add("done", { status: "accepted", turnId: "turn", originalId: "msg", replyId: "reply" });
  const { page, choice } = inspect();
  assert.deepEqual(page.counts, { total: 14, accepted: 3, uncertain: 6, unsent: 5 });
  assert.equal(page.awaitingApproval, 1);
  assert.deepEqual(page.candidates.slice(-3).map(c => c.savedReadback), ["unverified", "original", "reply"]);
  assert.equal(page.window, "unverified");
  const report = resolve(choice.list!);
  assert.match(report, /请勿重发/);
  assert.match(report, /未发送 5 条。当前待确认 1 条/);
  assert.match(report, /同名会话 1）.*待你确认/);
  assert.match(report, /同名会话 2）.*已暂停/);
  assert.match(report, /同名会话 6）.*正在提交，接收未核实/);
  assert.match(report, /同名会话 7）.*电脑已排队，接收未核实/);
  assert.equal(report.match(/曾核实原文和同轮回信/g)?.length, 1);
  assert.doesNotMatch(report, /扉页|已送达|已显示|没有回信|已读/);
  assert.doesNotMatch(JSON.stringify(page), /requestId|turnId|扉页/);
});

test("same-body membership excludes hidden and nearly identical texts, even with matching titles and times", () => {
  const { add, inspect, items, resolve } = records();
  const target = add("pending").action!.id;
  add("queued", { status: "queued" });
  const cancelled = add("cancelled");
  const expired = add("expired");
  const hidden = add("pending", undefined, "密码相关信息", "访问令牌");
  const different = add("pending", undefined, body + " ");
  const { page, choice } = inspect(same(target));
  assert.deepEqual(page.counts, { total: 2, accepted: 0, uncertain: 1, unsent: 1 });
  for (const card of [cancelled, expired, hidden]) assert.throws(() => inspect(same(card.action!.id)), /无法查同文/);
  assert.doesNotMatch(JSON.stringify(inspect().page), /密码|访问令牌|扉页/);
  items[5] = { ...different, action: { ...different.action!, state: "unknown" } };
  assert.match(resolve(choice.list!), /共 2 条/);
  items[5] = { ...different, action: { ...different.action!, text: body, id: "new" } };
  assert.throws(() => resolve(choice.id), /资料已变化/);
});

test("the whole scope is rechecked across pages, including unseen and newly added members", () => {
  const { add, inspect, resolve, grants, items, materials } = records();
  const beforeAdmission = inspect().choice.id;
  for (let i = 1; i <= 24; i++) add("pending", undefined, body, "收件方" + i + "甲".repeat(3000));
  assert.match(resolve(beforeAdmission), /共 0 条/);
  // The directory is frozen for the turn. A new card in an already
  // admitted conversation must invalidate even a previously empty result.
  const incoming = items.splice(0);
  const empty = inspect().choice.id;
  items.push(...incoming);
  items.push(items[0]!);
  assert.throws(() => resolve(empty), /资料已变化/);
  const a = inspect(), b = inspect({ ...all, offset: a.page.nextOffset });
  assert.equal(a.page.counts.total, 24);
  assert.equal(a.page.nextOffset, 20);
  assert.equal(b.page.nextOffset, undefined);
  assert.ok(JSON.stringify(a.page).length + JSON.stringify(a.choice).length < 32_000);
  assert.doesNotMatch(resolve(a.choice.list!), /收件方24/);
  const report = resolve(a.choice.id, a.choice.list!, b.choice.list!, inspect({ ...all, offset: 10 }).choice.list!);
  assert.equal(report.match(/共 24 条/g)?.length, 1);
  assert.equal(report.match(/草稿待你确认/g)?.length, 24);
  assert.match(report, /24\/24 .*收件方24/);
  let published = 0;
  const track = { onDeliveryCard() { published++; } };
  materials.render([], track);
  assert.equal(published, 0);
  materials.render([a.choice.id, a.choice.list!, b.choice.list!], track);
  assert.equal(published, 24);
  grants.delete(items[23]!.action!.agent!);
  assert.throws(() => materials.render([a.choice.list!, b.choice.list!], track), /资料已变化/);
  assert.equal(published, 24);
  for (const id of [a.choice.id, a.choice.list!, b.choice.list!]) assert.throws(() => resolve(id), /资料已变化/);
});

test("an invalid scope never falls back to all recipients", () => {
  const { add, inspect } = records();
  const target = add("pending").action!.id;
  for (const invalid of [
    { query: "捏造" }, { query: "" }, { deliveries: "unknown" }, { deliveries: "same_body" },
    { deliveries: "same_body", target: " " }, { target }, { offset: -1 }, { offset: 1.5 },
  ]) assert.throws(() => inspect({ ...all, ...invalid }));
});
