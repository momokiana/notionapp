import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { MEDIA_LIMITS, type ClientFrame, type ServerFrame } from "@xiaoaixiaoai/protocol";
import { Host } from "../src/host.ts";
import { detectImageMime, readSafeImage } from "../src/media.ts";
import { RuntimeSessions } from "../src/runtime-sessions.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "xiaoaixiaoai-media-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

test("detectImageMime identifies PNG, JPEG, GIF, WEBP from magic bytes", () => {
  assert.equal(detectImageMime(PNG_1X1), "image/png");
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), "image/jpeg");
  assert.equal(detectImageMime(Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1")), "image/gif");
  assert.equal(detectImageMime(Buffer.from("RIFF\x18\x00\x00\x00WEBPVP8 ", "latin1")), "image/webp");
  assert.equal(detectImageMime(Buffer.from("<svg></svg>", "utf8")), null);
  assert.equal(detectImageMime(Buffer.from("not an image")), null);
});

test("readSafeImage reads relative and file:// images inside cwd and rejects spoofed payloads", async () => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, "work");
    const sub = join(cwd, "out");
    mkdirSync(sub, { recursive: true });
    const pngPath = join(sub, "hero.png");
    const fakePng = join(sub, "fake.png");
    writeFileSync(pngPath, PNG_1X1);
    writeFileSync(fakePng, "console.log('not an image');");

    const fromRel = await readSafeImage("out/hero.png", { cwd });
    assert.equal(fromRel.name, "hero.png");
    assert.equal(fromRel.mime, "image/png");
    assert.equal(fromRel.bytes, PNG_1X1.length);
    assert.deepEqual(Buffer.from(fromRel.data, "base64"), PNG_1X1);

    const fromUri = await readSafeImage(pathToFileURL(pngPath).href, { cwd });
    assert.equal(fromUri.name, "hero.png");
    assert.equal(fromUri.mime, "image/png");

    await assert.rejects(() => readSafeImage(fakePng, { cwd }), /JPEG、PNG、WebP 或 GIF/);
  });
});

test("readSafeImage rejects symlinks escaping allowed roots and oversized files", async () => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, "work");
    const outside = join(dir, "outside");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outsidePng = join(outside, "secret.png");
    writeFileSync(outsidePng, PNG_1X1);
    const linkInCwd = join(cwd, "escape.png");
    symlinkSync(outsidePng, linkInCwd);

    await assert.rejects(() => readSafeImage(linkInCwd, { cwd, extraRoots: [] }), /允许的工作目录/);

    const bigPng = join(cwd, "big.png");
    writeFileSync(bigPng, Buffer.concat([PNG_1X1, Buffer.alloc(64)]));
    await assert.rejects(
      () => readSafeImage(bigPng, { cwd, extraRoots: [], maxBytes: 16 }),
      /图片太大了/,
    );
  });
});

test("Host media.get returns base64 PNG inside agent cwd, rejects outside paths, and reports missing files", async () => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, "project");
    mkdirSync(cwd, { recursive: true });
    const outPath = join(cwd, "render.png");
    writeFileSync(outPath, PNG_1X1);

    const host = new Host({
      config: { server: "http://127.0.0.1:1", token: "tok", deviceId: "dev1", name: "TestPC" },
      log: () => {},
    });
    host.filesDir = join(dir, "files");
    host.agents = [
      {
        key: "dev1/herdr:a1",
        deviceId: "dev1",
        source: "herdr",
        localId: "a1",
        harness: "claude-code",
        isShell: false,
        title: "Artwork",
        cwd,
        status: "done",
        updatedAt: Date.now(),
      },
    ];

    const mediaGet = (host as any).handlers["media.get"] as (p: {
      agent?: string;
      path: string;
    }) => Promise<{ name: string; mime: string; bytes: number; data: string }>;

    const ok = await mediaGet({ agent: "dev1/herdr:a1", path: "render.png" });
    assert.equal(ok.name, "render.png");
    assert.equal(ok.mime, "image/png");
    assert.equal(ok.bytes, PNG_1X1.length);
    assert.ok(ok.bytes <= MEDIA_LIMITS.fileBytes);
    assert.deepEqual(Buffer.from(ok.data, "base64"), PNG_1X1);

    await assert.rejects(
      () => mediaGet({ agent: "dev1/herdr:a1", path: "missing.png" }),
      (err: any) => err?.code === "not_found",
    );

    await assert.rejects(
      () => mediaGet({ agent: "dev1/herdr:a1", path: process.execPath }),
      (err: any) => err?.code === "forbidden",
    );
  });
});

test("runtime-only media requires relay authorization, a shared session, and an explicit output directory", async () => {
  await withTempDir(async (dir) => {
    const outputs = join(dir, "exports");
    mkdirSync(outputs);
    const allowed = join(outputs, "成品图.png");
    const outside = join(dir, "outside.png");
    writeFileSync(allowed, PNG_1X1);
    writeFileSync(outside, PNG_1X1);
    const escape = join(outputs, "escape.png");
    symlinkSync(outside, escape);
    const agent = "dev1/runtime:dsh:project:session";

    function rpcWith(imageOutputDirs: string[]) {
      const runtimeSessions = new RuntimeSessions("phone", {}, join(dir, "dispatch"), {
        publishAgents: true,
        allowAssistant: true,
        imageOutputDirs,
      });
      const host = new Host({
        config: { server: "http://127.0.0.1:1", token: "tok", deviceId: "dev1", name: "TestPC" },
        allow: ["phone"],
        runtimeOnly: true,
        readOnly: true,
        runtimeSessions,
        log: () => {},
      });
      host.agents = [{
        key: agent,
        deviceId: "dev1",
        source: "runtime",
        localId: "dsh:project:session",
        harness: "dsh",
        isShell: false,
        title: "Shared project",
        status: "done",
        updatedAt: 0,
      }];
      const transport = host as unknown as {
        send(frame: ClientFrame): void;
        handleRpc(frame: Extract<ServerFrame, { type: "rpc" }>): Promise<void>;
      };
      return async (from: string, target: string, path: string) => {
        const replies: ClientFrame[] = [];
        transport.send = (frame) => { replies.push(frame); };
        await transport.handleRpc({ type: "rpc", id: "read", from, method: "media.get", params: { agent: target, path } });
        const reply = replies[0];
        assert.equal(reply?.type, "rpc_result");
        return reply;
      };
    }

    const fetch = rpcWith([outputs]);
    const ok = await fetch("relay", agent, allowed);
    assert.deepEqual(ok.result, { name: "成品图.png", mime: "image/png", bytes: PNG_1X1.length, data: PNG_1X1.toString("base64") });
    assert.equal((await fetch("phone", agent, allowed)).error?.code, "forbidden");
    assert.equal((await fetch("relay", "unknown-session", allowed)).error?.code, "not_found");
    assert.equal((await fetch("relay", agent, outside)).error?.code, "forbidden");
    assert.equal((await fetch("relay", agent, escape)).error?.code, "forbidden");
    assert.equal((await rpcWith([])("relay", agent, allowed)).error?.code, "forbidden");
  });
});
