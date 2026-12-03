# UltraRouter Architecture

_Last updated: 2026-12-03_

> Adding a new provider? See [`ADDING_PROVIDER.md`](./ADDING_PROVIDER.md) for the registry,
> executor, proxy, round-robin, fallback and UI checklist.

## Executive Summary

UltraRouter is a local AI routing gateway and dashboard built on Next.js.
It provides a single OpenAI-compatible endpoint (`/v1/*`) and routes traffic across multiple upstream providers with translation, fallback, token refresh, and usage tracking.

Core capabilities:

- OpenAI-compatible API surface for CLI/tools
- Request/response translation across provider formats
- Model combo fallback (multi-model sequence)
- Account-level fallback (multi-account per provider)
- OAuth + API-key provider connection management
- Local persistence for providers, keys, aliases, combos, settings, pricing
- Usage/cost tracking and request logging
- Optional cloud sync for multi-device/state sync

Primary runtime model:

- Next.js app routes under `src/app/api/*` implement both dashboard APIs and compatibility APIs
- A shared SSE/routing core in `src/sse/*` + `open-sse/*` handles provider execution, translation, streaming, fallback, and usage

## Scope and Boundaries

### In Scope

- Local gateway runtime
- Dashboard management APIs
- Provider authentication and token refresh
- Request translation and SSE streaming
- Local state + usage persistence
- Optional cloud sync orchestration

### Out of Scope

- Cloud service implementation behind `NEXT_PUBLIC_CLOUD_URL`
- Provider SLA/control plane outside local process
- External CLI binaries themselves (Claude CLI, Codex CLI, etc.)

## High-Level System Context

```mermaid
flowchart LR
    subgraph Clients[Developer Clients]
        C1[Claude Code]
        C2[Codex CLI]
        C3[OpenClaw / Droid / Cline / Continue / Roo]
        C4[Custom OpenAI-compatible clients]
        BROWSER[Browser Dashboard]
    end

    subgraph Router[UltraRouter Local Process]
        API[V1 Compatibility API\n/v1/*]
        DASH[Dashboard + Management API\n/api/*]
        CORE[SSE + Translation Core\nopen-sse + src/sse]
        DB[(db.json)]
        UDB[(usage.json + log.txt)]
    end

    subgraph Upstreams[Upstream Providers]
        P1[OAuth Providers\nClaude/Codex/Gemini/Qwen/iFlow/GitHub/Kiro/Cursor/Antigravity]
        P2[API Key Providers\nOpenAI/Anthropic/OpenRouter/GLM/Kimi/MiniMax]
        P3[Compatible Nodes\nOpenAI-compatible / Anthropic-compatible]
    end

    subgraph Cloud[Optional Cloud Sync]
        CLOUD[Cloud Sync Endpoint\nNEXT_PUBLIC_CLOUD_URL]
    end

    C1 --> API
    C2 --> API
    C3 --> API
    C4 --> API
    BROWSER --> DASH

    API --> CORE
    DASH --> DB
    CORE --> DB
    CORE --> UDB

    CORE --> P1
    CORE --> P2
    CORE --> P3

    DASH --> CLOUD
```

## Core Runtime Components

## 1) API and Routing Layer (Next.js App Routes)

Main directories:

- `src/app/api/v1/*` and `src/app/api/v1beta/*` for compatibility APIs
- `src/app/api/*` for management/configuration APIs
- Next rewrites in `next.config.mjs` map `/v1/*` to `/api/v1/*`

Important compatibility routes:

- `src/app/api/v1/chat/completions/route.js`
- `src/app/api/v1/messages/route.js`
- `src/app/api/v1/responses/route.js`
- `src/app/api/v1/models/route.js`
- `src/app/api/v1/messages/count_tokens/route.js`
- `src/app/api/v1beta/models/route.js`
- `src/app/api/v1beta/models/[...path]/route.js`

Management domains:

- Auth/settings: `src/app/api/auth/*`, `src/app/api/settings/*`
- Providers/connections: `src/app/api/providers*`
- Provider nodes: `src/app/api/provider-nodes*`
- OAuth: `src/app/api/oauth/*`
- Keys/aliases/combos/pricing: `src/app/api/keys*`, `src/app/api/models/alias`, `src/app/api/combos*`, `src/app/api/pricing`
- Usage: `src/app/api/usage/*`
- Sync/cloud: `src/app/api/sync/*`, `src/app/api/cloud/*`
- CLI tooling helpers: `src/app/api/cli-tools/*`

## 2) SSE + Translation Core

Main flow modules:

- Entry: `src/sse/handlers/chat.js`
- Core orchestration: `open-sse/handlers/chatCore.js`
- Provider execution adapters: `open-sse/executors/*`
- Format detection/provider config: `open-sse/services/provider.js`
- Model parse/resolve: `src/sse/services/model.js`, `open-sse/services/model.js`
- Account fallback logic: `open-sse/services/accountFallback.js`
- Translation registry: `open-sse/translator/index.js`
- Stream transformations: `open-sse/utils/stream.js`, `open-sse/utils/streamHandler.js`
- Usage extraction/normalization: `open-sse/utils/usageTracking.js`

## 3) Persistence Layer

Primary state DB:

- `src/lib/localDb.js`
- file: `${DATA_DIR}/db.json` (or `~/.ultrarouter/db.json` when `DATA_DIR` is unset)
- entities: providerConnections, providerNodes, modelAliases, combos, apiKeys, settings, pricing

Usage DB:

- `src/lib/usageDb.js`
- files: `~/.ultrarouter/usage.json`, `~/.ultrarouter/log.txt`
- note: currently independent from `DATA_DIR`

## 4) Auth + Security Surfaces

- Dashboard cookie auth: `src/proxy.js`, `src/app/api/auth/login/route.js`
- API key generation/verification: `src/shared/utils/apiKey.js`
- Provider secrets persisted in `providerConnections` entries
- Optional proxy support for upstream calls via env proxy variables (`open-sse/utils/proxyFetch.js`)

## 5) Cloud Sync

- Scheduler init: `src/lib/initCloudSync.js`, `src/shared/services/initializeCloudSync.js`
- Periodic task: `src/shared/services/cloudSyncScheduler.js`
- Control route: `src/app/api/sync/cloud/route.js`

## Request Lifecycle (`/v1/chat/completions`)

```mermaid
sequenceDiagram
    autonumber
    participant Client as CLI/SDK Client
    participant Route as /api/v1/chat/completions
    participant Chat as src/sse/handlers/chat
    participant Core as open-sse/handlers/chatCore
    participant Model as Model Resolver
    participant Auth as Credential Selector
    participant Exec as Provider Executor
    participant Prov as Upstream Provider
    participant Stream as Stream Translator
    participant Usage as usageDb

    Client->>Route: POST /v1/chat/completions
    Route->>Chat: handleChat(request)
    Chat->>Model: parse/resolve model or combo

    alt Combo model
        Chat->>Chat: iterate combo models (handleComboChat)
    end

    Chat->>Auth: getProviderCredentials(provider)
    Auth-->>Chat: active account + tokens/api key

    Chat->>Core: handleChatCore(body, modelInfo, credentials)
    Core->>Core: detect source format
    Core->>Core: translate request to target format
    Core->>Exec: execute(provider, transformedBody)
    Exec->>Prov: upstream API call
    Prov-->>Exec: SSE/JSON response
    Exec-->>Core: response + metadata

    alt 401/403
        Core->>Exec: refreshCredentials()
        Exec-->>Core: updated tokens
        Core->>Exec: retry request
    end

    Core->>Stream: translate/normalize stream to client format
    Stream-->>Client: SSE chunks / JSON response

    Stream->>Usage: extract usage + persist history/log
```

## Combo + Account Fallback Flow

```mermaid
flowchart TD
    A[Incoming model string] --> B{Is combo name?}
    B -- Yes --> C[Load combo models sequence]
    B -- No --> D[Single model path]

    C --> E[Try model N]
    E --> F[Resolve provider/model]
    D --> F

    F --> G[Select account credentials]
    G --> H{Credentials available?}
    H -- No --> I[Return provider unavailable]
    H -- Yes --> J[Execute request]

    J --> K{Success?}
    K -- Yes --> L[Return response]
    K -- No --> M{Fallback-eligible error?}

    M -- No --> N[Return error]
    M -- Yes --> O[Mark account unavailable cooldown]
    O --> P{Another account for provider?}
    P -- Yes --> G
    P -- No --> Q{In combo with next model?}
    Q -- Yes --> E
    Q -- No --> R[Return all unavailable]
```

Fallback decisions are driven by `open-sse/services/accountFallback.js` using status codes and error-message heuristics.

## OAuth Onboarding and Token Refresh Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant UI as Dashboard UI
    participant OAuth as /api/oauth/[provider]/[action]
    participant ProvAuth as Provider Auth Server
    participant DB as localDb
    participant Test as /api/providers/[id]/test
    participant Exec as Provider Executor

    UI->>OAuth: GET authorize or device-code
    OAuth->>ProvAuth: create auth/device flow
    ProvAuth-->>OAuth: auth URL or device code payload
    OAuth-->>UI: flow data

    UI->>OAuth: POST exchange or poll
    OAuth->>ProvAuth: token exchange/poll
    ProvAuth-->>OAuth: access/refresh tokens
    OAuth->>DB: createProviderConnection(oauth data)
    OAuth-->>UI: success + connection id

    UI->>Test: POST /api/providers/[id]/test
    Test->>Exec: validate credentials / optional refresh
    Exec-->>Test: valid or refreshed token info
    Test->>DB: update status/tokens/errors
    Test-->>UI: validation result
```

Refresh during live traffic is executed inside `open-sse/handlers/chatCore.js` via executor `refreshCredentials()`.

## Cloud Sync Lifecycle (Enable / Sync / Disable)

```mermaid
sequenceDiagram
    autonumber
    participant UI as Endpoint Page UI
    participant Sync as /api/sync/cloud
    participant DB as localDb
    participant Cloud as External Cloud Sync
    participant Claude as ~/.claude/settings.json

    UI->>Sync: POST action=enable
    Sync->>DB: set cloudEnabled=true
    Sync->>DB: ensure API key exists
    Sync->>Cloud: POST /sync/{machineId} (providers/aliases/combos/keys)
    Cloud-->>Sync: sync result
    Sync->>Cloud: GET /{machineId}/v1/verify
    Sync-->>UI: enabled + verification status

    UI->>Sync: POST action=sync
    Sync->>Cloud: POST /sync/{machineId}
    Cloud-->>Sync: remote data
    Sync->>DB: update newer local tokens/status
    Sync-->>UI: synced

    UI->>Sync: POST action=disable
    Sync->>DB: set cloudEnabled=false
    Sync->>Cloud: DELETE /sync/{machineId}
    Sync->>Claude: switch ANTHROPIC_BASE_URL back to local (if needed)
    Sync-->>UI: disabled
```

Periodic sync is triggered by `CloudSyncScheduler` when cloud is enabled.

## Data Model and Storage Map

```mermaid
erDiagram
    SETTINGS ||--o{ PROVIDER_CONNECTION : controls
    PROVIDER_NODE ||--o{ PROVIDER_CONNECTION : backs_compatible_provider
    PROVIDER_CONNECTION ||--o{ USAGE_ENTRY : emits_usage

    SETTINGS {
      boolean cloudEnabled
      number stickyRoundRobinLimit
      boolean requireLogin
      string password_hash
    }

    PROVIDER_CONNECTION {
      string id
      string provider
      string authType
      string name
      number priority
      boolean isActive
      string apiKey
      string accessToken
      string refreshToken
      string expiresAt
      string testStatus
      string lastError
      string rateLimitedUntil
      json providerSpecificData
    }

    PROVIDER_NODE {
      string id
      string type
      string name
      string prefix
      string apiType
      string baseUrl
    }

    MODEL_ALIAS {
      string alias
      string targetModel
    }

    COMBO {
      string id
      string name
      string[] models
    }

    API_KEY {
      string id
      string name
      string key
      string machineId
      boolean isActive
    }

    USAGE_ENTRY {
      string provider
      string model
      number prompt_tokens
      number completion_tokens
      string connectionId
      string timestamp
    }
```

Physical storage files:

- main state: `${DATA_DIR}/db.json` (or `~/.ultrarouter/db.json`)
- usage stats: `~/.ultrarouter/usage.json`
- request log lines: `~/.ultrarouter/log.txt`
- optional translator/request debug sessions: `<repo>/logs/...`

## Deployment Topology

```mermaid
flowchart LR
    subgraph LocalHost[Developer Host]
        CLI[CLI Tools]
        Browser[Dashboard Browser]
    end

    subgraph ContainerOrProcess[UltraRouter Runtime]
        Next[Next.js Server\nPORT=20128]
        Core[SSE Core + Executors]
        MainDB[(db.json)]
        UsageDB[(usage.json/log.txt)]
    end

    subgraph External[External Services]
        Providers[AI Providers]
        SyncCloud[Cloud Sync Service]
    end

    CLI --> Next
    Browser --> Next
    Next --> Core
    Next --> MainDB
    Core --> MainDB
    Core --> UsageDB
    Core --> Providers
    Next --> SyncCloud
```

## Module Mapping (Decision-Critical)

### Route and API Modules

- `src/app/api/v1/*`, `src/app/api/v1beta/*`: compatibility APIs
- `src/app/api/providers*`: provider CRUD, validation, testing
- `src/app/api/provider-nodes*`: custom compatible node management
- `src/app/api/oauth/*`: OAuth/device-code flows
- `src/app/api/keys*`: local API key lifecycle
- `src/app/api/models/alias`: alias management
- `src/app/api/combos*`: fallback combo management
- `src/app/api/pricing`: pricing overrides for cost calculation
- `src/app/api/usage/*`: usage and logs APIs
- `src/app/api/sync/*` + `src/app/api/cloud/*`: cloud sync and cloud-facing helpers
- `src/app/api/cli-tools/*`: local CLI config writers/checkers

### Routing and Execution Core

- `src/sse/handlers/chat.js`: request parse, combo handling, account selection loop
- `open-sse/handlers/chatCore.js`: translation, executor dispatch, retry/refresh handling, stream setup
- `open-sse/executors/*`: provider-specific network and format behavior

### Translation Registry and Format Converters

- `open-sse/translator/index.js`: translator registry and orchestration
- Request translators: `open-sse/translator/request/*`
- Response translators: `open-sse/translator/response/*`
- Format constants: `open-sse/translator/formats.js`

### Persistence

- `src/lib/localDb.js`: persistent config/state
- `src/lib/usageDb.js`: usage history and rolling request logs

## Provider Executor Coverage

Specialized executors:

- `antigravity`
- `gemini-cli`
- `github`
- `kiro`
- `codex`
- `cursor`

Default executor path:

- all other providers (including compatible node providers) use `open-sse/executors/default.js`

## Format Translation Coverage

Detected source formats include:

- `openai`
- `openai-responses`
- `claude`
- `gemini`

Target formats include:

- OpenAI chat/Responses
- Claude
- Gemini/Gemini-CLI/Antigravity envelope
- Kiro
- Cursor

Translations are selected dynamically based on source payload shape and provider target format.

## Gemini Web API Media (Image + Video)

`gemini-web-api` (alias `gwa`) serves chat, image and video from one Docker container per Google account. The container is `gemini-web-to-api`, owned by the dashboard lifecycle, and is reached only on loopback through `providerSpecificData.baseUrl` (`http://127.0.0.1:<hostPort>/openai/v1`). Image and video requests use the same model ids as chat (`gemini-auto`, …): the container's media endpoints accept any id from `/openai/v1/models`, and the registry's `mediaModelKinds` publishes those ids under image/video in the catalog.

### Container image

The default image is the published GHCR build **`ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest`**, built by `.github/workflows/gemini-web-image.yml` from this repository's vendored fork (`vendor/gemini-web-to-api`) for `linux/amd64` and `linux/arm64`. It carries the media fixes — reference images, the Google signed download chain for generated images and videos, and the `/health` `capabilities.inputImages` marker. The upstream `ghcr.io/ntthanh2603/gemini-web-to-api:latest` image predates those fixes, is no longer a default, and is skipped by the media gate. Old settings rows that still hold the upstream tag or the short-lived local default `ultrarouter/gemini-web-to-api:latest` migrate to the published default on read; any other explicitly pinned tag is kept.

The published tag is a registry image: creating an instance pulls it when missing, and the card's **Update image** action pulls the latest tag. Building from source is opt-in and offline-only. The npm CLI does not bundle `vendor/`, so it needs a git checkout or `ULTRAROUTER_VENDOR_DIR`. **Build from source** calls `POST /api/gemini-web-api/image/build`, which tags `ultrarouter/gemini-web-to-api:latest` and resolves the vendor directory in this order: `ULTRAROUTER_VENDOR_DIR`, `<cwd>/vendor/gemini-web-to-api`, then an optional caller-provided app root. If no candidate contains a `Dockerfile` it returns 400 with the paths checked and the source URL. The build tag is prefilled on the next instance edit; saving it pins that instance to the local image, after which the card shows **Rebuild image**. A missing local tag returns an actionable "build from source first" error instead of a pull, and the pull route rejects local tags with 400. After updating or rebuilding, recreate the instances to apply the image.

### Cookie persistence

Each instance mounts the named volume `ur-gwa-<connectionId>` (from `volumeNameFor`) at `/home/appuser/.cookies`; the mount target and volume name are stable, so a rebuilt or recreated container keeps the volume. The container writes the rotated Gemini session to `.cookies/pushed-session.json` and resumes it on restart while `GEMINI_COOKIES` is unchanged, so a saved session survives an image update or recreate and needs no fresh cookie. The volume is removed when the instance is deleted or an orphan is cleaned up.

Docker creates a named volume root-owned, which made that write fail with `Failed to save the live session ... permission denied`. Two layers handle it:

- The vendor `Dockerfile` creates `/home/appuser/.cookies` as `appuser:appgroup` (100:101) before `USER appuser`, so a volume created from that image inherits the ownership.
- `chownVolume()` in `src/lib/geminiWebApi/docker.js` runs a one-shot helper before create, recreate, start and restart:
  `docker run --rm -u 0 --entrypoint /bin/sh -v <volume>:/target <image> -c "chown -R 100:101 /target && chmod 700 /target"`.
  It repairs volumes created by an older image and only passes paths, never cookie values.

The repair is fail-open: `repairVolumeOwnership()` in `instances.js` logs the helper's error and the container still starts, so a read-only or busy volume cannot block chat. A volume created by an older image has no saved session, so the first deploy of this fix still needs one fresh cookie; after that the session persists.

### Request flow

```mermaid
flowchart LR
    C[Client] -->|POST /v1/images/generations| IR[src/sse/handlers/imageGeneration.js]
    C -->|POST /v1/videos/generations| VR[src/sse/handlers/videoGeneration.js]
    C -->|GET /v1/videos/id and content| VR
    IR --> IA[imageProviders/gemini-web-api.js]
    VR --> VA[videoProviders/gemini-web-api.js]
    IA -->|undici, proxy bypassed| D[gemini-web-to-api container]
    VA -->|undici, proxy bypassed| D
    D -->|Google session cookie| G[Gemini Web]
```

### Endpoints

| Router endpoint | Container call | Behavior |
|---|---|---|
| `POST /v1/images/generations` | `POST {base}/images/generations` | Text-to-image or image-to-image. Reference images are sent as `images`; the adapter always requests `response_format: "b64_json"` because Google-hosted URLs are session-bound. |
| `POST /v1/videos/generations` | `POST {base}/videos` | Starts an async job. Optional `images` reference data URLs. The response id is replaced with an opaque `gwa_…` id. `edits`/`extensions` map to the same container endpoint. |
| `GET /v1/videos/{id}` | `GET {base}/videos/{upstreamId}` | Polls status. The public id carries the account, so no header is needed. |
| `GET /v1/videos/{id}/content` | `GET {base}/videos/{upstreamId}/content` | Streams the MP4. The container returns 409 until the job completes. |

The adapters live in `open-sse/handlers/imageProviders/gemini-web-api.js` and `open-sse/handlers/videoProviders/gemini-web-api.js`; `imageGenerationCore.js`/`videoCore.js` perform the HTTP call. Image bodies accept `images` (array or single string) plus a single `image` string; JSON video bodies are forwarded byte-identical unless a single `image`/string `images` needs promoting to the container's `images` array. OpenAI SDK multipart creates are parsed only to read `model` and the form fields: for `gemini-web-api` they are rebuilt as JSON with file parts converted to `data:` URLs, while every other provider still receives the original bytes untouched.

### Pool gate, ratios and errors

- **Build gate:** media requests only run on containers that advertise `capabilities.inputImages` (the patched build). An unpatched instance is skipped for that request, not locked; an all-unpatched pool returns `400` with the rebuild message; a pool whose build cannot be verified returns retryable `503`. Real provider errors (500/429) outrank the capability verdict.
- **Ratios:** the container accepts only `16:9` / `9:16` and `size` `1280x720` / `720x1280`. The adapter normalizes: an explicit `aspect_ratio` wins over `size`, portrait ratios (4:5, 3:4, 2:3, 9:16) map to `9:16`, the rest (1:1, 4:3, 16:9, 3:2) map to `16:9`, and a non-`W:H` ratio returns `400`.
- **Model info:** `/v1/models/info` publishes the same `capabilities` block as `/v1/models` (`vision`, `imageOutput`, `videoOutput`, `reasoning`, `tools`, limits) plus `context_length`, `max_completion_tokens` and `thinking_levels`.

### Public video job ids

`gwa_<base64url(JSON)>` where the JSON is `{ "c": connectionId, "j": upstreamId }`. Decoding requires the exact canonical form (regex + re-encode check) and a UUID connection id plus a bare upstream id, so a raw container id or a tampered id can never reach the loopback container. Create and poll both return the id; the response also sets `x-ur-connection-id` for clients that prefer the header contract. Jobs are account-bound: polling does not rotate accounts, and `GET /content` fetches directly from the connection encoded in the id.

### Local calls and credentials

Both media adapters set `local: true`; the cores use `undici.fetch` instead of the app's global fetch so `HTTP(S)_PROXY` never intercepts loopback traffic. The container needs no auth header (`noAuth` for images), and the Google cookie stays inside the container. Image and video error text both pass through `sanitizeSecrets` before it reaches the client or logs.

### Rotation, fallback and model lock

Image and video creation use the same `getProviderCredentials` → adapter → `markAccountUnavailable` loop as the other modalities.

- Image rotates on any fallback-eligible status.
- Video creation rotates on 401/403/429, on a pre-job 400 `unsupported Gemini model`, and on 503 (container unreachable/session not ready). Any other 5xx or timeout may already have created a billable upstream job, so it is returned instead of re-sent.
- A 429 `another video job is running` is request-scoped: it is returned to the caller without locking the model or rotating accounts.
- A poll or content request is pinned to the job's account; a dead container yields 502/503 rather than switching accounts. A poll 404/410 (expired/unknown in-memory job) is returned without locking the connection, so chat/image rotation is unaffected.
- `markAccountUnavailable` writes `modelLock_<model>` on the connection and logs `AUTH <connection> locked modelLock_<model> for <n>s [<status>]`. A model missing on one account locks only that model and the next request falls through to another account, unchanged from chat.

### Reference-image capability

`GET {origin}/health` on a patched container returns:

```json
{ "status": "ok", "service": "gemini-web-to-api", "capabilities": { "inputImages": true } }
```

`checkInputImagesSupport()` in `src/lib/geminiWebApi/health.js` probes it with undici, only when a request actually carries reference images. A definitive 200 JSON answer is cached for 5 minutes per origin (in memory, both supported and unsupported). A network error, timeout, non-200 or unparseable body returns 503 `container health check failed; retry` and is not cached; concurrent probes for one origin share a single request. An older GHCR image answers 200 without `capabilities`, which reads as unsupported, and the request fails with 400 `container does not support reference images; rebuild the image from source` instead of silently dropping the images.

Reference images are validated before the probe:

- The router only pre-checks that each value is a `data:` URL; remote `http(s)` URLs are rejected with 400. The container enforces `image/*`, at most 4 images, and ≤10 MiB decoded per image.
- `n > 1` reuses the same reference images for every output.

### Limits and known behavior

- One video job per container/account at a time; a second create returns 429. The job store is in memory, finished jobs and their MP4 are kept about one hour (max 20), and everything is lost on container restart.
- Video is about 10 seconds at 1280x720 or 720x1280 with audio, as Gemini decides. The first reference image being used as the starting frame is expected upstream behavior — verify it in E2E (the container cannot guarantee it).
- Image and video consume Google account quota like a chat request.
- Request body limit is 64 MiB (four 10 MiB images after base64 expansion).
- If Gemini Web ignores a video reference image, the job fails with `upstream_error` (`Gemini did not use the reference image`) instead of returning a text-only video. This is the only safe signal: the router cannot tell from a success response that the image was unused.
- Some image prompts return text without an image; the container then returns 500 `provider returned no generated images` rather than an empty `data` array.

### Debugging

- `GET {origin}/health` shows `capabilities.inputImages`; `GET {origin}/docs` serves the container's OpenAPI page, and `GET {origin}/openai/v1/models` proves the cookie still works.
- Dashboard/API: instance details show the container image tag (`providerSpecificData.image`); a built tag is prefilled in the edit form after a build and applied by Save (which recreates the container).
- Logs: `VIDEO … accepted (connection …)`, `TOKEN … refreshed for video …`, `AUTH … locked modelLock_…`; image requests log `IMAGE …` at debug level and have no success line of their own. `log.txt` and the console share these lines.
- Common failures:

| Symptom | Cause / fix |
|---|---|
| 400 `images must be data URLs (base64)` | A reference image is an `http(s)` URL or not a data URL. Send base64 data URLs. |
| 400 `container does not support reference images; rebuild the image from source` | The instance runs an unpatched image. Build/pull a patched tag and recreate the instance. |
| 503 `container health check failed; retry` | Loopback container down or still starting. Retry after `/health` is up; the failure is not cached. |
| 429 on video create | Another video job is running on that account. Wait for it to finish; use another account for parallel work. |
| 409 on `GET /content` | The job is still `in_progress`. Poll `GET /v1/videos/{id}` until `completed`. |
| 502/503 on all media requests | Container died or the port changed. Check `docker ps`, then recreate the instance. |
| All requests 400/503 while logs show `AUTH … locked modelLock_…` | The account does not list that model or its quota is exhausted. Pick a model from `/v1/models`, wait for the lock, or add another account. |

## Failure Modes and Resilience

## 1) Account/Provider Availability

- provider account cooldown on transient/rate/auth errors
- account fallback before failing request
- combo model fallback when current model/provider path is exhausted

## 2) Token Expiry

- pre-check and refresh with retry for refreshable providers
- 401/403 retry after refresh attempt in core path

## 3) Stream Safety

- disconnect-aware stream controller
- translation stream with end-of-stream flush and `[DONE]` handling
- usage estimation fallback when provider usage metadata is missing

## 4) Cloud Sync Degradation

- sync errors are surfaced but local runtime continues
- scheduler has retry-capable logic, but periodic execution currently calls single-attempt sync by default

## 5) Data Integrity

- DB shape migration/repair for missing keys
- corrupt JSON reset safeguards for localDb and usageDb

## Observability and Operational Signals

Runtime visibility sources:

- console logs from `src/sse/utils/logger.js`
- per-request usage aggregates in `usage.json`
- textual request status log in `log.txt`
- optional deep request/translation logs under `logs/` when `ENABLE_REQUEST_LOGS=true`
- dashboard usage endpoints (`/api/usage/*`) for UI consumption

## Security-Sensitive Boundaries

- JWT secret (`JWT_SECRET`) secures dashboard session cookie verification/signing
- Initial password fallback (`INITIAL_PASSWORD`, default `123456`) must be overridden in real deployments
- API key HMAC secret (`API_KEY_SECRET`) secures generated local API key format
- Provider secrets (API keys/tokens) are persisted in local DB and should be protected at filesystem level
- Cloud sync endpoints rely on API key auth + machine id semantics

## Environment and Runtime Matrix

Environment variables actively used by code:

- App/auth: `JWT_SECRET`, `INITIAL_PASSWORD`
- Storage: `DATA_DIR`
- Security hashing: `API_KEY_SECRET`, `MACHINE_ID_SALT`
- Logging: `ENABLE_REQUEST_LOGS`
- Sync/cloud URLing: `NEXT_PUBLIC_BASE_URL`, `NEXT_PUBLIC_CLOUD_URL`
- Outbound proxy: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase variants
- Platform/runtime helpers (not app-specific config): `APPDATA`, `NODE_ENV`, `PORT`, `HOSTNAME`

## Known Architectural Notes

1. `usageDb` currently stores under `~/.ultrarouter` and does not follow `DATA_DIR`.
2. `/api/v1/route.js` returns a static model list and is not the main models source used by `/v1/models`.
3. Request logger writes full headers/body when enabled; treat log directory as sensitive.
4. Cloud behavior depends on correct `NEXT_PUBLIC_BASE_URL` and cloud endpoint reachability.
5. The OpenCode free-tier fingerprint in `open-sse/utils/opencodeFingerprint.js` rewrites `tools` before the upstream call: a caller tool that already uses a fingerprint name (`read`/`shell`) adopts OpenCode's definition when its parameters can carry them, otherwise it is aliased and restored on the response side. The definitions are a frozen capture of the OpenCode CLI, so `shell`'s description embeds the capture platform (`Linux`/`bash`) and is rewritten for clients on any other platform.

## Operational Verification Checklist

- Build from source: `cd /root/dev/ultrarouter && npm run build`
- Build Docker image: `cd /root/dev/ultrarouter && docker build -t ultrarouter .`
- Start service and verify:
- `GET /api/settings`
- `GET /api/v1/models`
- CLI target base URL should be `http://<host>:20128/v1` when `PORT=20128`
