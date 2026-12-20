import { z } from "zod";
import type { MirrorNetworkSettings, MirrorNetworkMode } from "../types/mirror";
import type { WorkspaceJevConfigResponse } from "../types/jev";

const MIRROR_NETWORK_URL_LIST_SCHEMA = z
  .array(z.unknown())
  .transform((urls) =>
    urls.filter((value): value is string => typeof value === "string" && value.trim() !== ""),
  );

export const MirrorNetworkServerSchema = z
  .object({
    urls: z.union([
      z.string().transform((value) => (value.trim() ? [value.trim()] : [])),
      MIRROR_NETWORK_URL_LIST_SCHEMA,
    ]),
    username: z.string().optional(),
    has_credential: z.boolean().default(false),
  })
  .loose();

export const BuiltinMirrorNetworkSchema = z
  .object({
    enabled: z.boolean().default(false),
    available: z.boolean().default(false),
    host: z.string().optional(),
    port: z.number().int().positive().optional(),
    tls_port: z.number().int().positive().optional(),
    transports: z.array(z.string()).optional(),
    credential_ttl_seconds: z.number().int().positive().optional(),
  })
  .loose();

export const CloudflareMirrorNetworkSchema = z
  .object({
    enabled: z.boolean().default(false),
    available: z.boolean().default(false),
    healthy: z.boolean().default(false),
    key_id: z.string().optional(),
    has_api_token: z.boolean().default(false),
    credential_ttl_seconds: z.number().int().positive().optional(),
  })
  .loose();

export const MirrorNetworkSettingsSchema = z
  .object({
    source: z.string().default("builtin_unavailable"),
    locked: z.boolean().default(false),
    can_manage: z.boolean().default(false),
    turn_configured: z.boolean().default(false),
    mode: z.enum(["builtin", "custom", "disabled"]).default("builtin"),
    transport_policy: z.enum(["all", "relay"]).default("all"),
    viewer_notifications_enabled: z.boolean().default(false),
    cloudflare: CloudflareMirrorNetworkSchema.default({
      enabled: false,
      available: false,
      healthy: false,
      has_api_token: false,
    }),
    builtin: BuiltinMirrorNetworkSchema.default({
      enabled: false,
      available: false,
    }),
    // Drop malformed server entries individually rather than white-screening.
    custom: z.array(z.unknown()).transform((servers) =>
      servers.flatMap((server) => {
        const parsed = MirrorNetworkServerSchema.safeParse(server);
        return parsed.success && parsed.data.urls.length > 0 ? [parsed.data] : [];
      }),
    ),
  })
  .loose();

export const EMPTY_MIRROR_NETWORK_SETTINGS: MirrorNetworkSettings = {
  source: "builtin_unavailable",
  locked: false,
  can_manage: false,
  turn_configured: false,
  mode: "builtin",
  transport_policy: "all",
  viewer_notifications_enabled: false,
  cloudflare: {
    enabled: false,
    available: false,
    healthy: false,
    has_api_token: false,
  },
  builtin: { enabled: false, available: false },
  custom: [],
};

export type { MirrorNetworkMode };

export const MirrorEventSchema = z
  .object({
    id: z.string(),
    runtime_id: z.string().default(""),
    runtime_name: z.string().default(""),
    event: z.string(),
    failure_reason: z.string().optional(),
    viewer_id: z.string().optional(),
    created_at: z.string(),
  })
  .loose();

export const MirrorEventsResponseSchema = z
  .object({
    events: z.array(z.unknown()).transform((rows) =>
      rows.flatMap((row) => {
        const parsed = MirrorEventSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  })
  .loose();

const WorkspaceJevConfigSchema = z
  .object({
    source: z.enum(["agent_context", "remote", "local"]),
    model_id: z.string().optional(),
    model_revision: z.string().optional(),
    device: z.enum(["auto", "cpu", "cuda", "mps"]).optional(),
    endpoint: z.string().optional(),
    credential_env: z.string().optional(),
    timeout_seconds: z.number().int().nonnegative().default(45),
    revision: z.number().int().nonnegative().default(0),
  })
  .loose();
export const WorkspaceJevConfigResponseSchema = z
  .object({
    workspace_id: z.string(),
    config: WorkspaceJevConfigSchema,
    revision: z.number().int().nonnegative().default(0),
  })
  .loose();
export const EMPTY_WORKSPACE_JEV_CONFIG_RESPONSE: WorkspaceJevConfigResponse = {
  workspace_id: "",
  config: { source: "agent_context", timeout_seconds: 45, revision: 0 },
  revision: 0,
};

export const AgentIdentitySchema = z.object({
  agent_id: z.string(),
  email: z.string().optional().default(""),
  phone: z.string().optional().default(""),
  updated_at: z.string().optional(),
});
