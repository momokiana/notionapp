import { transcriptPage, READ_PAGE_DEFAULT_CHARS } from "./session-transcript.ts";
import { effectiveAgentStatus, latestAgentTurn, observationLabel, sameRuntimeObservation,
  isCurrentObservation, sanitizeRuntimeObservation, type Agent } from "@xiaoaixiaoai/protocol";
import { currentReply, runningWindow, sameConversation, sourceFor, validPage } from "./project-bindings.ts";
import type { AssistantHost, Turn } from "./assistant-ports.ts";
import { fmtClock, STATUS_ZH } from "./assistant-format.ts";
import { isCredential } from "./memory.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";
import { currentProgress, progressRows } from "./public-progress.ts";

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
    return { ...live, observation: live.observation && { ...live.observation } };
  }

  async invoke(name: string, input: Record<string, unknown>, turn: Turn): Promise<{ out: string; step?: string; material?: ToolMaterial }> {
    switch (name) {
      case "list_agents": {
        const scope = turn.projectScope!;
        const { projects } = scope;
        const list = [];
        const rows = [];
        for (const target of scope.agents) {
          const a = this.snapshot(target, turn);
          const label = projects.label(a);
          const status = effectiveAgentStatus(a);
          list.push({ key: a.key, title: a.title, status, observation: a.observation, canSend: a.canSend,
            ...projects.fields(a) });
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
        if (input.images !== undefined && (!turn.vision || (!turn.question && input.images !== "latest")))
          throw new Error("本次无法主动查看原图。");
        if (Array.isArray(input.images) && turn.vision) {
          const batch = await turn.vision.read(a, input.images);
          turn.consulted?.set(a.key, { agent: a.key, session: a.sessionKey! });
          return { out: JSON.stringify({ agent: a.key, ...batch }), step: "核对了原图" };
        }
        if (input.images !== undefined && input.images !== "latest") throw new Error("请指定可见图片编号或 latest。");
        const limit = Math.min(Math.max(Number(input.limit ?? 40) || 40, 4), 80);
        const r = await this.ports.ask(a.deviceId, "session.events", { agent: a.key, limit }, 15_000);
        turn.signal?.throwIfAborted();
        const live = this.snapshot(a, turn);
        const now = this.ports.now();
        const observation = sanitizeRuntimeObservation(r.observation);
        const publicRows = progressRows(a, r, now, live);
        const progress = currentProgress(a, r, now, publicRows);
        const unchanged = a.turn === live.turn && sameRuntimeObservation(live.observation, a.observation);
        if (!validPage(a, live, r) || (!unchanged && !progress))
          throw new Error("原会话已变化，请重新核对。");
        const observed: Agent["observation"] = a.observation || r.observation
          ? observation && observation.at! <= now && isCurrentObservation(live.observation, observation)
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
        const page = transcriptPage(r.events.filter(e => e.kind !== "assistant_message" ||
          e.phase !== "commentary" || publicRows.has(e)),
          !!observed || turn.occasion === "supervise", {
          offset: input.offset,
          maxChars: input.max_chars,
          defaultPageSize:
            turn.occasion === "woken" || turn.occasion === "supervise" ? WAKE_READ_CONV_CHARS : READ_PAGE_DEFAULT_CHARS,
        });
        if (isCredential(page.text) || extra.some(isCredential)) throw new Error("原会话包含敏感信息，未读取内容。");
        const label = turn.projectScope!.projects.label(a);
        const rows = [];
        if (observed && turn.question) {
          const source = sourceFor(a, label, undefined, observed.at);
          rows.push({
            text: materialQuote(label, 120) + "的原会话观测为“" + observationLabel(observed) + "”。",
            source, current: () => {
              const current = this.snapshot(a, turn);
              return current.title === a.title && current.turn === a.turn &&
                (progress ? runningWindow(live, current, this.ports.now(), progress.ts) :
                  sameRuntimeObservation(current.observation, observed) || sameRuntimeObservation(current.observation, a.observation));
            },
          });
        }
        let evidence: Parameters<NonNullable<Turn["recordSupervisionRead"]>>[1];
        if (progress && page.visible.has(progress) && !isCredential(label)) {
          const source = sourceFor(a, label, progress.id, progress.ts);
          evidence = { source, kind: "progress", text: progress.text, turnId: progress.turnId };
          // A notice may cite progress, but progress must never enter
          // turn.sources, the set used for a follow-up draft.
          if (turn.occasion === "supervise") turn.noticeReplies?.set(a.key, { source, text: progress.text, progress: true });
          if (turn.question) {
            const text = materialQuote(label, 120) + "在 " + fmtClock(progress.ts) + " 的公开进度为" + materialQuote(progress.text, 800) + "。";
            rows.push({ text, source: { ...source, line: text }, current: () => {
              const current = this.snapshot(a, turn);
              return current.title === a.title && runningWindow(live, current, this.ports.now(), progress.ts);
            },
            });
          }
        }
        if (unchanged && turn.sources && turn.recipients?.has(a.key)) {
          const { reply } = latestAgentTurn(r.events);
          if (
            reply?.id?.trim() && reply.id.length <= 256 && currentReply(a, r, reply.turnId) &&
            !reply.partial &&
            !reply.truncated &&
            Number.isSafeInteger(reply.ts) && reply.ts > 0 &&
            reply.ts <= this.ports.now() &&
            reply.text.trim() && !isCredential(reply.text) && !isCredential(label) &&
            page.visible.has(reply) &&
            r.events.filter((e) => e.id === reply.id).length === 1
          ) {
            const source = sourceFor(a, label, reply.id, reply.ts);
            evidence = { source, kind: "reply", text: reply.text, turnId: reply.turnId };
            if (turn.question) {
              const text = materialQuote(label, 120) + "原会话中，对方在 " + fmtClock(reply.ts) +
                " 的回复摘录为" + materialQuote(reply.text, 800) + "。";
              rows.push({ text, source: { ...source, line: text }, current: () => {
                const live = this.snapshot(a, turn);
                return live.updatedAt === a.updatedAt && live.turn === a.turn && live.title === a.title &&
                  live.status === a.status && live.statusSince === a.statusSince &&
                  sameRuntimeObservation(live.observation, a.observation);
              } });
            } else {
              // A background follow-up checks this same event before preparing a draft.
              if (!turn.sources.some(s => s.agent === a.key && s.event === reply.id)) turn.sources.push(source);
              turn.noticeReplies?.set(a.key, { source, text: reply.text, artifacts: reply.artifacts });
            }
          }
        }
        const groups = turn.vision?.inventory(a, page.visible);
        const current = turn.noticeReplies?.get(a.key);
        const batch = current ? await turn.vision?.inspect(current)
          : turn.question && input.images === "latest" && groups?.length
            ? await turn.vision!.read(a, groups.at(-1)!.images.map(image => image.ref)) : undefined;
        turn.recordSupervisionRead?.(a, evidence);
        turn.consulted?.set(a.key, { agent: a.key, session: a.sessionKey!,
          ...(observed ? { observedThen: observed } : { statusThen: effectiveAgentStatus(live) }) });
        return {
          out: "[原会话本次读取] " + JSON.stringify({ agent: a.key, observation: observed,
            status: observed ? undefined : effectiveAgentStatus(live), canSend,
            imageGroups: groups?.length ? groups : undefined, ...batch }) +
            `\n${label}\n最近的对话${page.note ? ` ${page.note}` : ""}：\n${page.body}${extra.length ? `\n${extra.join("\n")}` : ""}`,
          step: "读了" + materialQuote(label, 120) + "的对话",
          material: { rows, replaces: "read_agent:" + a.key },
        };
      }
      default: throw new Error("未授权的操作。");
    }
  }
}
