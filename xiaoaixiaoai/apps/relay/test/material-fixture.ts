import type { LlmRequest } from "../src/assistant/llm.ts";

export function listedMaterials(input: string | LlmRequest): { id: string; text: string }[] {
  const content = typeof input === "string" ? input : input.messages.at(-1)?.content;
  if (Array.isArray(content))
    return content.flatMap(b => b.type === "tool_result" && !b.is_error ? listedMaterials(b.content) : []);
  const marker = "\n可引用资料（按需将 id 放入 finish_turn.materials）";
  const index = content?.lastIndexOf(marker) ?? -1;
  return index === -1 ? [] : JSON.parse(content!.slice(index + marker.length));
}
