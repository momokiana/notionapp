import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatYuan } from "@xiaoaixiaoai/protocol";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { LEDGER_TOOLS, runLedgerTool } from "../src/assistant/ledger-tools.ts";
import { LedgerService } from "../src/ledger/service.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const ADMIN = "ledger-admin-token";
let dir = "";
let relay: Relay;
let base = "";
let script: (req: LlmRequest) => LlmResult = () => ({ content: [{ type: "text", text: "ok" }], stopReason: "end_turn", model: "test" });
const lastRequest: { req?: LlmRequest } = {};

const fakeLlm: Llm = async (req) => {
  lastRequest.req = req;
  return script(req);
};

async function reqJson(path: string, token: string, opts: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "xa-ledger-test-"));
  relay = new Relay({ dbPath: join(dir, "relay.db"), adminToken: ADMIN, llm: fakeLlm, assistantConfirm: "always", log: () => {} });
  const port = await relay.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await relay.close();
  rmSync(dir, { recursive: true, force: true });
});

test("ledger plugin stays gated when disabled and powers WeChat capture, fixed expenses, dedup, rollback, and assistant tools when enabled", async () => {
  const pairCode = await reqJson("/v1/pair/codes", ADMIN, { body: { kind: "viewer" } });
  const phone = (await reqJson("/v1/pair", ADMIN, { body: { kind: "viewer", code: pairCode.json.code, name: "Ledger Phone" } })).json;

  // 1. Disabled by default: wechat_notify upload rejected, assistant has no ledger tools.
  const init = await reqJson("/v1/ledger", phone.token);
  assert.equal(init.status, 200);
  assert.equal(init.json.config.enabled, false);
  const rejected = await reqJson("/v1/ledger/transactions", phone.token, {
    body: { direction: "expense", amountCents: 1500, title: "奶茶", source: "wechat_notify", externalId: "wc-blocked" },
  });
  assert.equal(rejected.status, 409);

  await reqJson("/v1/assistant/messages", phone.token, { body: { text: "你好" } });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(lastRequest.req && !lastRequest.req.tools.some((t) => t.name.startsWith("ledger_")));

  // 2. Enable plugin, set balance & savings goal, add monthly fixed bills (Codex & Gemini).
  const enabled = await reqJson("/v1/ledger/config", phone.token, {
    body: { enabled: true, balanceCents: 4500_00, savingsGoalCents: 2000_00 },
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.json.config.enabled, true);

  const f1 = await reqJson("/v1/ledger/fixed", phone.token, { body: { name: "Codex 会员", amountCents: 145_00 } });
  assert.equal(f1.status, 200);
  assert.equal(f1.json.plan.unpaidFixedCents, 145_00);
  const fixedId = f1.json.fixedExpenses[0].id as string;

  // 3. Capture WeChat expense + verify idempotent externalId dedup.
  const payload = { direction: "expense", amountCents: 50_00, title: "瑞幸咖啡", source: "wechat_notify", externalId: "wc-dedup-1" };
  const first = await reqJson("/v1/ledger/transactions", phone.token, { body: payload });
  assert.equal(first.status, 200);
  assert.equal(first.json.duplicate, false);
  assert.equal(first.json.state.config.balanceCents, 4450_00);
  assert.match(first.json.alert.title, /微信支出 50 元/);

  const dup = await reqJson("/v1/ledger/transactions", phone.token, { body: payload });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.state.config.balanceCents, 4450_00);

  // 4. Paying fixed item links fixedId, marks paid this month, and does not count as discretionary spend.
  const paidFixed = await reqJson("/v1/ledger/transactions", phone.token, {
    body: { direction: "expense", amountCents: 145_00, title: "Codex 订阅", fixedId, source: "manual" },
  });
  assert.equal(paidFixed.status, 200);
  assert.equal(paidFixed.json.state.config.balanceCents, 4305_00);
  assert.equal(paidFixed.json.state.plan.unpaidFixedCents, 0);
  assert.equal(paidFixed.json.state.plan.paidFixedCents, 145_00);
  assert.equal(paidFixed.json.state.plan.todayDiscretionaryExpenseCents, 50_00);

  // Deleting fixed payment restores balance & marks fixed unpaid again.
  const del = await reqJson(`/v1/ledger/transactions/${paidFixed.json.transaction.id}`, phone.token, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.equal(del.json.config.balanceCents, 4450_00);
  assert.equal(del.json.plan.unpaidFixedCents, 145_00);

  // 5. Assistant gains ledger tools when enabled and executes direct ledger tool cleanly.
  script = (req) => {
    const hasResult = req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
    if (!hasResult) {
      return {
        content: [{ type: "tool_use", id: "call_1", name: "ledger_manage_fixed", input: { action: "add", name: "Gemini 会员", amount_yuan: 140 } }],
        stopReason: "tool_use",
        model: "test",
      };
    }
    return { content: [{ type: "text", text: "已经帮你把 Gemini 会员 140 元加入每月固定开支了。" }], stopReason: "end_turn", model: "test" };
  };
  await reqJson("/v1/assistant/messages", phone.token, { body: { text: "把 Gemini 会员 140 元也加进每月固定开支" } });
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(lastRequest.req?.tools.some((t) => t.name === "ledger_manage_fixed"));
  const finalState = await reqJson("/v1/ledger", phone.token);
  assert.equal(finalState.json.fixedExpenses.length, 2);
  assert.equal(finalState.json.plan.unpaidFixedCents, 285_00);
});

test("wechat_notify capture proactively announces transaction in assistant thread without duplicating retries or manual entries", async () => {
  const pairCode = await reqJson("/v1/pair/codes", ADMIN, { body: { kind: "viewer" } });
  const phone = (await reqJson("/v1/pair", ADMIN, { body: { kind: "viewer", code: pairCode.json.code, name: "Announce Phone" } })).json;

  // Enable and calibrate balance so daily remaining is computed.
  await reqJson("/v1/ledger/config", phone.token, { body: { enabled: true, balanceCents: 10000_00, savingsGoalCents: 200_00 } });
  const before = (await reqJson("/v1/assistant", phone.token)).json.items as Array<{ id: string; text: string }>;
  const beforeIds = new Set(before.map((x) => x.id));

  // Manual transaction does not trigger assistant proactive chat bubble.
  await reqJson("/v1/ledger/transactions", phone.token, {
    body: { direction: "expense", amountCents: 10_00, title: "手动早饭", source: "manual" },
  });
  let items = (await reqJson("/v1/assistant", phone.token)).json.items as Array<{ id: string; text: string }>;
  assert.equal(items.length, before.length);

  // First wechat_notify capture generates one warm Aemeath-toned announcement with amount, balance, and collapsed note.
  const wc = {
    direction: "expense",
    amountCents: 23_00,
    title: "瑞幸咖啡",
    note: "已支付¥23.00 （微信折叠了2条消息中的最新一笔）",
    source: "wechat_notify",
    externalId: "wc-announce-1",
  };
  const first = await reqJson("/v1/ledger/transactions", phone.token, { body: wc });
  assert.equal(first.status, 200);
  items = (await reqJson("/v1/assistant", phone.token)).json.items as Array<{ id: string; role: string; text: string }>;
  const added = items.filter((it) => it.id.startsWith("ledger-") && !beforeIds.has(it.id));
  assert.equal(added.length, 1);
  assert.match(added[0]!.text, /哥哥，刚捕捉到一笔微信消费 23 元（瑞幸咖啡）/);
  assert.match(added[0]!.text, /当前余额约 9967 元/);
  assert.match(added[0]!.text, /微信把多条消息折在一起了/);
  const voice: LlmRequest[] = [];
  script = req => {
    voice.push(req);
    return { content: [{ type: "text", text: "我在听。" }], stopReason: "end_turn", model: "test" };
  };
  const spoken = await relay.assistant.speakTurn("午后散步听到鸟叫。", {
    call: { deviceId: phone.device.id }, signal: new AbortController().signal,
  });
  assert.equal(spoken, "我在听。");
  assert.equal(voice.length, 1);
  assert.doesNotMatch(JSON.stringify(voice), /瑞幸咖啡|9967|手动早饭|折叠了2条/);
  assert.match(JSON.stringify(voice[0]!.messages), /午后散步听到鸟叫/);
  assert.doesNotMatch(JSON.stringify([voice[0]!.system, voice[0]!.messages]), /瑞幸咖啡|9967|手动早饭|折叠了2条/);

  // Idempotent duplicate upload must not repeat the assistant bubble.
  const dup = await reqJson("/v1/ledger/transactions", phone.token, { body: wc });
  assert.equal(dup.json.duplicate, true);
  items = (await reqJson("/v1/assistant", phone.token)).json.items as Array<{ id: string; role: string; text: string }>;
  assert.equal(items.filter((it) => it.id.startsWith("ledger-") && !beforeIds.has(it.id)).length, 1);

  // Also verify wechat_notify emits a phone push notice stored for /v1/notify replay.
  const notices = relay.assistant.noticesSince(Date.now() - 60_000);
  assert.ok(notices.some((n) => n.kind === "reminder" && /微信消费 23 元/.test(n.body)));

  // Offline-synced transaction from an earlier month must still return live current-month budget and not clobber current paidYm.
  const fixedNow = await reqJson("/v1/ledger/fixed", phone.token, { body: { name: "宽带", amountCents: 100_00 } });
  const fxId = fixedNow.json.fixedExpenses.find((x: any) => x.name === "宽带").id as string;
  const curPaid = await reqJson("/v1/ledger/transactions", phone.token, {
    body: { direction: "expense", amountCents: 100_00, title: "本月宽带", fixedId: fxId, source: "manual" },
  });
  const currentYm = curPaid.json.state.plan.ym as string;
  const oldTs = Date.now() - 45 * 86_400_000;
  const backdated = await reqJson("/v1/ledger/transactions", phone.token, {
    body: { direction: "expense", amountCents: 100_00, title: "上月宽带补录", fixedId: fxId, source: "manual", ts: oldTs },
  });
  assert.equal(backdated.status, 200);
  assert.equal(backdated.json.state.plan.ym, currentYm);
  const fxAfter = backdated.json.state.fixedExpenses.find((x: any) => x.id === fxId);
  assert.equal(fxAfter.paidYm, currentYm);
});

test("WeChat overspending uses one model-written assistant message for chat and native notifications", async () => {
  const pairCode = await reqJson("/v1/pair/codes", ADMIN, { body: { kind: "viewer" } });
  const phone = (await reqJson("/v1/pair", ADMIN, { body: { kind: "viewer", code: pairCode.json.code, name: "Overspend Phone" } })).json;
  await reqJson("/v1/ledger/config", phone.token, { body: { enabled: true, balanceCents: 100_00, savingsGoalCents: 0 } });

  const requests: LlmRequest[] = [];
  script = (req) => {
    requests.push(req);
    assert.equal(req.tools[0]?.name, "audit_reply");
    const data = JSON.parse(req.messages[0]!.content as string);
    const capture = JSON.parse(data.observations[0].result);
    const tail = capture.monthEndsToday ? "今天是月底。" : "明天起每天留给日常的额度是 {daily_limit}。";
    const speech = requests.length === 1
      ? `哥哥，{merchant} 这笔付了 {payment}，今天的预算多用掉 {overspend}，账面还剩 {balance}。${tail}`
      : "刚才消费了 999 元。";
    return {
      content: [{ type: "tool_use", name: "audit_reply", id: "review", input: { kind: "conversation", speech } }],
      model: "test", stopReason: "tool_use",
    };
  };
  const payload = {
    direction: "expense", amountCents: 120_05, title: "测试私密商户", note: "测试原始微信通知", source: "wechat_notify", externalId: "wc-model-overspend",
  };
  const first = await reqJson("/v1/ledger/transactions", phone.token, { body: payload });
  assert.equal(first.status, 200);
  assert.equal(first.json.alert.overspent, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.tools.map(t => t.name), ["audit_reply"]);
  assert.doesNotMatch(JSON.stringify(requests), /测试私密商户|测试原始微信通知/);
  const { plan } = first.json.state;
  const body = first.json.alert.body;
  assert.ok(body.includes(`测试私密商户 这笔付了 120.05 元，今天的预算多用掉 ${formatYuan(plan.overspentTodayCents)} 元`));
  assert.ok(body.includes(`账面还剩 ${formatYuan(plan.balanceCents)} 元`));
  if (plan.daysLeftAfterToday) assert.ok(body.includes(`额度是 ${formatYuan(plan.nextDailyLimitCents)} 元`));
  const state = (await reqJson("/v1/assistant", phone.token)).json;
  const item = state.items.find((it: { id: string }) => it.id === `ledger-${first.json.transaction.id}`);
  assert.equal(item?.role, "assistant");
  assert.equal(item?.text, body);
  const notices = relay.assistant.noticesSince(Date.now() - 60_000);
  assert.equal(notices.find((n) => n.id === `ledger-${payload.externalId}`)?.body, body);

  const duplicate = await reqJson("/v1/ledger/transactions", phone.token, { body: payload });
  assert.equal(duplicate.json.duplicate, true);
  assert.equal(requests.length, 1);

  const fallback = await reqJson("/v1/ledger/transactions", phone.token, { body: { ...payload, externalId: "wc-model-fallback" } });
  assert.equal(fallback.status, 200);
  assert.equal(requests.length, 2);
  assert.match(fallback.json.alert.body, /刚支出 120\.05 元/);
  assert.doesNotMatch(fallback.json.alert.body, /999/);
});

test("ledger tools validate actions, exact records, current versions and owner text before mutating", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const ledger = new LedgerService(store);
  ledger.updateConfig({ enabled: true, balanceCents: 100000 });
  const fixed = ledger.addFixed({ name: "春季通行证", amountCents: 1200 }).item;
  const tx = ledger.recordTransaction({ direction: "expense", title: "车票", amountCents: 1800 }).transaction;
  const run = (name: string, input: Record<string, unknown>) =>
    runLedgerTool(ledger, name, input, "更新车票为 32 元，春季通行证改成 30 元。");
  const status = () => run("ledger_status", {}).out;
  const version = () => /^version=(\w+)/.exec(status())![1]!;
  const before = ledger.state();
  const first = version();
  const update = { action: "update", version: first, amount_yuan: 32 };
  assert.doesNotMatch(JSON.stringify(LEDGER_TOOLS), /delete|删除|latest/);
  for (const [name, id] of [["ledger_manage_fixed", fixed.id], ["ledger_edit_transaction", tx.id]] as const) {
    for (const action of ["delete", ["delete"], ["update"], null, true, {}])
      assert.throws(() => run(name, { ...update, id, action }));
    for (const wrong of [undefined, null, "latest", "春季", [id], id.slice(1)])
      assert.throws(() => run(name, { ...update, id: wrong }));
    assert.throws(() => run(name, { ...update, id, version: undefined }));
    assert.throws(() => run(name, { ...update, id, amount_yuan: [32] }));
    assert.throws(() => run(name, { ...update, id, amount_yuan: 32.003 }));
    assert.throws(() => run(name, { ...update, id, amount_yuan: undefined }));
  }
  assert.throws(() => run("ledger_manage_fixed", { ...update, id: fixed.id, name: "项目原话" }));
  assert.throws(() => run("ledger_edit_transaction", { ...update, id: tx.id, note: "别处的私人记忆" }));
  assert.throws(() => run("ledger_edit_transaction", { ...update, id: tx.id, fixed_id: "unknown" }));
  assert.throws(() => run("ledger_add_transaction", { direction: "expense", title: "车票", amount_yuan: 2, fixed_name: "春季" }));
  assert.throws(() => run("ledger_add_transaction", { direction: "expense", title: "车票", amount_yuan: 2, fixed_id: fixed.id }));
  assert.deepEqual(ledger.state(), before);

  const newer = ledger.recordTransaction({ direction: "expense", title: "新流水", amountCents: 700 }).transaction;
  assert.throws(() => run("ledger_edit_transaction", { ...update, id: tx.id }), /最新账本/);
  assert.throws(() => run("ledger_manage_fixed", { ...update, id: fixed.id }), /最新账本/);
  const result = run("ledger_edit_transaction", { ...update, id: tx.id, version: version() });
  assert.doesNotMatch(result.out, /新流水|春季通行证/);
  assert.equal(ledger.state().recentTransactions.find(row => row.id === tx.id)?.amountCents, 3200);
  assert.equal(ledger.state().recentTransactions.find(row => row.id === newer.id)?.amountCents, 700);
  run("ledger_manage_fixed", { ...update, id: fixed.id, version: version(), amount_yuan: 30 });
  assert.equal(ledger.state().fixedExpenses[0]?.amountCents, 3000);
  run("ledger_add_transaction", {
    direction: "expense", title: "春季通行证", amount_yuan: 30, fixed_id: fixed.id, version: version(),
  });
  assert.equal(ledger.state().plan.paidFixedCents, 3000);
  run("ledger_set_plan", { version: version(), balance_yuan: 308.15, savings_goal_yuan: 50 });
  assert.equal(ledger.state().config.balanceCents, 30815);
  assert.equal(ledger.state().config.savingsGoalCents, 5000);
});

test("an authenticated voice turn rejects a malformed ledger action and can correct it without replay", async () => {
  const pairCode = await reqJson("/v1/pair/codes", ADMIN, { body: { kind: "viewer" } });
  const phone = (await reqJson("/v1/pair", ADMIN, { body: { kind: "viewer", code: pairCode.json.code, name: "Ledger Reviewer" } })).json;
  await reqJson("/v1/ledger/config", phone.token, { body: { enabled: true, balanceCents: 100000 } });
  const created = await reqJson("/v1/ledger/transactions", phone.token, {
    body: { direction: "expense", title: "临时票据", amountCents: 1200, source: "manual" },
  });
  const id = created.json.transaction.id;
  const requests: LlmRequest[] = [];
  const tool = (name: string, input: unknown): LlmResult => ({
    content: [{ type: "tool_use", id: "action_" + requests.length, name, input }],
    stopReason: "tool_use", model: "test",
  });
  let version: string | undefined;
  script = req => {
    requests.push(req);
    const previous = req.messages.at(-1)?.content;
    const result = Array.isArray(previous) && previous.find(b => b.type === "tool_result");
    switch (requests.length) {
      case 1: return tool("ledger_status", {});
      case 2:
        version = result ? /^version=(\w+)/.exec(result.content)?.[1] : undefined;
        return tool("ledger_edit_transaction", { id, version, action: ["delete"] });
      case 3: return tool("ledger_edit_transaction", { id, version, action: "update", note: "未授权跨域内容" });
      case 4: return tool("ledger_edit_transaction", { id, version, action: "update", amount_yuan: 21 });
      default: return { content: [{ type: "text", text: "请核对账本。" }], stopReason: "end_turn", model: "test" };
    }
  };
  await relay.assistant.speakTurn("临时票据改成二十一元。", {
    call: { deviceId: phone.device.id }, signal: new AbortController().signal,
  });
  assert.ok(version);
  assert.equal(requests.length, 5);
  const results = requests.at(-1)!.messages.flatMap(m =>
    typeof m.content === "string" ? [] : m.content.filter(b => b.type === "tool_result"));
  assert.deepEqual(results.map(b => !!b.is_error), [false, true, true, false]);
  const final = (await reqJson("/v1/ledger", phone.token)).json;
  const updated = final.recentTransactions.find((row: { id: string }) => row.id === id);
  assert.equal(updated?.amountCents, 2100);
  assert.equal(updated.note, undefined);
  assert.equal(final.config.balanceCents, 97900);
});
