import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, tool, viewer } from "./commitment-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

type Source = { id: string; version: number };
type Group = { id: string; parts: { source: Source; state: string; text: string;
  conditions: { item: string; authored: string }[] }[] };
const active = (req: LlmRequest): Group[] =>
  JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
const time = "明晚七点二十三分";
const at = "2026-01-06T19:23";
const message = "把配色样张发我看看。";
const personal = (text: string) => ({ purpose: "life", text });

test("a correction and a completed appointment in the same utterance keep separate owner evidence", async t => {
  const f = fixture(t, []);
  const scarf = "把褪色的围巾拿去补染";
  const laundry = "洗床单";
  const defer = (text: string, source: unknown = "new") => tool("ask_owner", {
    mode: "new", need: "defer", focus: text, parts: [{ ...personal(text), source }],
  });
  f.enqueue(defer("洗窗帘"));
  await f.send("我怕忘了，回头提醒我洗窗帘。现在还定不了几点。");
  f.enqueue(req => defer(scarf, { new: active(req).flatMap(group => group.parts.map(p => p.source)),
    request: "还有，提醒我把褪色的围巾拿去补染，时间也没定。" }));
  await f.send("还有，提醒我把褪色的围巾拿去补染，时间也没定。");
  const before = f.assistant.state(viewer.id).works!;
  const scarfAt = "2026-01-05T17:40";
  const laundryAt = "2026-01-05T15:12";
  let first: Group;
  f.enqueue(req => {
    const pending = active(req);
    first = pending[0]!;
    const second = pending[1]!;
    return plan({ continuation: second.id, life: [{
      op: "reminder", text: scarf, at: scarfAt, source: second.parts[0]!.source,
      basis: [{ authored: "下午五点四十" }],
    }] });
  }, commit(), () => tool("ask_owner", {
    mode: "continue", continuation: first.id, need: "defer", focus: laundry,
    parts: [{ ...personal(laundry), source: first.parts[0]!.source, conditions: [] }],
  }));
  await f.send("说岔了，第一件换成洗床单，窗帘算了。围巾那件不动，下午五点四十去。");
  const verify = () => {
    const rows = f.assistant.state(viewer.id).works!;
    assert.equal(rows.length, 2);
    const a = rows.find(w => w.title === laundry)!;
    const b = rows.find(w => w.title === scarf)!;
    assert.equal(a.id, before.find(w => w.title === "洗窗帘")!.id);
    assert.equal(b.id, before.find(w => w.title === scarf)!.id);
    assert.equal(b.state, "completed");
    assert.doesNotMatch(JSON.stringify(a.details ?? []), /围巾|补染|五点四十|窗帘/);
    assert.ok(!a.details?.includes("回头提醒我"));
    assert.doesNotMatch(JSON.stringify(b.details ?? []), /洗床单|窗帘|第一件|三点十二/);
    return a.state;
  };
  assert.equal(verify(), "open");
  let seen: Group[] = [];
  f.enqueue(req => {
    seen = active(req);
    return plan({ continuation: seen[0]!.id, life: [{
      op: "reminder", text: laundry, at: laundryAt, source: seen[0]!.parts[0]!.source,
      basis: [{ authored: "下午三点十二分" }],
      addition: additionFor(req, "reminder", "床单下午三点十二分"),
    }] });
  }, commit(), finish());
  await f.send("回来啦。床单下午三点十二分，你看着办。");
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /围巾|补染|五点四十|窗帘/);
  assert.equal(verify(), "completed");
  assert.deepEqual(new Map(f.assistant.state().affairs!.map(a => [a.text, a.dueAt])), new Map([
    [scarf, Date.parse(scarfAt + "+08:00")], [laundry, Date.parse(laundryAt + "+08:00")],
  ]));
  assert.equal(f.sends.length, 0);
  assert.equal(f.pending(), 0);
});

for (const variant of ["dismiss", "draft", "revoke", "unrelated grant", "second reminder"]) {
  test("owner can finish the surviving appointment without repeating its known time · " + variant, async t => {
    const f = fixture(t);
    const twoPrivate = variant === "second reminder";
    const subject = twoPrivate ? "收快递" : "取过冬的围巾";
    const question = twoPrivate ? "这几件事分别想定在几点？" : "这句话想捎给「档案」吗？";
    const other = twoPrivate ? personal("买面包") : { purpose: "message", text: message, recipients: [f.agent.key] };
    f.enqueue(tool("ask_owner", { parts: [{ ...personal(subject), conditions: twoPrivate ? [] : [time] }, other],
      mode: "new", need: twoPrivate ? "times" : "recipient" }));
    const first = await f.send(twoPrivate ? "提醒我收快递和买面包，时间待会告诉你。" :
      "请在" + time + "提醒我" + subject + "。再给项目传句话“" + message + "”两件都等我确认。");
    assert.equal(first.text, question);
    if (twoPrivate) {
      f.enqueue(req => {
        const job = active(req)[0]!;
        return tool("ask_owner", { continuation: job.id, mode: "continue",
          need: "defer", focus: "买面包", parts: [
            { ...personal(subject), source: job.parts[0]!.source, conditions: [time] },
            { ...other, source: job.parts[1]!.source, conditions: [] },
          ] });
      });
      await f.send("收快递就" + time + "，面包的时间还没定，先别设。");
    }
    if (variant === "dismiss" || twoPrivate) {
      f.enqueue(req => {
        const job = active(req)[0]!;
        return tool("dismiss_request", { target: job.id, source: job.parts[1]!.source });
      }, finish());
      await f.send("第二件取消。");
    } else if (variant === "draft") {
      f.enqueue(req => {
        const job = active(req)[0]!;
        return plan({ continuation: job.id, work: { ref: f.agent.key, message, source: job.parts[1]!.source } });
      }, commit(), finish());
      await f.send("只给档案拟好，第一件先留着。");
      assert.equal(f.draft()?.state, "pending");
    } else if (variant === "revoke") f.revoke();
    else {
      const next = { ...f.agent, key: "demo/runtime:other", localId: "other", sessionKey: "next" };
      f.agents.push(next);
      grant(f.assistant, next, ["read"]);
    }
    f.advance(3600_000);
    let sawTime = false;
    let outcome = "";
    f.enqueue(req => {
      const job = active(req)[0]!;
      const citations = job.parts[0]!.conditions.filter(c => c.authored.includes(time));
      sawTime = citations.length === 1;
      if (!sawTime) return tool("ask_owner", { need: "time", parts: [], continuation: job.id });
      const { item, authored } = citations[0]!;
      return plan({ continuation: job.id, life: [{
        op: "reminder", text: subject, at, source: job.parts[0]!.source, resume: "第一件就按刚才的时间办。", basis: [{ item, authored }],
      }] });
    }, commit(), req => {
      outcome = JSON.stringify(req.messages.at(-1));
      return finish();
    });
    const result = await f.send("第一件就按刚才的时间办。");
    assert.ok(sawTime, "model input must contain the surviving condition on the right item");
    assert.match(outcome, /applied/);
    assert.ok(outcome.includes(subject));
    assert.ok(result.text.includes(subject));
    assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[subject, Date.parse(at + "+08:00")]]);
    assert.equal(f.sends.length, 0);
    assert.equal(f.pending(), 0);
  });
}

test("owner changes a paused job after taking it over, then explicitly resumes by its current source", async t => {
  const f = fixture(t, []);
  const title = "去药店拿口罩";
  f.enqueue(tool("ask_owner", { need: "time", parts: [personal(title)] }));
  await f.send("提醒我" + title);
  f.enqueue(req => tool("control_work", { ...active(req)[0]!.parts[0]!.source, op: "pause" }), finish());
  const pause = await f.send("等一下，先别设。");
  assert.match(pause.text, /已暂停/);
  const paused = f.assistant.state(viewer.id).works![0]!;
  f.assistant.controlWork(viewer.id, { id: paused.id, version: paused.version, op: "takeover" });
  await f.schedule("等会儿", { life: [{ op: "reminder", text: title, at }] });
  assert.deepEqual(f.assistant.state().affairs, []);
  f.enqueue(req => tool("control_work", { ...active(req)[0]!.parts[0]!.source, op: "resume" }), req => {
    const last = req.messages.at(-1)!.content;
    const output = Array.isArray(last) && last[0]?.type === "tool_result" ? last[0].content : "";
    const { pending } = JSON.parse(String(output)) as { pending: Group[] };
    return plan({ life: [{ op: "reminder", text: title, at, source: pending[0]!.parts[0]!.source,
      basis: [{ authored: time }] }] });
  }, commit(), finish());
  await f.send("还是你来，改到明晚七点二十三分。");
  const finished = f.assistant.state(viewer.id);
  assert.equal(finished.works![0]!.state, "completed");
  assert.deepEqual(finished.affairs!.map(a => a.text), [title]);
  assert.equal(finished.affairs![0]!.dueAt, Date.parse(at + "+08:00"));
  assert.equal(f.sends.length, 0);
});
