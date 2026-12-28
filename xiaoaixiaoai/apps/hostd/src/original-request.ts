import { createHash } from "node:crypto";
import {
  isRuntimeId,
  isRuntimeRequestId,
  RUNTIME_SESSION_TEXT_LIMIT,
  type OriginalRequest,
  type Delivery,
  type SessionRuntime,
} from "@xiaoaixiaoai/protocol";
import { RuntimeError, INVALID, UNKNOWN } from "./runtime-errors.ts";
import { parseRuntimeTarget } from "./runtime-target.ts";
import type { RuntimeAdapter } from "./runtime-adapter.ts";
import type { DispatchLedger } from "./dispatch-ledger.ts";
import { DesktopRefusal } from "./codex-desktop.ts";
import { CodexRuntimeError } from "./codex-runtime.ts";

export async function originalRequest(
  p: OriginalRequest,
  caller: string,
  lookup: boolean,
  adapters: Partial<Record<SessionRuntime, Pick<RuntimeAdapter, "originalWindow" | "enqueue" | "recoverTurn">>>,
  ledger: DispatchLedger,
): Promise<Delivery> {
  const { requestId, input, after } = p;
  const target = parseRuntimeTarget(p.session);
  if (
    !target ||
    !isRuntimeRequestId(requestId) ||
    requestId !== requestId.toLowerCase() ||
    !(after === null || (typeof after === "string" && /^[a-f0-9]{64}$/.test(after))) ||
    typeof input !== "string" ||
    !input.trim() ||
    input.length > RUNTIME_SESSION_TEXT_LIMIT ||
    /[\uD800-\uDFFF\0]/u.test(input)
  )
    throw INVALID();
  const { runtime, projectId, sessionId } = target;
  const adapter = adapters[runtime];
  if (!adapter?.enqueue || !adapter.recoverTurn || !adapter.originalWindow?.(projectId, sessionId))
    throw new RuntimeError("forbidden", "原窗口连接尚未核验，请复制草稿。");
  const digest = createHash("sha256")
    .update(JSON.stringify(["original", caller, p.agent, p.session, after, input]))
    .digest("hex");
  try {
    let result = lookup ? ledger.lookup(requestId, digest) : ledger.claim(requestId, digest);
    if (lookup && !result) {
      // A durable claim exists, but the response was lost. Never invoke turn/start again.
      const receiptId = await adapter.recoverTurn(projectId, sessionId, requestId, input, after);
      if (!isRuntimeId(receiptId)) throw UNKNOWN();
      result = { accepted: true, requestId, receiptId };
      try {
        ledger.record(requestId, result);
      } catch {
        /* another read can also recover it */
      }
    }
    if (!result) {
      const request = { runtime, projectId, sessionId, requestId, text: input };
      result = await ledger.write(request, () => adapter.enqueue!(request, after));
      if (result === undefined) return { status: "queued", requestId };
      if (result?.accepted !== true || result.requestId !== requestId || !isRuntimeId(result.receiptId))
        throw UNKNOWN();
      result = { accepted: true, requestId, receiptId: result.receiptId };
      try {
        ledger.record(requestId, result);
      } catch {
        /* still fenced by claim */
      }
    }
    if (!result.receiptId || result.requestId !== requestId) throw UNKNOWN();
    return { status: "accepted", requestId, turnId: result.receiptId };
  } catch (error) {
    if (!lookup && error instanceof DesktopRefusal) return { status: "rejected", requestId, reason: error.message };
    if (
      !lookup &&
      error instanceof CodexRuntimeError &&
      !["turn_acceptance_unknown", "thread_confirmation_required"].includes(error.code)
    ) {
      return { status: "rejected", requestId, reason: "未送出。请检查当前会话、最新原话及写入权限。" };
    }
    if (!lookup && error instanceof RuntimeError && ["forbidden", "not_found", "unsupported"].includes(error.code)) {
      return { status: "rejected", requestId, reason: error.message };
    }
    if (error instanceof RuntimeError && error.code === "bad_request") throw error;
    return { status: "unknown", requestId };
  }
}
