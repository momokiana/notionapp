import assert from "node:assert/strict";
import test from "node:test";
import { ModelConfigService } from "../src/assistant/model-config.ts";
import type { HttpLlmTarget } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

const setting = "assistant.models.override";
const model = "gpt-6.3-astra";
const server: HttpLlmTarget = {
  provider: "server", protocol: "openai", baseUrl: "https://first.invalid", model,
  apiKey: "FIXTURE_SERVER_KEY", headers: { "x-private": "FIXTURE_SERVER_HEADER" },
};

test("a missing persisted primary survives a restart without promoting another working Astra", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const primary = { ...server, provider: "primary", baseUrl: "https://primary.invalid" };
  const config = new ModelConfigService(store, [primary, server]);
  config.setOrder([{ provider: "primary", model }, { provider: "server", model }], "fixture");
  const before = store.getSetting(setting);
  const restart = new ModelConfigService(store, [server]);
  assert.deepEqual(restart.targets(), []);
  assert.deepEqual(restart.view().order.map(x => [x.provider, x.isPrimary, x.protocol]),
    [["primary", true, "unavailable"], ["server", false, "openai"]]);
  assert.deepEqual(store.getSetting(setting), before);
  restart.setOrder([{ provider: "server", model }], "fixture");
  assert.deepEqual(restart.targets(), [server]);
});

test("malformed stored order cannot implicitly reset to the server baseline", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const config = new ModelConfigService(store, [server]);
  for (const order of [null, "server", [], [null, { provider: "server", model }], [{ provider: "server", model: "" }]]) {
    store.putSetting(setting, { providers: {}, order });
    assert.deepEqual(config.targets(), []);
    assert.doesNotThrow(() => config.view());
    assert.deepEqual(store.getSetting(setting), { providers: {}, order });
  }
});

test("alternate endpoint never inherits keys or headers from a previous recipient", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const config = new ModelConfigService(store, [server]);
  const changed = { id: "server", protocol: "openai", baseUrl: "https://second.invalid" };
  assert.throws(() => config.upsertProvider(changed, "fixture"), /API Key/);
  assert.deepEqual(config.targets(), [server]);
  config.upsertProvider({ ...changed, apiKey: "FIXTURE_NEW_KEY" }, "fixture");
  assert.equal(config.targets()[0]?.apiKey, "FIXTURE_NEW_KEY");
  assert.equal(config.targets()[0]?.headers, undefined);
  assert.throws(() => config.upsertProvider({ ...changed, baseUrl: "https://third.invalid" }, "fixture"), /API Key/);
  assert.throws(() => config.removeProvider("server", "fixture"), /首选/);
  const legacy = { providers: { server: changed } };
  store.putSetting(setting, legacy);
  assert.deepEqual(config.targets(), []);
  assert.deepEqual(store.getSetting(setting), legacy);
});
