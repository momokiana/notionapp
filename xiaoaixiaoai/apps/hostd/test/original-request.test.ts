import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeSessions, encodeRuntimeSessionKey, type RuntimeAdapter } from "../src/runtime-sessions.ts";
import type { RuntimeSessionReceipt } from "@xiaoaixiaoai/protocol";

function fixture(t: TestContext, enqueue: NonNullable<RuntimeAdapter["enqueue"]>) {
  const dir = mkdtempSync(join(tmpdir(), "isolated-write-"));
  const writes: string[] = [];
  const view = () =>
    new RuntimeSessions(
      "phone",
      {
        dsh: {
          originalWindow: () => true,
          enqueue(p, after) {
            writes.push(p.text);
            return enqueue(p, after);
          },
          recoverTurn: () => undefined,
          list: async () => [],
          async send(p) {
            writes.push(p.text);
            return { accepted: true, requestId: p.requestId };
          },
        },
      },
      join(dir, "dispatch"),
    );
  const input = (session = "first", text = "这次改好了吗？") => ({
    requestId: randomUUID(),
    input: text,
    agent: "test",
    session: encodeRuntimeSessionKey("dsh", "project", session),
    after: "a".repeat(64),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { view, writes, input };
}

test("a manual send cannot race a delegated input, and contention never queues a stale second write", async (t) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, async (p) => {
    if (p.sessionId === "first") await pending;
    return { accepted: true, requestId: p.requestId, receiptId: "turn" };
  });
  const v = f.view();
  const first = f.input(),
    competing = f.input();
  const attempt = v.original(first, "relay", false);
  assert.equal((await v.original(first, "relay", false)).status, "unknown");
  assert.equal((await v.original(competing, "phone", false)).status, "rejected");
  const manual = {
    runtime: "dsh",
    projectId: "project",
    sessionId: "first",
    input: "亲自回复",
    requestId: randomUUID(),
  };
  await assert.rejects(v.send(manual), /另一条输入/);
  assert.equal((await v.original(first, "relay", true)).status, "unknown");
  assert.equal((await v.original(f.input("second", "不相关会话"), "phone", false)).status, "accepted");
  release();
  const accepted = await attempt;
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(await f.view().original(first, "relay", true), accepted);
  assert.notEqual((await v.original(competing, "phone", false)).status, "accepted");
  assert.deepEqual(f.writes, [first.input, "不相关会话"]);
  await v.send({ ...manual, requestId: randomUUID() });
  assert.equal(f.writes.at(-1), "亲自回复");
});

for (const fault of ["foreign id", "missing acceptance", "malformed turn", "disconnect"]) {
  test("unverified adapter result stays unknown across restart: " + fault, async (t) => {
    const f = fixture(t, async (p) => {
      if (fault === "disconnect") throw new Error("dropped");
      return {
        requestId: fault === "foreign id" ? randomUUID() : p.requestId,
        accepted: fault !== "missing acceptance",
        receiptId: fault === "malformed turn" ? "bad / turn" : "next",
      } as RuntimeSessionReceipt;
    });
    const req = f.input();
    for (const lookup of [false, true, false])
      assert.equal((await f.view().original(req, "relay", lookup)).status, "unknown");
    assert.equal(f.writes.length, 1);
  });
}
