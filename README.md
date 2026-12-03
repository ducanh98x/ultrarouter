# UltraRouter

UltraRouter is a local or self-hosted AI gateway with a web dashboard. It exposes one OpenAI-compatible API and routes requests across many providers and accounts — OAuth subscriptions, API keys, web-cookie providers, and Docker-backed Gemini Web accounts — with fallback, round-robin, combos, usage tracking, and media generation.

- **One endpoint** for chat, images, video, speech, transcriptions, embeddings, web search and web fetch.
- **Account pools** with fill-first / round-robin, sticky sessions, per-model locks and automatic fallback.
- **Gemini Web API**: one Docker container per Google account; image and video generation (including reference images) use the same model ids as chat.
- **Dashboard** for providers, keys, usage, quota, logs, proxy pools and agent skills.
- **Local-first**: SQLite under `~/.ultrarouter`; no cloud dependency required.

Current release: **0.7.0**.

---

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Providers](#providers)
- [API](#api)
- [Dashboard](#dashboard)
- [Agent skills](#agent-skills)
- [Deploy](#deploy)
- [Update](#update)
- [Backups](#backups)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Project layout](#project-layout)
- [License and credits](#license-and-credits)

---

## Requirements

| Requirement | Notes |
|---|---|
| Node.js **>= 20.18.1** | For npm install and source builds |
| npm 10+ | Bundled with Node 20/22 |
| Docker (optional) | Required only for the **Gemini Web API** provider |
| OS | Linux, macOS or Windows |

The Gemini Web API provider starts one container per Google account. Run UltraRouter on a host where Docker is available; if UltraRouter itself runs inside Docker, that container also needs access to the Docker socket and a way to reach the per-account containers (see [Deploy](#deploy)).

---

## Quick start

### Install from npm (recommended)

```bash
npm i -g ultrarouter
ultrarouter
```

Open http://localhost:20128. The first login password is `123456` unless `INITIAL_PASSWORD` is set; change it in **Settings** immediately.

CLI options:

```bash
ultrarouter --port 20128      # choose a port (default 20128)
ultrarouter --skip-update     # skip the update check
ultrarouter --help

ultrarouter connect http://host:20128   # point local CLI tools at a remote server
ultrarouter show claude                 # show a CLI tool's current config
```

Data lives in `~/.ultrarouter` (Windows: `%APPDATA%\ultrarouter`). Existing `~/.9router` data is copied once when `DATA_DIR` is unset.

### Run from source

```bash
git clone https://github.com/ducanh98x/ultrarouter.git
cd ultrarouter
npm ci
npm run build
npm run start          # custom server on port 20128
```

Development server: `npm run dev` (port 20127).

### Docker (app only)

```bash
docker run -d \
  --name ultrarouter \
  -p 20128:20128 \
  -v "$HOME/.ultrarouter:/app/data" \
  -e DATA_DIR=/app/data \
  ducanh98x/ultrarouter:latest
```

Images are published on Docker Hub (`ducanh98x/ultrarouter`) and GHCR (`ghcr.io/ducanh98x/ultrarouter`).

> Gemini Web API containers publish their ports on the host loopback. If the app runs in Docker, the per-account containers are not reachable through the app container's `127.0.0.1`. Run UltraRouter natively on the Docker host (recommended), or use host networking and mount the Docker socket.

---

## Configuration

Configuration is read from environment variables; most runtime settings are also editable in the dashboard.

| Variable | Default | Description |
|---|---|---|
| `DATA_DIR` | `~/.ultrarouter` | SQLite database and local state (`$DATA_DIR/db/data.sqlite`) |
| `PORT` | `20128` | HTTP port |
| `HOSTNAME` | `127.0.0.1` (Docker: `0.0.0.0`) | Bind address |
| `INITIAL_PASSWORD` | `123456` | First dashboard password when no hash is stored |
| `JWT_SECRET` | auto (`$DATA_DIR/jwt-secret`) | Session signing secret; share it across replicas |
| `API_KEY_SECRET` | built-in default | HMAC secret for generated API keys |
| `MACHINE_ID_SALT` | built-in default | Salt for the stable machine id |
| `REQUIRE_API_KEY` | `false` | Enforce `Authorization: Bearer <key>` on `/v1/*` |
| `AUTH_COOKIE_SECURE` | `false` | Set `true` behind HTTPS |
| `ENABLE_REQUEST_LOGS` | `false` | Write request logs under `logs/` |
| `BASE_URL` | `http://localhost:20128` | Server-side base URL for background jobs |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` | empty | Optional outbound proxy for provider calls |

API keys are managed in **Endpoint & Key** in the dashboard. Turn on **Require API key** before exposing the endpoint to the internet.

---

## Providers

Add providers in the dashboard under **Providers**:

- **OAuth / subscription**: Claude Code, Codex, GitHub Copilot, Cursor, Kiro, Qoder, Antigravity and others.
- **API key**: OpenAI, Anthropic, Gemini, xAI, Groq, Mistral, DeepSeek, OpenRouter, Together, Fireworks and more.
- **Web cookie**: providers that drive a signed-in web session.
- **Custom OpenAI/Anthropic-compatible** endpoints with your own base URL.

Each provider supports multiple connections. The pool strategy is configured globally or per provider: **fill-first**, **round-robin**, or **sticky round-robin**. Failed accounts are cooled down per model, and combos can chain models with `fallback`, `round-robin` or `smart` routing.

### Gemini Web API

Gemini Web API turns Gemini Web accounts into an OpenAI-compatible provider.

1. The default image is the published GHCR build `ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest`, built from `vendor/gemini-web-to-api` with the media fixes. UltraRouter pulls it automatically when missing; use **Update image** to get the latest tag. Package page: <https://github.com/ducanh98x/ultrarouter/pkgs/container/ultrarouter-gemini-web-to-api> (a fresh package may start private — set it to **Public** once).
2. In Gemini Web, open the tab that is signed in, then DevTools → Network → a `batchexecute?rpcids=otAQ7b` request → copy the complete `Cookie` header.
3. Add an instance with that cookie. If the Gemini URL has `/u/N/`, set **Account slot** to `N`.
4. UltraRouter creates one container per account on `127.0.0.1:<port>`, waits for the model catalog, and routes `gwa/<model>` to it.

Building from source is optional and offline-only. The npm CLI does not bundle `vendor/`, so it needs a git checkout (or `ULTRAROUTER_VENDOR_DIR` pointing at the vendored fork). **Build from source** tags `ultrarouter/gemini-web-to-api:latest` and prefills that tag on the next instance edit; save the instance to pin it. After that the card shows **Rebuild image** for the local tag. Local tags are never pulled from a registry.

Notes:

- Chat, image and video share the same model ids (`gwa/gemini-auto`, `gwa/gemini-everyday-help`, …).
- The rotated Gemini session is saved in the instance's named volume at `.cookies/pushed-session.json`, so a rebuilt/recreated container resumes it instead of asking for a new cookie. Recreate keeps the volume; deleting the instance (or orphan cleanup) removes it.
- Image generation accepts `image` / `images[]` reference images as base64 data URLs; video generation accepts the same shape for image-to-video.
- The container accepts video `aspect_ratio` `16:9` or `9:16`; UltraRouter maps other ratios by orientation (for example `4:5` → `9:16`, `1:1` → `16:9`).
- Media requests only run on containers that advertise `capabilities.inputImages`. Rebuild every instance after updating the image; old containers are skipped.
- Container cookies rotate. Once the volume holds a saved session, changing the image/recreating no longer needs a fresh cookie; pushing a new cookie value does. The first deploy of the persistence fix on a volume without a saved session still needs one fresh cookie.
- Video limits: one job per account at a time, clips around 10 seconds, and Google account quota applies.

---

## API

Base URL: `http://localhost:20128`. Authenticate with `Authorization: Bearer <key>` when API-key enforcement is on.

### Models

| Endpoint | Purpose |
|---|---|
| `GET /v1/models` | Chat / LLM catalog |
| `GET /v1/models/image` | Image models |
| `GET /v1/models/video` | Video models |
| `GET /v1/models/tts`, `/stt`, `/embedding`, `/web`, `/image-to-text` | Other capabilities |
| `GET /v1/models/info?id=<provider/model>` | Capabilities, context/output limits, thinking levels |
| `GET /api/health` | Liveness |

### Chat

```bash
curl http://localhost:20128/v1/chat/completions \
  -H "Authorization: Bearer $ULTRAROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gwa/gemini-auto",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": true
  }'
```

Also available: `POST /v1/messages` (Anthropic shape), `POST /v1/responses` (Responses API), `POST /v1/embeddings`.

### Images

```bash
curl http://localhost:20128/v1/images/generations \
  -H "Authorization: Bearer $ULTRAROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gwa/gemini-auto",
    "prompt": "a yellow cat on green grass, morning light",
    "size": "1024x1024"
  }'
```

The response contains `data[].b64_json` and a portable `data:image/...` `url`. For image-to-image, add reference images as data URLs:

```json
{
  "model": "gwa/gemini-auto",
  "prompt": "keep the cat, change the horizon into distant houses",
  "images": [{ "url": "data:image/png;base64,..." }]
}
```

Add `?response_format=binary` to receive raw image bytes.

### Video

Video jobs are asynchronous:

```bash
# 1. create
curl http://localhost:20128/v1/videos/generations \
  -H "Authorization: Bearer $ULTRAROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gwa/gemini-auto",
    "prompt": "a paper boat on calm water, cinematic",
    "aspect_ratio": "16:9"
  }'
# → {"request_id":"gwa_...","status":"pending"}

# 2. poll
curl http://localhost:20128/v1/videos/<request_id> \
  -H "Authorization: Bearer $ULTRAROUTER_KEY"
# → {"status":"pending","progress":42}
# → {"status":"done","video":{"url":".../v1/videos/<id>/content"}}
# → {"status":"failed","error":{"code":"...","message":"..."}}

# 3. download
curl -o video.mp4 http://localhost:20128/v1/videos/<request_id>/content \
  -H "Authorization: Bearer $ULTRAROUTER_KEY"
```

Reference image for image-to-video: add `image: {"url": "data:image/png;base64,..."}` (or `images: [...]`). Poll/download work from the id alone; `x-connection-id` is not required for Gemini Web API jobs.

### Other endpoints

| Endpoint | Purpose |
|---|---|
| `POST /v1/audio/speech` | Text-to-speech |
| `POST /v1/audio/transcriptions` | Speech-to-text |
| `POST /v1/search` | Web search |
| `POST /v1/web/fetch` | Fetch a URL as markdown |

---

## Dashboard

`http://localhost:20128/dashboard` includes:

- **Endpoint & Key** — base URL, API keys, key restrictions.
- **Providers** — connections, OAuth/API-key/cookie setup, test and model management.
- **Combo & Vision Adapter** — model chains with fallback strategies.
- **Usage / Quota / Token Saver** — request history, provider quotas, compression settings.
- **Media Providers** — image, video, TTS, STT, embeddings, web.
- **Proxy Pools** — shared outbound proxies for provider traffic.
- **Skills** — copy-ready agent skill URLs.
- **Settings** — auth, ports, cloud sync, request logs.

---

## Agent skills

`skills/` contains ready-to-use `SKILL.md` files an AI agent can fetch:

| Skill | Raw URL |
|---|---|
| Entry / setup | `https://raw.githubusercontent.com/ducanh98x/ultrarouter/refs/heads/master/skills/ultrarouter/SKILL.md` |
| Chat | `.../skills/ultrarouter-chat/SKILL.md` |
| Image | `.../skills/ultrarouter-image/SKILL.md` |
| Video | `.../skills/ultrarouter-video/SKILL.md` |
| TTS | `.../skills/ultrarouter-tts/SKILL.md` |
| STT | `.../skills/ultrarouter-stt/SKILL.md` |
| Embeddings | `.../skills/ultrarouter-embeddings/SKILL.md` |
| Web search | `.../skills/ultrarouter-web-search/SKILL.md` |
| Web fetch | `.../skills/ultrarouter-web-fetch/SKILL.md` |

The dashboard's **Skills** page shows the same list with copy buttons.

---

## Deploy

### systemd (source install, Linux)

```bash
sudo useradd --system --create-home --home-dir /opt/ultrarouter ultrarouter
sudo -u ultrarouter git clone https://github.com/ducanh98x/ultrarouter.git /opt/ultrarouter
cd /opt/ultrarouter
sudo -u ultrarouter npm ci
sudo -u ultrarouter npm run build
```

`/etc/systemd/system/ultrarouter.service`:

```ini
[Unit]
Description=UltraRouter
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=ultrarouter
WorkingDirectory=/opt/ultrarouter
Environment=NODE_ENV=production
Environment=HOSTNAME=0.0.0.0
Environment=PORT=20128
Environment=DATA_DIR=/var/lib/ultrarouter
ExecStart=/usr/bin/node custom-server.js --port 20128
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ultrarouter
sudo journalctl -u ultrarouter -f
```

### PM2

```bash
cd /opt/ultrarouter
pm2 start npm --name ultrarouter -- start
pm2 save
pm2 startup
```

### Reverse proxy

Terminate TLS at Caddy/Nginx and proxy to `127.0.0.1:20128`. Streaming (SSE) needs proxy buffering disabled:

```nginx
location / {
  proxy_pass http://127.0.0.1:20128;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 600s;
}
```

Set `AUTH_COOKIE_SECURE=true` and enable **Require API key** before exposing the instance publicly.

---

## Update

### npm install

```bash
npm i -g ultrarouter@latest
# restart whichever process runs it (pm2/systemd)
```

### Source / PM2

```bash
cd /opt/ultrarouter
git pull origin master
npm ci
npm run build
pm2 restart ultrarouter --update-env
pm2 save
```

### systemd

```bash
cd /opt/ultrarouter
sudo -u ultrarouter git pull origin master
sudo -u ultrarouter npm ci
sudo -u ultrarouter npm run build
sudo systemctl restart ultrarouter
```

### Docker

```bash
docker pull ducanh98x/ultrarouter:latest
docker stop ultrarouter && docker rm ultrarouter
docker run -d --name ultrarouter -p 20128:20128 \
  -v "$HOME/.ultrarouter:/app/data" -e DATA_DIR=/app/data \
  ducanh98x/ultrarouter:latest
```

### Gemini Web API containers

The default image is the published GHCR build
`ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest`, so Docker/npm installs
pull it automatically:

1. Update UltraRouter itself (npm, source or Docker above).
2. Dashboard → **Gemini Web API** → **Update image** pulls the latest published
   build (`docker pull` for
   `ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest`).
3. Edit each instance and show/save the image, or click an explicit recreate
   action, so the container restarts on the new image.
4. No cookie re-paste is needed for a volume that already holds a session: the
   container writes the rotated session to `.cookies/pushed-session.json` in its
   named volume (`ur-gwa-<id>`, kept across recreate), and a rebuilt or
   recreated container resumes it. A volume created by an older image has no
   saved session, so that first recreate still needs one fresh Gemini cookie.
   Do not delete the volume.
5. Run **Test** on each instance; all should report the four Gemini models.

Source build is opt-in. The npm CLI does not bundle `vendor/`, so it requires a
git checkout or `ULTRAROUTER_VENDOR_DIR`. Click **Build from source** (or
`POST /api/gemini-web-api/image/build`); it tags
`ultrarouter/gemini-web-to-api:latest`, then open **Edit** on the instance and
save the prefilled local tag. Once an instance uses a local tag the card shows
**Rebuild image**. After a `git pull`, rebuild and recreate the instances. Local
tags are never pulled from a registry.

Package page:
<https://github.com/ducanh98x/ultrarouter/pkgs/container/ultrarouter-gemini-web-to-api>.
A fresh GHCR package may start private; set its visibility to **Public** once in
the package settings. GitHub Actions publishes `latest` and `sha-<commit>` for
`linux/amd64` and `linux/arm64` on vendor or workflow changes to `master`.

Media requests automatically skip containers running an old image. If every instance is old, the API returns a rebuild message instead of creating a job that would fail later.

---

## Backups

The database is a single SQLite file:

```text
$DATA_DIR/db/data.sqlite
```

Stop UltraRouter (or use SQLite's backup command) before copying it. Back up `$DATA_DIR` as a whole to keep API keys, connections, settings and Gemini instance metadata together.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `NO_MODELS` or cookie signed out | Paste a fresh cookie from a Gemini tab that is signed in; set the correct `/u/N/` account slot; run Test. |
| Container log `Failed to save the live session ... permission denied` | The cookie volume is root-owned. Recreate (or restart) the instance so the router repairs ownership; a container on an image without the directory fix also needs **Update image** first. |
| `container does not support reference images` | The instance still runs an old image. **Update image** (or rebuild from source), recreate the instance, run Test. |
| Video `download_failed` / HTTP 403 | Old container image missing the signed-download fix, or the Google account is out of video quota. Rebuild the image and check Gemini Web. |
| `provider returned no generated images` | Gemini itself refused image creation (plan/quota/region). Verify the same prompt works in Gemini Web with that account. |
| Video stays at 95% then `timeout` | Gemini did not finish within the container deadline (10 minutes); usually quota or upstream slowness. Retry later or use another account. |
| `All accounts locked` / 429 | Every account is cooling down for that model. Wait for `retry-after` or add another connection. |
| Docker permission denied | Add the service user to the `docker` group: `sudo usermod -aG docker ultrarouter`, then restart the service. |
| SSE stalls behind a proxy | Disable response buffering and raise read timeouts at the proxy. |
| Dashboard login loop | Check `JWT_SECRET` is stable and `AUTH_COOKIE_SECURE` matches HTTP/HTTPS. |

Logs: `journalctl -u ultrarouter` or `pm2 logs ultrarouter`. Container logs for Gemini: Dashboard → instance → **description** (logs), or `docker logs ur-gwa-<id>`.

---

## Development

```bash
npm ci
npm run dev            # http://localhost:20127
npm run build
```

Tests (vitest):

```bash
cd tests
npx vitest run unit
npx vitest run unit/gemini-web-api
```

Vendor container (Go) tests, without a local Go toolchain:

```bash
docker run --rm \
  -v "$PWD/vendor/gemini-web-to-api:/src" -w /src \
  golang:1.25-alpine go test ./internal/modules/openai ./internal/modules/providers ./internal/server
```

Build the media container locally:

```bash
docker build -t ultrarouter/gemini-web-to-api:latest vendor/gemini-web-to-api
```

---

## Project layout

| Path | Contents |
|---|---|
| `src/app` | Next.js routes, dashboard pages and API handlers |
| `src/sse`, `src/lib` | Routing, provider services, database, Gemini Web lifecycle |
| `open-sse` | Provider registry, translators, executors and media adapters |
| `cli` | npm CLI package (`ultrarouter`) |
| `skills` | Agent skill documents |
| `vendor/gemini-web-to-api` | Go source for the Gemini Web container |
| `docs` | Architecture and provider guides |
| `tests` | Vitest suites |

---

## License and credits

MIT. UltraRouter is based on [9router](https://github.com/decolua/9router) (MIT); the upstream copyright and author list are preserved in [LICENSE](LICENSE) and [CREDITS.md](CREDITS.md).
