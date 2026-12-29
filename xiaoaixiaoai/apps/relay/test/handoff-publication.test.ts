import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import { call, owner, text, workspace } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

test("the selected handoff, not the last lookup, owns the detail link and the next conversation pointer", async t => {
  const f = workspace(t, async () => text("好。"));
  f.a.title = f.b.title = "排印检查";
  const ask = async (message: string) => {
    f.assistant.say(message, owner);
    await flush();
    const reply = f.assistant.state().items.at(-1)!;
    assert.equal(reply.role, "assistant");
    assert.ok(!reply.error, reply.text);
    return reply;
  };
  const confirm = async (agent: string, goal: string) => {
    let step = 0;
    f.hooks.script = async () => !step++ ? call("start_supervision", { agent, goal, acceptance: "有打印样张" })
      : call("finish_turn", {});
    await ask("请盯一下" + goal);
    const card = f.assistant.state().items.findLast(i => i.action?.kind === "supervise")!.action!;
    await f.assistant.decide(card.id, "confirm", owner.id);
    return card.supervisionDraft!.id;
  };
  f.grant(f.a);
  f.grant(f.b);
  const first = await confirm(f.a.key, "核对折页线");
  const other = await confirm(f.b.key, "核对封面颜色");
  const answer = "**折页线**还没有新样张。\n\n我会接着看。";
  for (const mode of ["one", "multiple", "unselected"] as const) {
    let step = 0, row = "";
    f.hooks.script = async req => {
      switch (step++) {
        case 0: return call("list_supervisions", { id: first });
        case 1: row = listedMaterials(req)[0]!.id; return call("list_supervisions", { id: other });
        default: return mode === "unselected" ? text("两项都看了。")
          : call("finish_turn", { text: answer, materials: mode === "one" ? [row] : [row, listedMaterials(req)[0]!.id] });
      }
    };
    const reply = await ask("折页线怎么样了？封面也看一下。");
    assert.equal(reply.supervisionId, mode === "one" ? first : undefined);
    if (mode !== "one") continue;
    assert.equal(reply.text, answer);
    assert.match(reply.dialogue!.records!, /折页线/);
    assert.doesNotMatch(reply.dialogue!.records!, /封面颜色/);
    f.restart();
    f.hooks.script = async () => text("没有收到新样张。");
    await ask("现在呢？");
    const previous = JSON.stringify(f.history.at(-1)!.messages);
    assert.ok(previous.includes(first) && !previous.includes(other));
  }
  for (const target of [f.a, f.b]) {
    let step = 0;
    f.hooks.script = async () => {
      if (!step++) return call("list_supervisions", { id: first });
      if (step === 2) return call("read_agent", { agent: target.key });
      return text("我看了原会话。");
    };
    const result = await ask("再看看原会话。");
    assert.equal(result.supervisionId, target === f.a ? first : undefined);
  }
  f.revoke(f.a);
  f.grant(f.a);
  f.hooks.script = async () => text("等你再确认。");
  await ask("还能查到吗？");
  assert.ok(!JSON.stringify(f.history.at(-1)!.messages).includes(first));
  assert.deepEqual(f.submissions, []);
});
