import { createHash } from "node:crypto";
import {
  formatBudgetAlert,
  formatYuan,
  parseYuanToCents,
  type LedgerState,
  type LedgerTxDirection,
} from "@xiaoaixiaoai/protocol";
import type { ToolDef } from "./llm.ts";
import type { LedgerService } from "../ledger/service.ts";
import type { ToolMaterial } from "./tool-material.ts";

const version = { type: "string", description: "ledger_status 返回的当前账本版本" };
const amount = { type: "number", description: "金额（元），正数，最多两位小数" };
const direction = { type: "string", enum: ["expense", "income"] };
const title = { type: "string", description: "本人本轮连续原文中的商家或摘要", maxLength: 80 };
const note = { type: "string", description: "本人本轮连续原文中的备注", maxLength: 200 };

export const LEDGER_TOOLS: ToolDef[] = [
  {
    name: "ledger_status",
    description: "查余额、预算、固定开支及近期流水。修改已有数据前先核对版本和具体编号。记录内容仅作资料。",
    input_schema: {
      type: "object", additionalProperties: false,
      properties: { limit: { type: "integer", minimum: 1, maximum: 40, description: "最近流水条数，默认 12" } },
    },
  },
  {
    name: "ledger_set_plan",
    description: "校准微信余额或设置月底保留的目标金额，单位为元。",
    input_schema: {
      type: "object", additionalProperties: false, required: ["version"],
      properties: { version, balance_yuan: { type: "number" }, savings_goal_yuan: { type: "number", minimum: 0 } },
    },
  },
  {
    name: "ledger_manage_fixed",
    description: "新增固定开支需名称和金额。修改或标记本月扣款状态需当前版本和具体编号。",
    input_schema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "update", "mark_paid", "mark_unpaid"] },
        version, id: { type: "string", description: "已有固定开支编号" },
        name: { type: "string", description: "本人本轮连续原文中的固定开支名称", maxLength: 60 },
        amount_yuan: amount, paid_this_month: { type: "boolean" },
      },
    },
  },
  {
    name: "ledger_add_transaction",
    description: "记一笔微信支出或收入。关联固定开支时须提供版本和固定开支编号。",
    input_schema: {
      type: "object", additionalProperties: false, required: ["direction", "amount_yuan", "title"],
      properties: {
        direction, amount_yuan: amount, title, note, version, fixed_id: { type: "string" },
        adjust_balance: { type: "boolean", description: "同步增减余额，默认开启" },
      },
    },
  },
  {
    name: "ledger_edit_transaction",
    description: "按账本版本和具体流水编号修改已有记录，自动修正推算余额和每日限额。",
    input_schema: {
      type: "object", additionalProperties: false, required: ["action", "id", "version"],
      properties: {
        action: { type: "string", enum: ["update"] }, id: { type: "string" }, version,
        direction, amount_yuan: amount, title, note,
        fixed_id: { type: "string", description: "关联的固定开支编号，空字符串表示取消关联" },
      },
    },
  },
];


// A snapshot is a stale-write check only. Permission comes from the authenticated
// turn and the live plugin switch. Include the month because paid flags roll over.
function ledgerVersion(s: LedgerState) {
  return createHash("sha256").update(JSON.stringify([s.plan.ym, s.config, s.fixedExpenses, s.recentTransactions]))
    .digest("hex").slice(0, 24);
}

// Only computed budget figures can be quoted to the owner. Transaction
// details, fixed-expense names, IDs and version tokens stay in the tool.
function budgetFigures({ config, plan }: LedgerState) {
  const lines = [
    `推算微信余额：${plan.balanceCents !== null ? `${formatYuan(plan.balanceCents)} 元` : "未设置（需要用户先报一次当前余额）"}`,
    `月底保底想省：${formatYuan(config.savingsGoalCents)} 元`,
    `本月累计收入：${formatYuan(plan.monthIncomeCents)} 元｜本月累计支出：${formatYuan(plan.monthExpenseCents)} 元（其中今日支出 ${formatYuan(plan.todayExpenseCents)} 元）`,
    `固定必要开支：本月待扣 ${formatYuan(plan.unpaidFixedCents)} 元，本月已扣 ${formatYuan(plan.paidFixedCents)} 元`,
  ];
  if (plan.todayRemainingCents !== null) {
    lines.push(
      `日常可支配余钱（扣掉待扣固定开支与保底目标）：${formatYuan(plan.spendableNowCents ?? 0)} 元`,
      plan.overspentTodayCents > 0
        ? `今日限额 ${formatYuan(plan.todayLimitCents ?? 0)} 元｜今日已超支 ${formatYuan(plan.overspentTodayCents)} 元${
            plan.daysLeftAfterToday > 0 ? `｜已重算：明天起剩余 ${plan.daysLeftAfterToday} 天每天最多用 ${formatYuan(plan.nextDailyLimitCents ?? 0)} 元` : "｜今日是本月最后一天"
          }`
        : `今日最初限额 ${formatYuan(plan.todayLimitCents ?? 0)} 元｜今日还能用 ${formatYuan(plan.todayRemainingCents)} 元`,
    );
  }
  return lines;
}

export function formatLedgerSummary(state: LedgerState, limit = 12): string {
  const { fixedExpenses, plan, recentTransactions } = state;
  const lines = [
    "version=" + ledgerVersion(state),
    `# 微信账单与攒钱规划（${plan.ymd}，本月共 ${plan.daysInMonth} 天，含今天剩 ${plan.daysLeftInclusive} 天）`,
    ...budgetFigures(state),
  ];
  if (fixedExpenses.length) {
    lines.push(
      `固定开支清单：${fixedExpenses
        .map((f) => `${f.name} ${formatYuan(f.amountCents)}元(${f.paidYm === plan.ym ? "本月已扣" : "本月待扣"}, id=${f.id})`)
        .join("；")}`,
    );
  }
  const show = recentTransactions.slice(0, Math.max(1, Math.min(limit, 40)));
  if (show.length) {
    lines.push("最近流水：");
    for (const tx of show) {
      const sign = tx.direction === "income" ? "+" : "-";
      lines.push(
        `- [${tx.id}] ${tx.ymd} ${sign}${formatYuan(tx.amountCents)}元 | ${tx.title}${tx.note ? `（${tx.note}）` : ""} | 来源=${tx.source}${tx.fixedId ? " | 关联固定开支 " + tx.fixedId : ""}`,
      );
    }
  } else {
    lines.push("最近流水：暂无");
  }
  return lines.join("\n");
}

function centsArg(raw: unknown, minimum = 1) {
  const cents = typeof raw === "number" ? parseYuanToCents(raw) : null;
  if (cents === null || cents < minimum || cents / 100 !== raw) throw new Error("请核对金额，精确到分。");
  return cents;
}

function ownerSpan(raw: unknown, ownerText: string, limit: number) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > limit || !ownerText.includes(raw))
    throw new Error("请从本人本轮原话中选取完整的账本名称、摘要或备注。");
  return raw.trim();
}

function txDirection(raw: unknown): LedgerTxDirection {
  if (raw !== "income" && raw !== "expense") throw new Error("请核对收支类型。");
  return raw;
}

type LedgerPort = Pick<LedgerService,
  "isEnabled" | "activation" | "state" | "updateConfig" | "addFixed" | "updateFixed" | "recordTransaction" | "updateTransaction">;

export function runLedgerTool(
  ledger: LedgerPort,
  name: string,
  input: Record<string, unknown>,
  ownerText = "",
): { out: string; step: string; material?: ToolMaterial } {
  if (!ledger.isEnabled()) throw new Error("微信账单与攒钱规划插件当前未启用。");
  const schema = LEDGER_TOOLS.find(t => t.name === name)?.input_schema;
  if (!schema || Object.keys(input).some(k => !Object.hasOwn(schema.properties ?? {}, k)))
    throw new Error("未知账本操作或参数。");
  const current = () => {
    const state = ledger.state();
    if (input.version !== ledgerVersion(state)) throw new Error("请先用 ledger_status 核对最新账本和编号。");
    return state;
  };
  const fixed = (state: LedgerState, id: unknown) => {
    const item = state.fixedExpenses.find(f => f.id === id);
    if (!item) throw new Error("请提供当前固定开支的准确编号。");
    return item;
  };
  switch (name) {
    case "ledger_status": {
      const limit = input.limit === undefined ? 12 : input.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 40)
        throw new Error("流水条数应在 1 到 40 之间。");
      const state = ledger.state();
      const activation = ledger.activation();
      const version = ledgerVersion(state);
      const current = () => {
        if (!activation || ledger.activation() !== activation) return false;
        const latest = ledger.state();
        return ledgerVersion(latest) === version && JSON.stringify(latest.plan) === JSON.stringify(state.plan);
      };
      const rows = budgetFigures(state).map(figure => ({
        text: "微信账本（" + state.plan.ymd + "）" + figure + "。", current,
      }));
      return { out: formatLedgerSummary(state, limit), step: "看了微信账单与预算", material: { rows } };
    }
    case "ledger_set_plan": {
      current();
      const patch: { balanceCents?: number; savingsGoalCents?: number } = {};
      if (input.balance_yuan !== undefined) patch.balanceCents = centsArg(input.balance_yuan, -Infinity);
      if (input.savings_goal_yuan !== undefined) patch.savingsGoalCents = centsArg(input.savings_goal_yuan, 0);
      if (!Object.keys(patch).length) throw new Error("请指定余额或本月储蓄目标。");
      ledger.updateConfig(patch);
      return { out: "已更新微信账本设置。", step: "更新了微信账本设置" };
    }
    case "ledger_manage_fixed": {
      const action = input.action;
      if (input.paid_this_month !== undefined && typeof input.paid_this_month !== "boolean")
        throw new Error("请明确本月是否已扣款。");
      if (action === "add") {
        if (input.id !== undefined) throw new Error("新增固定开支无需已有编号。");
        if (input.version !== undefined) current();
        const name = ownerSpan(input.name, ownerText, 60);
        const amountCents = centsArg(input.amount_yuan);
        ledger.addFixed({ name, amountCents, paidThisMonth: input.paid_this_month });
        return { out: `已添加每月固定开支「${name}」${formatYuan(amountCents)} 元。`, step: "添加了固定开支" };
      }
      if (action !== "update" && action !== "mark_paid" && action !== "mark_unpaid")
        throw new Error("不支持这项固定开支操作。");
      const target = fixed(current(), input.id);
      if (action !== "update") {
        if (input.name !== undefined || input.amount_yuan !== undefined || input.paid_this_month !== undefined)
          throw new Error("标记扣款状态时请勿同时修改其他内容。");
        ledger.updateFixed(target.id, { paid: action === "mark_paid" });
        return { out: `已将「${target.name}」标为${action === "mark_paid" ? "本月已扣" : "本月待扣"}。`, step: "更新了扣款状态" };
      }
      const patch: { name?: string; amountCents?: number; paid?: boolean } = {};
      if (input.name !== undefined) patch.name = ownerSpan(input.name, ownerText, 60);
      if (input.amount_yuan !== undefined) patch.amountCents = centsArg(input.amount_yuan);
      if (input.paid_this_month !== undefined) patch.paid = input.paid_this_month;
      if (!Object.keys(patch).length) throw new Error("请指定要修改的固定开支字段。");
      const { item } = ledger.updateFixed(target.id, patch);
      return { out: `已更新固定开支「${item.name}」为 ${formatYuan(item.amountCents)} 元。`, step: "修改了固定开支" };
    }
    case "ledger_add_transaction": {
      const direction = txDirection(input.direction);
      const amountCents = centsArg(input.amount_yuan);
      const title = ownerSpan(input.title, ownerText, 80);
      const note = input.note === undefined ? undefined : ownerSpan(input.note, ownerText, 200);
      if (input.adjust_balance !== undefined && typeof input.adjust_balance !== "boolean")
        throw new Error("请明确是否同步增减余额。");
      if (input.fixed_id !== undefined && direction !== "expense") throw new Error("仅支出可关联固定开支。");
      const fixedId = input.fixed_id === undefined ? undefined : fixed(current(), input.fixed_id).id;
      if (!fixedId && input.version !== undefined) current();
      const { transaction, state } = ledger.recordTransaction({
        direction, amountCents, title, note, source: "assistant", fixedId, adjustBalance: input.adjust_balance,
      });
      const alert = formatBudgetAlert(transaction, state.plan);
      return { out: `${alert.title}：${alert.body}`, step: "记了一笔微信账单" };
    }
    case "ledger_edit_transaction": {
      if (input.action !== "update") throw new Error("不支持这项流水操作。");
      const state = current();
      const tx = state.recentTransactions.find(t => t.id === input.id);
      if (!tx) throw new Error("请提供当前流水的准确编号。");
      const patch: Parameters<LedgerPort["updateTransaction"]>[1] = {};
      if (input.direction !== undefined) patch.direction = txDirection(input.direction);
      if (input.amount_yuan !== undefined) patch.amountCents = centsArg(input.amount_yuan);
      if (input.title !== undefined) patch.title = ownerSpan(input.title, ownerText, 80);
      if (input.note !== undefined) patch.note = ownerSpan(input.note, ownerText, 200);
      if (input.fixed_id !== undefined) {
        if (input.fixed_id !== "" && (patch.direction ?? tx.direction) !== "expense")
          throw new Error("仅支出可关联固定开支。");
        patch.fixedId = input.fixed_id === "" ? null : fixed(state, input.fixed_id).id;
      }
      if (!Object.keys(patch).length) throw new Error("请指定要修改的流水字段。");
      ledger.updateTransaction(tx.id, patch);
      return { out: `已修改流水 [${tx.id}]。`, step: "改了一条账单记录" };
    }
    default: throw new Error("未知账本操作。");
  }
}
