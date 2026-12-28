import type {
  ProjectLink,
  Agent,
  AssistantAction,
  AssistantItem,
  AssistantReplyDraft,
  RpcResult,
} from "@xiaoaixiaoai/protocol";
import { sameOrigin } from "./affairs.ts";
import { projectFor, projectName, sameConversation, validPage } from "./projects.ts";
import { titleOf, type AgentDirectory } from "./agent-directory.ts";
import { draftReply, replyContext, replyTarget } from "./reply-draft.ts";
import type { DraftInstruction } from "./draft-instruction.ts";
import { checkBody, draftAnchor } from "./draft-controls.ts";
import type { Permissions } from "./permissions.ts";
import type { Llm } from "./llm.ts";
import { clip } from "./speech.ts";
import type { AssistantHost } from "./assistant-ports.ts";
import type { ActionCards } from "./action-cards.ts";
import type { DraftMaterial } from "./conversation-context.ts";
import type { Terms } from "./recipient-routing.ts";
import { conversationHead } from "@xiaoaixiaoai/protocol";

interface Ports {
  permissions: Permissions;
  llm: () => Llm | undefined;
  items: () => readonly AssistantItem[];
  closed: () => boolean;
  projects: () => readonly ProjectLink[];
  agentByKey: (key: string) => Agent | undefined;
  ask: AssistantHost["call"];
  recipientCheck: (a: Agent) => () => void;
  propose: ActionCards["propose"];
  deviceName: (key: string) => string;
  directory: () => AgentDirectory;
  findAction: (id: unknown) => AssistantItem;
}

export class ReplyWriter {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  private checkOwner(owner: string) {
    if (!this.ports.permissions.owner(owner)) throw new Error("配对已变化，请重新核实身份。");
  }

  async readReply(agent: Agent, replyId: string, sent?: AssistantAction) {
    const version = this.ports.permissions.require(agent, "read");
    const page = await this.ports.ask(agent.deviceId, "session.events", { agent: agent.key, limit: 60 }, 10_000);
    if (this.ports.closed() || !validPage(agent, this.ports.agentByKey(agent.key), page))
      throw new Error("原会话已变化，请重新核对。");
    this.ports.permissions.require(agent, "read", version);
    return { context: replyContext(page, agent.sessionKey!, replyId, sent), anchor: draftAnchor(page) };
  }

  /** Only a stored notice or completed send can identify a recipient. Never resolve a name here. */
  async prepareReply({ itemId, replyId, instruction }: AssistantReplyDraft, token: symbol, owner: string): Promise<AssistantItem> {
    this.checkOwner(owner);
    checkBody(instruction, 2000);
    const llm = this.ports.llm();
    if (!llm) throw new Error("Astra 暂时不可用，请直接编辑正文。");
    const source = this.ports.items().find((i) => i.id === itemId);
    const sent = source?.action;
    const key = source?.notice?.agent ?? (sent?.kind === "send" && sent.state === "done" ? sent.agent : undefined);
    if (!source || !key || !source.agentSessionKey) throw new Error("这条消息没有可核对的原会话。");
    const target = () => {
      this.checkOwner(owner);
      if (this.ports.closed() || !this.ports.items().includes(source)) throw new Error("原消息已失效，请重新查看。");
      const existing = this.ports
        .items()
        .find(
          (i) =>
            i.action?.agent === key &&
            i.agentSessionKey === source.agentSessionKey &&
            i.action.replyToEventId === replyId &&
            ["pending", "running", "queued", "unknown", "done"].includes(i.action.state),
        );
      if (existing && this.ports.findAction(existing.action!.id).action?.state !== "expired") {
        throw new Error("这条原话已经有回复，请先查看原卡片。");
      }
      return replyTarget(this.ports.agentByKey(key), source.agentSessionKey);
    };
    const recipient = target();
    const grantVersion = this.ports.permissions.require(recipient, "read");
    const check = this.ports.recipientCheck(recipient);
    if (sent?.origin && !sameOrigin(sent.origin, recipient)) throw new Error("原会话或工作目录已变化，请重新核对。");
    const { context, anchor } = await this.readReply(recipient, replyId, sent);
    check();
    this.checkOwner(owner);
    this.ports.permissions.require(recipient, "read", grantVersion);
    if (llm !== this.ports.llm()) throw new Error("模型已经变化，请重新拟稿。");
    const text = await draftReply(llm, context, { instruction });
    const agent = target();
    this.ports.permissions.require(agent, "read", grantVersion);
    if (llm !== this.ports.llm()) throw new Error("模型已经变化，请重新拟稿。");
    check();
    if (!sameConversation(recipient, agent)) throw new Error("拟稿期间会话已变化。");
    const directory = this.ports.directory();
    return this.ports.propose(
      {
        kind: "send",
        agent: agent.key,
        agentName: directory.handleOf(agent),
        agentTitle: titleOf(agent),
        device: agent.deviceId,
        deviceName: directory.deviceName(agent.deviceId),
        text,
        said: instruction,
        replyToEventId: replyId,
        grantVersion,
        summary: `给「${titleOf(agent)}」拟回复：${clip(text, 80)}`,
      },
      "pending",
      token,
      { anchor },
    );
  }
  async compose(key: string, session: string, replyId: string, instruction: string, token: symbol, owner: string) {
    this.checkOwner(owner);
    const agent = this.ports.agentByKey(key);
    if (
      !agent ||
      agent.isShell ||
      !session ||
      agent.sessionKey !== session ||
      !replyId ||
      typeof instruction !== "string" ||
      !instruction.trim() ||
      instruction.length > 2000
    )
      throw new Error("请核对原话和拟稿要求。");
    checkBody(instruction, 2000);
    const llm = this.ports.llm();
    if (!llm) throw new Error("Astra 暂时不可用，请直接编辑正文。");
    const grantVersion = this.ports.permissions.require(agent, "read");
    const recipient = this.ports.recipientCheck(agent);
    const check = () => {
      this.checkOwner(owner);
      recipient();
    };
    const page = await this.ports.ask(agent.deviceId, "session.events", { agent: key, limit: 60 });
    if (this.ports.closed() || !validPage(agent, this.ports.agentByKey(key), page))
      throw new Error("原会话已变化，请重新核对。");
    check();
    if (llm !== this.ports.llm()) throw new Error("模型已经变化，请重新拟稿。");
    return this.composeFromPage(agent, page, replyId, { instruction }, check, grantVersion, token);
  }

  async composeFromPage(
    agent: Agent,
    page: RpcResult<"session.events">,
    replyId: string | undefined,
    instruction: DraftInstruction,
    check: () => void,
    grantVersion: number,
    source: AssistantItem | symbol,
    report?: Terms,
    material?: DraftMaterial,
  ) {
    const llm = this.ports.llm();
    if (!llm) throw new Error("Astra 暂时不可用，请直接编辑正文。");
    const { key, sessionKey: session } = agent;
    if (!session) throw new Error("请重新核对原会话。");
    this.ports.permissions.require(agent, "read", grantVersion);
    // A new conversation can take a proposal based on an explicit suggestion.
    // An incomplete or missing reply to an existing request cannot.
    if (!replyId && (!material || page.more || conversationHead(page.events) !== null || page.pendingQuestions?.length))
      throw new Error("还没有完整的回信，没能拟稿。");
    const context = replyId ? replyContext({ ...page, canSend: true }, session, replyId) : undefined;
    const anchor = draftAnchor(page);
    const text = await draftReply(llm, context, instruction, material);
    check();
    this.ports.permissions.require(agent, "read", grantVersion);
    if (llm !== this.ports.llm() || this.ports.closed() || !validPage(agent, this.ports.agentByKey(key), page))
      throw new Error("模型或会话已变化。");
    const link = projectFor(this.ports.projects(), agent);
    const title = link ? projectName(link) : titleOf(agent);
    return this.ports.propose(
      {
        kind: "send",
        agent: key,
        device: agent.deviceId,
        agentTitle: title,
        deviceName: this.ports.deviceName(agent.deviceId),
        text,
        ...(replyId ? { replyToEventId: replyId } : { after: null }),
        grantVersion,
        ...report,
        watch: !!(report?.dueAt || report?.onCompletion),
        summary: replyId ? `拟回复「${title}」` : `拟发给「${title}」`,
      },
      "pending",
      source,
      { anchor, reference: material?.reference },
    );
  }
}
