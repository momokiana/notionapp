import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { grant, viewer, plan, commit, finish, time, response } from "./commitment-fixture.ts";
import type { LlmResult } from "../src/assistant/llm.ts";
import { setTimeZone } from "../src/assistant/timezone.ts";
import type { Agent, ConvEvent, OriginalRequest, RpcMethod, RpcParams, RpcResult } from "@xiaoaixiaoai/protocol";

setTimeZone("Asia/Shanghai");
const start = Date.parse("2026-01-05T01:00:00Z");
const at = (hour: number) => start + (hour - 9) * 3600000;
const body = "存档的问题修好了吗？";
const ask = "帮我问问重构那边，" + body;
const parcel = "晚上八点提醒我取快递。";
const cases = [
  "下午五点前没结果也告诉我。" + parcel,
  "下午五点要是还没结果就告诉我。" + parcel,
  "晚上八点提醒我取快递，下午五点前没结果也告诉我。",
  "到下午五点要是没结果也告诉我。",
  "下午五点还没回就跟我说一声。" + parcel,
];
async function until(fn: () => unknown) {
  for (let i = 0; i < 150 && !fn(); i++) await delay(10);
  assert.ok(fn());
}

const promise = (when = "noResult", reminder = true) => ({
  work: { ref: "重构", message: body, report: { when, at: time(17) } },
  ...(reminder ? { life: [{ op: "reminder", text: "取快递", at: time(20) }] } : {}),
});

function setup(t: TestContext) {
  const script: LlmResult[] = [];
  const dir = mkdtempSync(join(tmpdir(), "commitments-"));
  const path = join(dir, "data.sqlite");
  const agent: Agent = {
    key: "d/runtime:test",
    deviceId: "d",
    source: "runtime",
    harness: "codex",
    localId: "test",
    sessionKey: "one",
    title: "重构",
    where: "示例",
    isShell: false,
    status: "idle",
    originalWindow: true,
    updatedAt: start,
  };
  let now = start,
    store = new Store(path),
    models = 0;
  const sends: OriginalRequest[] = [];
  const events: ConvEvent[] = [
    { kind: "assistant_message", id: "old", turnId: "old", ts: start, session: "one", text: "初步调查" },
  ];
  let onRead: (() => Promise<void>) | undefined;
  function build() {
    return new Assistant({
      store,
      now: () => now,
      reminderTickMs: 20,
      llm: async () => {
        models++;
        return script.shift() ?? response("没有新的判断。");
      },
      host: {
        agents: () => [agent],
        devices: () => [],
        log() {},
        toViewers() {},
        async call<M extends RpcMethod>(_device: string, method: M, p: RpcParams<M>): Promise<RpcResult<M>> {
          if (method === "session.events" && onRead) await onRead();
          if (method === "session.events")
            return { sessionKey: "one", events: [...events], more: false, nextBefore: null } as RpcResult<M>;
          if (method === "runtimeSessions.submit") {
            sends.push(p as OriginalRequest);
            throw Error("dropped");
          }
          assert.equal(method, "runtimeSessions.receipt");
          assert.deepEqual(p, sends[0]);
          return { requestId: sends[0]!.requestId, status: "accepted", turnId: "this-turn" } as RpcResult<M>;
        },
      },
    });
  }
  let a = build();
  grant(a, agent);
  const close = () => {
    a.close();
    store.close();
  };
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reload = () => {
    close();
    store = new Store(path);
    a = build();
    a.setModelRuntime(undefined);
  };
  const state = () => a.state();
  const follow = () => state().affairs!.find((f) => f.kind === "follow");
  const draft = () => state().items.findLast((i) => i.action?.kind === "send")?.action;
  const notices = () => state().items.flatMap((i) => (i.notice ? [i.notice] : []));
  const say = async (text: string, input: Record<string, unknown> = promise()) => {
    script.push(plan(input), commit(), finish());
    const item = a.say(text, viewer);
    await until(() =>
      state()
        .items.slice(state().items.findIndex((i) => i.id === item.id) + 1)
        .some((i) => i.role === "assistant" && !i.action),
    );
    return state().items.at(-1)!.text;
  };
  const reply = (text: string, turnId = "this-turn", partial = false) => {
    events.push({ id: "r" + events.length, kind: "assistant_message", turnId, session: "one", text, ts: now, partial });
  };
  const send = async () => {
    const id = draft()!.id;
    await Promise.all([a.decide(id, "confirm", "admin"), a.decide(id, "confirm", "admin")]);
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.input, body);
    assert.doesNotMatch(JSON.stringify(sends), /快递|八点|五点|权限/);
    events.push({ id: "sent", kind: "user_message", text: body, session: "one", ts: now, turnId: "this-turn" });
  };
  return {
    say,
    reply,
    send,
    reload,
    state,
    notices,
    follow,
    draft,
    sends,
    models: () => models,
    advance: (hour: number) => {
      now = at(hour);
    },
    decide: (id: string) => a.decide(id, "confirm", "admin"),
    cancel: (id: string) => a.decide(id, "cancel", "admin"),
    clear: () => a.clear(),
    speak: (text: string, signal: AbortSignal, watch: boolean) => {
      script.push(plan({ work: { ref: "重构", ...(watch ? {} : { message: body }) } }), commit(), finish());
      return a.speakTurn(text, { signal, turnId: "test-voice", call: { deviceId: viewer.id } });
    },
    blockReads() {
      let release!: () => void, started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      onRead = () => {
        started();
        return wait;
      };
      return { entered, release };
    },
  };
}

for (const [i, phrase] of cases.entries()) {
  test(
    "spoken handoff " + (i + 1) + " persists exact conditions, one submission and independent private reminder",
    async (t) => {
      const f = setup(t);
      const line = await f.say(ask + phrase, promise(i === 4 ? "noReply" : "noResult", i !== 3));
      assert.match(line, /17:00/);
      assert.doesNotMatch(line, /已发送|确认了权限/);
      assert.equal(f.models(), 3);
      assert.equal(f.draft()?.dueAt, at(17));
      assert.equal(!!f.draft()?.onlyIfNoReply, i === 4);
      assert.equal(f.sends.length, 0);
      await f.send();
      f.reply("还在查");
      f.reload();
      await until(() => f.draft()?.delivery?.replyId);
      assert.equal(f.follow()?.dueAt, at(17));
      assert.equal(f.follow()?.state, "replied");
      f.reload();
      f.advance(17);
      await until(() => f.follow()?.reportedAt);
      assert.equal(f.notices().length, i === 4 ? 0 : 1);
      if (i !== 4) assert.match(f.notices()[0]!.body, /还在查/);
      f.advance(20);
      if (i !== 3) await until(() => f.notices().some((n) => n.body === "取快递"));
      f.reload();
      await delay(60);
      assert.deepEqual(
        f
          .notices()
          .filter((n) => n.ts >= at(20))
          .map((n) => n.body),
        i === 3 ? [] : ["取快递"],
      );
      assert.equal(f.notices().filter((n) => n.ts < at(20)).length, i === 4 ? 0 : 1);
      assert.equal(f.sends.length, 1);
    },
  );
}
for (const kind of ["none", "foreign", "partial", "progress", "conclusion", "decision"]) {
  test("only a complete matching reply suppresses a no-response promise: " + kind, async (t) => {
    const f = setup(t);
    await f.say(ask + cases[4], promise("noReply"));
    await f.send();
    if (kind === "foreign") f.reply("已修复。", "older");
    if (kind === "partial") f.reply("还在查", "this-turn", true);
    if (kind === "progress") f.reply("收到，明天测。");
    if (kind === "conclusion") f.reply("已修复，验证通过。");
    if (kind === "decision") f.reply("是否允许修改文件？");
    f.reload();
    await until(() => f.draft()?.delivery?.originalId);
    f.advance(17);
    await until(() => f.follow()?.reportedAt);
    const reminds = ["none", "foreign", "partial"].includes(kind);
    assert.equal(f.notices().filter((n) => n.ts >= at(17)).length, reminds ? 1 : 0);
    if (reminds) assert.match(f.notices().at(-1)!.body, /回信/);
    if (kind === "decision") assert.equal(f.notices().length, 0); // no offline decision inference
    assert.equal(f.sends.length, 1);
  });
}

test("changing a draft revokes stale confirmation, changing a submitted promise survives receipt recovery", async (t) => {
  const f = setup(t);
  await f.say(ask + cases[2]);
  const initial = f.draft()!.id;
  assert.match(await f.say("汇报改到下午六点", { revision: { target: initial, report: { when: "noResult", at: time(18) } } }), /18:00/);
  assert.equal(f.draft()?.dueAt, at(18));
  await assert.rejects(f.decide(initial));
  assert.equal(f.sends.length, 0);
  await f.send();
  assert.match(await f.say("把汇报时间提前半小时", { revision: { target: f.follow()?.id, report: { when: "noResult", at: "2026-01-05T17:30" } } }), /17:30/);
  f.reply("还在查");
  f.reload();
  // An earlier poll may already have scheduled the next read.
  f.advance(10);
  await until(() => f.follow()?.observed);
  assert.equal(f.follow()?.dueAt, at(17.5));
  f.advance(17.5);
  await until(() => f.follow()?.reportedAt);
  assert.equal(f.notices().length, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().affairs?.find((f) => f.kind === "reminder")?.dueAt, at(20));
});
test("a retraction only cancels the referenced work and preserves the independent parcel", async (t) => {
  const f = setup(t);
  await f.say(ask + cases[0]);
  await f.say("先别发了", { revision: { target: f.draft()!.id, op: "pause" } });
  await f.decide(f.draft()!.id);
  assert.equal(f.draft()?.state, "cancelled");
  assert.equal(f.sends.length, 0);
  f.advance(20);
  await until(() => f.notices().length);
  assert.deepEqual(
    f.notices().map((n) => n.body),
    ["取快递"],
  );
});
test("a changed original invalidates a draft even before the next background refresh", async (t) => {
  const f = setup(t);
  await f.say(ask + cases[0]);
  f.reply("问题已修复，请看记录。", "new-turn");
  const result = await f.decide(f.draft()!.id);
  assert.equal(result.action?.state, "expired");
  assert.equal(f.sends.length, 0);
  assert.equal(f.follow(), undefined);
  assert.equal(f.state().affairs?.[0]?.text, "取快递");
});

test("cancellation wins while a confirmation re-reads the destination", async (t) => {
  const f = setup(t);
  await f.say(ask + cases[0]);
  const id = f.draft()!.id;
  const block = f.blockReads();
  const confirmation = f.decide(id);
  await block.entered;
  await f.cancel(id);
  block.release();
  assert.equal((await confirmation).action?.state, "cancelled");
  assert.equal(f.sends.length, 0);
});

for (const instruction of [ask, "帮我盯一下重构，下午五点没回信就告诉我"]) {
  for (const stop of ["abort", "clear"]) {
    test(
      "an interrupted voice request cannot create a late draft or watch after " + stop + " " + instruction,
      async (t) => {
        const f = setup(t);
        const block = f.blockReads();
        const ac = new AbortController();
        const answer = f.speak(instruction, ac.signal, instruction !== ask);
        await block.entered;
        if (stop === "clear") f.clear();
        else ac.abort();
        block.release();
        assert.equal(await answer, "");
        assert.equal(f.draft(), undefined);
        assert.equal(f.follow(), undefined);
        assert.equal(f.sends.length, 0);
        if (stop === "clear") assert.equal(f.state().items.length, 0);
      },
    );
  }
}

test("a first late reply cannot retroactively silence a missed deadline", async (t) => {
  const f = setup(t);
  await f.say(ask + cases[4], promise("noReply"));
  await f.send();
  f.advance(17.5);
  f.reply("还在查");
  f.reload();
  await until(() => f.follow()?.reportedAt);
  assert.equal(f.follow()?.replyReceivedAt, at(17.5));
  assert.equal(f.notices().length, 1);
  assert.match(f.notices()[0]!.body, /约定时间之后.*还在查/);
  f.reload();
  await delay(70);
  assert.equal(f.notices().length, 1);
  assert.equal(f.sends.length, 1);
});

test("restart after the deadline waits for a matching receipt before declaring there was no reply", async (t) => {
  const f = setup(t);
  await f.say(ask + cases[4], promise("noReply"));
  await f.send();
  f.advance(16);
  f.reply("还在查");
  f.advance(17.5);
  f.reload();
  await until(() => f.follow()?.reportedAt);
  assert.equal(f.follow()?.replyReceivedAt, at(16));
  assert.equal(f.notices().length, 0);
  assert.equal(f.sends.length, 1);
});
