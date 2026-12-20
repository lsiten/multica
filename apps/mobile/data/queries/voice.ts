import { useEffect } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import * as SecureStore from "expo-secure-store";
import { z } from "zod";
import { create } from "zustand";
import {
  AGENT_VOICE,
  resolveVoiceDestination,
  voiceHostPhase,
  voicePreferenceKey,
} from "@multica/core/voice/destination";
import { VOICE_LANGUAGES, type RuntimeVoiceStatus } from "@multica/core/voice/contracts";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { api } from "@/data/api";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "@/data/session-epoch";
import { useT } from "@/lib/i18n";
import { runtimeListOptions } from "./runtimes";

const preferences = z.object({
  enabled: z.boolean().catch(false),
  order: z
    .array(z.string().min(1))
    .transform((ids) => [...new Set(ids)])
    .catch([AGENT_VOICE]),
  language: z.enum(VOICE_LANGUAGES).catch("auto"),
  activation: z.enum(["auto", "hold", "toggle"]).catch("auto"),
  removeFillers: z.boolean().catch(true),
  vocabulary: z.array(z.string()).catch([]),
  meetingRuntime: z.string().catch(""),
});
export type VoicePreferences = z.infer<typeof preferences>;
const defaults = preferences.parse({});
const usePreferences = create<{ saved: Record<string, VoicePreferences>; failed: Record<string, boolean> }>(
  () => ({ saved: {}, failed: {} }),
);
export const useVoiceOverrides = create<{ values: Record<string, string> }>(() => ({ values: {} }));
subscribeSessionEpoch(() => {
  usePreferences.setState({ saved: {}, failed: {} });
  useVoiceOverrides.setState({ values: {} });
});
let saving = Promise.resolve();

export function useVoicePreferences() {
  const user = useAuthStore((s) => s.user?.id ?? "");
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId ?? "");
  const key = voicePreferenceKey(user, ws);
  const storageKey = "voice." + user + "." + ws;
  const current = usePreferences((s) => s.saved[key]);
  const failed = usePreferences((s) => !!s.failed[key]);
  useEffect(() => {
    if (!user || !ws || current) return;
    let active = true;
    const epoch = currentSessionEpoch();
    void saving
      .then(() => SecureStore.getItemAsync(storageKey))
      .then((raw) => {
        const value = preferences.parse(raw ? JSON.parse(raw) : {});
        if (active && !sessionEpochChanged(epoch))
          usePreferences.setState((s) => (s.saved[key] ? s : { saved: { ...s.saved, [key]: value } }));
      })
      .catch(() => {
        if (active && !sessionEpochChanged(epoch))
          usePreferences.setState((s) =>
            s.saved[key]
              ? s
              : { failed: { ...s.failed, [key]: true }, saved: { ...s.saved, [key]: defaults } },
          );
      });
    return () => {
      active = false;
    };
  }, [current, key, storageKey, user, ws]);
  const update = (patch: Partial<VoicePreferences>) => {
    if (
      !user ||
      !ws ||
      useAuthStore.getState().user?.id !== user ||
      useWorkspaceStore.getState().currentWorkspaceId !== ws ||
      !usePreferences.getState().saved[key]
    )
      return;
    const epoch = currentSessionEpoch();
    const next = preferences.parse({ ...usePreferences.getState().saved[key], ...patch });
    usePreferences.setState((s) => ({
      saved: { ...s.saved, [key]: next },
      failed: { ...s.failed, [key]: false },
    }));
    saving = saving
      .then(() => SecureStore.setItemAsync(storageKey, JSON.stringify(next)))
      .catch(() => {
        if (sessionEpochChanged(epoch)) return;
        usePreferences.setState((s) =>
          s.saved[key] === next ? { failed: { ...s.failed, [key]: true } } : s,
        );
      });
  };
  return { prefs: current ?? defaults, ready: !!current, update, key, user, ws, failed };
}

export function useVoiceDestination(
  options: { agentRuntimeId?: string; explicit?: string; inspect?: boolean; enabled?: boolean } = {},
) {
  const { t } = useT("collaboration");
  const { prefs, ready, user, ws, key } = useVoicePreferences();
  const enabled = ready && (options.enabled ?? prefs.enabled);
  const catalog = useQuery({ ...runtimeListOptions(ws), enabled: !!ws && enabled });
  const hosts = (catalog.data ?? []).filter((host) => host.workspace_id === ws);
  const ids = new Set(
    (options.explicit ? [options.explicit] : prefs.order).map((id) =>
      id === AGENT_VOICE ? options.agentRuntimeId : id,
    ),
  );
  const probes = enabled
    ? hosts.filter((host) => (ids.has(host.id) || options.inspect) && !voiceHostPhase(host, prefs.language))
    : [];
  const results = useQueries({
    queries: probes.map((host) => ({
      queryKey: ["voice", ws, user, host.id, host.daemon_id],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.getRuntimeVoiceStatus(ws, host.id, signal),
      staleTime: 10_000,
      refetchInterval: 20_000,
      retry: false,
    })),
  });
  const statuses = new Map<string, RuntimeVoiceStatus>();
  results.forEach((query, i) => {
    const id = probes[i]?.id;
    if (id && query.isError) statuses.set(id, { phase: "unavailable" });
    else if (id && query.data) statuses.set(id, query.data);
  });
  const selected = resolveVoiceDestination({
    workspaceId: ws,
    order: prefs.order,
    explicit: options.explicit,
    language: prefs.language,
    deviceReady: false,
    deviceAvailable: false,
    hostsResolved: catalog.isSuccess || catalog.isError,
    agentRuntimeId: options.agentRuntimeId,
    hosts: catalog.isError ? [] : hosts,
    statuses,
  });
  const host = selected.kind === "runtime" ? hosts.find((item) => item.id === selected.runtimeId) : null;
  const label = host
    ? runtimeDisplayLabel(host)
    : !ready || catalog.isLoading
      ? t("loading")
      : String(t(`voice.status.${selected.kind === "unavailable" ? selected.reason : "unavailable"}`));
  const status = (id: string): string => {
    const item = hosts.find((entry) => entry.id === id);
    if (!item) return t("unknown");
    const phase = voiceHostPhase(item, prefs.language) ?? statuses.get(id)?.phase ?? "pending";
    const unsupported =
      prefs.language !== "auto" &&
      statuses.get(id)?.languages?.length &&
      !statuses.get(id)?.languages?.includes(prefs.language);
    return String(t(`voice.status.${unsupported ? "language" : phase}`));
  };
  return {
    prefs,
    key,
    user,
    ws,
    selected,
    label: String(label),
    hosts,
    status,
    loading: catalog.isLoading,
    error: catalog.isError,
    refresh: () => {
      void catalog.refetch();
      for (const query of results) void query.refetch();
    },
  };
}
