import type { ContentBlock, LlmRequest } from "./llm.ts";

/** Whole model IDs only. A provider name or a suffix containing "astra" is not a model selection. */
export function isAstraModel(id: unknown): id is string {
  return typeof id === "string" && /^(?:openai\/)?(?:astra|gpt-6(?:\.\d+)?-astra(?:-healthcare)?)$/i.test(id);
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Protocol errors may contain private prompts or arguments. Never propagate the payload. */
export function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error("invalid model response");
}

export function parseArguments(raw: unknown): Record<string, unknown> {
  valid(typeof raw === "string");
  const parsed: unknown = JSON.parse(raw);
  valid(record(parsed));
  return parsed;
}

/** Accept complete, unambiguous turns only. Capability and domain checks run after this boundary. */
export function validateResponse(req: LlmRequest, content: ContentBlock[], stop: unknown): void {
  const ids = new Set<string>();
  let hasText = false;
  for (const block of content) {
    if (block.type === "text") {
      valid(typeof block.text === "string");
      hasText ||= !!block.text.trim();
    } else {
      valid(block.type === "tool_use" && typeof block.id === "string" && !!block.id.trim() && !ids.has(block.id)
        // A well-formed wrong choice goes back to Astra through Capabilities.authorize.
        // Pure text generators have no tool loop and cannot accept any calls.
        && req.tools.length > 0 && typeof block.name === "string" && !!block.name.trim() && record(block.input));
      ids.add(block.id);
    }
  }
  valid(ids.size ? stop === "tool_use" : hasText && stop === "end_turn");
}
