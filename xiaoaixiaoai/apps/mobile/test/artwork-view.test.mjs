import { test } from "node:test";
import assert from "node:assert/strict";
import { latestAgentTurn } from "../../../packages/protocol/src/index.ts";
import { chatImages, originalImages, canReadImage, imagePath, imageQuote } from "../../../packages/protocol/src/artwork-view.ts";
import { createRelayApi } from "../../web/src/lib/api.ts";

const agent = "host:app/a&b";
const session = "codex:one?#";
const read = { target: { agent, session }, capabilities: ["read"], version: 14, expiresAt: null };
const event = {
  kind: "assistant_message", id: "出图 #6", session, text: "换一种完全不同的说法", phase: "final_answer",
  artifacts: ["a", "b&version=8"].map(id => ({ id, name: "same-name.png", bytes: 1000, mime: "image/png",
    path: "/private/img.png", source: { agent: "other" }, url: "file:///private" })),
};

test("only the original assistant event under one matching read scope can offer image references", () => {
  const show = (grants, row = event) => originalImages(agent, session, row, grants);
  for (const grants of [undefined, [], [read, read], [{ ...read, capabilities: ["send"] }],
    [{ ...read, target: { agent: "other", session } }], [{ ...read, target: { agent, session: "other" } }]]) {
    assert.deepEqual(show(grants), []);
  }
  for (const change of [{ kind: "user_message" }, { session: "other" }, { id: "" }, { artifacts: undefined }]) {
    assert.deepEqual(show([read], { ...event, ...change }), []);
  }
  const images = show([read]);
  const second = images[1];
  const source = { agent, session, event: event.id, artifact: "b&version=8", version: read.version };
  assert.deepEqual(second, { id: source.artifact, bytes: 1000, mime: "image/png", name: "same-name.png", source });
  assert.deepEqual(imageQuote(second, 1), { source, name: second.name, number: 2 });
  assert.equal(canReadImage(source, [read]), true);
  assert.equal(canReadImage(source, [{ ...read, version: 15 }]), false);
  assert.equal(canReadImage(source, [{ ...read, capabilities: [] }]), false);
  assert.equal(canReadImage(source, undefined), false);
  assert.deepEqual(originalImages(agent, session, { ...event, text: "" }, [read]), images);
});

test("only the user's explicit choice produces a thumbnail; model dependencies are private", () => {
  const photo = originalImages(agent, session, event, [read])[1];
  const item = { role: "user", imageSources: [photo.source] };
  const preview = chatImages(item)[0];
  assert.equal(imagePath(preview), imagePath(photo));
  assert.deepEqual(imageQuote(preview, 0).source, photo.source);
  assert.equal(preview.mime, undefined);
  assert.deepEqual(chatImages({ ...item, role: "assistant" }), []);
  assert.deepEqual(chatImages({ ...item, role: "assistant", images: [photo] }), [photo]);
  assert.deepEqual(chatImages({ ...item, dialogue: { excluded: true } }), []);
});

test("an interrupted turn can show an image without becoming a completed reply", () => {
  const interrupted = { ...event, phase: undefined, partial: true };
  assert.equal(originalImages(agent, session, interrupted, [read]).length, 2);
  assert.equal(latestAgentTurn([event, interrupted]).reply, undefined);
  assert.equal(latestAgentTurn([event]).reply, event);
});

test("artifact reads encode each identifier once and never use a path or a token from metadata", () => {
  const image = originalImages(agent, session, event, [read])[1];
  const url = new URL(imagePath(image), "https://viewer.invalid");
  assert.equal(url.pathname, "/v1/artifacts");
  assert.deepEqual(Object.fromEntries(url.searchParams), { agent, session, event: event.id, artifact: image.id, version: "14" });
  assert.equal(url.searchParams.size, 5);
  assert.equal(url.hash, "");
  assert.equal(imagePath({ id: "legacy/id" }), "/v1/media/legacy%2Fid");
  assert.equal(imageQuote({ id: "legacy/id" }, 0), undefined);
});

test("the desktop and workbench send the selected pointer only and keep text-only requests unchanged", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://viewer.invalid/v1/assistant/messages");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer demo");
    requests.push(JSON.parse(init.body));
    return Response.json({ item: {} });
  });
  const api = createRelayApi({ server: "https://viewer.invalid/", token: "demo" });
  const quote = imageQuote(originalImages(agent, session, event, [read])[1], 1);
  const text = "请按这张继续";
  await api.sendMessage(text, quote.source);
  await api.sendMessage("你好");
  assert.deepEqual(requests, [{ text, imageRef: quote.source }, { text: "你好" }]);
});
