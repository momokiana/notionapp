/** Sign Expo Updates v1 payloads offline. Only public content goes to the relay. */
import { createHash, randomUUID, sign, verify, X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  xml: "application/xml", ttf: "font/ttf", otf: "font/otf", hbc: "application/javascript", js: "application/javascript" };

export function otaOrigin(raw) {
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Expected the public HTTPS relay base, without credentials, query or fragment");
  }
  return parsed.href.replace(/\/+$/, "");
}

// Deliberately conservative. A native module, dependency, config plugin or
// embedded font change must ship with a new binary and runtime version.
export function nativeDigest(mobile) {
  const hash = createHash("sha256");
  function add(name) {
    const file = join(mobile, name);
    hash.update(name + "\0").update(createHash("sha256").update(readFileSync(file)).digest());
  }
  function walk(folder) {
    for (const item of readdirSync(join(mobile, folder), { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : 1)) {
      if ([".cxx", ".gradle", "build", "node_modules"].includes(item.name)) continue;
      const name = folder + "/" + item.name;
      if (item.isDirectory()) walk(name);
      else if (item.isFile()) add(name);
    }
  }
  for (const name of ["app.json", "package.json", "pnpm-lock.yaml", "assets/ota.pem", "metro.config.js"]) add(name);
  for (const folder of ["plugins", "modules", "assets/fonts", "assets/brand"]) walk(folder);
  return hash.digest("hex");
}

export function buildOta({ mobile, exported, output, version, origin, key }) {
  const base = otaOrigin(origin);
  const { expo } = json(join(mobile, "app.json"));
  if (expo.version !== version || expo.runtimeVersion?.policy !== "appVersion" ||
      !/^\d{1,6}\.\d{1,3}\.\d{1,3}$/.test(version)) throw new Error("APK runtime version mismatch");
  const { bundle, assets } = json(join(exported, "metadata.json")).fileMetadata.android;
  const id = randomUUID();
  const dir = join(output, id);
  mkdirSync(join(dir, "assets"), { recursive: true });
  function asset(path, ext, launch = false) {
    const bytes = readFileSync(join(exported, path));
    const digest = createHash("sha256").update(bytes).digest();
    const name = digest.toString("hex");
    writeFileSync(join(dir, "assets", name), bytes);
    return {
      key: launch ? name : basename(path), hash: digest.toString("base64url"),
      contentType: mime[ext] ?? "application/octet-stream", fileExtension: "." + ext,
      url: base + "/v1/ota/assets/" + name,
    };
  }
  const body = JSON.stringify({
    id, createdAt: new Date().toISOString(), runtimeVersion: version,
    launchAsset: asset(bundle, bundle.split(".").at(-1), true),
    assets: assets.map(({ path, ext }) => asset(path, ext)),
    metadata: {}, extra: { expoClient: expo },
  });
  const cert = new X509Certificate(readFileSync(join(mobile, expo.updates.codeSigningCertificate)));
  const signature = sign("sha256", Buffer.from(body), readFileSync(key));
  if (!verify("sha256", Buffer.from(body), cert.publicKey, signature) ||
      Date.now() < Date.parse(cert.validFrom) || Date.now() >= Date.parse(cert.validTo)) {
    throw new Error("OTA signing certificate mismatch or outside validity period");
  }
  writeFileSync(join(dir, "packet.json"), JSON.stringify({ body, signature: signature.toString("base64") }));
  writeFileSync(join(dir, "native.sha256"), nativeDigest(mobile) + "\n");
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mobile, exported, output, version, key] = process.argv.slice(2);
  console.log(buildOta({ mobile, exported, output, version, key, origin: process.env.XIAOAI_OTA_ORIGIN }));
}
