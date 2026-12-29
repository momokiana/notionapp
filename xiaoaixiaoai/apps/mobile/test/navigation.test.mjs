import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { getRoutes } from "expo-router/build/getRoutes.js";

test("menu destinations open on the root stack, outside the tab redirect", () => {
  // Use the real route files without loading React Native components in Node.
  const context = () => ({ default: () => null });
  context.keys = () => readdirSync(new URL("../src/app/", import.meta.url), { recursive: true })
    .filter((file) => /\.[jt]sx?$/.test(file))
    .map((file) => "./" + file.replaceAll("\\", "/"));
  const root = getRoutes(context, { platform: "android", ignoreEntryPoints: true, skipGenerated: true });
  const tabs = root.children.find((node) => node.route === "(tabs)");
  assert.ok(!root.children.some(node => node.route === "permissions"));
  assert.deepEqual(tabs.children.map(node => node.route).sort(), ["activity", "index"]);
  assert.ok(!root.children.some(node => node.route === "work"));
  for (const route of ["settings", "devices", "agents", "progress", "affairs", "messages"]) {
    assert.ok(root.children.some((node) => node.route === route), `Missing stack screen /${route}`);
    assert.ok(!tabs.children.some((node) => node.route === route), `Unexpected tab /${route}`);
  }
});
