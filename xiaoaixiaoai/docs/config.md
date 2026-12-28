# Relay configuration for Astra and voice

Astra handles conversation, planning and tool selection for text, speech transcripts and authorized events. The relay verifies every proposed operation against the authenticated owner, current permissions, destination and version. Local speech recognition and playback are optional.

## Where settings come from

1. Set environment variables in the service's private environment file. Common paths are `/etc/xiaoaixiaoai/relay.env` for systemd and `relay.env` beside the Docker Compose file. The [example file](../deploy/relay.env.example) lists variable names.
2. Optionally set `POCKET_CONFIG` to a JSON file containing text, voice and time zone settings. A nonempty environment variable takes precedence over a file value. An unreadable or invalid JSON file stops startup. Set the port, database path, admin token and public URL through the environment.
3. An admin can override providers and model order in `/admin`. These changes take effect immediately and persist in SQLite across restarts. `POST /v1/admin/models/reset` explicitly clears them and restores startup settings. Check the saved order before assuming an environment change has taken effect.

Keep API keys, tokens and credential files on the relay, outside source control. `/v1/health` exposes provider names only. The admin provider list masks keys. A model request can disclose authorized conversation context to the selected endpoint, so use a trusted endpoint and keep secrets out of prompts.

## 托管发布的流水线报告

在 relay 的环境中设置独立的 `POCKET_RELEASE_REPORT_TOKEN`，至少 32 个字符，且与管理员令牌不同。把同一个随机令牌放进可信流水线的密钥存储。该令牌只用来查看已确认的发布任务和提交程序检查结果。CI 请求使用 HTTPS 和 `Authorization: Bearer …`。聊天、终端内容和手机令牌都不能提交报告。

交接卡确认后，流水线用 `GET /v1/assistant/release-reports` 查找 `releases` 中项目、版本和环境完全匹配的任务。任务带有 `releaseId`、`preflightChecks`、`acceptanceChecks`，以及两阶段各自最近的报告序号。未确认或已结束的任务不在列表中。

把最终工件的校验值和实际检查结果作为 JSON 发送至 `POST /v1/assistant/release-reports`。例如，发布前要求自动测试 18/18 通过和回滚演练通过时，检查 ID 可分别用 `tests` 和 `rollback`，与交接卡保持一致。

```json
{
  "releaseId": "f81d4fae-7dec-11d0-a765-00a0c91e6bf6",
  "project": "demo",
  "version": "v1.4.2",
  "environment": "staging",
  "phase": "preflight",
  "sequence": 1,
  "runId": "build-42",
  "artifactSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "checks": [
    { "id": "tests", "ok": true, "passedTests": 18, "totalTests": 18 },
    { "id": "rollback", "ok": true }
  ]
}
```

报告收到 HTTP 202 表示已记录。修正结果时使用递增序号，两个阶段独立计数。缺项或失败会记录在检查结果里。**预检通过只更新记录，仍须本人另行确认发布。** 报告接口不会发送 Agent 指令或部署工件。送达状态不明时，请查执行现场和流水线回执。

只有已有 `submitted` 记录的任务才能提交 `phase: "acceptance"` 报告。报告必须匹配原来的 `releaseId`、`runId`、工件 SHA-256 和目标。请填写实际部署结果，例如 `{ "id": "deployment", "ok": true }`，以及交接卡要求的后置检查，例如 `{ "id": "health-http-200", "ok": true }`。已过期的授权、目标不匹配或序号冲突会返回 HTTP 409。

## Text assistant

### Selecting a single primary

`POCKET_ASSISTANT_MODELS` holds a comma-separated list of `provider:model` entries. **Only the first entry receives assistant requests.** Remaining entries are candidates for an explicit switch. There is no built-in model selection.

```sh
POCKET_ASSISTANT_MODELS=gpt-login:gpt-6.3-astra,gpt-login:gpt-6.2-astra
```

Use the exact ID available to your account. The pinned Pi catalog includes `gpt-6-astra`, `gpt-6.2-astra` and `gpt-6.3-astra`. HTTP adapters accept the `astra` alias or a GPT-6 Astra ID, including the `openai/` prefix or an Astra healthcare variant. The returned model ID must match the requested ID exactly. Catalog membership alone cannot establish account access or verify how a third-party gateway routes requests.

A provider prefix can name a preset, `gpt-login`, `custom`, a file-defined provider or a provider with its own base URL. Entries without a recognized prefix use `POCKET_ASSISTANT_PROVIDER` (default `custom`). The parser preserves existing non-Astra settings. Selecting a non-Astra primary disables intelligent operations. Missing configuration, authentication failure, a timeout or an invalid response stops new decisions. There is no automatic switch, local planning or replay when service returns. Previously scheduled reminders, authorized synchronization, manual controls and receipt handling can continue.

The transport normally allows 25 seconds for first content and 120 seconds total. A shorter turn deadline or cancellation can stop it earlier. During OAuth refresh only the total timer runs. When a saved primary is missing after restart, the console keeps its place in the order. Explicitly choose another primary before deleting an active provider, or reset the overrides.

### Providers

These are transport presets from [providers.ts](../apps/relay/src/assistant/providers.ts). They preserve the existing configuration format. A preset by itself does not enable a model or guarantee Astra support.

| id | Vendor | Protocol | Default base URL | Notes |
|---|---|---|---|---|
| `anthropic` | Anthropic | Anthropic Messages | `https://api.anthropic.com` | `x-api-key` header, `anthropic-version: 2023-06-01` |
| `openai` | OpenAI | Chat Completions | `https://api.openai.com/v1` | sends `max_completion_tokens` (`max_tokens` is deprecated there) |
| `gpt-login` | existing GPT OAuth | Pi OpenAI Responses (`pi-openai-oauth`) | fixed by Pi | explicit credential file only |
| `deepseek` | DeepSeek | Chat Completions | `https://api.deepseek.com` | Anthropic-compatible: `https://api.deepseek.com/anthropic` |
| `qwen` | Alibaba Cloud Model Studio (DashScope) | Chat Completions | `https://dashscope.aliyuncs.com/compatible-mode/v1` | Singapore: `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. Keys belong to one region. Anthropic-compatible: `https://dashscope.aliyuncs.com/apps/anthropic` |
| `moonshot` | Moonshot Kimi | Chat Completions | `https://api.moonshot.cn/v1` | International: `https://api.moonshot.ai/v1`. Sends `max_completion_tokens` (its docs deprecate `max_tokens`). Anthropic-compatible: `https://api.moonshot.cn/anthropic` |
| `zhipu` | Zhipu GLM (BigModel) | Chat Completions | `https://open.bigmodel.cn/api/paas/v4` | Z.ai uses `https://api.z.ai/api/paas/v4` |
| `siliconflow` | SiliconFlow | Chat Completions | `https://api.siliconflow.cn/v1` | International: `https://api.siliconflow.com/v1` |
| `volcengine` | Volcengine Ark (Doubao) | Chat Completions | `https://ark.cn-beijing.volces.com/api/v3` | |
| `openrouter` | OpenRouter | Chat Completions | `https://openrouter.ai/api/v1` | model names look like `vendor/model` |
| `gemini` | Google Gemini | Chat Completions | `https://generativelanguage.googleapis.com/v1beta/openai` | |
| `ollama` | Ollama (local) | Chat Completions | `http://localhost:11434/v1` | no key. In Docker use `http://host.docker.internal:11434/v1` |
| `custom` | your own gateway | Anthropic Messages unless set | none: set `POCKET_ASSISTANT_URL` or `POCKET_CUSTOM_BASE_URL` | the meaning `POCKET_ASSISTANT_URL` always had |

Chat Completions uses `{base}/chat/completions` and Messages uses `{base}/v1/messages`. Both require a complete server-sent event stream. Chat Completions must identify the model in the first chunk and end with a matching finish reason and `[DONE]`. Messages must identify the model at `message_start` and close each content block and the message. Tool arguments must decode to an object. A structurally valid unknown tool in a tool-enabled turn goes to the permission check for rejection and correction. Incomplete calls or damaged streams terminate the turn before any call from that response runs.

### Per-provider variables

`<ID>` is the provider id in upper case, `-` replaced by `_` (`my-gw` becomes `POCKET_MY_GW_…`).

| Variable | Meaning |
|---|---|
| `POCKET_<ID>_API_KEY` | key for this provider (not needed for `ollama`) |
| `POCKET_<ID>_BASE_URL` | replaces the preset's base URL (international endpoints, proxies). Required for ids that are not presets |
| `POCKET_<ID>_PROTOCOL` | `openai` or `anthropic` for HTTP providers |
| `POCKET_<ID>_AUTH` | `bearer`, `x-api-key`, `api-key` or `none`. Defaults to `x-api-key` for Messages and `bearer` for Chat Completions |
| `POCKET_<ID>_EXTRA_BODY` | JSON object of scalar generation options, e.g. `'{"reasoning_effort":"high"}'` |

Allowed extra fields are `temperature`, `top_p`, `top_k`, `frequency_penalty`, `presence_penalty`, `seed`, `reasoning_effort`, `verbosity`, `enable_thinking`, `max_tokens` and `max_completion_tokens`. Unknown fields or overrides to routing, messages and tools block the request. Use single quotes around JSON in an environment file. The relay accepts loaders that retain the quotes.

An additional gateway can use `POCKET_MYGW_BASE_URL=https://llm.example.com/v1`, `POCKET_MYGW_API_KEY=…` and `mygw:gpt-6.3-astra`. New provider IDs default to Chat Completions. Reserved IDs are `assistant`, `voice`, `moss`, `admin`, `public`, `trust`, `port`, `host`, `db`, `config` and the dedicated `gpt-login`. The console requires a new key for a different authenticated endpoint. It never forwards the previous destination's key or custom headers to that endpoint.

### Shorthand for the default provider and the other assistant settings

| Variable | Default | Meaning |
|---|---|---|
| `POCKET_ASSISTANT_PROVIDER` | `custom` | provider for list entries without a prefix |
| `POCKET_ASSISTANT_KEY` | | key of the default provider (a provider's own `POCKET_<ID>_API_KEY` wins) |
| `POCKET_ASSISTANT_URL` | | base URL of the default provider |
| `POCKET_ASSISTANT_PROTOCOL` | provider's | protocol of the default provider |
| `POCKET_ASSISTANT_USER_AGENT` | none | `User-Agent` for HTTP text providers |
| `POCKET_ASSISTANT_NAME` | `爱弥斯` | display name up to 40 Unicode characters on one line |
| `POCKET_ASSISTANT_PERSONA` | server preset | style material up to 8000 Unicode characters, also settable as `assistant.persona` |
| `POCKET_ASSISTANT_FIRST_TOKEN_MS` | `25000` | timeout until first content, in milliseconds |
| `POCKET_ASSISTANT_CONFIRM` | confirmation required | legacy setting. A value of `never` cannot disable confirmation |

### Owner permissions and outgoing messages

A paired viewer or an authenticated admin can inspect `grants` from `GET /v1/assistant`. Use the session authorization controls under 项目分工 or send a separately confirmed [PermissionCommand](../packages/protocol/src/index.ts) to `POST /v1/assistant/permissions`. An existing project binding or a request in chat grants no access.

- A grant names the exact device, Agent, session, harness, location and current project binding. Select `read` (foreground), `background`, `notify` and `follow` independently. Set `expiresAt` to a future Unix time in milliseconds or `null` for a continuing grant.
- Supply `previous` with the current grant version, or `null` for the first grant. Both grant and revoke require `confirmed: true`. Refresh the state on HTTP 409 before making a new decision. A revocation retains the version and clears the capabilities.
- Every outgoing message requires owner confirmation of its current draft in the app. `POST /v1/assistant/actions/{id}` takes `{"decision":"confirm"}` or `{"decision":"cancel"}`. Recheck the current card after edits, a pause or changes to the target. Permission to follow up never authorizes sending.

Authenticated `GET /v1/assistant/settings` returns `name`, `confirm: "always"` and `default: "always"`. With local voice enabled it also includes `replyMode`. A POST to this endpoint accepts `replyMode: "text"` or `"voice"`. Trying to set `confirm: "never"` returns HTTP 400.

### Display identity and persona

```sh
POCKET_ASSISTANT_NAME=爱弥斯
POCKET_ASSISTANT_PERSONA=温柔、耐心，像熟悉的朋友。回答先说重点，不用表情符号。
```

Name and style work independently of model selection. Both are trimmed. Persona text allows line breaks and tabs. Excessive length, invalid types and other control or format characters stop startup with a diagnostic that omits the supplied text. The owner can inspect or edit the saved profile through `/v1/assistant/profile`. Saved profile fields take precedence over the server defaults.

The system prompt quotes persona text as style material. It cannot grant access or authorize an action. Keep credentials, sensitive facts, transcripts and tool instructions out of this text.

### Choosing credentials for Astra

Use one credential mode per provider. The example keys and paths are placeholders. Parsing settings and listing the bundled OAuth catalog do not open the credential file or contact the model.

**API key for a Chat Completions endpoint that supports the selected Astra ID**

```sh
POCKET_ASSISTANT_NAME=爱弥斯
POCKET_ASSISTANT_PROVIDER=openai
POCKET_ASSISTANT_MODELS=openai:gpt-6.3-astra
POCKET_OPENAI_API_KEY=REPLACE_WITH_YOUR_SERVER_SIDE_API_KEY
```

Keep the key in a private relay environment or secret file. A ChatGPT subscription requires the separate OAuth mode below.

**Existing GPT OAuth credential through Pi OpenAI Responses**

```sh
POCKET_ASSISTANT_NAME=爱弥斯
POCKET_ASSISTANT_PROVIDER=gpt-login
POCKET_ASSISTANT_MODELS=gpt-login:gpt-6.3-astra
POCKET_GPT_LOGIN_CREDENTIALS_FILE=/var/lib/xiaoaixiaoai/secrets/gpt-oauth.json
POCKET_GPT_LOGIN_REASONING=xhigh
```

The equivalent JSON settings use a fictitious path.

```json
{
  "assistant": {
    "name": "爱弥斯",
    "persona": "温柔、耐心，先说重点；不编造结果。",
    "provider": "gpt-login",
    "models": ["gpt-6.3-astra"],
    "providers": {
      "gpt-login": {
        "credentialsFile": "/var/lib/xiaoaixiaoai/secrets/gpt-oauth.json",
        "reasoning": "xhigh"
      }
    }
  }
}
```

- Prepare the credential file separately using an authorized operator's supported login flow. The relay never opens an interactive login or discovers accounts. Keep real credentials out of source, mobile configuration, screenshots, prompts and logs.
- `POCKET_GPT_LOGIN_CREDENTIALS_FILE` must be an explicit absolute path to an existing, regular, non-symlink file. Use a Pi credential map containing an `openai` OAuth entry. The driver opens the file on a model request.
- On POSIX the relay service user must own the file and its mode must be **0600**. Keep the parent directory private and writable by that user. Refresh uses a sibling lock, temporary file and atomic rename in that directory. Mount the writable directory privately in a container and keep it out of images. Avoid concurrent use by another credential writer.
- The only accepted protocol is `pi-openai-oauth`. Normally omit `POCKET_GPT_LOGIN_PROTOCOL`. The parser accepts `minimal`, `low`, `medium`, `high`, `xhigh` or `max` for reasoning. Use a level supported by the selected model.
- Leave `POCKET_GPT_LOGIN_API_KEY`, `POCKET_GPT_LOGIN_BASE_URL`, `POCKET_GPT_LOGIN_AUTH`, `POCKET_GPT_LOGIN_EXTRA_BODY`, provider `headers` and `maxTokensField` unset. When `gpt-login` is the default, also omit `POCKET_ASSISTANT_KEY`, `POCKET_ASSISTANT_URL` and `POCKET_ASSISTANT_USER_AGENT`. Mixed settings disable this provider with a warning. Authentication failure stops the request without switching accounts.
- For an isolated check run `node --test test/gpt-login-config.test.ts test/gpt-login.test.ts test/llm.test.ts` from `apps/relay`. The tests use virtual credentials and simulated HTTP. Check real account access, deployments, host sessions and devices only with explicit authorization.

## Time zone

`POCKET_TIMEZONE` (or `"timeZone"` at the top level of the config file) is the IANA zone the assistant tells the time in, both spoken and written, and in which it understands reminder times. Examples: `Asia/Shanghai`, `Europe/Berlin`, `America/New_York`. Default: `Asia/Shanghai`. A name this system's time-zone data does not know is ignored with a warning, and the default stays.

## Admin token

`POCKET_ADMIN_TOKEN` is optional. A relay without devices prints a one-time setup code and link for the first device. The admin APIs require the token. Set at least 24 characters in a private environment file. A shorter token stops startup.

## Voice calls

Enable a local speech adapter on the relay and supply an online, paired computer advertising `local-voice`. The computer runs recognition and speech synthesis. Astra receives transcripts through the regular assistant turn and the same permission checks apply.

```sh
POCKET_VOICE_PROVIDER=local
POCKET_VOICE_SPEED=1.0
# Optional preferred computer for live calls
POCKET_VOICE_HOST=YOUR_PAIRED_HOST_ID
```

Configure the computer through the host's [localVoice runtime settings](../apps/hostd/src/local-voice-config.ts). The relay uses `voice.warmup`, `voice.transcribe`, `voice.synthesize`, `voice.cancel` and `voice.release` over the existing host connection. For a call it prefers `POCKET_VOICE_HOST` when available, otherwise the first eligible online host. Voice notes use an available speech host. Pair only computers trusted to handle this audio.

- Live calls use the authenticated viewer WebSocket `/v1/assistant/live`. One call can be active at a time. Input is 16 kHz mono PCM16LE and output is 48 kHz mono. `POCKET_VOICE_SPEED` sets a positive synthesis speed, default 1.0. `POCKET_VOICE_MODEL` labels the adapter in diagnostics and defaults to `aemeath-v2proplus`. The host configuration determines the speech weights.
- Voice notes use `POST /v1/assistant/voice` with `audioBase64` and an optional `sampleRate` from 8000 through 48000, default 16000. Chat playback can be stopped via `POST /v1/assistant/speak/stop`. Voice reply mode also keeps the text in chat.
- The parser recognizes older MOSS-Live and OpenAI Realtime settings for configuration compatibility. Neither opens a remote conversation. Without the local adapter, the relay rejects the live call with HTTP 503 and reports `voice: null` in health. No voice account can replace Astra when the model is unavailable.

## Config file

Set `POCKET_CONFIG=/etc/xiaoaixiaoai/relay.json` and restrict access to the relay user (mode 0600). Each top-level key is optional.

```json
{
  "timeZone": "Asia/Shanghai",
  "assistant": {
    "name": "爱弥斯",
    "persona": "温柔、耐心，像熟悉的朋友。先说重点。",
    "provider": "mygw",
    "models": ["gpt-6.3-astra"],
    "firstTokenMs": 25000,
    "userAgent": "my-relay",
    "providers": {
      "mygw": {
        "protocol": "openai",
        "baseUrl": "https://llm.example.com/v1",
        "apiKey": "REPLACE_WITH_YOUR_SERVER_SIDE_API_KEY",
        "auth": "bearer",
        "headers": { "x-team": "pocket" },
        "maxTokensField": "max_completion_tokens",
        "extraBody": { "reasoning_effort": "high" }
      }
    }
  },
  "voice": { "provider": "local", "speed": 1.0 }
}
```

- `assistant.models` can also be a comma-separated string. `assistant.apiKey`, `assistant.url` and `assistant.protocol` are the default-provider shorthand.
- HTTP providers support `protocol`, `baseUrl`, `apiKey`, `auth`, `extraBody` and the file-only fields `headers` and `maxTokensField` (`max_tokens` or `max_completion_tokens`). Keep separate endpoints' credentials isolated.
- Local voice uses `provider`, `model` and `speed`. The preferred host ID is set only through the environment.

## Health

Unauthenticated `GET /v1/health` returns configuration names, for example `{"ok":true,"assistant":["gpt-login"],"voice":"local"}`. An empty model list appears as `[]`. The provider list includes configured candidates. Consult authenticated `GET /v1/assistant` for the selected `model` and whether an Astra transport is configured (`ready`). Neither endpoint checks credentials, account access or speech host availability.

The transport presets are defined in [providers.ts](../apps/relay/src/assistant/providers.ts), the configuration parser in [config.ts](../apps/relay/src/config.ts) and the request validation in [llm.ts](../apps/relay/src/assistant/llm.ts).
