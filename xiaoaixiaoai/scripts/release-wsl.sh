#!/usr/bin/env bash
# WSL build & delta-deployment worker for scripts/release.mjs.
# All machine-specific paths and targets are supplied via environment variables
# (loaded by release.mjs from a gitignored .env.release or ~/.config/xiaoaixiaoai/release.env).
set -euo pipefail

cmd="${1:-}"
if [ -z "$cmd" ]; then
  echo "usage: release-wsl.sh <build|deploy-relay|deploy-wsl-hostd>" >&2
  exit 2
fi
shift

require_env() {
  local missing=0
  for k in "$@"; do
    if [ -z "${!k:-}" ]; then
      echo "missing required env: $k" >&2
      missing=1
    fi
  done
  [ "$missing" -eq 0 ] || exit 2
}

setup_tmp() {
  require_env XIAOAI_WSL_TMP_DIR
  mkdir -p "$XIAOAI_WSL_TMP_DIR"
  RUN_TMP=$(mktemp -d "$XIAOAI_WSL_TMP_DIR/run.XXXXXX")
  trap 'rm -rf "$RUN_TMP"' EXIT
  export TMPDIR="$RUN_TMP"
  export TEMP="$RUN_TMP"
  export TMP="$RUN_TMP"
  export JAVA_TOOL_OPTIONS="-XX:-UsePerfData -Djava.io.tmpdir=$RUN_TMP"
  export GRADLE_OPTS="-XX:-UsePerfData -Djava.io.tmpdir=$RUN_TMP"
}

setup_toolchain_path() {
  require_env XIAOAI_WSL_NODE_BIN
  local bt_path=""
  if [ -n "${XIAOAI_WSL_ANDROID_HOME:-}" ] && [ -d "$XIAOAI_WSL_ANDROID_HOME/build-tools" ]; then
    local latest_bt
    latest_bt=$(ls -1 "$XIAOAI_WSL_ANDROID_HOME/build-tools" | sort -V | tail -n 1 || true)
    if [ -n "$latest_bt" ]; then
      bt_path="$XIAOAI_WSL_ANDROID_HOME/build-tools/$latest_bt"
    fi
  fi
  export PATH="$XIAOAI_WSL_NODE_BIN:$HOME/.local/bin${XIAOAI_WSL_JAVA_HOME:+:$XIAOAI_WSL_JAVA_HOME/bin}${bt_path:+:$bt_path}:$PATH"
  if [ -n "${XIAOAI_WSL_JAVA_HOME:-}" ]; then
    export JAVA_HOME="$XIAOAI_WSL_JAVA_HOME"
  fi
  if [ -n "${XIAOAI_WSL_ANDROID_HOME:-}" ]; then
    export ANDROID_HOME="$XIAOAI_WSL_ANDROID_HOME"
    export ANDROID_SDK_ROOT="$XIAOAI_WSL_ANDROID_HOME"
  fi
  if [ -n "${XIAOAI_WSL_GRADLE_USER_HOME:-}" ]; then
    export GRADLE_USER_HOME="$XIAOAI_WSL_GRADLE_USER_HOME"
  fi
}

sync_source_to_build_dir() {
  local src="$1"
  local dst="$2"
  mkdir -p "$dst/packages" "$dst/apps/mobile/modules" "$dst/apps/hostd" "$dst/apps/relay" "$dst/apps/web"

  for f in package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json LICENSE NOTICE.md README.md MODIFICATIONS.md; do
    if [ -e "$src/$f" ]; then
      cp -f "$src/$f" "$dst/$f"
    fi
  done

  rsync -a --delete "$src/scripts/" "$dst/scripts/"
  if [ -d "$src/deploy" ]; then
    mkdir -p "$dst/deploy"
    rsync -a --delete "$src/deploy/" "$dst/deploy/"
  fi
  if [ -d "$src/docs" ]; then
    mkdir -p "$dst/docs"
    rsync -a --delete "$src/docs/" "$dst/docs/"
  fi

  for pkg in protocol update; do
    if [ -d "$src/packages/$pkg" ]; then
      mkdir -p "$dst/packages/$pkg"
      rsync -a --delete --exclude=node_modules "$src/packages/$pkg/" "$dst/packages/$pkg/"
    fi
  done

  for app in hostd relay web; do
    if [ -d "$src/apps/$app" ]; then
      mkdir -p "$dst/apps/$app"
      rsync -a --delete \
        --exclude=node_modules \
        --exclude=data \
        --exclude='*.db' \
        --exclude='*.db-*' \
        --exclude='.env' \
        --exclude='.env.*' \
        --exclude='__pycache__' \
        "$src/apps/$app/" "$dst/apps/$app/"
    fi
  done

  # Preserve apps/mobile/node_modules and apps/mobile/android across incremental builds.
  rsync -a --delete "$src/apps/mobile/src/" "$dst/apps/mobile/src/"
  rsync -a --delete "$src/apps/mobile/test/" "$dst/apps/mobile/test/"
  rsync -a --delete "$src/apps/mobile/plugins/" "$dst/apps/mobile/plugins/"
  rsync -a --delete "$src/apps/mobile/scripts/" "$dst/apps/mobile/scripts/"
  rsync -a --delete "$src/apps/mobile/assets/" "$dst/apps/mobile/assets/"
  rsync -a --delete "$src/apps/mobile/deps/" "$dst/apps/mobile/deps/"
  rsync -a --delete \
    --exclude=android/build \
    --exclude=android/.gradle \
    --exclude=android/.cxx \
    "$src/apps/mobile/modules/xiaoaixiaoai-native/" \
    "$dst/apps/mobile/modules/xiaoaixiaoai-native/"

  for f in app.json package.json pnpm-lock.yaml tsconfig.json eslint.config.js metro.config.js; do
    if [ -e "$src/apps/mobile/$f" ]; then
      cp -f "$src/apps/mobile/$f" "$dst/apps/mobile/$f"
    fi
  done
}

ensure_ext4_deps() {
  local dst="$1"
  local lock_stamp="$dst/.release-lock.sha256"
  local cur_hash
  cur_hash=$(sha256sum "$dst/pnpm-lock.yaml" | awk '{print $1}')
  local need_root=0
  if [ ! -d "$dst/apps/hostd/node_modules" ] || [ ! -d "$dst/apps/relay/node_modules" ] || [ ! -f "$lock_stamp" ] || [ "$(cat "$lock_stamp" 2>/dev/null || true)" != "$cur_hash" ]; then
    need_root=1
  fi
  if [ "$need_root" -eq 1 ]; then
    echo "==> Syncing workspace dev/runtime node_modules in ext4 build cache"
    (
      cd "$dst"
      if ! pnpm install --frozen-lockfile --ignore-scripts --offline --config.confirmModulesPurge=false; then
        pnpm install --frozen-lockfile --ignore-scripts --config.confirmModulesPurge=false
      fi
    )
    printf '%s\n' "$cur_hash" > "$lock_stamp"
  fi

  # Compare against .modules.yaml so warm ext4 node_modules aren't reinstalled needlessly.
  local mob_stamp="$dst/apps/mobile/.release-lock.sha256"
  local mob_hash
  mob_hash=$(sha256sum "$dst/apps/mobile/pnpm-lock.yaml" | awk '{print $1}')
  local mob_need=0
  if [ ! -d "$dst/apps/mobile/node_modules" ]; then
    mob_need=1
  elif [ -f "$mob_stamp" ] && [ "$(cat "$mob_stamp" 2>/dev/null || true)" != "$mob_hash" ]; then
    mob_need=1
  elif [ ! -f "$mob_stamp" ] && [ "$dst/apps/mobile/pnpm-lock.yaml" -nt "$dst/apps/mobile/node_modules/.modules.yaml" ]; then
    mob_need=1
  fi
  if [ "$mob_need" -eq 1 ]; then
    echo "==> Syncing mobile node_modules in ext4 build cache"
    (
      cd "$dst/apps/mobile"
      if ! pnpm install --frozen-lockfile --ignore-workspace --ignore-scripts --offline --config.confirmModulesPurge=false; then
        pnpm install --frozen-lockfile --ignore-workspace --ignore-scripts --config.confirmModulesPurge=false
      fi
    )
  fi
  printf '%s\n' "$mob_hash" > "$mob_stamp"
}

run_checks() {
  local dst="$1"
  local scope="$2"
  if [ "$scope" = "none" ]; then
    echo "==> Skipping checks (--tests none)"
    return 0
  fi

  echo "==> Running typecheck & unit tests on ext4 (scope=$scope)"
  (
    cd "$dst"
    "$dst/packages/protocol/node_modules/.bin/tsc" -p "$dst/packages/protocol"
    node --no-warnings --test "$dst"/packages/protocol/test/*.test.ts

    if [ "$scope" = "all" ] || [ "$scope" = "server" ]; then
      "$dst/packages/update/node_modules/.bin/tsc" -p "$dst/packages/update"
      "$dst/apps/hostd/node_modules/.bin/tsc" -p "$dst/apps/hostd"
      "$dst/apps/relay/node_modules/.bin/tsc" -p "$dst/apps/relay"
      (cd "$dst/packages/update" && node --no-warnings --test test/*.test.ts)
      (cd "$dst/apps/hostd" && node --no-warnings --test test/*.test.ts)
      (cd "$dst/apps/relay" && node --no-warnings --test test/*.test.ts)
      (cd "$dst" && node --no-warnings --test scripts/test/*.test.mjs)
    fi

    if [ "$scope" = "all" ] || [ "$scope" = "mobile" ]; then
      (
        cd "$dst/apps/mobile"
        ./node_modules/.bin/tsc --noEmit
        ./node_modules/.bin/eslint "src/**/*.{ts,tsx}" "modules/xiaoaixiaoai-native/index.ts"
        node --no-warnings --test test/*.test.mjs
      )
    fi
  )
}

build_web_if_requested() {
  local src="$1"
  local dst="$2"
  local do_web="$3"
  [ "$do_web" = "1" ] || return 0
  echo "==> Building apps/web dist"
  (
    cd "$dst/apps/web"
    if [ ! -d "$dst/apps/web/node_modules" ]; then
      if ! pnpm install --frozen-lockfile --ignore-workspace --ignore-scripts --offline --config.confirmModulesPurge=false; then
        pnpm install --frozen-lockfile --ignore-workspace --ignore-scripts --config.confirmModulesPurge=false
      fi
    fi
    ./node_modules/.bin/tsc --noEmit
    ./node_modules/.bin/vite build
    (cd "$dst" && node --no-warnings scripts/surfaces.mjs)
  )
  rsync -a --delete "$dst/apps/web/dist/" "$src/apps/web/dist/"
}

build_apk() {
  local src="$1"
  local dst="$2"
  local version="$3"
  local version_code="$4"
  local force_prebuild="$5"

  require_env XIAOAI_WSL_JAVA_HOME XIAOAI_WSL_ANDROID_HOME XIAOAI_WSL_GRADLE_USER_HOME XIAOAI_WSL_SIGNING_JSON
  if [ ! -f "$XIAOAI_WSL_SIGNING_JSON" ]; then
    echo "missing signing config: $XIAOAI_WSL_SIGNING_JSON" >&2
    exit 1
  fi

  if [ "$force_prebuild" = "1" ] || [ ! -d "$dst/apps/mobile/android" ]; then
    echo "==> Running expo prebuild --platform android --no-install"
    (
      cd "$dst/apps/mobile"
      ./node_modules/.bin/expo prebuild --platform android --no-install
    )
  fi

  local gradle_file="$dst/apps/mobile/android/app/build.gradle"
  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    const code = process.argv[2];
    const name = process.argv[3];
    const orig = fs.readFileSync(file, "utf8");
    const next = orig
      .replace(/versionCode\s+\d+/, "versionCode " + code)
      .replace(/versionName\s+"[^"]*"/, "versionName \"" + name + "\"");
    if (!next.includes("versionCode " + code) || !next.includes("versionName \"" + name + "\"")) {
      throw new Error("failed to stamp versionCode/versionName in " + file);
    }
    fs.writeFileSync(file, next);
  ' "$gradle_file" "$version_code" "$version"
  grep -nE 'versionCode|versionName' "$gradle_file"

  echo "==> Building signed release APK v$version (versionCode $version_code)"
  python3 - "$dst/apps/mobile/android" "$RUN_TMP" "$XIAOAI_WSL_SIGNING_JSON" "${XIAOAI_WSL_MAVEN_PROXY:-}" <<'PY'
import json, os, subprocess, sys

project_dir, tmp_dir, signing_path, maven_proxy = sys.argv[1:5]
with open(signing_path, encoding="utf-8") as fh:
    s = json.load(fh)

env = os.environ.copy()
env["XIAOAI_SIGNING_STORE"] = s["storeFile"]
env["XIAOAI_SIGNING_STORE_PASSWORD"] = s["storePassword"]
env["XIAOAI_SIGNING_KEY_ALIAS"] = s["keyAlias"]
env["XIAOAI_SIGNING_KEY_PASSWORD"] = s["keyPassword"]

jvmargs = f"-Dorg.gradle.jvmargs=-Xmx2g -XX:MaxMetaspaceSize=512m -XX:-UsePerfData -Djava.io.tmpdir={tmp_dir}"
gradle_args = [
    ":app:assembleRelease",
    "-PreactNativeArchitectures=arm64-v8a",
    "-Pexpo.webp.animated=true",
    "--no-parallel",
    jvmargs,
]

if maven_proxy and os.path.isfile(maven_proxy):
    cmd = [sys.executable, maven_proxy, "--project", project_dir, "--", *gradle_args]
    rc = subprocess.run(cmd, env=env).returncode
else:
    cmd = ["./gradlew", "--no-daemon", "-I", "../deps/local-maven.gradle", *gradle_args]
    rc = subprocess.run(cmd, cwd=project_dir, env=env).returncode
sys.exit(rc)
PY

  local apk_out="$dst/apps/mobile/android/app/build/outputs/apk/release/app-release.apk"
  local apk_dst="$src/dist/xiaoaixiaoai-$version-android-arm64.apk"
  mkdir -p "$src/dist"
  cp -f "$apk_out" "$apk_dst"

  echo "==> Verifying APK badging, permissions, and signature"
  aapt2 dump badging "$apk_dst" | sed -n '1,4p'
  aapt2 dump permissions "$apk_dst" | grep -E 'POST_NOTIFICATIONS|VIBRATE|RECORD_AUDIO'
  apksigner verify --print-certs "$apk_dst"
}

setup_deploy_ssh() {
  local key_tmp="$RUN_TMP/ssh_key"
  cp -f "$XIAOAI_RELAY_SSH_KEY_WSL" "$key_tmp"
  chmod 600 "$key_tmp"

  ssh_args=(-i "$key_tmp" -o BatchMode=yes -o ConnectTimeout=12 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
  if [ -n "${XIAOAI_RELAY_SSH_CONFIG_WSL:-}" ]; then
    ssh_args+=(-F "$XIAOAI_RELAY_SSH_CONFIG_WSL")
  else
    ssh_args+=(-o StrictHostKeyChecking=accept-new)
  fi
}

cmd_build() {
  require_env XIAOAI_SRC_WSL XIAOAI_WSL_BUILD_DIR XIAOAI_RELEASE_VERSION XIAOAI_RELEASE_VERSION_CODE
  setup_tmp
  setup_toolchain_path

  local src="$XIAOAI_SRC_WSL"
  local dst="$XIAOAI_WSL_BUILD_DIR"
  local version="$XIAOAI_RELEASE_VERSION"
  local version_code="$XIAOAI_RELEASE_VERSION_CODE"
  local test_scope="${XIAOAI_TEST_SCOPE:-auto}"
  local do_apk="${XIAOAI_BUILD_APK:-1}"
  local do_tarball="${XIAOAI_BUILD_TARBALL:-1}"
  local do_web="${XIAOAI_BUILD_WEB:-0}"
  if [ "$do_tarball" = "1" ]; then do_web=1; fi
  local force_prebuild="${XIAOAI_FORCE_PREBUILD:-0}"

  echo "==> Syncing source tree to ext4 build dir"
  sync_source_to_build_dir "$src" "$dst"
  ensure_ext4_deps "$dst"
  build_web_if_requested "$src" "$dst" "$do_web"
  run_checks "$dst" "$test_scope"

  local sum_files=()
  if [ "$do_apk" = "1" ]; then
    if [ -n "${XIAOAI_REFRESH_APK_SHA256:-}" ]; then
      local apk="xiaoaixiaoai-$version-android-arm64.apk"
      (cd "$src/dist" && printf '%s  %s\n' "$XIAOAI_REFRESH_APK_SHA256" "$apk" | sha256sum -c -)
      aapt2 dump badging "$src/dist/$apk" | grep -F "versionCode='$version_code' versionName='$version'"
      apksigner verify --print-certs "$src/dist/$apk"
    else
      build_apk "$src" "$dst" "$version" "$version_code" "$force_prebuild"
    fi
    sum_files+=("xiaoaixiaoai-$version-android-arm64.apk")
  fi

  if [ "${XIAOAI_BUILD_OTA:-0}" = "1" ]; then
    require_env XIAOAI_OTA_ORIGIN
    local ota_key="${XIAOAI_WSL_OTA_KEY:-$HOME/.config/xiaoaixiaoai/ota/private.pem}"
    local ota_out="$src/dist/ota" ota_id
    echo "==> Exporting production Android update"
    (cd "$dst/apps/mobile" && CI=1 EXPO_OFFLINE=1 ./node_modules/.bin/expo export \
      --platform android --max-workers 3 --output-dir "$RUN_TMP/export")
    local inventory="$RUN_TMP/runtimes" plan="$ota_out/$version.plan"
    mkdir -p "$ota_out"
    : > "$inventory"
    if [ "${XIAOAI_READ_RUNTIMES:-0}" = "1" ]; then
      setup_deploy_ssh
      ssh "${ssh_args[@]}" "$XIAOAI_RELAY_SSH_TARGET" bash -s -- "$XIAOAI_RELAY_STORAGE_DIR" <<'ENDRUNTIMES' > "$inventory"
set -euo pipefail
for path in "$1"/ota/*.native; do
  [ -f "$path" ] || continue
  name=${path##*/}
  runtime=${name%.native}
  [[ "$runtime" =~ ^[0-9]{1,6}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || exit 1
  [ -f "$1/xiaoaixiaoai-$runtime-android-arm64.apk" ] || continue
  printf '%s %s\n' "$runtime" "$(cat "$path")"
done
ENDRUNTIMES
      if [ "$do_apk" = "0" ] && ! grep -Fq "$version " "$inventory"; then
        echo "Missing native baseline for OTA runtime" >&2
        return 1
      fi
    fi
    node "$dst/scripts/ota.mjs" "$src/apps/mobile" "$RUN_TMP/export" "$ota_out" "$version" "$ota_key" "$inventory" > "$RUN_TMP/plan"
    local kind runtime
    while read -r kind runtime ota_id; do
      [ "$kind" = ota ] || continue
      [[ "$runtime" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$ota_id" =~ ^[a-f0-9-]{36}$ ]]
      (cd "$ota_out/$ota_id" && sha256sum packet.json native.sha256 assets/* > SHA256SUMS)
      printf '%s\n' "$ota_id" > "$ota_out/$runtime.latest"
      echo "==> Signed Android OTA $runtime $ota_id"
    done < "$RUN_TMP/plan"
    cp "$RUN_TMP/plan" "$plan"
  fi

  if [ "$do_tarball" = "1" ]; then
    echo "==> Packing server & host bundle v$version"
    mkdir -p "$src/dist"
    (cd "$dst" && bash scripts/pack-release.sh "$src/dist")
    local tar_file="$src/dist/xiaoaixiaoai-$version.tar.gz"
    tar -tzf "$tar_file" > "$RUN_TMP/contents"
    for entry in index.html workbench.js surfaces.json surfaces.sha256; do
      grep -Fqx "xiaoaixiaoai-$version/apps/web/dist/$entry" "$RUN_TMP/contents" || { echo "Missing Web entry $entry"; exit 1; }
    done
    if grep -qE '(^|/)(\.env(\.|$)|__pycache__/)|\.py[co]$' "$RUN_TMP/contents"; then
      echo "ERROR: local state in $tar_file" >&2
      exit 1
    fi
    sum_files+=("xiaoaixiaoai-$version.tar.gz")
  fi

  if [ "${#sum_files[@]}" -gt 0 ]; then
    echo "==> Writing SHA256SUMS"
    (
      cd "$src/dist"
      sha256sum "${sum_files[@]}" > SHA256SUMS
      if [ "${XIAOAI_BUILD_OTA:-0}" = "1" ]; then
        awk '$1 == "apk" { print "# android-apk-required", $2, $3 }' "ota/$version.plan" >> SHA256SUMS
      fi
      sha256sum -c SHA256SUMS
      cat SHA256SUMS
    )
  fi
}

cmd_deploy_relay() {
  require_env XIAOAI_SRC_WSL XIAOAI_RELEASE_VERSION XIAOAI_RELAY_SSH_TARGET XIAOAI_RELAY_SSH_KEY_WSL \
    XIAOAI_RELAY_APP_DIR XIAOAI_RELAY_STORAGE_DIR XIAOAI_RELAY_SERVICE XIAOAI_RELAY_HEALTH_URL
  setup_tmp

  local dist="$XIAOAI_SRC_WSL/dist"
  local version="$XIAOAI_RELEASE_VERSION"
  local apk_name="xiaoaixiaoai-$version-android-arm64.apk"
  local tar_name="xiaoaixiaoai-$version.tar.gz"
  setup_deploy_ssh
  local ssh_cmd
  printf -v ssh_cmd '%q ' ssh "${ssh_args[@]}"
  local remote_stage="/root/rel-$version"

  publish_ota() {
    local kind runtime ota_id with_apk
    while read -r kind runtime ota_id; do
      [ "$kind" = ota ] || continue
      [[ "$runtime" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$ota_id" =~ ^[a-f0-9-]{36}$ ]]
      with_apk=0
      if [ "$runtime" = "$version" ]; then with_apk="${XIAOAI_BUILD_APK:-0}"; fi
      echo "==> Uploading signed OTA $runtime $ota_id"
      rsync -a -e "$ssh_cmd" "$dist/ota/$ota_id/" "$XIAOAI_RELAY_SSH_TARGET:/root/ota-$ota_id/"
      ssh "${ssh_args[@]}" "$XIAOAI_RELAY_SSH_TARGET" bash -s -- \
        "$ota_id" "$runtime" "$XIAOAI_RELAY_STORAGE_DIR" "$with_apk" <<'ENDOTA'
set -euo pipefail
id="$1"
version="$2"
storage="$3"
root="$storage/ota"
cd "/root/ota-$id"
sha256sum -c --quiet SHA256SUMS
test -f "$storage/xiaoaixiaoai-$version-android-arm64.apk"
install -d -m 755 "$root" "$root/assets"
exec 9>"$root/.publish"
flock -x 9
if [ "$4" != "1" ] || [ -f "$root/$version.native" ]; then
  cmp -s native.sha256 "$root/$version.native" || { echo "Native inputs changed. Release a new APK." >&2; exit 1; }
else
  install -m 644 native.sha256 "$root/$version.native"
fi
# Every asset is immutable. Swap only the complete signed envelope, last.
for asset in assets/*; do
  [[ "$asset" =~ ^assets/[0-9a-f]{64}$ ]]
  if ! cmp -s "$asset" "$root/$asset"; then
    install -m 644 "$asset" "$root/$asset.$id"
    mv -f "$root/$asset.$id" "$root/$asset"
  fi
done
install -m 644 packet.json "$root/$id.tmp"
mv -f "$root/$id.tmp" "$root/$version.json"
echo "OTA_ACTIVE=$id"
cd /root
rm -rf -- "/root/ota-$id"
ENDOTA
    done < "$dist/ota/$version.plan"
  }
  if [ "${XIAOAI_BUILD_OTA:-0}" = "1" ] && [ "${XIAOAI_BUILD_APK:-1}" = "0" ]; then
    publish_ota
    return
  fi

  echo "==> Checking rsync and seeding delta APK base on relay"
  ssh "${ssh_args[@]}" "$XIAOAI_RELAY_SSH_TARGET" bash -s -- \
    "$remote_stage" "$XIAOAI_RELAY_STORAGE_DIR" "$apk_name" "${XIAOAI_BUILD_APK:-1}" <<'ENDSEED'
set -euo pipefail
stage="$1"
storage="$2"
apk_name="$3"
want_apk="$4"
command -v rsync >/dev/null
rm -rf "$stage"
mkdir -p "$stage"
if [ "$want_apk" = "1" ] && [ -d "$storage" ]; then
  prev_apk=$(ls -1t "$storage"/xiaoaixiaoai-*-android-arm64.apk 2>/dev/null | head -n 1 || true)
  if [ -n "$prev_apk" ] && [ -f "$prev_apk" ]; then
    cp -f "$prev_apk" "$stage/$apk_name"
    echo "seeded delta base from $(basename "$prev_apk")"
  fi
fi
ENDSEED

  if [ "${XIAOAI_BUILD_APK:-1}" = "1" ]; then
    echo "==> Delta-syncing $apk_name via rsync"
    rsync -av --no-whole-file --stats -e "$ssh_cmd" "$dist/$apk_name" "$XIAOAI_RELAY_SSH_TARGET:$remote_stage/$apk_name"
  fi

  local upload_files=("$dist/SHA256SUMS")
  if [ "${XIAOAI_BUILD_TARBALL:-1}" = "1" ]; then
    upload_files+=("$dist/$tar_name")
  fi
  echo "==> Uploading bundle and SHA256SUMS to relay"
  scp "${ssh_args[@]}" "${upload_files[@]}" "$XIAOAI_RELAY_SSH_TARGET:$remote_stage/"

  echo "==> Verifying checksums and installing release"
  ssh "${ssh_args[@]}" "$XIAOAI_RELAY_SSH_TARGET" bash -s -- \
    "$remote_stage" "$version" "$XIAOAI_RELAY_APP_DIR" "$XIAOAI_RELAY_STORAGE_DIR" "$XIAOAI_RELAY_SERVICE" "$XIAOAI_RELAY_HEALTH_URL" "${XIAOAI_BUILD_APK:-1}" "${XIAOAI_BUILD_TARBALL:-1}" "${XIAOAI_REFRESH_APK_SHA256:-off}" <<'ENDDEPLOY'
set -euo pipefail
stage="$1"
version="$2"
app_dir="$3"
storage_dir="$4"
service_name="$5"
health_url="$6"
want_apk="$7"
want_tar="$8"
refresh="$9"
tar_name="xiaoaixiaoai-$version.tar.gz"

cd "$stage"
sha256sum -c SHA256SUMS

current_link=""
previous=""
switch_release() {
  local tmp
  tmp=$(mktemp -d "$(dirname "$current_link")/.switch.XXXXXXXX")
  ln -s "$1" "$tmp/current"
  mv -Tf "$tmp/current" "$current_link"
  rmdir "$tmp"
}

if [ "$refresh" != "off" ]; then
  # Only replace the public archive of this running version. Keep the current APK.
  apk_name="xiaoaixiaoai-$version-android-arm64.apk"
  curl -fsS --max-time 5 "$health_url" | grep -Fq "\"version\":\"$version\""
  (cd "$storage_dir" && printf '%s  %s\n' "$refresh" "$apk_name" | sha256sum -c -)
  grep -Fxq "$refresh  $apk_name" "$storage_dir/SHA256SUMS"
  grep -Fxq "$refresh  $apk_name" SHA256SUMS
  tar_tmp=$(mktemp "$storage_dir/.bundle.XXXXXX")
  install -o xiaoaixiaoai -g xiaoaixiaoai -m 600 "$tar_name" "$tar_tmp"
  mv -f "$tar_tmp" "$storage_dir/$tar_name"
elif [ "$want_tar" = "1" ]; then
  working=$(systemctl show "$service_name" -p WorkingDirectory --value)
  if [ -L "$working" ] && [ "$working" = "$(dirname "$app_dir")/current" ]; then
    current_link="$working"
    previous=$(readlink "$current_link")
    active=$(readlink -f "$current_link")
    [ "$(dirname "$active")" = "$(realpath "$app_dir")" ] || { echo "Unexpected release location" >&2; exit 1; }
    [ "$active" != "$(realpath -m "$app_dir/$version")" ] || { echo "Refusing to replace the running release" >&2; exit 1; }
  fi
  rm -rf "$app_dir/$version.tmp" "$app_dir/$version"
  mkdir -p "$app_dir/$version.tmp"
  tar -xzf "$tar_name" --strip-components=1 -C "$app_dir/$version.tmp"
  chown -R xiaoaixiaoai:xiaoaixiaoai "$app_dir/$version.tmp"
  mv "$app_dir/$version.tmp" "$app_dir/$version"
  install -o xiaoaixiaoai -g xiaoaixiaoai -m 600 "$tar_name" "$storage_dir/"
fi

if [ "$want_apk" = "1" ] && [ "$refresh" = "off" ]; then
  apk_name="xiaoaixiaoai-$version-android-arm64.apk"
  apk_tmp=$(mktemp "$storage_dir/.apk.XXXXXX")
  install -o xiaoaixiaoai -g xiaoaixiaoai -m 600 "$apk_name" "$apk_tmp"
  mv -f "$apk_tmp" "$storage_dir/$apk_name"
  if [ "$want_tar" != "1" ] && [ -f "$storage_dir/$tar_name" ]; then
    (cd "$storage_dir" && sha256sum "$tar_name") >> SHA256SUMS
  fi
fi

(cd "$storage_dir" && sha256sum -c "$stage/SHA256SUMS")
# Android clients discover the current APK through this public manifest.
if [ "$want_apk" = "1" ] || [ ! -f "$storage_dir/SHA256SUMS" ]; then
  sums_tmp=$(mktemp "$storage_dir/.SHA256SUMS.XXXXXX")
  install -o xiaoaixiaoai -g xiaoaixiaoai -m 600 SHA256SUMS "$sums_tmp"
  mv -f "$sums_tmp" "$storage_dir/SHA256SUMS"
fi

if [ "$want_tar" = "1" ] && [ "$refresh" = "off" ]; then
  unit_file="/etc/systemd/system/$service_name"
  if [ -n "$current_link" ]; then
    [ "$(readlink "$current_link")" = "$previous" ]
    systemctl daemon-reload
    switch_release "$app_dir/$version"
    rollback_release() {
      if [ "$(readlink "$current_link")" = "$app_dir/$version" ]; then
        switch_release "$previous"
        systemctl restart "$service_name"
      fi
    }
    trap rollback_release EXIT
  elif [ -f "$unit_file" ]; then
    sed -i "s|WorkingDirectory=$app_dir/.*|WorkingDirectory=$app_dir/$version|" "$unit_file"
    grep -q "WorkingDirectory=$app_dir/$version" "$unit_file"
    systemctl daemon-reload
  fi
  systemctl restart "$service_name"
fi

ok=0
for _ in $(seq 1 20); do
  if state=$(systemctl is-active "$service_name") && body=$(curl -fsS --max-time 5 "$health_url" 2>/dev/null) &&
    { [ "$want_tar" != "1" ] || grep -Fq "\"version\":\"$version\"" <<< "$body"; }; then
    if [ "$want_tar" = "1" ]; then
      base_url="${health_url%/v1/health}"
      web_dir="$app_dir/$version/apps/web/dist"
      curl -fsS --max-time 6 "$base_url/app/surfaces.json" | cmp - "$web_dir/surfaces.json"
      while read -r digest path; do
        actual=$(curl -fsS --max-time 8 "$base_url/$path" | sha256sum)
        [ "${actual%% *}" = "$digest" ] || { echo "Web verification failed for $path"; exit 1; }
      done < "$web_dir/surfaces.sha256"
      echo "WEB_ACTIVE=desktop+workbench v$version"
    fi
    echo "SYSTEMD=$state"
    echo "HEALTH=$body"
    trap - EXIT
    ok=1
    break
  fi
  sleep 1
done

rm -rf "$stage"
[ "$ok" -eq 1 ] || { echo "relay health check failed for release $version" >&2; exit 1; }
base_url="${health_url%/v1/health}"
curl -fsS "$base_url/v1/releases/SHA256SUMS"
ENDDEPLOY
  if [ "${XIAOAI_BUILD_OTA:-0}" = "1" ]; then
    publish_ota
  fi
}

cmd_deploy_wsl_hostd() {
  require_env XIAOAI_SRC_WSL XIAOAI_RELEASE_VERSION XIAOAI_WSL_USER XIAOAI_WSL_HOSTD_DIR XIAOAI_WSL_HOSTD_SERVICE
  local version="$XIAOAI_RELEASE_VERSION"
  local tar_path="$XIAOAI_SRC_WSL/dist/xiaoaixiaoai-$version.tar.gz"
  local target_dir="$XIAOAI_WSL_HOSTD_DIR/xiaoaixiaoai-$version"
  local tmp_dir="$target_dir.tmp"
  local unit_file="/home/$XIAOAI_WSL_USER/.config/systemd/user/$XIAOAI_WSL_HOSTD_SERVICE"

  echo "==> Upgrading WSL hostd ($XIAOAI_WSL_HOSTD_SERVICE) to v$version"
  runuser -u "$XIAOAI_WSL_USER" -- bash -c 'set -euo pipefail
    rm -rf "$1" "$2"
    mkdir -p "$1"
    tar -xzf "$3" --strip-components=1 -C "$1"
    mv "$1" "$2"
  ' _ "$tmp_dir" "$target_dir" "$tar_path"
  sed -i "s|xiaoaixiaoai-[0-9][0-9A-Za-z.-]*/apps/hostd/src/cli\\.ts|xiaoaixiaoai-$version/apps/hostd/src/cli.ts|" "$unit_file"
  grep -q "xiaoaixiaoai-$version/apps/hostd/src/cli.ts" "$unit_file"
  systemctl -M "$XIAOAI_WSL_USER@.host" --user daemon-reload
  systemctl -M "$XIAOAI_WSL_USER@.host" --user restart "$XIAOAI_WSL_HOSTD_SERVICE"
  sleep 2
  local state
  state=$(systemctl -M "$XIAOAI_WSL_USER@.host" --user is-active "$XIAOAI_WSL_HOSTD_SERVICE")
  echo "WSL_HOSTD_STATE=$state"
  [ "$state" = "active" ]
}

case "$cmd" in
  build) cmd_build "$@" ;;
  deploy-relay) cmd_deploy_relay "$@" ;;
  deploy-wsl-hostd) cmd_deploy_wsl_hostd "$@" ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 2
    ;;
esac
