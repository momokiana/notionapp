import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { exchange } from "../src/lib/response.ts";

const first = "https://one.example.invalid";
const second = "https://two.example.invalid";

// Exercise the real session coordinator with controllable in-memory storage
// and relay replies. No network, platform runtime or phone settings.
let phone;
const stubs = {
  Platform: { OS: "android", constants: {} },
  RelayError: Error,
  normalizeServer: (s) => s.trim().replace(/\/+$/, ""),
  isMockServer: (s) => s.startsWith("mock://"),
  useSettings: { getState: () => phone },
  stopLink: () => phone.stops++,
  loadToken: async (server, id) => {
    assert.deepEqual([server, id], [phone.server, phone.deviceId]);
    return phone.token;
  },
  saveToken: async (token, server, id) => {
    await phone.saving?.promise;
    phone.saved.push([server, id, token]);
    phone.token = token;
  },
  clearToken: async () => {
    await phone.clearing?.promise;
    phone.token = null;
  },
  pairDevice: (server, code, name, platform, previous) => {
    const reply = Promise.withResolvers();
    phone.requests.push({ server, code, previous, ...reply });
    return reply.promise;
  },
  revokeDevice: async (server, token, id) => {
    phone.revoked.push([server, id, token]);
    await phone.revoking?.promise;
  },
};
globalThis.sessionStubs = stubs;
const stubModule = "data:text/javascript," + encodeURIComponent("export const { " + Object.keys(stubs).join(", ") + " } = globalThis.sessionStubs;");
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return ["react-native", "./relay", "./auth", "./mock", "./store"].includes(specifier)
      ? { shortCircuit: true, url: stubModule }
      : next(specifier, context);
  },
});
const { completePairing, signOut } = await import("../src/lib/session.ts");
hooks.deregister();
delete globalThis.sessionStubs;

function reset() {
  phone = {
    server: first, deviceId: "old", token: "test-old", stops: 0,
    saved: [], requests: [], revoked: [],
    set(patch) { Object.assign(this, patch); },
    signOut() { this.server = this.deviceId = null; },
  };
}
const paired = (id) => ({ device: { id, name: "phone" }, token: "test-" + id });

test("a late invite on the same relay cannot replace the newer registration", async () => {
  reset();
  const older = completePairing(first, "ONE-1234", "phone");
  await turn();
  const latest = completePairing(first, "TWO-5678", "phone");
  await turn();
  const [a, b] = phone.requests;
  assert.equal(a.previous, "test-old");
  assert.equal(b.previous, "test-old");
  b.resolve(paired("new"));
  await latest;
  a.resolve(paired("late"));
  await assert.rejects(older, /切换/);
  assert.equal(phone.deviceId, "new");
  assert.equal(phone.stops, 1);
  assert.deepEqual(phone.saved, [[first, "new", "test-new"]]);
  assert.deepEqual(phone.revoked, [[first, "old", "test-old"], [first, "late", "test-late"]]);
});

test("two openings of one invitation share one request and one local write", async () => {
  reset();
  const a = completePairing(second + "/", "TWO-1234", "phone");
  const b = completePairing(second, " two-1234 ", "phone");
  await turn();
  assert.equal(phone.requests.length, 1);
  assert.equal(phone.requests[0].previous, undefined);
  phone.requests[0].resolve(paired("old")); // Device ids can overlap across relays.
  await Promise.all([a, b]);
  assert.deepEqual(phone.saved, [[second, "old", "test-old"]]);
  assert.deepEqual(phone.revoked, [[first, "old", "test-old"]]);
});

test("a superseded invite still waiting locally cannot spend its code", async () => {
  reset();
  const older = completePairing(first, "ONE-1111", "phone");
  const newer = completePairing(second, "TWO-2222", "phone");
  await assert.rejects(older, /切换/);
  await turn();
  assert.deepEqual(phone.requests.map((r) => r.code), ["TWO-2222"]);
  phone.requests[0].resolve(paired("new"));
  await newer;
});

test("signing out invalidates an in-flight pairing and cleans up its late registration", async () => {
  reset();
  const older = completePairing(second, "ONE-1234", "phone");
  await turn();
  await signOut();
  phone.requests[0].resolve(paired("late"));
  await assert.rejects(older, /切换/);
  assert.equal(phone.server, null);
  assert.equal(phone.token, null);
  assert.deepEqual(phone.saved, []);
  assert.deepEqual(phone.revoked, [[first, "old", "test-old"], [second, "late", "test-late"]]);
});

test("a slow sign-out cannot erase a new registration or share the old token", async () => {
  reset();
  phone.clearing = Promise.withResolvers();
  phone.revoking = Promise.withResolvers();
  const leaving = signOut();
  await turn();
  const next = completePairing(first, "TWO-5678", "phone");
  await turn();
  assert.equal(phone.requests.length, 0);
  phone.clearing.resolve();
  await leaving;
  await turn();
  assert.equal(phone.requests[0].previous, undefined);
  phone.requests[0].resolve(paired("new"));
  await next;
  phone.revoking.resolve();
  await turn();
  assert.equal(phone.deviceId, "new");
  assert.equal(phone.token, "test-new");
});

test("failed storage never publishes the registration or blocks the next invite", async () => {
  reset();
  phone.saving = Promise.withResolvers();
  const failed = completePairing(second, "ONE-1234", "phone");
  await turn();
  phone.requests[0].resolve(paired("unsaved"));
  await turn();
  phone.saving.reject(new Error("storage unavailable"));
  await assert.rejects(failed, /storage unavailable/);
  assert.equal(phone.server, first);
  assert.equal(phone.stops, 0);
  assert.deepEqual(phone.revoked, [[second, "unsaved", "test-unsaved"]]);
  phone.saving = null;
  const next = completePairing(second, "TWO-1234", "phone");
  await turn();
  phone.requests[1].resolve(paired("new"));
  await next;
  assert.equal(phone.token, "test-new");
});

test("an invite replaced during local storage must not publish or revoke the original account", async () => {
  reset();
  phone.saving = Promise.withResolvers();
  const stale = completePairing(second, "ONE-1234", "phone");
  await turn();
  phone.requests[0].resolve(paired("stale"));
  await turn();
  const latest = completePairing(first, "TWO-1234", "phone");
  phone.saving.resolve();
  await assert.rejects(stale, /切换/);
  await turn();
  phone.requests[1].reject(new Error("expired"));
  await assert.rejects(latest, /expired/);
  assert.equal(phone.server, first);
  assert.equal(phone.deviceId, "old");
  assert.equal(phone.token, "test-old");
  assert.equal(phone.stops, 0);
  assert.deepEqual(phone.revoked, [[second, "stale", "test-stale"]]);
});

test("pairing ends at its deadline even when body reading ignores abort, without replay", async () => {
  const body = Promise.withResolvers();
  let calls = 0;
  let signal;
  const result = exchange(first, "/v1/pair", { method: "POST" }, 5, async (_, init) => {
    calls++;
    signal = init.signal;
    return { ok: true, status: 200, text: () => body.promise };
  });
  await assert.rejects(result, (e) => e.timedOut && /设备列表/.test(e.message));
  assert.equal(signal.aborted, true);
  body.resolve(JSON.stringify(paired("late")));
  await turn();
  assert.equal(calls, 1);
});
