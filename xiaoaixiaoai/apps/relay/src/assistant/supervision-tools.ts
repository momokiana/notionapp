import { conversationHead, type Agent, type AssistantAction, type AssistantItem, type Supervision } from "@xiaoaixiaoai/protocol";
import type { AssistantHost, Turn, Proposal } from "./assistant-ports.ts";
import { supervisionTarget } from "./action-cards.ts";
import { fmtTime, newId } from "./assistant-format.ts";
import { projectFor, projectName, validPage } from "./project-bindings.ts";
import type { Permissions } from "./permissions.ts";
import type { StoredSupervision } from "./supervisions.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";

interface Ports {
  permissions: Permissions;
  now: () => number;
  propose: (a: Proposal) => AssistantItem;
  stopSupervision: (id: string) => boolean;
  supervisions: () => readonly StoredSupervision[];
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

  async invoke(name: string, input: Record<string, unknown>, turn: Turn): Promise<{ out: string; step?: string; material?: ToolMaterial }> {
    const p = this.ports;
    const now = p.now();
    const current = (s: Supervision) => s.agent && s.expiresAt > p.now() && s.grantVersion !== undefined &&
      s.grantVersion === turn.versions.get(s.agent) && p.supervisions().includes(s);
    if (name === "list_supervisions") {
      const active = p.supervisions().filter(current);
      const live = active.map(s => ({ id: s.id, agent: s.agent, goal: s.goal, expiresAt: s.expiresAt }));
      const rows = active.map(s => {
        const a = p.turnAgent(s.agent, turn);
        const link = projectFor(turn.projectScope!.links, a);
        const label = link ? projectName(link) : a.title || "未命名会话";
        const { goal, expiresAt } = s;
        return {
          text: materialQuote(label, 120) + "的托管目标是" + materialQuote(goal, 1200) + "，截止 " + fmtTime(expiresAt) + "。",
          current: () => !!current(s) && s.goal === goal && s.expiresAt === expiresAt,
        };
      });
      if (!active.length) rows.push({
        text: "本轮授权范围内没有有效的托管。", current: () => !p.supervisions().some(current),
      });
      return { out: JSON.stringify(live), step: "核对了托管", material: { rows } };
    }
    if (name === "stop_supervision") {
      const s = p.supervisions().find(s => s.id === input.id);
      if (!s || !current(s) || (turn.supervision && turn.supervision !== s) || p.unresolvedSupervisionAction(s.id))
        throw new Error("只能结束当前授权内且没有未决操作的托管。");
      if (!p.stopSupervision(s.id)) throw new Error("未找到托管。");
      return { out: "已停止托管。", step: "停止托管" };
    }

    const a = p.turnAgent(input.agent, turn);
    const grantVersion = p.permissions.require(a, "follow", turn.versions.get(a.key));
    p.permissions.require(a, "background", grantVersion);
    p.permissions.require(a, "read", grantVersion);
    p.permissions.require(a, "notify", grantVersion);
    const assignment = projectFor(turn.projectScope!.links, a);
    const scope = assignment ? projectName(assignment) : a.title || a.key;
    if (name === "start_supervision") {
      const { goal, acceptance, confirm_before } = input;
      if (typeof goal !== "string" || !goal.trim() || goal.length > 1200 ||
          typeof acceptance !== "string" || !acceptance.trim() || acceptance.length > 500 ||
          (confirm_before !== undefined && typeof confirm_before !== "string")) throw new Error("请明确托管目标和验收条件。");
      const sup: Supervision = {
        id: newId("sup"), goal, agent: a.key, assignment, scope, grantVersion,
        handoff: { acceptance, confirmBefore: confirm_before },
        createdAt: now, expiresAt: now + positive(input.hours, 12, 48) * 3600000,
        checkEveryMs: positive(input.check_minutes, 5, 60) * 60000,
        turns: 0, maxTurns: positive(input.max_turns, 24, 100),
      };
      const summary = ["托管 " + scope, goal, "验收条件 " + acceptance, confirm_before,
        "截止 " + fmtTime(sup.expiresAt) + "，每 " + sup.checkEveryMs / 60000 + " 分钟检查，最多 " + sup.maxTurns + " 轮。代发逐次确认。"].filter(Boolean).join("\n");
      const act = p.propose({ kind: "supervise", agent: a.key, summary, supervisionDraft: sup, grantVersion }).action!;
      turn.actions.push({ kind: act.kind, state: act.state });
      return { out: "已准备托管交接卡，请核对后确认。", step: "准备托管" };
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
    if (!validPage(a,a,page) || !current(sup) || page.canSend === false || page.pendingQuestions?.length ||
      p.unresolvedSupervisionAction(sup.id) || !turn.sources.some(s => s.agent === a.key && s.event === conversationHead(page.events)))
      throw new Error("原会话变化或有未完成的操作。");
    const act = p.propose({
      kind: "send", text, agent: a.key, device: a.deviceId, agentTitle: scope, grantVersion,
      supervisionId: sup.id, supervisionTarget: supervisionTarget(a), summary: "跟进 " + scope,
      after: conversationHead(page.events),
    }).action!;
    turn.actions.push({ kind: act.kind, state: act.state });
    return { out: "跟进草稿待本人确认，尚未发送。", step: "准备跟进" };
  }
}
