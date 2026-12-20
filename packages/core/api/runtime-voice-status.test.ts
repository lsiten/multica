// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());

it("does not present unknown or malformed runtime speech status as ready", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ phase: "future-state", percent: 200 })))
    .mockResolvedValueOnce(new Response(JSON.stringify(null)));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://runtime.example.test");
  await expect(client.getRuntimeVoiceStatus("workspace", "runtime")).resolves.toMatchObject({ phase: "unknown" });
  await expect(client.getRuntimeVoiceStatus("workspace", "runtime")).resolves.toMatchObject({ phase: "unknown" });
  expect(fetch.mock.calls[0]?.[0]).toBe("https://runtime.example.test/api/runtimes/runtime/voice/status");
  expect(fetch.mock.calls[0]?.[1]?.body).toBeUndefined();
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Workspace-ID")).toBe("workspace");
});
