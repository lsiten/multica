// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());
describe("chat voice transcription", () => {
  it("sends bounded audio to the selected agent without creating a chat or mirror", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: " recognized " })));
    vi.stubGlobal("fetch", fetch);
    const result = await new ApiClient("https://example.test").transcribeChatVoice("agent", new Blob(["a"], { type: "audio/webm" }), new AbortController().signal);
    expect(result).toBe("recognized");
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe("https://example.test/api/agents/agent/voice/transcribe");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ mime_type: "audio/webm", audio_base64: "YQ==" });
  });
  it.each(["en", "zh-Hans", "zh-Hant", "es", "fr", "ja", "ko", "ru", "pt-BR", "yue"])("forwards the UI locale %s on agent and runtime voice requests", async (locale) => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: "recognized" })));
    vi.stubGlobal("fetch", fetch);
    const api = new ApiClient("https://example.test");
    await api.transcribeChatVoice("agent", new Blob(["a"], { type: "audio/mp4" }), new AbortController().signal, locale);
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body).language).toBe(locale);
    fetch.mockResolvedValue(new Response(JSON.stringify({ text: "recognized" })));
    await api.transcribeRuntimeVoice("runtime", new Blob(["a"], { type: "audio/mp4" }), new AbortController().signal, locale);
    expect(JSON.parse(fetch.mock.calls[1]?.[1].body).language).toBe(locale);
  });
  it.each([{}, { text: "" }, { text: 42 }, { text: "a".repeat(16385) }])("rejects malformed transcripts %j", async (response) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(response))));
    await expect(new ApiClient("https://example.test").transcribeChatVoice("agent", new Blob(["a"]), new AbortController().signal)).rejects.toThrow("invalid_voice_transcript");
  });
  it("does not upload cancelled or oversized audio", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const controller = new AbortController(); controller.abort();
    const api = new ApiClient("https://example.test");
    await expect(api.transcribeChatVoice("agent", new Blob(["a"]), controller.signal)).rejects.toThrow();
    await expect(api.transcribeChatVoice("agent", new Blob([new Uint8Array(512 * 1024 + 1)]), new AbortController().signal)).rejects.toThrow("invalid_audio");
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("pins the workspace, runtime and agent without forwarding the interface locale for auto detection", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: "ok" })));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  await client.transcribeRuntimeVoice("r", new Blob(["a"]), new AbortController().signal, "auto", {
    workspaceId: "w", agentId: "a", followAgent: true,
  });
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe("https://example.test/api/runtimes/r/voice/transcribe?agent_id=a&follow_agent=true");
  expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("w");
  expect(JSON.parse(init.body)).not.toHaveProperty("language");
});
