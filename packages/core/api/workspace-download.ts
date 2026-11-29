import { z } from "zod";
import type { RuntimeDevice } from "../types/agent";
import { WORKSPACE_ITEM_CAPABILITY, workspaceContentRevisionSchema } from "./workspace-item";

export { cancelWorkspaceDownloadSession, startWorkspaceDownloadLease, WorkspaceDownloadLeaseExpired } from "./workspace-download-lease";
export { waitForWorkspacePeerConnectivity } from "./workspace-peer-connectivity";

export const WORKSPACE_DOWNLOAD_WINDOW_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_DOWNLOAD_RECONNECT_MS = 35_000;

export type WorkspaceDownloadResume = { readonly offset: number; readonly sha256: string };

export type WorkspaceDownloadSource = {
  readonly runtime_id: string;
  readonly file_id: string;
  readonly snapshot_id?: string;
} & (
  | { readonly task_id: string; readonly path?: string; readonly project_resource_id?: never }
  | { readonly project_resource_id: string; readonly path: string; readonly task_id?: never }
);

export function selectRegisteredDownloadRuntime(
  binding: { readonly userId: string; readonly workspaceId: string; readonly runtimeId: string; readonly daemonId?: string },
  runtimes: readonly RuntimeDevice[] | undefined,
  requirements: { readonly item?: boolean; readonly revision?: boolean },
): string | undefined {
  const scoped = (runtime: RuntimeDevice) => runtime.owner_id === binding.userId &&
    runtime.workspace_id === binding.workspaceId && runtime.runtime_mode === "local";
  const origin = runtimes?.find((runtime) => runtime.id === binding.runtimeId && scoped(runtime));
  if (!origin?.daemon_id || (binding.daemonId && binding.daemonId !== origin.daemon_id)) return undefined;
  const compatible = (runtime: RuntimeDevice) => {
    const caps = runtime.metadata.capabilities;
    return runtime.status === "online" && Array.isArray(caps) && caps.includes("workspace-transfer-download-v1")
      && (!requirements.item || caps.includes(WORKSPACE_ITEM_CAPABILITY))
      && (!requirements.revision || caps.includes("workspace-transfer-download-revision-v1"));
  };
  if (compatible(origin)) return origin.id;
  return runtimes?.find((runtime) => runtime.daemon_id === origin.daemon_id && scoped(runtime) && compatible(runtime))?.id;
}

export type WorkspaceDownloadSignal = WorkspaceDownloadSource & (
  | { readonly action: "offer"; readonly resume?: WorkspaceDownloadResume }
  | { readonly action: "answer"; readonly session_id: string; readonly sdp: { readonly type: "answer"; readonly sdp: string } }
  | { readonly action: "cancel" | "renew"; readonly session_id: string }
);

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/i);

export const workspaceDownloadOfferSchema = z.object({
  session_id: z.string().min(1).max(128),
  sdp: z.object({ type: z.literal("offer"), sdp: z.string().min(1).max(64 * 1024) }),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256: sha256Hex,
  content_revision: workspaceContentRevisionSchema.optional(),
  expires_at: z.string().datetime({ offset: true }),
  lease_expires_at: z.string().datetime({ offset: true }).optional(),
  windowed: z.boolean().optional(),
  resumable: z.boolean().optional(),
  resume: z.object({ offset: z.number().int().positive().multipleOf(WORKSPACE_DOWNLOAD_WINDOW_BYTES), suffix_sha256: sha256Hex }).optional(),
  ice: z.object({
    ice_servers: z.array(z.object({
      urls: z.array(z.string().min(1)).min(1),
      username: z.string().optional(),
      credential: z.string().optional(),
    })),
    turn_configured: z.boolean(),
    ice_transport_policy: z.enum(["all", "relay"]).optional(),
  }),
}).refine((offer) => (!offer.resumable || offer.windowed) &&
  (!offer.resume || (offer.resumable && offer.resume.offset < offer.size)));

export type WorkspaceDownloadOffer = z.infer<typeof workspaceDownloadOfferSchema>;

export function matchesWorkspaceDownloadResume(offer: WorkspaceDownloadOffer, requested?: WorkspaceDownloadResume): boolean {
  if (!requested) return !offer.resume;
  return offer.resume?.offset === requested.offset && offer.sha256.toLowerCase() === requested.sha256.toLowerCase();
}

const revisionChangedErrorSchema = z.object({ code: z.literal("workspace_download_revision_changed") });

export function isWorkspaceDownloadRevisionChanged(status: number, body: unknown): boolean {
  return status === 409 && revisionChangedErrorSchema.safeParse(body).success;
}
