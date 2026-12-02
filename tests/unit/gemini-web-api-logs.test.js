import { describe, expect, it } from "vitest";
import { pickContainerErrorLine } from "@/lib/geminiWebApi/logs";

const ANSI = "\u001b[31m";
const RESET = "\u001b[0m";

describe("gemini-web-api container logs", () => {
  it("returns the last error line, stripping ANSI colours", () => {
    const text = [
      "03:56:19|info|server/server.go:77|Starting server",
      `03:56:21|${ANSI}error${RESET}|providers/provider_module.go:30|Gemini provider initialization failed|{"error": "failed to discover Gemini models: Gemini model discovery failed with HTTP status 400"}`,
      "03:56:22|info|server/server.go:90|shutdown",
    ].join("\n");

    const line = pickContainerErrorLine(text);
    expect(line).toContain("Gemini provider initialization failed");
    expect(line).toContain("HTTP status 400");
    expect(line).not.toContain("\u001b");
  });

  it("prefers the last failure when several are logged", () => {
    const text = [
      "1|error|a|first failure",
      "2|info|b|ok",
      "3|warn|c|authentication failed: GEMINI_COOKIES is invalid or expired",
    ].join("\n");
    expect(pickContainerErrorLine(text)).toContain("authentication failed");
  });

  it("returns an empty string when nothing looks like an error", () => {
    expect(pickContainerErrorLine("1|info|a|ready\n2|info|b|serving")).toBe("");
    expect(pickContainerErrorLine("")).toBe("");
  });

  it("caps very long lines", () => {
    const line = pickContainerErrorLine(`1|error|x|${"a".repeat(500)}`);
    expect(line.length).toBeLessThanOrEqual(241);
  });
});
