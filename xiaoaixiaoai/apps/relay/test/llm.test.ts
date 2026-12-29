import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import { makeLlm, type LlmTarget, type Msg, type ToolDef } from "../src/assistant/llm.ts";

/** One local server plays every upstream; the path says which. */
let server: Server;
let base: string;
const seen: Array<{ path: string; headers: Record<string, string | string[] | undefined>; body: any }> = [];
let handler: (path: string, body: any, res: ServerResponse) => void = (_p, _b, res) => res.writeHead(404).end();

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ path: req.url ?? "", headers: req.headers, body });
      handler(req.url ?? "", body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const MODEL = "gpt-6.3-astra";
const request = () => ({ system: "s", messages: [{ role: "user" as const, content: "fixture" }], tools: TOOLS });
function stream(res: ServerResponse, chunks: object[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify("choices" in c ? { model: MODEL, ...c } : c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const TOOLS: ToolDef[] = [{ name: "list_agents", description: "列出 agent", input_schema: { type: "object", properties: { device: { type: "string" } } } }];

test("OpenAI Chat Completions: a streamed tool call comes back as tool_use, its result goes up as a tool message", async () => {
  seen.length = 0;
  const target: LlmTarget = { provider: "custom", protocol: "openai", baseUrl: `${base}/oa/v1/`, apiKey: "k-openai-test", model: MODEL, extraBody: { reasoning_effort: "xhigh" } };
  const llm = makeLlm({ targets: [target] });

  // Round 1: the call's arguments arrive in pieces.
  handler = (_p, _b, res) =>
    stream(res, [
      { choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "list_agents", arguments: "" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"dev' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ice":"Mac"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ]);
  const messages: Msg[] = [{ role: "user", content: "谁在等我" }];
  const r1 = await llm({ system: "系统提示", messages, tools: TOOLS, maxTokens: 300 });
  assert.deepEqual(r1.content, [{ type: "tool_use", id: "call_1", name: "list_agents", input: { device: "Mac" } }]);
  assert.equal(r1.stopReason, "tool_use");
  const up1 = seen[0]!;
  assert.equal(up1.path, "/oa/v1/chat/completions");
  assert.equal(up1.headers.authorization, "Bearer k-openai-test");
  assert.equal(up1.headers["x-api-key"], undefined);
  assert.equal(up1.body.stream, true);
  assert.equal(up1.body.model, MODEL);
  assert.equal(up1.body.reasoning_effort, "xhigh");
  assert.equal(up1.body.max_tokens, 300);
  assert.deepEqual(up1.body.messages, [
    { role: "system", content: "系统提示" },
    { role: "user", content: "谁在等我" },
  ]);
  assert.deepEqual(up1.body.tools, [{ type: "function", function: { name: "list_agents", description: "列出 agent", parameters: TOOLS[0]!.input_schema } }]);

  // Round 2: the history the assistant builds (Anthropic-shaped) is translated for this protocol.
  messages.push({ role: "assistant", content: r1.content });
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "Mac：2 个在等" }, { type: "text", text: "这是最后一次查看" }] });
  handler = (_p, _b, res) =>
    stream(res, [
      { choices: [{ index: 0, delta: { content: "两个" } }] },
      { choices: [{ index: 0, delta: { content: "在等你" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { total_tokens: 9 } },
    ]);
  const pieces: string[] = [];
  const r2 = await llm({ system: "系统提示", messages, tools: TOOLS, onText: (d) => pieces.push(d) });
  assert.deepEqual(r2.content, [{ type: "text", text: "两个在等你" }]);
  assert.equal(r2.stopReason, "end_turn");
  assert.deepEqual(pieces, ["两个", "在等你"]);
  assert.deepEqual(seen[1]!.body.messages.slice(2), [
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "list_agents", arguments: '{"device":"Mac"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "Mac：2 个在等" },
    { role: "user", content: "这是最后一次查看" },
  ]);
});

test("Anthropic Messages: text and tool_use blocks, key header, version and extra headers", async () => {
  seen.length = 0;
  handler = (_p, _b, res) =>
    stream(res, [
      { type: "message_start", message: { id: "m", model: MODEL } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我看看" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "list_agents", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"device":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Mac"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
      { type: "message_stop" },
    ]);
  const llm = makeLlm({ targets: [{ provider: "custom", protocol: "anthropic", baseUrl: `${base}/gw`, apiKey: "k-anthropic-test", model: MODEL, headers: { "user-agent": "ua-test" } }] });
  const r = await llm({ system: "s", messages: [{ role: "user", content: "hi" }], tools: TOOLS });
  assert.deepEqual(r.content, [
    { type: "text", text: "我看看" },
    { type: "tool_use", id: "toolu_1", name: "list_agents", input: { device: "Mac" } },
  ]);
  const up = seen[0]!;
  assert.equal(up.path, "/gw/v1/messages");
  assert.equal(up.headers["x-api-key"], "k-anthropic-test");
  assert.equal(up.headers.authorization, undefined);
  assert.equal(up.headers["anthropic-version"], "2023-06-01");
  assert.equal(up.headers["user-agent"], "ua-test");
  assert.equal(up.body.system, "s");
  assert.equal(up.body.max_tokens, 1200);
});

test("a failing primary cannot forward data to the next provider or the log", async () => {
  seen.length = 0;
  handler = (path, _b, res) => {
    if (path.startsWith("/an/")) res.writeHead(529, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "overloaded, key k-anthropic-secret" } }));
    else stream(res, [{ choices: [{ index: 0, delta: { content: "好" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]);
  };
  const logs: string[] = [];
  const llm = makeLlm({
    targets: [
      { provider: "anthropic", protocol: "anthropic", baseUrl: `${base}/an`, apiKey: "k-anthropic-secret", model: MODEL },
      { provider: "openai", protocol: "openai", baseUrl: `${base}/oa2/v1`, apiKey: "k-openai-2", model: MODEL, maxTokensField: "max_completion_tokens", extraBody: { reasoning_effort: "low" } },
    ],
    log: (m) => logs.push(m),
  });
  await assert.rejects(llm({ system:"s",messages:[{role:"user",content:"hi"}],tools:[] }), /unavailable/);
  assert.deepEqual(seen.map(s => s.path), ["/an/v1/messages"]);
  assert.doesNotMatch(logs.join("\n"), /k-anthropic-secret/);
});

test("timeout, empty output and truncated responses do not trigger another model", async () => {
  seen.length = 0;
  handler = (path, _b, res) => {
    if (path.startsWith("/slow/")) res.writeHead(200, { "content-type": "text/event-stream" }).write(": still thinking\n\n");
    else if (path.startsWith("/empty/")) stream(res, [{ choices: [{ index: 0, delta: { role: "assistant" } }] }]);
    else if (path.startsWith("/think-cutoff/"))
      stream(res, [
        { choices: [{ index: 0, delta: { reasoning_content: "让我仔细想一下……" } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
      ]);
    else if (path.startsWith("/broken-tc/"))
      stream(res, [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_agent", arguments: "{\"agent\":\"ab" } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
      ]);
    else stream(res, [{ choices: [{ index: 0, delta: { content: "到了" } }] }]);
  };
  const t = (provider: string, path: string): LlmTarget => ({ provider, protocol: "openai", baseUrl: `${base}${path}`, apiKey: "k", model: MODEL });
  for (const path of ["/slow","/empty","/think-cutoff","/broken-tc"]) {
    await assert.rejects(makeLlm({ targets:[t("primary", path),t("fast","/fast")],firstByteMs:150 })({
      system:"s", messages:[{role:"user",content:"hi"}], tools:[],
    }));
  }
  assert.equal(seen.length,4);
  assert.ok(!seen.some(s => s.path.includes("/fast")));
});

test("non-Astra targets and unsafe generation overrides never send a prompt, even with a valid secondary", async () => {
  seen.length = 0;
  const target = { provider: "custom", protocol: "openai" as const, baseUrl: base, model: MODEL };
  for (const model of ["gpt-6-sol", "other-astra", "gpt-6-astra-other", "astra/other", "test", "model-astra-v2"]) {
    await assert.rejects(makeLlm({ targets: [{ ...target, model }, target] })(request()), /unavailable/);
  }
  for (const extraBody of [
    { model: "other" }, { models: ["other"] }, { tools: [] }, { tool_choice: "required" },
    { messages: [] }, { system: "injected" }, { input: "injected" }, { stream: false }, { provider: "other" },
  ]) {
    for (const protocol of ["openai", "anthropic"] as const) {
      await assert.rejects(makeLlm({ targets: [{ ...target, protocol, extraBody }, target] })(request()), /unavailable/);
    }
  }
  assert.equal(seen.length, 0);
});

test("a redirect cannot forward a prompt to a different endpoint", async () => {
  seen.length = 0;
  handler = (_p, _b, res) => { res.writeHead(307, { location: base + "/other" }).end(); };
  await assert.rejects(makeLlm({ targets: [{ provider: "custom", protocol: "openai", baseUrl: base, model: MODEL }] })(request()), /unavailable/);
  assert.deepEqual(seen.map(s => s.path), ["/chat/completions"]);
});

test("Chat Completions rejects malformed, incomplete or misidentified tool batches as a whole", async () => {
  const llm = makeLlm({ targets: [{ provider: "custom", protocol: "openai", baseUrl: base, model: MODEL }] });
  const call = (args: unknown = "{}", name = "list_agents") => ({ index: 0, id: "c", type: "function", function: { name, arguments: args } });
  const chunk = (...tools: object[]) => ({ choices: [{ index: 0, delta: { tool_calls: tools } }] });
  const end = (reason = "tool_calls") => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
  const start = chunk(call());
  for (const events of [
    [start], [start, end("stop")], [start, end("length")], [start, end(), end()],
    [{ ...start, model: undefined }, end()], [start, { ...end(), model: "gpt-6-sol" }],
    [chunk(call("{}", " ")), end()], [chunk({ ...call(), id: "" }), end()],
    [chunk({ ...call(), function: { name: "list_agents" } }), end()],
    [chunk({ ...call(), index: 2000000000 }), end()],
    [chunk(call(), { ...call(), index: 1 }), end()],
    [start, chunk({ ...call(""), id: "reassigned" }), end()],
    [start, chunk(call("", "other")), end()],
    ...["", "  ", "null", "[]", "true", '"text"', "{", null, {}, []].map(args => [chunk(call(args)), end()]),
  ]) {
    handler = (_p, _b, res) => stream(res, events);
    await assert.rejects(llm(request()), /unavailable/);
  }
  for (const malformed of ["data: bad-json\n\n", ""]) {
    handler = (_p, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ model: MODEL, ...start })}\n\n${malformed}data: ${JSON.stringify(end())}\n\n`);
      res.end(malformed ? "data: [DONE]\n\n" : "");
    };
    await assert.rejects(llm(request()), /unavailable/);
  }
  handler = (_p, _b, res) => stream(res, [start, end()]);
  assert.deepEqual((await llm(request())).content, [{ type: "tool_use", id: "c", name: "list_agents", input: {} }]);
  await assert.rejects(llm({ ...request(), tools: [] }), /unavailable/);
});

test("real assistant loop returns a wrong HTTP tool choice as a denial, then accepts a correction", async t => {
  const { admin, setup } = await import("./owner-fixture.ts");
  const f = await setup(t);
  seen.length = 0;
  const llm = makeLlm({ targets: [{ provider: "custom", protocol: "openai", baseUrl: base, model: MODEL }] });
  f.a.setModelRuntime(llm, MODEL);
  handler = (_p, _b, res) => {
    const first = seen.length === 1;
    const fn = first ? { name: "grant_permission", arguments: "{}" }
      : { name: "ask_owner", arguments: JSON.stringify({ need: "session" }) };
    stream(res, [{ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, type: "function", id: first ? "wrong" : "correct", function: fn },
    ] }, finish_reason: "tool_calls" }] }]);
  };
  f.a.say("翻一下那边的记录。", admin);
  await t.waitFor(() => assert.ok(f.a.state().items.at(-1)?.role === "assistant" && !f.a.state().busy));
  assert.equal(seen.length, 2);
  assert.ok(!seen.some(r => r.body.tools.some((t: any) => t.function.name === "check_expression")));
  const reply = seen[1]!.body.messages.at(-1);
  assert.equal(reply.role, "tool");
  assert.equal(reply.tool_call_id, "wrong");
  assert.match(reply.content, /授权/);
  assert.deepEqual([f.reads, f.writes, f.a.state().grants], [[], [], []]);
  assert.match(f.a.state().items.at(-1)!.text, /想看哪个会话/);
});

test("Anthropic requires explicit tool input, a verified model and a complete stop sequence", async () => {
  const llm = makeLlm({ targets: [{ provider: "custom", protocol: "anthropic", baseUrl: base, model: MODEL }] });
  const start = { type: "message_start", message: { model: MODEL } };
  const block = (input: unknown) => ({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "list_agents", input } });
  const stop = { type: "content_block_stop", index: 0 };
  const reason = { type: "message_delta", delta: { stop_reason: "tool_use" } };
  const end = { type: "message_stop" };
  const delta = { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } };
  for (const events of [
    [start, block({}), stop, reason], [start, block({}), reason, end],
    [start, block({}), delta, stop, reason, end], [start, block(null), stop, reason, end],
    [start, block(undefined), stop, reason, end], [start, block([]), stop, reason, end],
    [{ ...start, message: { model: "other" } }, block({}), stop, reason, end],
  ]) {
    handler = (_p, _b, res) => stream(res, events);
    await assert.rejects(llm(request()), /unavailable/);
  }
  handler = (_p, _b, res) => stream(res, [start, block({ device: "fixture" }), stop, reason, end]);
  assert.deepEqual((await llm(request())).content, [{ type: "tool_use", id: "c", name: "list_agents", input: { device: "fixture" } }]);
});

for (const protocol of ["openai", "anthropic"] as const) {
  test(protocol + " sends labeled visual inputs as images and never adds bytes to conversation history", async () => {
    seen.length = 0;
    handler = (_path, _body, res) => stream(res, protocol === "openai" ? [
      { choices: [{ index: 0, delta: { content: "ok" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ] : [
      { type: "message_start", message: { id: "m", model: MODEL } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]);
    const llm = makeLlm({ targets: [{ provider: "custom", protocol, baseUrl: base, model: MODEL }] });
    const text = request();
    const photo = { label: "样张", mime: "image/png", data: "iVBORw0KGgo=" };
    await llm({ ...text, images: [photo] });
    await llm(text);
    assert.deepEqual(seen[0]!.body.messages.at(-1), { role: "user", content: [
      { type: "text", text: photo.label },
      protocol === "openai"
        ? { type: "image_url", image_url: { url: "data:image/png;base64," + photo.data } }
        : { type: "image", source: { type: "base64", media_type: "image/png", data: photo.data } },
    ] });
    assert.ok(!JSON.stringify(seen[1]).includes(photo.data));
    assert.deepEqual(text, request());
  });
}
