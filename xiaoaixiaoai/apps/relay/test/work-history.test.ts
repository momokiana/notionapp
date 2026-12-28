import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { AssistantWork } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, time, tool, viewer, start } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const old = "去菜市买南瓜饼", name = "菜市买红糖糍粑";
const ask = (text: string, prior?: AssistantWork, recipient?: string) => tool("ask_owner", {
  need: "defer", focus: text, parts: [{ text, purpose: recipient ? "message" : "life",
    ...(recipient && { recipients: [recipient] }), ...(prior && !recipient && { conditions: [] }),
    ...(prior && { source: { id: prior.id, version: prior.version } }) }],
});
const find = (query: string) => tool("search_work", { query });
const selected = (req: LlmRequest) => tool("finish_turn", { materials: listedMaterials(req).map(row => row.id) });
const head = (a: Assistant) => a.state(viewer.id).works![0]!;

async function rename(f: ReturnType<typeof fixture>) {
  f.enqueue(ask(old));
  await f.send("明天" + old + "，时间没定。");
  const earlier = head(f.assistant);
  f.enqueue(ask(name, earlier));
  await f.send("南瓜饼改成" + name + "，时间等我定。");
  const changed = head(f.assistant);
  assert.equal(changed.id, earlier.id);
  assert.ok(changed.version > earlier.version);
  assert.equal(changed.title, name);
  assert.ok(!JSON.stringify(f.store.listAssistantWork()).includes(old));
  return changed;
}

test("the old name can explain a change after restart but cannot be selected for another reminder", async t => {
  const f = fixture(t, []);
  const changed = await rename(f);
  f.assistant.close();
  const inputs: LlmRequest[] = [];
  const steps: Array<LlmResult | ((req: LlmRequest) => LlmResult)> = [
    plan({ life: [{ op: "reminder", text: name, source: { id: changed.id, version: changed.version },
      at: "2026-01-06T15:00", basis: [{ authored: "明天下午三点" }] }] }),
    commit(), finish(), tool("search_execution", { query: "南瓜饼" }), find("南瓜饼"),
    req => tool("finish_turn", { materials: listedMaterials(req)
      .filter(row => !row.text.includes("明天下午三点")).map(({ id }) => ({ id, topic: "南瓜饼" })) }),
    plan({ life: [{ op: "reminder", text: old, at: time(16) }] }), finish(),
  ];
  const a = new Assistant({
    store: f.store, now: () => start + 60 * 60_000,
    llm: async req => {
      inputs.push(structuredClone({ ...req, signal: undefined }));
      const step = steps.shift()!;
      return typeof step === "function" ? step(req) : step;
    },
    host: { agents: () => [], devices: () => [], toViewers() {}, log() {}, async call() { throw Error("no host"); } },
  });
  try {
    a.say("明天下午三点。", viewer);
    await setImmediate();
    assert.equal(head(a).state, "completed");
    assert.equal(head(a).id, changed.id);
    assert.equal(a.state().affairs?.[0]?.dueAt, Date.parse("2026-01-06T15:00+08:00"));
    assert.ok(!JSON.stringify(inputs[0]).includes(old));
    a.say("南瓜饼那条还在等我吗？", viewer);
    await setImmediate();
    const text = a.state().items.at(-1)!.text;
    assert.ok(text.includes(old) && text.includes(name) && text.includes("旧版本不再等待办理"), text);
    assert.doesNotMatch(text, /未核实|已发送|已完成/);
    const menu = listedMaterials(inputs[5]!);
    const quotes = menu.filter(row => row.text.includes("明天下午三点"));
    assert.equal(quotes.length, 1, JSON.stringify(menu));
    assert.equal(menu.length - quotes.length, 1);
    assert.match(quotes[0]!.text, /说过「明天下午三点」。当前提醒「菜市买红糖糍粑」已保存.*15:00/);
    const record = a.state().affairs![0]!;
    assert.ok(menu.every(row => "target" in row && row.target === record.id &&
      "version" in row && row.version === record.version));
    assert.doesNotMatch(text, /明天下午三点/);
    a.say("再看看还有什么。", viewer);
    await setImmediate();
    assert.equal(steps.length, 0);
    assert.deepEqual(a.state().affairs?.map(a => a.text), [name]);
    assert.equal(a.state(viewer.id).works!.length, 1);
  } finally { a.close(); }
});

test("a canceled work record answers only its own explicit search and needs a selected record", async t => {
  const f = fixture(t, []);
  f.enqueue(ask(old));
  await f.send(old + "几点没定。");
  const job = head(f.assistant);
  f.assistant.controlWork(viewer.id, { id: job.id, version: job.version, op: "cancel" });
  f.enqueue(find("南瓜饼"), selected, find("南瓜饼"), finish(), find("南瓜饼"), selected);
  assert.ok(!(await f.send("妈妈电话那一条呢？")).text.includes(old));
  assert.ok(!(await f.send("南瓜饼呢？")).text.includes(old));
  const answer = await f.send("南瓜饼取消了吗？");
  assert.match(answer.text, /去菜市买南瓜饼.*已取消/);
  assert.doesNotMatch(answer.text, /未核实|已保存/);
  assert.deepEqual(f.assistant.state().affairs, []);
});

test("a lookup cannot survive a changed job, expose another device's work or attach a different search", async t => {
  const f = fixture(t, []);
  const changed = await rename(f);
  const phone = f.store.createDevice({ name: "second", kind: "viewer" }).device;
  f.enqueue(find("南瓜饼"), selected);
  assert.ok(!(await f.send("南瓜饼那条呢？", phone)).text.includes(old));
  f.enqueue(find("南瓜饼"), req => {
    const chosen = selected(req);
    f.assistant.controlWork(viewer.id, { id: changed.id, version: changed.version, op: "pause" });
    return chosen;
  });
  f.assistant.say("南瓜饼那条还在等时间吗？", viewer);
  await setImmediate();
  assert.equal(head(f.assistant).state, "paused");
  assert.ok(!f.assistant.state().items.at(-1)!.text.includes(old));
  assert.deepEqual(f.sends, []);
});

test("a previous private name is retired permanently on loss of its grant", async t => {
  const f = fixture(t);
  const other = { ...f.agent, key: "demo/runtime:b", sessionKey: "next", title: "校样" };
  f.agents.push(other);
  grant(f.assistant, other);
  f.enqueue(tool("ask_owner", { need: "recipient", parts: [
    { purpose: "message", text: "换成白封皮", recipients: [f.agent.key, other.key] },
  ] }));
  await f.send("告诉档案或校样换成白封皮，等我选好人。");
  const prior = head(f.assistant);
  f.enqueue(ask("改成蓝封皮", prior, other.key));
  await f.send("改给校样说，改成蓝封皮。");
  const next = head(f.assistant);
  assert.equal(next.id, prior.id);
  assert.equal(next.title, "改成蓝封皮");
  f.enqueue(find("白封皮"), selected);
  assert.match((await f.send("白封皮那句呢？")).text, /换成白封皮.*改成蓝封皮/);
  f.revoke();
  grant(f.assistant, f.agent);
  f.enqueue(find("白封皮"), selected);
  const reply = await f.send("白封皮那句呢？");
  assert.ok(!reply.text.includes("换成白封皮"));
  assert.equal(listedMaterials(f.requests.at(-1)!).length, 0);
  assert.equal(head(f.assistant).title, "改成蓝封皮");
  assert.deepEqual(f.sends, []);
});

test("a single turn can answer old, pending, paused and taken names, without presenting them as executions", async t => {
  const f = fixture(t, []);
  const changed = await rename(f);
  for (const title of ["取雨伞", "收快递"]) {
    f.enqueue(tool("ask_owner", { need: "defer", parts: [{ purpose: "life", text: title, source: "new" }] }));
    await f.send(title);
    const job = f.assistant.state(viewer.id).works!.find(j => j.title === title)!;
    f.assistant.controlWork(viewer.id, { id: job.id, version: job.version, op: title === "收快递" ? "takeover" : "pause" });
  }
  const terms = ["南瓜饼", "糍粑", "雨伞", "快递"];
  const ids: string[] = [];
  f.enqueue(find(terms[0]!), ...terms.map((_, i) => (req: LlmRequest) => {
    const rows = listedMaterials(req);
    assert.equal(rows.length, 1);
    ids.push(rows[0]!.id);
    return i < terms.length - 1 ? find(terms[i + 1]!) : tool("finish_turn", { materials: ids });
  }));
  const result = await f.send(terms.join("、") + "都还在等我吗？");
  assert.match(result.text, /南瓜饼.*改为.*糍粑/);
  assert.match(result.text, /糍粑」还在等你补充/);
  assert.match(result.text, /雨伞」已暂停/);
  assert.match(result.text, /快递」已交由你接手/);
  assert.doesNotMatch(result.text, /已发送|已保存|未核实/);
  assert.equal(result.replyOrigin, "records");
  assert.deepEqual(f.assistant.state().affairs, []);
  f.enqueue(find("糍粑"), req => {
    assert.equal(listedMaterials(req).length, 0);
    return finish();
  });
  assert.ok(!(await f.send("洗衣服呢？")).text.includes(name));
  f.enqueue(tool("search_work"), req => {
    const [count, ...rows] = listedMaterials(req);
    assert.match(count!.text, /本端当前可查的未办结委托共 3 项/);
    assert.ok(!count!.text.includes(old));
    assert.equal(rows.length, 3);
    assert.ok(!JSON.stringify(rows).includes(old));
    return tool("finish_turn", { materials: [changed.id] });
  }, finish());
  assert.ok(!(await f.send("还有哪些事挂着？")).text.includes(name));
  assert.equal(f.pending(), 0);
});

test("a live observation is invalid once its version changes, even within the same turn", async t => {
  const f = fixture(t, []);
  const job = await rename(f);
  f.enqueue(find("糍粑"), req => {
    const rows = listedMaterials(req);
    assert.match(rows[0]!.text, /等你补充/);
    return tool("control_work", { id: job.id, version: job.version, op: "pause" });
  }, () => selected(f.requests.at(-2)!), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /所选资料已变化/);
    return finish();
  });
  const answer = await f.send("查一下糍粑，然后先暂停。");
  assert.doesNotMatch(answer.text, /等你补充/);
  assert.match(answer.text, /已暂停/);
  assert.equal(f.pending(), 0);
});
