import assert from "node:assert/strict";
import test from "node:test";
import { briefingDue, setBriefTime } from "../src/assistant/projects.ts";
import { call, message, start, workspace } from "./event-fixture.ts";

test("a scheduled briefing follows local dates across DST and cannot replay the repeated hour", () => {
  const time = Date.parse("2026-11-01T04:55:00Z");
  const b = setBriefTime("01:10", time, "America/New_York")!;
  const once = briefingDue(b, time + 20 * 60_000);
  assert.equal(once, "2026-11-01");
  assert.equal(briefingDue({ ...b, lastDay: once }, time + 80 * 60_000), undefined);
  assert.equal(briefingDue(setBriefTime("08:01", start + 120000, "Asia/Shanghai")!, start + 130000), undefined);
  assert.throws(() => setBriefTime("26:10", time));
});

test("Astra chooses daily reads and priorities; a binding alone cannot bring its data into the brief", async (t) => {
  const f = workspace(t, async (req) => req.messages.length === 1
    ? call("read_agent", { agent: "pc/runtime:sample" }) : message("先看蓝色那组，第二轮数据还没到。"));
  f.hooks.review = async () => call("audit_reply",{kind:"conversation", speech:"先看蓝色那组，第二轮数据还没到。"});
  await f.bind(); await f.bind(f.b, "未授权项目");
  f.grant();
  await f.assistant.manage({ op: "create", kind: "todo", text: "私事不进简报" });
  await f.assistant.manage({ op: "briefing", time: "08:01" });
  await f.assistant.manage({ op: "quiet", until: start + 65_000 });
  await f.advance(61_000);
  assert.equal(f.history.length, 0);
  await f.advance(5000);
  assert.equal(f.history.length, 2);
  assert.ok(!JSON.stringify(f.history[0]).includes("sample 的原话"));
  assert.match(JSON.stringify(f.history[1]), /sample 的原话/);
  assert.doesNotMatch(JSON.stringify(f.history), /未授权项目|other 的原话|私事不进简报/);
  assert.deepEqual(f.reads, [f.a.key]);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0]!.body, "先看蓝色那组，第二轮数据还没到。");
  assert.equal(f.notices[0]!.service, "daily");
  assert.equal(f.assistant.state().items.at(-1)?.sources?.[0]?.event, "sample-reply");
  assert.deepEqual([...f.submissions, ...f.other], []);
  f.restart();
  await f.advance(5000);
  assert.equal(f.notices.length, 1);
  assert.equal(f.history.length, 2);
});

for (const failure of ["no Astra", "timeout", "model unavailable", "mid-read revoke", "schedule cancel"] as const) {
  test("daily schedule consumes the slot once on " + failure, async (t) => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const f = workspace(t, failure === "no Astra" ? undefined : async (req) => {
      if (failure === "model unavailable") throw new Error("injected");
      if (failure === "timeout") await wait;
      return req.messages.length === 1 ? call("read_agent", { agent: "pc/runtime:sample" }) : message();
    });
    await f.bind();
    f.grant();
    f.hooks.onRead = async () => {
      if (failure === "mid-read revoke") f.revoke();
      if (failure === "schedule cancel") await f.assistant.manage({ op: "briefing", time: null });
    };
    await f.assistant.manage({ op: "briefing", time: "08:01" });
    await f.advance(61_000);
    await f.advance(2000);
    release();
    await f.advance(5000);
    f.hooks.script = async () => message("不应自动重放");
    f.restart();
    await f.advance(5000);
    assert.equal(f.history.length, failure === "no Astra" ? 0 : 1);
    assert.deepEqual(f.reads, failure === "mid-read revoke" || failure === "schedule cancel" ? [f.a.key] : []);
    assert.deepEqual(f.notices, []);
  });
}
