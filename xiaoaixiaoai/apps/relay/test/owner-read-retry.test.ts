import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { call, owner, workspace } from "./event-fixture.ts";
import type { LlmResult } from "../src/assistant/llm.ts";

for (const retry of ["all", "one", "one-with-write"] as const) {
  test("a repaired read no longer publishes its earlier batch rejection · " + retry, async t => {
    const read = call("read_agent", { agent: "pc/runtime:sample" });
    const list = call("list_supervisions", {});
    const batch = [list, read, call("load_tools", { names: ["start_supervision"] })];
    const steps: LlmResult[] = [{ ...list, content: batch.flatMap(c => c.content) }, list];
    if (retry === "all") steps.push(read);
    if (retry === "one-with-write") steps.push(call("stop_supervision", { id: "missing" }));
    // A successful owner lookup must not hide an unresolved service failure.
    steps.push(call("search_work", {}), call("finish_turn", { text: "核对过了。" }));
    const f = workspace(t, async () => steps.shift()!);
    f.grant();
    f.assistant.say("昨晚那件事怎么样了？", owner);
    await flush();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(answer.text, "核对过了。");
    const records = answer.dialogue?.records ?? "";
    assert.equal(records.includes("单独调用"), retry !== "all");
    assert.equal(records.includes("只能结束当前授权内"), retry === "one-with-write");
    assert.equal(answer.replyOrigin, retry === "all" ? "conversation" : "unverified");
    assert.deepEqual(f.reads, retry === "all" ? [f.a.key] : []);
    assert.deepEqual(f.submissions, []);
  });
}

test("a corrected agent selection clears its own denial but not an independent history lookup failure", async t => {
  const steps = [
    call("list_supervisions", { offset: -1 }),
    call("read_agent", { agent: "invalid" }),
    call("read_agent", { agent: "pc/runtime:sample" }),
    call("finish_turn", { text: "找到了原会话，值守记录还没查到。" }),
  ];
  const f = workspace(t, async () => steps.shift()!);
  f.grant();
  f.assistant.say("昨天查过几次？现在呢？", owner);
  await flush();
  const answer = f.assistant.state().items.at(-1)!;
  assert.equal(answer.dialogue?.records, "请核对托管编号和分页位置。");
  assert.deepEqual(f.reads, [f.a.key]);
  assert.deepEqual(f.submissions, []);
});

test("reading a different window cannot clear the original window's failed read", async t => {
  const steps = [
    call("read_agent", { agent: "pc/runtime:sample" }),
    call("read_agent", { agent: "pc/runtime:other" }),
    call("finish_turn", { text: "只读到了另一扇窗口。" }),
  ];
  const f = workspace(t, async () => steps.shift()!);
  f.grant(f.a);
  f.grant(f.b);
  f.hooks.onRead = async page => {
    if (page.sessionKey === f.a.sessionKey) throw new Error("第一扇窗口读取失败。");
  };
  f.assistant.say("这两个窗口都有进展吗？", owner);
  await flush();
  assert.deepEqual(f.reads, [f.a.key, f.b.key]);
  assert.equal(f.assistant.state().items.at(-1)?.dialogue?.records, "未能核对原会话，请检查电脑连接后重试。");
});
