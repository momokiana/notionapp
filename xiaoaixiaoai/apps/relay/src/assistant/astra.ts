import { isAstraModel, type Llm } from "./llm.ts";
import { isCredential } from "./memory.ts";

// Production selection is also checked at the wire boundary by makeLlm.
// In-process test doubles can be injected without provider configuration.
export function activeModel(llm?: Llm, model?: string): Llm | undefined {
  if (!llm || (model !== undefined && model !== "test" && !isAstraModel(model))) return;
  // Pin each turn to a unique activation, even if a provider is re-used.
  return async request => {
    const signal = request.signal ?? AbortSignal.timeout(60_000);
    signal.throwIfAborted();
    // Also covers isolated drafting, audit, material returned from a remote
    // conversation and event input. None of these is a new owner message.
    if (isCredential(request.system) || isCredential(JSON.stringify(request.messages)))
      throw new Error("资料可能包含凭据，已停止模型调用。");
    const response = await bounded(llm({ ...request, signal }), signal);
    signal.throwIfAborted();
    if (!response || ["length", "max_tokens", "error", "cancelled"].includes(response.stopReason ?? ""))
      throw new Error("Astra 未返回完整结果。");
    return response;
  };
}

// A transport may ignore abort. Never give a late result a second chance to act.
async function bounded<T>(request: Promise<T>, signal: AbortSignal) {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([request, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}
