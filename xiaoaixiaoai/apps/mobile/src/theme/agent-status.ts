import { observationLabel, type Agent, type AgentStatus } from "@xiaoaixiaoai/protocol";

export const statusLabel: Record<AgentStatus, string> = {
  blocked: "需要你",
  working: "工作中",
  done: "本轮结束",
  idle: "空闲",
  unknown: "未知",
};

/** A read or unread turn can have ended without completing the user's task. */
export function agentStatusLabel(a: Pick<Agent, "status" | "errored" | "subagentsWorking" | "observation">): string {
  if (a.errored) return "出错了";
  if (a.status !== "blocked" && (a.subagentsWorking ?? 0) > 0 &&
      (a.status !== "working" || (a.observation && a.observation.phase !== "running"))) {
    return "子 agent 工作中";
  }
  if (a.status === "unknown" && a.observation?.phase !== "unknown") return statusLabel.unknown;
  return a.observation ? observationLabel(a.observation) : statusLabel[a.status];
}
