import {
  isCurrentObservation, sameRuntimeObservation,
  type Agent, type AgentStatus, type RuntimeObservation,
} from "@xiaoaixiaoai/protocol";

/** Only an ordering watermark survives a missing session. It has no title,
 * transcript, model output, access token or ability to authorize a read. */
export type RuntimeWatch = {
  version: number;
  session: string;
  latest?: RuntimeObservation;
  pending: boolean;
  verify?: boolean;
  completion: boolean;
};

/** Desktop display counters can reset or several turns can pass between
 * snapshots. Only a new, ordered event can arm a one-shot notification. */
export function observeRuntime(
  previous: RuntimeWatch | undefined, agent: Agent, version: number, completion: boolean,
): RuntimeWatch | undefined {
  const session = agent.sessionKey!;
  const prior = previous?.version === version && previous.session === session ? previous : undefined;
  if (!prior && agent.observation === undefined) return;
  const next = agent.observation;
  if (!next || !isCurrentObservation(prior?.latest, next))
    return prior ?? { version, session, pending: false, completion };
  // The first snapshot establishes a baseline, never a historical notification.
  const sameTurn = !!prior?.latest && prior.latest.turnId === next.turnId;
  const repeated = sameTurn && prior.latest?.phase === next.phase;
  return {
    version, session, latest: { ...next },
    pending: repeated ? prior.pending : !!prior?.latest && next.phase !== "running",
    verify: repeated && prior.verify,
    completion: completion || (sameTurn && prior.completion),
  };
}

/** An unread badge and the ability to type are independent of turn evidence.
 * Never downgrade a desktop observation gap to a legacy status edge. */
export function corroborates(watch: RuntimeWatch, agent: Agent, status: AgentStatus) {
  const o = watch.latest;
  if (!o || !sameRuntimeObservation(o, agent.observation)) return false;
  if (o.phase === "waiting") return status === "blocked";
  if (o.phase === "completed" || o.phase === "interrupted") return status === "idle" || status === "done";
  return status === "working";
}
