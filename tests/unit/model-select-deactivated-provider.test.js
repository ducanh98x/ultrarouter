import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { getDeactivatedProviderIds } from "@/shared/utils/connectionStatus.js";
import { buildModelGroups } from "@/shared/utils/selectableModels.js";

describe("getDeactivatedProviderIds", () => {
  it("identifies providers with connections where all are isActive === false", () => {
    const connections = [
      { provider: "openai-compatible-chat-1", name: "Conn 1", isActive: false },
      { provider: "openai-compatible-chat-1", name: "Conn 2", isActive: false },
      { provider: "gemini", name: "Gemini 1", isActive: false },
    ];
    const deactivated = getDeactivatedProviderIds(connections);
    expect(deactivated.has("openai-compatible-chat-1")).toBe(true);
    expect(deactivated.has("gemini")).toBe(true);
    expect(deactivated.size).toBe(2);
  });

  it("does not deactivate provider if at least one connection is active", () => {
    const connections = [
      { provider: "openai-compatible-chat-1", name: "Conn 1", isActive: false },
      { provider: "openai-compatible-chat-1", name: "Conn 2", isActive: true },
      { provider: "anthropic", name: "Anthropic 1", isActive: true },
    ];
    const deactivated = getDeactivatedProviderIds(connections);
    expect(deactivated.has("openai-compatible-chat-1")).toBe(false);
    expect(deactivated.has("anthropic")).toBe(false);
    expect(deactivated.size).toBe(0);
  });

  it("does not deactivate providers with 0 connections (e.g. keyless local Ollama)", () => {
    const connections = [
      { provider: "other-provider", name: "Other", isActive: false },
    ];
    const deactivated = getDeactivatedProviderIds(connections);
    // Provider not in connections array is not considered deactivated
    expect(deactivated.has("local-ollama-node")).toBe(false);
  });

  it("handles empty or null connections list safely", () => {
    expect(getDeactivatedProviderIds([]).size).toBe(0);
    expect(getDeactivatedProviderIds(null).size).toBe(0);
    expect(getDeactivatedProviderIds(undefined).size).toBe(0);
  });
});

describe("ModelSelectModal source verification for deactivated providers", () => {
  const fileUrl = new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url);
  const src = fs.readFileSync(fileUrl, "utf-8");

  // The picker no longer re-implements provider grouping: it calls the shared
  // buildModelGroups, which owns the deactivation filter (that filter used to be
  // duplicated in this file). These assertions keep the delegation in place.
  it("delegates grouping to buildModelGroups with every connection", () => {
    expect(src).toContain("buildModelGroups({");
    expect(src).toMatch(/allConnections:\s*effectiveConnections/);
  });

  it("drops a provider whose connections are all deactivated", () => {
    const groups = buildModelGroups({
      connections: [],
      allConnections: [{ provider: "commandcode", isActive: false }],
    });
    expect(groups.commandcode).toBeUndefined();
  });

  it("keeps a provider with an active connection", () => {
    const groups = buildModelGroups({
      connections: [{ provider: "commandcode", isActive: true }],
      allConnections: [{ provider: "commandcode", isActive: true }],
    });
    expect(groups.commandcode).toBeDefined();
  });

  it("fetches /api/providers on modal open", () => {
    expect(src).toContain('fetch("/api/providers")');
  });
});
