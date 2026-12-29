import {
  effectiveAgentStatus,
  isCurrentObservation,
  type AgentStatus,
  type RuntimeObservation,
  type RuntimeSession,
  type RuntimeSessionState,
  type SessionInfo,
} from "@xiaoaixiaoai/protocol";

export interface RuntimeAgentState {
  status: AgentStatus;
  since: number;
  turn: number;
  seenTurn: number;
  subagentsWorking: number;
  /** Current public evidence. A gap never republishes an old claim as fresh. */
  observation?: RuntimeObservation;
  /** Last reliable turn, retained privately across gaps for ordering only. */
  lastObserved?: RuntimeObservation;
  /** For adapters that only provide snapshots. */
  active?: boolean;
  idleSince?: number;
}

function ended(phase: RuntimeObservation["phase"]) {
  return phase === "completed" || phase === "interrupted";
}

function observedState(
  prev: RuntimeAgentState | undefined,
  observation: RuntimeObservation | undefined,
  now: number,
  subagentsWorking: number,
): RuntimeAgentState {
  const last = prev?.lastObserved;
  if (!observation || !isCurrentObservation(last, observation)) {
    return {
      status: "unknown", since: prev?.status === "unknown" ? prev.since : now,
      turn: prev?.turn ?? 0, seenTurn: prev?.seenTurn ?? 0, subagentsWorking,
      observation: { source: "codexDesktop", phase: "unknown" }, lastObserved: last,
    };
  }
  const turn = (prev?.turn ?? 0) + Number(last?.turnId !== observation.turnId);
  // A completed turn already present when the host first connects is history.
  const seenTurn = !last && ended(observation.phase) ? turn : prev?.seenTurn ?? 0;
  const status = observation.phase === "running" ? "working"
    : observation.phase === "waiting" ? "blocked"
    : seenTurn < turn ? "done" : "idle";
  const since = observation.phase === "running" ? observation.startedAt : observation.at;
  return { status, since, turn, seenTurn, subagentsWorking, observation, lastObserved: observation };
}

export function runtimeSummary(session: RuntimeSession): Pick<SessionInfo, "status" | "observation"> {
  const busy = session.state === "running" || session.state === "attention" || !!session.subagentsWorking;
  return {
    status: busy ? "working" : session.state === "idle" ? "idle" : "unknown",
    ...(session.observation ? { observation: session.observation } : {}),
  };
}

/** Explicit lifecycle events have their own turn identity. Snapshot-only
 * adapters can debounce a real idle reading, never a missing observation. */
export function nextRuntimeState(
  prev: RuntimeAgentState | undefined,
  state: RuntimeSessionState,
  now: number,
  updatedAt?: number,
  subagentsWorking = 0,
  idleGraceMs = 0,
  observation?: RuntimeObservation,
): RuntimeAgentState {
  if (observation || prev?.observation) return observedState(prev, observation, now, subagentsWorking);
  const unknown = state === "unknown" || state === "inactive";
  const active = state === "running" || state === "attention" || subagentsWorking > 0;
  const turn = (prev?.turn ?? 0) + Number(active && !prev?.active);
  const seenTurn = prev?.seenTurn ?? 0;
  const wasBusy = prev && effectiveAgentStatus(prev) === "working";
  if (wasBusy && state === "idle" && !active && idleGraceMs > 0) {
    const idleSince = prev.idleSince ?? now;
    if (now - idleSince < idleGraceMs) return { ...prev, idleSince };
  }
  let status: AgentStatus = unknown ? "unknown" : state === "attention" ? "blocked" : state === "running" ? "working" : "idle";
  if (status === "idle" && !active && (wasBusy || prev?.status === "done") && seenTurn < turn) status = "done";
  const same = prev && effectiveAgentStatus(prev) === effectiveAgentStatus({ status, subagentsWorking });
  return {
    status, since: same ? prev.since : prev ? now : updatedAt ?? now,
    turn, seenTurn, subagentsWorking, active: active || (unknown && !!prev?.active),
  };
}
