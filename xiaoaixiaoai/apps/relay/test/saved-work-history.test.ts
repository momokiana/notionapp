import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { Group } from "../src/assistant/work-book.ts";
import type { StoredAffair } from "../src/assistant/agenda.ts";
import { commit, finish, plan, tool } from "./commitment-fixture.ts";
import { owner, workspace } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

const initial = "买面包", intermediate = "去取快递", saved = "去买药盒", current = "买药";
const search = (query = initial) => tool("search_execution", { query });
const work = (query = initial) => tool("search_work", { query });
const timeQuote = (m: { text: string }) => m.text.includes("说过「下午五点一刻」");
const select = (req: LlmRequest) =>
  tool("finish_turn", { materials: listedMaterials(req).filter(m => !timeQuote(m)).map(m => m.id) });
type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);

async function prepare(t: TestContext) {
  const queue: Step[] = [];
  const f = workspace(t, async req => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected model call");
    return typeof next === "function" ? next(req) : next;
  });
  const say = async (text: string, steps: Step[], actor = owner) => {
    queue.push(...steps);
    f.assistant.say(text, actor);
    await setImmediate();
    const result = f.assistant.state().items.at(-1)!;
    assert.equal(queue.length, 0, result.text);
    assert.equal(result.role, "assistant");
    return result.text;
  };
  const source = () => {
    const { id, version } = f.assistant.state(owner.id).works![0]!;
    return { id, version };
  };
  const row = () => f.assistant.state().affairs![0]!;
  const edit = async (text: string, actor = owner) => {
    const { id: target, version } = row();
    await say("那条改成" + text + "，时间不变。", [tool("read_execution", { target, version }),
      plan({ life: [{ op: "edit", target, version, text }] }), commit(), finish()], actor);
    assert.equal(row().text, text);
    assert.equal(row().id, target);
  };
  await say("先留着买面包，时间回头定。另一个话题保密。", [
    tool("ask_owner", { need: "defer", parts: [{ purpose: "life", text: initial }] }),
  ]);
  for (const text of [intermediate, saved]) {
    await say("改成" + text + "，时间再说。", [
      tool("update_work", { parts: [{ purpose: "life", text, source: source(), conditions: [] }] }), finish(),
    ]);
  }
  await say("下午五点一刻提醒。", [
    plan({ life: [{ op: "reminder", text: saved, source: source(), at: "2026-04-01T17:15",
      basis: [{ authored: "下午五点一刻" }] }] }), commit(), finish(),
  ]);
  assert.equal(row().text, saved);
  assert.equal(f.assistant.state(owner.id).works![0]!.state, "completed");
  return { f, say, source, edit, row };
}

test("the appointment timeline starts at handoff even when a pending job changed names twice", async t => {
  const { f, say, edit, row } = await prepare(t);
  const lookup = () => tool("read_appointment_history", { target: row().id, version: row().version });
  const first = await say(saved + "设好前叫什么？", [lookup(), select]);
  assert.deepEqual(listedMaterials(f.history.at(-1)!), []);
  assert.doesNotMatch(first, /买面包|去取快递/);
  await edit(current);
  f.restart();
  const answer = await say(current + "这条提醒改动前是什么？", [lookup(), select]);
  assert.match(answer, /上次改动前是「去买药盒」.*17:15/);
  assert.doesNotMatch(answer, /买面包|去取快递|保密/);
});

test("both searches take a former work name through its receipt to the current reminder after restart", async t => {
  const { f, say, edit, row } = await prepare(t);
  const before = await say("买面包去哪了？", [search(), select]);
  assert.match(before, /买面包.*去买药盒.*旧版本不再等待办理.*17:15/);
  await edit(current);
  f.restart();
  const entry = row();
  for (const lookup of [work, search]) {
    const result = await say("一开始的买面包现在怎样？", [lookup(), select]);
    assert.match(result, /买面包.*买药」.*已保存.*17:15/);
    assert.doesNotMatch(result, /未核实|去取快递|去买药盒|保密/);
    const offered = listedMaterials(f.history.at(-1)!);
    assert.deepEqual(offered.filter(timeQuote).map(m => "target" in m && m.target), lookup === work ? [entry.id] : []);
    const menu = offered.filter(m => !timeQuote(m));
    assert.equal(menu.length, 1);
    assert.deepEqual(menu[0], { id: menu[0]!.id, text: result, target: entry.id, version: entry.version });
  }
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("affairs")), /买面包|去取快递|保密/);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});

test("cross-checking the same query preserves the first citation alongside a cancellation and a different reminder", async t => {
  const { f, say, edit, row } = await prepare(t);
  await edit(current);
  const old = { target: row().id, version: row().version };
  await say("退车票待定", [tool("read_execution", old), req => tool("ask_owner", { need: "defer", parts: [{ purpose: "life", text: "退车票", retain: [old],
    addition: additionFor(req, "pending", "退车票待定") }] })]);
  const ticket = f.assistant.state(owner.id).works!.find(w => w.title === "退车票")!;
  f.assistant.controlWork(owner.id, { id: ticket.id, version: ticket.version, op: "cancel" });
  await f.assistant.manage({ op: "create", kind: "reminder", text: "取围巾", dueAt: f.now + 683 * 60000 });
  const scarf = f.assistant.state().affairs!.find(a => a.text === "取围巾")!;
  f.restart();
  const ids: string[] = [];
  const answer = await say("一开始的退车票和买面包去哪了？今晚还会提醒我取围巾吗？", [
    work("退车票"), req => { ids.push(listedMaterials(req)[0]!.id); return work(); },
    req => { ids.push(listedMaterials(req)[0]!.id); return search("取围巾"); },
    tool("read_execution", { target: scarf.id, version: scarf.version, subject: "取围巾" }),
    search(saved), search(), tool("list_reminders"), () => tool("finish_turn", { materials: ids }),
  ]);
  assert.match(answer, /退车票.*已取消/);
  assert.match(answer, /买面包.*买药」.*17:15/);
  assert.match(answer, /取围巾.*19:23/);
  assert.doesNotMatch(answer, /未核实|去买药盒|去取快递/);
});

test("selected work and saved titles compose once per target, never attaching the same-name neighbor", async t => {
  const { f, say, edit, row } = await prepare(t);
  await edit(current);
  const target = row().id;
  await f.assistant.manage({ op: "pause", id: target });
  await f.assistant.manage({ op: "create", kind: "reminder", text: saved, dueAt: f.now + 7200000 });
  f.restart();
  const ids: string[] = [];
  const remember = (req: LlmRequest) => ids.push(...listedMaterials(req).filter(m => !timeQuote(m)).map(m => m.id));
  const result = await say("买面包、去取快递和去买药盒最后是同一件事吗？买药是几点？", [
    work(), req => { remember(req); return search(intermediate); },
    req => { remember(req); return search(saved); },
    req => { remember(req); return tool("read_execution", { target, subject: current }); },
    () => tool("finish_turn", { materials: ids }),
  ]);
  assert.equal(ids.length, 3);
  assert.match(result, /买面包.*去取快递.*去买药盒.*同一条提醒.*买药」/);
  assert.equal(result.match(/17:15/g)?.length, 1, result);
  assert.match(result, /已暂停/);
  assert.doesNotMatch(result, /未核实|10:00|已保存/);
  await f.assistant.manage({ op: "cancel", id: target });
  const after = await say("买面包那一件还在吗？", [search(), select]);
  assert.match(after, /买面包.*买药」.*已取消/);
  assert.doesNotMatch(after, /去买药盒|10:00|已暂停/);
});

test("receipt metadata allows fresh inspection but cannot authorize an edit or reuse a completed job", async t => {
  const { f, say, edit, row, source } = await prepare(t);
  await edit(current);
  const entry = row();
  const text = "买牙刷";
  const change = plan({ life: [{ op: "edit", text, target: entry.id, version: entry.version }] });
  const request = "把原先买面包那件改为" + text;
  await say(request, [work(), change, commit(), finish()]);
  await say("再看看买面包", [search(), plan({ life: [
    { op: "reminder", text: initial, source: source(), at: "2026-04-01T16:00" },
  ] }), commit(), finish()]);
  assert.deepEqual(f.assistant.state().affairs, [entry]);
  await say(request, [search(), req => {
    const hit = listedMaterials(req)[0]!;
    assert.ok("target" in hit && "version" in hit);
    return tool("read_execution", { target: hit.target, version: hit.version });
  }, change, commit(), finish()]);
  assert.equal(row().text, text);
  assert.equal(row().id, entry.id);
  assert.equal(row().version, entry.version! + 1);
  const changed = await say("原先买面包呢？", [work(), async req => {
    const result = select(req);
    await f.assistant.manage({ op: "pause", id: entry.id });
    return result;
  }, finish()]);
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /所选资料已变化/);
  assert.doesNotMatch(changed, /买牙刷|已保存/);
});

test("foreign edits returning to the original title cannot splice an earlier device's receipt back in", async t => {
  const { f, say, edit } = await prepare(t);
  const phone = f.store.createDevice({ name: "phone", kind: "viewer" }).device;
  await edit(current);
  await edit(saved, phone);
  await edit("还书");
  f.restart();
  for (const actor of [owner, phone]) for (const method of [search, work]) {
    const result = await say("一开始的买面包呢？", [method(), select], actor);
    assert.match(result, /未核实/);
    assert.doesNotMatch(result, /买药|还书/);
    assert.deepEqual(listedMaterials(f.history.at(-1)!), []);
  }
});

test("legacy spans preserve an independent life receipt across unrelated permission changes, only for the author", async t => {
  const { f, say, edit } = await prepare(t);
  f.grant();
  await edit(current);
  const group = f.store.listAssistantWork<Group>()[0]!;
  for (const ref of group.jobs[0]!.names!) delete ref.following;
  f.store.writeAssistantWork([{ id: group.id, previous: group.revision, value: group }]);
  const entries = f.store.getSetting<StoredAffair[]>("affairs")!;
  for (const ref of entries[0]!.titles!.names) delete ref.following;
  f.store.putSetting("affairs", entries);
  f.restart();
  f.revoke();
  f.grant();
  const second = f.store.createDevice({ name: "other viewer", kind: "viewer" }).device;
  for (const lookup of [work, search]) {
    for (const [actor, text] of [[owner, "> 买面包\n\n其它事呢？"], [second, "买面包呢？"]] as const) {
      assert.doesNotMatch(await say(text, [lookup(), select], actor), /买药|17:15/);
      assert.deepEqual(listedMaterials(f.history.at(-1)!), []);
    }
    assert.match(await say("买面包呢？", [lookup(), select]), /买面包.*买药」.*17:15/);
  }
});

for (const gap of ["work", "handoff", "agenda", "grant", "receipt", "removed name", "work version", "agenda version"] as const) {
  test("an old name cannot bypass an interrupted chain · " + gap, async t => {
    const { f, say, edit } = await prepare(t);
    await edit(current);
    await edit("取围巾");
    if (gap === "grant" || gap === "receipt" || gap === "removed name" || gap === "work version") {
      const group = f.store.listAssistantWork<Group>()[0]!;
      const job = group.jobs[0]!;
      if (gap === "grant") job.names!.at(-1)!.grants = [[f.a.key, 555]];
      if (gap === "receipt") job.receipts = [];
      if (gap === "removed name") job.names!.pop();
      if (gap === "work version") job.names![0]!.version = job.source.version;
      f.store.writeAssistantWork([{ id: group.id, previous: group.revision, value: group }]);
    } else if (gap === "agenda version") {
      const entries = f.store.getSetting<StoredAffair[]>("affairs")!;
      entries[0]!.titles!.names[0]!.version = entries[0]!.version!;
      f.store.putSetting("affairs", entries);
    } else {
      const text = gap === "work" ? intermediate : gap === "handoff" ? saved : "那条改成" + current;
      const item = f.assistant.state().items.find(i => i.role === "user" && i.text.includes(text))!;
      f.store.putAssistantItem(item.id, item.ts, { ...item, text: item.text + "原文被替换" });
    }
    f.restart();
    for (const method of [search, work]) {
      const result = await say("买面包现在怎样了？", [method(), select]);
      assert.deepEqual(listedMaterials(f.history.at(-1)!), []);
      assert.match(result, /未核实/);
      assert.doesNotMatch(result, /取围巾|买药盒|去取快递/);
    }
    if (gap !== "agenda") {
      const retained = await say("买药的那条呢？", [search(current), req =>
        tool("finish_turn", { materials: listedMaterials(req).map(({ id }) => ({ id, topic: current })) })]);
      assert.match(retained, /买药.*取围巾.*17:15/);
    }
  });
}
