import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, plan, stamp, start, time, tool, viewer } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

const list = (input = {}) => tool("list_reminders", input);
const show = (...materials: string[]) => tool("finish_turn", { materials });
function summary(req: LlmRequest) {
  const first = listedMaterials(req)[0]!;
  assert.match(first.text, /生活提醒.*共 \d+ 条/);
  return first;
}
function complete(req: LlmRequest) {
  const first = summary(req);
  assert.ok("list" in first && typeof first.list === "string");
  return first.list;
}
function everything(req: LlmRequest) {
  const first = summary(req);
  assert.ok("all" in first && typeof first.all === "string");
  return first.all;
}
async function add(f: ReturnType<typeof fixture>, text: string, dueAt: number) {
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt });
  return f.assistant.state().affairs!.findLast(a => a.state === "waiting" && a.text === text && a.dueAt === dueAt)!.id;
}

test("count the owner's actual subject separately from a pending job and a sibling's date", async t => {
  const f = fixture(t, []);
  const text = "去外婆家取围巾", query = "外婆家", date = "2026-01-06";
  const later = await add(f, "去取钥匙", stamp(33));
  await add(f, text, stamp(20));
  f.enqueue(tool("ask_owner", { parts: [{ text, purpose: "life", conditions: ["明天下午五点"] }], need: "defer" }));
  await f.send("去外婆家取围巾，先记下明天下午五点，先别排。");
  f.enqueue(list({ date, query }), async req => {
    assert.doesNotMatch(JSON.stringify(listedMaterials(req)), /钥匙|20:00/);
    await f.assistant.manage({ op: "pause", id: later });
    return show(summary(req).id);
  });
  const empty = await f.send("明天去外婆家会响几次？");
  assert.match(empty.text, /2026-01-06 .*标题含「外婆家」.*生活提醒.*共 0 条/);
  assert.doesNotMatch(empty.text, /钥匙|20:00|17:00|已取消|没去/);
  await add(f, text, stamp(41));
  f.enqueue(list({ date, query }), list({ query }), req => {
    const prior = f.requests.at(-2)!;
    return show(complete(prior), summary(req).id);
  });
  const both = await f.send("明天外婆家什么时候会响，所有日期又一共几条？");
  assert.match(both.text, /标题含「外婆家」.*共 1 条。[\s\S]*17:00[\s\S]*标题含「外婆家」.*共 2 条。/);
  assert.doesNotMatch(both.text, /钥匙|20:00/);
});

test("a clock lookup counts only that local minute and invalidates a zero when a matching timer appears", async t => {
  const f = fixture(t, []);
  const date = "2026-01-06", time = "00:00";
  await add(f, "前一天", stamp(24) - 1);
  await add(f, "下一分钟", stamp(24) + 60000);
  const paused = await add(f, "已暂停那条", stamp(24));
  await f.assistant.manage({ op: "pause", id: paused });
  const slot = list({ date, time });
  f.enqueue(list({ time }), list({ date, time: "24:00" }), list({ date, time: 0 }), slot, async req => {
    assert.match(summary(req).text, /2026-01-06 00:00 .*共 0 条/);
    await add(f, "零点取件", stamp(24) + 59999);
    return show(summary(req).id);
  }, req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
    return slot;
  }, req => show(complete(req)));
  const answer = await f.send("明天零点还会提醒吗？");
  const errors = f.requests.slice(1, 4).map(req => JSON.stringify(req.messages.at(-1)));
  assert.ok(errors.every(text => text.includes('"is_error":true') && text.includes("HH:mm")));
  assert.match(answer.text, /2026-01-06 00:00 .*共 1 条。\n.*零点取件.*00:00:59/);
  assert.doesNotMatch(answer.text, /前一天|下一分钟|已暂停那条|共 0 条/);
});

test("a zero count is invalidated by a new matching reminder before publication", async t => {
  const f = fixture(t, []);
  const query = "外婆家";
  f.enqueue(list({ query }), async req => {
    const old = summary(req);
    assert.ok(old.text.includes("共 0 条"));
    await add(f, "去外婆家取围巾", stamp(17));
    return show(old.id);
  }, list({ query }), req => show(complete(req)));
  const reply = await f.send("外婆家这条有几个闹钟？");
  assert.match(reply.text, /「外婆家」.*共 1 条。\n.*17:00/);
  assert.doesNotMatch(reply.text, /共 0 条/);
  assert.equal(f.pending(), 0);
});

test("the count cannot be qualified with invented words, forwarded text or a shared verb", async t => {
  const f = fixture(t, []);
  await add(f, "给爸爸打电话", stamp(17));
  for (const query of ["给爸爸打电话", "打电话", "", "\n"]) {
    f.enqueue(list({ query }), req => {
      assert.ok(JSON.stringify(req.messages.at(-1)).includes('"is_error":true'));
      return list({ query: "给妈妈打电话" });
    }, req => show(summary(req).id));
    const reply = await f.send("> 给爸爸打电话\n\n给妈妈打电话那条还会响吗？");
    assert.match(reply.text, /标题含「给妈妈打电话」.*共 0 条/);
    assert.doesNotMatch(reply.text, /爸爸|17:00/);
  }
});

test("the complete inventory keeps same-name slots and excludes unresolved, closed, elapsed and non-timer rows", async t => {
  const f = fixture(t);
  await add(f, "去签到", stamp(21));
  await add(f, "去签到", stamp(18));
  await add(f, "已到点", start + 60_000);
  for (const op of ["cancel", "done", "pause"] as const) {
    const id = await add(f, op, stamp(17));
    await f.assistant.manage({ op, id });
  }
  await f.assistant.manage({ op: "create", kind: "todo", text: "待办", dueAt: stamp(14) });
  await f.assistant.manage({ op: "create", kind: "follow", agent: f.agent.key, session: f.agent.sessionKey,
    text: "定时汇报", dueAt: stamp(15) });
  f.enqueue(tool("set_reminder", { text: "来通知我", agent: f.agent.key, until: "blocked" }), finish());
  await f.send("档案卡住就来通知我。");
  f.advance(60_000);
  f.enqueue(req => plan({ life: [{ op: "reminder", text: "买面包", at: time(12),
    addition: additionFor(req, "reminder", "先预览中午买面包") }] }), list(), req => {
    const rows = listedMaterials(req);
    const menu = rows.map(r => r.text).join("\n");
    assert.match(menu, /状态提醒.*来通知我/);
    assert.match(menu, /已到点.*已到时/);
    assert.match(menu, /pause.*已暂停/);
    assert.doesNotMatch(menu, /cancel|done|定时汇报|待办|买面包/);
    return show(complete(req), summary(req).id, rows.find(r => r.text.includes("21:00"))!.id);
  });
  const answer = await f.send("先预览中午买面包，列出所有生效提醒。");
  assert.match(answer.text, /暂存.*没有执行/);
  assert.match(answer.text, /共 2 条。\n「去签到」.*18:00。\n「去签到」.*21:00。$/);
  assert.equal(answer.text.match(/共 2 条/g)?.length, 1);
  assert.doesNotMatch(answer.text, /买面包|已到点|pause|状态提醒/);
  assert.deepEqual(f.sends, []);
});

test("the date scope uses the local calendar, count alone discloses no names and unrelated changes are harmless", async t => {
  const f = fixture(t, []);
  const later = await add(f, "隔天取钥匙", stamp(24));
  await add(f, "电梯口取件", stamp(24) - 60_000);
  f.enqueue(list({ date: "2026-01-05" }), async req => {
    assert.doesNotMatch(JSON.stringify(listedMaterials(req)), /取钥匙/);
    await f.assistant.manage({ op: "pause", id: later });
    return show(summary(req).id);
  });
  const count = await f.send("今天还有几条？");
  assert.equal(count.replyOrigin, "records");
  assert.match(count.text, /^2026-01-05 .*共 1 条。$/);
  assert.doesNotMatch(count.text, /取件|取钥匙/);
  f.enqueue(list({ date: "2026-01-05" }), req => show(complete(req)));
  const spoken = await f.assistant.speakTurn("今天几点？", {
    call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000),
  });
  assert.match(spoken, /共 1 条。\n「电梯口取件」.*23:59/);
  assert.doesNotMatch(spoken, /取钥匙/);
});

test("an explicitly selected full inventory keeps its scope before individually selected duplicates", async t => {
  const f = fixture(t);
  await add(f, "取红围巾", stamp(10));
  const paused = await add(f, "取蓝围巾", stamp(11));
  await f.assistant.manage({ op: "pause", id: paused });
  await add(f, "明天取外套", stamp(26));
  f.enqueue(tool("set_reminder", { text: "来通知我", agent: f.agent.key, until: "blocked" }), finish());
  await f.send("档案卡住就来通知我。");
  f.enqueue(list(), req => {
    const blue = listedMaterials(req).find(row => row.text.includes("取蓝围巾"))!;
    assert.ok("requires" in blue && blue.requires === "topic");
    return show(blue.id, everything(req), summary(req).id);
  });
  const all = await f.send("把提醒都列出来，暂停的和状态提醒也要。");
  assert.equal(all.replyOrigin, "records");
  assert.match(all.text, /^当前生效的生活提醒共 2 条。以下是本次范围内的全部提醒。/);
  assert.match(all.text, /取红围巾.*10:00/);
  assert.match(all.text, /取蓝围巾.*11:00.*已暂停/);
  assert.match(all.text, /明天取外套.*02:00/);
  assert.match(all.text, /状态提醒.*来通知我/);
  assert.equal(all.text.match(/取蓝围巾/g)?.length, 1);
  f.enqueue(list({ date: "2026-01-05" }), req => show(everything(req)));
  const today = await f.send("只列今天的全部提醒，暂停的也算。");
  assert.match(today.text, /^2026-01-05 .*共 1 条/);
  assert.match(today.text, /取蓝围巾.*已暂停/);
  assert.doesNotMatch(today.text, /明天取外套|状态提醒/);
  assert.deepEqual(f.sends, []);
});

test("the wider inventory rechecks additions even when the number of active timers has not changed", async t => {
  const f = fixture(t, []);
  await add(f, "取红围巾", stamp(10));
  f.enqueue(list(), async req => {
    const old = everything(req);
    const id = await add(f, "取蓝围巾", stamp(11));
    await f.assistant.manage({ op: "pause", id });
    return show(old);
  }, req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
    return list();
  }, req => show(everything(req)));
  const answer = await f.send("现在全部提醒有哪些？");
  assert.equal(answer.replyOrigin, "records");
  assert.match(answer.text, /共 1 条/);
  assert.match(answer.text, /取蓝围巾.*已暂停/);
  assert.equal(f.pending(), 0);
});

test("a state reminder cannot be read from an old full inventory after its grant was revoked", async t => {
  const f = fixture(t);
  f.enqueue(tool("set_reminder", { text: "核对落款", agent: f.agent.key, until: "blocked" }), finish());
  await f.send("档案卡住就提醒我核对落款。");
  f.enqueue(list(), req => {
    const ref = everything(req);
    assert.match(JSON.stringify(listedMaterials(req)), /状态提醒.*核对落款/);
    f.revoke();
    return show(ref);
  });
  const answer = await f.send("给我全部提醒。");
  assert.doesNotMatch(answer.text, /核对落款|状态提醒|档案/);
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.sends, []);
});

test("two former names and the current list cite one current reminder and its time once", async t => {
  const f = fixture(t, []);
  await f.schedule("先去领徽章", { life: [{ op: "reminder", text: "去领徽章", at: time(18) }] });
  for (const text of ["拿桌牌", "去签到"]) {
    const { id: target, version } = f.assistant.state().affairs![0]!;
    f.enqueue(tool("read_execution", { target, version }), plan({ life: [{ op: "edit", target, version, text }] }),
      commit(), finish());
    await f.send("刚才那件换成" + text);
  }
  await add(f, "取围巾", stamp(19));
  const ids: string[] = [];
  f.enqueue(list(), req => {
    ids.push(complete(req));
    return tool("search_execution", { query: "徽章" });
  }, req => {
    ids.push(listedMaterials(req)[0]!.id);
    return tool("search_execution", { query: "桌牌" });
  }, req => tool("finish_turn", { materials: [ids[0], { id: ids[1], topic: "徽章" },
    { id: listedMaterials(req)[0]!.id, topic: "桌牌" }] }));
  const result = await f.send("徽章、桌牌、签到，到底几条生效？几点？");
  assert.equal(result.replyOrigin, "records", result.text);
  assert.match(result.text, /共 2 条。\n「去签到」.*18:00。\n「取围巾」.*19:00/);
  assert.match(result.text, /徽章.*桌牌.*同一条提醒.*去签到/);
  assert.equal(result.text.match(/18:00/g)?.length, 1);
});

for (const change of ["add", "replace", "resume", "expire"] as const) {
  test("publication rejects a stale inventory even without a scheduler tick · " + change, async t => {
    const f = fixture(t, []);
    const id = change === "add" ? "" : await add(f, "打电话", stamp(10));
    f.enqueue(list(), async req => {
      const ref = change === "replace" || change === "expire" ? complete(req) : summary(req).id;
      if (change === "add") await add(f, "取快递", stamp(11));
      if (change === "replace") {
        await f.assistant.manage({ op: "cancel", id });
        await add(f, "打电话", stamp(10));
      }
      if (change === "resume") {
        await f.assistant.manage({ op: "pause", id });
        await f.assistant.manage({ op: "resume", id });
      }
      if (change === "expire") f.advance(3600000);
      return show(ref);
    }, req => {
      assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
      return list();
    }, req => show(summary(req).id));
    const result = await f.send("现在还有效的有几条？");
    assert.equal(f.pending(), 0);
    assert.match(result.text, change === "expire" ? /共 0 条/ : /共 1 条/);
    assert.doesNotMatch(result.text, /打电话|取快递|已变化/);
  });
}

test("a paged menu does not truncate or leak hidden titles in the complete list", async t => {
  const f = fixture(t, []);
  for (let i = 0; i < 35; i++) await add(f, "收件" + i + "件" + "甲".repeat(480), stamp(10) + i * 60_000);
  await add(f, "密码相关事项", stamp(12));
  let first = "";
  f.enqueue(list(), req => {
    const content = req.messages.at(-1)!.content;
    assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
    const offset = Number(/offset=(\d+)/.exec(content[0].content)?.[1]);
    assert.ok(offset > 0 && offset < 35);
    assert.doesNotMatch(content[0].content, /收件34件|密码/);
    first = complete(req);
    return list({ offset });
  }, req => {
    assert.match(summary(req).text, /共 36 条/);
    assert.match(JSON.stringify(listedMaterials(req)), /收件34件/);
    assert.doesNotMatch(JSON.stringify(listedMaterials(req)), /密码/);
    return show(first, summary(req).id, ...listedMaterials(req).filter(row => /收件34件|含敏感内容/.test(row.text)).map(row => row.id));
  });
  const result = await f.send("把提醒全部列出来。");
  assert.equal(result.text.match(/共 36 条/g)?.length, 1);
  assert.equal(result.text.match(/的提醒定在/g)?.length, 36);
  assert.match(result.text, /收件34件.*10:34。\n.*含敏感内容.*12:00/);
  assert.doesNotMatch(result.text, /密码/);
});

test("malformed scopes cannot fall back to an unrestricted list, and an unselected read cannot publish a count", async t => {
  const f = fixture(t, []);
  await add(f, "取钥匙", stamp(10));
  f.enqueue(list({ date: "2026-02-29" }), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /有效的本地日期/);
    assert.deepEqual(listedMaterials(req), []);
    return list({ offset: -1 });
  }, req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /offset/);
    assert.deepEqual(listedMaterials(req), []);
    return list();
  }, finish());
  const result = await f.send("我问的是打电话那件事。");
  assert.equal(f.pending(), 0);
  assert.doesNotMatch(result.text, /共 1 条|取钥匙/);
});
