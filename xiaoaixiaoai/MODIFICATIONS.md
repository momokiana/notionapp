# Local modification notes

Base: the complete Crosery/herdr-pocket `v0.1.5` source at `3b7d070e37ae6c8dc65547e77f983b95dae957f6`. Original copyright, license and notices remain intact. This is not a new official upstream release.

## v0.3.20

- Shared event-bound image references across the Android app, desktop, workbench and Astra. Codex generation events and explicit exports in configured output directories can be previewed and quoted in place.
- Added authenticated, chunked image delivery with content verification. Visual analysis and proactive reports use bounded image inputs. Follow-up work verifies the selected image in the original session before dispatch.

## v0.3.19

- The phone, desktop and workbench share the same permission-checked chat reports and live project groups. Manual assignments take precedence over host project identifiers and workspace paths. Automatic grouping does not change permissions.
- Astra evaluates public progress and recent reports before choosing whether to publish, revisit once or stay quiet. Reports are checked against the source session again before publication. Historical round ends can be expanded in place.

## v0.3.16

- Ames 2.0 stage ten joins conversation history, current desktop activity and verified follow-up events. Host readers track the original session and distinguish pending delivery, accepted input, progress and a completed answer.
- Android uses Expo Updates with a public verification certificate and a paired HTTPS relay. The release runner can ship a signed JS and asset update independently of the APK, relay and hosts. See [Android OTA](docs/android-ota.md).

## v0.3.15

- Includes the Ames 2.0 changes described below. Paired hosts make eligible sessions available to the assistant. An explicit request in the owner's current conversation can send an ordinary message to a verified original session. Drafting and background events do not send messages.
- Added original-session receipts, multi-item work tracking and version checks for edits. Updated the Android conversation, settings and delivery views.
- The release packer excludes local Python caches. Release downloads can be refreshed using an existing signed APK without restarting the running services.

## Ames 2.0 stage nine, local source only

- Astra can answer on the first turn or continue the conversation after seeing a tool result. The relay exposes additional tool definitions on demand and checks permissions independently of the visible menu.
- The relay combines verified outcomes with a separate conversational passage. Android and web share the protocol's source labels and passage boundaries. Voice playback uses the same saved response. Recent conversation stays scoped to the owner and current grants.
- An isolated [journey test](apps/relay/test/round9-journey.test.ts) covers discussion, revision, a reminder, confirmation, original-message readback and one authorized notification. See the [runtime guide](docs/ames-boundaries.md) for limits and test entry points. No live device or account was used.

## Ames 2.0 stage eight, local source only

- The relay now returns real commit outcomes to the active Astra turn. Draft confirmation, execution records, conversation and durable work each have their own lifecycle. Registered tools declare their service, authority and effects.
- Work items carry versioned sources and can be paused or taken over from the Android app. Conversation references, verified reply links and completion notices are checked against their original grants.
- The [runtime guide](docs/ames-boundaries.md) describes the boundaries and test entry points. These changes have only been exercised locally.

## Ames 2.0 stage six, local source only

- The selected Astra model handles text, transcribed speech and authorized events. Local intent parsers, speech-name guessing, secondary conversation models and automatic fallback were removed. A missing or interrupted model stops new decisions. Existing deadlines and receipt reconciliation remain operational.
- The relay checks the authenticated caller, explicit per-session grants, foreground or background access, destination and current versions. Assignments do not grant access. The Android app can grant, change or revoke access. A send requires separate confirmation of the current draft.
- See [the architecture and regression guide](docs/ames-boundaries.md) for call paths, deterministic behavior and test entry points. These checks use isolated fixtures. They do not verify a live account, a real desktop window or a new Android build.

## Earlier Ames 2.0 local implementation and integration checks

- See [the usage and verification guide](docs/ames-2.md) for setup, test scope and limitations. No production deployment, package publication or physical device installation is part of this work.
- The host, relay and shared protocol associate a request with a specific conversation, original message, turn and reply. Native Codex Desktop, Antigravity Sidecar and DSH Web integrations have separate capability checks. Unknown outcomes can be reconciled without resending. An unverified session remains available for reading and drafting.
- The relay keeps project roles, evidence, reminders, follow-ups and opt-in briefings across restarts. It separates private conversation, long-term preferences and ledger data from project instructions. Owner commands and verbatim bodies have distinct parsing paths. A quoted reply banner cannot grant a model new tools.
- The Android client provides conversation, messages and agenda tabs, original-message links, manual takeover, memory management, receipt review and separate notification preferences. Offline ledger retries are scoped to a pairing. Older entries without an owner remain local. Only static artwork is used. New phone credentials include the issuing relay and viewer ID in secure storage. In-flight pairing, log uploads and delayed read markers guard against a change of registration or an intervening update.
- Submitted requests retain their deadline while awaiting confirmation from the host. A late receipt updates the same follow-up across chat clears, pauses and restarts. Ordinary notices navigate only to verified sources. Chat, voice and demo flows handle interruptions, draft edits and consent separately.
- Named reply drafting uses only the chosen turn and the current instruction. A confirmed project handoff binds its assignment and original conversation. Outstanding receipts survive restarts and clearing chat. The phone warns if a manual reply would duplicate a pending submission.
- Live and Realtime calls suppress work context and queued progress during quiet periods. Preference checks distinguish common contradictory statements from different subjects and conditions. Ordinary conversation has fewer paths into work tools.
- Added focused tests covering identity changes, ambiguous targets, interrupted connections, privacy boundaries, stale and late receipts, duplicate updates, time changes, notification revocation and owner takeover. Desktop client observation and Android emulator checks use separate isolated fixtures.

## Current implemented difference

- `apps/relay/src/server.ts`: associate each already-authenticated background notification socket with its device ID. Remove its subscription synchronously and close it when that registration is revoked/replaced. This is an internal lifecycle fix; no wire message, token type or database table is added.
- `apps/relay/test/notify-revocation.test.ts`: isolated regression coverage for the original leak, multiple notification sockets, unaffected viewers and related registration/close behavior. No real credentials, model endpoint or Agent session is used.

`UPSTREAM-FILES.json` preserves all 403 original Git blob IDs, SHA-256 values and Git modes for comparison. `UPSTREAM.md` records import provenance. The first baseline install used the original lockfile unchanged. The subsequently approved GPT-login integration adds exactly `@earendil-works/pi-ai@1.4.0`, `proper-lockfile@4.1.2` and development typing `@types/proper-lockfile@4.1.4` to the relay package and updates the workspace lock; the root Node minimum becomes 22.19 for that SDK. The model/interface implementation and isolated validation are tracked separately and are not claimed to be deployed or real-account verified.

## Resumed development checks (2026-11-17)

- [GPT transport tests](<apps/relay/test/gpt-login.test.ts>): fix the fixture provider's stream-option type mismatch by using TranscriptContext and omitting unused options; verify the pinned SDK's actual transcript additional_tools declaration in both fake-HTTP rounds, including name, description and schema. Runtime GPT transport/storage code and the lockfile are unchanged this round.
- [GPT configuration tests](<apps/relay/test/gpt-login-config.test.ts>): add four isolated cases for explicit credential paths, parsing without account IO, file/env precedence, and rejecting mixed HTTP/OAuth settings without echoing private values.
- Actual checks on Node 24.22.2 / pnpm 12.15.0 after a frozen-lockfile install with lifecycle scripts disabled: GPT 20/20; relay 88/88 (includes those 20), no failed/cancelled/skipped tests; protocol/update/relay/hostd typechecks passed. Mobile/site are excluded from that workspace check. No real account/model/Agent, mobile build, device install or production deployment was used.
- [Current progress and own-app checklist](<../docs/migrations/2026-11-17-resumed-development.md>) records the initial reproduced failures and remaining release identity, upstream update/download links and DSH integration work. It does not amend the historical source-transfer manifest.

## XiaoAiXiaoAi first owned build and acceptance (2026-11-18)

- Product identity is now 小爱小爱, assistant 爱弥斯, applicationId `dev.notifier.xiaoaixiaoai`, scheme `xiaoaixiaoai`, version `0.1.0`. The [first-use record](<../docs/migrations/2026-11-17-xiaoaixiaoai-first-use.md>) separates source checks, native build, deployment and actual-account/device acceptance.
- Protocol, pairing pages and all update consumers use the owned identity. With no owned release repository configured, remote checks/downloads and upstream fallbacks fail closed, including cached mobile releases; explicit local server/host bundles remain supported. Output assets use `xiaoaixiaoai-*`, not upstream APKs.
- Relay identity/style configuration preserves its own tool loop and fixed permission/factual rules; only the display name is added to the existing settings channel. GPT transport/storage code is not replaced. The user-selected portrait is used by the Android client and pairing page, with [separate artwork rights](<apps/mobile/assets/brand/USER-ARTWORK.md>).
- Android sources have been adapted and checked. Eight localized React Compiler lint fixes preserve stream/polling behavior; no global lint rule is disabled. Config plugins retain prebuild-based native generation and reject missing owned release signing rather than falling back to the public debug key. Real signing material stays outside source.
- Current complete workspace checks: 183 passed, one Windows-only skipped, no failures, four package typechecks passed. Mobile identity/policy tests: four passed; mobile typecheck passed; lint has no errors and four unrelated warnings. The independently signed ARM64 APK now builds and its package and signer have been verified. A separate x86_64 build with identical bundled JavaScript passed the Android emulator acceptance against a loopback relay with a synthetic model. These are not phone or real-model results. The early Maven/JVM failures were resolved without disabling external HTTPS validation or changing dependency versions.
- The independent relay is live; the isolated GPT authorization and one explicitly approved, tool-free text probe succeeded. Only the new relay was restarted for text-model activation. The first-use record separates that evidence from emulator testing and user-confirmed phone acceptance.

## Android 0.1.2 — Starlight theme

- [Theme and build record](<apps/mobile/docs/starlight-theme.md>): ice-blue and cherry-pink palettes, static star trails, portrait frame, and coordinated light and dark presentation. Only the Android client changes. The signed release keeps the original package and signer; no relay or protocol upgrade is required.

## Source identity (2026-11-18)

- The active project moved from `pocket/` to `xiaoaixiaoai/`. Active pnpm scopes, CLI wrappers, systemd/launchd units, build scripts and Android bridge use the owned names. Old download paths are compatibility copies, not a second source tree.
- Historical upstream presentation and installation examples were later removed during repository cleanup (2026-11-19); the original [copyright and notices](<NOTICE.md>) and [license](<LICENSE>) remain retained.
- Android 0.1.5 requires the matching native APK. The Android package, signer, scheme, on-device settings keys, notification channel IDs and HTTPS relay endpoint are unchanged. Runtime relay `POCKET_*` configuration and wire version are unchanged; there was no server restart, data move, or physical-phone installation. New host installs use their own folders and service names; do not run the new installers over an older environment without planning a migration.
- Local checks: 183 workspace tests passed (one Windows-only skip), 52 installer/auth/mobile checks passed, four package typechecks and Android typecheck passed, Android lint had zero errors and three pre-existing warnings. Private relay bundle self-tests passed without deployment. [0.1.5 ARM64 APK](<dist/小爱小爱-0.1.5.apk>) verified with original signer, code 1005, new native bridge and packaged AGPL/OFL notices. SHA-256: `683d0f830e2ac981bab6955ddb09530c2aa08f6bee92a245ad80261b7f5c0283`.

## Runtime sessions preview (0.1.6, 2026-11-18)

- Added an opt-in separate [project-session view](<docs/runtime-sessions.md>) for one paired, allowlisted viewer; no runtime history/attachments/terminal actions or approval forwarding. Hostd can run project-only and read-only. Session identity is explicit; requests are fenced locally before dispatch and are not automatically retried. Ordinary Herdr paths remain separate.
- DSH 0.2.1-rc.3: private Unix socket through the same owner process; select workspace members, then queue text only to the exact authorized live root session. Codex: same authorized App Server only, authenticated local transport, allowlisted loaded thread and strict idle preflight. No verified attach path to the running Windows MSIX desktop app; no cold auto-resume, or claiming a saved thread is live.
- Isolated DSH tests used the installed Cordis Loader with synthetic services. Full phone-equivalent WebSocket chain passed against both current source and the checksum-verified frozen 0.1.0 relay, including unauthorized viewer and duplicate request rejection. Codex loopback fixture confirmed read/dispatch/receipt invariants without Desktop. No live DSH/Codex sessions, phone or servers were changed.
- Verified owner-signed [0.1.6 Android preview](<dist/小爱小爱-0.1.6-项目会话测试.apk>) (ARM64, code 1006; SHA-256 `dd9391711f92814a1f3d6197fa5d446a7ba4ede6c89922ff896cb1a3d1a36a6b`) and private [local computer bundle](<dist/xiaoaixiaoai-0.1.6-host-preview.tar.gz>) (SHA-256 `207adc66e286089be2b3e57abf408b77bfda2bff535b440d70840ed45d885b7e`). The latter is not a request to deploy a relay. Database, signer and on-device application identity stay unchanged.

## DSH directory and local follows (0.1.7, 2026-11-18)

- The [project-session guide](<docs/runtime-sessions.md>) separates once-per-phone/profile read sharing from bookmarks and per-session send authorization. The opt-in DSH directory uses stable ID pagination and private title/ID search, with unfiled and archived groups. Existing explicit workspace lists retain their narrower scope. No history is exposed and nothing is broadcast to assistant models or other devices.
- Android adds the directory and a local follow list, explicit `关注 DSH` / `取消关注 DSH` shortcuts with user selection, and optional **foreground-only** running-to-idle notices. Follows store only opaque IDs and preferences for the current pairing. No background DSH push or Codex Desktop attach is claimed.
- The DSH fixture paged 151 synthetic session rows; scope, exact lookup after a move, read-only writes, and log redaction passed. Current and checksum-verified 0.1.0 relays passed WebSocket regression. Workspace: 214 passed, one platform skip; mobile: 12 passed, typechecked, lint zero errors and two existing warnings. No live profile, current session, server, or phone was changed or used for these tests.
- Same-owner signed [Android 0.1.7 preview](<dist/小爱小爱-0.1.7-DSH会话测试.apk>) (ARM64, code 1007; SHA-256 `188fe96cd335e580a0305e3b098ca3ca7948e151ed4bdaacb3d15bcedbfb7fa2`) and [computer preview](<dist/xiaoaixiaoai-0.1.7-host-preview.tar.gz>) (SHA-256 `71e082ce5f63c115968273fd445f95f2223f54102998f81658729603fff1c9f9`). Existing APKs remain unchanged. There is no relay deployment in this delivery.
- Installed the matching x86-64 release in an isolated Android API 35 emulator. Its Hermes bytecode was byte-for-byte identical to the delivered ARM64 APK (`7ce31c34ec9331144587c5390cee62217d01357f70b4206bdbb77bf4526118b9`). The real Android UI paired through a checksum-verified frozen relay on loopback and used the packaged host with the installed Cordis Loader and synthetic DSH services. Verified full-profile directory filters, search past the first page, follow persistence after app restart, one confirmed exact-session prompt, running state, and a displayed foreground idle notice. The read-only overlay also composed in a fresh DSH home without booting the active profile. This does not certify the actual phone or live DSH/Codex; the acceptance fixture was shut down.

## Computer relay proxy (0.1.8)

- Added opt-in `run --relay-proxy` for an existing local HTTP CONNECT proxy and an HTTPS relay. The WebSocket uses its own proxy agent and verifies the original relay certificate. The option does not proxy local runtime interfaces or alter global network settings. The two focused tests and workspace typechecks passed. No Android or relay deployment is required for this computer-only change.

## DSH profile sending and private task notices (0.1.9)

- The same paired viewer can select eligible ordinary sessions across the original profile after an explicit profile-wide grant. An optional exact-ID native resume supports existing inactive sessions when the user confirms a send. Archived, ambiguous, delegated and migration-required sessions remain read-only. Legacy exact allowlists and default read-only behavior are unchanged.
- Track verified DSH message admissions and correlate each request with the exact turn that claimed it. Report a real step completion, waiting for native approval or a question, and the recorded end/stop separately. No prompt, question text, reply or approval is transported by these events. The relay validates original sender and host, persists a bounded private notice queue, and replays only to that sender through the existing native notification channel. Old relay versions continue to transport session browsing and sends without this notification feature.
- The Android app supports explicit conversational drafts and notification links to the exact authorized session; no automatic send or approval. Existing Android app ID, signer, native preferences, and notification channels are preserved. The same-owner ARM64 0.1.9 APK (code 1009) has SHA-256 `0ee76a8ee2bdad76d125ac86dab61e7d25aaa33dd4cfb8d06d216726d8e78713`. The x86_64 and ARM64 builds have identical bundled Hermes JS (`84e9f960932c92fc02fb6821f8b05a4baa7fdaeaec1fe045851a369cdf8fcbed`).
- Typechecks passed; workspace 236 pass / one platform skip with the installed Cordis Loader, followed by a passing dormant/unfiled host regression. Separate script tests 43 pass; Android checks 13 pass; lint zero errors and two existing warnings. The installed signed app on an Android API 35 emulator paired to a loopback relay, resumed an exact existing synthetic DSH session only on the confirmed send, received one queue receipt, and received progress, decision, and completion in the Android notification shade after going to Home. Tapping the final receipt located the exact session without sending. A synthetic old database survived additive migration and binary rollback. No actual phone, live sessions, cloud deployment, or Windows Desktop Codex was used for acceptance.
- The already-approved WSL host helper was updated in place without re-pairing, and the exact next-start DSH overlay was installed. The live DSH was not restarted; actual access still waits for normal DSH startup. Following explicit approval, only the existing independent relay was switched to 0.1.9 after an integrity-verified, owner-only SQLite backup on its own server. Its original database, credentials/configuration and public URL stayed in place. Strict TLS health and the retained WSL device's authenticated reconnection passed. No prompt was sent and no notification went to the real phone as a test. The old release remains available for rollback.
- Real-device and live-host acceptance (2026-11-20): the 0.1.9 relay and integrity-verified SQLite database were migrated to the new independent HTTPS relay endpoint with automated short-lived TLS renewal and DeepSeek text assistant configuration (retaining the prior GPT OAuth configuration backup). WSL DSH restarted cleanly with the 0.1.9 bridge and direct hostd connection, and the owner confirmed end-to-end 0.1.9 pairing, assistant chat, and DSH session flow on the physical Android phone.

## Android client

**Delivery correction:** the official upstream APK was inspected as a reference; it is not this project's app or deliverable. Our independently signed ARM64 app was built from the complete source in `apps/mobile` with its own identity and deployment. On the actual phone with its VPN connected, the user confirmed pairing, chat, history recovery, reconnect and a scheduled notification that arrived in the background and opened the app when tapped. Direct access without the VPN was not verified. The official APK was not included in this migration. No additional Keystore hardening or exact-message notification deep links are claimed.

## Not implemented by these notes

GPT login integration and DSH launcher/session integration have separate contracts and evidence; their public-source investigation does not establish that a real model, PC, relay deployment or phone works. Existing App data and model credentials are not part of this source tree. No production service or real device has been changed as a consequence of this import or notification patch.

## Session detail, mobile question answering, auto-update & Windows runtimes (0.2.0, 2026-11-20)

- **Session message viewing and interactive question answering (`runtimeSessions.detail`, `runtimeSessions.answer`)**:
  - `apps/hostd/integrations/dsh/index.mjs` adds `POST /v4/detail` (`sessionController.inspect` with `user-questions/request` foreground waterfall tracking and post-timeout `continued` detection) and `POST /v4/answer` (desktop-vs-mobile `NO_PROVIDER` waterfall resolution and `userQuestions.answer` resume). Read-only or archived sessions keep pending questions in `readonly` state.
  - `apps/hostd/src/runtime-sessions.ts` routes `runtimeSessions.detail` / `runtimeSessions.answer`, clamps payloads, enforces idempotent local ledger fencing on answers, and rejects `antigravity` writes/answers with `forbidden`.
  - `apps/mobile/src/components/RuntimeSessionDetailCard.tsx`, `DshDirectoryPanel.tsx`, `RuntimeSessionsPanel.tsx`, `dsh-task.tsx`, `devices.tsx`, and `agents.tsx` add conversation history rendering, interactive single/multi-select & custom-text answering, direct message sending when authorized, and cross-runtime filtering (`DSH`, `Codex`, `Antigravity`).
- **In-app release updates via paired relay & `momokiana/notionapp`**:
  - `packages/protocol/src/index.ts`, `packages/update/src/index.ts`, and `apps/relay/src/server.ts` set `RELEASE_REPO = "momokiana/notionapp"` (`RELEASE_UPDATES_ENABLED = true`) and serve verified `SHA256SUMS`, APK, and host tarball assets under `GET/HEAD /v1/releases/<asset>` with strict filename filtering and non-symlink regular-file checks (returning `404` otherwise).
  - `apps/mobile/src/lib/update.ts` checks for updates every 4 hours and prefers the paired relay's `/v1/releases/` endpoints for `SHA256SUMS` and APK download with fallback to GitHub Releases mirrors, verifying SHA-256 digests before opening the system `PackageInstaller`. Note: `0.1.9` APK builds had `RELEASE_REPO = null` disabled by policy, so `0.2.0` must be installed once manually on the phone before future in-app updates trigger automatically.
- **Native Windows Codex (`CodexLocalRuntime`) & Antigravity (`AntigravityRuntime`)**:
  - `apps/hostd/src/codex-local-runtime.ts` opens Codex `state_5.sqlite` read-only, parses large rollout JSONL logs via bounded tail byte windows (avoiding full-file loads), probes idle/running/archived status, and optionally resumes/starts turns via native `codex.exe app-server --listen stdio://` with `RuntimeTaskEvent` progress/attention/completion tracking.
  - `apps/hostd/src/antigravity-runtime.ts` scans Antigravity `brain/*/transcript.jsonl` via bounded head/tail windows, infers workspace projects, extracts user/assistant/tool messages and pending `ask_question` items (`state: "attention"`), and strictly enforces read-only access (`canSend: false`).
  - `apps/hostd/src/winservice.ts` accepts `--runtime-only`, `--runtime-config`, and `--relay-proxy` during Windows scheduled-task service installation.
- **Checks and build verification (Node 24.22.2)**:
  - Workspace typechecks (`packages/protocol`, `packages/update`, `apps/relay`, `apps/hostd`): 0 errors; workspace & script `node --test`: 302 tests (`299 pass`, `0 fail`, `3 skipped`).
  - Mobile typecheck: 0 errors; ESLint: 0 errors (2 pre-existing unrelated `@typescript-eslint/array-type` warnings in `agents.tsx` and `ansi.ts`); mobile `node --test`: `13 pass`, `0 fail`.
  - Release artifacts: `xiaoaixiaoai-0.2.0.tar.gz` (SHA-256 `71a8a35a54d472ca4c08e86bbf08152c67e9b2055fceb2d34df65ff9c62f16f3`); signed ARM64 APK (`xiaoaixiaoai-0.2.0-android-arm64.apk` / `小爱小爱-0.2.0.apk`, `versionCode 2000`, `53194064` bytes, `apksigner` cert SHA-256 `663f23d96402904afa5e92df0e5f05fb215fd4557e701e85a62dd8e6759ab393`, APK SHA-256 `1c12781f088537f28ca63ce2519cafcd4a5c87a35b89e6e2dc62edcc6b6a863e`, Hermes bundle SHA-256 `06c754e06fdfa58a652a6841fbf11bed2441430ef4c36a19f713531276b62202`).
- **Deployment status**:
  - Upgraded the independent relay to `0.2.0` after an integrity-checked SQLite backup, staged `0.2.0` assets under its private releases directory (`SHA256SUMS`, `200 OK` on `/v1/releases/*`), upgraded the WSL DSH bridge and runtime-only hostd (`v2/browse` & `v4/detail` 200 OK), and installed/started the Windows native `hostd` service exposing local Codex and Antigravity metadata (observing 21 projects and 97 sessions locally, and both hosts online at `0.2.0` with `runtime-sessions` + `runtime-detail` capabilities). Real physical-phone testing of the `0.2.0` APK waits for manual APK installation on the phone.

## Patch release (0.2.1, 2026-11-20)

- **Bounded project/session catalog (`CodexLocalRuntime`, `AntigravityRuntime`)**: enforce the 20-project and 100-session `RuntimeSessions` bounds inside both local runtime `list()` implementations so having more than 20 local workspaces never triggers `OFFLINE`.
- **Antigravity summary DB & clean history extraction (`apps/hostd/src/antigravity-runtime.ts`)**: optionally read adjacent `conversation_summaries.db` (read-only) for real encoded `workspace_uris` (`file://`), conversation titles, `CASCADE_RUN_STATUS_RUNNING` / `IDLE` state, and subagent/killed exclusion (`nesting_depth > 0`, non-empty `parent_conversation_id`, `killed = 1`), while ignoring `<CONTEXT_SUMMARY>` and `<SYSTEM_MESSAGE>` blocks in `extractUserRequest`.
- **Codex `thread/resume` scaling & Windows verbatim path fix (`apps/hostd/src/codex-local-runtime.ts`)**: pass `excludeTurns: true` on `thread/resume` to avoid serializing full large rollout history over stdio, and strip `\\?\` prefixes during `cwd` normalization.
- **Mobile session list timestamps (`apps/mobile/src/components/RuntimeSessionsPanel.tsx`)**: display `relTime(session.updatedAt)` alongside session state and sendability.
- **Verification & release (`0.2.1`, Node 24.22.2)**:
  - All 5 `tsc --noEmit` checks and mobile ESLint passed with 0 errors (2 pre-existing warnings in `agents.tsx` and `ansi.ts`). Backend/script `node --test`: `304` tests (`301 pass`, `0 fail`, `3 skipped`); mobile `node --test`: `13 pass`, `0 fail`.
  - Release artifacts: `xiaoaixiaoai-0.2.1.tar.gz` (SHA-256 `d2c299ef2f171aa49c443da672addc702d9759b1e1922ca0da771c2b092f98c0`); signed ARM64 APK (`versionCode 2001`, `53194140` bytes, cert SHA-256 `663f23d96402904afa5e92df0e5f05fb215fd4557e701e85a62dd8e6759ab393`, APK SHA-256 `aec31cf2b7bd91fc030ea79c59426b7194a09510767f8ba6864d780b07fb5b46`, Hermes JS SHA-256 `460365db6fc60c403503097da31f2059a9caad37ad83a5d9c5b7b836020f624a`).
  - Deployed `0.2.1` to the relay (including `/var/lib/xiaoaixiaoai/releases/*`), WSL DSH bridge/host, and Windows native `hostd`; live probes observed `antigravity` cleanly resolving top-level workspace projects (`4` projects, `5` sessions, `0` fallback titles) and `codex` capped cleanly at `20` projects (`80` sessions), with both hosts online at `0.2.1`. Physical phone testing waits for manual installation of `0.2.1` (replacing the pre-auto-update `0.1.9` build; once `0.2.0` or `0.2.1` is installed on the phone, subsequent versions update in-app automatically).

## Unified runtime agent & assistant pool (0.2.2, 2026-11-20)

- **Unified `source: "runtime"` Agent & Session Pool (protocol + hostd)**:
  - `packages/protocol/src/index.ts` adds `"runtime"` to `AgentSource` (`parseAgentKey`), adds `canSend?: boolean` and `readOnlyReason?: string` on `Agent`, and extends `session.events` results with optional `pendingQuestions`, `canSend`, and `readOnlyReason`.
  - `apps/hostd/src/runtime-sessions.ts`, `apps/hostd/src/runtime-bridge.ts`, `apps/hostd/src/codex-local-runtime.ts`, and `apps/hostd/src/host.ts` add opt-in `publishAgents: true` and `allowAssistant: true` flags in `runtime.json` (preserving strict default `--runtime-only` isolation when omitted). When enabled, DSH, local Codex (`ORDER BY archived ASC`, with `directoryReply` scoping `dsh:archive` solely to DSH), and Antigravity sessions are published together into `Agent` snapshots grouped by project (`where`), bridging `session.events`, `"session"`/`"terminal"` streams, `agent.seen`, `terminal.read`, and `terminal.send` (dispatching structured answers when an open single `ask_user_question` exists or queuing turns) while keeping Antigravity read-only (`canSend: false`).
- **爱弥斯 Assistant cross-runtime search & dispatch (`apps/relay/src/assistant`, `apps/hostd`)**:
  - Added `allowAssistant` opt-in authorization (`from === "relay"`) for `sessions.list`, `sessions.search`, `sessions.read`, `sessions.usage`, and unified `Agent` calls, alongside phonetic/CN aliases (`"反重力"`, `"深度求索"`, `"DSH"`) in `lookup.ts` & `prompts.ts`, `pendingQuestions` / read-only annotations in `read_agent`, and early read-only refusal in `send_to_agent`.
- **Unified Mobile Home & Native Chat UI (`apps/mobile`)**:
  - `apps/mobile/src/app/(tabs)/agents.tsx`, `apps/mobile/src/app/agent/[key].tsx`, `apps/mobile/src/components/detail.tsx`, and `apps/mobile/src/components/RuntimeQuestionPrompt.tsx` unify DSH, Codex, and Antigravity into the Home tab, hide the `hc`-only `+` FAB and irrelevant `"终端"` PTY tab when absent, display interactive `RuntimeQuestionPrompt` pickers above the sticky bottom `Composer`, and render a compact read-only indicator when `canSend === false`.
- **Verification & release (`0.2.2`, Node 24.22.2)**:
  - All 5 `tsc --noEmit` checks (`packages/protocol`, `packages/update`, `apps/hostd`, `apps/relay`, `apps/mobile`) passed with 0 errors; mobile ESLint passed with 0 errors (2 pre-existing warnings in `agents.tsx` and `ansi.ts`); `apps/mobile` unit suite `13/13` passed before final hostd-only runtime tweaks; backend + script `node --test` after final edits passed `290 pass`, `0 fail`, `3 skipped` (`4` protocol, `18` update, `125` hostd, `103` relay, `43` scripts).
  - Release artifacts: `xiaoaixiaoai-0.2.2.tar.gz` (SHA-256 `c09e1318ee5f1b35a4dcecbf4d39df3d4039c93227be9c02efaf04095f066c80`); signed ARM64 APK (`versionCode 2002`, `52091536` bytes, cert SHA-256 `663f23d96402904afa5e92df0e5f05fb215fd4557e701e85a62dd8e6759ab393`, APK SHA-256 `546cf31f329d832170028c08038ed1917f629fa960ab2fa9a64d0738edf3a359`, Hermes JS SHA-256 `cc7829de3f241cad3bf801d9f238ca4ffe48535d4eb62630f83ebee31170a3c5`).
  - Deployed `0.2.2` to the relay (including `/var/lib/xiaoaixiaoai/releases/*`), WSL DSH bridge/host, and Windows native `hostd`; live state verification confirmed both hosts online at `0.2.2` with `59` unified `source: "runtime"` agents (`31` DSH writable, `23` Codex writable, `5` Antigravity read-only).
