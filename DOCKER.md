# Docker

Run UltraRouter in a container. Published image: [`ducanh98x/ultrarouter`](https://hub.docker.com/r/ducanh98x/ultrarouter) — multi-platform `linux/amd64` + `linux/arm64`.

---

# 👤 For Users

## Quick start

```bash
docker run -d \
  -p 20128:20128 \
  -v "$HOME/.ultrarouter:/app/data" \
  -e DATA_DIR=/app/data \
  --name ultrarouter \
  ducanh98x/ultrarouter:latest
```

App listens on port `20128`. Open: http://localhost:20128

## Manage container

```bash
docker logs -f ultrarouter        # view logs
docker stop ultrarouter           # stop
docker start ultrarouter          # start again
docker rm -f ultrarouter          # remove
```

## Data persistence

```bash
-v "$HOME/.ultrarouter:/app/data" \
-e DATA_DIR=/app/data
```

Without `DATA_DIR`, the app falls back to `~/.ultrarouter/` (macOS/Linux) or `%APPDATA%\ultrarouter\` (Windows). In the container, `DATA_DIR=/app/data` makes the bind mount work.

Data layout under `$DATA_DIR/`:

```text
$DATA_DIR/
├── db/
│   ├── data.sqlite       # main SQLite database
│   └── backups/          # auto backups
└── ...                   # certs, logs, runtime configs
```

Host path: `$HOME/.ultrarouter/db/data.sqlite`
Container path: `/app/data/db/data.sqlite`

## Optional env vars

```bash
docker run -d \
  -p 20128:20128 \
  -v "$HOME/.ultrarouter:/app/data" \
  -e DATA_DIR=/app/data \
  -e PORT=20128 \
  -e HOSTNAME=0.0.0.0 \
  -e DEBUG=true \
  --name ultrarouter \
  ducanh98x/ultrarouter:latest
```

## Optional Headroom sidecar

The UltraRouter image does not bundle Python or Headroom. To use Headroom in Docker, run it as a separate service and point UltraRouter at that proxy:

```yaml
services:
  ultrarouter:
    image: ducanh98x/ultrarouter:latest
    ports:
      - "20128:20128"
    volumes:
      - "$HOME/.ultrarouter:/app/data"
    environment:
      DATA_DIR: /app/data
      HEADROOM_URL: http://headroom:8787
    depends_on:
      - headroom

  headroom:
    image: ghcr.io/chopratejas/headroom:latest
    ports:
      - "8787:8787"
```

In the dashboard, open `Endpoint` → `Token Saver` → `Headroom`, confirm the URL is `http://headroom:8787`, recheck status, then enable Headroom.

If Headroom runs on the Docker host instead of as a sidecar, use `http://host.docker.internal:8787` on macOS/Windows. On Linux, add `--add-host=host.docker.internal:host-gateway` or the equivalent compose `extra_hosts` entry.

## Update to latest

```bash
docker pull ducanh98x/ultrarouter:latest
docker rm -f ultrarouter
# re-run the quick start command
```

To pin a specific version instead of following `latest`, use a numbered image tag:

```bash
docker pull ducanh98x/ultrarouter:0.5.81
```

---

# 🛠 For Developers

## Build image locally (test)

```bash
docker build -t ultrarouter .

docker run --rm -p 20128:20128 \
  -v "$HOME/.ultrarouter:/app/data" \
  -e DATA_DIR=/app/data \
  ultrarouter
```

The Dockerfile uses the official Alpine and npm registries by default. Regional mirrors can be supplied when needed:

```bash
docker build \
  --build-arg ALPINE_MIRROR=mirrors.aliyun.com \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com/ \
  -t ultrarouter .
```

## Publish (automatic via CI)

Push a Docker-safe semver git tag `vX.Y.Z` (or a prerelease such as `vX.Y.Z-rc.1`) → GitHub Actions builds `linux/amd64` and `linux/arm64` on native runners, health-checks each platform image, verifies the resulting manifest and `/api/health`, then publishes:

- `ghcr.io/ducanh98x/ultrarouter:X.Y.Z` + `:latest`
- `ducanh98x/ultrarouter:X.Y.Z` + `:latest`

The `v` prefix is used only for the git tag; image tags omit it. A stable tag push promotes `latest`, but a prerelease tag such as `vX.Y.Z-rc.1` publishes only its numbered image by default. Prereleases require an explicit manual `promote_latest` opt-in. Promotion happens only after both native platform builds, both platform health checks, manifest inspection, and the resolved-manifest smoke test succeed. A failed or timed-out platform build therefore cannot move `latest`.

The workflow rejects SemVer build metadata such as `v1.2.3+build.7` because the `+` form is not a valid Docker image tag. The git tag and both `package.json` versions must match exactly.

```bash
# Use scripts/release.js (recommended)
node scripts/release.js "Release title" "Notes"

# Or manually
git tag v0.5.81 && git push origin v0.5.81
```

To republish an existing tag, run the `Build and Push Docker Image` workflow manually and provide the exact tag, for example `v0.5.81`, in the `release_tag` input. Manual runs publish the numbered tag but leave `latest` unchanged by default:

```text
release_tag:     v0.5.81
promote_latest:  false
```

The `promote_latest` checkbox is an explicit opt-in for changing `latest`. Use it when a deliberate rollback or recovery should make that version the current default:

```text
release_tag:     v0.5.75
promote_latest:  true
```

Numbered image tags are mutable because a republish can replace their manifest. For a deployment that must be immutable, pin the image digest instead:

```bash
docker pull ducanh98x/ultrarouter@sha256:<verified-digest>
```

The release workflow runs `/api/health` on each native `amd64` and `arm64` platform image before it uploads the digest artifact or assembles the multi-platform manifest. It then runs a second health check against the resolved version manifest before any requested `latest` promotion.

During recovery, the selected tag remains the application source while the Dockerfile from the workflow revision is used, so an older tag can be rebuilt with the current publishing fixes.

The workflow is tag-driven. Creating a git tag does not automatically create a GitHub Release, so the Releases page and the published package/image tags can be at different versions unless a maintainer creates a release separately.

The upstream repository needs these repository secrets for Docker Hub publishing:

- `DOCKERHUB_USERNAME`
- `DOCKERHUB_TOKEN`

GHCR publishing uses the workflow's `GITHUB_TOKEN` with package write permission. Forks can publish to their own GHCR namespace, but Docker Hub publication is restricted to the upstream `ducanh98x/ultrarouter` repository.

The optional repository variables `ALPINE_MIRROR` and `NPM_REGISTRY` can override the default package mirrors used by the CI Docker build.

Workflow: `.github/workflows/docker-publish.yml`

## Gemini Web API provider (one container per account)

ultrarouter can manage one `gemini-web-to-api` container per Google account and route `gemini-web-api/<model>` requests across the account pool.

Requirements:

- ultrarouter runs on the host with access to the Docker CLI and daemon. The container does not need the Docker socket.
- Linux: the provider card can install Docker with the official script, or use an existing install.
- macOS/Windows: install Docker Desktop first.

How it works:

- Each instance publishes `127.0.0.1:<port>`. ultrarouter calls that local endpoint directly and never sends the local call through the outbound proxy.
- Optional proxy: select an HTTP proxy pool. It is passed to the container as `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`. Relay pools (vercel/cloudflare/deno/netlify) are not supported because the container needs a TCP proxy.
- Image: the default is the published GHCR build `ghcr.io/ducanh98x/ultrarouter-gemini-web-to-api:latest` (media fixes included). UltraRouter pulls it only when the image is missing; **Update image** pulls the latest tag manually and does not restart running instances.
- Build from source (opt-in): the npm CLI does not bundle `vendor/`, so this needs a git checkout or `ULTRAROUTER_VENDOR_DIR` pointing at `vendor/gemini-web-to-api`. **Build from source** tags `ultrarouter/gemini-web-to-api:latest` and prefills it on the next instance edit; save the instance to pin the local tag. After that the card shows **Rebuild image**. Local tags are never pulled from a registry.
- Rebuild from the vendored fork without the dashboard: `node scripts/build-gemini-web-api-image.mjs` (add `--tag ultrarouter/gemini-web-to-api:latest` if you want the card's local tag), then set the tag on the instance and recreate it.
- Cookie: paste the full Cookie header from a `gemini.google.com` `batchexecute?rpcids=` request. The container refreshes `__Secure-1PSIDTS` itself using `GEMINI_REFRESH_INTERVAL` (minimum 10 minutes, default 1440). ultrarouter does not run a cookie cron.
- Cookie persistence: the rotated live session is written to `.cookies/pushed-session.json` inside the instance's named volume (`ur-gwa-<id>`, mounted at `/home/appuser/.cookies`). A rebuilt or recreated container resumes it while `GEMINI_COOKIES` is unchanged, so no cookie re-paste is needed once a session is saved. Recreate keeps the volume - do not delete it. The image pre-creates the directory as `appuser:appgroup`, and before create/recreate/start/restart the router re-owns an existing root-owned volume with a one-shot `docker run --rm -u 0` helper (`chown -R 100:101`); a failed repair is logged and does not block the start. A volume created by an older image holds no session, so the first deploy of this fix still needs one fresh cookie.
- Smoke test: `node scripts/test-gemini-web-api-smoke.mjs --cookie-file <path> [--proxy <url>]`.
- No model fallback: a failed request falls back to another account/container; model fallback belongs to combos.
