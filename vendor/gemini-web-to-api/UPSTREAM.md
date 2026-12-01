# gemini-web-to-api (vendored source)

- Upstream: https://github.com/ntthanh2603/gemini-web-to-api
- Commit: `0b172b2152399f26c40c0297fd1d08c2711896b1` (2026-11-26)
- License: MIT — see `LICENSE`
- Synced: 2026-12-01

This copy exists only so 9router can rebuild the Docker image when Gemini Web
changes. The running product pulls the published image by default; it does not
build from here unless you ask it to.

## Rebuild

```bash
node scripts/build-gemini-web-api-image.mjs
# or a fixed tag
node scripts/build-gemini-web-api-image.mjs --tag 9router/gemini-web-to-api:2026-12-01
```

Then set the image on the Gemini Web API card (or in settings) to the tag that
was printed, and recreate the instances.

## Update

1. Replace this directory with the fork's working tree (exclude `.git`).
2. Update the commit and date above.
3. Rebuild the image.
4. Re-run the smoke test and the Windows/WSL matrix before recreating instances.
