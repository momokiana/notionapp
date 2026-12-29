import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { detectAutoTestScope, parseReleaseArgs } from "../release.mjs";
import { surfaceManifest } from "../surfaces.mjs";

test("all server packs rebuild both browser clients and phone-only OTA remains isolated", () => {
  assert.equal(parseReleaseArgs(["--publish", "1.0.0"]).buildWeb, true);
  assert.equal(parseReleaseArgs(["--build-only", "1.0.0"]).buildWeb, true);
  assert.equal(parseReleaseArgs(["--publish", "--ota-only", "1.0.0"]).buildWeb, false);
  assert.equal(detectAutoTestScope(["apps/mobile/src/home.ts", "apps/web/src/App.tsx"]), "all");
});

test("a release cannot combine mismatched native and browser versions or independent App bundles", t => {
  const root = mkdtempSync(join(tmpdir(), "surfaces-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof data === "string" ? data : JSON.stringify(data));
  };
  const version = "1.0.0";
  for (const dir of [".", "apps/web", "apps/relay", "apps/hostd", "packages/protocol", "packages/update"])
    put(dir + "/package.json", { version });
  put("apps/mobile/app.json", { expo: { version } });
  const entry = file => ({ file, isEntry: true, imports: ["shared"] });
  const chunks = { "index.html": entry("assets/home.js"), "src/workbench.tsx": entry("workbench.js"),
    shared: { name: "App", file: "assets/both.js" } };
  const dist = "apps/web/dist/";
  for (const { file } of Object.values(chunks)) put(dist + file, version);
  put(dist + "index.html", "assets/home.js");
  const build = () => {
    put(dist + ".vite/manifest.json", chunks);
    return surfaceManifest(root, "/app/workbench.js");
  };
  assert.equal(build().android, version);
  assert.equal(build().hashes["app/workbench.js"].length, 64);
  chunks["src/workbench.tsx"].imports = [];
  assert.throws(build, /shared App/);
  put("apps/mobile/app.json", { expo: { version: "0.9.9" } });
  assert.throws(build, /Android/);
});
