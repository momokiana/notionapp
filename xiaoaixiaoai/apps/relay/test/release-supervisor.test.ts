import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Agent, ReleaseReport, Supervision } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

function fixture(t: TestContext) {
  const now = Date.parse("2026-01-04T09:00:00Z");
  const store = new Store(":memory:");
  const target = { project: "fixture", version: "v0.1", environment: "simulation" };
  const report: ReleaseReport = {
    ...target,
    phase: "preflight",
    sequence: 1,
    releaseId: "f81d4fae-7dec-11d0-a765-00a0c91e6bf6",
    runId: "sim-1",
    artifactSha256: "a".repeat(64),
    checks: [{ id: "tests", ok: true }],
  };
  const agent: Agent = {
    originalWindow: true,
    sessionKey: "unit",
    key: "pc/runtime:unit",
    deviceId: "pc",
    localId: "unit",
    source: "runtime",
    harness: "codex",
    isShell: false,
    cwd: "/unit",
    status: "done",
    statusSince: now,
    updatedAt: now,
  };
  const sup: Supervision = {
    id: "fixture",
    goal: "simulation",
    agent: agent.key,
    createdAt: now,
    expiresAt: now + 60000,
    checkEveryMs: 60000,
    turns: 0,
    maxTurns: 1,
    grants: {
      release: {
        agent: agent.key,
        agentName: "unit",
        sessionKey: agent.sessionKey,
        target: "fixture",
        condition: "tests",
        verification: {
          ...target,
          id: report.releaseId,
          preflightChecks: [{ id: "tests" }],
          acceptanceChecks: [{ id: "deployment" }],
        },
      },
    },
  };
  store.putSupervision(sup.id, sup);
  const calls: string[] = [];
  const assistant = new Assistant({
    store, now: () => now, releaseReportsEnabled: true,
    llm: async () => { calls.push("unexpected model"); throw Error(); },
    host: {
      agents: () => [agent], devices: () => [], toViewers() {}, log() {},
      async call(_device, method) { calls.push(method); throw Error("unexpected host call"); },
    },
  });
  t.after(() => { assistant.close(); store.close(); });
  return { assistant, calls, store, report, sup };
}

test("a valid preflight updates facts only, without reading a window or issuing a command", (t) => {
  const { assistant, report, calls } = fixture(t);
  assistant.submitReleaseReport(report);
  assistant.submitReleaseReport(report);
  assert.equal(assistant.releaseJobs()[0]?.preflightSequence, 1);
  assert.equal(assistant.releaseJobs()[0]?.submitted, undefined);
  assert.match(assistant.state().supervisions![0]!.lastSummary!, /尚未提交/);
  assert.deepEqual(calls, []);
  assert.deepEqual(assistant.state().items, []);
  assert.throws(() => assistant.submitReleaseReport({ ...report, phase: "acceptance" }), /匹配/);
  assert.throws(() => assistant.submitReleaseReport({ ...report, project: "other" }), /不一致/);
  assistant.submitReleaseReport({ ...report, sequence: 2, checks: [{ id: "tests", ok: false }] });
  assert.throws(() => assistant.submitReleaseReport(report), /过期/);
  assert.match(assistant.state().supervisions![0]!.lastSummary!, /检查未通过/);
  assert.deepEqual(calls, []);
});

test("a failed report write cannot advance either stored or in-memory evidence", (t) => {
  const { assistant, report, store, calls } = fixture(t);
  store.putSupervision = () => { throw new Error("injected"); };
  assert.throws(() => assistant.submitReleaseReport(report), /injected/);
  assert.equal(assistant.releaseJobs()[0]?.preflightSequence, 0);
  assert.equal(store.listSupervisions<Supervision>()[0]?.grants?.release?.verification?.preflight, undefined);
  assert.deepEqual(calls, []);
});
