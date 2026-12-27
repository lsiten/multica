// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  DEFAULT_JEV_MODEL, DEFAULT_JEV_REVISION, LEGACY_JEV_REVISION, jevConfigForSource,
  jevModelLabel, sameJevSettings, type WorkspaceJevConfig,
} from "./jev";

const initial: WorkspaceJevConfig = { source: "agent_context", timeout_seconds: 30, revision: 7 };

describe("Jev source changes", () => {
  it("uses the current preset for new local configurations and keeps older pins on a round trip", () => {
    const local = jevConfigForSource("local", initial, initial);
    expect(local).toEqual({ ...initial, source: "local", model_id: DEFAULT_JEV_MODEL,
      model_revision: DEFAULT_JEV_REVISION, device: "auto" });
    const saved = { ...local, model_revision: LEGACY_JEV_REVISION, device: "cpu" as const };
    const remote = jevConfigForSource("remote", saved, saved);
    expect(remote).toEqual({ ...initial, source: "remote" });
    expect(jevConfigForSource("local", remote, saved)).toEqual(saved);
    expect(jevModelLabel({ id: "Example/custom", revision: LEGACY_JEV_REVISION })).not.toContain("v11");
  });

  it("only restores endpoint settings to their own source and keeps the draft timeout and revision", () => {
    const saved: WorkspaceJevConfig = {
      ...initial, source: "remote", endpoint: "https://example.test/jev",
      model_id: "reviewer", credential_env: "JEV_TOKEN",
    };
    const context = jevConfigForSource("agent_context", saved, saved);
    expect(context).toEqual(initial);
    const local = jevConfigForSource("local", context, saved);
    expect(local).not.toHaveProperty("credential_env");
    expect(local).not.toHaveProperty("endpoint");
    const restored = jevConfigForSource("remote", { ...local, timeout_seconds: 72, revision: 8 }, saved);
    expect(restored).toEqual({ ...saved, timeout_seconds: 72, revision: 8 });
    expect(sameJevSettings(restored, saved)).toBe(false);
    expect(sameJevSettings({ ...saved, revision: 8 }, saved)).toBe(true);
  });
});
