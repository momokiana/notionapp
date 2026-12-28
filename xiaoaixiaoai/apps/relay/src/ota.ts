import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

// Expo Updates protocol v1. The relay has no signing key. Serve the exact bytes
// signed at build time, and never use an account, token or query to select code.
export async function serveOta(req: IncomingMessage, res: ServerResponse, path: string, releasesDir?: string) {
  if (!releasesDir || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(404).end();
    return;
  }
  const root = join(releasesDir, "ota");
  const head = req.method === "HEAD";
  const manifest = path === "/v1/ota/manifest";
  try {
    if (manifest) {
      res.setHeader("Expo-Protocol-Version", "1");
      res.setHeader("Expo-Sfv-Version", "0");
      res.setHeader("Cache-Control", "private, no-store");
      const version = req.headers["expo-runtime-version"];
      if (req.headers["expo-platform"] !== "android" || typeof version !== "string" ||
          !/^\d{1,6}\.\d{1,3}\.\d{1,3}$/.test(version)) {
        res.writeHead(204).end();
        return;
      }
      const packet = JSON.parse(await readFile(join(root, version + ".json"), "utf8"));
      const update = JSON.parse(packet.body);
      if (update.runtimeVersion !== version || typeof packet.signature !== "string" ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(packet.signature)) throw new Error("Invalid OTA packet");
      if (req.headers["expo-current-update-id"] === update.id) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/expo+json; charset=utf-8",
        "Content-Length": Buffer.byteLength(packet.body),
        "Expo-Signature": 'sig="' + packet.signature + '", keyid="main", alg="rsa-v1_5-sha256"',
      });
      res.end(head ? undefined : packet.body);
      return;
    }
    const asset = /^\/v1\/ota\/assets\/([a-f0-9]{64})$/.exec(path);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    const file = await open(join(root, "assets", asset[1]!), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error("Invalid OTA asset");
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": info.size,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      });
      if (head) res.end();
      else await pipeline(file.createReadStream(), res);
    } finally {
      await file.close();
    }
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    res.writeHead(!missing ? 503 : manifest ? 204 : 404).end();
  }
}
