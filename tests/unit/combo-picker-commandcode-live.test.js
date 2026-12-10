// Regression: a CommandCode model that only exists in the vendor's live catalog
// (deepseek/deepseek-v4.1-flash) could be routed normally but never appeared in
// the Combo picker, so a combo could not include "cmc/deepseek/deepseek-v4.1-flash".
//
// Cause: ModelSelectModal kept its own copy of the grouping logic, and its
// `passthroughModels` branch (CommandCode is a passthrough provider) read the
// STATIC registry only. The shared buildModelGroups already merged the
// per-account live catalog, so the CLI-tool cards saw the model while the Combo
// picker did not. Fix: the picker now calls buildModelGroups (one implementation).
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import { buildModelGroups, collectModelValues } from "@/shared/utils/selectableModels.js";
import { parseModel } from "../../open-sse/services/model.js";

const CC_CONNECTION = { id: "cc-conn-1", provider: "commandcode", isActive: true };

const LIVE_COMMANDCODE = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    contextLength: 1000000,
    isVL: false,
    isReasoning: false,
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    contextLength: 1000000,
    isVL: true,
    isReasoning: true,
  },
];

const buildPickerGroups = (liveModels = { commandcode: LIVE_COMMANDCODE }) => buildModelGroups({
  connections: [CC_CONNECTION],
  allConnections: [CC_CONNECTION],
  modelAliases: {},
  customModels: [],
  disabledModels: {},
  liveModels,
});

describe("Combo picker — CommandCode live catalog (#combo-deepseek-v4.1-flash)", () => {
  it("offers a live-only model the static registry never listed", () => {
    const values = collectModelValues(buildPickerGroups());
    // The whole point: this id exists upstream but not in registry/commandcode.js.
    expect(values).toContain("cmc/deepseek/deepseek-v4.1-flash");
  });

  it("offers every live catalog row under the cmc alias", () => {
    const group = buildPickerGroups().commandcode;
    expect(group).toBeDefined();
    expect(group.alias).toBe("cmc");
    expect(group.models.map((m) => m.value).sort()).toEqual([
      "cmc/claude-sonnet-5-5",
      "cmc/deepseek/deepseek-v4.1-flash",
    ]);
  });

  it("carries live catalog capabilities through to the picker rows", () => {
    const model = buildPickerGroups().commandcode.models
      .find((m) => m.value === "cmc/deepseek/deepseek-v4.1-flash");
    expect(model.caps).toEqual({
      vision: false,
      reasoning: false,
      contextWindow: 1000000,
    });
  });

  it("falls back to the static registry when the live catalog is unavailable", () => {
    const values = collectModelValues(buildPickerGroups({}));
    // Static seed still selectable offline, and the same alias/format.
    expect(values).toContain("cmc/deepseek/deepseek-v4-flash");
  });

  it("the selected value routes back to the provider the catalog belongs to", () => {
    // Guards the slash-heavy id: parseModel splits on the FIRST slash only.
    expect(parseModel("cmc/deepseek/deepseek-v4.1-flash")).toMatchObject({
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      providerAlias: "cmc",
    });
  });
});

// ModelSelectModal.js is JSX, so the UI itself is not importable in Vitest.
// These source assertions pin the fix: the picker must delegate to the shared
// grouping and pass the live catalogs, instead of growing a second copy that
// silently ignores them.
describe("ModelSelectModal delegates grouping to selectableModels", () => {
  let src;
  beforeAll(() => {
    src = fs.readFileSync(
      new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url),
      "utf-8"
    );
  });

  it("imports buildModelGroups from the shared module", () => {
    expect(src).toMatch(/import \{[^}]*buildModelGroups[^}]*\} from "@\/shared\/utils\/selectableModels"/);
  });

  it("has no local provider-grouping implementation left", () => {
    // The duplicated branch was the bug: it now lives only in selectableModels.
    expect(src).not.toContain("providerInfo.passthroughModels");
    expect(src).not.toContain("getModelsByProviderId(providerId)");
  });

  it("passes every live catalog, commandcode included, to buildModelGroups", () => {
    const call = src.slice(src.indexOf("buildModelGroups({"));
    expect(call).toContain("commandcode: commandcodeModels");
    for (const provider of ["cursor", "cline", "clinepass", "zed", "claude"]) {
      expect(call).toContain(`${provider}:`);
    }
  });
});
