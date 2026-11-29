// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { noopLogger } from "../logger";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { ApiClient } from "./client";
import { setApiRequestObserver } from "./request-observer";
import { setSchemaLogger } from "./schema";
import { WORKSPACE_DOWNLOAD_WINDOW_BYTES } from "./workspace-download";

const source = { project_resource_id: "directory", path: "/project", runtime_id: "runtime", file_id: "stable-id" };
const offer = {
  session_id: "opaque-session",
  sdp: { type: "offer", sdp: "offer-sdp" },
  size: 4,
  sha256: "a".repeat(64),
  expires_at: "2026-11-28T18:00:00Z",
  ice: { ice_servers: [{ urls: ["turn:relay.test"], username: "temporary-user", credential: "temporary-secret" }], turn_configured: true, ice_transport_policy: "relay" },
};

afterEach(() => {
  vi.unstubAllGlobals();
  setCurrentWorkspace(null, null);
  setApiRequestObserver(null);
  setSchemaLogger(noopLogger);
});

it("posts one signaling request per action to the explicit workspace with redacted recording", async () => {
  setCurrentWorkspace("another-workspace", "other-id");
  const leasedOffer = { ...offer, lease_expires_at: "2026-11-28T18:00:30Z" };
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json(leasedOffer))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  const onStart = vi.fn();
  setApiRequestObserver({ onStart, onEnd: vi.fn() });
  const client = new ApiClient("https://api.example.test", { getToken: () => "test-token" });
  const answer = { ...source, action: "answer", session_id: offer.session_id, sdp: { type: "answer", sdp: "private-answer" } } as const;
  expect(await client.signalWorkspaceDownload("ws", { ...source, action: "offer" })).toEqual(leasedOffer);
  await client.signalWorkspaceDownload("ws", answer);
  await client.signalWorkspaceDownload("ws", { ...source, action: "renew", session_id: offer.session_id });
  await client.signalWorkspaceDownload("ws", { ...source, action: "cancel", session_id: offer.session_id });

  const path = "https://api.example.test/api/local-reviews/workspace-downloads";
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${path}?lease=1`, path, path, path]);
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
    { ...source, action: "offer" },
    answer,
    { ...source, action: "renew", session_id: offer.session_id },
    { ...source, action: "cancel", session_id: offer.session_id },
  ]);
  expect(fetchMock.mock.calls.map(([, init]) => [init.method, init.headers.Authorization, init.headers["X-Workspace-ID"], init.headers["X-Workspace-Slug"]]))
    .toEqual(Array(4).fill(["POST", "Bearer test-token", "ws", ""]));
  expect(onStart.mock.calls.map(([request]) => request.body)).toEqual([null, null, null, null]);
});

it.each([{ sha256: "invalid" }, { content_revision: "invalid" }, { lease_expires_at: "invalid" }, { windowed: "true" }, { resumable: true }, { windowed: true, resumable: true, resume: { offset: 2 * 1024 * 1024, suffix_sha256: "b".repeat(64) } }])("rejects a malformed offer (%o) with redacted schema telemetry", async (corrupt) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...offer, ...corrupt })));
  const warn = vi.fn();
  setSchemaLogger({ ...noopLogger, warn });
  const client = new ApiClient("https://api.example.test");

  await expect(client.signalWorkspaceDownload("ws", { ...source, action: "offer" })).rejects.toThrow("Invalid workspace download offer");
  expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ received: "[redacted]" }));
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/offer-sdp|temporary-secret/);
});

it("offers disk-stream flow control without changing the legacy signal body", async () => {
  const fetchMock = vi.fn(async () => Response.json({ ...offer, windowed: true }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  const request = { ...source, action: "offer" } as const;
  await expect(client.signalWorkspaceDownload("ws", request)).rejects.toThrow("Invalid workspace download offer");
  await expect(client.signalWorkspaceDownload("ws", request, undefined, { windowed: true }))
    .resolves.toMatchObject({ windowed: true, session_id: offer.session_id });
  expect(fetchMock).toHaveBeenLastCalledWith(
    "https://api.example.test/api/local-reviews/workspace-downloads?lease=1&windowed=1",
    expect.objectContaining({ body: JSON.stringify(request) }),
  );
});

it.each(["offset", "sha256"] as const)("rejects negotiated resume with a different %s", async (field) => {
  const offset = WORKSPACE_DOWNLOAD_WINDOW_BYTES;
  const resume = { offset, sha256: offer.sha256 };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    ...offer, size: offset * 3, windowed: true, resumable: true,
    sha256: field === "sha256" ? "c".repeat(64) : offer.sha256,
    resume: { offset: field === "offset" ? offset * 2 : offset, suffix_sha256: "b".repeat(64) },
  })));
  const client = new ApiClient("https://api.example.test");
  await expect(client.signalWorkspaceDownload("ws", { ...source, action: "offer", resume }, undefined, { windowed: true }))
    .rejects.toThrow("Invalid workspace download offer");
});
