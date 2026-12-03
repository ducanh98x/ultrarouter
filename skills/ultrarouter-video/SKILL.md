---
name: ultrarouter-video
description: Generate videos via UltraRouter /v1/videos/generations using xAI Grok Imagine or Gemini Web API. Async job flow - submit, poll request_id until done, download MP4. Use when the user wants to create, generate, or render a video, text-to-video (txt2vid), or image-to-video.
---

# UltraRouter — Video Generation

Requires `ULTRAROUTER_URL` (and `ULTRAROUTER_KEY` if auth enabled). See https://raw.githubusercontent.com/ducanh98x/ultrarouter/refs/heads/master/skills/ultrarouter/SKILL.md for setup.

Two providers share the same async contract (submit → poll `request_id` → download `video.url`):

- **xAI Grok Imagine** (`xai/grok-imagine-video`) — text-to-video, image-to-video, edits, extensions.
- **Gemini Web API** (`gwa/...`) — text-to-video and image-to-video through the account's local container.

## xAI Grok Imagine

Requires a connected **xAI account** in the UltraRouter dashboard — either **Grok Build OAuth** (SuperGrok / X Premium+ subscription sign-in) or a direct **xAI API key** from console.x.ai. The two are separate auth types with separate billing; the dashboard shows which one each connection uses.

## Endpoints (async job flow)

Video generation is **asynchronous**: the POST returns a `request_id` immediately, then you poll until the job is `done` or `failed`.

| Endpoint | Purpose |
|---|---|
| `POST /v1/videos/generations` | text-to-video / image-to-video |
| `POST /v1/videos/edits` | edit an existing video |
| `POST /v1/videos/extensions` | extend an existing video |
| `GET /v1/videos/{request_id}` | poll job status |

Request fields (passed through to xAI unchanged — see https://docs.x.ai/developers/rest-api-reference/inference/videos):

| Field | Required | Notes |
|---|---|---|
| `model` | no | `xai/grok-imagine-video` (prefix is stripped before upstream) |
| `prompt` | yes for T2V | video description |
| `duration` | no | seconds |
| `aspect_ratio` | no | `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `3:2`, `2:3` |
| `resolution` | no | `480p`, `720p`, `1080p` |
| `image` | no | `{ "url": "https://… or data:image/…;base64,…" }` for image-to-video |
| `video` | edits/extensions | `{ "url": "…mp4" }` or `{ "file_id": "…" }` |

## Examples

Submit a job:

```bash
curl -X POST "$ULTRAROUTER_URL/v1/videos/generations" \
  -H "Authorization: Bearer $ULTRAROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"xai/grok-imagine-video","prompt":"A cinematic tracking shot through a neon city at night","duration":8,"aspect_ratio":"16:9","resolution":"720p"}'
# → {"request_id":"abc123"}   (response header x-ur-connection-id: <id>)
```

Poll until done (echo the connection header back so the same account polls the job):

```bash
curl "$ULTRAROUTER_URL/v1/videos/abc123" \
  -H "Authorization: Bearer $ULTRAROUTER_KEY" \
  -H "x-connection-id: <id from create response>"
# → {"status":"pending","progress":42}
# → {"status":"done","video":{"url":"https://…mp4","duration":8},"model":"grok-imagine-video"}
# → {"status":"failed","error":{"code":"…","message":"…"}}
```

Download: fetch `video.url` from the `done` response.

## CLI one-shot

```bash
ultrarouter xai video \
  --prompt "A cinematic tracking shot through a neon city at night" \
  --output video.mp4
# options: --model --duration --aspect-ratio --resolution --image --timeout --port --api-key
```

Submits, polls with progress, downloads to `video.mp4.part`, atomically renames on success. Ctrl+C cancels cleanly; non-zero exit on failure.

## xAI notes & limits

- Jobs are **account-bound** upstream: poll with the same connection that created the job (`x-connection-id` header, value from the create response's `x-ur-connection-id`).
- Creation POSTs are **never auto-retried** (a retry could create and bill two videos). Only a 401→token-refresh→single-retry is performed, which upstream rejects before job creation.
- Video models are tagged `kind: "video"` and are excluded from chat model lists and chat fallback combos.
- Grok Build **subscription OAuth** tokens are sent to the same `api.x.ai/v1/videos` endpoints as API keys; whether a given subscription tier includes video-generation quota is controlled by xAI and is not verified by UltraRouter — a `403`/`permission_denied` from upstream means the connected account has no video access.

## Gemini Web API (gwa)

Connect a **Gemini Web API** account in the dashboard (one local container per Google account). Use the catalog id `gwa/<model>`, e.g. `gwa/gemini-auto` (same model suffix as chat).

The async contract is identical:

```bash
curl -X POST "$ULTRAROUTER_URL/v1/videos/generations" \
  -H "Authorization: Bearer $ULTRAROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gwa/gemini-auto","prompt":"A cinematic tracking shot through a neon city at night","size":"1280x720"}'
# → {"request_id":"gwa_…","id":"gwa_…","status":"pending"}

curl "$ULTRAROUTER_URL/v1/videos/gwa_…" \
  -H "Authorization: Bearer $ULTRAROUTER_KEY"
# → {"status":"pending","progress":42,…}
# → {"status":"done","video":{"url":"$ULTRAROUTER_URL/v1/videos/gwa_…/content","duration":8},…}
# → {"status":"failed","error":{"message":"…"}}
```

- `request_id` and `id` are the same opaque `gwa_…` value on create and on every poll.
- Download `video.url` on `done`: it streams the MP4 through UltraRouter (the container itself is loopback-only). Non-`done` responses carry no `video.url` or `content_url`.
- **No `x-connection-id` is required for gwa polls** — the id encodes the owning connection. The header still applies to xAI jobs.
- Reference images: `image: { "url": "data:image/png;base64,…" }` or `images: ["data:…", { "url": "data:…" }]`. The router pre-checks the `data:` prefix; the container then enforces `image/*`, at most 4 images, and ≤10 MiB each. Remote image URLs are rejected with `400`.
- `aspect_ratio` accepts only `16:9` (landscape) and `9:16` (portrait). Any other ratio is mapped by orientation: portrait ratios (`4:5`, `3:4`, …) become `9:16`, square and landscape ratios (`1:1`, `4:3`, …) become `16:9`; `size` is normalized to match (`720x1280` / `1280x720`). An explicit `aspect_ratio` wins over a conflicting `size`, and text that is not a `W:H` ratio returns `400`. `seconds` is accepted but ignored by Gemini Web.
- **Pool builds:** media requests (image and video) only run on the patched build — the one advertising `capabilities.inputImages`. Unpatched instances are skipped automatically. If every instance is old the request fails with a rebuild message; if a container's health cannot be verified (probe failure, timeout, missing URL) the request fails with a retryable `503`. Rebuild **all** instances from source (Build from source) and recreate them, not just one.
- Limits: **one running video job per account**, ~10 s clip (Gemini Web decides the exact length), and quota is per connected account.
