/**
 * Streaming chat client for the text assistant. Two wire protocols: Anthropic
 * Messages and OpenAI Chat Completions, which most vendors also expose. The
 * assistant only sees the Anthropic-shaped blocks below; the OpenAI side is
 * translated both ways here. GPT login uses the public Pi model transport only;
 * the assistant's own tool loop remains unchanged.
 */
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { makeGptLoginDriver } from "./gpt-login.ts";
import { isAstraModel, parseArguments, record, valid, validateResponse } from "./model-protocol.ts";

export { isAstraModel };

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export interface Msg {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** Binary inputs are request-local. Never copy them into chat history, tool results or event logs. */
export type ModelImage = { label: string; mime: string; data: string };

export interface LlmRequest {
  images?: readonly ModelImage[];
  /** Only the primary personal assistant receives an owner planning turn.
   * This local transport policy is never included in a provider payload. */
  audience?: "owner";
  system: string;
  messages: Msg[];
  tools: ToolDef[];
  maxTokens?: number;
  signal?: AbortSignal;
  /** Streamed text of the current answer, as it arrives. */
  onText?: (delta: string) => void;
}

export interface LlmResult {
  content: ContentBlock[];
  stopReason: string | null;
  model: string;
}

export type Llm = (req: LlmRequest) => Promise<LlmResult>;

export type Protocol = "anthropic" | "openai" | "pi-openai-oauth";
export type AuthStyle = "bearer" | "x-api-key" | "api-key" | "none";

/** One model at one provider: an explicitly configured transport. */
export interface HttpLlmTarget {
  /** Provider id, for logs and health (never the key). */
  provider: string;
  protocol: "anthropic" | "openai";
  /** Anthropic: the root before `/v1/messages`. OpenAI: the base before `/chat/completions`. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Default: `x-api-key` for Anthropic, `bearer` for OpenAI; nothing is sent without a key. */
  auth?: AuthStyle;
  headers?: Record<string, string>;
  /** OpenAI protocol: the name of the output limit (`max_tokens` unless the vendor wants the newer one). */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Scalar generation settings only. This cannot override routing, messages or tools. */
  extraBody?: Record<string, unknown>;
}

export interface GptLoginTarget {
  provider: string;
  protocol: "pi-openai-oauth";
  model: string;
  credentialsFile: string;
  reasoning?: ThinkingLevel;
  /** Fixed public diagnostics metadata; never a configurable request endpoint. */
  readonly baseUrl: "https://api.openai.com/v1";
  apiKey?: never;
  auth?: never;
  headers?: never;
  maxTokensField?: never;
  extraBody?: never;
}
export type LlmTarget = HttpLlmTarget | GptLoginTarget;
export type LlmProvider = Omit<HttpLlmTarget, "model"> | Omit<GptLoginTarget, "model">;

export interface LlmConfig {
  /** Only the selected primary receives this request. */
  targets: LlmTarget[];
  /** No first token of the answer within this long: give up on that model. */
  firstByteMs?: number;
  totalMs?: number;
  /** Slow answers (never the key). */
  log?: (msg: string) => void;
}

const SLOW_MS = 8_000;

export class LlmError extends Error {}

export function makeLlm(cfg: LlmConfig): Llm {
  const gpt = makeGptLoginDriver();
  const target = cfg.targets[0];
  return async (request) => {
    if (!target || !isAstraModel(target.model) || request.signal?.aborted) throw new LlmError("model unavailable");
    const start = Date.now();
    try {
      const result = target.protocol === "pi-openai-oauth"
        ? await gpt(target, cfg, request)
        : await once(target, cfg, request);
      if (Date.now() - start > SLOW_MS) cfg.log?.("primary model slow");
      return result;
    } catch {
      // Provider errors may echo a private prompt. No forwarding or retry.
      throw new LlmError(request.signal?.aborted ? "cancelled" : "primary model unavailable");
    }
  };
}

/** What a protocol needs to know while a stream is read. */
interface Stream {
  /** Set once the answer has really started (text, a tool call, or reasoning). */
  started(): void;
}

async function once(t: HttpLlmTarget, cfg: LlmConfig, req: LlmRequest): Promise<LlmResult> {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  req.signal?.addEventListener("abort", onAbort, { once: true });
  let gotContent = false;
  const firstTimer = setTimeout(() => {
    if (!gotContent) ac.abort();
  }, cfg.firstByteMs ?? 25_000);
  const totalTimer = setTimeout(() => ac.abort(), cfg.totalMs ?? 120_000);
  const stream: Stream = { started: () => (gotContent = true) };
  try {
    const anthropic = t.protocol === "anthropic";
    valid(anthropic || t.protocol === "openai");
    const base = t.baseUrl.replace(/\/+$/, "");
    const body = anthropic ? anthropicBody(t, req) : openaiBody(t, req);
    for (const [key, value] of Object.entries(t.extraBody ?? {})) {
      valid(GENERATION_OPTIONS.has(key) && ["number", "string", "boolean"].includes(typeof value));
      body[key] = value;
    }
    const res = await fetch(anthropic ? `${base}/v1/messages` : `${base}/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: ac.signal,
      headers: {
        "content-type": "application/json",
        ...(anthropic ? { "anthropic-version": "2023-06-01" } : {}),
        ...authHeaders(t),
        ...t.headers,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new LlmError("model request failed");
    }
    const events = sse(res.body, !anthropic);
    const result = anthropic ? await readAnthropic(events, t, req, stream) : await readOpenai(events, t, req, stream);
    ac.signal.throwIfAborted();
    validateResponse(req, result.content, result.stopReason);
    return result;
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(totalTimer);
    req.signal?.removeEventListener("abort", onAbort);
  }
}

function authHeaders(t: HttpLlmTarget): Record<string, string> {
  if (!t.apiKey) return {};
  switch (t.auth ?? (t.protocol === "anthropic" ? "x-api-key" : "bearer")) {
    case "bearer":
      return { authorization: `Bearer ${t.apiKey}` };
    case "x-api-key":
      return { "x-api-key": t.apiKey };
    case "api-key":
      return { "api-key": t.apiKey };
    default:
      return {};
  }
}

const GENERATION_OPTIONS = new Set([
  "temperature", "top_p", "top_k", "frequency_penalty", "presence_penalty", "seed",
  "reasoning_effort", "verbosity", "enable_thinking", "max_tokens", "max_completion_tokens",
]);

/** Discard comments, never malformed data. A dropped delta could change a tool argument. */
async function* sse(body: AsyncIterable<Uint8Array>, requireDone: boolean) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buf = "";
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      const event: unknown = JSON.parse(data);
      valid(record(event) && !event.error);
      yield event;
    }
  }
  valid(!requireDone && !(buf + decoder.decode()).trim());
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

function anthropicBody(t: HttpLlmTarget, req: LlmRequest): Record<string, unknown> {
  return {
    model: t.model,
    max_tokens: req.maxTokens ?? 1200,
    stream: true,
    system: req.system,
    messages: !req.images?.length ? req.messages : [...req.messages, {
      role: "user", content: req.images.flatMap(({ label, mime, data }) => [
        { type: "text", text: label }, { type: "image", source: { type: "base64", media_type: mime, data } },
      ]),
    }],
    ...(req.tools.length ? { tools: req.tools } : {}),
  };
}

async function readAnthropic(events: ReturnType<typeof sse>, t: HttpLlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  const content: ContentBlock[] = [];
  let started = false, complete = false, index = 0;
  let current: Record<string, unknown> | undefined;
  let json: string | undefined;
  let stopReason: string | null = null;
  for await (const d of events) {
    if (d.type === "ping") continue;
    valid(!complete);
    if (d.type === "message_start") {
      valid(!started && record(d.message) && d.message.model === t.model);
      started = true;
      continue;
    }
    valid(started);
    if (d.type === "message_delta") {
      valid(!current && !stopReason && record(d.delta) && typeof d.delta.stop_reason === "string");
      stopReason = d.delta.stop_reason;
      continue;
    }
    if (d.type === "message_stop") {
      valid(stopReason);
      complete = true;
      continue;
    }
    valid(!stopReason && d.index === index);
    if (d.type === "content_block_start") {
      valid(!current && record(d.content_block));
      current = d.content_block;
      json = undefined;
      stream.started();
      continue;
    }
    valid(current);
    if (d.type === "content_block_delta") {
      valid(record(d.delta));
      if (current.type === "text") {
        valid(d.delta.type === "text_delta" && typeof current.text === "string" && typeof d.delta.text === "string");
        current.text += d.delta.text;
        req.onText?.(d.delta.text);
      } else if (current.type === "tool_use") {
        valid(d.delta.type === "input_json_delta" && typeof d.delta.partial_json === "string");
        json = (json ?? "") + d.delta.partial_json;
      }
      continue;
    }
    valid(d.type === "content_block_stop");
    if (current.type === "text") {
      valid(typeof current.text === "string");
      content.push({ type: "text", text: current.text });
    } else if (current.type === "tool_use") {
      valid(typeof current.id === "string" && typeof current.name === "string" && record(current.input));
      valid(json === undefined || !Object.keys(current.input).length);
      content.push({ type: "tool_use", id: current.id, name: current.name, input: json === undefined ? current.input : parseArguments(json) });
    } else valid(current.type === "thinking" || current.type === "redacted_thinking");
    current = undefined;
    index++;
  }
  valid(complete);
  return { content, stopReason, model: t.model };
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

function openaiBody(t: HttpLlmTarget, req: LlmRequest): Record<string, unknown> {
  return {
    model: t.model,
    stream: true,
    [t.maxTokensField === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens"]: req.maxTokens ?? 1200,
    messages: [{ role: "system", content: req.system }, ...toOpenaiMessages(req.messages),
      ...(!req.images?.length ? [] : [{ role: "user", content: req.images.flatMap(({ label, mime, data }) => [
        { type: "text", text: label }, { type: "image_url", image_url: { url: "data:" + mime + ";base64," + data } },
      ]) }])],
    ...(req.tools.length
      ? { tools: req.tools.map((x) => ({ type: "function", function: { name: x.name, description: x.description, parameters: x.input_schema } })) }
      : {}),
  };
}

/** Anthropic-shaped history to Chat Completions messages: tool results become `tool` messages right after the call. */
export function toOpenaiMessages(msgs: Msg[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of msgs) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const text = m.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (m.role === "assistant") {
      const calls = m.content
        .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        .map((b) => {
          valid(record(b.input));
          return { id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } };
        });
      out.push(calls.length ? { role: "assistant", content: text || null, tool_calls: calls } : { role: "assistant", content: text });
      continue;
    }
    for (const b of m.content) if (b.type === "tool_result") out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.content });
    if (text) out.push({ role: "user", content: text });
  }
  return out;
}

async function readOpenai(events: ReturnType<typeof sse>, t: HttpLlmTarget, req: LlmRequest, stream: Stream): Promise<LlmResult> {
  let text = "";
  const calls: Array<{ id: string; name: string; args: string }> = [];
  let stopReason: string | null = null;
  let identified = false;
  for await (const d of events) {
    if (d.model !== undefined) {
      valid(d.model === t.model);
      identified = true;
    }
    valid(identified && Array.isArray(d.choices));
    if (!d.choices.length && d.usage) continue;
    const ch: unknown = d.choices[0];
    valid(!stopReason && d.choices.length === 1 && record(ch) && ch.index === 0 && record(ch.delta));
    const delta = ch.delta;
    valid(!delta.function_call && (delta.role === undefined || delta.role === "assistant"));
    if (delta.content != null) {
      valid(typeof delta.content === "string");
      if (delta.content) {
        stream.started();
        text += delta.content;
        req.onText?.(delta.content);
      }
    }
    if (delta.reasoning_content || delta.reasoning) stream.started();
    if (delta.tool_calls != null) {
      valid(Array.isArray(delta.tool_calls));
      for (const tc of delta.tool_calls as unknown[]) {
        valid(record(tc) && typeof tc.index === "number" && Number.isSafeInteger(tc.index)
          && tc.index >= 0 && tc.index <= calls.length && record(tc.function));
        stream.started();
        const fn = tc.function;
        if (tc.index === calls.length) {
          valid(tc.type === "function" && typeof tc.id === "string" && typeof fn.name === "string");
          calls.push({ id: tc.id, name: fn.name, args: "" });
        }
        const c = calls[tc.index]!;
        valid((tc.id === undefined || tc.id === c.id) && (tc.type === undefined || tc.type === "function")
          && (fn.name === undefined || fn.name === c.name));
        if (fn.arguments !== undefined) {
          valid(typeof fn.arguments === "string");
          c.args += fn.arguments;
        }
      }
    }
    if (ch.finish_reason != null) {
      valid(ch.finish_reason === "stop" || ch.finish_reason === "tool_calls");
      stopReason = ch.finish_reason === "stop" ? "end_turn" : "tool_use";
    }
  }
  const content: ContentBlock[] = [];
  if (text) content.push({ type: "text", text });
  for (const call of calls) {
    content.push({ type: "tool_use", id: call.id, name: call.name, input: parseArguments(call.args) });
  }
  return { content, stopReason, model: t.model };
}
