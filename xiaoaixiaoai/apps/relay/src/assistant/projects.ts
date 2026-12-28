import { sameProjectTarget, type Agent, type ProjectLink } from "@xiaoaixiaoai/protocol";
import { titleOf } from "./agent-directory.ts";
import { namedProject, type ProjectCommand, type ProjectView } from "./project-bindings.ts";

// The existing project API also serves callers that need only a query or a schedule.
export * from "./project-bindings.ts";
export { briefingDue, setBriefTime } from "./daily-briefing.ts";

function field(value: unknown, max: number, required = true): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    /[\uD800-\uDFFF]/u.test(value) ||
    /[\p{Cc}\p{Cf}]/u.test(value) ||
    (required && !value.trim())
  )
    throw new Error("请检查项目名、分工和目标，使用简短的单行文字。");
  return value.trim();
}

/** Updating a name or role never rebinds a different live session. */
export function editProjects(
  projects: readonly ProjectLink[],
  command: ProjectCommand,
  agent: Agent | undefined,
  now: number,
): ProjectLink[] {
  const old = projects.find((x) => x.agent === command.agent && x.session === command.session);
  if (old?.updatedAt !== command.previous || (!old && command.op === "unbind"))
    throw new Error("分工已经变化，请刷新再修改。");
  const rest = projects.filter((x) => x !== old);
  if (command.op === "unbind") return rest;
  if (
    !agent ||
    !agent.sessionKey ||
    agent.isShell ||
    agent.key !== command.agent ||
    agent.sessionKey !== command.session ||
    (old && !sameProjectTarget(old, agent))
  )
    throw new Error("原会话或工作目录已变化，请核对后重新关联。");
  if (rest.length >= 100) throw new Error("已关联一百个会话。请先移除不再跟进的分工。");
  return [
    ...rest,
    {
      device: agent.deviceId,
      agent: agent.key,
      session: agent.sessionKey,
      harness: agent.harness,
      title: titleOf(agent),
      cwd: agent.cwd,
      where: agent.where,
      project: field(command.project, 48),
      role: field(command.role, 40),
      goal: field(command.goal, 180, false),
      updatedAt: Math.max(now, (old?.updatedAt ?? 0) + 1),
    },
  ];
}

/** Human-entered labels point at exact keys. A stale label never silently falls back to a similar directory name. */
export function projectTargets(view: ProjectView, ref: string): { matches: Agent[]; stale: boolean } {
  const agents = view.agents().filter((a) => !a.isShell && a.sessionKey);
  const links = namedProject(view.links(), ref);
  const matches = agents.filter((a) => links.some((l) => sameProjectTarget(l, a)));
  return { matches, stale: matches.length < links.length };
}
