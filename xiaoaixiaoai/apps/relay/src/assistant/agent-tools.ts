import { renderEvents, paginateText, READ_PAGE_DEFAULT_CHARS } from "./session-transcript.ts";
import { effectiveAgentStatus, latestAgentTurn, observationLabel, sameRuntimeObservation,
  isCurrentObservation, sanitizeRuntimeObservation, type Agent } from "@xiaoaixiaoai/protocol";
import { currentReply, projectFor, projectName, sameConversation, sourceFor, validPage } from "./project-bindings.ts";
import type { AssistantHost, Turn } from "./assistant-ports.ts";
import { fmtClock, STATUS_ZH } from "./assistant-format.ts";
import { isCredential } from "./memory.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";

const WAKE_READ_CONV_CHARS = 14_000;
interface Ports {
  agentByKey: (key: string) => Agent | undefined;
  now: () => number;
  turnAgent: (ref: unknown, turn: Turn) => Agent;
  ask: AssistantHost["call"];
}

export class AgentTools {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  private snapshot(a: Agent, turn: Turn) {
    turn.recipients!.get(a.key)!();
    const live = this.ports.agentByKey(a.key);
    if (!live || !sameConversation(a, live)) throw new Error("原会话已变化，请重新核对。");
    return { ...live };
  }

  async invoke(name: string, input: Record<string, unknown>, turn: Turn): Promise<{ out: string; step?: string; material?: ToolMaterial }> {
    switch (name) {
      case "list_agents": {
        const scope = turn.projectScope!;
        const list = [];
        const rows = [];
        for (const target of scope.agents) {
          const a = this.snapshot(target, turn);
          const link = projectFor(scope.links, a);
          const label = link ? projectName(link) : a.title || "未命名会话";
          const status = effectiveAgentStatus(a);
          list.push({ key: a.key, title: a.title, status, observation: a.observation, canSend: a.canSend,
            project: link?.project, role: link?.role });
          const description = a.observation && !a.subagentsWorking ? observationLabel(a.observation) :
            status === "blocked" && a.errored ? "遇到错误" : STATUS_ZH[status] ?? "未知";
          rows.push({
            text: "会话目录中，" + materialQuote(label, 120) + "的会话状态为“" + description + "”。",
            current: () => {
              const live = this.snapshot(a, turn);
              return live.title === a.title && effectiveAgentStatus(live) === status && live.errored === a.errored &&
                sameRuntimeObservation(a.observation, live.observation);
            },
          });
        }
        if (!rows.length) rows.push({ text: "本轮会话目录里没有可读会话。", current: () => !turn.versions.size });
        return { out: JSON.stringify(list), step: "核对了会话目录", material: { rows } };
      }
      case "read_agent": {
        const a = this.snapshot(this.ports.turnAgent(input.agent, turn), turn);
        const limit = Math.min(Math.max(Number(input.limit ?? 40) || 40, 4), 80);
        const r = await this.ports.ask(a.deviceId, "session.events", { agent: a.key, limit }, 15_000);
        turn.signal?.throwIfAborted();
        const live = this.snapshot(a, turn);
        if (!validPage(a, live, r) || !sameRuntimeObservation(live.observation, a.observation))
          throw new Error("原会话已变化，请重新核对。");
        const observation = sanitizeRuntimeObservation(r.observation);
        const observed: Agent["observation"] = a.observation || r.observation
          ? observation && isCurrentObservation(a.observation, observation)
            ? observation : { source: "codexDesktop", phase: "unknown" }
          : undefined;
        const extra: string[] = [];
        if (r.pendingQuestions?.length) {
          extra.push("[待回答问题]");
          for (const pq of r.pendingQuestions) {
            for (const q of pq.questions) {
              const opts = q.options
                ?.map((o, idx) => `${idx + 1}. ${o.label}${o.description ? `（${o.description}）` : ""}`)
                .join("；");
              extra.push(`- ${q.question}${q.multiSelect ? "（可多选）" : ""}${opts ? `｜选项：${opts}` : ""}`);
            }
          }
        }
        const canSend = observed && observed.phase !== "completed" || a.canSend === false || live.canSend === false
          ? false : r.canSend ?? live.canSend;
        if (canSend === false) {
          extra.push(`[说明] ${r.readOnlyReason ?? a.readOnlyReason ?? "当前会话仅支持查看，不能直接发消息。"}`);
        }
        const transcript = renderEvents(r.events, !!observed);
        if (isCredential(transcript) || extra.some(isCredential)) throw new Error("原会话包含敏感信息，未读取内容。");
        const page = paginateText(transcript, {
          offset: input.offset,
          maxChars: input.max_chars,
          defaultPageSize:
            turn.occasion === "woken" || turn.occasion === "supervise" ? WAKE_READ_CONV_CHARS : READ_PAGE_DEFAULT_CHARS,
        });
        const link = projectFor(turn.projectScope!.links, a);
        const label = link ? projectName(link) : a.title || "未命名会话";
        const rows = [];
        if (observed && turn.question) {
          const source = sourceFor(a, label, undefined, observed.at);
          rows.push({
            text: materialQuote(label, 120) + "的原会话观测为“" + observationLabel(observed) + "”。",
            source, current: () => {
              const current = this.snapshot(a, turn);
              return current.title === a.title && (sameRuntimeObservation(current.observation, observed) ||
                sameRuntimeObservation(current.observation, a.observation));
            },
          });
        }
        if (turn.sources && turn.recipients?.has(a.key)) {
          const { reply } = latestAgentTurn(r.events);
          if (
            reply?.id?.trim() && reply.id.length <= 256 && currentReply(a, r, reply.turnId) &&
            !reply.partial &&
            !reply.truncated &&
            Number.isSafeInteger(reply.ts) && reply.ts > 0 &&
            reply.ts <= this.ports.now() &&
            reply.text.trim() && !isCredential(reply.text) && !isCredential(label) &&
            page.body.includes(reply.text.trim()) &&
            r.events.filter((e) => e.id === reply.id).length === 1
          ) {
            const source = sourceFor(a, label, reply.id, reply.ts);
            if (turn.question) {
              const text = materialQuote(label, 120) + "原会话中，对方在 " + fmtClock(reply.ts) +
                " 的回复摘录为" + materialQuote(reply.text, 800) + "。";
              rows.push({ text, source, current: () => {
                const live = this.snapshot(a, turn);
                return live.updatedAt === a.updatedAt && live.turn === a.turn && live.title === a.title &&
                  live.status === a.status && live.statusSince === a.statusSince &&
                  sameRuntimeObservation(live.observation, a.observation);
              } });
            } else {
              // A background follow-up checks this same event before preparing a draft.
              if (!turn.sources.some(s => s.agent === a.key && s.event === reply.id)) turn.sources.push(source);
              turn.noticeReplies?.set(a.key, { source, text: reply.text });
            }
          }
        }
        turn.consulted?.set(a.key, { agent: a.key, session: a.sessionKey!,
          ...(observed ? { observedThen: observed } : { statusThen: effectiveAgentStatus(live) }) });
        return {
          out: "[原会话本次读取] " + JSON.stringify({ agent: a.key, observation: observed,
            status: observed ? undefined : effectiveAgentStatus(live), canSend }) +
            `\n${label}\n最近的对话${page.note ? ` ${page.note}` : ""}：\n${page.body}${extra.length ? `\n${extra.join("\n")}` : ""}`,
          step: "读了" + materialQuote(label, 120) + "的对话",
          material: { rows, replaces: "read_agent:" + a.key },
        };
      }
      default: throw new Error("未授权的操作。");
    }
  }
}
