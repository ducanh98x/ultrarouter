// An account whose Google plan dropped the role models answers 400
// "unsupported Gemini model". The connection is healthy, only that model is
// missing, so the pool must persist the model-scoped lock (visible in the
// dashboard) and rotate to another account.
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  validateApiKey: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");

const unsupported =
  '{"error":{"message":"unsupported Gemini model \\"gemini-everyday-help\\"; available models: gemini-auto","type":"invalid_request_error"}}';

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getProviderConnections.mockResolvedValue([
    { id: "gwa-b", provider: "gemini-web-api", name: "2" },
  ]);
});

describe("gemini-web-api model-scoped lock", () => {
  it("locks only the missing model and records the account state", async () => {
    const result = await markAccountUnavailable(
      "gwa-b",
      400,
      unsupported,
      "gemini-web-api",
      "gemini-everyday-help"
    );

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThan(0);

    const update = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(update["modelLock_gemini-everyday-help"]).toEqual(expect.any(String));
    expect(update.testStatus).toBe("unavailable");
    expect(update.errorCode).toBe(400);
    expect(update.lastError).toContain("unsupported Gemini model");
    // The account itself is not locked for the other models.
    expect(update).not.toHaveProperty("modelLock___all");
    expect(update).not.toHaveProperty("modelLock_gemini-auto");
  });

  it("still treats an unrelated 400 as request-scoped", async () => {
    const result = await markAccountUnavailable(
      "gwa-b",
      400,
      '{"error":{"message":"invalid reasoning_effort"}}',
      "gemini-web-api",
      "gemini-everyday-help"
    );

    expect(result.shouldFallback).toBe(false);
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });
});
