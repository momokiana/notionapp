import { type Agent, type Device } from "@xiaoaixiaoai/protocol";
import { clip, normName, oneLine } from "./speech.ts";

export const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  dsh: "DSH",
  antigravity: "Antigravity（反重力）",
  omp: "omp",
  opencode: "OpenCode",
  gemini: "Gemini",
};

export function titleOf(a: Agent): string {
  const t = (a.title || a.preview || "").trim();
  if (t) return clip(oneLine(t), 40);
  const folder = a.cwd?.split(/[\\/]/).filter(Boolean).pop();
  return folder ? `${a.harness} @ ${folder}` : `${a.harness} ${a.localId}`;
}

export function spaceOf(a: Agent): string | undefined {
  return a.where?.split(" / ")[0]?.trim() || undefined;
}

/**
 * A short name for every agent that is not a plain shell (4.4): the name given
 * in herdr, else its space when it is alone there, else space and tab, else
 * the start of its title, else folder and program. The first one no other agent
 * could be called wins; when every one is shared, the computer is added.
 */
export function handlesFor(agents: readonly Agent[], deviceName: (id: string) => string): Map<string, string> {
  const real = agents.filter((a) => !a.isShell);
  const perSpace = new Map<string, number>();
  for (const a of real) {
    const space = spaceOf(a);
    if (space) perSpace.set(`${a.deviceId}\u0000${space}`, (perSpace.get(`${a.deviceId}\u0000${space}`) ?? 0) + 1);
  }
  const candidates = new Map<string, string[]>();
  for (const a of real) {
    const list: string[] = [];
    if (a.name?.trim()) list.push(oneLine(a.name));
    const space = spaceOf(a);
    const tab = a.where?.split(" / ").slice(1).join(" / ").trim();
    if (space && perSpace.get(`${a.deviceId}\u0000${space}`) === 1) list.push(space);
    // A tab that still has its number for a name says nothing to the ear.
    if (space && tab && !/^\d+$/.test(tab)) list.push(`${space} ${tab}`);
    const title = oneLine(a.title || a.preview || "");
    if (title) list.push(Array.from(title).slice(0, 8).join(""));
    const folder = a.cwd?.split(/[\\/]/).filter(Boolean).pop();
    const program = HARNESS_NAMES[a.harness] ?? a.harness;
    list.push(folder ? `${folder} 的 ${program}` : `${program} ${a.localId}`);
    candidates.set(a.key, [...new Set(list)]);
  }
  const count = new Map<string, number>();
  for (const list of candidates.values()) for (const c of new Set(list.map(normName))) count.set(c, (count.get(c) ?? 0) + 1);
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const a of real) {
    const list = candidates.get(a.key)!;
    let handle = list.find((c) => count.get(normName(c)) === 1 && !taken.has(normName(c)));
    if (!handle) {
      handle = `${list[0]}（${deviceName(a.deviceId)}）`;
      if (taken.has(normName(handle))) handle = `${list[0]}（${deviceName(a.deviceId)} ${a.localId}）`;
    }
    taken.add(normName(handle));
    out.set(a.key, handle);
  }
  return out;
}

/** Names are unique across the entire snapshot, even when only a filtered subset is shown. */
export function agentDirectory(agents: readonly Agent[], devices: readonly Device[]) {
  const deviceNames = new Map(devices.map((d) => [d.id, d.name]));
  const deviceName = (id: string) => deviceNames.get(id) ?? "未知电脑";
  const handles = handlesFor(agents, deviceName);
  const handleOf = (a: Agent) => handles.get(a.key) ?? titleOf(a);
  return { deviceName, handleOf };
}

export type AgentDirectory = ReturnType<typeof agentDirectory>;
