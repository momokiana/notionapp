import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PROJECT_ROOT,
  REPO_ROOT,
  buildWslBootstrap,
  buildWslSpawnArgs,
  detectAutoTestScope,
  loadReleaseEnv,
  parseEnvText,
  parseReleaseArgs,
  parseSemver,
  toWslPath,
  validatePlan,
} from "../release.mjs";

const CLI = join(PROJECT_ROOT, "scripts/release.mjs");
const WSL_SCRIPT = join(PROJECT_ROOT, "scripts/release-wsl.sh");

test("parseSemver validates format, bounds, and derives Android versionCode", () => {
  assert.deepEqual(parseSemver("v0.3.8"), {
    version: "0.3.8",
    major: 0,
    minor: 3,
    patch: 8,
    versionCode: 3008,
  });
  assert.equal(parseSemver("1.2.3").versionCode, 1_002_003);
  assert.throws(() => parseSemver("0.3"), /Invalid semver/);
  assert.throws(() => parseSemver("0.1000.1"), /below 1000/);
});

test("parseEnvText and loadReleaseEnv load files and preserve ambient env overrides", () => {
  const parsed = parseEnvText(`
    # comment
    export XIAOAI_WSL_USER="alice"
    XIAOAI_WSL_BUILD_DIR='/home/alice/.cache/build'
    EMPTY=
  `);
  assert.deepEqual(parsed, {
    XIAOAI_WSL_USER: "alice",
    XIAOAI_WSL_BUILD_DIR: "/home/alice/.cache/build",
    EMPTY: "",
  });

  const dir = mkdtempSync(join(tmpdir(), "xiaoaixiaoai-rel-env-"));
  try {
    const file = join(dir, ".env.release");
    writeFileSync(file, "XIAOAI_WSL_USER=from_file\nXIAOAI_WSL_TMP_DIR=/home/alice/.cache/tmp\n");
    const loaded = loadReleaseEnv(dir, {
      baseEnv: { XIAOAI_WSL_USER: "from_env" },
      home: join(dir, "no-home"),
    });
    assert.equal(loaded.env.XIAOAI_WSL_USER, "from_env");
    assert.equal(loaded.env.XIAOAI_WSL_TMP_DIR, "/home/alice/.cache/tmp");
    assert.deepEqual(loaded.loadedFiles, [file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toWslPath converts Windows drive paths and keeps POSIX paths intact", () => {
  assert.equal(toWslPath("D:\\Work\\Project\\app"), "/mnt/d/Work/Project/app");
  assert.equal(toWslPath("c:/Users/Test/key/"), "/mnt/c/Users/Test/key");
  assert.equal(toWslPath("/home/user/.ssh/key"), "/home/user/.ssh/key");
});

test("detectAutoTestScope narrows checks when only mobile files changed", () => {
  assert.equal(detectAutoTestScope(["xiaoaixiaoai/apps/mobile/src/lib/alerts.ts"]), "mobile");
  assert.equal(detectAutoTestScope(["apps/mobile/modules/xiaoaixiaoai-native/android/src/main/res/raw/a.wav"]), "mobile");
  assert.equal(detectAutoTestScope(["xiaoaixiaoai/apps/relay/src/server.ts"]), "server");
  assert.equal(
    detectAutoTestScope(["xiaoaixiaoai/apps/mobile/src/app.tsx", "xiaoaixiaoai/packages/protocol/src/index.ts"]),
    "all",
  );
  assert.equal(detectAutoTestScope([]), "all");
});

test("parseReleaseArgs defaults safely to dry-run and rejects conflicting flags", () => {
  const dry = parseReleaseArgs(["0.3.8"]);
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.version, "0.3.8");
  assert.equal(dry.tests, "auto");

  const pub = parseReleaseArgs(["--version", "v0.3.9", "--publish", "--tests", "mobile", "--no-apk"]);
  assert.equal(pub.mode, "publish");
  assert.equal(pub.targetMode, "publish");
  assert.equal(pub.version, "0.3.9");
  assert.equal(pub.tests, "mobile");
  assert.equal(pub.buildApk, false);

  const buildDry = parseReleaseArgs(["0.3.8", "--build-only", "--dry-run"]);
  assert.equal(buildDry.mode, "dry-run");
  assert.equal(buildDry.targetMode, "build-only");

  assert.throws(() => parseReleaseArgs(["0.3.8", "--build-only", "--publish"]), /Conflicting mode/);
  assert.throws(() => parseReleaseArgs(["--build-only"]), /Missing --version/);
  assert.throws(() => parseReleaseArgs(["0.3.8", "--tests", "bogus"]), /Invalid --tests/);
});

test("refreshing downloads pins the APK, requires a complete release and leaves local services alone", () => {
  const args = ["0.3.15", "--publish", "--refresh-downloads"];
  const sha = "AB".repeat(32);
  const opts = parseReleaseArgs([...args, sha]);
  assert.equal(opts.refresh, sha.toLowerCase());
  assert.equal(opts.skipLocal, true);
  assert.equal(opts.skipRelay, false);
  assert.equal(parseReleaseArgs(["0.3.15", "--publish"]).refresh, undefined);
  assert.throws(() => parseReleaseArgs([...args, "xyz"]), /SHA-256/);
  for (const flag of ["--prebuild", "--no-apk", "--no-tarball"]) {
    assert.throws(() => parseReleaseArgs([...args, sha, flag]), /requires both artifacts/);
  }
});

test("validatePlan fails closed when required config keys are missing", () => {
  const opts = parseReleaseArgs(["0.3.8", "--publish"]);
  const missing = validatePlan(opts, {});
  assert.equal(missing.ok, false);
  assert.ok(missing.missing.includes("XIAOAI_WSL_BUILD_DIR"));
  assert.ok(missing.missing.includes("XIAOAI_RELAY_SSH_TARGET"));

  const complete = validatePlan(opts, {
    XIAOAI_WSL_USER: "dev",
    XIAOAI_WSL_BUILD_DIR: "/home/dev/.cache/build",
    XIAOAI_WSL_TMP_DIR: "/home/dev/.cache/tmp",
    XIAOAI_WSL_NODE_BIN: "/home/dev/.local/node/bin",
    XIAOAI_WSL_JAVA_HOME: "/home/dev/.cache/java21",
    XIAOAI_WSL_ANDROID_HOME: "/home/dev/.cache/sdk",
    XIAOAI_WSL_GRADLE_USER_HOME: "/home/dev/.cache/gradle",
    XIAOAI_WSL_SIGNING_JSON: "/home/dev/.local/share/signing.json",
    XIAOAI_RELAY_SSH_TARGET: "root@relay.example.com",
    XIAOAI_RELAY_SSH_KEY: "/home/dev/.ssh/id_ed25519",
    XIAOAI_RELAY_APP_DIR: "/opt/xiaoaixiaoai/releases",
    XIAOAI_RELAY_STORAGE_DIR: "/var/lib/xiaoaixiaoai/releases",
    XIAOAI_RELAY_SERVICE: "xiaoaixiaoai-relay.service",
    XIAOAI_RELAY_HEALTH_URL: "http://127.0.0.1:18545/v1/health",
    XIAOAI_WSL_HOSTD_DIR: "/home/dev/.local/share/xiaoaixiaoai/hostd",
    XIAOAI_WSL_HOSTD_SERVICE: "xiaoaixiaoai-hostd.service",
  });
  assert.equal(complete.ok, true);
});

test("buildWslSpawnArgs and buildWslBootstrap strip CRLF and avoid nested quote argv bugs", () => {
  assert.deepEqual(buildWslSpawnArgs({ XIAOAI_WSL_DISTRO: "Ubuntu" }, "dev"), ["-d", "Ubuntu", "-u", "dev", "--", "bash", "-s"]);
  const boot = buildWslBootstrap("echo 1\r\necho 2\r\n", "build");
  assert.equal(boot.includes("\r"), false);
  assert.ok(boot.includes('bash "$w" build'));
});

test("release CLI supports --help and --dry-run with explicit env-file", () => {
  const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--build-only/);

  const dir = mkdtempSync(join(tmpdir(), "xiaoaixiaoai-rel-cli-"));
  try {
    const envPath = join(dir, "release.env");
    writeFileSync(
      envPath,
      [
        "XIAOAI_WSL_USER=dev",
        "XIAOAI_WSL_BUILD_DIR=/home/dev/.cache/build",
        "XIAOAI_WSL_TMP_DIR=/home/dev/.cache/tmp",
        "XIAOAI_WSL_NODE_BIN=/home/dev/.local/node/bin",
        "XIAOAI_WSL_JAVA_HOME=/home/dev/.cache/java21",
        "XIAOAI_WSL_ANDROID_HOME=/home/dev/.cache/sdk",
        "XIAOAI_WSL_GRADLE_USER_HOME=/home/dev/.cache/gradle",
        "XIAOAI_WSL_SIGNING_JSON=/home/dev/.local/share/signing.json",
      ].join("\n"),
    );
    const res = spawnSync(
      process.execPath,
      [CLI, "--version", "0.3.8", "--build-only", "--dry-run", "--env-file", envPath],
      { encoding: "utf8", env: { PATH: process.env.PATH } },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Release plan: mode=dry-run version=0\.3\.8 \(versionCode=3008\)/);
    assert.match(res.stdout, /Dry-run checks passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release-wsl.sh uses LF line endings and valid bash syntax", () => {
  const raw = readFileSync(WSL_SCRIPT, "utf8");
  assert.equal(raw.includes("\r"), false, "release-wsl.sh must use LF line endings");
  if (process.platform === "linux") {
    const chk = spawnSync("bash", ["-n", WSL_SCRIPT], { encoding: "utf8" });
    assert.equal(chk.status, 0, chk.stderr);
  }
});

test("tracked release scripts and workspace skill contain no private IPs, keys, or personal paths", () => {
  const candidates = [
    CLI,
    WSL_SCRIPT,
    join(REPO_ROOT, ".agents/skills/xiaoaixiaoai-release/SKILL.md"),
    join(REPO_ROOT, ".agents/skills/xiaoaixiaoai-release/references/config-example.env"),
  ].filter((p) => existsSync(p));

  const ipv4Re = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  const userHomeRe = /\/home\/(?!<)[A-Za-z0-9_.-]+/;
  const winUserRe = /C:\\Users\\(?!<)[A-Za-z0-9_.-]+/i;
  const keyFileRe = /access_ed25519|id_ed25519(?!_placeholder)|\.p12\b|\.jks\b/;

  for (const file of candidates) {
    const text = readFileSync(file, "utf8");
    const ips = (text.match(ipv4Re) ?? []).filter((ip) => ip !== "127.0.0.1" && ip !== "0.0.0.0");
    assert.deepEqual(ips, [], `${file} must not contain public/private server IPs`);
    assert.equal(userHomeRe.test(text), false, `${file} must not hardcode real /home/<user> paths`);
    assert.equal(winUserRe.test(text), false, `${file} must not hardcode real Windows user paths`);
    assert.equal(keyFileRe.test(text), false, `${file} must not name real private key files`);
  }
});
