import assert from "node:assert/strict";
import test from "node:test";
import { createUpdateCheck, requiresInstaller } from "../src/lib/ota-policy.ts";

const base = "https://relay.example.test/app";
function fixture() {
  const phases = [], offers = [];
  let lookups = 0;
  const deps = {
    paired: () => ({ server: base, device: "phone" }), active: () => base,
    set: (phase, release, manual) => { phases.push(phase); if (release) offers.push({ release, manual }); },
    available: async () => true, download: async () => true,
    required: async () => { lookups++; return "2.0.0"; },
  };
  return { phases, offers, deps, lookups: () => lookups, ...createUpdateCheck(deps) };
}

test("foreground, startup and manual check share one download, a staged OTA blocks installer prompts", async () => {
  const { check, phases, lookups } = fixture();
  await Promise.all([check(), check(true), check()]);
  await check(true);
  assert.deepEqual(phases, ["checking", "fetching", "staged", "staged"]);
  assert.equal(lookups(), 0);
});

test("unpaired, HTTP and mismatched origins never look up an installer", async () => {
  const { check, deps, phases, lookups } = fixture();
  deps.paired = () => null;
  await check();
  deps.paired = () => ({ server: "http://relay.example.test", device: "phone" });
  await check();
  deps.paired = () => ({ server: "https://new.example.test", device: "phone" });
  await check();
  assert.deepEqual(phases, ["idle", "idle", "restart"]);
  assert.equal(lookups(), 0);
});

test("switching accounts invalidates both delayed OTA and APK results", async () => {
  for (const step of ["available", "download", "required"]) {
    const { deps, phases, check, offers, reset } = fixture();
    if (step === "required") deps.available = async () => false;
    deps[step] = async () => { deps.paired = () => null; reset(); return true; };
    await check();
    assert.equal(phases.at(-1), "idle");
    assert.deepEqual(offers, []);
  }
});

test("network, failed signature, missing bundle and lookup errors never authorize installation", async () => {
  for (const step of ["available", "download", "empty", "required"]) {
    const { deps, check, phases, offers } = fixture();
    if (step === "required") deps.available = async () => false;
    if (step === "empty") deps.download = async () => false;
    else deps[step] = async () => { throw new Error("unavailable"); };
    await check();
    await check();
    assert.equal(phases.at(-1), "failed");
    assert.equal(phases.filter(x => x === "checking").length, 1);
    assert.deepEqual(offers, []);
  }
});

test("manual retries bypass cooldown and a compatible release supersedes a previous installer", async () => {
  const { deps, check, phases, offers } = fixture();
  deps.available = async () => false;
  await check(true);
  assert.deepEqual(offers, [{ release: "2.0.0", manual: true }]);
  deps.required = async () => null;
  await check(true);
  assert.equal(phases.at(-1), "current");
  assert.equal(offers.length, 1);
  deps.available = async () => true;
  await check(true);
  assert.equal(phases.at(-1), "staged");
});

test("newer APK, old release listings and a different runtime cannot authorize an install", () => {
  const list = "1".repeat(64) + "  xiaoaixiaoai-1.0.5-android-arm64.apk\n";
  assert.equal(requiresInstaller(list, "1.0.4", "1.0.5"), false);
  const policy = list + "# android-apk-required 1.0.5 1.0.3\r\n";
  assert.equal(requiresInstaller(policy, "1.0.4", "1.0.5"), false);
  assert.equal(requiresInstaller(policy, "1.0.3", "1.0.6"), false);
  assert.equal(requiresInstaller(policy, "1.0.3", "1.0.5"), true);
  assert.equal(requiresInstaller(policy, "1.0.3", "1.0.5-rc"), false);
});
