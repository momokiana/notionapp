import assert from "node:assert/strict";
import test from "node:test";
import { createOtaCheck } from "../src/lib/ota-policy.ts";

function fixture() {
  const phases = [];
  const base = "https://relay.example.test/app";
  const deps = {
    paired: () => base, active: () => base, set: (phase) => phases.push(phase),
    available: async () => true, download: async () => true,
  };
  return { phases, deps, check: createOtaCheck(deps) };
}

test("a staged update never forces a reload or starts a concurrent/repeated download", async () => {
  const { check, phases } = fixture();
  await Promise.all([check(), check(true)]);
  await check(true);
  assert.deepEqual(phases, ["checking", "downloading", "ready", "ready"]);
});

test("unpaired, HTTP, switched or mid-check changed pairing never downloads from the previous relay", async () => {
  const { check, deps, phases } = fixture();
  const same = deps.paired;
  deps.paired = () => null;
  await check();
  deps.paired = () => "http://relay.example.test";
  await check();
  deps.paired = () => "https://new.example.test";
  await check();
  deps.paired = same;
  deps.available = async () => { deps.paired = () => null; return true; };
  await check();
  assert.deepEqual(phases, ["idle", "idle", "restart", "checking", "idle"]);
});

test("network or signature failure preserves the running version, manual check bypasses cooldown", async () => {
  const { check, deps, phases } = fixture();
  deps.download = async () => { throw new Error("invalid signature"); };
  await check();
  await check();
  deps.available = async () => false;
  await check(true);
  assert.deepEqual(phases, ["checking", "downloading", "failed", "checking", "current"]);
});

test("an available manifest without a downloaded update is never reported as ready", async () => {
  const { check, deps, phases } = fixture();
  deps.download = async () => false;
  await check();
  assert.deepEqual(phases, ["checking", "downloading", "failed"]);
});
