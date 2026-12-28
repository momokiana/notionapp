import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { owner, workspace } from "./event-fixture.ts";
import { commit, finish, plan, tool, executionRef, showExecution } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const scarf = "去洗衣房取围巾", sweater = "拿干洗的毛衣", coat = "取外套";
const at = "2026-04-01T19:23";
const search = (query = "围巾") => tool("search_execution", { query });
const work = (query = "围巾") => tool("search_work", { query });
const choose = (req: LlmRequest, topic = "围巾") =>
  tool("finish_turn", { materials: listedMaterials(req).map(({ id }) => ({ id, topic })) });
type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);

function observation(req: LlmRequest) {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
  return JSON.parse(content[0].content);
}

function setup(t: TestContext) {
  const queue: Step[] = [];
  const f = workspace(t, async req => {
    const step = queue.shift();
    if (!step) throw new Error("unexpected model call");
    return typeof step === "function" ? step(req) : step;
  });
  const send = async (text: string, steps: Step[], actor = owner) => {
    queue.push(...steps);
    f.assistant.say(text, actor);
    await setImmediate();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(queue.length, 0, answer.text);
    assert.equal(answer.role, "assistant");
    return answer;
  };
  const row = () => f.assistant.state().affairs![0]!;
  const edit = async (utterance: string, text: string, actor = owner) => {
    const { id: target, version } = row();
    const reply = await send(utterance, [tool("read_execution", { target, version }),
      plan({ life: [{ op: "edit", target, version, text }] }), commit(), finish()], actor);
    assert.equal(row().id, target);
    assert.equal(row().text, text, reply.text);
  };
  const save = (actor = owner) => send("记下" + scarf, [
    plan({ life: [{ op: "reminder", text: scarf, at }] }), commit(), finish(),
  ], actor);
  return { f, send, edit, save, row };
}

test("resolved work → saved edit → restart → an explicit old-name search cites the actual row, never the surrounding request", async t => {
  const { f, send, edit, row } = setup(t);
  const privateText = "同时记得替朋友保密";
  await send("今晚" + scarf + "，时间等我定。" + privateText, [tool("ask_owner", {
    need: "defer", focus: scarf, parts: [{ text: scarf, purpose: "life" }],
  })]);
  const { id, version } = f.assistant.state(owner.id).works![0]!;
  await send("今晚十九点二十三分。", [
    plan({ life: [{ op: "reminder", at, text: scarf, source: { id, version },
      basis: [{ authored: "今晚十九点二十三分" }] }] }), commit(), finish(),
  ]);
  const original = row();
  await edit("围巾我决定不取了，改成拿干洗的毛衣，时间不变。就修改这一件。", sweater);
  const saved = row();
  assert.deepEqual(saved, { ...original, text: sweater, version: 2, reportedAt: undefined });
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("affairs")), /围巾|替朋友保密/);
  assert.equal(f.assistant.state(owner.id).works![0]!.state, "completed");
  f.restart();
  const unselected = await send("围巾那条还在吗？", [search(), finish()]);
  assert.match(unselected.text, /未核实/);
  assert.doesNotMatch(unselected.text, /毛衣/);
  const result = await send("我想看看现在还要提醒我的都是什么。尤其围巾那条还在吗，毛衣几点？", [
    search(), req => {
      const [material] = listedMaterials(req);
      assert.ok(material && !JSON.stringify(material).includes(privateText));
      return tool("list_reminders");
    }, req => tool("finish_turn", { materials: [
      ...listedMaterials(f.history.at(-2)!).map(({ id }) => ({ id, topic: "围巾" })),
      ...listedMaterials(req).map(r => r.text.includes("的提醒定在") ? { id: r.id, topic: "毛衣" } : r.id),
    ] }),
  ]);
  assert.equal(result.replyOrigin, "records", result.text);
  assert.match(result.text, /去洗衣房取围巾.*改为.*拿干洗的毛衣/);
  assert.equal(result.text.match(/19:23/g)?.length, 1, result.text);
  assert.doesNotMatch(result.text, /未核实|待补|替朋友保密/);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
  assert.equal(f.assistant.state().affairs!.length, 1);
  const fromWork = await send("旧的围巾现在怎样了？", [work(), choose]);
  assert.match(fromWork.text, /围巾.*改为.*毛衣.*已保存.*19:23/);
  assert.doesNotMatch(fromWork.text, /未核实/);
  assert.doesNotMatch(JSON.stringify(f.history.map(req => req.messages)), /"titles":|"fingerprint":/);
});

test("two selected aliases for one record answer as one history, without merging a different reminder of the same name", async t => {
  const { f, send, edit, save } = setup(t);
  await save();
  await edit("围巾改成" + sweater, sweater);
  await edit("毛衣那件再换成" + coat, coat);
  await f.assistant.manage({ op: "create", kind: "reminder", text: scarf, dueAt: f.now + 7200000 });
  const { id: target, version } = f.assistant.state().affairs!.find(item => item.text === scarf)!;
  await send("另外这一条" + scarf + "也换成" + coat, [tool("read_execution", { target, version }),
    plan({ life: [{ op: "edit", target, version, text: coat }] }), commit(), finish()]);
  assert.deepEqual(f.assistant.state().affairs!.map(item => item.text), [coat, coat]);
  f.restart();
  const mentions: { id: string; topic: string }[] = [];
  const result = await send("取围巾和毛衣改成外套以后，是几件？", [
    search(), req => {
      mentions.push(...listedMaterials(req).map(({ id }) => ({ id, topic: "取围巾" })));
      return search("毛衣");
    }, req => {
      mentions.push(...listedMaterials(req).map(({ id }) => ({ id, topic: "毛衣" })));
      return work("取围巾");
    }, req => tool("finish_turn", { materials: [...mentions, ...listedMaterials(req).map(({ id }) => ({ id, topic: "取围巾" }))] }),
  ]);
  assert.equal(result.replyOrigin, "records", result.text);
  assert.match(result.text, /(围巾.*毛衣|毛衣.*围巾).*同一条提醒.*取外套/);
  assert.equal(result.text.match(/旧版不再生效/g)?.length, 2, result.text);
  assert.equal(result.text.match(/19:23/g)?.length, 1, result.text);
  assert.equal(result.text.match(/10:00/g)?.length, 1, result.text);
  assert.equal(result.text.match(/取外套/g)?.length, 2, result.text);
});

test("a former title containing a shared verb needs the owner's topic for both entry points after restart", async t => {
  const { f, send, edit } = setup(t);
  const former = "给爸爸打电话", requested = "给妈妈打电话";
  await send("记下" + former, [plan({ life: [{ op: "reminder", text: former, at }] }), commit(), finish()]);
  await edit("改成" + coat, coat);
  f.restart();
  for (const lookup of [search, work]) {
    for (const topic of [undefined, requested, former]) {
      const wrong = await send(requested + "的提醒呢？", [lookup("打电话"), req => {
        const record = listedMaterials(req)[0]!;
        assert.ok("requires" in record && record.requires === "topic");
        return tool("finish_turn", { materials: [topic ? { id: record.id, topic } : record.id] });
      }, req => {
        assert.match(JSON.stringify(req.messages.at(-1)), /answer_topic_required/);
        return tool("finish_turn", { unverified: [requested] });
      }]);
      assert.match(wrong.text, /给妈妈打电话」未核实/);
      assert.doesNotMatch(wrong.text, /爸爸|外套|19:23/);
    }
    const alias = await send("爸爸那条呢？", [lookup("爸爸"), req => choose(req, "爸爸")]);
    assert.match(alias.text, /如果你指的是这一项.*给爸爸打电话.*改为.*取外套.*19:23/);
    const exact = await send(former + "改过了吗？", [lookup(former), req =>
      tool("finish_turn", { materials: [listedMaterials(req)[0]!.id] })]);
    assert.match(exact.text, /^提醒「给爸爸打电话」.*改为.*取外套.*19:23/);
  }
});

test("a question about the immediately preceding edit can show both original titles and the current time", async t => {
  const { f, save, send, edit, row } = setup(t);
  await save();
  await edit("改成" + sweater, sweater);
  await edit("改成" + coat, coat);
  const { id: target, version } = row();
  const context = { target, version, subject: coat, via: "context" };
  const check = tool("read_execution", { ...context, lastEdit: true });
  const answer = await send("刚才是把什么改成什么？现在几点提醒？", [
    tool("read_execution", context), req => {
      assert.doesNotMatch(JSON.stringify(observation(req)), /围巾|毛衣/);
      return check;
    }, req => {
      assert.equal(observation(req).lastEdit, true);
      return showExecution(target, { context: "刚才" })(req);
    },
  ]);
  assert.equal(answer.replyOrigin, "records", answer.text);
  assert.match(answer.text, /如果你说的「刚才」.*上次将「拿干洗的毛衣」改成了「取外套」.*已保存.*19:23/);
  assert.doesNotMatch(answer.text, /围巾/);
  assert.equal(answer.text.match(/19:23/g)?.length, 1);
  // A read of the same target is not itself the source of the edit.
  const again = await send("刚才呢？", [check, req => {
    assert.equal(observation(req).lastEdit, false);
    assert.doesNotMatch(JSON.stringify(observation(req)), /围巾|毛衣/);
    return finish();
  }]);
  assert.equal(again.replyOrigin, "unverified");
  assert.doesNotMatch(again.text, /围巾|毛衣|外套/);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});

test("a contextual edit and a selected list report the new time once and preserve other items", async t => {
  const { f, save, send, edit, row } = setup(t);
  await save();
  const target = row().id;
  await f.assistant.manage({ op: "create", kind: "reminder", text: "收快递", dueAt: f.now + 3600000 });
  const item = f.assistant.state().affairs!.find(a => a.id === target)!;
  await send("改成" + sweater, [tool("read_execution", { target, version: item.version }),
    plan({ life: [{ op: "edit", target, version: item.version, text: sweater }] }), commit(), finish()]);
  const answer = await send("刚才改了什么？再列出全部提醒。", [
    tool("read_execution", { target, subject: sweater, via: "context", lastEdit: true }),
    tool("list_reminders"), req => {
      const summary = listedMaterials(req)[0]!;
      assert.ok("list" in summary && typeof summary.list === "string");
      return tool("finish_turn", { materials: [summary.list,
        { id: executionRef(req, target), topic: "刚才", via: "context" }] });
    },
  ]);
  assert.equal(answer.replyOrigin, "records", answer.text);
  assert.match(answer.text, /上次将「去洗衣房取围巾」改成了「拿干洗的毛衣」/);
  assert.match(answer.text, /共 2 条/);
  assert.match(answer.text, /收快递.*09:00/);
  assert.equal(answer.text.match(/19:23/g)?.length, 1);
});

for (const loss of ["version", "restart", "different title", "different owner", "unselected"] as const)
  test("a contextual change cannot outlive its precise source · " + loss, async t => {
    const { f, save, send, edit, row } = setup(t);
    await save();
    await edit("改成" + sweater, sweater);
    const { id: target } = row();
    if (loss === "restart") f.restart();
    const actor = loss === "different owner" ? f.store.createDevice({ name: "other", kind: "viewer" }).device : owner;
    const answer = await send("刚才改了什么？", [tool("read_execution", {
      target, subject: loss === "different title" ? scarf : sweater, via: "context", lastEdit: true,
    }), async req => {
      const row = observation(req);
      if (loss === "unselected" || loss === "version") {
        assert.equal(row.lastEdit, true);
        if (loss === "version") {
          await f.assistant.manage({ op: "pause", id: target });
          return showExecution(target, { context: "刚才" })(req);
        }
      } else assert.doesNotMatch(JSON.stringify(row), /取围巾/);
      return finish();
    }, ...(loss === "version" ? [finish()] : [])], actor);
    assert.equal(answer.replyOrigin, "unverified", answer.text);
    assert.doesNotMatch(answer.text, /围巾|毛衣|19:23/);
    assert.deepEqual(f.submissions, []);
  });

test("timer and successive edits survive pauses, a later deadline and cancellation without implicating another same-name reminder", async t => {
  const { f, send, edit, row } = setup(t);
  await send("半小时后提醒我" + scarf, [tool("set_reminder", { text: scarf, in_minutes: 30 }), finish()]);
  const id = row().id;
  await edit("围巾不取了，改成" + sweater, sweater);
  f.restart();
  await f.assistant.manage({ op: "pause", id });
  await edit("改成" + coat, coat);
  await f.assistant.manage({ op: "reschedule", id, dueAt: f.now + 3600000 });
  f.restart();
  for (const term of ["围巾", "毛衣"]) {
    const reply = await send(term + "那件还挂着吗？", [search(term), req => choose(req, term)]);
    assert.match(reply.text, /改为「取外套」.*已暂停.*09:00/);
    assert.ok(reply.text.includes(term));
    assert.doesNotMatch(reply.text, /未核实|08:30/);
  }
  await f.assistant.manage({ op: "cancel", id });
  await f.assistant.manage({ op: "create", kind: "reminder", text: scarf, dueAt: f.now + 7200000 });
  f.restart();
  const other = f.assistant.state().affairs!.find(a => a.id !== id)!;
  let material: string | undefined;
  const both = await send("两条围巾提醒还在吗？", [search(), req => {
    material = listedMaterials(req)[0]?.id;
    return tool("read_execution", { target: other.id, subject: "围巾", title: scarf });
  }, req => tool("finish_turn", { materials: [{ id: material, topic: "围巾" }, { id: executionRef(req, other.id), topic: "围巾" }] })]);
  assert.match(both.text, /取外套.*已取消/);
  assert.match(both.text, /取围巾」已保存.*10:00/);
  assert.doesNotMatch(both.text, /未核实|毛衣/);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.id, a.state]), [[other.id, "waiting"], [id, "cancelled"]]);
});

test("a material id cannot authorize an edit, revive an old work source or outlive a concurrent change", async t => {
  const { f, send, save, edit, row } = setup(t);
  await save();
  await edit("先改成" + sweater, sweater);
  const before = row();
  const { id, version } = f.assistant.state(owner.id).works![0]!;
  const change = { op: "edit", target: before.id, version: before.version, text: coat };
  await send("围巾那项查一下，再看看" + coat, [search(), plan({ life: [change] }), commit(), finish()]);
  await send("再看看围巾", [work(), plan({ life: [{ op: "reminder", text: scarf, at, source: { id, version } }] }),
    commit(), finish()]);
  assert.deepEqual(f.assistant.state().affairs, [before]);
  const result = await send("围巾呢？", [search(), async req => {
    const response = choose(req);
    await f.assistant.manage({ op: "pause", id: before.id });
    return response;
  }, finish()]);
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /所选资料已变化/);
  assert.doesNotMatch(result.text, /毛衣|已保存/);
  assert.equal(row().state, "paused");
});

test("owner, exact query, transcript and revocation fences survive a restart", async t => {
  const { f, send, save, edit, row } = setup(t);
  const phone = f.store.createDevice({ name: "phone", kind: "viewer" }).device;
  f.grant();
  await save(phone);
  await edit("围巾改成" + sweater, sweater, phone);
  f.revoke();
  f.grant();
  f.restart();
  const denied = async (query: string, actor: typeof owner = phone) => {
    const answer = await send(query, [search(), work(), choose], actor);
    assert.doesNotMatch(answer.text, /取围巾|毛衣/);
    for (const request of f.history.slice(-2)) assert.deepEqual(listedMaterials(request), []);
  };
  await denied("还有哪些事？");
  await denied("> 围巾\n\n妈妈电话呢？");
  await denied("围巾那项呢？", owner);
  assert.match((await send("围巾那件呢？", [search(), choose], phone)).text, /取围巾.*改为.*毛衣/);
  assert.ok(f.store.deleteDevice(phone.id));
  f.restart();
  assert.throws(() => f.assistant.say("围巾呢？", phone));
  await denied("围巾那项呢？", owner);
  assert.equal(row().text, sweater);
});

test("an explicit current read and the old name share a single status, even after an actual deadline", async t => {
  const { f, send, edit, row } = setup(t);
  await send("一分钟后提醒我" + scarf, [tool("set_reminder", { text: scarf, in_minutes: 1 }), finish()]);
  await edit("围巾改成" + sweater, sweater);
  await f.advance(60_000);
  f.restart();
  assert.deepEqual(f.notices.map(n => n.body), [sweater]);
  assert.equal(row().state, "done");
  let material: string | undefined;
  const result = await send("围巾和" + sweater + "现在是什么情况？", [search(), req => {
    material = listedMaterials(req)[0]?.id;
    return tool("read_execution", { subject: sweater, target: row().id, version: row().version });
  }, () => tool("finish_turn", { materials: [{ id: material, topic: "围巾" }] })]);
  assert.match(result.text, /取围巾.*改为.*毛衣.*旧版不再生效/);
  assert.equal(result.text.match(/已到期并记录提醒/g)?.length, 1, result.text);
  assert.doesNotMatch(result.text, /未核实|已保存/);
  assert.doesNotMatch(JSON.stringify(f.notices), /titles|fingerprint|围巾/);
});

test("a failed second edit cannot replace the first title chain or become a searchable success", async t => {
  const { f, save, send, edit, row } = setup(t);
  await save();
  await edit("改成" + sweater, sweater);
  const before = f.store.getSetting("affairs");
  const put = f.store.putSetting.bind(f.store);
  const fault = t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs") throw new Error("injected write failure");
    put(key, value);
  });
  const { id: target, version } = row();
  const result = await send("再改成" + coat, [tool("read_execution", { target, version }),
    plan({ life: [{ op: "edit", target, version, text: coat }] }), commit(), finish()]);
  fault.mock.restore();
  assert.match(result.text, /保存失败/);
  f.restart();
  assert.deepEqual(f.store.getSetting("affairs"), before);
  const actual = await send("围巾那条改过吗？", [search(), choose]);
  assert.match(actual.text, /取围巾.*改为.*毛衣/);
  assert.doesNotMatch(actual.text, /外套/);
  assert.match((await send("外套呢？", [search("外套"), choose])).text, /未核实/);
});

test("editing a shared current row on a second device does not adopt the first device's history", async t => {
  const { f, save, send, edit } = setup(t);
  const second = f.store.createDevice({ name: "second", kind: "viewer" }).device;
  await save();
  await edit("改成" + sweater, sweater);
  await edit(sweater + "改成" + coat, coat, second);
  f.restart();
  for (const actor of [owner, second]) {
    const old = await send("围巾那条呢？", [work(), choose], actor);
    assert.doesNotMatch(old.text, /取围巾|外套|毛衣/);
  }
  const current = await send("毛衣那件呢？", [search("毛衣"), req => choose(req, "毛衣")], second);
  assert.match(current.text, /毛衣.*改为.*外套/);
  assert.doesNotMatch(current.text, /围巾/);
});

for (const mode of ["clear", "replace", "missing"] as const) {
  test("only retained owner-authored full names can link a manual todo · " + mode, async t => {
    const { f, send, edit, row } = setup(t);
    await f.assistant.manage({ op: "create", kind: "todo", text: scarf });
    await edit((mode === "missing" ? "围巾" : scarf) + "改成" + sweater, sweater);
    if (mode !== "missing") {
      assert.match((await send("围巾呢？", [work(), choose])).text, /待办.*取围巾.*改为.*毛衣/);
      if (mode === "clear") f.assistant.clear();
      else {
        const source = f.assistant.state().items.find(item => item.role === "user" && item.text.includes(scarf))!;
        f.store.putAssistantItem(source.id, source.ts, { ...source, text: "新的私人前缀" + source.text });
      }
    }
    f.restart();
    const denied = await send("围巾呢？", [search(), choose]);
    assert.deepEqual(listedMaterials(f.history.at(-1)!), []);
    assert.doesNotMatch(denied.text, /毛衣|新的私人前缀/);
    assert.equal(row().text, sweater);
  });
}
