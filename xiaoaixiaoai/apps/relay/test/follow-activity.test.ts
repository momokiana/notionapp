import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { grantTarget } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { WakeEngine } from "../src/assistant/wake-engine.ts";
import { WakeBudget } from "../src/assistant/wake-budget.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { setImmediate as settle } from "node:timers/promises";
import type { Agent, ConvEvent, RpcMethod, RpcParams, RpcResult } from "@xiaoaixiaoai/protocol";
import type { StoredAffair } from "../src/assistant/agenda.ts";
import { FollowMonitor } from "../src/assistant/follow-monitor.ts";
import { originOf } from "../src/assistant/affairs.ts";

type Page = RpcResult<"session.events">;
function hold<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function scenario(t: TestContext, count = 1) {
  let now = 100_000;
  const agents = Array.from({ length: count }, (_, n): Agent => ({
    deviceId: "pc",
    key: `pc/runtime:s${n}`,
    localId: `s${n}`,
    harness: "dsh",
    sessionKey: `session-${n}`,
    source: "runtime",
    originalWindow: true,
    status: "idle",
    isShell: false,
    updatedAt: now,
  }));
  const store = new Store(":memory:");
  t.after(() => store.close());
  const permissions = new Permissions(store, () => agents, () => now);
  const wake = new WakeEngine({
    permissions, now: () => now, quiet: () => false, closed: () => false, llm: () => undefined,
    run: async () => assert.fail("model unavailable"), event() {},
    ask: async () => assert.fail("no desktop observation to recheck"),
    agentByKey: (key) => agents.find((a) => a.key === key),
    opts: {}, budget: new WakeBudget({ now: () => now, opts: {} }),
  });
  const affairs: StoredAffair[] = agents.map((a) => ({
    id: a.localId,
    grantVersion: permissions.change("admin", {
      op: "grant", target: grantTarget(a), capabilities: ["background", "notify", "follow"],
      expiresAt: null, confirmed: true, previous: null,
    }).version,
    agent: a.key,
    session: a.sessionKey,
    origin: originOf(a),
    createdAt: now,
    nextCheck: now + 60_000,
    kind: "follow",
    state: "replied",
    text: "进展如何",
    turnId: "original",
    observed: "answer",
    actionId: "request",
  }));
  const events = (a: Agent): ConvEvent[] => [
    { kind: "user_message", session: a.sessionKey!, id: "out", turnId: "original", text: "进展如何", ts: now },
    { kind: "assistant_message", session: a.sessionKey!, id: "answer", turnId: "original", text: "检查通过。", ts: now },
  ];
  const page = (a: Agent, takeover = false): Page => {
    const rows = events(a);
    if (takeover) rows.push({
      kind: "user_message", session: a.sessionKey!, id: "manual", turnId: "other", text: "我来处理", ts: now,
    });
    return { events: rows, sessionKey: a.sessionKey!, more: false };
  };
  const reads: string[] = [];
  const notices: string[] = [];
  const timers: Array<{ at: number; run: () => Promise<void> }> = [];
  const source = { read: async (a: Agent, _before?: string) => page(a) };
  const monitor = new FollowMonitor({
    wake,
    now: () => now,
    closed: () => false,
    later: (ms, run) => timers.push({ at: now + ms, run }),
    agentByKey: (key) => agents.find((a) => a.key === key),
    items: () => [],
    reading: () => ({}),
    put: () => assert.fail("unexpected delivery change"),
    pollReceipt: () => assert.fail("activity must never dispatch requests or query receipts"),
    affairs: () => affairs,
    saveAffair: (a) => { affairs[affairs.findIndex((f) => f.id === a.id)] = a; },
    emit: async (notice) => { notices.push(notice.body); },
    async ask<M extends RpcMethod>(device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
      assert.equal(method, "session.events");
      assert.equal(device, "pc");
      const p = params as RpcParams<"session.events">;
      reads.push(p.agent);
      return await source.read(agents.find((a) => a.key === p.agent)!, p.before) as RpcResult<M>;
    },
  });
  return {
    monitor, agents, affairs, reads, notices, timers, source, page, permissions,
    snapshot: () => monitor.onAgents("pc", agents),
    async advance(ms: number) {
      now += ms;
      for (const timer of [...timers]) if (timer.at <= now) {
        timers.splice(timers.indexOf(timer), 1);
        await timer.run();
      }
      await settle();
      return now;
    },
  };
}

test("an idle-to-idle desktop edit triggers one verified read, never a takeover from metadata alone", async (t) => {
  const f = scenario(t);
  const agent = f.agents[0]!;
  f.monitor.pollAffair(f.affairs[0]!);
  await settle();
  f.snapshot();
  agent.title = "新标题";
  f.snapshot();
  f.monitor.onAgents("another", [agent]);
  assert.equal(f.reads.length, 1);
  agent.updatedAt++;
  f.snapshot();
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.affairs[0]!.state, "replied");
  assert.deepEqual(f.notices, []);

  // One change after a burst is enough. The original input may have moved off page one.
  f.source.read = async (a, before) => {
    if (before) return f.page(a);
    return { ...f.page(a), events: f.page(a, true).events.slice(-1), more: true, nextBefore: "older" };
  };
  for (let i = 0; i < 100; i++) {
    agent.updatedAt++;
    f.snapshot();
  }
  assert.equal(f.reads.length, 2);
  assert.equal(f.timers.length, 1);
  await f.advance(2000);
  assert.equal(f.reads.length, 4);
  assert.equal(f.affairs[0]!.takeover, true);
  assert.equal(f.affairs[0]!.state, "paused");
  agent.updatedAt++;
  f.snapshot();
  f.monitor.tick(await f.advance(120_000));
  assert.equal(f.reads.length, 4);
  assert.equal(f.notices.length, 0);
});

test("a newer hint during a read survives completion and cancellation wins against a late result", async (t) => {
  for (const cancel of [false, true]) {
    const f = scenario(t);
    const agent = f.agents[0]!;
    const held = hold<Page>();
    f.source.read = () => held.promise;
    f.snapshot();
    agent.turn = 2;
    f.snapshot();
    assert.equal(f.reads.length, 1);
    if (cancel) f.affairs[0] = { ...f.affairs[0]!, state: "cancelled" };
    f.source.read = async (a) => f.page(a, true);
    held.resolve(f.page(agent, cancel));
    await settle();
    await f.advance(2000);
    assert.equal(f.reads.length, cancel ? 1 : 2);
    assert.equal(f.affairs[0]!.state, cancel ? "cancelled" : "paused");
    assert.equal(f.notices.length, 0);
  }
});

test("reconnect with identical metadata reads again and ignores results from the departed connection", async (t) => {
  const f = scenario(t);
  const held = hold<Page>();
  f.source.read = () => held.promise;
  f.snapshot();
  f.monitor.onAgents("pc", []);
  f.source.read = async (a) => f.page(a);
  f.snapshot();
  held.resolve(f.page(f.agents[0]!, true));
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.affairs[0]!.state, "replied");
  assert.deepEqual(f.notices, []);
  f.monitor.onAgents("pc", []);
  f.source.read = async (a) => f.page(a, true);
  f.snapshot();
  await settle();
  assert.equal(f.affairs[0]!.takeover, true);
  assert.equal(f.reads.length, 3);
});

test("switching away and back during a read invalidates the old page even if the terminal key is reused", async (t) => {
  const f = scenario(t);
  const agent = f.agents[0]!;
  const held = hold<Page>();
  f.source.read = () => held.promise;
  f.snapshot();
  const original = agent.sessionKey;
  agent.sessionKey = "other";
  f.snapshot();
  agent.sessionKey = original;
  f.snapshot();
  f.source.read = async (a) => f.page(a);
  held.resolve(f.page(agent, true));
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.affairs[0]!.state, "replied");
  assert.deepEqual(f.notices, []);
});

test("a missing activity signal still gets the normal periodic repair read", async (t) => {
  const f = scenario(t);
  f.snapshot();
  await settle();
  f.source.read = async (a) => f.page(a, true);
  f.monitor.tick(await f.advance(59_999));
  assert.equal(f.reads.length, 1);
  f.monitor.tick(await f.advance(1));
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.affairs[0]!.takeover, true);
});

test("offline recovery, reused keys and deadlines keep their original safety checks", async (t) => {
  const f = scenario(t, 3);
  f.affairs[0]!.dueAt = 100_500;
  f.agents[1]!.sessionKey = "unrelated";
  f.affairs[2]!.state = "paused";
  f.source.read = async () => { throw Error("unreachable"); };
  f.snapshot();
  await settle();
  assert.deepEqual(f.reads, [f.agents[0]!.key]);
  assert.equal(f.affairs[1]!.state, "paused");
  assert.equal(f.affairs[1]!.takeover, undefined);
  f.agents[0]!.updatedAt++;
  f.snapshot();
  assert.equal(f.reads.length, 1);
  f.monitor.tick(await f.advance(500));
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.affairs[0]!.reportedAt, 100_500);
  f.source.read = async (a) => f.page(a, true);
  f.monitor.tick(await f.advance(121_000));
  await settle();
  assert.equal(f.reads.length, 3);
  assert.equal(f.affairs[0]!.takeover, true);
});

test("a bulk reconnect bounds concurrent reads and revalidates queued follows", async (t) => {
  const f = scenario(t, 14);
  const held = hold<void>();
  f.source.read = async (a) => { await held.promise; return f.page(a); };
  f.snapshot();
  assert.equal(f.reads.length, 4);
  f.monitor.tick(await f.advance(60_000));
  assert.equal(f.reads.length, 4);
  f.affairs.at(-1)!.state = "paused";
  held.resolve();
  await settle();
  assert.equal(f.reads.length, 13);
  assert.equal(new Set(f.reads).size, 13);
});


test("revocation fences the initial page, pagination and late receipt, even after a new grant", async (t) => {
  for (const revoke of ["before", "during", "after grant replacement"]) {
    const f = scenario(t);
    const a = f.agents[0]!;
    const before = f.affairs[0]!.grantVersion!;
    const gate = hold<Page>();
    f.source.read = () => gate.promise;
    if (revoke !== "before") f.snapshot();
    const revoked = f.permissions.change("admin", {
      op: "revoke", confirmed: true, agent: a.key, session: a.sessionKey!, previous: before,
    });
    if (revoke === "after grant replacement") f.permissions.change("admin", {
      op: "grant", confirmed: true, target: grantTarget(a), expiresAt: null, previous: revoked.version,
      capabilities: ["background", "follow", "notify"],
    });
    gate.resolve({ ...f.page(a), events: [], more: true, nextBefore: "forbidden" });
    if (revoke === "before") f.snapshot();
    await settle();
    f.monitor.tick(await f.advance(90_000));
    await settle();
    assert.equal(f.reads.length, revoke === "before" ? 0 : 1);
    assert.equal(f.affairs[0]!.state, "paused");
    assert.equal(f.affairs[0]!.latest, undefined);
    assert.deepEqual(f.notices, []);
  }
});
