import assert from "node:assert/strict";
import test from "node:test";
import {
  isCurrentObservation, sanitizeRuntimeObservation, validatedRuntimeSnapshot,
  type Agent, type RuntimeObservation,
} from "../src/index.ts";

const running: RuntimeObservation = { source: "codexDesktop", phase: "running", turnId: "current", startedAt: 10, at: 10 };
const end: RuntimeObservation = { ...running, phase: "completed", at: 30 };
const base: Agent = { source: "runtime", key: "a", deviceId: "host", localId: "one", harness: "codex",
  isShell: false, originalWindow: true, canSend: true, updatedAt: 40, status: "done", observation: end };

test("wire evidence excludes unrelated fields and rejects missing, conflicting or late identities", () => {
  assert.deepEqual(sanitizeRuntimeObservation({ ...end, transcript: "discard" }), end);
  assert.deepEqual(sanitizeRuntimeObservation({ ...running, phase: "unknown" }), { source: "codexDesktop", phase: "unknown" });
  for (const patch of [{ source: "other" }, { phase: "success" }, { at: 9 }, { turnId: " " }, { startedAt: NaN }])
    assert.equal(sanitizeRuntimeObservation({ ...end, ...patch }), undefined);
  assert.ok(isCurrentObservation(running, end));
  assert.ok(isCurrentObservation(end, { ...end }));
  assert.ok(isCurrentObservation(end, { ...running, turnId: "next", startedAt: 30, at: 30 }));
  for (const stale of [running, { ...end, turnId: "older", startedAt: 5, at: 60 },
    { ...end, phase: "interrupted" as const }, { ...end, startedAt: 11 }])
    assert.equal(isCurrentObservation(end, stale), false);
});

test("a desktop observation alone never enables a write and contradicting evidence fails closed", () => {
  assert.deepEqual(validatedRuntimeSnapshot(base), base);
  for (const patch of [{ canSend: false }, { originalWindow: undefined }, { canSend: undefined },
    { subagentsWorking: 1 }, { observation: { ...end, phase: "interrupted" as const } }]) {
    const snapshot = validatedRuntimeSnapshot({ ...base, ...patch });
    assert.equal(snapshot.canSend, false);
    assert.equal(snapshot.status, "done");
  }
  for (const patch of [{ observation: running }, { harness: "other" }, { observation: { ...end, at: undefined } }]) {
    const snapshot = validatedRuntimeSnapshot({ ...base, ...patch });
    assert.deepEqual([snapshot.canSend, snapshot.status, snapshot.observation?.phase], [false, "unknown", "unknown"]);
  }
  const legacy = { ...base, observation: undefined };
  assert.deepEqual(validatedRuntimeSnapshot(legacy), legacy);
});
