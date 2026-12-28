import assert from "node:assert/strict";
import test from "node:test";
import { commit, finish, fixture, plan, stamp, time, viewer } from "./commitment-fixture.ts";

const message = "还会出错吗？";
const report = { when: "noReply", at: time(16) };
const work = { ref: "档案", message, report };

test("revising the body and the deadline rotates the confirmation and preserves unrelated private tasks", async t => {
  const f = fixture(t);
  const text = "取木盒";
  await f.schedule(message + text, { work, life: [{ op: "reminder", text, at: time(20) }] });
  const original = f.draft()!;
  const revised = "只核对版本号，不必运行。";
  await f.schedule("换成「" + revised + "」还有刚才说的晚半小时", { revision: {
    target: original.id, message: revised, report: { when: "noResult", at: "2026-01-05T16:30" },
  } });
  const next = f.draft()!;
  assert.notEqual(next.id, original.id);
  assert.equal(next.dueAt, stamp(16.5));
  assert.equal(next.onlyIfPending, true);
  assert.equal(!!next.onlyIfNoReply, false);
  assert.equal(next.text, revised);
  await assert.rejects(f.assistant.decide(original.id, "confirm", "admin"));
  assert.equal(f.sends.length, 0);
  await f.schedule("不用报进度了", { revision: { target: next.id, report: null } });
  assert.equal(f.draft()?.text, revised);
  assert.equal(f.draft()?.dueAt, undefined);
  assert.equal(f.assistant.state().affairs?.[0]?.dueAt, stamp(20));
  await f.assistant.decide(f.draft()!.id, "confirm", "admin");
  assert.deepEqual(f.sends.map(r => r.input), [revised]);
});

test("a separate viewer cannot target an admitted draft, even with an exact version id", async t => {
  const f = fixture(t);
  await f.schedule(message, { work });
  const original = f.draft()!;
  const other = f.store.createDevice({ kind: "viewer", name: "other" }).device;
  f.enqueue(plan({ revision: { target: original.id, report: null } }), finish());
  await f.send("不用汇报了", other);
  assert.equal(f.draft()?.id, original.id);
  assert.equal(f.draft()?.dueAt, stamp(16));
  assert.ok(!f.requests[3]!.system.includes(original.id));
});

test("a late tool result cannot target a draft edited in the meantime", async t => {
  const f = fixture(t);
  await f.schedule(message, { work });
  const original = f.draft()!;
  f.enqueue(plan({ revision: { target: original.id, report: null } }), () => {
    f.assistant.editDraft(original.id, "手工核对那一项。");
    return commit();
  }, finish());
  await f.send("把汇报取消掉吧", viewer);
  assert.equal(f.draft()?.text, "手工核对那一项。");
  assert.equal(f.draft()?.dueAt, stamp(16));
  assert.equal(f.sends.length, 0);
});

test("changing, pausing and resuming a watch never produces a send", async t => {
  const f = fixture(t);
  await f.schedule("那条进展帮我挂着", { work: { ref: work.ref, report } });
  const follow = () => f.assistant.state().affairs![0]!;
  const target = follow().id;
  await f.schedule("晚一个小时", { revision: { target, report: { ...report, at: time(17) } } });
  assert.equal(follow().dueAt, stamp(17));
  await f.schedule("先停", { revision: { target, op: "pause" } });
  assert.equal(follow().state, "paused");
  await f.schedule("接着看", { revision: { target, op: "resume" } });
  assert.equal(follow().state, "waiting");
  assert.equal(f.sends.length, 0);
  assert.equal(f.draft(), undefined);
});
