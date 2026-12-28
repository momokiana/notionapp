import {
  formatYuan,
  type AssistantItem,
  type AssistantPersonaConfig,
  type LedgerAlertSummary,
  type LedgerPlan,
  type LedgerState,
  type LedgerTransaction,
  type Notice,
} from "@xiaoaixiaoai/protocol";
import type { EventInput } from "../eventlog.ts";
import type { LedgerService } from "../ledger/service.ts";
import type { LedgerNoticeSource } from "./notice-publisher.ts";
import type { Llm } from "./llm.ts";
import { auditReply } from "./reply-audit.ts";
import { clip, noEmoji, oneLine } from "./speech.ts";
import { newId } from "./assistant-format.ts";

interface Ports {
  closed: () => boolean;
  ledger: () => LedgerService | undefined;
  llm: () => Llm | undefined;
  put: (item: AssistantItem, broadcast?: boolean) => AssistantItem;
  event: (e: EventInput) => void;
  profile: () => AssistantPersonaConfig;
  userCall: () => string | undefined;
  publish: (n: Notice, source: LedgerNoticeSource) => number;
  nextNoticeTs: () => number;
  speakItem: (id: string, text: string) => void;
  canSpeak: () => boolean;
}

export class AlertLedger {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  private seenLedgerTxIds = new Set<string>();
  private ledgerPhrasing?: AbortController;
  close() {
    this.ledgerPhrasing?.abort();
  }
  /** Speaks up in the assistant thread (and voice mode) when Android captures a new WeChat transaction. */
  async onLedgerCapture(input: {
    transaction: LedgerTransaction;
    state: LedgerState;
    alert: LedgerAlertSummary;
  }): Promise<LedgerAlertSummary | "suppressed" | null> {
    const tx = input.transaction;
    if (tx.source !== "wechat_notify") return null;
    const ledger = this.ports.ledger();
    if (this.ports.closed() || !input.state.config.enabled || !ledger) return "suppressed";
    const version = ledger.captureVersion(tx);
    if (!version) return "suppressed";
    if (this.seenLedgerTxIds.has(tx.id)) return null;
    this.seenLedgerTxIds.add(tx.id);
    if (this.seenLedgerTxIds.size > 256) {
      const oldest = this.seenLedgerTxIds.values().next().value;
      if (oldest) this.seenLedgerTxIds.delete(oldest);
    }

    const call = this.ports.userCall();
    const prefix = call ? `${call}，` : "";
    const amt = formatYuan(tx.amountCents);
    const plan = input.state.plan;
    const cleanMerchant = cleanLedgerLabel(tx.title, tx.note);
    const balPart = plan.balanceCents !== null ? `，当前余额约 ${formatYuan(plan.balanceCents)} 元` : "";
    let quotaPart = "";
    if (plan.todayRemainingCents !== null) {
      if (tx.direction === "expense" && plan.todayRemainingCents < 0) {
        const over = formatYuan(-plan.todayRemainingCents);
        const tail =
          plan.nextDailyLimitCents !== null && plan.daysLeftAfterToday > 0
            ? `，明天起每天最多用 ${formatYuan(plan.nextDailyLimitCents)} 元，后面稍微收着点`
            : "";
        quotaPart = `；今天已经超支 ${over} 元啦${tail}`;
      } else if (plan.todayRemainingCents >= 0) {
        quotaPart = `；今天还能用 ${formatYuan(plan.todayRemainingCents)} 元`;
      } else {
        quotaPart = `；今日仍超出 ${formatYuan(-plan.todayRemainingCents)} 元`;
      }
    }
    const collapseHint =
      tx.note && /微信折叠了\s*\d+\s*条/.test(tx.note)
        ? "（注：微信把多条消息折在一起了，早先如果还有一笔漏掉可以对照一下）"
        : "";
    const actionWord = tx.direction === "income" ? "收到一笔微信入账" : "刚捕捉到一笔微信消费";
    const subjectPart = cleanMerchant ? `（${cleanMerchant}）` : "";
    const overspent = input.alert.overspent && tx.ymd === plan.ymd;
    const llm = this.ports.llm();
    const current = () => !this.ports.closed() && this.ports.llm() === llm && this.ports.ledger() === ledger &&
      ledger.captureVersion(tx) === version;
    const generated = overspent && llm ? await this.phraseLedgerOverspend(llm, tx, plan, cleanMerchant, current) : null;
    if (!current()) return "suppressed";
    const body = overspent
      ? (generated ?? input.alert.body)
      : `${prefix}${actionWord} ${amt} 元${subjectPart}${balPart}${quotaPart}。`;
    const text = `${body}${collapseHint}`;

    const itemId = `ledger-${tx.id}`;
    const willSpeak = this.ports.canSpeak();
    const noticeTs = this.ports.nextNoticeTs();
    this.ports.put({
      id: itemId,
      ts: noticeTs,
      role: "assistant",
      text,
      via: "text",
      ...(willSpeak ? { spoken: true } : {}),
    });
    if (willSpeak) this.ports.speakItem(itemId, text);
    const notice: Notice = {
      // Android also posts the capture response under this ID. Reuse its slot for the same alert.
      id:
        overspent && tx.externalId && /^wc-[\w-]{1,117}$/.test(tx.externalId) ? `ledger-${tx.externalId}` : newId("n"),
      kind: "reminder",
      title: input.alert.title,
      body: text,
      ts: noticeTs,
    };
    const phones = this.ports.publish(notice, { version, transaction: tx.id });
    this.ports.event({
      kind: "ledger",
      msg: `wechat_notify announced ${tx.direction}`,
      data: { txId: tx.id, spoke: willSpeak, phones, ...(overspent ? { generated: !!generated } : {}) },
    });
    return overspent ? { ...input.alert, body: text } : null;
  }

  private async phraseLedgerOverspend(
    llm: Llm,
    tx: LedgerTransaction,
    plan: LedgerPlan,
    merchant: string,
    current: () => boolean,
  ): Promise<string | null> {
    if (this.ledgerPhrasing) return null;
    const amounts = new Map([
      ["{payment}", `${formatYuan(tx.amountCents)} 元`],
      ["{overspend}", `${formatYuan(plan.overspentTodayCents)} 元`],
    ]);
    if (plan.balanceCents !== null) amounts.set("{balance}", `${formatYuan(plan.balanceCents)} 元`);
    if (plan.nextDailyLimitCents !== null) amounts.set("{daily_limit}", `${formatYuan(plan.nextDailyLimitCents)} 元`);
    const values = new Map(amounts);
    if (merchant) values.set("{merchant}", merchant);
    const profile = this.ports.profile();
    const ac = new AbortController();
    this.ledgerPhrasing = ac;
    // Android is still waiting for the capture acknowledgement. Keep its read time available.
    const timer = setTimeout(() => ac.abort(), 4_500);
    const cancelled = new Promise<null>((resolve) =>
      ac.signal.addEventListener("abort", () => resolve(null), { once: true }),
    );
    try {
      const result = await Promise.race([
        cancelled,
        auditReply(llm, ac.signal, {
          channel: "notice", directory: "",
          style: [profile.name, profile.userCall, profile.personaText].filter(Boolean).join("\n"),
          observations: [{
            name: "ledger",
            result: JSON.stringify({
              instructions: [
                "微信账本超支提醒。最多150字，体贴简洁，不用表情或 Markdown。",
                "各占位符原样用一次，没有提供的不提。不要另写数额、商户或日期。",
                "{payment} 本次支出，{overspend} 今天超支，{balance} 推算余额，",
                "{daily_limit} 明天起的每日额度，{merchant} 商户。",
              ].join(""),
              placeholders: [...values.keys()],
              monthEndsToday: plan.daysLeftAfterToday === 0,
              budgetExhausted: plan.spendableNowCents !== null && plan.spendableNowCents <= 0,
            }),
          }],
        }),
      ]);
      if (!result || result.kind !== "conversation" || !result.speech || !current()) return null;
      const text = oneLine(noEmoji(result.speech));
      const placeholders = /\{[a-z_]+\}/g;
      const used: string[] = text.match(placeholders) ?? [];
      const prose = text.replace(placeholders, "");
      if (
        text.length > 150 ||
        !/\p{Script=Han}/u.test(prose) ||
        /[\p{N}{}<>￥¥]|[零〇一二三四五六七八九十百千万亿两]+\s*(?:元|块钱)/u.test(prose)
      )
        return null;
      if (used.length !== values.size || [...values.keys()].some((key) => !used.includes(key))) return null;
      return text.replace(placeholders, (key) => values.get(key)!);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.ledgerPhrasing = undefined;
    }
  }
}
function cleanLedgerLabel(title: string, note?: string): string {
  const generic = new Set(["微信消费", "微信收款", "微信支付"]);
  const t = title.trim();
  if (t && !generic.has(t)) return t;
  if (!note) return "";
  const stripped = note
    .replace(/^\s*\[\d+条\]\s*/g, "")
    .replace(/（微信折叠了\s*\d+\s*条[^）]*）/g, "")
    .replace(/^(?:微信支付|微信收款助手|微信)[:：]\s*/g, "")
    .trim();
  if (!stripped || /^(?:已支付|支付成功|收款成功|微信支付收款)?\s*[￥¥]?\s*\d+(?:\.\d+)?\s*元?$/.test(stripped))
    return "";
  return clip(stripped, 28);
}
