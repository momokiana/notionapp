import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock, Llm, LlmRequest, LlmResult } from "../../src/assistant/llm.ts";
import { parseArguments, record, valid, validateResponse } from "../../src/assistant/model-protocol.ts";

// An opt-in, stateless decision transport for synthetic acceptance runs only.
// Never connect it to a relay or a host. No model, config or token overrides.
export const model = "gpt-6.3-astra";
const schema = {
  type: "object", additionalProperties: false, required: ["text", "calls"],
  properties: {
    text: { type: "string" },
    calls: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["name", "arguments"],
        properties: { name: { type: "string" }, arguments: { type: "string" } },
      },
    },
  },
};

export function decode(request: LlmRequest, header: string, output: string): LlmResult {
  try {
    valid(/^model:\s*(\S+)\s*$/m.exec(header)?.[1] === model);
    valid(/^provider:\s*openai\s*$/m.test(header) && /^reasoning effort:\s*xhigh\s*$/m.test(header));
    const result: unknown = JSON.parse(output);
    valid(record(result) && typeof result.text === "string" && Array.isArray(result.calls));
    const content: ContentBlock[] = result.text ? [{ type: "text", text: result.text }] : [];
    for (const call of result.calls) {
      valid(record(call) && typeof call.name === "string" && typeof call.arguments === "string");
      content.push({ type: "tool_use", id: randomUUID(), name: call.name, input: parseArguments(call.arguments) });
    }
    const stopReason = result.calls.length ? "tool_use" : "end_turn";
    validateResponse(request, content, stopReason);
    return { content, stopReason, model };
  } catch {
    // A CLI failure or a JSON parser error may echo the request. Never log it.
    throw new Error("Astra CLI model header or response did not validate");
  }
}

export function isolatedAstra(dir: string): Llm {
  const file = join(dir, "response.json");
  writeFileSync(file, JSON.stringify(schema), { flag: "wx" });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|pathext|systemroot|windir|home|userprofile|appdata|localappdata|tmpdir|tmp|temp|lang|codex_home)$/i.test(key)));
  return async request => {
    const input = JSON.stringify({
      system: request.system, messages: request.messages, tools: request.tools, maxTokens: request.maxTokens,
    });
    const { output, header } = await new Promise<{ output: string; header: string }>((resolve, reject) => {
      const child = spawn(process.platform === "win32" ? "codex.exe" : "codex", [
        "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--sandbox", "read-only",
        "--disable", "multi_agent", "--disable", "shell_tool", "--disable", "apps", "--disable", "plugins",
        "-c", "project_doc_max_bytes=0", "-c", "model_reasoning_effort='xhigh'", "--model", model,
        "--output-schema", file, "--color", "never", "-",
      ], { cwd: dir, env, signal: request.signal, windowsHide: true, timeout: 60_000 });
      let output = "", header = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => {
        if (header.length < 8192) header += chunk.slice(0, 8192 - header.length);
      });
      const fail = () => reject(new Error("Astra CLI unavailable, interrupted or timed out"));
      child.once("error", fail);
      child.stdin.once("error", fail);
      child.once("close", code => {
        if (code !== 0) return fail();
        resolve({ output, header });
      });
      child.stdin.end([
        "Respond as the assistant in the supplied JSON request. Follow its system message and role order.",
        "Return only the next assistant turn. Use text for response text (including any requested JSON string),",
        "calls for function calls with JSON-encoded argument objects. Use an empty string or array when absent.",
        "The caller executes functions and supplies results. Do not execute anything or invent observations.",
        input,
      ].join("\n"));
    });
    return decode(request, header, output);
  };
}
