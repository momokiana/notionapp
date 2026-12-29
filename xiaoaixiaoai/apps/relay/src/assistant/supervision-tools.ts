import { conversationHead, latestAgentTurn, type Agent, type AssistantAction, type AssistantItem, type Supervision } from "@xiaoaixiaoai/protocol";
import type { AssistantHost, Turn, Proposal } from "./assistant-ports.ts";
import { supervisionTarget } from "./action-cards.ts";
import { fmtTime, newId } from "./assistant-format.ts";
import { currentReply, projectFor, projectName, validPage } from "./project-bindings.ts";
import type { Permissions } from "./permissions.ts";
import type { StoredSupervision, Supervisions } from "./supervisions.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";
import { endLabel, pollsDue, summarizeSupervision } from "./supervision-review.ts";
import { isCredential } from "./memory.ts";
import { clip } from "./speech.ts";

interface Ports {
  permissions: Permissions;
  now: () => number;
  propose: (a: Proposal) => AssistantItem;
  stopSupervision: (id: string) => boolean;
  supervisions: () => readonly StoredSupervision[];
  visible: Supervisions["visible"];
  turnAgent: (ref: unknown, turn: Turn) => Agent;
  unresolvedSupervisionAction: (id: string) => AssistantAction | undefined;
  ask: AssistantHost["call"];
}

function positive(input: unknown, fallback: number, limit: number) {
  if (input === undefined) return fallback;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 1 || input > limit)
    throw new Error("请核对巡检间隔、期限和轮数。");
  return Math.round(input);
}

export class SupervisionTools {
  private readonly ports: Ports;
  constructor(ports: Ports) { this.ports = ports; }

  private inspect(input: Record<string, unknown>, turn: Turn) {
    const { id, offset = 0 } = input;
    if ((id !== undefined && (typeof id !== "string" || !id.trim())) ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error("请核对托管编号和分页位置。");
    const visible = () => this.ports.visible(turn.versions, turn.supervisionHistory);
    const records = visible();
    const active = records.filter(s => !s.legacyReceiptOnly && s.endedAt === undefined).length;
    const receipts = records.filter(s => s.legacyReceiptOnly).length;
    const selected = id ? records.find(s => s.id === id) : undefined;
    const pageSize = id ? 4 : 8;
    const page = id ? (selected ? [selected] : []) : records.slice(offset, offset + pageSize);
    if (id) turn.supervisionRef = selected && { id: selected.id, agent: selected.agent, session: selected.session };
    const rows: ToolMaterial["rows"][number][] = [];
    if (!id && !active) rows.push({
      text: "本轮授权范围内没有有效的托管。" + (records.length ? "可回顾 " + records.length + " 份交接记录。" : ""),
      current: () => {
        const live = visible();
        return !live.some(s => !s.legacyReceiptOnly && s.endedAt === undefined) && records.length === live.length;
      },
    });
    if (id && !selected) rows.push({
      text: "本轮授权范围内未找到这份交接记录。", current: () => !visible().some(s => s.id === id),
    });
    const entries = page.map(record => {
      const s = summarizeSupervision(record);
      // The index distinguishes live and historical records. Pin an ended
      // record by id before selecting its contents as evidence for a reply.
      if (id || s.legacyReceiptOnly || !s.endReason) {
        const version = JSON.stringify(record);
        const current = () => JSON.stringify(visible().find(x => x.id === record.id)) === version;
        const when = s.endReason && s.endedAt !== undefined
          ? "，" + fmtTime(s.endedAt) + " " + endLabel[s.endReason] : "，截止 " + fmtTime(s.expiresAt);
        const facts = s.legacyReceiptOnly ? "。旧版仅保留接班确认，实际巡查和停止时间无法核实。" :
          "。有读取记录 " + s.reads + " 轮，方向判断 " + s.reviews + " 轮，失败 " + s.failed + " 轮，漏查 " + s.missed + " 轮。";
        rows.push({
          text: materialQuote(s.scope ?? "原会话", 120) + "的托管目标是" + materialQuote(s.goal, 500) + when + facts +
            (s.historyOnly ? "当前只能回顾已保存的记录，原会话的最新进展待核实。" : ""),
          current, supervisionId: record.id,
        });
        const { latest, latestReview, handover } = s;
        if (id && handover && "summary" in handover) rows.push({
          text: fmtTime(handover.at) + " 留下的交班总结为" + materialQuote(handover.summary) +
            (handover.next ? "，建议" + materialQuote(handover.next) : "") + "。",
          current, source: handover.followUp, supervisionId: record.id,
        });
        if (id && latest?.source && latest.excerpt && latest.readAt !== undefined) rows.push({
          text: fmtTime(latest.readAt) + " 读到的" + (latest.kind === "progress" ? "公开进度" : "对方回复") +
            "摘录为" + materialQuote(latest.excerpt) + "。", current, source: latest.source, supervisionId: record.id,
        });
        if (id && latestReview?.assessment) rows.push({
          text: fmtTime(latestReview.at) + " 留下的方向判断为" + materialQuote(latestReview.assessment) +
            (latestReview.next ? "，下一步是" + materialQuote(latestReview.next) : "") + "。",
          current, source: latestReview.source, supervisionId: record.id,
        });
      }
      if (s.legacyReceiptOnly) return { id: s.id, agent: s.agent, scope: s.scope, goal: s.goal, handoff: s.handoff,
        confirmedAt: s.confirmedAt, expiresAt: s.expiresAt, legacyReceiptOnly: true,
        evidence: "仅接班确认回执，实际巡查与停止原因、时间未知" };
      if (!id) return { id: s.id, agent: s.agent, scope: s.scope, goal: clip(s.goal, 240), historyOnly: s.historyOnly,
        confirmedAt: s.confirmedAt, expiresAt: s.expiresAt, endedAt: s.endedAt, endReason: s.endReason,
        reads: s.reads, reviews: s.reviews, failed: s.failed, missed: s.missed, latestAt: s.latest?.readAt };
      return { ...s, checks: record.checks?.slice().reverse().slice(offset, offset + pageSize) ?? [] };
    });
    const size = id ? selected?.checks?.length ?? 0 : records.length;
    return {
      out: JSON.stringify({ active, ended: records.length - active - receipts, receipts, entries,
        nextOffset: offset + pageSize < size ? offset + pageSize : undefined }),
      step: id ? "核对了交接和巡查记录" : "核对了托管", material: { rows, replaces: "supervision:" + (id ?? "index") },
    };
  }

  async invoke(name: string, input: Record<string, unknown>, turn: Turn): Promise<{ out: string; step?: string; material?: ToolMaterial }> {
    const p = this.ports;
    const now = p.now();
    const current = (s: Supervision) => s.agent && s.expiresAt > p.now() && s.grantVersion !== undefined &&
      s.grantVersion === turn.versions.get(s.agent) && p.supervisions().includes(s);
    if (name === "list_supervisions") return this.inspect(input, turn);
    if (name === "stop_supervision") {
      const s = p.supervisions().find(s => s.id === input.id);
      if (!s || !current(s) || (turn.supervision && turn.supervision !== s) || p.unresolvedSupervisionAction(s.id))
        throw new Error("只能结束当前授权内且没有未决操作的托管。");
      if (turn.supervision) {
        turn.recordSupervisionReview?.(input.review);
        const check = s.checks?.at(-1);
        if (check?.outcome !== "running" || !check.assessment)
          throw new Error("请先核对受托会话并说明停止理由。");
      }
      if (!p.stopSupervision(s.id)) throw new Error("未找到托管。");
      turn.supervisionRef = { id: s.id, agent: s.agent, session: s.session };
      return { out: "已停止托管。", step: "停止托管" };
    }

    const a = p.turnAgent(input.agent, turn);
    const grantVersion = p.permissions.require(a, "follow", turn.versions.get(a.key));
    p.permissions.require(a, "background", grantVersion);
    p.permissions.require(a, "read", grantVersion);
    p.permissions.require(a, "notify", grantVersion);
    const assignment = projectFor(turn.projectScope!.links, a);
    const scope = clip(assignment ? projectName(assignment) : a.title || "原会话", 120);
    if (name === "start_supervision") {
      const { goal, acceptance, confirm_before, report_when } = input;
      if (typeof goal !== "string" || !goal.trim() || goal.length > 1200 ||
          typeof acceptance !== "string" || !acceptance.trim() || acceptance.length > 500 ||
          (report_when !== undefined && (typeof report_when !== "string" || report_when.length > 160)) ||
          (confirm_before !== undefined && (typeof confirm_before !== "string" || confirm_before.length > 500)))
        throw new Error("请明确托管目标和验收条件。");
      if ([goal, acceptance, confirm_before ?? "", report_when ?? "", scope].some(isCredential)) throw new Error("托管资料不可包含凭据。");
      const prior = p.supervisions().find(s => s.agent === a.key && current(s) && (!s.session || s.session === a.sessionKey));
      if (prior?.pendingReceipt || prior?.grants?.release)
        throw new Error("这份托管仍有独立授权或未决回执，暂不能替换。");
      const confirmBefore = confirm_before ?? prior?.handoff?.confirmBefore;
      const reportWhen = report_when?.trim() ?? prior?.handoff?.reportWhen;
      const sup: Supervision = {
        id: newId("sup"), goal, agent: a.key, session: a.sessionKey, assignment, scope, grantVersion,
        handoff: { acceptance, confirmBefore, reportWhen },
        createdAt: now, expiresAt: prior && input.hours === undefined ? prior.expiresAt :
          now + positive(input.hours, 12, 48) * 3600000,
        checkEveryMs: positive(input.check_minutes, prior ? prior.checkEveryMs / 60000 : 10, 60) * 60000,
        turns: 0, maxTurns: positive(input.max_turns, prior ? Math.max(1, prior.maxTurns - prior.turns) : 100, 100),
      };
      const due = pollsDue(sup, sup.expiresAt);
      const scheduled = Math.min(due.count, sup.maxTurns);
      const plan = "每 " + sup.checkEveryMs / 60000 + " 分钟一次，预计 " + scheduled +
        " 次定时巡查，截止时刻不再巡查。含额外唤醒最多 " + sup.maxTurns + " 轮。";
      const summary = [prior ? "更新托管 " + scope + "，确认后替换原交接" : "托管 " + scope, goal, "验收条件 " + acceptance, confirmBefore, reportWhen && "交班安排 " + reportWhen,
        (prior ? "截止 " : "从确认起算，预计截止 ") + fmtTime(sup.expiresAt) + "。" + plan + "代发逐次确认。"].filter(Boolean).join("\n");
      const act = p.propose({ kind: "supervise", agent: a.key, summary, supervisionDraft: sup,
        replacesSupervisionId: prior?.id, grantVersion }).action!;
      turn.actions.push({ kind: act.kind, state: act.state });
      const range = scheduled ? "预计首次 " + fmtTime(due.first) + "，末次 " +
        fmtTime(due.first + (scheduled - 1) * sup.checkEveryMs) + "。" : "";
      return { out: "已准备托管交接卡，请核对后确认。" + plan + range, step: "准备托管" };
    }
    const sup = turn.supervision;
    const text = input.text;
    if (name !== "follow_up_agent" || !sup || sup.agent !== a.key || !current(sup) ||
      !a.originalWindow || a.canSend === false || !turn.sources?.some(s => s.agent === a.key) ||
      typeof text !== "string" || !text.trim() || text.length > 4000)
      throw new Error("跟进须先核对受托原会话。");
    const page = await p.ask(a.deviceId, "session.events", { agent: a.key, limit: 60 });
    turn.signal?.throwIfAborted();
    turn.recipients!.get(a.key)!();
    const { reply } = latestAgentTurn(page.events);
    if (!validPage(a, a, page) || !current(sup) || page.canSend === false || page.pendingQuestions?.length ||
      !reply || reply.truncated || !currentReply(a, page, reply.turnId) || reply.id !== conversationHead(page.events) ||
      page.events.filter(e => e.id === reply.id).length !== 1 || p.unresolvedSupervisionAction(sup.id) ||
      !turn.sources.some(s => s.agent === a.key && s.session === a.sessionKey && s.event === reply.id && s.at === reply.ts))
      throw new Error("原会话变化或有未完成的操作。");
    turn.recordSupervisionReview?.(input.review);
    const act = p.propose({
      kind: "send", text, agent: a.key, device: a.deviceId, agentTitle: scope, grantVersion,
      supervisionId: sup.id, supervisionTarget: supervisionTarget(a), summary: "跟进 " + scope,
      after: conversationHead(page.events),
    }).action!;
    turn.actions.push({ kind: act.kind, state: act.state });
    return { out: "跟进草稿待本人确认，尚未发送。", step: "准备跟进" };
  }
}
