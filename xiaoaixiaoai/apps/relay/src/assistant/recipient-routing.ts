import {
  conversationHead,
  latestAgentTurn,
  type Affair,
  type Agent,
  type AssistantAction,
  type AssistantItem,
  type ProjectLink,
} from "@xiaoaixiaoai/protocol";
import { active, followsTarget } from "./affairs.ts";
import { projectFor, projectName, projectTargets, sameConversation, validPage, type ProjectView } from "./projects.ts";
import { titleOf } from "./agent-directory.ts";
import type { AssistantHost } from "./assistant-ports.ts";
import type { ActionCards } from "./action-cards.ts";
import { draftAnchor } from "./draft-controls.ts";
import { referencedOutput } from "./image-scope.ts";
import { draftInstruction } from "./draft-instruction.ts";
import type { DraftTargets } from "./draft-targets.ts";
import { materialQuote } from "./tool-material.ts";
import { fmtTime } from "./assistant-format.ts";
import type { Agenda } from "./agenda.ts";
import type { ReplyWriter } from "./reply-writer.ts";
import type { Permissions } from "./permissions.ts";
import type { WorkOrder } from "./personal-proposal.ts";
import type { DraftMaterial } from "./conversation-context.ts";
import type { CompletionGoal } from "./personal-schedule.ts";

interface Ports {
  now: () => number;
  closed: () => boolean;
  projects: () => readonly ProjectLink[];
  affairs: () => readonly Affair[];
  agentByKey: (key: string) => Agent | undefined;
  recipientCheck: (a: Agent) => () => void;
  projectView: () => ProjectView;
  permissions: Permissions;
  change: Agenda["change"];
  ask: AssistantHost["call"];
  propose: ActionCards["propose"];
  composeFromPage: ReplyWriter["composeFromPage"];
  handleOf: (a: Agent) => string;
  deviceName: (key: string) => string;
}

export type Terms = Pick<AssistantAction, "dueAt" | "onlyIfNoReply" | "onlyIfPending" | "onCompletion"> &
  { completionGoal?: CompletionGoal };

export function reportLabel(terms: Terms) {
  if (terms.onCompletion) return "有明确完成结果时通知你";
  if (!terms.dueAt) return "";
  return fmtTime(terms.dueAt) + (terms.onlyIfNoReply ? " 没回信才告诉你" :
    terms.onlyIfPending ? " 还没有结论才告诉你" : " 向你汇报");
}

/** Echo the newly committed owner excerpt at the point of change. Never
 * put it in the outbound body or copy older conditions into a fresh turn. */
export function reportReceipt(terms: Terms) {
  const conditions = terms.completionGoal?.conditions;
  const current = conditions?.at(-1);
  if (!terms.onCompletion || !conditions || !current) return reportLabel(terms);
  return (conditions.length > 1 ? "新增完成通知条件" : "完成通知条件为") + materialQuote(current.text, 4000);
}

export class RecipientRouting {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  /** Resolve once, then keep the exact original and grant for retries.
   * Never read any of the candidates to resolve a naming collision. */
  private recipient(ref: string) {
    const view = this.ports.projectView();
    const bound = projectTargets(view, ref);
    if (bound.stale) throw new Error("有已关联的会话离线或目录已变化，请先核对项目分工。");
    const pool = bound.matches.length ? bound.matches : view.agents().filter(a =>
      !a.isShell && a.sessionKey &&
      [a.key, a.title, a.name, a.where, a.cwd?.split(/[\\/]/).pop(), this.ports.handleOf(a)].includes(ref)
    );
    if (pool.length !== 1) throw new Error("没有唯一匹配的会话，请指定准确的项目和分工。");
    return pool[0]!;
  }

  prepare(work: WorkOrder, terms: Terms, versions: ReadonlyMap<string, number>, targets: DraftTargets, material?: DraftMaterial) {
    const { ref, message, instruction } = work;
    const { permissions } = this.ports;
    const agent = { ...this.recipient(ref) };
    const grantVersion = permissions.require(agent, "read", versions.get(agent.key));
    const attachment = work.attachment;
    if (attachment && (!message || !attachment.source || attachment.source.agent !== agent.key ||
      attachment.source.session !== agent.sessionKey || attachment.source.version !== grantVersion))
      throw new Error("所选图只能在它的原会话里引用。请核对原图与收件人。");
    const recipient = this.ports.recipientCheck(agent);
    const observe = !message && !instruction;
    const checkDrafts = observe ? undefined : targets.select(agent.key, work);
    const check = () => {
      recipient();
      if (material && !material.current()) throw new Error("引用资料已变化，请重新核对。");
      if (this.ports.closed() || !sameConversation(agent, this.recipient(ref)))
        throw new Error("收件人或会话已经变化，请重新核对。");
      permissions.require(agent, "read", grantVersion);
      checkDrafts?.();
      if (terms.dueAt || terms.onCompletion || observe) {
        permissions.require(agent, "follow", grantVersion);
        permissions.require(agent, "background", grantVersion);
        if (terms.dueAt || terms.onCompletion) permissions.require(agent, "notify", grantVersion);
      }
      if (terms.dueAt && terms.dueAt <= this.ports.now()) throw new Error("汇报时间已过，请重新核对。");
      if (observe && this.ports.affairs().some(f => active(f) && followsTarget(f, agent)))
        throw new Error("已有跟进，请改已有约定。");
    };
    check();
    const link = projectFor(this.ports.projects(), agent);
    const title = link ? projectName(link) : titleOf(agent);
    return { agent, grantVersion, title, check, message, terms, material, attachment,
      instruction: instruction ? draftInstruction(instruction, work.resume) : undefined };
  }

  async apply(
    work: ReturnType<RecipientRouting["prepare"]>,
    question: AssistantItem,
    presentation: Pick<AssistantItem, "draftNote"> | undefined,
    checkTurn: () => void,
    onDraft: (id: string) => void,
  ) {
    const { agent, message, instruction, grantVersion, title, terms } = work;
    const check = () => {
      checkTurn();
      work.check();
    };
    check();
    const report = reportReceipt(terms);
    if (!message && !instruction) {
      const { completionGoal, ...schedule } = terms;
      await this.ports.change({
        op: "create", kind: "follow", agent: agent.key, session: agent.sessionKey,
        text: "观察原会话，等明确结论或需要决定的问题", ...schedule,
      }, { checkTurn: check, completionGoal });
      return "已跟进「" + title + "」的原会话，没有发消息。" + (report ? report + "。" : "");
    }
    const page = await this.ports.ask(agent.deviceId, "session.events", { agent: agent.key, limit: 60 });
    check();
    if (!validPage(agent, this.ports.agentByKey(agent.key), page)) throw new Error("原会话已变化，请重新选择。");
    let reference = "";
    const image = work.attachment;
    if (image?.source) {
      const file = referencedOutput(page.events, image.source);
      if (!file || file.name !== image.name || file.mime !== image.mime || file.bytes !== image.bytes)
        throw new Error("原图已变化或不在当前可验证的会话范围里，未拟稿。");
      reference = "\n\n[引用本会话生成的第" + file.position + "张图片，文件名 " + JSON.stringify(image.name) + "]";
      if (message!.length + reference.length > 4000) throw new Error("含图片引用的委托过长，请缩短。");
    }
    const anchor = draftAnchor(page, image?.source);
    if (image && !anchor) throw new Error("无法核对原图与当前会话，未拟稿。");
    const { reply } = latestAgentTurn(page.events);
    const original = reply && !reply.partial && !reply.truncated ? reply : undefined;
    let card: AssistantItem;
    if (instruction) {
      if (!original && (!work.material || reply)) throw new Error("还没有完整的回信，没能拟稿。");
      card = await this.ports.composeFromPage(agent, page, original?.id, instruction, check, grantVersion, question, terms, work.material);
    } else {
      card = this.ports.propose({
        kind: "send",
        device: agent.deviceId,
        deviceName: this.ports.deviceName(agent.deviceId),
        agent: agent.key,
        agentTitle: title,
        text: reference ? message + reference : message,
        after: conversationHead(page.events),
        grantVersion,
        ...terms,
        watch: !!terms.dueAt || terms.onCompletion,
        summary: `传给「${title}」`,
      }, "pending", question, { anchor, image: image?.source });
    }
    onDraft(card.id);
    if (!this.ports.permissions.check(agent, "read", grantVersion))
      return "草稿已生成，但原会话已变化，不能发送。";
    const prompt = [
      "给" + materialQuote(title, 80) + (agent.originalWindow ? "拟好了，确认后才发。" : "的草稿已备好。原窗口还没核验，草稿可以复制，没发。"),
      report && "确认发送后，" + report + "。",
    ].filter(Boolean).join("\n");
    if (presentation && !terms.completionGoal) presentation.draftNote = { card: card.id, promptLength: prompt.length };
    // The earlier message anchors composition and later confirmation.
    // Quoting it is a separate decision via review_projects.
    return prompt;
  }
}
