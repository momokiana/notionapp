import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { nativeDigest, otaOrigin } from "../ota.mjs";
import { parseReleaseArgs, validatePlan } from "../release.mjs";

test("a standalone OTA must never tag, replace an APK, or restart desktop services", () => {
  const opts = parseReleaseArgs(["--publish", "--ota-only", "1.2.3"]);
  for (const skip of ["skipGit", "skipGithub", "skipLocal"]) assert.equal(opts[skip], true);
  for (const build of ["buildApk", "buildTarball", "prebuild", "skipRelay"]) assert.equal(opts[build], false);
  assert.equal(opts.ota, true);
  assert.ok(validatePlan(opts, {}).missing.includes("XIAOAI_OTA_ORIGIN"));
  assert.throws(() => parseReleaseArgs(["--ota-only", "--prebuild", "1.2.3"]));
  assert.throws(() => parseReleaseArgs(["--ota", "--no-apk", "1.2.3"]));
  assert.equal(parseReleaseArgs(["--ota", "1.2.3"]).prebuild, true);
});

test("signed asset URLs use a public HTTPS base including relay prefix and no account data", () => {
  assert.equal(otaOrigin("https://relay.example.test/prefix/"), "https://relay.example.test/prefix");
  for (const url of ["http://relay.example.test", "https://user@relay.example.test", "https://relay.example.test/?token=test"]) {
    assert.throws(() => otaOrigin(url));
  }
});

test("native inputs are locked per Android runtime, JS changes are independent", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ota-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ["plugins", "modules", "assets/fonts", "assets/brand", "src"]) {
    mkdirSync(join(dir, folder), { recursive: true });
  }
  for (const name of ["app.json", "package.json", "pnpm-lock.yaml", "assets/ota.pem", "metro.config.js"]) {
    writeFileSync(join(dir, name), name);
  }
  const before = nativeDigest(dir);
  writeFileSync(join(dir, "src/page.tsx"), "UI");
  assert.equal(nativeDigest(dir), before);
  writeFileSync(join(dir, "modules/Native.kt"), "native");
  assert.notEqual(nativeDigest(dir), before);
});
