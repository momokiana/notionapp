import { latestAgentTurn, sanitizeRuntimeObservation, type Agent, type ConvEvent, type RpcResult } from "@xiaoaixiaoai/protocol";
import { currentReply, runningWindow, validPage } from "./project-bindings.ts";
import { isCredential } from "./memory.ts";

type Page = RpcResult<"session.events">;
type Message = Extract<ConvEvent, { kind: "assistant_message" }>;

/** Keep the public steps of this turn readable even after its final answer.
 * Older steps do not become current evidence when the last event is invalid. */
export function progressRows(agent: Agent, page: Page, now: number, live = agent) {
  const observation = sanitizeRuntimeObservation(page.observation);
  const rows = new Set<Message>();
  if (!observation?.turnId || observation.at! > now || !validPage(agent, live, page) || live.turn !== agent.turn)
    return rows;
  if (observation.phase === "running") {
    if (observation.turnId !== agent.observation?.turnId || observation.startedAt !== agent.observation.startedAt ||
        !runningWindow(agent, live, now, observation.at)) return rows;
  } else if (!currentReply(agent, page, observation.turnId) || !currentReply(live, page, observation.turnId)) return rows;
  const counts = new Map<string, number>();
  for (const e of page.events) counts.set(e.id, (counts.get(e.id) ?? 0) + 1);
  for (const e of page.events) {
    if (e.kind !== "assistant_message" || e.phase !== "commentary" || e.turnId !== observation.turnId ||
        e.truncated || typeof e.id !== "string" || !e.id.trim() || e.id.length > 256 || /[\p{Cc}\p{Cf}]/u.test(e.id) ||
        !Number.isSafeInteger(e.ts) || e.ts < observation.startedAt! || e.ts > observation.at! || e.ts > now ||
        typeof e.text !== "string" || !e.text.trim() || e.text.length > 64_000 ||
        isCredential(e.text) || counts.get(e.id) !== 1) continue;
    rows.add(e);
  }
  return rows;
}

/** This is never a delivery receipt, a draft anchor or a signal that the goal was met. */
export function currentProgress(agent: Agent, page: Page, now: number, rows = progressRows(agent, page, now)) {
  if (page.observation?.phase !== "running") return;
  const { events } = latestAgentTurn(page.events);
  const e = events.findLast(event => event.kind === "assistant_message" || event.kind === "turn_start" || event.kind === "turn_end");
  return e?.kind === "assistant_message" && e.ts === page.observation.at && rows.has(e) ? e : undefined;
}
