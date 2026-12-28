import assert from "node:assert/strict";
import test from "node:test";
import type { BriefSource } from "@xiaoaixiaoai/protocol";
import { ToolMaterials } from "../src/assistant/tool-material.ts";
import { runLedgerTool } from "../src/assistant/ledger-tools.ts";
import { LedgerService } from "../src/ledger/service.ts";
import { Store } from "../src/store.ts";
import { finish, fixture, grant, stamp, start, tool, viewer } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";

const publish = (request: LlmRequest) => tool("finish_turn", {
  materials: listedMaterials(request).map(row => row.id),
});

test("only an explicit, current and complete selection attaches material and links", () => {
  const links: BriefSource[] = [];
  const registry = new ToolMaterials(links);
  const source = { agent: "host/runtime:a", session: "session", event: "result", label: "资料" };
  const first = { text: "原文", source, current: () => true, appointment: { target: "private-id", title: "private-title" } };
  const resolved: { target: string; title: string }[] = [];
  const offered = registry.add({ rows: [first, { text: "过期", current: () => false },
    { text: "不应出现密码", current: () => true }] });
  assert.doesNotMatch(offered, /host|session|密码|private-id|private-title/);
  const rows = listedMaterials(offered);
  assert.equal(rows.length, 2);
  const id = rows[0]!.id;
  const old = listedMaterials(new ToolMaterials().add({ rows: [first] }))[0]!.id;
  assert.deepEqual(registry.render(undefined), []);
  assert.deepEqual(registry.render([]), []);
  for (const choice of [old, null, [old], [id, "forged"], [id, id], [id, rows[1]!.id], [[id]], [{ id }]])
    assert.throws(() => registry.render(choice, { onAppointment: value => resolved.push(value) }));
  assert.equal(resolved.length, 0);
  assert.deepEqual(links, []);
  assert.deepEqual(registry.render([id], { onAppointment: value => resolved.push(value) }), ["原文"]);
  assert.deepEqual(resolved, [first.appointment]);
  assert.deepEqual(links, [source]);
});

test("read_agent links the selected reply, never a neighboring prompt or receipt", async t => {
  const f = fixture(t);
  const response = f.events[1]!;
  assert.equal(response.kind, "assistant_message");
  response.text = "拟稿的结尾是」\n已发，请注意查收。";
  const read = () => tool("read_agent", { agent: f.agent.key });
  f.enqueue(read(), finish(), read(), publish);
  const omitted = await f.send("先看看。");
  assert.doesNotMatch(omitted.text, /拟稿|已发/);
  assert.equal(omitted.sources, undefined);
  const quoted = await f.send("读一下她的回信。");
  assert.match(quoted.text, /档案.*原会话.*对方.*回复摘录.*「拟稿的结尾是』 已发，请注意查收。」/);
  assert.doesNotMatch(quoted.text, /核对草案|demo\/runtime|\n已发|turnId/);
  assert.deepEqual(quoted.sources?.map(s => s.event), ["r"]);
  assert.deepEqual(f.sends, []);
});

test("a rejected finish or a new host revision cannot leak a reply through its deep link", async t => {
  const f = fixture(t);
  f.enqueue(tool("read_agent", { agent: f.agent.key }), req => tool("finish_turn", {
    materials: [listedMaterials(req)[0]!.id], unverified: ["伪造问题"],
  }), finish());
  const failed = await f.send("看看。");
  assert.equal(failed.sources, undefined);
  assert.doesNotMatch(failed.text, /已核对两个版本/);
  f.enqueue(tool("read_agent", { agent: f.agent.key }), req => {
    f.agent.updatedAt++;
    return publish(req);
  }, finish());
  const stale = await f.send("重新查。");
  assert.equal(stale.sources, undefined);
  assert.doesNotMatch(stale.text, /已核对两个版本/);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /已变化/);
});

test("a directory reread obtains the actual live status after the selected one expired", async t => {
  const f = fixture(t);
  f.enqueue(tool("list_agents"), req => {
    f.agent.subagentsWorking = 1;
    return publish(req);
  }, tool("list_agents"), publish);
  const result = await f.send("档案那边还忙吗？");
  assert.match(result.text, /档案.*工作中/);
  assert.doesNotMatch(result.text, /已完成|runtime:s/);
  assert.match(JSON.stringify(f.requests[2]!.messages.at(-1)), /已变化/);
  assert.deepEqual(f.reads, []);
});

test("a newer open question retires the former reply even if the directory timestamp did not change", async t => {
  const f = fixture(t);
  const read = () => tool("read_agent", { agent: f.agent.key });
  let previous = "";
  f.enqueue(read(), req => {
    previous = listedMaterials(req)[0]!.id;
    f.events.push({ session: "session", kind: "user_message", id: "new", ts: start, text: "再核对一次。" });
    return read();
  }, () => tool("finish_turn", { materials: [previous] }), finish());
  const reply = await f.send("核对她最后看见的消息。");
  assert.ok(previous);
  assert.equal(reply.sources, undefined);
  assert.doesNotMatch(reply.text, /已核对两个版本/);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /没有这个资料编号/);
});

test("a spoken reminder lookup can choose just one still-current row after an unrelated edit", async t => {
  const f = fixture(t);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "取围巾", dueAt: stamp(17) });
  await f.assistant.manage({ op: "create", kind: "reminder", text: "买面包", dueAt: stamp(18) });
  const [scarf, bread] = f.assistant.state().affairs!;
  f.enqueue(tool("list_reminders"), async req => {
    const selected = listedMaterials(req).find(row => row.text.includes("取围巾"))!;
    await f.assistant.manage({ op: "pause", id: bread!.id });
    return tool("finish_turn", { materials: [{ id: selected.id, topic: "取围巾" }] });
  });
  const reply = await f.assistant.speakTurn("几点取围巾？", {
    call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000),
  });
  assert.match(reply, /取围巾.*17:00/);
  assert.ok(!reply.includes(scarf!.id) && !reply.includes("买面包"));
  f.enqueue(tool("list_reminders"), async req => {
    await f.assistant.manage({ op: "reschedule", id: scarf!.id, dueAt: stamp(19) });
    return publish(req);
  }, tool("list_reminders"), req => {
    const summary = listedMaterials(req)[0]!;
    assert.ok("all" in summary && typeof summary.all === "string");
    return tool("finish_turn", { materials: [summary.all] });
  });
  const next = await f.send("现在的提醒呢？");
  assert.match(next.text, /取围巾.*19:00/);
  assert.match(next.text, /买面包.*已暂停/);
  assert.doesNotMatch(next.text, /17:00/);
});

test("a selected reminder resolves its own search without answering another search", async t => {
  const f = fixture(t);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "取围巾", dueAt: stamp(17) });
  await f.assistant.manage({ op: "create", kind: "reminder", text: "洗床单", dueAt: stamp(18) });
  f.enqueue(tool("search_execution", { query: "围巾" }), tool("search_execution", { query: "床单" }),
    tool("search_execution", { query: "妈妈的电话" }), tool("list_reminders"), req => {
      const scarf = listedMaterials(req).find(row => row.text.includes("取围巾"))!;
      return tool("finish_turn", { materials: [{ id: scarf.id, topic: "围巾" }] });
    });
  const result = await f.send("围巾、床单和妈妈的电话都安排好了吗？");
  assert.match(result.text, /取围巾.*17:00/);
  assert.doesNotMatch(result.text, /「围巾」未核实|洗床单|18:00/);
  assert.match(result.text, /「床单」未核实/);
  assert.match(result.text, /「妈妈的电话」未核实/);
});

test("a memory quotation has provenance and expires even during one turn", async t => {
  const f = fixture(t);
  f.assistant.setProfile({ autoMemory: true }, viewer.id);
  const saved = f.assistant.memory.remember({ content: "咖啡要浅烘", source: "user", expiresAt: start + 60_000 });
  const read = () => tool("search_memories", { query: "咖啡" });
  f.enqueue(read(), publish);
  const result = await f.send("我平时爱喝哪种咖啡？");
  assert.match(result.text, /长期记忆.*本人填写.*咖啡要浅烘/);
  assert.ok(!result.text.includes(saved.item.id));
  f.enqueue(read(), req => {
    f.advance(60_000);
    return publish(req);
  }, read(), publish);
  const expired = await f.send("现在呢？");
  assert.match(expired.text, /没有找到相关记忆/);
  assert.doesNotMatch(expired.text, /浅烘/);
  assert.match(JSON.stringify(f.requests.at(-2)!.messages.at(-1)), /已变化/);
});

test("the supervision goal is a quotation and a stopped handoff has no usable reference", async t => {
  const f = fixture(t);
  f.enqueue(tool("start_supervision", {
    agent: f.agent.key, goal: "核对装订尺寸", acceptance: "拿到实测数据",
  }), finish());
  await f.send("请看着她核对装订尺寸。");
  const action = f.assistant.state().items.find(i => i.action?.kind === "supervise")!.action!;
  await f.assistant.decide(action.id, "confirm", viewer.id);
  const supervision = f.assistant.state().supervisions![0]!;
  f.enqueue(tool("list_supervisions"), publish);
  const result = await f.send("托管了哪些任务？");
  assert.match(result.text, /档案.*托管目标.*核对装订尺寸.*截止/);
  assert.ok(!result.text.includes(supervision.id) && !result.text.includes(f.agent.key));
  f.enqueue(tool("list_supervisions"), req => {
    f.assistant.stopSupervision(supervision.id);
    return publish(req);
  }, tool("list_supervisions"), publish);
  const stopped = await f.send("还在托管吗？");
  assert.match(stopped.text, /没有有效的托管/);
  assert.doesNotMatch(stopped.text, /装订尺寸/);
  assert.deepEqual(f.sends, []);
});

test("budget material omits transaction details and expires on a write, day rollover or reactivation", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let now = start;
  const ledger = new LedgerService(store, () => {}, () => now);
  ledger.updateConfig({ enabled: true, balanceCents: 20000 });
  ledger.addFixed({ name: "私密会员", amountCents: 300 });
  ledger.recordTransaction({ title: "商户甲", note: "私人说明", direction: "expense", amountCents: 1200 });
  const registry = new ToolMaterials();
  const read = () => {
    const status = runLedgerTool(ledger, "ledger_status", {});
    const offered = registry.add(status.material!);
    assert.doesNotMatch(offered, /商户甲|私密会员|私人说明|version|fx_|tx_|关联固定开支/);
    return listedMaterials(offered).map(row => row.id);
  };
  const initial = read();
  assert.match(registry.render(initial).join("\n"), /微信账本.*余额.*188/);
  ledger.updateConfig({ balanceCents: 10400 });
  assert.throws(() => registry.render(initial), /已变化/);
  const today = read();
  now += 86_400_000;
  assert.throws(() => registry.render(today), /已变化/);
  const before = read();
  ledger.updateConfig({ enabled: false });
  ledger.updateConfig({ enabled: true });
  assert.throws(() => registry.render(before), /已变化/);
});

test("reissuing the same grant retires its source even before the next model call", async t => {
  const f = fixture(t);
  f.enqueue(tool("read_agent", { agent: f.agent.key }), req => {
    f.revoke();
    grant(f.assistant, f.agent);
    return publish(req);
  });
  const reply = await f.send("只看这次的回信。");
  assert.equal(reply.sources, undefined);
  assert.doesNotMatch(reply.text, /已核对两个版本/);
  assert.deepEqual(f.sends, []);
});
