import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serveOta } from "../src/ota.ts";

test("the relay serves only the matching Android runtime and exact signed bytes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ota-"));
  const server = createServer((req, res) => { void serveOta(req, res, req.url!, dir); });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port + "/v1/ota/";
  const headers = { "expo-platform": "android", "expo-runtime-version": "1.2.3" };
  const get = (extra = {}) => fetch(base + "manifest", { headers: { ...headers, ...extra } });
  assert.equal((await get()).status, 204);
  mkdirSync(join(dir, "ota/assets"), { recursive: true });
  const body = '{ "runtimeVersion": "1.2.3", "id": "test" }';
  const path = join(dir, "ota/1.2.3.json");
  writeFileSync(path, JSON.stringify({ body, signature: "c2ln" }));
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("expo-protocol-version"), "1");
  assert.match(res.headers.get("expo-signature")!, /sig="c2ln"/);
  assert.equal(await res.text(), body);
  for (const extra of [{ "expo-platform": "ios" }, { "expo-current-update-id": "test" },
    { "expo-runtime-version": "1.2.4" }, { "expo-runtime-version": "../1.2.3" }]) {
    assert.equal((await get(extra)).status, 204);
  }
  const hash = "e".repeat(64);
  writeFileSync(join(dir, "ota/assets", hash), "bundle");
  assert.equal(await (await fetch(base + "assets/" + hash)).text(), "bundle");
  assert.equal((await fetch(base + "assets/packet.json")).status, 404);
  assert.equal((await fetch(base + "assets/" + "a".repeat(64))).status, 404);
  writeFileSync(path, JSON.stringify({ body, signature: "" }));
  assert.equal((await get()).status, 503);
});
