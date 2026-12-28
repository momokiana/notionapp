import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@xiaoaixiaoai/protocol";
import { Host } from "../src/host.ts";

test("an original window's idle-to-idle change survives snapshot deduplication without publishing poll clocks", () => {
  const host = new Host({
    config: { server: "https://xiaoaixiaoai.example.com", token: "fixture", deviceId: "pc", name: "test" },
    runtimeOnly: true,
  });
  const window: Agent = {
    deviceId: "pc", key: "pc/runtime:1", localId: "1", harness: "dsh", source: "runtime",
    status: "idle", sessionKey: "one", isShell: false, updatedAt: 1000, originalWindow: true,
  };
  const other: Agent = { ...window, key: "pc/runtime:2", localId: "2", sessionKey: "two", originalWindow: undefined };
  const terminal: Agent = { ...other, key: "pc/herdr:3", localId: "3", source: "herdr", sessionKey: "three" };
  const frames: number[] = [];
  // Exercise the production dedupe with a local sink. No network connection or live terminal.
  host.collect = () => [window, other, terminal];
  host["send"] = (frame) => {
    assert.equal(frame.type, "agents");
    frames.push(frame.agents[0]!.updatedAt);
  };
  host["publishNow"]();
  for (let i = 0; i < 30; i++) {
    other.updatedAt++;
    terminal.updatedAt++;
    host["publishNow"]();
  }
  window.updatedAt++;
  host["publishNow"]();
  host["publishNow"]();
  assert.deepEqual(frames, [1000, 1001]);
});
