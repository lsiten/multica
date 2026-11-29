// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());

it("does not report an unknown sandbox backend state as ready", async () => {
  const result = {
    os: "darwin", architecture: "arm64", docker: "ready", open_sandbox: "future-state", e2e: "future-state",
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(result))));
  const client = new ApiClient("https://example.test");

  await expect(client.executeRuntimeSandboxTest("ws", "runtime", { action: "sandbox_status" })).resolves.toMatchObject({
    docker: "ready", open_sandbox: "unknown", e2e: "unknown", has_api_key: false,
  });
});

it("rejects a successful response without environment details", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ open_sandbox: "ready" }))));
  const client = new ApiClient("https://example.test");

  await expect(client.executeRuntimeSandboxTest("ws", "runtime", { action: "sandbox_status" })).rejects.toThrow("Invalid sandbox test environment response");
});

it("keeps recognized dependency rows and handles newer device setup data", async () => {
  const result = {
    os: "darwin", architecture: "arm64", docker: "ready", open_sandbox: "ready", e2e: "ready",
    device_dependencies: [
      { dependency: "mobile", status: "future-state", can_install: "yes" },
      { dependency: "future-dependency", status: "ready" },
      { dependency: "desktop", status: "ready" },
    ],
    device_setup: { dependency: "future-dependency", status: "running" },
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(result))));
  const client = new ApiClient("https://example.test");
  await expect(client.executeRuntimeSandboxTest("ws", "runtime", { action: "sandbox_status" })).resolves.toMatchObject({
    device_dependencies: [
      { dependency: "mobile", status: "unknown", can_install: false },
      { dependency: "desktop", status: "ready", can_install: false },
    ],
  });
});
