import assert from "node:assert/strict";
import { test } from "node:test";
import type { RuntimeObservation, RuntimeSessionState } from "@xiaoaixiaoai/protocol";
import { nextRuntimeState, type RuntimeAgentState } from "../src/runtime-bridge.ts";
import { projects } from "../src/runtime-catalog.ts";
import { sanitizeDetail } from "../src/runtime-detail.ts";

test("a missing or inactive poll never starts, continues or expires the idle grace period", () => {
  for (const gap of ["unknown", "inactive"] as const) {
    let s = nextRuntimeState(undefined, "running", 1_000);
    s = nextRuntimeState(s, "idle", 2_000, undefined, 0, 8_000);
    for (const at of [3_000, 11_000, 700_000]) {
      s = nextRuntimeState(s, gap, at, undefined, 0, 8_000);
      assert.equal(s.status, "unknown");
      assert.equal(s.idleSince, undefined);
    }
    s = nextRuntimeState(s, "running", 701_000);
    assert.equal(s.turn, 1);
    assert.equal(s.status, "working");
    s = nextRuntimeState(s, "attention", 702_000);
    assert.equal(s.status, "blocked");
    s = nextRuntimeState(s, "running", 703_000);
    assert.equal(s.turn, 1);
  }
});

const start: RuntimeObservation = {
  source: "codexDesktop", turnId: "first", startedAt: 1000, at: 1000, phase: "running",
};
const unavailable: RuntimeObservation = { source: "codexDesktop", phase: "unknown" };

test("catalog and transcript agree on source, lifecycle and independent send constraints", () => {
  const policy = { codexDesktop: true };
  const project = { id: "project", title: "示例" };
  for (const [observation, state, canSend] of [
    [undefined, "unknown", false],
    [{ ...start, phase: "completed", at: 999 }, "unknown", false],
    [start, "running", false],
    [{ ...start, phase: "waiting" }, "attention", false],
    [{ ...start, phase: "interrupted" }, "idle", false],
    [{ ...start, phase: "completed", privateBody: "private" }, "idle", true],
  ] as const) {
    const session = { id: "session", title: "示例", state: "idle", canSend: true, observation };
    const list = [{ ...project, sessions: [session] }];
    const catalog = projects("codex", list, policy)[0]!.sessions[0]!;
    const detail = sanitizeDetail("codex", { project, session }, policy).session;
    assert.deepEqual(catalog, detail);
    assert.equal(catalog.state, state);
    assert.equal(catalog.canSend, canSend);
    assert.doesNotMatch(JSON.stringify(catalog), /private/);
    assert.equal(sanitizeDetail("codex", { project, session: { ...session, canSend: false } }, policy).session.canSend, false);
    assert.equal(projects("dsh", list)[0]!.sessions[0]!.observation, undefined);
    assert.equal(projects("codex", list)[0]!.sessions[0]!.observation, undefined);
  }
});

function poll(prev: RuntimeAgentState | undefined, observation?: RuntimeObservation, raw: RuntimeSessionState = "idle") {
  return nextRuntimeState(prev, raw, 50_000, 49_000, 0, 8_000, observation);
}

test("a desktop turn survives gaps and waiting, and its real end is independent of write readiness", () => {
  for (const phase of ["completed", "interrupted"] as const) {
    let s = poll(undefined, start, "running");
    assert.equal(s.since, 1_000);
    for (const obs of [unavailable, undefined, { ...start, startedAt: undefined }]) {
      s = poll(s, obs);
      assert.equal(s.status, "unknown");
      assert.deepEqual(s.observation, unavailable);
    }
    s = poll(s, { ...start, phase: "waiting", at: 2_000 }, "attention");
    assert.equal(s.status, "blocked");
    s = poll(s, { ...start, at: 3_000 }, "running");
    assert.equal(s.status, "working");
    s = poll(s, unavailable);
    const ended = { ...start, phase, at: 4_000 };
    s = poll(s, ended, "unknown");
    assert.equal(s.status, "done");
    assert.equal(s.turn, 1);
    assert.deepEqual(s.observation, ended);
    s = poll({ ...s, seenTurn: s.turn, status: "idle" }, ended);
    assert.equal(s.status, "idle");
    assert.equal(s.turn, 1);
    assert.deepEqual(s.observation, ended);
  }
});

test("cross-turn order uses lifecycle timestamps, not file writes, arrival order or local idle transitions", () => {
  const firstEnd = { ...start, phase: "completed" as const, at: 2_000 };
  const historical = poll(undefined, firstEnd);
  assert.equal(historical.status, "idle");
  const second = { ...start, turnId: "second", startedAt: 3_000, at: 3_000 };
  const running = poll(historical, second, "running");
  assert.equal(running.turn, historical.turn + 1);
  const third = { ...second, turnId: "third", startedAt: 4_000, at: 4_000 };
  let s = poll(running, third, "running");
  assert.equal(s.turn, running.turn + 1);
  for (const obsolete of [firstEnd, { ...second, phase: "completed" as const, at: 5_000 }]) {
    s = poll(s, obsolete);
    assert.equal(s.status, "unknown");
    assert.equal(s.turn, running.turn + 1);
  }
  const thirdEnd = { ...third, phase: "completed" as const, at: 6_000 };
  s = poll(s, thirdEnd);
  assert.equal(s.status, "done");
  assert.equal(poll(s, { ...third, phase: "interrupted", at: 7_000 }).status, "unknown");
  assert.equal(poll(s, { ...third, at: 7_000 }).status, "unknown");
  assert.equal(poll(historical, thirdEnd).status, "done", "a full turn between polls is still observable");
});
