import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Notice } from "@xiaoaixiaoai/protocol";
import type { Llm } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";
import { call } from "./event-fixture.ts";

async function fixture(t: TestContext, llm?: Llm) {
  const admin = "fixture-ledger-only";
  const relay = new Relay({ dbPath: ":memory:", adminToken: admin, llm, log() {} });
  t.after(async () => relay.close());
  const port = await relay.listen(0, "127.0.0.1");
  const notices: Notice[] = [];
  relay.assistant.onNotice(n => notices.push(n));
  relay.ledger.updateConfig({ enabled: true, balanceCents: 500, savingsGoalCents: 0 });
  const capture = async (externalId: string, amountCents = 18792) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/ledger/transactions`, {
      method: "POST",
      headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
      body: JSON.stringify({
        direction: "expense", amountCents, title: "虚构甲板咖啡", note: "原始账单字段", source: "wechat_notify", externalId,
      }),
    });
    assert.equal(res.status, 200);
    return await res.json() as { duplicate: boolean; transaction: { id: string }; alert?: { body: string } };
  };
  return { relay, ledger: relay.ledger, assistant: relay.assistant, capture, notices };
}

for (const change of ["disable", "reactivate", "clear", "delete", "edit", "model", "same provider"] as const) {
  test(`WeChat capture during ${change} acknowledges exactly once without broadcasting stale data`, async t => {
    let calls = 0;
    let request = "";
    const llm: Llm = async req => {
      calls++;
      request = JSON.stringify(req);
      if (change === "disable" || change === "reactivate") ledger.updateConfig({ enabled: false });
      if (change === "reactivate") ledger.updateConfig({ enabled: true });
      if (change === "clear") ledger.clearData();
      if (change === "delete") ledger.deleteTransaction(ledger.state().recentTransactions[0]!.id);
      if (change === "edit") ledger.updateTransaction(ledger.state().recentTransactions[0]!.id, { title: "已更正" });
      if (change === "model") assistant.setModelRuntime(undefined);
      if (change === "same provider") assistant.setModelRuntime(llm);
      const data = JSON.parse(req.messages[0]!.content as string);
      const facts = JSON.parse(data.observations[0].result);
      return call("audit_reply", { kind: "conversation", speech: "旧提醒 " + facts.placeholders.join("，") });
    };
    const { ledger, assistant, capture, notices } = await fixture(t, llm);
    const out = await capture("wc-capture");
    assert.equal(calls, 1);
    assert.doesNotMatch(request, /虚构甲板咖啡|原始账单字段|187\.92|18792/);
    assert.deepEqual(out, { duplicate: false, transaction: { externalId: "wc-capture" }, announcementsSuppressed: true });
    assert.equal(assistant.state().items.some(item => item.id.startsWith("ledger-")), false);
    assert.deepEqual(notices, []);
    assert.deepEqual(assistant.noticesSince(0), []);
    if (change !== "clear" && change !== "delete") {
      assert.equal(ledger.state().recentTransactions.length, 1);
      if (ledger.isEnabled()) assert.equal((await capture("wc-capture")).duplicate, true);
      assert.equal(calls, 1);
    }
  });
}

test("ledger replay keeps active deterministic receipts and drops them after disable even when re-enabled", async t => {
  const { ledger, assistant, capture, notices, relay } = await fixture(t);
  const one = await capture("wc-small", 1);
  const two = await capture("wc-large");
  assert.ok(one.alert);
  assert.ok(two.alert?.body.includes("187.92"));
  assert.equal(notices.length, 2);
  assert.deepEqual(assistant.noticesSince(0), notices);
  assert.equal(JSON.stringify(notices).includes("ledgerSource"), false);
  relay.store.putNotice("legacy", Date.now(), { id: "legacy", ts: Date.now(), kind: "reminder", title: "遗留", body: "未标记账单" });
  ledger.deleteTransaction(one.transaction.id);
  assert.deepEqual(assistant.noticesSince(0), [notices[1]]);
  ledger.updateConfig({ enabled: false });
  assert.deepEqual(assistant.noticesSince(0), []);
  ledger.updateConfig({ enabled: true });
  assert.deepEqual(assistant.noticesSince(0), []);
  await capture("wc-new-activation", 1);
  assert.deepEqual(assistant.noticesSince(0), [notices[2]]);
});
