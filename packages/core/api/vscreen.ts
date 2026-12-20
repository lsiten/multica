import type {
  MirrorSourceBinding,
  AgentDesktopControlInput,
  DesktopInputOrder,
  VscreenMirrorRequest,
  VscreenScope,
  VscreenViewerSession,
} from "../types/vscreen";
import { parseWithFallback } from "./schema";
import { createVscreenLegacyApi } from "./vscreen-legacy";
import { MirrorICEConfigSchema } from "./schemas";
import { z } from "zod";
import type { MirrorICEConfig, MirrorSessionStatusOptions } from "../types/mirror";
import {
  parseMirrorViewerGrant,
  parseVscreenMirrorPlaybackStatus,
  parseVscreenMirrorSession,
  viewerControlBody,
} from "./vscreen-mirror";
import {
  parseAgentDesktopReadiness,
  AgentDesktopControlInputResultSchema,
  AgentDesktopControlStatusSchema,
  VscreenReasonSchema,
  VscreenScopeSchema,
} from "./vscreen-schemas";
import { matchesVscreenScope, parseVscreenSources } from "./vscreen-state";

export class VscreenScopeError extends Error {
  constructor() {
    super("Vscreen request identity is no longer current");
    this.name = "VscreenScopeError";
  }
}

export class VscreenContractError extends Error {
  constructor() {
    super("Vscreen response does not match the requested contract");
    this.name = "VscreenContractError";
  }
}

export function vscreenErrorReason(error: unknown): string | null {
  if (!(error instanceof Error) || !("body" in error)) return null;
  return parseWithFallback<string | null>(
    error.body,
    VscreenReasonSchema,
    null,
    { endpoint: "vscreen error" },
  );
}

type VscreenTransport = (path: string, init: RequestInit) => Promise<Response>;

/** Scope and transport are captured when query options are built, never at retry time. */
export function createVscreenApi(
  scope: VscreenScope,
  transport: VscreenTransport,
  isCurrent: () => boolean,
) {
  const identity = VscreenScopeSchema.parse(scope);
  const root = `/api/runtimes/${encodeURIComponent(identity.runtimeId)}`;
  async function request(
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> {
    if (!isCurrent()) throw new VscreenScopeError();
    const response = await transport(path.startsWith("/api/") ? path : `${root}${path}`, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
      headers: {
        ...init.headers,
        "Content-Type": "application/json",
        "X-Workspace-ID": identity.workspaceId,
        "X-Workspace-Slug": "",
      },
    });
    if (response.status === 204) return null;
    try {
      const raw: unknown = await response.json();
      if (!isCurrent()) throw new VscreenScopeError();
      return raw;
    } catch (error) {
      if (error instanceof SyntaxError) throw new VscreenContractError();
      throw error;
    }
  }
  function requireBinding(binding: MirrorSourceBinding): void {
    if (
      !matchesVscreenScope(binding.resource, identity) ||
      binding.resource.backendIdentity !== identity.backendIdentity
    )
      throw new VscreenScopeError();
  }
  return {
    legacy: createVscreenLegacyApi(identity, request),
    async getIceConfig(signal?: AbortSignal) {
      const result = parseWithFallback<MirrorICEConfig | null>(
        await request("/mirror/config", { signal }),
        MirrorICEConfigSchema,
        null,
        { endpoint: "GET /api/runtimes/:runtimeId/mirror/config" },
      );
      return result
        ? {
            iceServers: result.ice_servers,
            turnConfigured: result.turn_configured,
          iceTransportPolicy: result.ice_transport_policy,
          }
        : null;
    },
    async getSources(signal?: AbortSignal) {
      return parseVscreenSources(
        await request("/mirror/sources", { signal }),
        identity,
      );
    },
    async getAgentDesktopReadiness(signal?: AbortSignal) {
      return parseAgentDesktopReadiness(
        await request("/agent-desktop/readiness", { signal }),
      );
    },
    async openAgentDesktopPermissionGuide() {
      return parseAgentDesktopReadiness(
        await request("/agent-desktop/permissions/guide", { method: "POST" }),
      );
    },
    taskDesktopControl(sessionId: string) {
      const path = `/mirror/sessions/${encodeURIComponent(sessionId)}/control`;
      return {
        status: async (signal: AbortSignal) => AgentDesktopControlStatusSchema.parse(await request(path, { signal })),
        request: async () => AgentDesktopControlStatusSchema.parse(await request(path + "/request", { method: "POST" })),
        stop: async (target: import("../runtimes/desktop-control").ControlStopTarget) => {
          const expected = "controlId" in target
            ? "expected_control_id=" + encodeURIComponent(target.controlId)
            : "expected_request_id=" + encodeURIComponent(target.requestId);
          await request(path + "?" + expected, { method: "DELETE", keepalive: true });
        },
        newStream: () => globalThis.crypto?.randomUUID?.(),
        send: async (id: string, input: AgentDesktopControlInput, signal: AbortSignal, order?: DesktopInputOrder) =>
          AgentDesktopControlInputResultSchema.parse(await request(path + "/input", {
            method: "POST", signal, headers: { "X-Mirror-Control-ID": id },
            body: viewerControlBody(id, input, order),
          })),
      };
    },
    async getAgentDesktopControl(signal?: AbortSignal) {
      const raw = await request("/agent-desktop/control", { signal });
      return AgentDesktopControlStatusSchema.parse(raw);
    },
    async requestAgentDesktopControl() {
      const raw = await request("/agent-desktop/control/request", { method: "POST" });
      return AgentDesktopControlStatusSchema.parse(raw);
    },
    async approveAgentDesktopControl(requestId: string) {
      const raw = await request(
        `/agent-desktop/control/requests/${encodeURIComponent(requestId)}/approve`,
        { method: "POST" },
      );
      return AgentDesktopControlStatusSchema.parse(raw);
    },
    async denyAgentDesktopControl(requestId: string) {
      await request(
        `/agent-desktop/control/requests/${encodeURIComponent(requestId)}/deny`,
        { method: "POST" },
      );
    },
    async sendAgentDesktopControlInput(
      input: AgentDesktopControlInput,
      viewerId?: string,
      signal?: AbortSignal,
      order?: { controlId: string; stream: string; sequence: number },
    ) {
      const raw = await request("/agent-desktop/control/input", {
        headers: input.upload && viewerId ? { "X-Mirror-Viewer": viewerId } : undefined,
        method: "POST",
        signal,
        body: JSON.stringify({
          source: {
            kind: input.source.kind,
            source_id: input.source.sourceId,
          },
          action: input.action,
          move_order: order && { control_id: order.controlId, stream: order.stream, sequence: order.sequence },
          upload: input.upload,
          x: input.x,
          y: input.y,
          x2: input.x2,
          y2: input.y2,
          dx: input.dx,
          dy: input.dy,
          button: input.button,
          key: input.key,
          text: input.text,
        }),
      });
      return AgentDesktopControlInputResultSchema.parse(raw);
    },
    async cancelAgentDesktopControlRequest(requestId: string) {
      if (!requestId) throw new Error("Control request unavailable");
      await request("/agent-desktop/control?expected_request_id=" + encodeURIComponent(requestId), {
        method: "DELETE", keepalive: true,
      });
    },
    async stopAgentDesktopControl(expectedControlId: string) {
      if (!expectedControlId) throw new Error("Control lease unavailable");
      const query = "?expected_control_id=" + encodeURIComponent(expectedControlId);
      await request("/agent-desktop/control" + query, { method: "DELETE", keepalive: true });
    },
    async createMirrorSession(input: VscreenMirrorRequest) {
      requireBinding(input.binding);
      const raw = await request("/mirror/sessions", {
        method: "POST",
        body: JSON.stringify({
          viewer_id: input.viewerId,
          task_id: input.taskId,
          offer: input.offer,
          protocol_version: 2,
          transport: "video",
          source: {
            kind: input.binding.source.kind,
            source_id: input.binding.source.sourceId,
          },
          source_generation: input.binding.generation,
          video_profile: input.videoProfile,
        }),
      });
      if (input.taskId) {
        const scopeCheck = z.object({ task_id: z.literal(input.taskId) }).safeParse(raw);
        if (!scopeCheck.success) return null;
      }
      return parseVscreenMirrorSession(raw, identity, input);
    },
    async getMirrorSession(
      viewer: VscreenViewerSession,
      options?: MirrorSessionStatusOptions,
    ) {
      requireBinding(viewer.binding);
      return parseVscreenMirrorSession(
        await request(
          `/mirror/sessions/${encodeURIComponent(viewer.sessionId)}${options?.waitForAnswer ? "?wait_for_answer=1" : ""}`,
          { signal: options?.signal },
        ),
        identity,
        viewer,
      );
    },
    async renewMirrorSession(viewer: VscreenViewerSession, signal?: AbortSignal) {
      requireBinding(viewer.binding);
      return parseMirrorViewerGrant(
        await request(
          `/mirror/sessions/${encodeURIComponent(viewer.sessionId)}/renew`,
          { method: "POST", signal },
        ),
        identity,
        viewer,
      );
    },
    async getMirrorPlaybackStatus(viewer: VscreenViewerSession, signal?: AbortSignal) {
      requireBinding(viewer.binding);
      const raw = await request(
        `/mirror/sessions/${encodeURIComponent(viewer.sessionId)}?wait_for_answer=1&status_only=1`,
        { signal },
      );
      return parseVscreenMirrorPlaybackStatus(raw, identity, viewer);
    },
    async closeMirrorSession(viewer: VscreenViewerSession) {
      requireBinding(viewer.binding);
      await request(
        `/mirror/sessions/${encodeURIComponent(viewer.sessionId)}?viewer_id=${encodeURIComponent(viewer.viewerId)}`,
        { method: "DELETE", keepalive: true },
      );
    },
  };
}


export type VscreenApi = ReturnType<typeof createVscreenApi>;
