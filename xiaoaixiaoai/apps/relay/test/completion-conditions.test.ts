import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { LlmResult } from "../src/assistant/llm.ts";
import { commit, finish, plan } from "./commitment-fixture.ts";
import { message, owner, workspace } from "./event-fixture.ts";

const sent = "背景改用你说的第二种吧，记得别漏掉版权标注。";
const condition = "等两个尺寸和版权标注全做完了再叫我，光说收到别叫。";
const privateText = "取体检单";
const follow = (condition: string, append?: boolean) => ({ when: "completion", condition, append });
const final = "横版和竖版都用了暗蓝色，版权标注已逐张核对。";
type Facts = { text: string; objective?: { source: string; text: string; ownerConditions?: string[] } };

function scenario(t: TestContext, verdict: (facts: Facts) => string | Promise<string> = () => "ok") {
  const calls: Facts[] = [];
  const prompts: string[] = [];
  const steps: LlmResult[] = [];
  const f = workspace(t, async req => {
    if (steps.length) return steps.shift()!;
    prompts.push(JSON.stringify(req.messages));
    const facts = JSON.parse(String(req.messages[0]!.content).split("\n").at(-1)!).facts;
    calls.push(facts);
    return message("不采用模型写的正文。", await verdict(facts));
  });
  f.a.status = "idle";
  f.grant();
  const say = async (text: string, ...next: LlmResult[]) => {
    steps.push(...next, finish());
    f.assistant.say(text, owner);
    await flush();
    assert.equal(steps.length, 0);
  };
  const card = () => f.assistant.state().items.findLast(i => i.action)?.action;
  const watch = () => f.assistant.state().affairs?.find(a => a.kind === "follow");
  const draft = async () => {
    await say("转告她「" + sent + "」", plan({ work: { ref: f.a.key, message: sent } }), commit());
    const action = card()!;
    assert.equal(action.onCompletion, undefined);
    return action;
  };
  const revise = async (target: string, text: string, append?: boolean) => {
    await say(text, plan({ revision: { target, report: follow(text, append) } }), commit());
  };
  const report = async (id: string, text: string, turnId = "first") => {
    f.pages.get(f.a.key)!.push({ kind: "assistant_message", id, text, turnId, session: f.a.sessionKey!, ts: f.now });
    f.publish({ updatedAt: f.now + 1 });
    await f.advance(2500);
  };
  return { f, calls, prompts, say, card, watch, draft, revise, report };
}

test("conditions added to a draft reach only the authorized completion wake and survive chat clear and restart", async t => {
  // A verdict that would produce a false positive without the owner's extra criteria.
  const s = scenario(t, facts => facts.objective?.ownerConditions?.includes(condition) && facts.text !== final ? "skip" : "ok");
  const { f, calls, say, card, watch, report } = s;
  const old = await s.draft();
  const request = "改好的这份给封面吧。" + condition + "顺便记得" + privateText;
  const revised = (value: unknown) => plan({ revision: { target: old.id, report: value } });
  await say(request, revised({ when: "completion" }), revised(follow("只要收到就行")),
    revised(follow(condition)), commit());
  const fresh = card()!;
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.onCompletion, true);
  const receipt = f.assistant.state().items.at(-1)!;
  assert.ok(receipt.text.includes("「" + condition + "」"), receipt.text);
  assert.ok(!receipt.text.includes(privateText));
  assert.equal(fresh.text, sent);
  assert.doesNotMatch(JSON.stringify(fresh), /两个尺寸|取体检单/);
  assert.equal(watch(), undefined);
  await assert.rejects(f.assistant.decide(old.id, "confirm", owner.id));
  assert.equal(f.submissions.length, 0);
  await f.assistant.decide(fresh.id, "confirm", owner.id);
  await f.assistant.decide(fresh.id, "confirm", owner.id);
  assert.equal(f.submissions.length, 1);
  assert.doesNotMatch(JSON.stringify([f.submissions, watch()]), /两个尺寸|取体检单/);
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("assistantCardOrigins")), /两个尺寸|取体检单/);
  f.pages.get(f.a.key)!.push({ kind: "user_message", id: "original", text: sent, turnId: "ours",
    session: f.a.sessionKey!, ts: f.now });
  f.assistant.clear();
  f.restart();
  await report("part", "版权标注已核对，横版已经导出。", "ours");
  assert.deepEqual(calls[0]?.objective, { source: "confirmed_message", text: sent, ownerConditions: [condition] });
  assert.equal(f.notices.length, 0);
  assert.equal(watch()?.state, "replied");
  f.restart();
  f.publish({ updatedAt: f.now });
  await f.advance(3000);
  assert.equal(calls.length, 1);
  await report("final", final, "ours");
  assert.deepEqual(calls[1]?.objective, calls[0]!.objective);
  assert.doesNotMatch(JSON.stringify(s.prompts), /取体检单|改好的这份|只要收到|requestId|acceptedRequest/);
  assert.equal(watch()?.state, "done");
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("affairs")), /两个尺寸|取体检单/);
  assert.deepEqual(f.notices.map(n => n.eventId), ["final"]);
  assert.deepEqual(f.assistant.state().items.find(i => i.notice)?.sources?.map(src => src.event), ["original", "final"]);
  f.restart();
  f.publish({ updatedAt: f.now });
  await f.advance(62000);
  assert.equal(calls.length, 2);
  assert.equal(f.notices.length, 1);
  assert.equal(f.submissions.length, 1);
});

test("only the current owner clause appears in a confirmation, never a neighbor or a retired condition", async t => {
  const { f, say, card, revise } = scenario(t);
  await say(sent + condition, plan({ work: { ref: f.a.key, message: sent, report: follow(condition) } }), commit());
  const first = f.assistant.state().items.at(-1)!;
  assert.ok(first.text.includes(condition) && !first.draftNote);
  assert.ok(!first.sources?.length);
  const extra = "还得等印刷厂也签收。";
  await revise(card()!.id, extra, true);
  const second = f.assistant.state().items.at(-1)!;
  assert.ok(second.text.includes(extra) && !second.text.includes(condition));
  assert.match(second.text, /新增完成通知条件/);
  assert.equal(card()?.text, sent);
  assert.ok(!JSON.stringify(card()).includes(extra));
  assert.deepEqual(f.submissions, []);
});

test("missing, invented or overlapping conditions cannot reserve an outgoing draft or a private errand", async t => {
  const { f, say, card, watch } = scenario(t);
  const full = condition + "然后提醒我" + privateText;
  for (const invalid of [{ when: "completion" }, follow("等其他人回复"), follow(full), follow(condition, true)]) {
    await say("告诉她「" + sent + "」。" + full,
      plan({ work: { ref: f.a.key, message: sent, report: invalid }, life: [{ op: "todo", text: privateText }] }), commit());
    assert.equal(card(), undefined);
    assert.equal(watch(), undefined);
    assert.equal(f.assistant.state().affairs?.length, 0);
    assert.equal(f.submissions.length, 0);
  }
});

test("the same literal cannot be silently repurposed across delivery, notification and private work", async t => {
  const { f, say, card, watch } = scenario(t);
  const clause = "完成后告诉我";
  const work = { ref: f.a.key, message: clause, report: follow(clause) };
  const life = [{ op: "todo", text: clause }];
  await say("给她转告「" + clause + "」", plan({ work }), commit());
  assert.equal(card(), undefined);
  await say("给她转告「" + clause + "」，你也等" + clause, plan({ work, life }), commit());
  assert.equal(card(), undefined);
  assert.equal(f.assistant.state().affairs?.length, 0);
  await say("给她转告「" + clause + "」，你也等" + clause + "，另记一项待办「" + clause + "」",
    plan({ work, life }), commit());
  assert.equal(card()?.text, clause);
  assert.equal(card()?.onCompletion, true);
  assert.equal(f.assistant.state().affairs?.length, 1);
  assert.equal(watch(), undefined);
  assert.equal(f.submissions.length, 0);
});

test("standalone follow terms replace or extend prior terms, without reviving a quiet reply", async t => {
  const { f, say, watch, revise, report, calls } = scenario(t);
  await say(condition + "另外记下" + privateText, plan({
    work: { ref: f.a.key, report: follow(condition) }, life: [{ op: "todo", text: privateText }],
  }), commit());
  const id = watch()!.id;
  await f.assistant.manage({ op: "quiet", until: f.now + 20000 });
  await report("old", final);
  assert.equal(calls.length, 0);
  const deferred = f.store.getSetting<unknown[]>("assistantDeferred");
  assert.equal(deferred?.length, 1);
  assert.doesNotMatch(JSON.stringify(deferred), /两个尺寸|取体检单/);
  const revised = "改成导出矢量源文件再通知我。";
  const detail = "还得等发票交齐。";
  await revise(id, revised);
  await revise(id, detail, true);
  assert.deepEqual(f.store.getSetting("assistantDeferred"), []);
  f.restart();
  await f.advance(22000);
  assert.equal(calls.length, 0);
  await report("fresh", "矢量源文件已导出，发票都交了。");
  assert.deepEqual(calls[0]?.objective?.ownerConditions, [revised, detail]);
  assert.doesNotMatch(JSON.stringify(calls), /两个尺寸|取体检单/);
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.notices.map(n => n.eventId), ["fresh"]);
});

test("a stale verdict cannot close a follow after its owner replaces the notification condition", async t => {
  let release!: (verdict: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const { f, say, watch, revise, report, calls } = scenario(t, () => pending);
  await say(condition, plan({ work: { ref: f.a.key, report: follow(condition) } }), commit());
  await report("old", final);
  assert.equal(calls.length, 1);
  const revised = "改成只等校样交付。";
  await revise(watch()!.id, revised);
  release("ok");
  await flush();
  assert.equal(f.notices.length, 0);
  assert.equal(watch()?.state, "replied");
  await report("fresh", "校样已交付。");
  assert.deepEqual(calls[1]?.objective?.ownerConditions, [revised]);
  assert.deepEqual(f.notices.map(n => n.eventId), ["fresh"]);
});

test("a send confirmation alone cannot recreate a removed completion condition or grant background access", async t => {
  const { f, draft, card, watch, calls, say, revise } = scenario(t);
  const old = await draft();
  await revise(old.id, condition);
  const tracked = card()!;
  await say("不用跟我说完成了。", plan({ revision: { target: tracked.id, report: null } }), commit());
  const standalone = card()!;
  assert.equal(standalone.onCompletion, undefined);
  await f.assistant.decide(standalone.id, "confirm", owner.id);
  assert.equal(watch()?.onCompletion, undefined);
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("affairs")), /两个尺寸/);
  f.revoke();
  f.grant(f.a, ["read"]);
  f.restart();
  const count = f.reads.length;
  f.publish();
  await f.advance(62000);
  assert.deepEqual(calls, []);
  assert.equal(f.reads.length, count);
  assert.equal(f.submissions.length, 1);
});

test("cancelling a draft drops its private condition and a later send for the same agent does not inherit it", async t => {
  const { f, draft, card, watch, revise, say } = scenario(t);
  await revise((await draft()).id, condition);
  const old = card()!;
  await f.assistant.decide(old.id, "cancel", owner.id);
  await f.assistant.decide(old.id, "confirm", owner.id);
  assert.equal(f.submissions.length, 0);
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("assistantCardOrigins")), /两个尺寸/);
  f.restart();
  const second = "改天再一起讨论。";
  await f.advance(1);
  await say("给她带话「" + second + "」", plan({ work: { ref: f.a.key, message: second } }), commit());
  const replacement = card()!;
  assert.notEqual(replacement.id, old.id);
  await f.assistant.decide(replacement.id, "confirm", owner.id);
  assert.equal(watch()?.onCompletion, undefined);
  assert.equal(f.submissions.length, 1);
  assert.doesNotMatch(JSON.stringify([f.store.getSetting("affairs"), f.submissions]), /两个尺寸/);
});

for (const outcome of ["partial", "completed", "paused", "cancelled", "revoked"] as const) {
  test("a general agent stop cannot bypass or duplicate a scoped completion wake · " + outcome, async t => {
    // Model a general notification that would interrupt the owner if a
    // delayed status edge could outlive or bypass its completion follow.
    const { f, say, watch, calls } = scenario(t, facts => facts.objective && facts.text !== final ? "skip" : "ok");
    await say(condition, plan({ work: { ref: f.a.key, report: follow(condition) } }), commit());
    const id = watch()!.id;
    f.publish({ status: "working" });
    await f.advance(2500);
    if (outcome === "paused") await f.assistant.manage({ op: "pause", id });
    f.reply(outcome === "completed" ? final : "先做了横版。");
    f.publish({ status: "idle", updatedAt: f.now + 1 });
    if (outcome === "cancelled") await f.assistant.manage({ op: "cancel", id });
    if (outcome === "revoked") { f.revoke(); f.grant(); }
    await flush();
    await f.advance(2500);
    assert.deepEqual(f.notices.map(n => n.eventId), outcome === "completed" ? ["next"] : []);
    assert.equal(calls.length, outcome === "partial" || outcome === "completed" ? 1 : 0);
    assert.ok(calls.every(c => c.objective?.ownerConditions?.[0] === condition));
    if (outcome === "completed" || outcome === "cancelled") {
      // A new turn after closure still receives ordinary activity alerts.
      f.publish({ status: "working", turn: 2 });
      f.publish({ status: "idle" });
      await f.advance(3000);
      assert.equal(f.notices.at(-1)?.kind, "done");
      assert.equal(calls.at(-1)?.objective, undefined);
    }
  });
}
