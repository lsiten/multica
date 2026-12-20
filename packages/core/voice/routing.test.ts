// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveVoiceDestination, useVoiceRouting, voicePreferenceKey, type VoiceHost } from "./routing";
import type { RuntimeVoiceStatus } from "../types/runtime-voice-status";

function host(id: string): VoiceHost {
  return {
    id,
    workspace_id: "w",
    daemon_id: "d-" + id,
    status: "online",
    metadata: {
      capabilities: ["voice-status-v1", "voice-transcription-v1", "voice-locale-v1"],
    },
  };
}
const input = () => ({
  workspaceId: "w",
  order: ["agent", "b"],
  agentRuntimeId: "a",
  deviceAvailable: false,
  deviceReady: false,
  hosts: [host("a"), host("b")],
  language: "auto",
  statuses: new Map<string, RuntimeVoiceStatus>([
    ["a", { phase: "ready" }],
    ["b", { phase: "configured" }],
  ]),
});
describe("voice destination", () => {
  it("obeys explicit selection and a user-defined order, including on desktop", () => {
    const base = { ...input(), deviceAvailable: true, deviceReady: true };
    expect(resolveVoiceDestination(base)).toMatchObject({ runtimeId: "a", followAgent: true });
    expect(resolveVoiceDestination({ ...base, order: ["b", "agent"] })).toMatchObject({
      runtimeId: "b",
      followAgent: false,
    });
    expect(resolveVoiceDestination({ ...base, order: ["device", "b"] })).toEqual({ kind: "device" });
    expect(resolveVoiceDestination({ ...base, order: ["device"], explicit: "b" })).toMatchObject({
      runtimeId: "b",
    });
  });
  it("never guesses an unlisted host or overrides an unavailable manual choice", () => {
    const base = input();
    base.hosts[0]!.status = "offline";
    expect(resolveVoiceDestination(base)).toMatchObject({ runtimeId: "b", phase: "configured" });
    expect(resolveVoiceDestination({ ...base, explicit: "a" })).toEqual({
      kind: "unavailable",
      reason: "offline",
    });
    expect(resolveVoiceDestination({ ...base, order: ["agent"] }).kind).toBe("unavailable");
    expect(resolveVoiceDestination({ ...base, order: [] }).kind).toBe("unavailable");
    expect(resolveVoiceDestination({ ...base, workspaceId: "other" }).kind).toBe("unavailable");
  });
  it("waits for the preferred host and skips busy, unauthorized or unsupported hosts", () => {
    const base = input();
    base.statuses.delete("a");
    expect(resolveVoiceDestination(base)).toEqual({ kind: "unavailable", reason: "pending" });
    for (const phase of ["busy", "unavailable", "unknown", "failed", "unconfigured"] as const) {
      base.statuses.set("a", { phase });
      expect(resolveVoiceDestination(base)).toMatchObject({ runtimeId: "b" });
    }
    base.statuses.set("a", { phase: "ready", languages: ["zh"] });
    expect(resolveVoiceDestination({ ...base, language: "en" })).toMatchObject({ runtimeId: "b" });
    expect(resolveVoiceDestination({ ...base, language: "yue" })).toMatchObject({ reason: "language" });
    base.hosts[0]!.metadata = {};
    expect(resolveVoiceDestination(base)).toMatchObject({ runtimeId: "b" });
  });
  it("distinguishes unresolved inventories from confirmed unavailable choices", () => {
    const base = { ...input(), order: ["device", "agent"], deviceAvailable: true };
    expect(resolveVoiceDestination(base)).toEqual({ kind: "unavailable", reason: "pending" });
    expect(resolveVoiceDestination({ ...base, deviceResolved: true })).toMatchObject({ runtimeId: "a" });
    const missing = { ...base, order: ["agent", "device"], deviceReady: true, hosts: [] };
    expect(resolveVoiceDestination(missing)).toEqual({ kind: "unavailable", reason: "pending" });
    expect(resolveVoiceDestination({ ...missing, hostsResolved: true })).toEqual({ kind: "device" });
  });
  it("isolates preferences by workspace and account and deduplicates them", () => {
    const key = voicePreferenceKey("one", "w");
    useVoiceRouting.getState().setOrder(key, ["a", "b", "a"]);
    const { order } = useVoiceRouting.getState();
    expect(order[key]).toEqual(["a", "b"]);
    expect(order[voicePreferenceKey("two", "w")]).toBeUndefined();
    expect(order[voicePreferenceKey("one", "other")]).toBeUndefined();
  });
});
