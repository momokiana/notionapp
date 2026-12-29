#!/usr/bin/env node
/**
 * One-command release runner for 小爱小爱.
 *
 * Keeps fast checks, Android APK build, and server bundling inside WSL ext4
 * (using an isolated disk TMPDIR so /tmp tmpfs exhaustion never breaks Gradle),
 * delta-syncs APKs to the relay via rsync, and runs GitHub release + relay/local
 * rollout concurrently.
 *
 * Machine-specific settings are loaded from gitignored `.env.release` (at the
 * xiaoaixiaoai root), `~/.config/xiaoaixiaoai/release.env`, or process.env.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(HERE, "..");
export const REPO_ROOT = resolve(PROJECT_ROOT, "..");
const WSL_WORKER_SCRIPT = join(HERE, "release-wsl.sh");

const HELP_TEXT = `Usage: node scripts/release.mjs --version <X.Y.Z> [options]

Modes (pick one; defaults to --dry-run if omitted):
  --build-only          Stamp version, run checks, build APK/tarball + SHA256SUMS
  --publish             Full release: build + git commit/tag/push + GitHub + relay + local
  --dry-run             Validate config/env and print planned steps without changes
  --check               Alias for --dry-run

Options:
  --version <X.Y.Z>     Target semver (leading "v" optional; also accepted positionally)
  --tests <scope>       auto | all | mobile | server | none  (default: auto)
  --prebuild            Force expo prebuild --platform android --no-install
  --ota                 Also sign and publish a compatible Expo update with the APK
  --ota-only            Sign JS/assets for an existing APK, without git, APK or service changes
  --build-web           Build both Web entries (automatic with every server archive)
  --no-apk              Skip Android APK build and upload
  --no-tarball          Skip server/hostd tarball pack and upload
  --refresh-downloads <apk-sha256>
                        Repack downloads for the current release using its signed APK.
                        Keep the running relay and local daemons in place.
  --skip-git            In --publish, skip git commit/tag/push
  --skip-github         In --publish, skip gh release create/upload
  --skip-relay          In --publish, skip relay rsync deploy
  --skip-local          In --publish, skip WSL & Windows hostd upgrade
  --allow-dirty         Allow git commit even when unrelated untracked files exist
  --commit-msg <text>   Commit message (default: "chore(release): v<version>")
  --notes <text>        GitHub release notes (default: generated summary)
  --notes-file <path>   Read GitHub release notes from file
  --env-file <path>     Extra .env config file (default: .env.release)
  -h, --help            Show this help
`;

/** Parse and validate semantic version and derive Android versionCode. */
export function parseSemver(raw) {
  const version = String(raw ?? "").trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  if (!m) {
    throw new Error(`Invalid semver "${raw}". Expected <major.minor.patch[-pre]>.`);
  }
  const [major, minor, patch] = m.slice(1).map(Number);
  if (minor > 999 || patch > 999) {
    throw new Error("minor and patch must stay below 1000 (shared Android versionCode)");
  }
  return {
    version,
    major,
    minor,
    patch,
    versionCode: Math.max(1, major * 1_000_000 + minor * 1_000 + patch),
  };
}

/** Parse KEY=VALUE lines from an env file without mutating process state. */
export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Load release config from process.env, explicit --env-file, .env.release, and user config. */
export function loadReleaseEnv(projectRoot = PROJECT_ROOT, { envFile, baseEnv = process.env, home = homedir() } = {}) {
  const candidates = [
    join(home, ".config", "xiaoaixiaoai", "release.env"),
    join(projectRoot, ".env.release"),
  ];
  if (envFile) candidates.push(resolve(envFile));

  const merged = {};
  const loadedFiles = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    Object.assign(merged, parseEnvText(readFileSync(file, "utf8")));
    loadedFiles.push(file);
  }
  // Ambient environment variables override file defaults.
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) merged[k] = v;
  }
  return { env: merged, loadedFiles };
}

/** Convert a Windows drive path (D:\foo) to a WSL /mnt/d/foo path; keep POSIX paths as-is. */
export function toWslPath(inputPath) {
  const raw = String(inputPath ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("/")) return raw;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(raw);
  if (m) {
    const rest = m[2].replace(/\\/g, "/").replace(/\/+$/, "");
    return `/mnt/${m[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  return raw.replace(/\\/g, "/");
}

/** Determine minimal safe test scope from workspace-relative changed paths. */
export function detectAutoTestScope(changedFiles) {
  const files = (changedFiles ?? [])
    .map((p) => String(p).replace(/\\/g, "/").replace(/^xiaoaixiaoai\//, "").trim())
    .filter(Boolean);
  if (files.length === 0) return "all";

  let hasMobile = false;
  let hasServer = false;
  for (const f of files) {
    if (f.startsWith("apps/mobile/")) {
      hasMobile = true;
    } else if (
      f.startsWith("packages/") ||
      f.startsWith("apps/hostd/") ||
      f.startsWith("apps/relay/") ||
      f.startsWith("apps/web/") ||
      f.startsWith("scripts/") ||
      f === "package.json" ||
      f === "pnpm-lock.yaml"
    ) {
      hasServer = true;
    }
  }
  if (hasMobile && hasServer) return "all";
  if (hasMobile) return "mobile";
  if (hasServer) return "server";
  return "all";
}

/** Parse CLI flags into normalized options. */
export function parseReleaseArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      version: { type: "string" },
      "build-only": { type: "boolean", default: false },
      publish: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      tests: { type: "string", default: "auto" },
      prebuild: { type: "boolean", default: false },
      ota: { type: "boolean", default: false },
      "ota-only": { type: "boolean", default: false },
      "build-web": { type: "boolean", default: false },
      "no-apk": { type: "boolean", default: false },
      "no-tarball": { type: "boolean", default: false },
      "refresh-downloads": { type: "string" },
      "skip-git": { type: "boolean", default: false },
      "skip-github": { type: "boolean", default: false },
      "skip-relay": { type: "boolean", default: false },
      "skip-local": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "commit-msg": { type: "string" },
      notes: { type: "string" },
      "notes-file": { type: "string" },
      "env-file": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) return { help: true };

  const dryRun = values["dry-run"] || values.check;
  if (values["build-only"] && values.publish) {
    throw new Error("Conflicting mode flags: --build-only, --publish. Pick only one.");
  }
  const targetMode = values.publish ? "publish" : values["build-only"] ? "build-only" : "publish";
  const mode = dryRun || (!values["build-only"] && !values.publish) ? "dry-run" : targetMode;

  const rawVersion = values.version ?? positionals[0];
  if (!rawVersion) {
    throw new Error("Missing --version <X.Y.Z> (or positional version). Pass --help for usage.");
  }
  const semver = parseSemver(rawVersion);
  const refresh = values["refresh-downloads"]?.toLowerCase();
  const otaOnly = values["ota-only"];
  const ota = values.ota || otaOnly;
  if (ota && (refresh !== undefined || !/^\d{1,6}\.\d{1,3}\.\d{1,3}$/.test(semver.version) ||
    (otaOnly && (values.ota || values.prebuild || values["build-web"])) ||
    (!otaOnly && values["no-apk"]) || (targetMode === "publish" && values["skip-relay"]))) {
    throw new Error("OTA requires a stable release and relay. Use --ota with an APK or --ota-only for an existing build.");
  }
  if (refresh !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(refresh)) throw new Error("--refresh-downloads requires the signed APK SHA-256");
    if (values["no-apk"] || values["no-tarball"] || values.prebuild) {
      throw new Error("--refresh-downloads requires both artifacts and cannot prebuild");
    }
  }

  const allowedTests = new Set(["auto", "all", "mobile", "server", "none"]);
  if (!allowedTests.has(values.tests)) {
    throw new Error(`Invalid --tests "${values.tests}". Expected auto|all|mobile|server|none.`);
  }

  return {
    help: false,
    mode,
    targetMode,
    ...semver,
    tests: values.tests,
    ota,
    otaOnly,
    prebuild: values.prebuild || values.ota,
    buildWeb: values["build-web"] || (!otaOnly && !values["no-tarball"]),
    buildApk: !otaOnly && !values["no-apk"],
    buildTarball: !otaOnly && !values["no-tarball"],
    skipGit: otaOnly || values["skip-git"],
    skipGithub: otaOnly || values["skip-github"],
    skipRelay: values["skip-relay"],
    refresh,
    skipLocal: otaOnly || !!refresh || values["skip-local"],
    allowDirty: values["allow-dirty"],
    commitMsg: values["commit-msg"],
    notes: values.notes,
    notesFile: values["notes-file"],
    envFile: values["env-file"],
  };
}

/** Validate required environment configuration for the requested release plan. */
export function validatePlan(opts, env) {
  const effectiveMode = opts.targetMode ?? opts.mode;
  const required = ["XIAOAI_WSL_USER", "XIAOAI_WSL_BUILD_DIR", "XIAOAI_WSL_TMP_DIR", "XIAOAI_WSL_NODE_BIN"];
  if (opts.ota) required.push("XIAOAI_OTA_ORIGIN");
  if (opts.buildApk) {
    required.push("XIAOAI_WSL_JAVA_HOME", "XIAOAI_WSL_ANDROID_HOME", "XIAOAI_WSL_GRADLE_USER_HOME", "XIAOAI_WSL_SIGNING_JSON");
  }
  if (effectiveMode === "publish" && !opts.skipRelay) {
    required.push(
      "XIAOAI_RELAY_SSH_TARGET",
      "XIAOAI_RELAY_SSH_KEY",
      "XIAOAI_RELAY_APP_DIR",
      "XIAOAI_RELAY_STORAGE_DIR",
      "XIAOAI_RELAY_SERVICE",
      "XIAOAI_RELAY_HEALTH_URL",
    );
  }
  if (effectiveMode === "publish" && !opts.skipLocal) {
    required.push("XIAOAI_WSL_HOSTD_DIR", "XIAOAI_WSL_HOSTD_SERVICE");
  }

  const missing = required.filter((k) => !String(env[k] ?? "").trim());
  const warnings = [];
  if (effectiveMode === "publish" && !opts.skipRelay && env.XIAOAI_RELAY_SSH_KEY && !existsSync(env.XIAOAI_RELAY_SSH_KEY) && !env.XIAOAI_RELAY_SSH_KEY.startsWith("/")) {
    warnings.push(`SSH key not found on host path: ${env.XIAOAI_RELAY_SSH_KEY}`);
  }
  return { ok: missing.length === 0, missing, warnings };
}

function readEffectiveVersionCode(semver) {
  try {
    const app = JSON.parse(readFileSync(join(PROJECT_ROOT, "apps/mobile/app.json"), "utf8"));
    const pinned = app?.expo?.android?.versionCode;
    if (typeof pinned === "number" && Number.isFinite(pinned)) return pinned;
  } catch {
    // Fall back to derived semver code.
  }
  return semver.versionCode;
}

function readGitRepoInfo() {
  const status = spawnSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" });
  if (status.status !== 0) {
    return { ok: false, changed: [], untracked: [], trackedModified: [] };
  }
  const lines = status.stdout.split(/\r?\n/).filter(Boolean);
  const changed = [];
  const untracked = [];
  const trackedModified = [];
  for (const line of lines) {
    const code = line.slice(0, 2);
    const file = line.slice(3).trim();
    changed.push(file);
    if (code === "??") untracked.push(file);
    else trackedModified.push(file);
  }
  return { ok: true, changed, untracked, trackedModified };
}

function readDefaultRepo() {
  try {
    const proto = readFileSync(join(PROJECT_ROOT, "packages/protocol/src/index.ts"), "utf8");
    const m = /RELEASE_REPO[^=]*=\s*"([^"]+)"/.exec(proto);
    if (m) return m[1];
  } catch {
    // Ignore read error.
  }
  return "momokiana/notionapp";
}

function formatDuration(ms) {
  const s = ms / 1000;
  return s >= 60 ? `${Math.floor(s / 60)}m${(s % 60).toFixed(1)}s` : `${s.toFixed(1)}s`;
}

function runSyncChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with code ${res.status}`);
  }
  return res;
}

function runCapture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  return res;
}

function pumpTaggedLines(tag, stream, dest) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      dest.write(`[${tag}] ${line}\n`);
    }
  });
  stream.on("end", () => {
    if (buf.length > 0) dest.write(`[${tag}] ${buf.replace(/\r$/, "")}\n`);
  });
}

/** Stream child stdout/stderr line-by-line with a tag prefix so parallel stages stay readable. */
function runAsyncTagged(tag, cmd, args, { input, ...opts } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const stdio = [input === undefined ? "ignore" : "pipe", "pipe", "pipe"];
    const child = spawn(cmd, args, { stdio, ...opts });
    if (input !== undefined) child.stdin.end(input);
    pumpTaggedLines(tag, child.stdout, process.stdout);
    pumpTaggedLines(tag, child.stderr, process.stderr);
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`[${tag}] ${cmd} exited with code ${code}`));
    });
  });
}

/** Build minimal argv for wsl.exe without complex inner quoting. */
export function buildWslSpawnArgs(env, user) {
  const args = [];
  if (env.XIAOAI_WSL_DISTRO) args.push("-d", env.XIAOAI_WSL_DISTRO);
  args.push("-u", user, "--", "bash", "-s");
  return args;
}

/** Build an LF-normalized bash-s bootstrap that runs the worker from disk so heredocs keep stdin free. */
export function buildWslBootstrap(scriptLf, subcommand) {
  const marker = `__XIAOAI_WSL_WORKER_${randomBytes(8).toString("hex")}__`;
  if (!/^[A-Za-z0-9_-]+$/.test(subcommand)) {
    throw new Error(`Invalid WSL subcommand: ${subcommand}`);
  }
  return [
    "set -euo pipefail",
    'if [ "$(id -u)" -eq 0 ] && [ -n "${XIAOAI_WSL_USER:-}" ] && [ ! -d "$XIAOAI_WSL_TMP_DIR" ]; then',
    '  install -d -o "$XIAOAI_WSL_USER" -m 700 "$XIAOAI_WSL_TMP_DIR"',
    "else",
    '  mkdir -p "$XIAOAI_WSL_TMP_DIR"',
    "fi",
    'w=$(mktemp "$XIAOAI_WSL_TMP_DIR/.release-wsl.XXXXXX.sh")',
    'trap \'rm -f "$w"\' EXIT',
    `cat > "$w" <<'${marker}'`,
    scriptLf.replace(/\r\n/g, "\n").replace(/\n+$/, ""),
    marker,
    `bash "$w" ${subcommand}`,
    "",
  ].join("\n");
}

function wslWorkerEnv(opts, env, resolvedTestScope, effectiveVersionCode) {
  const sshKeyWsl = env.XIAOAI_RELAY_SSH_KEY ? toWslPath(env.XIAOAI_RELAY_SSH_KEY) : "";
  const sshConfigWsl = env.XIAOAI_RELAY_SSH_CONFIG ? toWslPath(env.XIAOAI_RELAY_SSH_CONFIG) : "";
  return {
    ...process.env,
    WSLENV: [
      ...(process.env.WSLENV ?? "").split(":").filter(Boolean),
      "XIAOAI_SRC_WSL/u",
      "XIAOAI_WSL_USER/u",
      "XIAOAI_WSL_BUILD_DIR/u",
      "XIAOAI_WSL_TMP_DIR/u",
      "XIAOAI_WSL_NODE_BIN/u",
      "XIAOAI_WSL_JAVA_HOME/u",
      "XIAOAI_WSL_ANDROID_HOME/u",
      "XIAOAI_WSL_GRADLE_USER_HOME/u",
      "XIAOAI_WSL_MAVEN_PROXY/u",
      "XIAOAI_WSL_SIGNING_JSON/u",
      "XIAOAI_RELEASE_VERSION/u",
      "XIAOAI_RELEASE_VERSION_CODE/u",
      "XIAOAI_TEST_SCOPE/u",
      "XIAOAI_BUILD_APK/u",
      "XIAOAI_BUILD_OTA/u",
      "XIAOAI_READ_RUNTIMES/u",
      "XIAOAI_OTA_ORIGIN/u",
      "XIAOAI_WSL_OTA_KEY/u",
      "XIAOAI_REFRESH_APK_SHA256/u",
      "XIAOAI_BUILD_TARBALL/u",
      "XIAOAI_BUILD_WEB/u",
      "XIAOAI_FORCE_PREBUILD/u",
      "XIAOAI_RELAY_SSH_TARGET/u",
      "XIAOAI_RELAY_SSH_KEY_WSL/u",
      "XIAOAI_RELAY_SSH_CONFIG_WSL/u",
      "XIAOAI_RELAY_APP_DIR/u",
      "XIAOAI_RELAY_STORAGE_DIR/u",
      "XIAOAI_RELAY_SERVICE/u",
      "XIAOAI_RELAY_HEALTH_URL/u",
      "XIAOAI_WSL_HOSTD_DIR/u",
      "XIAOAI_WSL_HOSTD_SERVICE/u",
    ].join(":"),
    XIAOAI_SRC_WSL: toWslPath(PROJECT_ROOT),
    XIAOAI_WSL_USER: env.XIAOAI_WSL_USER ?? "",
    XIAOAI_WSL_BUILD_DIR: env.XIAOAI_WSL_BUILD_DIR ?? "",
    XIAOAI_WSL_TMP_DIR: env.XIAOAI_WSL_TMP_DIR ?? "",
    XIAOAI_WSL_NODE_BIN: env.XIAOAI_WSL_NODE_BIN ?? "",
    XIAOAI_WSL_JAVA_HOME: env.XIAOAI_WSL_JAVA_HOME ?? "",
    XIAOAI_WSL_ANDROID_HOME: env.XIAOAI_WSL_ANDROID_HOME ?? "",
    XIAOAI_WSL_GRADLE_USER_HOME: env.XIAOAI_WSL_GRADLE_USER_HOME ?? "",
    XIAOAI_WSL_MAVEN_PROXY: env.XIAOAI_WSL_MAVEN_PROXY ?? "",
    XIAOAI_WSL_SIGNING_JSON: env.XIAOAI_WSL_SIGNING_JSON ?? "",
    XIAOAI_RELEASE_VERSION: opts.version,
    XIAOAI_RELEASE_VERSION_CODE: String(effectiveVersionCode),
    XIAOAI_TEST_SCOPE: resolvedTestScope,
    XIAOAI_BUILD_APK: opts.buildApk ? "1" : "0",
    XIAOAI_BUILD_OTA: opts.ota ? "1" : "0",
    XIAOAI_READ_RUNTIMES: opts.mode === "publish" && !opts.skipRelay && opts.ota ? "1" : "0",
    XIAOAI_OTA_ORIGIN: env.XIAOAI_OTA_ORIGIN ?? "",
    XIAOAI_WSL_OTA_KEY: env.XIAOAI_WSL_OTA_KEY ?? "",
    XIAOAI_REFRESH_APK_SHA256: opts.refresh ?? "",
    XIAOAI_BUILD_TARBALL: opts.buildTarball ? "1" : "0",
    XIAOAI_BUILD_WEB: opts.buildWeb ? "1" : "0",
    XIAOAI_FORCE_PREBUILD: opts.prebuild ? "1" : "0",
    XIAOAI_RELAY_SSH_TARGET: env.XIAOAI_RELAY_SSH_TARGET ?? "",
    XIAOAI_RELAY_SSH_KEY_WSL: sshKeyWsl,
    XIAOAI_RELAY_SSH_CONFIG_WSL: sshConfigWsl,
    XIAOAI_RELAY_APP_DIR: env.XIAOAI_RELAY_APP_DIR ?? "",
    XIAOAI_RELAY_STORAGE_DIR: env.XIAOAI_RELAY_STORAGE_DIR ?? "",
    XIAOAI_RELAY_SERVICE: env.XIAOAI_RELAY_SERVICE ?? "",
    XIAOAI_RELAY_HEALTH_URL: env.XIAOAI_RELAY_HEALTH_URL ?? "",
    XIAOAI_WSL_HOSTD_DIR: env.XIAOAI_WSL_HOSTD_DIR ?? "",
    XIAOAI_WSL_HOSTD_SERVICE: env.XIAOAI_WSL_HOSTD_SERVICE ?? "",
  };
}

function runWslWorker(subcommand, workerEnv, user, tag) {
  const lfScript = readFileSync(WSL_WORKER_SCRIPT, "utf8");
  const bootstrap = buildWslBootstrap(lfScript, subcommand);
  const args = buildWslSpawnArgs({ XIAOAI_WSL_DISTRO: workerEnv.XIAOAI_WSL_DISTRO || process.env.XIAOAI_WSL_DISTRO }, user);
  if (tag) {
    return runAsyncTagged(tag, "wsl", args, { env: workerEnv, input: bootstrap });
  }
  const res = spawnSync("wsl", args, { env: workerEnv, input: bootstrap, stdio: ["pipe", "inherit", "inherit"] });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`release-wsl.sh ${subcommand} exited with code ${res.status}`);
  }
  return Promise.resolve();
}

function commitTagAndPush(opts, env, gitInfo) {
  if (!opts.skipGit) {
    const branchRes = runCapture("git", ["-C", REPO_ROOT, "rev-parse", "--abbrev-ref", "HEAD"]);
    if (branchRes.status !== 0) throw new Error("Failed to detect current git branch");
    const branch = branchRes.stdout.trim();
    if (!branch || branch === "HEAD") {
      throw new Error("Refusing to push from detached HEAD; checkout a branch first.");
    }
    if (gitInfo.untracked.length > 0 && !opts.allowDirty) {
      throw new Error(
        `Refusing to commit with untracked files present:\n  ${gitInfo.untracked.join("\n  ")}\nStage them intentionally or pass --allow-dirty.`,
      );
    }
    // Stage tracked changes inside xiaoaixiaoai only; never blindly stage untracked files.
    runSyncChecked("git", ["-C", REPO_ROOT, "add", "-u", "--", "xiaoaixiaoai"]);
    const diff = runCapture("git", ["-C", REPO_ROOT, "diff", "--cached", "--quiet"]);
    if (diff.status !== 0) {
      const msg = opts.commitMsg || `chore(release): v${opts.version}`;
      runSyncChecked("git", ["-C", REPO_ROOT, "commit", "-m", msg]);
    } else {
      console.log("==> No staged tracked changes to commit; tagging current HEAD");
    }
    const tag = `v${opts.version}`;
    runSyncChecked("git", ["-C", REPO_ROOT, "tag", tag]);

    const gitEnv = { ...process.env };
    if (env.XIAOAI_GIT_PROXY) {
      gitEnv.HTTP_PROXY = env.XIAOAI_GIT_PROXY;
      gitEnv.HTTPS_PROXY = env.XIAOAI_GIT_PROXY;
    }
    runSyncChecked("git", ["-C", REPO_ROOT, "push", "origin", branch], { env: gitEnv });
    runSyncChecked("git", ["-C", REPO_ROOT, "push", "origin", tag], { env: gitEnv });
  }
}

async function publishGithubRelease(opts, env, tag, files) {
  const repo = env.XIAOAI_GITHUB_REPO || readDefaultRepo();
  const ghEnv = { ...process.env };
  if (env.XIAOAI_GIT_PROXY) {
    ghEnv.HTTP_PROXY = env.XIAOAI_GIT_PROXY;
    ghEnv.HTTPS_PROXY = env.XIAOAI_GIT_PROXY;
  }
  const view = runCapture("gh", ["release", "view", tag, "--repo", repo], { env: ghEnv });
  if (view.status === 0) {
    await runAsyncTagged("github", "gh", ["release", "upload", tag, ...files, "--repo", repo, "--clobber"], { env: ghEnv });
    return;
  }
  const args = ["release", "create", tag, ...files, "--repo", repo, "--title", tag];
  if (opts.notesFile) args.push("--notes-file", resolve(opts.notesFile));
  else if (opts.notes) args.push("--notes", opts.notes);
  else args.push("--generate-notes");
  await runAsyncTagged("github", "gh", args, { env: ghEnv });
}

async function upgradeWindowsHostd(opts, env, tarPath, log) {
  if (process.platform !== "win32") return;
  const cmdPath = env.XIAOAI_WIN_HOSTD_CMD || join(process.env.LOCALAPPDATA || "", "Programs", "xiaoaixiaoai", "bin", "xiaoaixiaoai.cmd");
  if (!cmdPath || !existsSync(cmdPath)) {
    log(`Windows hostd CLI not found at ${cmdPath}; skipping Windows update.`);
    return;
  }
  await runAsyncTagged("win-hostd", "cmd.exe", ["/c", cmdPath, "update", "--from", tarPath]);
  await runAsyncTagged("win-hostd", "cmd.exe", ["/c", cmdPath, "version"]);

  const bridgeUrl = env.XIAOAI_LOCAL_BRIDGE_HEALTH_URL;
  if (bridgeUrl) {
    try {
      const res = await fetch(bridgeUrl, { signal: AbortSignal.timeout(2500) });
      const data = await res.json();
      log(`Local desktop bridge health: version=${data?.version ?? "?"} online=${data?.online ?? "?"}/${data?.devices ?? "?"}`);
    } catch {
      log(`Local desktop bridge not reachable at ${bridgeUrl}`);
    }
  }
  await runAsyncTagged("win-hostd", "cmd.exe", ["/c", cmdPath, "service", "status"]);
}

/** Run the release pipeline according to parsed options. */
export async function main(argv = process.argv.slice(2)) {
  const opts = parseReleaseArgs(argv);
  if (opts.help) {
    console.log(HELP_TEXT);
    return;
  }

  const { env, loadedFiles } = loadReleaseEnv(PROJECT_ROOT, { envFile: opts.envFile });
  // A regular stable APK release with a configured OTA origin must use the same
  // runtime inventory as an OTA-only release, even without an explicit --ota.
  if (env.XIAOAI_OTA_ORIGIN && opts.targetMode === "publish" && opts.buildApk &&
      !opts.skipRelay && !opts.refresh && /^\d+\.\d+\.\d+$/.test(opts.version)) {
    opts.ota = true;
    opts.prebuild = true;
  }
  const validation = validatePlan(opts, env);
  const effectiveVersionCode = readEffectiveVersionCode(opts);
  const gitInfo = readGitRepoInfo();
  if (opts.otaOnly && opts.mode === "publish") {
    // Compare committed changes too. A phone-only fix can reuse a published
    // runtime, but shared changes must ship with their browser and relay peers.
    const shared = ["apps/web", "apps/relay", "apps/hostd", "packages", "apps/mobile/assets/brand"];
    const changes = runCapture("git", ["diff", "--quiet", "v" + opts.version, "--", ...shared], { cwd: PROJECT_ROOT });
    const added = runCapture("git", ["ls-files", "--others", "--exclude-standard", "--", ...shared], { cwd: PROJECT_ROOT });
    if (changes.status !== 0 || added.status !== 0 || added.stdout.trim())
      throw Error("Cannot verify unchanged shared clients at this tag. Use a full release for cross-client changes.");
  }
  const resolvedTestScope = opts.tests === "auto" ? (opts.ota ? "all" : detectAutoTestScope(gitInfo.changed)) : opts.tests;

  console.log(`Release plan: mode=${opts.mode} version=${opts.version} (versionCode=${effectiveVersionCode}) tests=${resolvedTestScope} (requested=${opts.tests})`);
  if (loadedFiles.length > 0) console.log(`Config files: ${loadedFiles.join(", ")}`);
  for (const w of validation.warnings) console.warn(`WARN: ${w}`);
  if (!validation.ok) {
    throw new Error(`Missing required configuration keys:\n  ${validation.missing.join("\n  ")}\nSee .agents/skills/xiaoaixiaoai-release/references/config-example.env`);
  }

  const distDir = join(PROJECT_ROOT, "dist");
  const apkPath = join(distDir, `xiaoaixiaoai-${opts.version}-android-arm64.apk`);
  const tarPath = join(distDir, `xiaoaixiaoai-${opts.version}.tar.gz`);
  const sumsPath = join(distDir, "SHA256SUMS");

  if (opts.mode === "dry-run") {
    console.log("Dry-run checks passed. Planned artifacts:");
    if (opts.buildWeb) console.log("  - desktop + workbench + surfaces.json");
    if (opts.buildApk) console.log(`  - ${apkPath}`);
    if (opts.buildTarball) console.log(`  - ${tarPath}`);
    if (!opts.otaOnly) console.log(`  - ${sumsPath}`);
    if (opts.ota) console.log(`  - signed OTA for Android ${opts.version}`);
    if (gitInfo.ok && gitInfo.changed.length > 0) {
      console.log(`Current dirty paths (${gitInfo.changed.length}): ${gitInfo.changed.slice(0, 10).join(", ")}${gitInfo.changed.length > 10 ? " ..." : ""}`);
    }
    return;
  }

  const timings = [];
  const timed = async (name, fn) => {
    const t0 = Date.now();
    console.log(`\n=== [${name}] started ===`);
    const result = await fn();
    const ms = Date.now() - t0;
    timings.push({ name, ms });
    console.log(`=== [${name}] done in ${formatDuration(ms)} ===`);
    return result;
  };

  if (!opts.otaOnly) await timed("stamp-version", () => {
    runSyncChecked(process.execPath, [join(HERE, "set-version.mjs"), opts.version], { cwd: PROJECT_ROOT });
  });

  const wEnv = wslWorkerEnv(opts, env, resolvedTestScope, effectiveVersionCode);
  if (env.XIAOAI_WSL_DISTRO) wEnv.XIAOAI_WSL_DISTRO = env.XIAOAI_WSL_DISTRO;

  await timed("wsl-build-verify", () => runWslWorker("build", wEnv, env.XIAOAI_WSL_USER));

  if (opts.mode === "publish") {
    const tag = `v${opts.version}`;
    const artifacts = [];
    if (opts.buildApk && existsSync(apkPath)) artifacts.push(apkPath);
    if (opts.buildTarball && existsSync(tarPath)) artifacts.push(tarPath);
    if (existsSync(sumsPath)) artifacts.push(sumsPath);

    await timed("git-commit-push", () => commitTagAndPush(opts, env, gitInfo));

    const parallelTasks = [];
    if (!opts.skipGithub) {
      parallelTasks.push(timed("github-release", () => publishGithubRelease(opts, env, tag, artifacts)));
    }
    parallelTasks.push(timed("deploy-and-local", async () => {
      if (!opts.skipRelay) {
        await runWslWorker("deploy-relay", wEnv, env.XIAOAI_WSL_USER, "relay");
      }
      if (!opts.skipLocal) {
        if (opts.buildTarball && env.XIAOAI_WSL_HOSTD_SERVICE) {
          await runWslWorker("deploy-wsl-hostd", wEnv, "root", "wsl-hostd");
        }
        if (opts.buildTarball) {
          await upgradeWindowsHostd(opts, env, tarPath, (m) => console.log(`[win-hostd] ${m}`));
        }
      }
    }));

    await Promise.all(parallelTasks);
  }

  console.log("\n=== Release Summary ===");
  for (const t of timings) {
    console.log(`  ${t.name.padEnd(18)} ${formatDuration(t.ms)}`);
  }
  if (!opts.otaOnly && existsSync(sumsPath)) {
    console.log("Checksums:");
    console.log(readFileSync(sumsPath, "utf8").trim());
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(`ERROR: ${err?.message ?? err}`);
    process.exit(1);
  });
}
