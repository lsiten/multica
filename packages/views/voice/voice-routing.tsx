"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { getCurrentWsId } from "@multica/core/platform";
import { runtimeDisplayLabel, runtimeListOptions } from "@multica/core/runtimes";
import type { AgentRuntime } from "@multica/core/types";
import {
  AGENT_VOICE,
  DEVICE_VOICE,
  DEFAULT_DESKTOP_VOICE,
  DEFAULT_WEB_VOICE,
  pickVoiceModel,
  resolveVoiceDestination,
  useVoiceRouting,
  useVoiceSettingsStore,
  voiceHostPhase,
  voicePreferenceKey,
  useVoiceState,
  type RemoteVoiceTarget,
  type RuntimeVoiceStatus,
  type VoiceDestination,
} from "@multica/core/voice";
import { useT } from "../i18n";
import { localVoiceAPI } from "../platform/local-voice";
import { useMeetingRuntime } from "./meeting-runtime";
import { useVoiceModels } from "./engine";

interface VoiceWorkspace {
  wsId: string;
  accountId: string;
  key: string;
  desktop: boolean;
  order: readonly string[];
  hosts: AgentRuntime[];
  loading: boolean;
  resolved: boolean;
  error: boolean;
  reload: () => void;
}

interface MeetingChoice {
  value: string;
  change: (value: string) => void;
  desktop: boolean;
  hosts: AgentRuntime[];
}

interface Route {
  meetingChoice?: MeetingChoice;
  scope: string;
  label: string;
  destination: VoiceDestination;
  remote: RemoteVoiceTarget | null | undefined;
  statuses: ReadonlyMap<string, RuntimeVoiceStatus>;
  refresh: () => void;
}

const AgentRuntimeContext = createContext<string | undefined>(undefined);
const WorkspaceContext = createContext<VoiceWorkspace | null>(null);
const RouteContext = createContext<Route | null>(null);

export const useVoiceWorkspace = () => useContext(WorkspaceContext);
export const useVoiceRoute = () => useContext(RouteContext);

export function VoiceWorkspaceProvider({ children }: { children: ReactNode }) {
  const wsId = useWorkspaceId();
  const accountId = useAuthStore((state) => state.user?.id ?? "");
  const key = voicePreferenceKey(accountId, wsId);
  const desktop = !!localVoiceAPI();
  const enabled = useVoiceSettingsStore((s) => s.enabled);
  const order = useVoiceRouting((s) => s.order[key]) ?? (desktop ? DEFAULT_DESKTOP_VOICE : DEFAULT_WEB_VOICE);
  const query = useQuery({ ...runtimeListOptions(wsId), enabled: enabled && !!wsId && !!accountId });
  const workspace: VoiceWorkspace = {
    wsId,
    accountId,
    key,
    desktop,
    order,
    hosts: (query.data ?? []).filter((host) => host.workspace_id === wsId),
    loading: query.isLoading,
    resolved: query.isSuccess || query.isError,
    error: query.isError,
    reload: () => {
      void query.refetch();
    },
  };
  return (
    <WorkspaceContext.Provider value={workspace}>
      <Destination workspace={workspace} enabled={enabled}>
        {children}
      </Destination>
    </WorkspaceContext.Provider>
  );
}

interface DestinationProps {
  meetingChoice?: MeetingChoice;
  children: ReactNode;
  agentId?: string;
  agentRuntimeId?: string;
  explicit?: string;
  enabled?: boolean;
}

/** An explicit meeting or chat destination overrides the workspace preference. */
export function VoiceDestinationProvider(props: DestinationProps) {
  const workspace = useVoiceWorkspace();
  return workspace ? <Destination {...props} workspace={workspace} /> : props.children;
}

function Destination({
  meetingChoice,
  children,
  workspace,
  agentId,
  agentRuntimeId,
  explicit,
  enabled = true,
}: DestinationProps & { workspace: VoiceWorkspace }) {
  const { t } = useT("settings");
  const { wsId, accountId, desktop, hosts, order, key } = workspace;
  const language = useVoiceSettingsStore((s) => s.language);
  const modelId = useVoiceSettingsStore((s) => s.modelId);
  const models = useVoiceModels();
  const device = pickVoiceModel(models, modelId);
  const candidates = new Set(
    (explicit ? [explicit] : order).map((id) => (id === AGENT_VOICE ? agentRuntimeId : id)),
  );
  const probes = enabled ? hosts.filter((host) => candidates.has(host.id) && !voiceHostPhase(host, language)) : [];
  const results = useQueries({
    queries: probes.map((host) => ({
      queryKey: ["voice-status", wsId, accountId, host.id, host.daemon_id] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => api.getRuntimeVoiceStatus(wsId, host.id, signal),
      retry: false,
      staleTime: 10_000,
      refetchInterval: 20_000,
    })),
  });
  const statuses = new Map<string, RuntimeVoiceStatus>();
  results.forEach((result, i) => {
    const host = probes[i];
    if (!host) return;
    if (result.isError) statuses.set(host.id, { phase: "unavailable" });
    else if (result.data) statuses.set(host.id, result.data);
  });
  const destination = resolveVoiceDestination({
    workspaceId: wsId,
    order,
    explicit,
    agentRuntimeId,
    deviceAvailable: desktop && models?.engineAvailable !== false,
    deviceReady: !!device,
    deviceResolved: models !== null,
    offerLocalSetup: !meetingChoice,
    hostsResolved: workspace.resolved,
    deviceLanguageUnsupported: !!device && language !== "auto" && !device.languages.includes(language),
    hosts: workspace.error ? [] : hosts,
    statuses,
    language,
  });
  const host =
    destination.kind === "runtime" ? hosts.find((item) => item.id === destination.runtimeId) : undefined;
  const label = host
    ? runtimeDisplayLabel(host)
    : destination.kind === "device"
      ? t(($) => $.voice_readiness.local)
      : destination.kind === "unavailable" && destination.reason === "language"
        ? t(($) => $.voice_input.unsupported_language)
        : workspace.loading || (destination.kind === "unavailable" && destination.reason === "pending")
          ? t(($) => $.sandbox_testing.detecting)
          : t(
              ($) =>
                $.voice_readiness.status[
                  destination.kind === "unavailable" &&
                  destination.reason !== "language" &&
                  destination.reason !== "pending"
                    ? destination.reason
                    : "unavailable"
                ],
            );
  const remote =
    destination.kind === "device"
      ? undefined
      : destination.kind === "unavailable"
        ? null
        : {
            label,
            transcribe: async (clip: Blob, signal: AbortSignal) => {
              const check = () => {
                if (
                  signal.aborted ||
                  getCurrentWsId() !== wsId ||
                  useAuthStore.getState().user?.id !== accountId
                ) {
                  throw new Error("voice_scope_changed");
                }
              };
              check();
              const result = await api.transcribeRuntimeVoice(destination.runtimeId, clip, signal, language, {
                workspaceId: wsId,
                agentId,
                followAgent: destination.followAgent,
              });
              check();
              return result;
            },
          };
  const route: Route = {
    meetingChoice,
    scope: JSON.stringify([key, agentId, agentRuntimeId, explicit]),
    label,
    destination,
    remote,
    statuses,
    refresh: () => {
      workspace.reload();
      for (const result of results) void result.refetch();
    },
  };
  return <RouteContext.Provider value={route}>{children}</RouteContext.Provider>;
}

export function ChatVoiceDestination({
  agentId,
  agentRuntimeId,
  children,
  hidden,
  sessionId,
}: DestinationProps & { hidden?: boolean; sessionId?: string | null }) {
  const workspace = useVoiceWorkspace();
  const scope = JSON.stringify([workspace?.key, agentId, sessionId]);
  const [override, setOverride] = useState({ scope, value: "" });
  const explicit = scope === override.scope ? override.value : "";
  const enabled = useVoiceSettingsStore((s) => s.enabled);
  if (!workspace) return children;
  return (
    <VoiceDestinationProvider
      agentId={agentId}
      agentRuntimeId={agentRuntimeId}
      explicit={explicit}
      enabled={!hidden && enabled}
    >
      {enabled && !hidden && (
        <DestinationPicker
          workspace={workspace}
          value={explicit}
          onChange={(value) => setOverride({ scope, value })}
        />
      )}
      <AgentRuntimeContext.Provider value={agentRuntimeId}>{children}</AgentRuntimeContext.Provider>
    </VoiceDestinationProvider>
  );
}

export function MeetingVoiceDestination({ children, agentId, explicit }: DestinationProps) {
  const workspace = useVoiceWorkspace();
  const agentRuntimeId = useContext(AgentRuntimeContext);
  if (!workspace) return children;
  return (
    <MeetingRoute
      key={workspace.key}
      workspace={workspace}
      agentId={agentId}
      agentRuntimeId={agentRuntimeId}
      explicit={explicit}
    >
      {children}
    </MeetingRoute>
  );
}

function MeetingRoute({
  workspace,
  agentId,
  agentRuntimeId,
  explicit,
  children,
}: DestinationProps & { workspace: VoiceWorkspace }) {
  const { wsId, accountId } = workspace;
  const [saved] = useMeetingRuntime(accountId, wsId);
  const [once, setOnce] = useState("");
  // The meeting can record while dictation is disabled. Share the same query
  // cache, while subscribing independently of the dictation preference.
  const hosts = useQuery({ ...runtimeListOptions(wsId), enabled: !!wsId && !!accountId });
  const catalog = {
    ...workspace,
    hosts: (hosts.data ?? []).filter((host) => host.workspace_id === wsId),
    loading: hosts.isLoading,
    resolved: hosts.isSuccess || hosts.isError,
    error: hosts.isError,
  };
  return (
    <Destination
      workspace={catalog}
      explicit={once || explicit || saved || undefined}
      meetingChoice={{ value: once, change: setOnce, desktop: workspace.desktop, hosts: catalog.hosts }}
      agentId={agentId}
      agentRuntimeId={agentRuntimeId}
    >
      {children}
    </Destination>
  );
}

function DestinationPicker({
  workspace,
  value,
  onChange,
}: {
  workspace: VoiceWorkspace;
  value: string;
  onChange: (value: string) => void;
}) {
  const route = useVoiceRoute();
  const { t } = useT("settings");
  const session = useVoiceState();
  const pinned = session.targetId !== null && session.phase !== "setup";
  if (!route) return null;
  const title = t(($) => $.voice_input.destination);
  return (
    <div className="flex min-w-0 items-center gap-1 px-4 py-1 text-caption text-muted-foreground">
      <label className="flex min-w-0 items-center gap-1.5">
        <span className="shrink-0">{title}</span>
        <select
          className="h-6 min-w-0 max-w-56 truncate rounded-md border border-surface-border bg-surface-raised px-1 text-caption"
          aria-label={title}
          disabled={pinned}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">
            {t(($) => $.voice_input.automatic)} ·{" "}
            {value
              ? t(($) => $.voice_input.priority)
              : pinned
                ? (session.destinationLabel ?? t(($) => $.voice_readiness.local))
                : route.label}
          </option>
          {workspace.desktop && <option value={DEVICE_VOICE}>{t(($) => $.voice_readiness.local)}</option>}
          {value && value !== DEVICE_VOICE && !workspace.hosts.some((host) => host.id === value) && (
            <option value={value} disabled>
              {t(($) => $.voice_readiness.status.unavailable)}
            </option>
          )}
          {workspace.hosts.map((host) => (
            <option key={host.id} value={host.id} disabled={host.status !== "online"}>
              {runtimeDisplayLabel(host)}
            </option>
          ))}
        </select>
      </label>
      {!pinned && route.destination.kind === "unavailable" && (
        <>
          {value && <span className="truncate">{route.label}</span>}
          <button type="button" className="shrink-0 underline" onClick={route.refresh}>
            {t(($) => $.voice_readiness.recheck)}
          </button>
        </>
      )}
      {!pinned && route.destination.kind === "runtime" && route.destination.phase === "configured" && (
        <span className="truncate">{t(($) => $.voice_readiness.status.configured)}</span>
      )}
    </div>
  );
}
