import assert from "node:assert/strict";
import test from "node:test";
import { encodeCredential, readCredential } from "../src/lib/registration.ts";

const phone = { server: "https://one.invalid", deviceId: "a" };
const repair = { ...phone, deviceId: "b" };
const other = { ...phone, server: "https://two.invalid" };

test("a saved credential cannot cross the gap between SecureStore and registration settings", async () => {
  const saved = encodeCredential("new", repair.server, repair.deviceId);
  assert.equal(await readCredential(repair, () => repair, async () => saved), "new");
  for (const wrong of [phone, { ...other, deviceId: "b" }, { server: null, deviceId: null }]) {
    assert.equal(await readCredential(wrong, () => wrong, async () => saved), null);
  }
});

test("an old screen cannot read another pairing even after permission or secure store delays", async () => {
  const legacy = "hp_" + "x".repeat(43);
  for (const value of [legacy, encodeCredential("old", phone.server, phone.deviceId)]) {
    for (const changed of [other, repair]) {
      let current = phone;
      assert.equal(await readCredential(phone, () => current, async () => { current = changed; return value; }), null);
      let reads = 0;
      assert.equal(await readCredential(phone, () => current, async () => { reads++; return value; }), null);
      assert.equal(reads, 0);
    }
  }
  assert.equal(await readCredential(phone, () => phone, async () => legacy), legacy);
  for (const raw of [null, "{", "{}", "null", "hp_", '{"version":2}', '{"token":"oops"}'])
    assert.equal(await readCredential(phone, () => phone, async () => raw), null);
});
