// Pure helpers for reading a container's Docker log output.
// Keeping this free of Docker/DB imports makes the parsing unit-testable.

const LOG_LINE_MAX = 240;

/**
 * Pick the last line that looks like a failure from `docker logs` output.
 * The container writes ANSI-coloured, pipe-delimited lines, e.g.
 * `03:56:21|\x1b[31merror\x1b[0m|providers/...|Gemini provider initialization failed|{...}`.
 * Returns "" when nothing looks like an error.
 */
export function pickContainerErrorLine(text) {
  const lines = String(text || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hit = [...lines]
    .reverse()
    .find((line) => /error|failed|authentication|invalid|expired/i.test(line));
  if (!hit) return "";
  return hit.length > LOG_LINE_MAX ? `${hit.slice(0, LOG_LINE_MAX)}…` : hit;
}
