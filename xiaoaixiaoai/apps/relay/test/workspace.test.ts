import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentGrant, AssistantState, Device, Supervision } from "@xiaoaixiaoai/protocol";
import { workspace } from "../src/workspace.ts";

test("the shared browser view closes on expiry, withdrawal and session reuse, but keeps authorised offline handovers", () => {
  const target = { device: "host", agent: "host/one", session: "task", harness: "codex", binding: null };
  const grant = { target, version: 7, capabilities: ["read", "follow", "background", "notify"], issuedBy: "admin", expiresAt: 500 } as AgentGrant;
  const watch = { id: "record", agent: target.agent, session: "task", grantVersion: 7, goal: "review",
    createdAt: 1, confirmedAt: 2, expiresAt: 100, endedAt: 100, endReason: "expired",
    checkEveryMs: 30, turns: 0, maxTurns: 2, checks: [], handover: { state: "silent", at: 101, summary: "Done" } } as Supervision;
  const state = { grants: [grant], supervisionHistory: [watch],
    items: [{ id: "notice", role: "notice", text: "Review", ts: 101, supervisionId: watch.id }],
    reminders: [], busy: false, ready: true, voice: false } as AssistantState;
  const host = { kind: "host", online: true, id: "host" } as Device;
  const agent = { deviceId: "host", key: target.agent, sessionKey: "task", harness: "codex" } as Agent;
  const live = workspace(state, [host], [agent], 200);
  assert.equal(live.refreshAfter, 300);
  assert.equal(live.supervisionHistory[0]?.id, watch.id);
  const retained = workspace(state, [{ ...host, online: false }], [], 220);
  assert.equal(retained.supervisionHistory[0]?.historyOnly, true);
  assert.equal(retained.items.length, 1);
  for (const hidden of [
    workspace(state, [host], [agent], 500),
    workspace(state, [host], [{ ...agent, sessionKey: "other" }], 210),
    workspace({ ...state, grants: [] }, [host], [], 220),
    workspace(state, [], [], 250),
  ]) {
    assert.deepEqual(hidden.items, []);
    assert.deepEqual(hidden.supervisionHistory, []);
  }
});
