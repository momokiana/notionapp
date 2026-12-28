import assert from "node:assert/strict";
import test from "node:test";
import { fixture, finish, start, tool, viewer, showExecution, executionRef } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const scarf = "取围巾", parcel = "收快递";
const search = (query: string, offset = 0) => tool("search_execution", { query, offset });
const read = (target: string, subject?: string) => tool("read_execution", { target, subject });
const prior = (target: string, subject: string) => tool("read_execution", { target, subject, via: "context" });

async function reminder(f: Fixture, text: string) {
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt: start + 3600000 });
  return f.assistant.state().affairs!.find(a => a.text === text)!.id;
}

function lastObservation(f: Fixture) {
  const content = f.requests.at(-1)!.messages.at(-1)!.content;
  assert.ok(Array.isArray(content));
  const block = content.at(-1);
  assert.ok(block?.type === "tool_result" && !block.is_error);
  return JSON.parse(block.content);
}

test("a missing association, a different target and an empty work search cannot select a bare read", async t => {
  const f = fixture(t, []);
  const target = await reminder(f, scarf);
  const other = await reminder(f, parcel);
  for (const unresolved of [prior(target, scarf), read(other, scarf), tool("search_work", { query: scarf }),
    search(scarf, 1)]) {
    f.enqueue(unresolved, read(target), finish());
    const result = await f.send("取围巾这件事先别管，查下收快递。");
    const observation = lastObservation(f);
    assert.equal(observation.body, scarf);
    assert.equal(observation.publishable, false);
    assert.match(result.text, /未核实|没有核实/);
    assert.doesNotMatch(result.text, /已保存|已通知/);
    assert.equal(result.sources, undefined);
  }
});

test("the owner's full unresolved question replaces its search fragments and duplicate work lookups", async t => {
  const f = fixture(t, []);
  let material: string;
  f.enqueue(search("妈妈"), search("电话"), tool("list_reminders"), req => {
    material = listedMaterials(req)[0]!.id;
    return tool("search_work", { query: "妈妈" });
  }, () => tool("finish_turn", { unverified: ["给妈妈打电话"], materials: [material] }));
  const result = await f.send("给妈妈打电话的事已经安排了吧？");
  assert.match(result.text, /提醒清单为空/);
  assert.match(result.text, /「给妈妈打电话」未核实/);
  assert.equal(result.text.match(/未核实/g)?.length, 1);
  assert.match(result.text, /按「妈妈」、「电话」查了本机代发和生活记录，按「妈妈」查了委托，在可查范围内没找到匹配项/);
  assert.doesNotMatch(result.text, /「妈妈」未核实|「电话」未核实|没有安排|没有设置/);
  assert.equal(f.pending(), 0);
});

test("overlapping searches preserve independent questions and conservative fallbacks in both orders", async t => {
  const f = fixture(t, []);
  const call = "给妈妈打电话", other = "给爸爸打电话";
  for (const [raw, queries, unverified, expected] of [
    [call + "和" + other + "呢？", ["妈妈", "爸爸", "电话"], [call, other], [call, other]],
    [call + "和" + other + "呢？", ["妈妈", "爸爸", "电话", other], [call], [call, other]],
    ["电话和" + call + "呢？", ["妈妈", "电话"], [call], [call, "电话"]],
    [call + "和电话呢？", ["电话", "妈妈"], [call], [call, "电话"]],
    [call + "和电话呢？", ["妈妈", "电话"], ["电话", call], ["电话", call]],
    [call + "办了吗？还有取围巾呢？", ["取围巾", "电话", "妈妈"], [call], [call, scarf]],
    [call + "办了吗？", ["电话", "妈妈", call], [], [call]],
  ] as const) {
    f.enqueue(...queries.map(query => search(query)), tool("finish_turn", { unverified }));
    const result = await f.send(raw);
    const rows = result.text.split("\n");
    assert.deepEqual(rows.map(row => row.split("。")[0]), expected.map(term => "「" + term + "」未核实"));
    assert.ok(rows.every(row => row.endsWith("在可查范围内没找到匹配项。")), result.text);
    assert.equal(result.text.match(/未核实/g)?.length, expected.length);
    assert.equal(result.replyOrigin, "unverified");
    assert.equal(f.pending(), 0);
  }
});

test("a search admits only its actual pages and a later page cannot evict an earlier match", async t => {
  const f = fixture(t, []);
  const target = await reminder(f, scarf);
  f.advance(1000);
  for (let i = 0; i < 20; i++) await reminder(f, scarf + "样例" + i);
  f.enqueue(search(scarf), read(target), finish());
  const first = await f.send("取围巾安排了吗？");
  assert.equal(lastObservation(f).publishable, false);
  assert.doesNotMatch(first.text, /已保存/);
  f.enqueue(search(scarf), () => {
    const page = lastObservation(f);
    assert.equal(page.candidates.length, 20);
    assert.equal(page.nextOffset, 20);
    return search(scarf, page.nextOffset);
  }, search(scarf, 40), read(target), finish());
  const paged = await f.send("再查一下取围巾。");
  assert.match(paged.text, /取围巾.*已保存/);
  assert.doesNotMatch(paged.text, /样例|未核实/);
  assert.equal(f.pending(), 0);
});

test("a corrected lookup resolves both exact terms for one record and leaves other questions open", async t => {
  const f = fixture(t, ["read"]);
  const ref = "档案", message = "先看蓝色样本。";
  await f.schedule("转交档案，" + message, { work: { ref, message } });
  const wrong = await reminder(f, scarf);
  const target = f.draft()!.id;
  f.enqueue(read(wrong, ref), search(ref), search(message), search(parcel),
    read(target), read(target, message), tool("finish_turn", { unverified: [ref, parcel] }));
  const result = await f.send("给档案的「先看蓝色样本。」发了吗？还有收快递。");
  assert.match(result.text, /档案.*等待你确认，尚未发送/);
  assert.doesNotMatch(result.text, /取围巾|已保存|档案」未核实|样本。」未核实/);
  assert.equal(result.text.match(/未核实/g)?.length, 1);
  assert.equal(result.text.match(/等待你确认/g)?.length, 1);
  assert.match(result.text, /「收快递」未核实/);
  assert.equal(f.sends.length, 0);
});

test("a previous exact object cannot discharge a current search whose page did not include it", async t => {
  const f = fixture(t, []);
  const target = await reminder(f, scarf);
  f.enqueue(read(target, scarf), finish());
  assert.match((await f.send("取围巾呢？")).text, /已保存/);
  f.enqueue(search(scarf, 1), search(parcel), prior(target, scarf), showExecution(target, { context: "上次那项" }));
  const mixed = await f.send("上次那项呢？另一条取围巾和收快递也办了吗？");
  assert.match(mixed.text, /上次.*取围巾.*已保存/);
  assert.match(mixed.text, /「取围巾」未核实/);
  assert.match(mixed.text, /「收快递」未核实/);
});

test("a short label requires the exact search page, target and current full title", async t => {
  const f = fixture(t, []);
  const title = "把褪色的围巾拿去补染", subject = "围巾";
  const target = await reminder(f, title);
  const input = { target, subject, title };
  for (const trial of [
    [tool("read_execution", input)],
    [search(subject, 1), tool("read_execution", input)],
    [search("补染"), tool("read_execution", input)],
    [search(subject), tool("read_execution", { ...input, title: "把围巾拿去补染" })],
    [search(subject), read(target, subject)],
  ]) {
    f.enqueue(...trial, finish());
    const wrong = await f.send("围巾和补染的事几点？");
    const detail = lastObservation(f);
    assert.equal(detail.publishable, false);
    assert.equal(detail.body, title);
    assert.doesNotMatch(wrong.text, /褪色|已保存|10:00/);
  }
  f.enqueue(search(subject), read(target), showExecution(target, subject));
  const result = await f.send("围巾那件事几点？");
  assert.equal(lastObservation(f).publishable, false);
  assert.match(lastObservation(f).instruction, /finish_turn.materials/);
  assert.match(result.text, /「围巾」.*「把褪色的围巾拿去补染」.*10:00/);
  assert.doesNotMatch(result.text, /未核实/);
  assert.equal(result.replyOrigin, "records");
});

test("a real shared phrase and a prior subject establish a candidate, never the current person's identity", async t => {
  const f = fixture(t, []);
  const title = "给爸爸打电话";
  const target = await reminder(f, title);
  f.enqueue(read(target, title), finish());
  const direct = await f.send("给爸爸打电话安排了吗？");
  assert.match(direct.text, /^提醒「给爸爸打电话」已保存/);
  f.enqueue(read(target), prior(target, title), finish());
  const previous = await f.send("给妈妈打电话的提醒也设了吗？");
  assert.doesNotMatch(previous.text, /爸爸|已保存|10:00/);
  assert.equal(previous.replyOrigin, "unverified");
  assert.equal(lastObservation(f).basis, "previous");

  for (const [raw, subject, select] of [
    ["给妈妈打电话的提醒也设了吗？", "打电话", false],
    ["妈妈打电话那件事呢？", "打电话", false],
    ["给我看看打电话的提醒。", "打电话", true],
    ["爸爸的提醒呢？", "爸爸", true],
    ["爸的提醒呢？", "爸", true],
  ] as const) {
    f.enqueue(search(subject), read(target), tool("read_execution", { target, subject, title }),
      select ? showExecution(target, subject) : finish());
    const candidate = await f.send(raw);
    assert.equal(lastObservation(f).basis, "candidate");
    if (!select) {
      assert.doesNotMatch(candidate.text, /爸爸|已保存|10:00/);
      assert.equal(candidate.replyOrigin, "unverified");
      continue;
    }
    assert.ok(candidate.text.startsWith("按「" + subject + "」查到的候选记录中，"));
    assert.match(candidate.text, /提醒「给爸爸打电话」.*10:00/);
    assert.doesNotMatch(candidate.text, /妈妈.*已保存|妈妈.*10:00/);
  }
  assert.equal(f.assistant.state().affairs!.length, 1);
});

for (const path of ["candidate", "previous", "reminder"] as const)
  test("a forced selection does not turn an inspected " + path + " into the answer to another question", async t => {
    const f = fixture(t, []);
    const title = "给爸爸打电话", asked = "给妈妈打电话", shared = "打电话";
    const target = await reminder(f, title);
    for (const claim of [undefined, asked, title]) {
      if (path === "previous") {
        f.enqueue(read(target, title), finish());
        const previous = await f.send(title + "安排了吗？");
        assert.match(previous.text, /给爸爸打电话.*已保存/);
        f.enqueue(prior(target, title));
      } else if (path === "candidate") {
        f.enqueue(search(shared), tool("read_execution", { target, subject: shared, title }));
      } else f.enqueue(tool("list_reminders"));
      f.enqueue(req => {
        const id = path === "reminder" ? listedMaterials(req).find(r => r.text.includes(title))!.id :
          executionRef(req, target);
        return tool("finish_turn", { materials: [claim ? { id, topic: claim } : id] });
      }, req => {
        const content = req.messages.at(-1)!.content;
        assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && content[0].is_error);
        assert.equal(JSON.parse(content[0].content).code, "answer_topic_required");
        return tool("finish_turn", { unverified: [asked] });
      });
      const reply = await f.send(asked + "的提醒也设了吗？");
      assert.equal(reply.replyOrigin, "unverified", reply.text);
      assert.match(reply.text, /^「给妈妈打电话」未核实/);
      assert.doesNotMatch(reply.text, /爸爸|已保存|10:00|没有设置/);
      assert.equal(reply.sources, undefined);
      assert.equal(f.pending(), 0);
      // The rejected answer did not make the inspected row the antecedent.
      f.enqueue(prior(target, title), finish());
      const subsequent = await f.send("那件事呢？");
      assert.equal(lastObservation(f).material, undefined);
      assert.doesNotMatch(subsequent.text, /爸爸|已保存|10:00/);
    }
    assert.equal(f.assistant.state().affairs!.length, 1);
  });

test("search can be broader than the selected topic and an incorrect choice is repairable without a second read", async t => {
  const f = fixture(t, []);
  const first = await reminder(f, "给爸爸打电话"), second = await reminder(f, "给妈妈打电话");
  const topic = "妈妈", ask = "妈妈的电话是几点？";
  f.enqueue(search("电话"), read(first), read(second), showExecution(first, topic), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /answer_topic_required/);
    return showExecution(second, topic)(req);
  });
  const answer = await f.send(ask);
  assert.equal(answer.replyOrigin, "records", answer.text);
  assert.match(answer.text, /按「电话」.*如果你说的「妈妈」.*给妈妈打电话.*10:00/);
  assert.doesNotMatch(answer.text, /爸爸|未核实/);
  assert.equal(f.pending(), 0);
});

test("a shared fragment cannot discard a contradictory name in a spoken question", async t => {
  const f = fixture(t, []);
  const title = "给爸爸打电话", topic = "打电话";
  const target = await reminder(f, title);
  for (const route of ["search", "reminder"]) {
    if (route === "search") f.enqueue(search(topic), read(target), showExecution(target, topic));
    else f.enqueue(tool("list_reminders"), req => {
      const id = listedMaterials(req).find(r => r.text.includes(title))!.id;
      return tool("finish_turn", { materials: [{ id, topic }] });
    });
    f.enqueue(req => {
      assert.match(JSON.stringify(req.messages.at(-1)), /answer_topic_required/);
      return search("给妈妈打电话");
    }, tool("finish_turn", { unverified: ["给妈妈打电话"] }));
    const voice = await f.assistant.speakTurn("给妈妈打电话的提醒也设了吗？", {
      call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000),
    });
    assert.match(voice, /给妈妈打电话.*未核实.*没找到匹配项/);
    assert.doesNotMatch(voice, /爸爸|10:00|没有安排/);
    assert.equal(f.pending(), 0);
  }
});

for (const [title, ask, shared] of [
  ["给爸爸打电话", "给妈妈打电话", "打电话"],
  ["给陈姐打电话", "给李姐打电话", "打电话"],
  ["寄出旧画夹", "寄出新画夹", "画夹"],
  ["call James today", "call Sarah today", "call"],
]) test("an incompatible qualification invalidates both the old reference and the narrower topic · " + ask, async t => {
  const f = fixture(t, []);
  const target = await reminder(f, title!);
  for (const topic of [ask!, shared!]) {
    f.enqueue(read(target, title), finish());
    assert.match((await f.send(title + "什么时候？")).text, /10:00/);
    f.enqueue(prior(target, title!), showExecution(target, { context: topic }), req => {
      assert.match(JSON.stringify(req.messages.at(-1)), /answer_topic_required/);
      return tool("finish_turn", { unverified: [ask] });
    });
    const answer = await f.send(ask + "呢？");
    assert.ok(answer.text.includes(ask!) && !answer.text.includes(title!), answer.text);
    assert.equal(answer.replyOrigin, "unverified");
    assert.equal(f.pending(), 0);
  }
});

test("a named citation cannot claim a contextual read without a verified previous version", async t => {
  const f = fixture(t, []);
  const target = await reminder(f, "取蓝围巾");
  f.enqueue(search("围巾"), read(target), showExecution(target, { context: "那件事" }),
    req => {
      assert.match(JSON.stringify(req.messages.at(-1)), /answer_topic_required/);
      return tool("finish_turn", { unverified: ["那件事"] });
    });
  const answer = await f.send("那件事还有围巾呢？");
  assert.equal(answer.replyOrigin, "unverified");
  assert.doesNotMatch(answer.text, /蓝围巾|已保存/);
  assert.equal(f.pending(), 0);
});

test("a validated reminder menu and contextual reads resolve each searched title once", async t => {
  const f = fixture(t, []);
  const title = "把褪色的围巾拿去补染", sheet = "洗床单";
  const first = await reminder(f, title), second = await reminder(f, sheet);
  await f.assistant.manage({ op: "reschedule", id: second, dueAt: start + 7200000 });
  f.enqueue(read(first, title), read(second, sheet), finish());
  const before = await f.send(title + "和" + sheet + "都安排了吗？");
  assert.match(before.text, /褪色.*10:00/);
  assert.match(before.text, /床单.*11:00/);
  const queries = ["窗帘", "床单", "围巾", "给妈妈打电话"];
  f.enqueue(...queries.map(q => search(q)), prior(first, title), prior(second, sheet),
    tool("list_reminders"), req => {
      const selected = listedMaterials(req).filter(row => row.text.includes(sheet));
      assert.equal(selected.length, 1);
      return tool("finish_turn", { materials: [{ id: executionRef(req, first), topic: "围巾" }, { id: selected[0]!.id, topic: "床单" }], unverified: queries });
    });
  const result = await f.send("窗帘、床单、围巾和给妈妈打电话分别几点？");
  assert.equal(result.text.match(/10:00/g)?.length, 1);
  assert.equal(result.text.match(/11:00/g)?.length, 1);
  assert.match(result.text, /「围巾」.*「把褪色的围巾拿去补染」.*10:00/);
  assert.match(result.text, /「洗床单」.*11:00/);
  assert.match(result.text, /「窗帘」未核实/);
  assert.match(result.text, /「给妈妈打电话」未核实/);
  assert.equal(result.text.match(/未核实/g)?.length, 2);
  assert.equal(f.pending(), 0);
});

test("a short title is validated against its exact candidate even when two names overlap", async t => {
  const f = fixture(t, []);
  const first = await reminder(f, "取蓝围巾");
  await reminder(f, "取绿围巾");
  f.enqueue(search("围巾"), tool("read_execution", { target: first, subject: "围巾", title: "取绿围巾" }), finish());
  const wrong = await f.send("围巾呢？");
  assert.equal(lastObservation(f).publishable, false);
  assert.doesNotMatch(wrong.text, /蓝围巾|绿围巾|已保存/);

  f.enqueue(search("围巾"), search("蓝围巾"), search("绿围巾"),
    tool("read_execution", { target: first, subject: "围巾", title: "取蓝围巾" }),
    tool("read_execution", { target: first, subject: "蓝围巾", title: "取蓝围巾" }), showExecution(first, "蓝围巾"));
  const selected = await f.send("蓝围巾和绿围巾都安排了吗？");
  assert.equal(selected.text.match(/已保存/g)?.length, 1);
  assert.match(selected.text, /「取蓝围巾」.*已保存/);
  assert.match(selected.text, /「绿围巾」未核实/);
  assert.equal(selected.text.match(/未核实/g)?.length, 1);
});

test("only a successfully selected reminder is an antecedent, even after a rejected selection", async t => {
  const f = fixture(t, []);
  const target = await reminder(f, scarf), other = await reminder(f, parcel);
  f.enqueue(tool("list_reminders"), req => {
    const menu = listedMaterials(req);
    const wrong = menu.find(row => row.text.includes(parcel))!;
    return tool("finish_turn", { materials: [wrong.id], unverified: ["本人没有问的内容"] });
  }, tool("list_reminders"), req => {
    const selected = listedMaterials(req).find(row => row.text.includes(scarf))!;
    return tool("finish_turn", { materials: [{ id: selected.id, topic: "围巾" }] });
  });
  const shown = await f.send("围巾安排几点？");
  assert.match(shown.text, /取围巾.*10:00/);
  assert.doesNotMatch(shown.text, /收快递/);
  await f.assistant.manage({ op: "pause", id: target });
  f.enqueue(prior(target, scarf), prior(other, parcel), showExecution(target, { context: "那件事" }));
  const next = await f.send("那件事有什么变化？");
  assert.equal(lastObservation(f).publishable, false);
  assert.match(next.text, /取围巾.*已暂停/);
  assert.doesNotMatch(next.text, /收快递/);
});

test("a missing version survives a later successful lookup without leaking data and can be corrected", async t => {
  const f = fixture(t, []);
  const first = await reminder(f, scarf), second = await reminder(f, parcel);
  f.enqueue(read("obsolete", scarf), read(second, parcel), finish());
  const partial = await f.send("取围巾和收快递呢？");
  assert.match(partial.text, /收快递.*已保存/);
  assert.match(partial.text, /另有 1 项未核实/);
  assert.doesNotMatch(partial.text, /obsolete|取围巾|编号/);
  assert.equal(partial.replyOrigin, undefined);

  f.enqueue(read("obsolete", scarf), read(second, parcel), search(scarf), read(first), finish());
  const corrected = await f.send("取围巾和收快递再核实一下。");
  assert.match(corrected.text, /取围巾.*已保存/);
  assert.match(corrected.text, /收快递.*已保存/);
  assert.doesNotMatch(corrected.text, /未核实|没有找到|编号/);
  assert.equal(corrected.replyOrigin, "records");
});

test("one stale reading leaves a separate selected record and only its antecedent intact", async t => {
  const f = fixture(t, []);
  const target = await reminder(f, scarf), other = await reminder(f, parcel);
  f.enqueue(search(scarf), search(parcel), read(target), read(other), async () => {
    await f.assistant.manage({ op: "pause", id: target });
    return finish();
  });
  const mixed = await f.send("取围巾和收快递都安排了吗？");
  assert.match(mixed.text, /收快递.*已保存/);
  assert.match(mixed.text, /变化|重新核对/);
  assert.match(mixed.text, /「取围巾」未核实/);
  assert.doesNotMatch(mixed.text, /取围巾.*已保存/);
  f.enqueue(prior(other, parcel), prior(target, scarf), showExecution(other, { context: "那件事" }));
  const next = await f.send("那件事呢？");
  assert.equal(lastObservation(f).publishable, false);
  assert.match(next.text, /收快递.*已保存/);
  assert.doesNotMatch(next.text, /取围巾|已暂停/);
});

test("a recipient shared by two cards cannot lend a verified reply to the other message", async t => {
  const f = fixture(t, ["read"]);
  const ref = "档案", blue = "先看蓝色样本。", green = "请换绿色样本。";
  await f.schedule("转交档案，" + blue, { work: { ref, message: blue } });
  const old = f.draft()!.id;
  await f.assistant.decide(old, "confirm", viewer.id);
  const origin = { session: "session", turnId: "sent", ts: start };
  f.events.push({ ...origin, id: "input-blue", kind: "user_message", text: blue },
    { ...origin, id: "reply-blue", kind: "assistant_message", text: "蓝色印好了。" });
  await f.schedule("再转交档案，" + green, { work: { ref, message: green } });
  const latest = f.draft()!.id;
  assert.notEqual(old, latest);

  f.enqueue(search(ref), read(old), finish());
  const wrong = await f.send("档案那封「请换绿色样本。」有回复了吗？");
  const observation = lastObservation(f);
  assert.equal(observation.replyId, "reply-blue");
  assert.equal(observation.publishable, false);
  assert.doesNotMatch(wrong.text, /蓝色|已接收|同轮回信/);
  assert.equal(wrong.sources, undefined);

  f.enqueue(read(latest, ref), finish());
  const current = await f.send("档案那封「请换绿色样本。」呢？");
  assert.match(current.text, /绿色样本.*档案.*尚未发送/);
  f.enqueue(prior(old, ref), finish());
  const switchCard = await f.send("那一封呢？");
  assert.equal(lastObservation(f).publishable, false);
  assert.doesNotMatch(switchCard.text, /蓝色|已接收|同轮回信/);
  assert.equal(switchCard.sources, undefined);

  f.enqueue(search(ref), read(old), read(latest), finish());
  const both = await f.send("把档案那两封的进度都给我看下。");
  assert.match(both.text, /蓝色样本.*档案.*已接收.*蓝色印好了/);
  assert.match(both.text, /绿色样本.*档案.*尚未发送/);
  assert.deepEqual(both.sources?.map(s => s.event), ["input-blue", "reply-blue"]);
  assert.equal(f.sends.length, 1);
});
