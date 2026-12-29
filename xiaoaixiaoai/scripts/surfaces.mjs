import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Only build output is published. No build directories, origins or local
// configuration belong in the manifest served to clients.
export function surfaceManifest(root, adminHtml) {
  const read = p => readFileSync(resolve(root, p));
  const json = p => JSON.parse(read(p));
  const hash = data => createHash("sha256").update(data).digest("hex");
  const version = json("package.json").version;
  for (const path of ["apps/web", "apps/hostd", "apps/relay", "packages/protocol", "packages/update"]) {
    if (json(path + "/package.json").version !== version) throw Error("Version mismatch in " + path);
  }
  if (json("apps/mobile/app.json").expo.version !== version) throw Error("Android version mismatch");
  const dir = "apps/web/dist/";
  const manifest = json(dir + ".vite/manifest.json");
  const web = manifest["index.html"], desk = manifest["src/workbench.tsx"];
  if (!web?.isEntry || !desk?.isEntry || desk.file !== "workbench.js" ||
      !adminHtml.includes("/app/workbench.js") || !read(dir + "index.html").includes(web.file))
    throw Error("Missing desktop or workbench entry");
  const common = web.imports?.find(key => desk.imports?.includes(key) && manifest[key]?.src === "src/App.tsx")
    ?? web.imports?.find(key => desk.imports?.includes(key) && manifest[key]?.name === "App");
  if (!common || !read(dir + manifest[common].file).includes(version) || !read(dir + desk.file).includes(version))
    throw Error("Both entries must use the current shared App");
  const hashes = { admin: hash(adminHtml), "app/": hash(read(dir + "index.html")) };
  for (const chunk of Object.values(manifest)) {
    for (const file of [chunk.file, ...chunk.css ?? [], ...chunk.assets ?? []]) {
      if (!/^(?:assets\/)?[a-zA-Z0-9_.-]+$/.test(file)) throw Error("Invalid asset");
      hashes["app/" + file] = hash(read(dir + file));
    }
  }
  return { version, android: version, desktop: web.file, workbench: desk.file, shared: manifest[common].file, hashes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { adminPage } = await import("../apps/relay/src/admin.ts");
  const manifest = surfaceManifest(process.cwd(), adminPage());
  writeFileSync("apps/web/dist/surfaces.json", JSON.stringify(manifest) + "\n");
  writeFileSync("apps/web/dist/surfaces.sha256", Object.entries(manifest.hashes)
    .map(([url, digest]) => digest + "  " + url).join("\n") + "\n");
  console.log("==> Verified Android, desktop & workbench v" + manifest.version);
}
