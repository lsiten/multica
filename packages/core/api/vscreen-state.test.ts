// @vitest-environment node
import { describe, expect, it } from "vitest";
import { envelope, scope, sourceWire } from "./vscreen-fixtures";
import { parseVscreenSources } from "./vscreen-state";
import { viewerControlBody } from "./vscreen-mirror";
import { taskOperationPreviewSchema } from "../types/task-operation-preview";

describe("mirror source catalog", () => {
  it("admits window sources only for explicitly requested, read-only viewing", () => {
    const window = {
      ...sourceWire, primary: false, source: { kind: "window", source_id: "window:opaque" },
    };
    const catalog = { ...envelope, sources: [sourceWire, window] };
    expect(parseVscreenSources(catalog, scope)).toBeNull();
    expect(parseVscreenSources(catalog, scope, true)?.sources[1]?.source.kind).toBe("window");
    expect(parseVscreenSources({ ...envelope, sources: [{ ...window, primary: true }] }, scope, true)).toBeNull();
    expect(parseVscreenSources({ ...envelope, sources: [{ ...window, source: { kind: "window", source_id: "display:1" } }] }, scope, true)).toBeNull();
    expect(taskOperationPreviewSchema.safeParse({ id: "task", kind: "desktop", source: window }).success).toBe(false);
    expect(() => viewerControlBody("lease", {
      action: "press", key: "a", source: { kind: "window", sourceId: "window:opaque" },
    })).toThrow("read-only");
  });
  it.each([
    {
      ...sourceWire,
      resource: {
        ...sourceWire.resource,
        backend_identity: "https://foreign.test",
      },
    },
    {
      ...sourceWire,
      resource: { ...sourceWire.resource, runtime_id: "foreign" },
    },
    {
      ...sourceWire,
      resource: { ...sourceWire.resource, workspace_id: "foreign" },
    },
    { ...sourceWire, source: { ...sourceWire.source, kind: "virtual" } },
    { ...sourceWire, generation: "" },
    { ...sourceWire, width: -1 },
  ])("rejects an unbound or input-capable source: %j", (source) => {
    expect(
      parseVscreenSources({ ...envelope, sources: [source] }, scope),
    ).toBeNull();
  });

  it("rejects duplicate source identities", () => {
    expect(
      parseVscreenSources(
        { ...envelope, sources: [sourceWire, sourceWire] },
        scope,
      ),
    ).toBeNull();
  });

  it("retains distinct physical and system sources for read-only viewing", () => {
    const physical = {
      ...sourceWire,
      source: { kind: "physical", source_id: "display:1" },
      primary: true,
    };
    const system = {
      ...sourceWire,
      source: { kind: "system", source_id: "display:2" },
      primary: false,
    };
    const result = parseVscreenSources(
      { ...envelope, sources: [physical, system] },
      scope,
    );
    expect(result?.sources.map((source) => source.source.kind)).toEqual([
      "physical",
      "system",
    ]);
  });
});
