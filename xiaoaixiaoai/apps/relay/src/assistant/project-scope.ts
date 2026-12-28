import { sameProjectTarget, type Agent, type ProjectLink } from "@xiaoaixiaoai/protocol";
import { namedProject } from "./project-bindings.ts";

export type ProjectScope = {
  links: ProjectLink[];
  agents: Agent[];
};

export function scopedAgent(scope: ProjectScope, ref: unknown): Agent {
  if (typeof ref !== "string" || !ref.trim()) throw new Error("请指明这个项目的分工。");
  const name = ref.trim();
  const exact = scope.agents.find((a) => a.key === name);
  if (exact) return exact;
  const links = namedProject(scope.links, name);
  const hits = scope.agents.filter((a) => links.some((l) => sameProjectTarget(l, a)));
  if (hits.length !== 1 || links.length !== 1) throw new Error("请在本次指定的项目里选定一个分工。");
  return hits[0]!;
}
