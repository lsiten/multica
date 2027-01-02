import { z } from "zod";

export const VscreenIdentitySchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value && !/[\0\r\n]/.test(value));
export const VscreenRevisionSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
export const VscreenBackendIdentitySchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !value.endsWith("/") &&
    url.origin + (url.pathname === "/" ? "" : url.pathname) === value
  );
});
export const VscreenScopeSchema = z.object({
  backendIdentity: VscreenBackendIdentitySchema,
  accountId: VscreenIdentitySchema,
  workspaceId: VscreenIdentitySchema,
  runtimeId: VscreenIdentitySchema,
});
const id = VscreenIdentitySchema;
export const VscreenEnvelopeSchema = z
  .object({
    workspace_id: id,
    runtime_id: id,
    daemon_generation: id,
    request_id: id,
  })
  .transform((wire) => ({
    workspaceId: wire.workspace_id,
    runtimeId: wire.runtime_id,
    daemonGeneration: wire.daemon_generation,
    requestId: wire.request_id,
  }));
export const VscreenResourceSchema = z
  .object({
    backend_identity: VscreenBackendIdentitySchema,
    workspace_id: id,
    runtime_id: id,
    uid: z.number().int().positive().max(4294967295),
    display_id: z.number().int().min(0).max(4294967295).default(0),
  })
  .transform((wire) => ({
    backendIdentity: wire.backend_identity,
    workspaceId: wire.workspace_id,
    runtimeId: wire.runtime_id,
    uid: wire.uid,
    displayId: wire.display_id,
  }));
export const MirrorSourceSchema = z
  .object({ kind: z.enum(["physical", "system", "window"]), source_id: id })
  .refine(({ kind, source_id }) => kind !== "window" || /^window:\S+$/.test(source_id))
  .transform((wire) => ({ kind: wire.kind, sourceId: wire.source_id }));
export const MirrorSourceBindingSchema = z
  .object({
    resource: VscreenResourceSchema,
    source: MirrorSourceSchema,
    native_epoch: id,
    generation: id,
    primary: z.boolean(),
  })
  .transform((wire) => ({
    resource: wire.resource,
    source: wire.source,
    nativeEpoch: wire.native_epoch,
    generation: wire.generation,
    primary: wire.primary,
  }));
export const VscreenSourceDescriptorSchema = z
  .object({
    resource: VscreenResourceSchema,
    source: MirrorSourceSchema,
    native_epoch: id,
    generation: id,
    primary: z.boolean(),
    display_id: z.number().int().min(0).max(4294967295).default(0),
    name: z.string().max(256),
    width: z.number().int().min(0).max(32768),
    height: z.number().int().min(0).max(32768),
    logical_width: z.number().min(0).max(32768).default(0),
    logical_height: z.number().min(0).max(32768).default(0),
    scale: z.number().min(0).max(16),
    x: z.number().int().min(-32768).max(32768).default(0),
    y: z.number().int().min(-32768).max(32768).default(0),
    geometry_revision: VscreenRevisionSchema,
  })
  .transform((wire) => ({
    resource: wire.resource,
    source: wire.source,
    nativeEpoch: wire.native_epoch,
    generation: wire.generation,
    primary: wire.primary,
    displayId: wire.display_id,
    name: wire.name,
    width: wire.width,
    height: wire.height,
    logicalWidth: wire.logical_width,
    logicalHeight: wire.logical_height,
    scale: wire.scale,
    x: wire.x,
    y: wire.y,
    geometryRevision: wire.geometry_revision,
  }));

export const MirrorViewerGrantSchema = z
  .object({
    grant_id: id,
    session_id: id,
    workspace_id: id,
    runtime_id: id,
    user_id: id,
    viewer_id: id,
    native_epoch: id,
    source: MirrorSourceSchema,
    source_generation: id,
    expires_at: z.iso.datetime({ offset: true }),
  })
  .transform((wire) => ({
    grantId: wire.grant_id,
    sessionId: wire.session_id,
    workspaceId: wire.workspace_id,
    runtimeId: wire.runtime_id,
    userId: wire.user_id,
    viewerId: wire.viewer_id,
    nativeEpoch: wire.native_epoch,
    source: wire.source,
    sourceGeneration: wire.source_generation,
    expiresAt: wire.expires_at,
  }));

const agentDesktopPermissionSchema = z
  .enum(["granted", "denied", "unknown", "not_required", "not_determined"])
  .catch("unknown");

export const AgentDesktopReadinessSchema = z
  .object({
    platform: z.string().max(32),
    version: z.string().max(32),
    permissions: z.object({
      accessibility: agentDesktopPermissionSchema,
      screen_recording: agentDesktopPermissionSchema,
      automation: agentDesktopPermissionSchema,
    }),
    file_upload: z.boolean().optional().catch(undefined),
    surface_count: z.number().int().min(0).max(256),
    ready: z.boolean(),
    reason: z.string().min(1).max(80).optional(),
  })
  .refine(
    (readiness) =>
      readiness.ready
        ? readiness.platform.trim().length > 0 &&
          readiness.version.trim().length > 0 &&
          readiness.reason === undefined
        : readiness.reason !== undefined,
  )
  .transform((readiness) => ({
    platform: readiness.platform,
    version: readiness.version,
    permissions: {
      accessibility: readiness.permissions.accessibility,
      screenRecording: readiness.permissions.screen_recording,
      automation: readiness.permissions.automation,
    },
    fileUpload: readiness.file_upload,
    surfaceCount: readiness.surface_count,
    ready: readiness.ready,
    reason: readiness.reason,
  }));

export function parseAgentDesktopReadiness(raw: unknown) {
  const parsed = AgentDesktopReadinessSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const VscreenReasonSchema = z
  .object({ reason: id })
  .transform((wire) => wire.reason);

export const AgentDesktopControlStatusSchema = z
  .object({
    state: z.enum([
      "view_only",
      "waiting_for_approval",
      "approval_pending",
      "controlling",
      "other_controller",
      "ended",
    ]),
    control_id: id.optional(),
    can_manage:z.boolean().optional().catch(undefined),
    request_expires_at:z.iso.datetime({offset:true}).optional(),
    ordered_moves: z.boolean().optional().catch(undefined),
    ordered_scroll: z.boolean().optional().catch(undefined),
    request_id: id.optional(),
    controller_id: id.optional(),
    requester_id: id.optional(),
    lease_expires_at: z.iso.datetime({ offset: true }).optional(),
    lease_max_expires_at: z.iso.datetime({ offset: true }).optional(),
  })
  .transform((wire) => ({
    state: wire.state,
    controlId: wire.control_id,
    ...(wire.can_manage===true && {canManage:true}),
    ...(wire.request_expires_at && {requestExpiresAt:wire.request_expires_at}),
    ...(wire.ordered_moves === true && { orderedMoves: true }),
    ...(wire.ordered_scroll === true && { orderedScroll: true }),
    requestId: wire.request_id,
    controllerId: wire.controller_id,
    requesterId: wire.requester_id,
    leaseExpiresAt: wire.lease_expires_at,
    leaseMaxExpiresAt: wire.lease_max_expires_at,
  }));

export const AgentDesktopControlInputResultSchema = z
  .object({ text_target: z.boolean().optional().catch(undefined), clipboard: z.string().max(65536).nullable().optional().default(null) })
  .transform((wire) => ({ clipboard: wire.clipboard, ...(wire.text_target === true && { textTarget: true }) }));

export const VscreenVideoQualitySchema = z
  .object({
    width: z.number().int().positive().max(2560).multipleOf(2),
    height: z.number().int().positive().max(1440).multipleOf(2),
    fps: z.number().int().positive().max(30),
    bitrate: z.number().int().positive().max(20_000_000),
    max_level_idc: z.union([z.literal(31), z.literal(40), z.literal(50)]),
  })
  .refine((wire) => {
    if (wire.max_level_idc === 50) return wire.fps <= 20;
    if (wire.max_level_idc === 40) return wire.width <= 1600 && wire.height <= 900;
    return wire.width <= 1280 && wire.height <= 720 && wire.bitrate <= 14_000_000;
  })
  .transform((wire) => ({
    width: wire.width,
    height: wire.height,
    fps: wire.fps,
    bitrate: wire.bitrate,
    maxLevelIdc: wire.max_level_idc,
  }));
