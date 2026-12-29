import { createHash } from "node:crypto";
import { sameProjectTarget, type Agent, type ProjectLink } from "@xiaoaixiaoai/protocol";
import { projectDirectory, type ProjectMembership } from "../../../../packages/protocol/src/project-directory.ts";
import { projectGroups } from "../../../../packages/protocol/src/project-groups.ts";
import { namedProject } from "./project-bindings.ts";
import { ChoiceRequired } from "./tool-choice.ts";

/** A read-side projection of one authorized scope. Never pass its groups to
 * scopedAgent, the grant store or a dispatch tool. */
export class ProjectCatalog {
  private readonly rows = new Map<string, ProjectMembership & { projectRef: string; projectLabel?: string }>();
  private readonly links: readonly ProjectLink[];

  constructor(agents: readonly Agent[], links: readonly ProjectLink[]) {
    this.links = links.filter(l => agents.some(a => sameProjectTarget(l, a)));
    for (const group of projectGroups(projectDirectory(agents, this.links))) {
      // Keep full workspace paths out of model prompts. Equal titles on
      // different workspaces still have distinct, stable references.
      const projectRef = "project_" + createHash("sha256").update(group.id).digest("hex").slice(0, 24);
      for (const row of group.members) {
        const projectLabel = group.title === row.project ? undefined : group.title;
        this.rows.set(row.agent, { ...row, projectRef, projectLabel });
      }
    }
  }

  private member(a: Agent) {
    const row = this.rows.get(a.key);
    return row && sameProjectTarget(row, a) ? row : undefined;
  }

  fields(a: Agent) {
    const row = this.member(a);
    return row && { project: row.project, projectSource: row.source, projectRef: row.projectRef,
      projectLabel: row.projectLabel, role: row.role };
  }

  label(a: Agent) {
    const row = this.member(a);
    const title = a.title || "未命名会话";
    if (!row) return title;
    return (row.projectLabel ?? row.project) + " · " + (row.role || title);
  }

  select(agents: Agent[], ref: string | undefined) {
    if (ref === undefined) return agents;
    const exact = agents.filter(a => a.key === ref);
    if (exact.length) return exact;
    const selected = agents.filter(a => this.member(a)?.projectRef === ref);
    if (selected.length) return selected;
    const links = namedProject(this.links, ref);
    if (links.length) return agents.filter(a => links.some(l => sameProjectTarget(l, a)));
    const matches = agents.filter(a => this.member(a)?.project === ref);
    const refs = new Set(matches.map(a => this.member(a)!.projectRef));
    if (refs.size > 1) throw new ChoiceRequired("找到了多个同名项目。", {
      code: "ambiguous_project", projectRefs: [...refs],
      instruction: "同名项目分属不同工作区，请按本轮目录的 projectRef 或完整会话 key 核对，无法区分时请本人选择。",
    });
    return matches;
  }
}
