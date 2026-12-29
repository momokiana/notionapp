import type { ProjectMembership } from "./project-directory.ts";
import type { AgentStatus } from "./index.ts";

const rank = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 4 };
export const projectStatus: Record<AgentStatus, string> = {
  blocked: "等待输入", working: "进行中", done: "本轮结束", idle: "空闲", unknown: "待核对",
};

function compare(a: ProjectMembership, b: ProjectMembership) {
  return rank[a.status] - rank[b.status] || b.updatedAt - a.updatedAt || a.agent.localeCompare(b.agent);
}

/** Use the same identities and order in project pickers and both activity views.
 * A display name can collide across hosts, runtimes or a user-defined assignment. */
export function projectGroups(rows: readonly ProjectMembership[]) {
  const groups = new Map<string, ProjectMembership[]>();
  for (const row of rows) {
    if (!groups.has(row.id)) groups.set(row.id, []);
    groups.get(row.id)!.push(row);
  }
  const labels = new Map<string, number>();
  const names = new Map<string, number>();
  for (const members of groups.values()) {
    members.sort(compare);
    const name = members[0]!.project;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  // Keep disambiguating numbers stable when activity order changes.
  return [...groups.keys()].sort().map(id => {
    const members = groups.get(id)!;
    const first = members[0]!;
    const manual = first.source === "manual";
    const origin = manual ? "手动分工" : first.harness;
    const label = names.get(first.project) === 1 ? first.project : first.project + " · " + origin;
    const count = (labels.get(label) ?? 0) + 1;
    labels.set(label, count);
    const blocked = members.filter(m => m.status === "blocked").length;
    const active = members.filter(m => m.status === "working").length;
    const summary = [members.length + " 个会话", blocked && blocked + " 个等待输入", active && active + " 个进行中"]
      .filter(Boolean).join(" · ");
    return { id, title: count === 1 ? label : label + " (" + count + ")", members, summary, manual };
  }).sort((a, b) => compare(a.members[0]!, b.members[0]!));
}
