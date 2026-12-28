import type { ConvEvent } from "@xiaoaixiaoai/protocol";
import { shouldShowTimeDivider } from "./chat-time.ts";
import type { PendingSend } from "./store";
import type { Followed } from "./outbox";

export type ToolCall = Extract<ConvEvent, { kind: "tool_call" }>;
export type ToolResult = Extract<ConvEvent, { kind: "tool_result" }>;

export type Row =
  | { type: "user"; id: string; text: string; ts: number; injected?: string; pictures?: string[] }
  | { type: "assistant"; id: string; text: string; ts: number }
  | { type: "thinking"; id: string; text: string }
  | { type: "tool"; id: string; call: ToolCall; result?: ToolResult }
  /** A run of tool calls folded into one line. */
  | { type: "tools"; id: string; items: Extract<Row, { type: "tool" }>[] }
  /** Sent from this phone, not yet echoed by the session. */
  | { type: "pending"; id: string; text: string; ts: number; pictures?: string[]; send: PendingSend; agentKey: string }
  | { type: "turn_end"; id: string; ts: number }
  | { type: "time_divider"; id: string; ts: number }
  | { type: "system"; id: string; text: string; summary: string };

export function foldEvents(events: readonly ConvEvent[]): Row[] {
  const rows: Row[] = [];
  const toolIndex = new Map<string, number>();
  for (const e of events) {
    switch (e.kind) {
      case "user_message":
        if (e.synthetic) {
          // Older hostd builds: harness-made "user" messages are system notes.
          if (e.text.trim()) rows.push({ type: "system", id: e.id, text: e.text, summary: systemSummary(e.text) });
        } else if (e.text.trim() || e.injected?.trim()) {
          rows.push({ type: "user", id: e.id, text: e.text, ts: e.ts, injected: e.injected?.trim() || undefined });
        }
        break;
      case "assistant_message":
        if (e.text.trim()) rows.push({ type: "assistant", id: e.id, text: e.text, ts: e.ts });
        break;
      case "reasoning":
        if (e.text.trim()) rows.push({ type: "thinking", id: e.id, text: e.text });
        break;
      case "tool_call":
        toolIndex.set(e.call_id, rows.length);
        rows.push({ type: "tool", id: e.id, call: e });
        break;
      case "tool_result": {
        const i = toolIndex.get(e.call_id);
        const row = i == null ? undefined : rows[i];
        if (row && row.type === "tool") row.result = e;
        break;
      }
      case "turn_end":
        if (rows.length && rows[rows.length - 1]?.type !== "turn_end") rows.push({ type: "turn_end", id: e.id, ts: e.ts });
        break;
      case "system":
        if (e.text.trim()) rows.push({ type: "system", id: e.id, text: e.text, summary: e.summary?.trim() || systemSummary(e.text) });
        break;
      default:
        break; // usage, turn_start: not shown
    }
  }
  return groupTools(rows);
}

/** Fold each run of two or more tool calls into one "tools" row so replies are not buried under tool cards. */
function groupTools(rows: Row[]): Row[] {
  const out: Row[] = [];
  let run: Extract<Row, { type: "tool" }>[] = [];
  const flush = () => {
    if (run.length >= 2) out.push({ type: "tools", id: `g-${run[0]!.id}`, items: run });
    else out.push(...run);
    run = [];
  };
  for (const r of rows) {
    if (r.type === "tool") run.push(r);
    else {
      if (run.length) flush();
      out.push(r);
    }
  }
  if (run.length) flush();
  return out;
}

/** Fallback one-liner for a system note without a hostd `summary`. */
function systemSummary(text: string): string {
  const first = text
    .replace(/<[^>]+>/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return "系统提醒";
  return first.length > 24 ? `${first.slice(0, 23)}…` : first;
}

export function timelineRows(folded: Row[], sends: Pick<Followed, "echoes" | "shown">, agentKey: string) {
  const linear: Row[] = [
    ...folded.map((r): Row => {
      const x = r.type === "user" ? sends.echoes.get(r.id) : undefined;
      return r.type === "user" && x ? { ...r, id: x.id, pictures: x.pictures } : r;
    }),
    ...sends.shown.map((x): Row => ({ type: "pending", id: x.id, text: x.text, ts: x.ts, pictures: x.pictures, send: x, agentKey })),
  ];
  const withDividers: Row[] = [];
  let lastShownTs: number | undefined;
  for (const r of linear) {
    if (r.type === "user" || r.type === "assistant" || r.type === "pending") {
      if (shouldShowTimeDivider(lastShownTs, r.ts)) {
        withDividers.push({ type: "time_divider", id: `td-${r.id}`, ts: r.ts });
      }
      lastShownTs = r.ts;
    }
    withDividers.push(r);
  }
  return withDividers.reverse();
}
